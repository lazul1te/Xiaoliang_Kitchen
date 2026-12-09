// 每次恢复一条，允许断线后继续。名字或来源 ID 决定同一本里的写入位置。
const { cloud, db, _, belongs, fail, findOne, hash, memberBook, planId, present, isCollectionMissing, writing, runBookWrite } = require("./common");
const { lockMealForLink } = require("./history");
const { bookOf, settleCopies } = require("./photos");

const NAMED = ["categories", "dishes", "wishes"];
const HISTORY = ["meals", "cook_logs"];
const ID = /^[\w-]{1,64}$/;

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const array = (value) => Array.isArray(value) ? value : [];
const text = (value) => typeof value === "string" ? value.trim() : "";
const ownPhoto = (book, id) => bookOf(id) === book._id ? id : "";
const restoreId = (book, type, key) => `restore-${hash(JSON.stringify([book._id, type, key])).slice(0, 40)}`;
const positive = (value) => Math.max(0, parseInt(value, 10) || 0);

async function findScopedRows(collection, book, fields, limit = 1) {
  const alternatives = array(fields);
  const predicates = alternatives.length ? alternatives : [fields];
  const scopes = predicates.map((predicate) => Object.assign({ bookId: book._id }, predicate));
  if (book.legacy) scopes.push(...predicates.map((predicate) => Object.assign({ bookId: _.exists(false) }, predicate)));
  const query = scopes.length === 1 ? scopes[0] : _.or(scopes);
  try {
    const res = await db.collection(collection).where(query).orderBy("createdAt", "asc").orderBy("_id", "asc").limit(limit).get();
    return res.data;
  } catch (err) {
    if (isCollectionMissing(err)) return [];
    throw err;
  }
}

async function findScoped(collection, book, fields) {
  return (await findScopedRows(collection, book, fields))[0] || null;
}

async function findExisting(collection, book, input, sourceId, key, legacyPending, existingId) {
  if (NAMED.includes(collection)) {
    const known = ID.test(existingId) && await findOne(collection, existingId);
    if (belongs(book, known) && text(known.name) === input.name) return known;
    return findScoped(collection, book, { name: input.name });
  }
  const original = ID.test(sourceId) && await findOne(collection, sourceId);
  if (belongs(book, original)) return original;
  const restored = await findOne(collection, key);
  if (belongs(book, restored)) return restored;
  // 旧版补导仅在记录确实保留了这份备份的来源时认领旧记录。
  const matches = [{ backupSourceId: sourceId }];
  if (collection === "cook_logs" && legacyPending) matches.push({ pendingMealImport: legacyPending });
  return findScoped(collection, book, matches);
}

function legacyMatch(collection, row, input, evidence) {
  if (!evidence.createdAt || Number(row.createdAt) !== evidence.createdAt || row.pendingMealImport || row.pendingBackupMeal) return false;
  if (evidence.updatedAt && Number(row.updatedAt) !== evidence.updatedAt) return false;
  if (text(row.note) !== text(input.note) || text(row.cook) !== text(input.cook)) return false;
  if (collection === "cook_logs") {
    return row.dishId === input.dishId && row.cookedAt === input.cookedAt && text(row.dishName) === text(evidence.dishName)
      && text(row.mealId) === text(input.mealId) && positive(row.mealQty) === positive(evidence.mealQty)
      && positive(row.rating) === positive(input.rating);
  }
  const items = (list, name) => array(list).filter((item) => item && item.dishId).map((item) => [item.dishId, text(name(item)), positive(item.qty)]);
  return row.date === input.date && (Number(row.no) || 0) === (Number(input.no) || 0) && row.meal === input.meal
    && text(row.orderedBy) === text(input.orderedBy) && JSON.stringify(array(row.flavors)) === JSON.stringify(array(input.flavors))
    && JSON.stringify(items(row.items, (item) => item.dishName)) === JSON.stringify(items(input.items, (item) => item.sourceDishName ?? item.dishName));
}

