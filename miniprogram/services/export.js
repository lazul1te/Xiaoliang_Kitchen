// 数据导出：把正在用的这本小本本里的菜谱、分类、做菜记录、开饭记下的每一顿、菜篮、库存、想吃清单打包成一个 .json 文件，
// 可以选择把照片也一起打包。
const store = require("./store");
const planService = require("./plan");
const pantryService = require("./pantry");
const wishService = require("./wish");
const photo = require("./photo");
const imageService = require("./image");
const cloud = require("./cloud");
const book = require("./book");
const db = require("./db");
const { normalizeDish } = require("../utils/dish");
const { normalizeLog, sortLogs, cookedAtForMeal, timeOf } = require("../utils/log");
const { normalizeMeal } = require("../utils/meal");
const storage = require("../utils/storage");

const APP = "nashoucai-xiaobenben";
const FORMAT = 1;
const MAX_SNAPSHOT_ATTEMPTS = 3;
const SOURCES = [
  {
    key: "recipes", label: "菜谱和记录", cache: "cloud_cache", load: loadRecipes,
    read: () => ({ categories: store.listCategories(), dishes: store.listDishes(), logs: store.listLogs(), meals: store.listMeals() }),
  },
  { key: "plan", label: "菜篮", cache: "plan_cache", service: planService, read: () => planService.getPlan() },
  { key: "pantry", label: "库存", cache: "pantry_cache", service: pantryService, read: () => pantryService.getItems() },
  { key: "wishes", label: "想吃清单", cache: "wish_cache", service: wishService, read: () => wishService.list() },
];

const pad = (n) => (n < 10 ? `0${n}` : String(n));

// 菜品成品照、步骤照片、做菜记录、每一顿的整桌照片和想吃清单的照片（小图可以重新生成，不带）
function photoReferences(dishes, logs, wishes, meals) {
  const ids = new Set();
  const add = (id) => {
    if (typeof id === "string" && id) ids.add(id);
  };
  dishes.filter(Boolean).forEach((d) => {
    add(d.cover);
    (Array.isArray(d.steps) ? d.steps : []).forEach((s) => add(s && s.image));
  });
  logs.concat(wishes, meals).filter(Boolean).forEach((row) => add(row.photo));
  return [...ids];
}

function photoIds(dishes, logs, wishes, meals) {
  return photoReferences(dishes, logs, wishes, meals).filter(imageService.isCloudFile);
}

// 导出页上显示的概况
async function summary() {
  await store.ensureLoaded();
  const dishes = store.listDishes();
  const logs = store.listLogs();
  return {
    categoryCount: store.listCategories().length,
    dishCount: dishes.length,
    logCount: logs.length,
    photoCount: photoIds(dishes, logs, wishService.list(), store.listMeals()).length,
  };
}

function hasData(key, value) {
  if (key === "recipes") return true; // ensureLoaded 已经拿到数据，可能是一本空本本。
  if (key === "plan") return !!value.order || [value.items, value.checked, value.extras, value.shoppingOverrides]
    .some((items) => Object.keys(items || {}).length);
  return Object.keys(value).length > 0;
}

async function loadRecipes(bookId, snapshotTime) {
  const rows = await db.loadBook(bookId);
  // 老记录可能缺时间字段。两次读取用同一个默认时间，避免格式化本身看起来像资料更新。
  const dates = (row, fallback = snapshotTime) => {
    const createdAt = Number(row.createdAt) || fallback;
    return Object.assign({}, row, { createdAt, updatedAt: Number(row.updatedAt) || createdAt });
  };
  const meals = rows.meals.map((meal) => normalizeMeal(dates(meal))).sort((a, b) => b.createdAt - a.createdAt);
  const mealById = new Map(meals.map((meal) => [meal._id, meal]));
  const counts = new Map();
  const logs = sortLogs(rows.cook_logs.map((row) => {
    const cookedAt = timeOf(row.cookedAt) || Number(row.createdAt) || snapshotTime;
    const log = normalizeLog(Object.assign(dates(row, cookedAt), { cookedAt }));
    if (row.pendingBackupMeal && !log.mealId) {
      log.pendingMealId = row.pendingBackupMeal;
      if (row.mealQty > 0) log.mealQty = row.mealQty;
    }
    const stat = counts.get(log.dishId) || { cookCount: 0, lastCookedAt: 0 };
    counts.set(log.dishId, Object.assign(stat, {
      cookCount: stat.cookCount + 1,
      lastCookedAt: Math.max(stat.lastCookedAt, cookedAtForMeal(log, mealById.get(log.mealId))),
    }));
    return log;
  }));
  const categories = rows.categories.map((row) => ({
    _id: row._id, name: String(row.name || "").trim(), sort: Number(row.sort) || 0, createdAt: Number(row.createdAt) || 0,
  })).sort((a, b) => a.sort - b.sort || a.createdAt - b.createdAt);
  const dishes = rows.dishes.map((row) => Object.assign(normalizeDish(dates(row)), counts.get(row._id) || { cookCount: 0, lastCookedAt: null }))
    .sort((a, b) => a.createdAt - b.createdAt);
  return { categories, dishes, logs, meals };
}

