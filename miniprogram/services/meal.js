// 开饭：把这一顿记下来。存在云数据库的 meals 集合（每条记着是哪本小本本的），一顿饭一条：哪天、哪一顿、点菜单编号、
// 做了哪些菜、整桌照片、心得；每道做了的菜另外在 cook_logs 里各记一条（带 mealId），「做过几次」、日历照常按记录算。
// 开饭的整顿、单道菜记录和菜篮一起由云端结算。
const cloud = require("./cloud");
const db = require("./db");
const book = require("./book");
const store = require("./store");
const imageService = require("./image");
const planService = require("./plan");
const { normalizeLog, dateValue, dateToTime } = require("../utils/log");
const { normalizeMeal, itemsForMeal } = require("../utils/meal");

const COLLECTION = "meals";
let focusDate = ""; // 刚记好的那天，记录页打开时直接选中它
let freshMealId = ""; // 刚记好的这一顿：记录页显示它时盖个「已开饭」的章

async function listMeals() {
  await store.ensureLoaded();
  return store.listMeals();
}

// 同一订单重试时沿用已上传的照片。收到云端结算结果以后再清理这次没用上的照片。
async function finish(input) {
  if (book.currentId() !== input.bookId) throw new Error("已经切到另一本，请回点菜单重新打开");
  const now = Date.now();
  const cookedAt = input.date === dateValue(now) ? now : dateToTime(input.date);
  const { photo, uploads, order, bookId, expectedItems, acceptChanges, date, meal: which, cook, note, dishes } = input;
  if (photo && !imageService.isCloudFile(photo) && !uploads.has(photo)) {
    uploads.set(photo, await imageService.uploadCover(photo, "logs", bookId));
  }
  const files = uploads.get(photo);
  const result = await planService.finishOrder(
    order,
    { date, meal: which, cook, note, dishes, cookedAt, photo: files ? files.cover : photo, photoThumb: files ? files.thumb : "" },
    expectedItems,
    acceptChanges,
    bookId
  );
  const meal = normalizeMeal(result.meal);
  const logs = result.logs.map(normalizeLog);
  const keep = [meal.photo, meal.photoThumb];
  imageService.remove([].concat(...Array.from(uploads.values(), (f) => [f.cover, f.thumb])).filter((id) => !keep.includes(id)));
  uploads.clear();
  if (bookId === book.currentId()) {
    store.putMeal(meal);
    logs.forEach((log) => store.putLog(log));
    if (result.repeated) await store.sync().catch(() => {});
    focusDate = meal.date;
    freshMealId = result.repeated ? "" : meal._id;
  }
  return { meal, logs, repeated: result.repeated };
}

async function updateOnce(name, id, data) {
  const res = await db.collection(name).doc(id).update({ data });
  if (res.stats && res.stats.updated === 0) throw cloud.notWritten();
}

// 改一改记好的一顿（记录页、点菜单记录页的「改一改」）。input：
//   date、meal 哪一顿、cook 掌勺、note 心得、photo 整桌照片（没换是原来的云文件，换了是手机上的临时文件，删了是空的）、
//   ratings { 记录_id: 分数 }
// 这顿的每条做菜记录跟着改：日子换了记录也挪过去，掌勺换了原来写着旧掌勺的也换成新的。返回改好的这一顿
async function update(mealId, input) {
  await store.ensureLoaded();
  const old = store.getMeal(mealId);
  if (!old) throw new Error("这一顿找不到了，可能已经被删掉了");
  const now = Date.now();
  const meal = normalizeMeal(Object.assign({}, old, {
    date: input.date,
    meal: input.meal,
    cook: input.cook,
    note: input.note,
    photo: input.photo,
    photoThumb: input.photo === old.photo ? old.photoThumb : "",
    updatedAt: now,
  }));
  const moved = meal.date !== old.date;
  const cookedAt = meal.date === dateValue(now) ? now : dateToTime(meal.date);
  const ratings = input.ratings || {};
  const changed = [];
  const logs = store.listLogs().filter((l) => l.mealId === mealId).map((l) => {
    const log = normalizeLog(Object.assign({}, l, {
      rating: l._id in ratings ? ratings[l._id] : l.rating,
      cook: l.cook === old.cook ? meal.cook : l.cook,
      cookedAt: moved ? cookedAt : l.cookedAt,
    }));
    if (log.rating !== l.rating || log.cook !== l.cook || log.cookedAt !== l.cookedAt) {
      log.updatedAt = now;
      changed.push(log);
    }
    return log;
  });
  const uploaded = [];
  try {
    if (meal.photo && !imageService.isCloudFile(meal.photo)) {
      const files = await imageService.uploadCover(meal.photo, "logs");
      uploaded.push(files.cover, files.thumb);
      meal.photo = files.cover;
      meal.photoThumb = files.thumb;
    }
    await Promise.all(changed.map((l) =>
      updateOnce("cook_logs", l._id, { rating: l.rating, cook: l.cook, cookedAt: l.cookedAt, updatedAt: l.updatedAt })
    ));
    const { date, meal: which, cook, note, photo, photoThumb, updatedAt } = meal;
    await updateOnce(COLLECTION, mealId, { date, meal: which, cook, note, photo, photoThumb, updatedAt });
  } catch (err) {
    imageService.remove(uploaded);
    store.sync().catch(() => {}); // 可能改上了一部分，以云上的为准
    throw cloud.explain(err);
  }
  const keep = [meal.photo, meal.photoThumb];
  imageService.remove([old.photo, old.photoThumb].filter((f) => f && keep.indexOf(f) < 0));
  store.putMeal(meal);
  logs.forEach((l) => store.putLog(l));
  return meal;
}

// 再来一单：这顿的菜按当时的份数放回菜篮（已经删掉的菜跳过）。返回放回了几道
async function reorder(mealId) {
  await store.ensureLoaded();
  const meal = store.getMeal(mealId);
  if (!meal) return 0;
  const counts = {};
  itemsForMeal(meal, store.listLogs()).forEach((i) => {
    if (store.getDish(i.dishId)) counts[i.dishId] = (counts[i.dishId] || 0) + i.qty;
  });
  const n = Object.keys(counts).length;
  if (n) planService.addMany(counts);
  return n;
}

// 一顿饭的记录都删光了：这一顿和它的整桌照片也删掉（log.js 删记录时调用）
async function removeIfEmpty(mealId) {
  if (!mealId || store.listLogs().some((l) => l.mealId === mealId)) return;
  const meal = store.getMeal(mealId);
  if (!meal) return;
  try {
    await db.collection(COLLECTION).doc(mealId).remove();
  } catch (err) {
    return; // 删不掉也不影响使用，记录页不会显示没有菜的一顿
  }
  store.removeMeal(mealId);
  imageService.remove([meal.photo, meal.photoThumb]);
}

// 打开记录页时选中哪天（「点菜单记录」里点「在记录里看」）
function setFocusDate(date) {
  focusDate = date || "";
}

// 记录页打开时选中刚记好的那天（只用一次）
function takeFocusDate() {
  const date = focusDate;
  focusDate = "";
  return date;
}

// 记录页：刚记好的那一顿（盖章用，只用一次）
function takeFreshMeal() {
  const id = freshMealId;
  freshMealId = "";
  return id;
}

module.exports = { listMeals, finish, update, reorder, removeIfEmpty, setFocusDate, takeFocusDate, takeFreshMeal };
