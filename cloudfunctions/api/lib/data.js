// 一本小本本里的数据：分类、菜、做菜记录、每一顿（每条带 bookId），还有 plans 里每本各一条的菜篮、库存、想吃清单。
// 每个操作都先查你是不是这本的成员（memberBook）。写法跟云数据库差不多：get / add / update / remove，
// update 里的 { $op: "set" | "inc" | "remove" } 换成数据库的 _.set / _.inc / _.remove（只认第一层的字段）
const photos = require("./photos");
const history = require("./history");
const {
  db,
  _,
  DATA,
  PLAN_KINDS,
  LEGACY_ID,
  fail,
  writing,
  createCollection,
  isCollectionMissing,
  isDuplicate,
  errorText,
  findOne,
  fetchAll,
  countOf,
  scopeOf,
  belongs,
  planId,
  present,
  memberBook,
  runBookWrite,
} = require("./common");

const LOAD_BUDGET = 512 * 1024; // 一次最多回这么多字节，数据多了分几次给
const LOAD_WINDOW = 100; // 资格和游标都在云端核对，每个集合只取接下来这一段
const COPY_BATCH = 3; // 复制菜一次复制几道（带照片，3 秒内做得完）
const ID = /^[\w-]{1,64}$/;

function checkCollection(name, withPlans) {
  if (DATA.indexOf(name) >= 0 || (withPlans && name === "plans")) return;
  throw fail("BAD_INPUT", `不认识的集合：${name}`);
}

// 小程序传来的字段：不能改 _id、_openid、bookId；$op 换成数据库的操作符
function decode(data) {
  const out = {};
  Object.keys(data || {}).forEach((key) => {
    const root = key.split(".")[0];
    if (root === "_id" || root === "_openid" || root === "bookId") throw fail("BAD_INPUT", `不能改 ${key}`);
    const v = data[key];
    if (v && typeof v === "object" && v.$op) {
      if (v.$op === "set") out[key] = _.set(v.value);
      else if (v.$op === "inc") out[key] = _.inc(Number(v.value) || 0);
      else if (v.$op === "remove") out[key] = _.remove();
      else throw fail("BAD_INPUT", `不认识的操作：${v.$op}`);
    } else {
      out[key] = v;
    }
  });
  return out;
}

// 旧数据那本：读到还没有 bookId 的旧记录（旧版本刚加的），顺手补上
async function tagLegacy(lists) {
  await Promise.all(
    DATA.map((name, i) =>
      lists[i].some((d) => d.bookId === undefined)
        ? db.collection(name).where({ bookId: _.exists(false) }).update({ data: { bookId: LEGACY_ID } }).catch(() => {})
        : null
    )
  );
}

async function loadWindow(name, scope, skip, afterId) {
  try {
    const where = afterId ? _.and([scope, { _id: _.gt(afterId) }]) : scope;
    let query = db.collection(name).where(where);
    // 已发出的旧续页仍按原顺序读取。新请求用唯一 ID 续页，前面删了一条也不会漏掉下一条。
    query = afterId === undefined
      ? query.orderBy("createdAt", "asc").orderBy("_id", "asc").skip(skip)
      : query.orderBy("_id", "asc");
    const res = await query.limit(LOAD_WINDOW).get();
    return res.data;
  } catch (err) {
    if (isCollectionMissing(err)) return [];
    throw err;
  }
}