async function readSource({ key, label, cache, service, read, load }, bookId, history, snapshotTime, previous) {
  try {
    const value = load ? await load(bookId, snapshotTime) : await service.sync().then(read);
    return { value, info: { key, label, source: "cloud", syncedAt: Date.now() } };
  } catch (err) {
    const value = previous ? previous.value : read();
    const hasCache = previous || hasData(key, value) || !!storage.get(book.cacheKey(cache, bookId));
    const syncedAt = previous ? previous.info.syncedAt : history[key] || null;
    return { value, info: { key, label, source: hasCache ? "cache" : "unavailable", syncedAt: hasCache ? syncedAt : null } };
  }
}

// 生成导出文件，返回 { filePath, fileName, size, photoCount, failedPhotos }。
// onProgress(文字) 用来在页面上显示进度
async function buildFile({ withPhotos, onProgress, bookId }) {
  const progress = onProgress || (() => {});
  const expectedId = bookId || book.currentId();
  progress("正在刷新这本的数据…");
  await store.ensureLoaded();
  const target = book.current();
  const checkBook = () => {
    if (book.currentId() !== target._id || (expectedId && expectedId !== target._id)) {
      throw new Error("正在用的小本本变了，请回到要备份的本本再生成");
    }
  };
  checkBook();

  const historyKey = book.cacheKey("backup_sync", target._id);
  const history = Object.assign({}, storage.get(historyKey));
  const snapshotTime = Date.now();
  let parts = await Promise.all(SOURCES.map((source) => readSource(source, target._id, history, snapshotTime)));
  checkBook();
  // 分页读和打包照片需要时间。复读在线来源，确认这段时间内没有漏掉家人刚改的数据。
  let data;
  let failedPhotos = 0;
  const fs = wx.getFileSystemManager();
  const packed = new Map();
  for (let attempt = 1; attempt <= MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    const [recipes, plan, pantry, wishes] = parts.map((part) => part.value);
    data = Object.assign({ app: APP, format: FORMAT, bookName: target.name }, recipes, { plan, pantry, wishes, photos: {} });
    failedPhotos = 0;
    if (withPhotos) {
      cloud.init();
      const ids = photoIds(data.dishes, data.logs, wishes, data.meals);
      for (let i = 0; i < ids.length; i++) {
        checkBook();
        progress(`正在打包照片 ${i + 1}/${ids.length}`);
        const id = ids[i];
        let base64 = packed.get(id);
        if (!base64) {
          try {
            const res = await wx.cloud.downloadFile({ fileID: id });
            base64 = fs.readFileSync(res.tempFilePath, "base64");
          } catch (err) {} // 家人上传的文件可能需要请云函数读取。
          if (!base64) base64 = await photo.read(id);
          if (base64) packed.set(id, base64);
        }
        if (base64) data.photos[id] = base64;
        else failedPhotos += 1;
      }
    }
    progress("正在核对本本的数据…");
    checkBook();
    const checked = await Promise.all(SOURCES.map((source, i) => parts[i].info.source === "cloud"
      ? readSource(source, target._id, history, snapshotTime, parts[i]) : parts[i]));
    checkBook();
    const changed = parts.some((part, i) => JSON.stringify(part.value) !== JSON.stringify(checked[i].value));
    parts = checked;
    if (!changed) break;
    if (attempt === MAX_SNAPSHOT_ATTEMPTS) throw new Error("生成期间本本内容有变化，请重新生成备份");
    progress("本本刚有更新，正在重新读取…");
  }
  const sources = parts.map(({ info }) => info);
  sources.forEach((source) => {
    if (source.syncedAt) history[source.key] = source.syncedAt;
  });
  try {
    storage.set(historyKey, history);
  } catch (err) {} // 备份文件仍可生成

  data.sources = sources;
  data.exportedAt = Date.now();
  progress("正在生成文件…");
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  checkBook();
  const bookName = target.name.replace(/[\\/:*?"<>|\s]/g, "");
  const filePath = `${wx.env.USER_DATA_PATH}/nashoucai-backup.json`;
  fs.writeFileSync(filePath, JSON.stringify(data), "utf8");
  return {
    filePath,
    bookName: target.name,
    sources,
    fileName: `拿手菜小本本备份-${bookName ? `${bookName}-` : ""}${stamp}.json`,
    size: fs.statSync(filePath).size,
    photoCount: Object.keys(data.photos).length,
    failedPhotos,
  };
}

module.exports = { summary, buildFile, photoReferences };
