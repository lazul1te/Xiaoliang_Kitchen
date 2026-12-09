// 整顿和关联记录在同一事务里改。所有改变关联的操作都先写同一条整顿记录。
const { _, fail, hash, randomId, writing, isCollectionMissing, findOne, fetchAll, belongs, present, memberBook, runTransaction, runBookWrite } = require("./common");
const photos = require("./photos");

const ID = /^[\w-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MEALS = ["早饭", "午饭", "晚饭", "夜宵"];
const owns = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
const text = (value) => (value == null ? "" : String(value).trim());
const rating = (value) => Math.max(0, Math.min(5, parseInt(value, 10) || 0));
const nextTime = (doc) => Math.max(Date.now(), (Number(doc.updatedAt) || 0) + 1);
const conflict = () => fail("HISTORY_CONFLICT", "家人刚改过这项内容，请退出后重新打开记录再改");
const notFound = (message) => fail("HISTORY_GONE", message);

function requireId(id) {
  if (typeof id !== "string" || !ID.test(id)) throw fail("BAD_INPUT", "记录编号不对");
}

function timeOf(value) {
  const ts = typeof value === "string" ? new Date(value.replace(/-/g, "/")).getTime() : Number(value);
  return Number.isFinite(ts) && ts > 0 && ts < 8e15 ? ts : 0;
}

function dayOf(value, offset) {
  return value ? new Date(value - offset * 60000).toISOString().split("T")[0] : "";
}

function noon(date) {
  if (typeof date !== "string" || !DATE.test(date)) return 0;
  const ts = Date.parse(`${date}T12:00:00Z`);
  return dayOf(ts, 0) === date ? ts : 0;
}

function zone(value) {
  return Number.isInteger(value) && Math.abs(value) <= 840 ? value : 0;
}

function cookTime(date, ts, offset) {
  return dayOf(ts, offset) === date ? ts : noon(date) + offset * 60000;
}

function checkedChange(change) {
  if (!owns(change, "before") || !owns(change, "value")) throw fail("BAD_INPUT", "修改内容不完整");
  return change;
}

function changedValue(changes, key, current, read) {
  if (!owns(changes, key)) return current;
  const change = checkedChange(changes[key]);
  const value = read(change.value);
  // 同一修改重试时，云端可能已经保存了目标值。
  if (current !== value && current !== read(change.before)) throw conflict();
  return value;
}

function copyChange(patch, changes, key, previous, read) {
  const value = changedValue(changes, key, previous, read);
  if (value !== previous) patch[key] = value;
}

const photoPair = (doc) => ({ photo: text(doc && doc.photo), photoThumb: text(doc && doc.photoThumb) });
const samePhoto = (a, b) => a.photo === b.photo && a.photoThumb === b.photoThumb;
const photoIds = (pair) => [pair.photo, pair.photoThumb];

function photoChange(book, doc, changes, patch) {
  if (!owns(changes, "photo")) return [];
  const change = checkedChange(changes.photo);
  const old = photoPair(doc);
  const next = photoPair(change.value);
  if (samePhoto(next, old)) return [];
  if (!samePhoto(old, photoPair(change.before))) throw conflict();
  const keep = photoIds(next);
  if ((!next.photo && next.photoThumb) || keep.some((id) => id && photos.bookOf(id) !== book._id)) {
    throw fail("BAD_INPUT", "请重新选择要保存的照片");
  }
  Object.assign(patch, next);
  return photoIds(old).filter((id) => !keep.includes(id));
}

async function update(ref, data) {
  if (!(await ref.update({ data })).stats.updated) throw conflict();
}

async function remove(ref) {
  if (!(await ref.remove()).stats.removed) throw conflict();
}

async function get(ref) {
  try {
    return (await ref.get()).data;
  } catch (err) {
    if (isCollectionMissing(err)) return null;
    throw err;
  }
}

async function holdMeal(ref, meal) {
  await update(ref, { historyRevision: (Number(meal.historyRevision) || 0) + 1 });
}

// 导入或补导在写入 mealId 的同一事务调用，和删菜、移出及整顿改期串行。
async function lockMealForLink(transaction, book, mealId) {
  const ref = transaction.collection("meals").doc(mealId);
  const meal = await get(ref);
  if (!belongs(book, meal)) throw notFound("这一顿找不到了，请重新导入");
  await holdMeal(ref, meal);
  return meal;
}

async function linkedLogs(transaction, book, mealId) {
  // 事务只支持按 ID 读取。调用方已锁住整顿，在这期间关联不会被其他历史写入改变。
  const scope = book.legacy
    ? _.or([{ bookId: book._id, mealId }, { bookId: _.exists(false), mealId }])
    : { bookId: book._id, mealId };
  const ids = await fetchAll("cook_logs", scope, { _id: true });
  const refs = ids.map(({ _id }) => transaction.collection("cook_logs").doc(_id));
  const rows = await Promise.all(refs.map(get));
  return rows.filter((log) => belongs(book, log) && log.mealId === mealId);
}

const cleanupId = (bookId) => `history-photos-${hash(bookId).slice(0, 32)}`;

async function queuePhotos(transaction, book, ids) {
  const owned = [...new Set(ids.filter((id) => photos.bookOf(id) === book._id))];
  if (!owned.length) return;
  const ref = transaction.collection("plans").doc(cleanupId(book._id));
  // 集合缺失时交给外层 writing 创建集合并重试整个事务。
  const row = (await ref.get()).data;
  const pending = (row && row.files) || [];
  const token = randomId("p");
  const files = pending.filter((item) => !owned.includes(item.id)).concat(owned.map((id) => ({ id, token })));
  if (row) await update(ref, { files: _.set(files) });
  else await ref.set({ data: { bookId: book._id, files } });
}

// 只有数据库已确认不再引用的照片才会删除。严格清理失败时保留队列，供下次写入或删本继续。
async function flushHistoryPhotos(book) {
  const id = cleanupId(book._id);
  const row = await findOne("plans", id);
  const files = (row && row.files) || [];
  if (!files.length) return;
  const batch = files.slice(0, 20);
  const used = await photos.referencedFiles(batch.map((item) => item.id), [book._id]);
  const obsolete = batch.filter((item) => !used.has(item.id) && photos.bookOf(item.id) === book._id);
  if (obsolete.length) await photos.removeAll(obsolete.map((item) => item.id), { strict: true });
  const tokens = new Map(batch.map((item) => [item.id, item.token]));
  const pending = await runTransaction(async (transaction) => {
    const ref = transaction.collection("plans").doc(id);
    const latest = await get(ref);
    if (!latest) return false;
    const remaining = latest.files.filter((item) => tokens.get(item.id) !== item.token);
    if (remaining.length !== latest.files.length) await update(ref, { files: _.set(remaining) });
    return remaining.length > 0;
  });
  if (pending) throw fail("PHOTO_CLEANUP_FAILED", "还有照片没有清理完，请重试");
}

async function saveHistory(ctx, book, run) {
  const result = await writing("plans", () => runBookWrite(ctx, book._id, run));
  try {
    await flushHistoryPhotos(book);
  } catch (err) {
    result.cleanupPending = true;
  }
  return result;
}

async function editHistoryMeal(ctx, { bookId, id, changes, ratings, cookedAt, timezoneOffset }) {
  requireId(id);
  const book = await memberBook(ctx, bookId);
  const offset = zone(timezoneOffset);
  return saveHistory(ctx, book, async (transaction) => {
    const meal = await lockMealForLink(transaction, book, id);
    const ref = transaction.collection("meals").doc(id);
    const patch = {};
    const date = typeof meal.date === "string" && DATE.test(meal.date) ? meal.date : dayOf(timeOf(meal.createdAt) || Date.now(), offset);
    copyChange(patch, changes, "date", date, text);
    if (patch.date !== undefined && !noon(patch.date)) throw fail("BAD_INPUT", "请选择有效的日期");
    const course = (value) => MEALS.includes(value) ? value : "晚饭";
    copyChange(patch, changes, "meal", course(meal.meal), course);
    copyChange(patch, changes, "cook", text(meal.cook), text);
    copyChange(patch, changes, "note", text(meal.note), text);
    const obsolete = photoChange(book, meal, changes, patch);
    const logs = await linkedLogs(transaction, book, id);
    const ids = new Set(logs.map((log) => log._id));
    if (Object.keys(ratings || {}).some((logId) => !ids.has(logId))) throw conflict();
    const updates = logs.map((log) => {
      const logPatch = {};
      if (owns(ratings, log._id)) copyChange(logPatch, { rating: ratings[log._id] }, "rating", rating(log.rating), rating);
      if (patch.cook !== undefined && text(log.cook) === text(meal.cook)) logPatch.cook = patch.cook;
      if (patch.date) logPatch.cookedAt = cookTime(patch.date, timeOf(cookedAt), offset);
      return logPatch;
    });
    if (Object.keys(patch).length) {
      patch.updatedAt = nextTime(meal);
      await update(ref, patch);
    }
    // 按事务读取的版本更新，保留单道记录的独立掌勺、心得、照片和导入来源字段。
    const writes = await Promise.allSettled(logs.map(async (log, index) => {
      const logPatch = updates[index];
      if (!Object.keys(logPatch).length) return;
      logPatch.updatedAt = nextTime(log);
      await update(transaction.collection("cook_logs").doc(log._id), logPatch);
      Object.assign(log, logPatch);
    }));
    const error = writes.find((write) => write.status === "rejected");
    if (error) throw error.reason;
    await queuePhotos(transaction, book, obsolete);
    return { meal: present(Object.assign(meal, patch)), logs: logs.map(present) };
  });
}

function formerQty(meal, log) {
  const qty = parseInt(log.mealQty, 10);
  if (qty > 0) return qty;
  const items = Array.isArray(meal.items) ? meal.items : [];
  const slot = log._id.startsWith(`${meal._id}-`) ? log._id.slice(meal._id.length + 1) : "";
  const item = (/^[1-9]\d*$/.test(slot) && items[Number(slot) - 1]) || items.find((row) => row && row.dishId === log.dishId);
  return Math.max(1, parseInt(item && item.qty, 10) || 1);
}

async function removeEmptyMeal(transaction, book, meal, logId, others, obsolete) {
  if (!meal || others.some((log) => log._id !== logId)) return "";
  await remove(transaction.collection("meals").doc(meal._id));
  obsolete.push(...photoIds(photoPair(meal)));
  return meal._id;
}

async function mealForLog(transaction, book, log) {
  if (!log.mealId) return null;
  const ref = transaction.collection("meals").doc(log.mealId);
  const meal = await get(ref);
  if (!belongs(book, meal)) return null;
  await holdMeal(ref, meal);
  return meal;
}

async function editHistoryLog(ctx, { bookId, id, changes, detach, mealId, timezoneOffset }) {
  requireId(id);
  const book = await memberBook(ctx, bookId);
  const offset = zone(timezoneOffset);
  return saveHistory(ctx, book, async (transaction) => {
    const ref = transaction.collection("cook_logs").doc(id);
    const log = await get(ref);
    if (!belongs(book, log)) throw notFound("这条记录找不到了，可能已经被删掉了");
    const currentMealId = text(log.mealId);
    const detached = !!detach && !!currentMealId;
    if (detached && currentMealId !== mealId) throw conflict();
    const meal = await mealForLog(transaction, book, log);
    const patch = {};
    copyChange(patch, changes, "dishId", text(log.dishId), text);
    copyChange(patch, changes, "rating", rating(log.rating), rating);
    copyChange(patch, changes, "note", text(log.note), text);
    copyChange(patch, changes, "cook", text(log.cook), text);
    const obsolete = photoChange(book, log, changes, patch);
    const links = meal && (detached || patch.dishId) ? await linkedLogs(transaction, book, meal._id) : [];
    if (patch.dishId !== undefined) {
      requireId(patch.dishId);
      const dish = await get(transaction.collection("dishes").doc(patch.dishId));
      if (!belongs(book, dish)) throw fail("BAD_INPUT", "这道菜已经删掉了，请重新选菜");
      patch.dishName = text(dish.name);
      if (meal && !detached) {
        if (links.some((row) => row._id !== id && row.dishId === patch.dishId)) {
          throw fail("DISH_IN_MEAL", "这道菜已经在这顿里。可以修改已有记录，或将当前记录移出这顿。");
        }
        patch.mealQty = formerQty(meal, log);
      }
    }
    let removedMealId = "";
    const storedTime = timeOf(log.cookedAt);
    const timeChange = owns(changes, "cookedAt") ? checkedChange(changes.cookedAt) : null;
    if (detached) {
      const date = meal && noon(meal.date) ? meal.date : "";
      const currentTime = date ? cookTime(date, storedTime, offset) : storedTime;
      const editedTime = timeChange ? timeOf(timeChange.value) : 0;
      if (timeChange && !editedTime) throw fail("BAD_INPUT", "请选择有效的日期");
      // 如果家人改了整顿日期，没改日期的移出操作沿用最新的用餐日期。
      const value = editedTime || currentTime;
      if (value && value !== storedTime) patch.cookedAt = value;
      patch.mealId = "";
      if (owns(log, "mealQty")) patch.mealQty = _.remove();
      removedMealId = await removeEmptyMeal(transaction, book, meal, id, links, obsolete);
    } else if (timeChange) {
      if (currentMealId) throw conflict();
      const value = changedValue(changes, "cookedAt", storedTime || timeOf(timeChange.before), timeOf);
      if (!value) throw fail("BAD_INPUT", "请选择有效的日期");
      if (value !== storedTime) patch.cookedAt = value;
    }
    if (Object.keys(patch).length) {
      patch.updatedAt = nextTime(log);
      await update(ref, patch);
      Object.assign(log, patch);
      if (detached) delete log.mealQty;
    }
    await queuePhotos(transaction, book, obsolete);
    return { log: present(log), meal: meal && !removedMealId ? present(meal) : null, removedMealId };
  });
}

async function removeHistoryLog(ctx, { bookId, id }) {
  requireId(id);
  const book = await memberBook(ctx, bookId);
  return saveHistory(ctx, book, async (transaction) => {
    const ref = transaction.collection("cook_logs").doc(id);
    const log = await get(ref);
    if (!belongs(book, log)) return { removed: false, removedMealId: "" };
    const obsolete = photoIds(photoPair(log));
    const meal = await mealForLog(transaction, book, log);
    const links = meal ? await linkedLogs(transaction, book, meal._id) : [];
    const removedMealId = await removeEmptyMeal(transaction, book, meal, id, links, obsolete);
    await remove(ref);
    await queuePhotos(transaction, book, obsolete);
    return { removed: true, removedMealId };
  });
}

module.exports = { cleanupId, flushHistoryPhotos, lockMealForLink, actions: { editHistoryMeal, editHistoryLog, removeHistoryLog } };