// 打开一本：用集合序号和本页最后一个 ID 续读。skip 保留给旧客户端判断进度。
async function load(ctx, { bookId, cursor }) {
  const book = await memberBook(ctx, bookId);
  const from = cursor || { c: 0, skip: 0, afterId: "" };
  if (!Number.isInteger(from.c) || from.c < 0 || from.c >= DATA.length || !Number.isSafeInteger(from.skip) || from.skip < 0 ||
      (from.afterId !== undefined && typeof from.afterId !== "string")) {
    throw fail("BAD_INPUT", "加载位置有误，请重新打开小本本");
  }
  const scope = scopeOf(book);
  const after = (index) => (from.afterId === undefined ? undefined : index === from.c ? from.afterId : "");
  const lists = await Promise.all(DATA.map((name, index) =>
    index < from.c ? [] : loadWindow(name, scope, index === from.c ? from.skip : 0, after(index))
  ));
  if (book.legacy) await tagLegacy(lists);
  const out = { cursor: null };
  DATA.forEach((name) => {
    out[name] = [];
  });
  let budget = LOAD_BUDGET;
  for (let c = from.c; c < DATA.length; c++) {
    const docs = lists[c];
    const skip = c === from.c ? from.skip : 0;
    const continuation = (read) => {
      const next = { c, skip: skip + read };
      if (from.afterId !== undefined) next.afterId = read ? docs[read - 1]._id : after(c);
      return next;
    };
    for (let i = 0; i < docs.length; i++) {
      const doc = present(docs[i]);
      const size = Buffer.byteLength(JSON.stringify(doc));
      if (size > budget && budget < LOAD_BUDGET) {
        out.cursor = continuation(i);
        return out;
      }
      budget -= size;
      out[DATA[c]].push(doc);
    }
    if (docs.length === LOAD_WINDOW) {
      out.cursor = continuation(docs.length);
      return out;
    }
  }
  return out;
}

// 读一条：plans 用 current / pantry / wishes 称呼这本的那条
async function get(ctx, { bookId, collection, id }) {
  const book = await memberBook(ctx, bookId);
  checkCollection(collection, true);
  if (collection === "plans") {
    const doc = await findOne("plans", planId(book, id));
    return doc ? Object.assign(present(doc), { _id: id }) : null;
  }
  const doc = await findOne(collection, id);
  return belongs(book, doc) ? present(doc) : null;
}

function orderClientRequired() {
  return fail("UPDATE_REQUIRED", "点菜单和开饭已更新，请重新打开最新版小程序再操作");
}

function requireHistoryAction(collection) {
  if (collection === "meals" || collection === "cook_logs") {
    throw fail("UPDATE_REQUIRED", "做菜记录已更新，请重新打开最新版小程序再修改或删除");
  }
}

function changesOrder(data) {
  return Object.keys(data || {}).some((key) => /^(order|lastMealNo)(\.|$)/.test(key));
}

function hasBasketItems(items) {
  return Object.values(items || {}).some((qty) => Number(qty) > 0);
}

async function add(ctx, { bookId, collection, data }) {
  const book = await memberBook(ctx, bookId);
  checkCollection(collection, true);
  const doc = Object.assign({}, data);
  // 旧版先写逐道记录再写整顿，没有可校验的订单 ID。挡在第一笔，避免留下重复或半顿记录。
  if ((collection === "cook_logs" && doc.mealId) || (collection === "meals" && Number(doc.no) > 0) ||
      (collection === "plans" && doc._id === "current" && changesOrder(doc))) {
    throw orderClientRequired();
  }
  delete doc._openid;
  doc.bookId = book._id;
  if (collection === "plans") {
    const id = planId(book, doc._id);
    delete doc._id;
    return writing("plans", () => runBookWrite(ctx, bookId, async (transaction) => {
      const ref = transaction.collection("plans").doc(id);
      if ((await ref.get()).data) throw fail("DUPLICATE", "duplicate：这条记录已经有了");
      await ref.set({ data: doc });
      return { _id: data._id };
    }));
  }
  if (doc._id !== undefined && !ID.test(doc._id)) throw fail("BAD_INPUT", "记录的 _id 不对");
  try {
    const res = await writing(collection, () => db.collection(collection).add({ data: doc }));
    return { _id: res._id };
  } catch (err) {
    if (isDuplicate(err)) throw fail("DUPLICATE", "duplicate：这条记录已经有了");
    throw err;
  }
}