async function legacyCandidates(collection, book, input, evidence, sourceId) {
  // 117b701 的完整恢复没有原始 ID。历史内容能精确对上时逐条认领，避免升级后重导出现两份。
  if (!HISTORY.includes(collection) || !ID.test(sourceId) || !(evidence.createdAt > 0)) return [];
  if (collection === "cook_logs" && (!input.dishId || (input.sourceMealId && !input.mealId))) return [];
  if (collection === "meals" && !array(input.items).some((item) => item && item.dishId)) return [];
  const when = collection === "cook_logs" ? { dishId: input.dishId, cookedAt: input.cookedAt } : { date: input.date };
  const rows = await findScopedRows(collection, book, Object.assign({ createdAt: evidence.createdAt }, when), 100);
  return rows.filter((row) => row.backupSourceId === sourceId || (!row.backupSourceId && legacyMatch(collection, row, input, evidence)));
}

const stepKey = (step) => JSON.stringify([text(step && step.text), positive(step && step.timer)]);

// 两份步骤完全一致时按顺序补图。步骤有调整时，只补能唯一对应的那一步。
function stepPositions(target, source) {
  const a = target.map(stepKey);
  const b = source.map(stepKey);
  if (a.length === b.length && a.every((key, i) => key === b[i])) return a.map((_, i) => i);
  const unique = new Map();
  b.forEach((key, i) => unique.set(key, unique.has(key) ? -1 : i));
  return a.map((key, i) => a.indexOf(key) === i && a.lastIndexOf(key) === i ? (unique.get(key) ?? -1) : -1);
}

async function missingPhotos(book, collection, row, requested) {
  if (!row || collection === "categories") return [];
  const refs = collection === "dishes" ? [row.cover, ...array(row.steps).map((s) => s && s.image)] : [row.photo];
  const ids = [...new Set(refs.filter((id) => ownPhoto(book, id) && (!requested || requested.includes(id))))];
  const missing = [];
  for (let i = 0; i < ids.length; i += 50) {
    const fileList = ids.slice(i, i + 50);
    try {
      const res = await cloud.getTempFileURL({ fileList });
      for (const file of res.fileList) {
        if (fileList.includes(file.fileID) && (file.status === -503003 || file.errCode === -503003 || /STORAGE_FILE_NONEXIST/.test(file.errMsg || ""))) {
          missing.push(file.fileID);
        }
      }
    } catch (err) {} // 无法核实时保留当前引用，等下次再查。
  }
  return missing;
}

function previewPhotos(book, collection, row, input, missing) {
  if (collection === "categories") return {};
  const usable = (id) => ownPhoto(book, id) && !missing.includes(id);
  if (collection !== "dishes") return { needsPhoto: !row || !usable(row.photo), missing };
  const source = array(input.steps);
  const steps = row ? array(row.steps) : [];
  return {
    needsPhoto: !row || !usable(row.cover),
    steps: row
      ? stepPositions(steps, source).filter((pos, i) => pos >= 0 && !usable(steps[i] && steps[i].image))
      : source.map((_, i) => i),
    missing,
  };
}

// 已有行只写可修复的照片字段。读取失败时清除外本引用，同本已确认丢失的图片等补导。
function repairPhotos(book, collection, row, input, missing) {
  if (collection === "categories") return {};
  const fields = collection === "dishes" ? ["cover", "coverThumb"] : ["photo", "photoThumb"];
  const [full, thumb] = fields;
  const usable = (id) => ownPhoto(book, id) && !missing.includes(id);
  const replacement = ownPhoto(book, input[full]);
  const patch = {};
  const old = ownPhoto(book, row[full]);
  const photo = !usable(old) && replacement ? replacement : old;
  const small = photo === old && photo ? ownPhoto(book, row[thumb]) : (photo ? ownPhoto(book, input[thumb]) : "");
  if (photo !== (row[full] || "")) patch[full] = photo;
  if (small !== (row[thumb] || "")) patch[thumb] = small;
  if (collection === "dishes") {
    const source = array(input.steps);
    const target = array(row.steps);
    const steps = stepPositions(target, source).map((pos, i) => {
      const step = object(target[i]);
      const previous = ownPhoto(book, step.image);
      const replacement = pos >= 0 && ownPhoto(book, source[pos] && source[pos].image);
      const image = !usable(previous) && replacement ? replacement : previous;
      return Object.assign({}, step, { image });
    });
    if (steps.some((step, i) => step.image !== ((target[i] && target[i].image) || ""))) patch.steps = steps;
  }
  return patch;
}

