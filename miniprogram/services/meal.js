// 开饭：把这一顿记下来。存在云数据库的 meals 集合（每条记着是哪本小本本的），一顿饭一条：哪天、哪一顿、点菜单编号、
// 做了哪些菜、整桌照片、心得；每道做了的菜另外在 cook_logs 里各记一条（带 mealId），「做过几次」、日历照常按记录算。
// 开饭的整顿、单道菜记录和菜篮一起由云端结算。
const cloud = require("./cloud");
const api = require("./api");
const book = require("./book");
const store = require("./store");
const imageService = require("./image");
const planService = require("./plan");
const { normalizeLog, dateValue, dateToTime } = require("../utils/log");
const { normalizeMeal, itemsForMeal } = require("../utils/meal");

let focusDate = ""; // 刚记好的那天，记录页打开时直接选中它
let freshMealId = ""; // 刚记好的这一顿：记录页显示它时盖个「已开饭」的章
const pendingPhotos = new WeakMap();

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
  imageService.remove([].concat(...Array.from(uploads.values(), (f) => [f.cover, f.thumb])).filter((id) => !keep.includes(id)), bookId);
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

const photoPair = ({ photo, photoThumb }) => ({ photo, photoThumb });

function historyChanges(base, next, fields) {
  const changes = {};
  fields.forEach((field) => {
    if (base[field] !== next[field]) changes[field] = { before: base[field], value: next[field] };
  });
  if (base.photo !== next.photo || base.photoThumb !== next.photoThumb) {
    changes.photo = { before: photoPair(base), value: photoPair(next) };
  }
  return changes;
}

function uncertainHistoryWrite(err) {
  return !err.code || ["NETWORK", "TIMEOUT", "SERVER"].includes(err.code);
}

// 回包不明时保留本次上传，重试仍用原来的文件 ID 和字段基线。
async function saveHistoryEdit(action, params, editor) {
  const { changes, bookId } = params;
  const choice = changes.photo && changes.photo.value.photo;
  const tempPhoto = choice && !imageService.isCloudFile(choice) ? choice : "";
  let uploads;
  let pending;
  try {
    if (tempPhoto) {
      if (!pendingPhotos.has(editor)) pendingPhotos.set(editor, new Map());
      uploads = pendingPhotos.get(editor);
      pending = uploads.get(tempPhoto);
      if (!pending) {
        pending = { files: await imageService.uploadCover(tempPhoto, "logs", bookId), uncertain: false };
        uploads.set(tempPhoto, pending);
      }
      changes.photo.value = { photo: pending.files.cover, photoThumb: pending.files.thumb };
    }
    const result = await api.call(action, params);
    if (uploads) uploads.delete(tempPhoto);
    return result;
  } catch (err) {
    const explained = cloud.explain(err);
    if (pending) {
      if (uncertainHistoryWrite(explained)) pending.uncertain = true;
      if (!pending.uncertain) {
        uploads.delete(tempPhoto);
        imageService.remove([pending.files.cover, pending.files.thumb], bookId);
      }
    }
    if (bookId === book.currentId()) await store.sync().catch(() => {});
    throw explained;
  }
}

// 改一改记好的一顿。页面传入打开表单时的值，家人在此期间改过的其他字段会保留。
async function update(mealId, input, editor) {
  await store.ensureLoaded();
  const bookId = editor ? editor.bookId : book.currentId();
  if (bookId !== book.currentId()) throw new Error("已经切到另一本，请重新打开这顿记录");
  const old = editor ? editor.meal : store.getMeal(mealId);
  if (!old || old._id !== mealId) throw new Error("这一顿找不到了，可能已经被删掉了");
  const next = normalizeMeal(Object.assign({}, old, input, {
    photoThumb: input.photo === undefined || input.photo === old.photo ? old.photoThumb : "",
  }));
  const changes = historyChanges(old, next, ["date", "meal", "cook", "note"]);
  const priorRatings = editor
    ? editor.ratings || {}
    : Object.fromEntries(store.listLogs().filter((log) => log.mealId === mealId).map((log) => [log._id, log.rating]));
  const ratings = {};
  Object.entries(input.ratings || {}).forEach(([id, value]) => {
    if (Object.prototype.hasOwnProperty.call(priorRatings, id) && priorRatings[id] !== value) {
      ratings[id] = { before: priorRatings[id], value };
    }
  });
  const cookedAt = dateToTime(next.date);
  const result = await saveHistoryEdit("editHistoryMeal", {
    bookId, id: mealId, changes, ratings, cookedAt, timezoneOffset: new Date(cookedAt).getTimezoneOffset(),
  }, editor || input);
  const meal = normalizeMeal(result.meal);
  if (bookId === book.currentId()) {
    store.putMeal(meal);
    result.logs.forEach((log) => store.putLog(log));
  }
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

module.exports = { listMeals, finish, update, reorder, setFocusDate, takeFocusDate, takeFreshMeal, historyChanges, saveHistoryEdit, uncertainHistoryWrite };