async function update(ctx, { bookId, collection, id, data }) {
  const book = await memberBook(ctx, bookId);
  checkCollection(collection, true);
  if (collection === "plans" && id === "current" && changesOrder(data)) throw orderClientRequired();
  const patch = decode(data);
  if (collection === "plans") {
    const docId = planId(book, id);
    const updatesBasket = id === "current" && Object.keys(patch).some((key) => /^items(\.|$)/.test(key));
    return writing("plans", () => runBookWrite(ctx, bookId, async (transaction) => {
      const ref = transaction.collection("plans").doc(docId);
      const { data: current } = await ref.get();
      if (!current) await ref.set({ data: { bookId, createdAt: Date.now() } });
      const res = await ref.update({ data: patch });
      // 旧版从缓存决定是否撤单。删完最后一道时自动撤单，旧空单也不能跟着新加的菜继续。
      if (updatesBasket && current && current.order &&
          (!hasBasketItems(current.items) || !hasBasketItems((await ref.get()).data.items))) {
        await ref.update({ data: { order: _.remove(), updatedAt: Date.now() } });
      }
      return { updated: res.stats.updated };
    }));
  }
  if (!belongs(book, await findOne(collection, id))) return { updated: 0 };
  requireHistoryAction(collection);
  const res = await db.collection(collection).doc(String(id)).update({ data: patch });
  return { updated: res.stats.updated };
}

async function remove(ctx, { bookId, collection, id }) {
  const book = await memberBook(ctx, bookId);
  checkCollection(collection, false);
  if (collection === "dishes") {
    return runBookWrite(ctx, bookId, async (transaction) => {
      const ref = transaction.collection(collection).doc(String(id));
      if (!belongs(book, (await ref.get()).data)) return { removed: 0 };
      const res = await ref.remove();
      const basket = transaction.collection("plans").doc(planId(book, "current"));
      const plan = await basket.get().then((result) => result.data).catch((err) => {
        if (isCollectionMissing(err)) return null;
        throw err;
      });
      if (plan && plan.items && Object.prototype.hasOwnProperty.call(plan.items, id)) {
        const items = Object.assign({}, plan.items);
        delete items[id];
        const data = { items: _.set(items), updatedAt: Date.now() };
        if (plan.order && !hasBasketItems(items)) data.order = _.remove();
        await basket.update({ data });
      }
      return { removed: res.stats.removed };
    });
  }
  if (!belongs(book, await findOne(collection, id))) return { removed: 0 };
  requireHistoryAction(collection);
  const res = await db.collection(collection).doc(String(id)).remove();
  return { removed: res.stats.removed };
}

async function count(ctx, { bookId, collection }) {
  const book = await memberBook(ctx, bookId);
  checkCollection(collection, false);
  return { total: await countOf(collection, scopeOf(book)) };
}

// ---------- 复制菜到另一本 ----------

// 一道菜复制过去：照片也复制一份（放到那本的文件夹里，那本的人才看得到）
async function copyDish(ctx, dish, to, categoryId) {
  const steps = Array.isArray(dish.steps) ? dish.steps : [];
  const [cover, coverThumb, images] = await Promise.all([
    photos.copy(ctx, dish.cover, to._id),
    photos.copy(ctx, dish.coverThumb, to._id),
    Promise.all(steps.map((s) => photos.copy(ctx, s && s.image, to._id))),
  ]);
  const now = Date.now();
  const doc = Object.assign(present(dish), {
    categoryId,
    cover,
    coverThumb: cover ? coverThumb : "",
    steps: steps.map((s, i) => Object.assign({}, s, { image: images[i] })),
    bookId: to._id,
    createdAt: now,
    updatedAt: now,
  });
  delete doc._id;
  await writing("dishes", () => db.collection("dishes").add({ data: doc }));
}

