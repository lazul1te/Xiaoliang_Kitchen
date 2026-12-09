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
const storage = require("../utils/storage");

const APP = "nashoucai-xiaobenben";
const FORMAT = 1;
const SOURCES = [
  { key: "recipes", label: "菜谱和记录", cache: "cloud_cache", service: store },
  { key: "plan", label: "菜篮", cache: "plan_cache", service: planService },
  { key: "pantry", label: "库存", cache: "pantry_cache", service: pantryService },
  { key: "wishes", label: "想吃清单", cache: "wish_cache", service: wishService },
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
  const synced = await Promise.allSettled(SOURCES.map(({ service }) => service.sync().then(() => Date.now())));
  checkBook();
  const plan = planService.getPlan();
  const pantry = pantryService.getItems();
  const wishes = wishService.list();
  const inMemory = {
    recipes: true,
    plan: !!plan.order || [plan.items, plan.checked, plan.extras, plan.shoppingOverrides].some((items) => Object.keys(items || {}).length),
    pantry: Object.keys(pantry).length > 0,
    wishes: wishes.length > 0,
  };
  const sources = SOURCES.map(({ key, label, cache }, i) => {
    const result = synced[i];
    if (result.status === "fulfilled") {
      history[key] = result.value;
      return { key, label, source: "cloud", syncedAt: result.value };
    }
    const hasCache = inMemory[key] || !!storage.get(book.cacheKey(cache, target._id));
    return { key, label, source: hasCache ? "cache" : "unavailable", syncedAt: hasCache ? history[key] || null : null };
  });
  try {
    storage.set(historyKey, history);
  } catch (err) {} // 备份文件仍可生成

  const dishes = store.listDishes();
  const logs = store.listLogs();
  const data = {
    app: APP,
    format: FORMAT,
    exportedAt: Date.now(),
    bookName: target.name,
    sources,
    categories: store.listCategories(),
    dishes,
    logs,
    meals: store.listMeals(),
    plan,
    pantry,
    wishes,
    photos: {}, // 云文件 ID → 照片内容（base64）
  };
  const fs = wx.getFileSystemManager();
  let failedPhotos = 0;
  if (withPhotos) {
    cloud.init();
    const ids = photoIds(dishes, logs, data.wishes, data.meals);
    for (let i = 0; i < ids.length; i++) {
      checkBook();
      progress(`正在打包照片 ${i + 1}/${ids.length}`);
      const id = ids[i];
      let base64 = "";
      try {
        const res = await wx.cloud.downloadFile({ fileID: id });
        base64 = fs.readFileSync(res.tempFilePath, "base64");
      } catch (err) {}
      // 家人上传的文件可能需要请云函数读取。
      if (!base64) base64 = await photo.read(id);
      if (base64) data.photos[id] = base64;
      else failedPhotos += 1;
    }
  }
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
