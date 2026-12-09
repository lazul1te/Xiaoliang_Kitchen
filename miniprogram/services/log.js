// 做菜记录（打卡）：做完一道菜记一笔，包括成品照、好吃程度、心得、谁掌勺。
// 存在云数据库的 cook_logs 集合（每条记着是哪本小本本的）。菜的「做过几次」「上次做」是按这些记录算出来的（见 store.js）。
const cloud = require("./cloud");
const api = require("./api");
const book = require("./book");
const db = require("./db");
const store = require("./store");
const imageService = require("./image");
const planService = require("./plan");
const mealService = require("./meal");
const storage = require("../utils/storage");
const { cookedAtForMeal, normalizeLog, sortLogs } = require("../utils/log");

const COLLECTION = "cook_logs";
const COOK_NAME_KEY = "cook_name";

async function listLogs() {
  await store.ensureLoaded();
  const logs = store.listLogs();
  const meals = new Map(store.listMeals().map((meal) => [meal._id, meal]));
  let changed = false;
  for (const log of logs) {
    const cookedAt = cookedAtForMeal(log, meals.get(log.mealId));
    if (cookedAt !== log.cookedAt) {
      log.cookedAt = cookedAt;
      changed = true;
    }
  }
  return changed ? sortLogs(logs) : logs;
}

async function getLog(id) {
  await store.ensureLoaded();
  const log = store.getLog(id);
  if (log && log.mealId) log.cookedAt = cookedAtForMeal(log, store.getMeal(log.mealId));
  return log;
}

// 这台手机上次填的掌勺人，打卡时自动填上
function getCookName() {
  return storage.get(COOK_NAME_KEY) || "";
}

function toDoc(log) {
  const doc = Object.assign({}, log);
  delete doc._id;
  delete doc._openid;
  return doc;
}

// 打卡照片也设成这道菜的成品照。另外传一份，以后删这条记录不会把菜的封面一起删掉
async function setCover(dishId, tempPath, bookId) {
  const dish = store.getDish(dishId);
  if (!dish) return;
  const files = await imageService.uploadCover(tempPath, "covers", bookId);
  const now = Date.now();
  let saved = Object.assign({}, dish, { cover: files.cover, coverThumb: files.thumb, updatedAt: now });
  try {
    const res = await db.collection("dishes", bookId).doc(dishId).update({
      data: { cover: files.cover, coverThumb: files.thumb, updatedAt: now },
    });
    if (res.stats && res.stats.updated === 0) throw cloud.notWritten();
  } catch (err) {
    const explained = cloud.explain(err);
    if (!mealService.uncertainHistoryWrite(explained)) {
      imageService.remove([files.cover, files.thumb], bookId);
      throw explained;
    }
    saved = await db.findOne("dishes", dishId, bookId).catch(() => null);
    if (!saved || saved.cover !== files.cover || saved.coverThumb !== files.thumb) throw explained;
  }
  imageService.remove([dish.cover, dish.coverThumb], bookId);
  if (bookId === book.currentId()) store.putDish(saved);
}

// 保存一条记录（新增或修改）。
// options.useAsCover：照片也设成菜的成品照；options.removeFromPlan：从菜篮里拿掉这道菜
// options.detachFromMeal：保存为单独打卡。options.editor：页面打开时的记录和本本 ID。
async function saveLog(input, options = {}) {
  await store.ensureLoaded();
  const editor = options.editor;
  const bookId = editor ? editor.bookId : book.currentId();
  if (bookId !== book.currentId()) throw new Error("已经切到另一本，请重新打开做菜记录");
  const old = input._id ? (editor ? editor.log : store.getLog(input._id)) : null;
  if (input._id && (!old || old._id !== input._id)) throw new Error("这条记录找不到了，可能已经被删掉了");
  const changedPhoto = input.photo !== undefined && (!old || input.photo !== old.photo);
  let photoThumb = changedPhoto || !old ? "" : old.photoThumb;
  if (typeof input.photoThumb === "string" && (!changedPhoto || input.photo)) photoThumb = input.photoThumb;
  let log = normalizeLog(Object.assign({}, old, input, {
    photo: input.photo === undefined && old ? old.photo : input.photo,
    photoThumb,
  }));
  if (!log.dishId) throw new Error("先选一道菜");
  const tempPhoto = changedPhoto && log.photo && !imageService.isCloudFile(log.photo) ? log.photo : "";
  if (old) {
    const detach = !!old.mealId && !!options.detachFromMeal;
    const fields = ["dishId", "cook", "rating", "note"];
    if (detach || !old.mealId) fields.push("cookedAt");
    const result = await mealService.saveHistoryEdit("editHistoryLog", {
      bookId, id: log._id, changes: mealService.historyChanges(old, log, fields), detach, mealId: old.mealId,
      timezoneOffset: new Date(log.cookedAt).getTimezoneOffset(),
    }, editor || input);
    log = normalizeLog(result.log);
    if (bookId === book.currentId()) {
      store.putLog(log);
      if (result.meal) store.putMeal(result.meal);
      if (result.removedMealId) store.removeMeal(result.removedMealId);
      // 重试已成功的移出时，响应里只有当前的单独记录，重新核对原来的这一顿。
      if (detach && !result.meal) await store.sync().catch(() => {});
    }
  } else {
    const dish = store.getDish(log.dishId);
    if (!dish) throw new Error("这道菜已经删掉了，请重新选菜");
    log.dishName = dish.name;
    let uploaded;
    try {
      if (tempPhoto) {
        uploaded = await imageService.uploadCover(tempPhoto, "logs", bookId);
        log.photo = uploaded.cover;
        log.photoThumb = uploaded.thumb;
      }
      const res = await db.collection(COLLECTION, bookId).add({ data: toDoc(log) });
      log._id = res._id;
    } catch (err) {
      const explained = cloud.explain(err);
      if (uploaded && !mealService.uncertainHistoryWrite(explained)) imageService.remove([uploaded.cover, uploaded.thumb], bookId);
      throw explained;
    }
    if (bookId === book.currentId()) store.putLog(log);
  }
  if (log.cook) {
    try {
      storage.set(COOK_NAME_KEY, log.cook);
    } catch (e) {}
  }
  if (bookId === book.currentId()) {
    if (options.useAsCover && tempPhoto) await setCover(log.dishId, tempPhoto, bookId).catch(() => {});
    if (bookId === book.currentId() && options.removeFromPlan) planService.drop(log.dishId);
  }
  return log;
}

async function removeLog(id, editor) {
  await store.ensureLoaded();
  const bookId = editor ? editor.bookId : book.currentId();
  if (bookId !== book.currentId()) throw new Error("已经切到另一本，请重新打开做菜记录");
  try {
    const result = await api.call("removeHistoryLog", { bookId, id });
    if (bookId === book.currentId()) {
      store.removeLog(id);
      if (result.removedMealId) store.removeMeal(result.removedMealId);
      if (!result.removed || result.removedMealId) await store.sync().catch(() => {});
    }
    return result;
  } catch (err) {
    throw cloud.explain(err);
  }
}

module.exports = { listLogs, getLog, getCookName, saveLog, removeLog };