// 把 bookId 这本的菜复制到 toBookId（两本你都得是成员）。dishIds 不传就是整本：先按顺序补齐分类。
// 一次复制几道，返回 { copied, skipped（那本里已经有同名的）, done, total, next }，next 不是空的就接着调（after: next）
async function copyDishes(ctx, { bookId, toBookId, dishIds, after }) {
  if (bookId === toBookId) throw fail("BAD_INPUT", "已经在这本里了");
  const [from, to] = await Promise.all([memberBook(ctx, bookId), memberBook(ctx, toBookId)]);
  const [fromCats, toCats, fromDishes, toDishes] = await Promise.all([
    fetchAll("categories", scopeOf(from)),
    fetchAll("categories", scopeOf(to)),
    fetchAll("dishes", scopeOf(from)),
    fetchAll("dishes", scopeOf(to), { name: true }),
  ]);
  const wanted = Array.isArray(dishIds) ? fromDishes.filter((d) => dishIds.indexOf(d._id) >= 0) : fromDishes;
  const start = after ? wanted.findIndex((d) => d._id === after) + 1 : 0;
  const batch = wanted.slice(start, start + COPY_BATCH);

  // 分类按名字对上，那本里没有就新建
  const catName = {};
  fromCats.forEach((c) => {
    catName[c._id] = c.name;
  });
  const catId = {};
  toCats.forEach((c) => {
    catId[c.name] = c._id;
  });
  let sort = toCats.reduce((max, c) => Math.max(max, Number(c.sort) || 0), 0);
  const ensureCategory = async (name) => {
    if (!name) return "";
    if (!catId[name]) {
      sort += 1;
      const res = await writing("categories", () =>
        db.collection("categories").add({ data: { name, sort, createdAt: Date.now(), bookId: to._id } })
      );
      catId[name] = res._id;
    }
    return catId[name];
  };
  if (!dishIds && !after) {
    const ordered = fromCats.slice().sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0));
    for (const c of ordered) await ensureCategory(c.name);
  }

  const names = {};
  toDishes.forEach((d) => {
    names[d.name] = true;
  });
  let copied = 0;
  let skipped = 0;
  for (const dish of batch) {
    if (names[dish.name]) {
      skipped += 1;
      continue;
    }
    await copyDish(ctx, dish, to, await ensureCategory(catName[dish.categoryId]));
    names[dish.name] = true;
    copied += 1;
  }
  const done = start + batch.length;
  return { copied, skipped, done, total: wanted.length, next: done < wanted.length && batch.length ? batch[batch.length - 1]._id : "" };
}

// ---------- 删掉一本（最后一个人退出时） ----------

function filesOf(name, doc) {
  if (name === "dishes") return [doc.cover, doc.coverThumb].concat((doc.steps || []).map((s) => s && s.image));
  if (name === "cook_logs" || name === "meals") return [doc.photo, doc.photoThumb];
  return [];
}

// 先删照片和记录，最后删这本：中途超时了再调一次接着删
async function removeBook(book) {
  await history.flushHistoryPhotos(book);
  const where = scopeOf(book);
  const lists = await Promise.all(DATA.map((name) => fetchAll(name, where)));
  const [wishes, copies] = await Promise.all([
    findOne("plans", planId(book, "wishes")), findOne("plans", photos.copiesId(book._id)),
  ]);
  const files = copies ? copies.files.slice() : [];
  lists.forEach((docs, i) => docs.forEach((d) => files.push(...filesOf(DATA[i], d))));
  Object.keys((wishes && wishes.items) || {}).forEach((k) => files.push(wishes.items[k].photo, wishes.items[k].photoThumb));
  await photos.removeAll(files.filter((id) => photos.bookOf(id) === book._id), { strict: true });
  const planIds = PLAN_KINDS.map((kind) => planId(book, kind)).concat(history.cleanupId(book._id), photos.copiesId(book._id));
  await Promise.all(
    DATA.map((name, i) => (lists[i].length ? db.collection(name).where(where).remove() : null)).concat(
      planIds.map((id) => db.collection("plans").doc(id).remove().catch((err) => {
        if (!isCollectionMissing(err)) throw err;
      }))
    )
  );
  await db.collection("books").doc(book._id).remove();
}

// ---------- 检查云开发（「我的」底部） ----------

// 每个集合读一下；没建的试着建上
async function check() {
  const names = DATA.concat("plans", "users", "books");
  const collections = await Promise.all(
    names.map(async (name) => {
      const read = () => db.collection(name).limit(1).get();
      try {
        await read();
        return { name, ok: true, text: "正常" };
      } catch (err) {
        if (!isCollectionMissing(err)) return { name, ok: false, text: errorText(err) };
      }
      await createCollection(name);
      try {
        await read();
        return { name, ok: true, text: "刚刚自动建好了" };
      } catch (err) {
        return { name, ok: false, text: "还没建" };
      }
    })
  );
  return { collections };
}

module.exports = {
  removeBook,
  actions: { load, get, add, update, remove, count, copyDishes, check },
};