async function historicDish(transaction, book, item) {
  const id = text(item.dishId);
  if (ID.test(id)) {
    const { data } = await transaction.collection("dishes").doc(id).get();
    if (belongs(book, data)) return { dishId: id, dishName: text(item.dishName) || data.name };
  }
  const original = text(item.sourceDishId) || id || text(item.dishName);
  return { dishId: restoreId(book, "history-dish", original), dishName: text(item.dishName) || "这道菜已经删掉了" };
}

function mealQuantity(meal, dishId) {
  const item = array(meal.items).find((entry) => entry && entry.dishId === dishId);
  return positive(item && item.qty) || 1;
}

async function restoreMealItems(transaction, book, items) {
  const restored = [];
  for (const item of array(items)) {
    restored.push(Object.assign(await historicDish(transaction, book, object(item)), { qty: positive(item && item.qty) || 1 }));
  }
  return restored;
}

const FIELDS = {
  categories: ["name", "sort", "createdAt"],
  dishes: ["name", "categoryId", "tags", "difficulty", "duration", "servings", "status", "ingredients", "steps", "tips", "cover", "coverThumb", "createdAt", "updatedAt"],
  meals: ["no", "date", "meal", "items", "flavors", "note", "orderedBy", "cook", "photo", "photoThumb", "createdAt", "updatedAt"],
  cook_logs: ["dishId", "dishName", "cookedAt", "rating", "note", "cook", "mealId", "mealQty", "photo", "photoThumb", "createdAt", "updatedAt"],
  wishes: ["name", "note", "photo", "photoThumb", "createdAt"],
};

function documentOf(collection, book, input) {
  const data = {};
  for (const field of FIELDS[collection]) {
    if (input[field] !== undefined) data[field] = input[field];
  }
  if (collection === "dishes") {
    data.sample = false;
    data.steps = array(data.steps).map((s) => ({ text: text(s && s.text), timer: positive(s && s.timer), image: ownPhoto(book, s && s.image) }));
  }
  if (collection !== "categories") {
    const [full, thumb] = collection === "dishes" ? ["cover", "coverThumb"] : ["photo", "photoThumb"];
    data[full] = ownPhoto(book, data[full]);
    data[thumb] = data[full] ? ownPhoto(book, data[thumb]) : "";
  }
  return data;
}

function fileIds(collection, row) {
  if (collection === "dishes") return [row.cover, row.coverThumb, ...array(row.steps).map((step) => step && step.image)];
  return collection === "categories" ? [] : [row.photo, row.photoThumb];
}

async function retainCopies(transaction, book, collection, input, row) {
  const supplied = fileIds(collection, input).filter(Boolean);
  if (!supplied.length) return;
  const kept = new Set(fileIds(collection, row));
  const accepted = [...new Set(supplied)].filter((id) => kept.has(id));
  if (accepted.length) await settleCopies(transaction, book, accepted);
}

async function restoreWish(ctx, book, input, preview, requestedMissing) {
  const id = planId(book, "wishes");
  const existing = (doc) => Object.entries(object(doc && doc.items)).find(([, item]) => item && text(item.name) === input.name);
  const previous = existing(await findOne("plans", id));
  const missing = await missingPhotos(book, "wishes", previous && previous[1], preview ? null : requestedMissing);
  if (preview) {
    const row = previous && previous[1];
    const recipe = await findScoped("dishes", book, { name: input.name });
    return { photos: recipe ? {} : previewPhotos(book, "wishes", row, input, missing) };
  }
  if (await findScoped("dishes", book, { name: input.name })) return { written: false };
  return writing("plans", () => runBookWrite(ctx, book._id, async (transaction) => {
    const ref = transaction.collection("plans").doc(id);
    const { data } = await ref.get();
    const found = existing(data);
    const base = `w${hash(input.name).slice(0, 32)}`;
    const items = object(data && data.items);
    let key = found ? found[0] : base;
    for (let slot = 1; !found && items[key]; slot++) key = `${base}${slot}`;
    const item = found ? found[1] : documentOf("wishes", book, input);
    const patch = found ? repairPhotos(book, "wishes", item, input, missing) : {};
    const row = Object.assign({ key }, item, patch);
    const written = !found || Object.keys(patch).length > 0;
    if (written) {
      const now = Date.now();
      const wish = Object.assign({}, item, patch);
      if (data) await ref.update({ data: { [`items.${key}`]: _.set(wish), updatedAt: now } });
      else await ref.set({ data: { bookId: book._id, items: { [key]: wish }, createdAt: now, updatedAt: now } });
    }
    await retainCopies(transaction, book, "wishes", input, row);
    return { row, written, inserted: !found };
  }));
}

async function restoreBackupRow(ctx, { bookId, collection, sourceId, existingId, data, preview, previewRowId, legacyPending, legacy: evidence, missing: requestedMissing }) {
  const book = await memberBook(ctx, bookId);
  if (!NAMED.includes(collection) && !HISTORY.includes(collection)) throw fail("BAD_INPUT", "不认识的备份内容");
  const input = Object.assign({}, object(data));
  input.name = text(input.name);
  if (NAMED.includes(collection) && !input.name) throw fail("BAD_INPUT", "备份里的名字是空的");
  if (collection === "wishes") return restoreWish(ctx, book, input, preview, array(requestedMissing));
  if (HISTORY.includes(collection) && (typeof sourceId !== "string" || !sourceId || sourceId.length > 2048)) {
    throw fail("BAD_INPUT", "备份里的记录编号有误");
  }
  legacyPending = typeof legacyPending === "string" && legacyPending.length <= 2048 ? legacyPending : "";
  evidence = object(evidence);
  const named = NAMED.includes(collection);
  const isLog = collection === "cook_logs";
  const pending = isLog ? text(input.sourceMealId) : "";
  if (pending && !input.mealId) {
    const saved = await findExisting("meals", book, {}, pending, restoreId(book, "meals", pending), "");
    if (saved) input.mealId = saved._id;
  }
  const mealId = isLog && ID.test(text(input.mealId)) ? text(input.mealId) : "";
  const key = restoreId(book, collection, named ? input.name : sourceId);
  const previous = await findExisting(collection, book, input, sourceId, key, legacyPending, text(existingId));
  const candidates = previous ? [] : await legacyCandidates(collection, book, input, evidence, sourceId);
  const photoBase = previous || candidates[0];
  const missing = await missingPhotos(book, collection, photoBase, preview ? null : array(requestedMissing));
  if (preview) return { photos: previewPhotos(book, collection, photoBase, input, missing), rowId: (photoBase && photoBase._id) || "" };

  await writing(collection, () => db.collection(collection).limit(1).get());
  return runBookWrite(ctx, bookId, async (transaction) => {
    const table = transaction.collection(collection);
    let id = previous ? previous._id : key;
    let { data: row } = await table.doc(id).get();
    const canReuse = (candidate) => belongs(book, candidate) && (named ? text(candidate.name) === input.name
      : candidate._id === sourceId || candidate._id === key || candidate.backupSourceId === sourceId
        || (!candidate.backupSourceId && legacyPending && candidate.pendingMealImport === legacyPending));
    if (id !== key && !canReuse(row)) {
      id = key;
      row = (await table.doc(id).get()).data;
    }
    let adopted = false;
    if (!row) {
      for (const candidate of candidates) {
        const latest = (await table.doc(candidate._id).get()).data;
        if (!belongs(book, latest)) continue;
        if (latest.backupSourceId === sourceId || (!latest.backupSourceId && legacyMatch(collection, latest, input, evidence))) {
          id = latest._id;
          row = latest;
          adopted = !latest.backupSourceId;
          break;
        }
      }
    }
    // 确定的位置可能被以前恢复、后来改名的菜占着，改用同名导入共用的下一个位置。
    for (let slot = 1; row && !adopted && !canReuse(row); slot++) {
      id = `${key}-${slot}`;
      row = (await table.doc(id).get()).data;
    }
    if ((previewRowId && (!row || row._id !== previewRowId)) || (collection === "dishes" && !row && existingId && !input.categoryId)) {
      throw fail("RESTORE_CHANGED", "目标本刚改过这条内容，可以再补导一次");
    }
    const ref = table.doc(id);
    if (row) {
      if (isLog && !row.backupSourceId && legacyPending && row.pendingMealImport === legacyPending) adopted = true;
      const patch = repairPhotos(book, collection, row, input, missing);
      const linked = Boolean(isLog && !row.mealId && pending && mealId &&
        (row.pendingBackupMeal === pending || (legacyPending && row.pendingMealImport === legacyPending)));
      if (linked) {
        const meal = await lockMealForLink(transaction, book, mealId);
        patch.mealId = mealId;
        patch.mealQty = positive(row.mealQty) || positive(input.mealQty) || mealQuantity(meal, row.dishId);
        patch.backupSourceId = sourceId;
      }
      if (adopted && collection === "meals" && array(input.items).length > array(row.items).length) {
        patch.items = await restoreMealItems(transaction, book, input.items);
      }
      const written = Object.keys(patch).length > 0;
      if (adopted) patch.backupSourceId = sourceId;
      const stillPending = isLog && !row.mealId && !linked && !!(row.pendingBackupMeal || row.pendingMealImport);
      if (written) patch.updatedAt = Math.max(Date.now(), (Number(row.updatedAt) || 0) + 1);
      const saved = Object.assign({}, row, patch);
      if (written || adopted) {
        const update = Object.assign({}, patch);
        if (patch.steps) update.steps = _.set(patch.steps);
        if (patch.items) update.items = _.set(patch.items);
        if (linked) {
          update.pendingBackupMeal = _.remove();
          update.pendingMealImport = _.remove();
          delete saved.pendingBackupMeal;
          delete saved.pendingMealImport;
        }
        await ref.update({ data: update });
      }
      await retainCopies(transaction, book, collection, input, saved);
      return { row: present(saved), written, linked, pending: stillPending };
    }

    const doc = Object.assign(documentOf(collection, book, input), { bookId });
    if (HISTORY.includes(collection)) doc.backupSourceId = sourceId;
    if (collection === "meals") doc.items = await restoreMealItems(transaction, book, input.items);
    if (isLog) {
      Object.assign(doc, await historicDish(transaction, book, input), { mealId });
      if (mealId) {
        const meal = await lockMealForLink(transaction, book, mealId);
        doc.mealQty = positive(doc.mealQty) || mealQuantity(meal, doc.dishId);
      } else if (pending) doc.pendingBackupMeal = pending;
    }
    await ref.set({ data: doc });
    await retainCopies(transaction, book, collection, input, doc);
    return { row: Object.assign({ _id: id }, present(doc)), written: true, inserted: true, pending: !!doc.pendingBackupMeal };
  });
}

module.exports = { actions: { restoreBackupRow } };
