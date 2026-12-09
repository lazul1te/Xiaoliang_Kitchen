// 从备份文件或中文模板，将内容合并到预览时选中的小本本。
const api = require("./api");
const book = require("./book");
const cloud = require("./cloud");
const store = require("./store");
const imageService = require("./image");
const pantryService = require("./pantry");
const wishService = require("./wish");
const planService = require("./plan");
const { photoReferences } = require("./export");
const { newId } = require("../utils/id");
const { normalizeLog, timeOf } = require("../utils/log");
const { normalizeMeal } = require("../utils/meal");
const { normalizeDish, parseDuration } = require("../utils/dish");

const APP = "nashoucai-xiaobenben";
const FORMAT = 1;
const UNCATEGORIZED = "未分类";
const CLOUD_PHOTO = /^cloud:\/\/[^/]+\/(?:books\/([\w-]+)\/)?(?:covers|thumbs|steps|logs|wishes)\/[^/]+$/;

const array = (v) => (Array.isArray(v) ? v : []);
const record = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const nameOf = (v) => String((v && v.name) || "").trim();
const isPhotoContent = (v) => typeof v === "string" && v.length % 4 !== 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(v);

// ---------- 手写的导入模板（中文字段）→ 和导出文件一样的格式 ----------
const STATUS_NAMES = { 拿手菜: "mastered", 练习中: "learning", 想学: "wish" };
const INGREDIENT_KEYS = [
  ["主料", "main"],
  ["辅料", "side"],
  ["调料", "seasoning"],
];
const NUMBER = "(\\d+\\/\\d+|\\d+(?:\\.\\d+)?)";
const WORD_AMOUNT = /^(.+?)\s*(适量|少许|少量|若干|一点|一把|一小把|半个|半根|一个|一根)$/;

// 「土豆 2个」「番茄 2 个」「鸡蛋2个」「盐 适量」「葱 一把」→ { name, amount, unit, type }
// 末尾括号里的备注算在名字上：「干辣椒 2个（可选）」→ 名字「干辣椒（可选）」、2 个
function parseIngredient(text, type) {
  let s = String(text || "").trim();
  const note = /\s*([（(][^（）()]*[）)])$/.exec(s);
  if (note) s = s.slice(0, note.index).trim();
  const tail = note ? note[1] : "";
  let m = new RegExp(`^(.+?)\\s*${NUMBER}\\s*([^\\d\\s]*)$`).exec(s);
  if (m) return { name: m[1].trim() + tail, amount: m[2], unit: m[3], type };
  m = WORD_AMOUNT.exec(s) || /^(.+)\s+(\S+)$/.exec(s);
  if (m) return { name: m[1].trim() + tail, amount: m[2], unit: "", type };
  return { name: s + tail, amount: "", unit: "", type };
}

function stepOf(v) {
  if (v && typeof v === "object") return { text: String(v["步骤"] || v.text || "").trim(), image: "", timer: parseDuration(v["计时"]) };
  return { text: String(v || "").trim(), image: "", timer: 0 };
}

function fromTemplate(raw) {
  const categories = [];
  const catId = Object.create(null);
  const dishes = raw["菜谱"]
    .filter((d) => d && String(d["菜名"] || "").trim())
    .map((d, i) => {
      const cat = String(d["分类"] || "").trim() || UNCATEGORIZED;
      if (!catId[cat]) {
        catId[cat] = `t-cat-${categories.length + 1}`;
        categories.push({ _id: catId[cat], name: cat, sort: categories.length + 1 });
      }
      const ingredients = [];
      INGREDIENT_KEYS.forEach(([key, type]) => {
        (Array.isArray(d[key]) ? d[key] : []).forEach((t) => {
          const item = parseIngredient(t, type);
          if (item.name) ingredients.push(item);
        });
      });
      return {
        _id: `t-${i + 1}`,
        name: String(d["菜名"]).trim(),
        categoryId: catId[cat],
        status: STATUS_NAMES[String(d["熟练度"] || "").trim()] || "wish",
        difficulty: parseInt(d["难度"], 10) || 0,
        duration: Math.round(parseDuration(d["用时"]) / 60),
        servings: parseInt(d["几人份"], 10) || 0,
        tags: (Array.isArray(d["标签"]) ? d["标签"] : []).map((t) => String(t).trim()).filter(Boolean),
        ingredients,
        steps: (Array.isArray(d["做法"]) ? d["做法"] : []).map(stepOf).filter((st) => st.text),
        tips: String(d["小贴士"] || "").trim(),
        cover: "",
      };
    });
  return { app: APP, format: FORMAT, categories, dishes, logs: [], photos: {} };
}

// 手写的文件常见小错：开头有 BOM（Windows 记事本）、最后一项后面多了逗号，这两种直接容忍；
// 别的错误告诉对方大概在第几行。what：「文件」或「复制的内容」，用在提示里
function parseJson(text, what) {
  const clean = String(text).replace(/^\uFEFF/, "");
  try {
    return JSON.parse(clean);
  } catch (e) {
    try {
      return JSON.parse(clean.replace(/,(\s*[}\]])/g, "$1"));
    } catch (e2) {
      const msg = e2.message || "";
      const lineNo = /line (\d+)/.exec(msg);
      const pos = /position (\d+)/.exec(msg);
      const n = lineNo ? Number(lineNo[1]) : pos ? clean.slice(0, Number(pos[1])).split("\n").length : 0;
      const line = n ? `（第 ${n} 行附近）` : "";
      throw new Error(`${what}格式不对${line}：检查一下引号、逗号、冒号是不是英文半角的，有没有少写逗号`);
    }
  }
}

// 读文件、检查格式，返回 { data, summary }
async function readFile(path) {
  let text;
  try {
    text = wx.getFileSystemManager().readFileSync(path, "utf8");
  } catch (e) {
    throw new Error("文件打不开，可能不是完整的 .json 文件");
  }
  return inspect(parseJson(text, "文件"));
}

// 粘贴导入：复制的文字（备份文件、导入模板的内容），返回 { data, summary }
async function readText(text) {
  if (!String(text || "").trim()) throw new Error("剪贴板里是空的：先把要导入的内容全选复制，再来点「粘贴」");
  return inspect(parseJson(text, "复制的内容"));
}

function checkTarget(id) {
  if (book.currentId() === id) return;
  throw cloud.friendly("正在用的小本本变了，请重新选文件或粘贴内容，确认要导入哪本", "", "BOOK_CHANGED");
}

async function targetBook(expectedId = book.currentId()) {
  if (expectedId) checkTarget(expectedId);
  await store.ensureLoaded();
  const target = book.current();
  if (expectedId) checkTarget(expectedId);
  return target;
}

function hasPlan(plan) {
  return !!(plan && (plan.order || [plan.items, plan.extras, plan.checked, plan.shoppingOverrides].some((part) => Object.keys(record(part)).length)));
}

async function inspect(raw) {
  let data = raw;
  if (data && Array.isArray(data["菜谱"])) data = fromTemplate(data);
  if (!data || data.app !== APP || !Array.isArray(data.dishes)) {
    throw new Error("这不是「拿手菜小本本」的数据：要用「备份到微信」生成的文件，或者照着导入模板写的菜谱");
  }
  if (data.format > FORMAT) throw new Error("这个文件是更新的版本生成的，先把小程序更新到最新再导入");
  const target = await targetBook();
  const existing = new Set(store.listDishes().map((d) => d.name));
  const dishes = data.dishes.filter(nameOf);
  const skipNames = dishes.filter((d) => existing.has(nameOf(d))).map(nameOf);
  const refs = photoReferences(dishes, array(data.logs), array(data.wishes), array(data.meals));
  const photos = record(data.photos);
  const photoCount = Object.values(photos).filter(isPhotoContent).length;
  return {
    data,
    summary: {
      bookId: target._id,
      bookName: target.name,
      sourceName: typeof data.bookName === "string" ? data.bookName : "",
      sourceWarnings: array(data.sources).map(record).filter((s) => s.source === "cache" || s.source === "unavailable").map((s) => s.label).filter(Boolean),
      categoryCount: array(data.categories).filter(nameOf).length,
      dishCount: dishes.length,
      newCount: dishes.length - skipNames.length,
      skipNames,
      logCount: array(data.logs).length,
      mealCount: array(data.meals).length,
      hasPlan: hasPlan(data.plan),
      pantryCount: Object.values(record(data.pantry)).filter(nameOf).length,
      wishCount: array(data.wishes).filter(nameOf).length,
      photoCount,
      photoRefs: refs.filter((ref) => !isPhotoContent(photos[ref])).length,
    },
  };
}

function makeReport() {
  const section = (label) => ({ label, written: 0, skipped: 0, failed: 0, message: "" });
  return {
    categories: section("分类"),
    dishes: section("菜谱"),
    meals: section("按顿记录"),
    logs: section("做菜记录"),
    pantry: section("库存"),
    wishes: section("想吃清单"),
    plan: section("菜篮"),
  };
}

async function restoreRows(rows, section, assertTarget, restore) {
  for (let i = 0; i < rows.length; i++) {
    assertTarget();
    try {
      if (await restore(rows[i], i)) section.written += 1;
      else section.skipped += 1;
    } catch (err) {
      assertTarget();
      section.failed += 1;
      if (!section.message) section.message = cloud.explain(err).message;
    }
  }
}

function ownsPhoto(id, bookId) {
  const match = typeof id === "string" && CLOUD_PHOTO.exec(id);
  return !!match && (match[1] || "legacy") === bookId;
}

function restoreWriter({ bookId, assertTarget, photos }) {
  const missing = new Set();
  const retryable = new Set();
  const refsOf = (collection, data) => collection === "dishes"
    ? [data.cover, ...array(data.steps).map((step) => step.image)]
    : [data.photo];
  const savedRefs = (row) => row ? [row.cover, row.coverThumb, row.photo, row.photoThumb, ...array(row.steps).map((s) => s && s.image)] : [];
  const removeUploads = (ids) => ids.length ? imageService.remove(ids, bookId).catch(() => {}) : Promise.resolve();

  async function restorePhoto(ref, folder, uploaded) {
    if (!ref) return { cover: "", thumb: "" };
    assertTarget();
    let path = "";
    let fs;
    try {
      const base64 = photos[ref];
      if (isPhotoContent(base64)) {
        fs = wx.getFileSystemManager();
        path = `${wx.env.USER_DATA_PATH}/import-${newId()}.jpg`;
        fs.writeFileSync(path, base64, "base64");
        const files = folder === "steps"
          ? { cover: await imageService.uploadPhoto(path, bookId), thumb: "" }
          : await imageService.uploadCover(path, folder, bookId);
        uploaded.push(files.cover, files.thumb);
        return files;
      }
      if (imageService.isCloudFile(ref)) {
        // 同一本的两条记录也需要各用一份照片，删除一条时才不会影响另一条。
        const { fileID } = await api.call("copyBookPhoto", { bookId, fileID: ref, independent: true });
        if (ownsPhoto(fileID, bookId) && fileID !== ref) {
          uploaded.push(fileID);
          return { cover: fileID, thumb: "" };
        }
      }
      missing.add(ref);
    } catch (err) {
      assertTarget();
      if (["NOT_MEMBER", "BOOK_DELETING"].includes(err.code)) throw err;
      retryable.add(ref);
    } finally {
      if (path) {
        try {
          fs.unlinkSync(path);
        } catch (err) {} // 临时图片可能没有写进来。
      }
    }
    return { cover: "", thumb: "" };
  }

  async function write(collection, data, identity = {}) {
    const payload = Object.assign({ collection, bookId, data }, identity);
    const folder = collection === "dishes" ? "covers" : (collection === "wishes" ? "wishes" : "logs");
    const uploaded = [];
    let sending = false;
    try {
      let replaced = [];
      if (refsOf(collection, data).some(Boolean)) {
        const { photos, rowId } = await api.call("restoreBackupRow", Object.assign({ preview: true }, payload));
        payload.previewRowId = rowId;
        replaced = photos.missing || [];
        const [full, thumb] = collection === "dishes" ? ["cover", "coverThumb"] : ["photo", "photoThumb"];
        const files = photos.needsPhoto ? await restorePhoto(data[full], folder, uploaded) : {};
        payload.data = Object.assign({}, data, { [full]: files.cover || "", [thumb]: files.thumb || "" });
        if (collection === "dishes") {
          payload.data.steps = [];
          for (const [i, step] of array(data.steps).entries()) {
            const files = photos.steps.includes(i) ? await restorePhoto(step.image, "steps", uploaded) : {};
            payload.data.steps.push(Object.assign({}, step, { image: files.cover || "" }));
          }
        }
      }
      assertTarget();
      sending = true;
      const result = await api.call("restoreBackupRow", Object.assign(payload, { missing: replaced }));
      const kept = new Set(savedRefs(result.row));
      await removeUploads(uploaded.filter((id) => id && !kept.has(id)));
      return result;
    } catch (err) {
      // 超时或回包丢失时，数据库可能已经使用了这些照片。
      if (!sending || !["NETWORK", "TIMEOUT", "SERVER"].includes(cloud.explain(err).code)) {
        await removeUploads(uploaded.filter(Boolean));
      }
      throw err;
    }
  }

  return { write, missing, retryable };
}

const idOf = (value) => String(value || "").trim();

function sourceIdentity(data, row, i) {
  if (idOf(row._id)) return idOf(row._id);
  // 手写或早期文件可能没有原始编号。同一份文件可安全重试，列表中不同位置仍是不同记录。
  return JSON.stringify([data.exportedAt || 0, idOf(data.bookName).slice(0, 120), i, Number(row.createdAt) || 0,
    row.date || "", timeOf(row.cookedAt), idOf(row.dishId), idOf(row.mealId)]);
}

const originalDates = (row) => ({ createdAt: Number(row.createdAt) || 0, updatedAt: Number(row.updatedAt) || 0 });

function updateCache(index, saved, put) {
  const previous = index.get(saved.row._id);
  if (saved.written || !previous || Number(saved.row.updatedAt) > previous.updatedAt) {
    index.set(saved.row._id, saved.row);
    put(saved.row);
  }
}

function remapPlan(plan, dishId) {
  const counts = (items) => {
    const mapped = {};
    Object.entries(record(items)).forEach(([source, value]) => {
      const id = dishId(source);
      const n = parseInt(value, 10);
      if (id && n > 0) mapped[id] = (mapped[id] || 0) + n;
    });
    return mapped;
  };
  return {
    items: counts(plan.items),
    order: plan.order ? Object.assign({}, plan.order, { items: counts(plan.order.items) }) : null,
    checked: record(plan.checked),
    extras: record(plan.extras),
    shoppingOverrides: record(plan.shoppingOverrides),
  };
}

let restoring = false;

async function importData(data, onProgress, { bookId, detailed = false } = {}) {
  if (restoring) throw new Error("正在导入，等这次完成再试");
  restoring = true;
  const progress = onProgress || (() => {});

  try {
    const target = await targetBook(bookId);
    const assertTarget = () => checkTarget(target._id);
    await store.sync();
    assertTarget();
    const writer = restoreWriter({ bookId: target._id, assertTarget, photos: record(data.photos) });
    const report = makeReport();
    const dishes = data.dishes.filter(nameOf);
    const existingDishes = store.listDishes();
    const names = new Map(existingDishes.map((d) => [d.name, d._id]));
    const currentDishes = new Map(existingDishes.map((d) => [d._id, d]));
    const sourceIds = new Set(dishes.map((d) => idOf(d._id)).filter(Boolean));
    const dishMap = new Map();
    const dishId = (id) => dishMap.get(id) || (currentDishes.has(id) ? id : "");
    const blockingDish = (id) => sourceIds.has(id) && !dishId(id);

    // 分类按备份顺序补齐，包含空分类。无分类的新菜延续「未分类」的导入规则。
    const sourceCategories = array(data.categories).filter(nameOf).sort((a, b) => (a.sort || 0) - (b.sort || 0));
    const categoryNames = new Map(sourceCategories.filter((c) => c._id).map((c) => [c._id, nameOf(c)]));
    const dishCategory = (dish) => categoryNames.get(dish.categoryId) || UNCATEGORIZED;
    const categoryList = new Set(sourceCategories.map(nameOf));
    if (dishes.some((d) => !names.has(nameOf(d)) && dishCategory(d) === UNCATEGORIZED)) categoryList.add(UNCATEGORIZED);
    const existingCategories = store.listCategories();
    const categories = new Map(existingCategories.map((c) => [c.name, c._id]));
    let sort = existingCategories.reduce((max, c) => Math.max(max, c.sort), 0);
    await restoreRows([...categoryList], report.categories, assertTarget, async (name) => {
      if (categories.has(name)) return false;
      progress(`正在恢复分类「${name}」`);
      const saved = await writer.write("categories", { name, sort: ++sort, createdAt: Date.now() });
      assertTarget();
      categories.set(name, saved.row._id);
      const previous = store.listCategories();
      if (!previous.some((c) => c._id === saved.row._id)) store.setCategories(previous.concat(saved.row));
      return saved.written;
    });

    let dishesAdded = 0;
    await restoreRows(dishes, report.dishes, assertTarget, async (d, i) => {
      const name = nameOf(d);
      const targetId = names.get(name);
      const categoryId = categories.get(dishCategory(d));
      if (!targetId && !categoryId) throw new Error(`先恢复分类「${dishCategory(d)}」，再补导这道菜`);
      progress(`正在导入第 ${i + 1}/${dishes.length} 道菜：${name}`);
      const dish = normalizeDish(Object.assign({}, d, { name, categoryId, coverThumb: "", sample: false, updatedAt: Date.now() }));
      const saved = await writer.write("dishes", dish, { existingId: targetId });
      assertTarget();
      dishMap.set(idOf(d._id), saved.row._id);
      names.set(name, saved.row._id);
      updateCache(currentDishes, saved, store.putDish);
      if (saved.inserted) dishesAdded += 1;
      return saved.written;
    });

    const mealMap = new Map();
    const mealItems = new Map();
    const currentMeals = new Map(store.listMeals().map((meal) => [meal._id, meal]));
    const meals = array(data.meals);
    const logs = array(data.logs);
    const logsForMeal = new Map();
    for (const log of logs.filter(Boolean)) {
      const id = idOf(log.mealId);
      if (!id) continue;
      if (!logsForMeal.has(id)) logsForMeal.set(id, []);
      logsForMeal.get(id).push(log);
    }
    await restoreRows(meals, report.meals, assertTarget, async (source, i) => {
      if (!source) return false;
      const m = normalizeMeal(record(source));
      const related = logsForMeal.get(m._id) || [];
      if (!m.items.length) {
        m.items = related.map((log) => ({ dishId: idOf(log.dishId), dishName: idOf(log.dishName), qty: parseInt(log.mealQty, 10) || 1 }))
          .filter((item) => item.dishId || item.dishName);
        if (!m.items.length) return false;
      }
      mealItems.set(m._id, m.items);
      if (m.items.some((it) => blockingDish(it.dishId))) throw new Error("先恢复这顿饭关联的菜谱，再补导这顿饭");
      progress(`正在导入第 ${i + 1}/${meals.length} 顿饭`);
      const items = m.items.map((it) => {
        const id = dishId(it.dishId);
        const log = related.find((record) => idOf(record.dishId) === it.dishId);
        const name = it.dishName || idOf(log && log.dishName) || (currentDishes.get(id) || {}).name || "";
        return Object.assign({}, it, { sourceDishId: it.dishId, sourceDishName: it.dishName, dishId: id, dishName: name });
      });
      const saved = await writer.write("meals", Object.assign({}, m, { items, photoThumb: "" }), {
        sourceId: sourceIdentity(data, source, i), legacy: originalDates(source),
      });
      assertTarget();
      if (m._id) mealMap.set(m._id, saved.row._id);
      updateCache(currentMeals, saved, store.putMeal);
      return saved.written;
    });

    let logsAdded = 0;
    let logsLinked = 0;
    let logsPending = 0;
    const currentLogs = new Map(store.listLogs().map((log) => [log._id, log]));
    await restoreRows(logs, report.logs, assertTarget, async (l, i) => {
      if (!l) return false;
      const originalDishId = idOf(l.dishId);
      const originalMealId = idOf(l.mealId) || idOf(l.pendingMealId);
      if (blockingDish(originalDishId)) throw new Error("先恢复关联的菜谱，再补导这条做菜记录");
      const id = dishId(originalDishId);
      const cookedAt = timeOf(l.cookedAt);
      const mealId = mealMap.get(originalMealId) || "";
      const items = mealItems.get(originalMealId) || [];
      const prefix = `${originalMealId}-`;
      const sourceLogId = idOf(l._id);
      const suffix = originalMealId && sourceLogId.startsWith(prefix) ? sourceLogId.slice(prefix.length) : "";
      const slot = /^[1-9]\d*$/.test(suffix) ? Number(suffix) - 1 : -1;
      const item = items[slot] || items.find((it) => it.dishId === originalDishId) || {};
      const recipe = currentDishes.get(id);
      const name = idOf(l.dishName) || item.dishName || (recipe && recipe.name);
      const legacyPending = originalMealId && JSON.stringify([Number(data.exportedAt) || 0, data.bookName || "", l._id || "", l.mealId || "", l.dishId, cookedAt]);
      progress(`正在导入做菜记录 ${i + 1}/${logs.length}`);
      const log = normalizeLog(Object.assign({}, l, { dishId: id, dishName: name, mealId, photoThumb: "" }));
      const mealQty = parseInt(l.mealQty, 10) || item.qty;
      if (mealQty > 0) log.mealQty = mealQty;
      const saved = await writer.write("cook_logs", Object.assign(log, { sourceDishId: originalDishId, sourceMealId: originalMealId }), {
        sourceId: sourceIdentity(data, l, i), legacyPending,
        legacy: Object.assign(originalDates(l), { dishName: recipe ? recipe.name : idOf(l.dishName), mealQty: parseInt(l.mealQty, 10) || 0 }),
      });
      assertTarget();
      updateCache(currentLogs, saved, store.putLog);
      if (saved.inserted) logsAdded += 1;
      if (saved.linked) logsLinked += 1;
      if (saved.pending) logsPending += 1;
      return saved.written;
    });

    const pantry = Object.values(record(data.pantry)).filter(nameOf);
    if (pantry.length) {
      progress("正在恢复库存…");
      try {
        await pantryService.sync();
        assertTarget();
        Object.assign(report.pantry, await pantryService.restore(pantry));
      } catch (err) {
        assertTarget();
        report.pantry.failed = pantry.length;
        report.pantry.message = cloud.explain(err).message;
      }
    }

    const wishes = array(data.wishes).filter(nameOf);
    if (wishes.length) {
      await restoreRows(wishes, report.wishes, assertTarget, async (w, i) => {
        if (names.has(nameOf(w))) return false;
        progress(`正在导入想吃清单 ${i + 1}/${wishes.length}`);
        const saved = await writer.write("wishes", { name: nameOf(w), note: idOf(w.note), photo: idOf(w.photo), createdAt: Number(w.createdAt) || Date.now() });
        return saved.written;
      });
      assertTarget();
      await wishService.sync().catch(() => {});
    }

    if (hasPlan(data.plan)) {
      await restoreRows([data.plan], report.plan, assertTarget, async (plan) => {
        if (Object.keys(record(plan.items)).concat(Object.keys(record(plan.order && plan.order.items))).some(blockingDish)) {
          throw new Error("先恢复菜篮里的菜谱，再补导菜篮");
        }
        const mapped = remapPlan(plan, dishId);
        if (mapped.order && !Object.keys(mapped.order.items).length && !Object.keys(mapped.items).length) mapped.order = null;
        if (!hasPlan(mapped)) {
          report.plan.message = "备份中的菜篮找不到对应的菜谱";
          return false;
        }
        progress("正在恢复菜篮…");
        const result = await planService.restorePlan(mapped, target._id);
        if (result.restored) return true;
        report.plan.message = result.reason || "菜篮已有内容";
        return false;
      });
    }

    assertTarget();
    const result = {
      added: dishesAdded,
      skipped: report.dishes.skipped + report.dishes.written - dishesAdded,
      logsAdded,
      logsError: report.logs.message || report.meals.message,
    };
    return detailed
      ? Object.assign(result, {
          sections: Object.entries(report).map(([key, section]) => Object.assign({ key }, section)),
          unavailablePhotos: writer.missing.size,
          uncheckedPhotos: writer.retryable.size,
          logsLinked,
          logsPending,
        })
      : result;
  } finally {
    restoring = false;
  }
}

module.exports = { readFile, readText, importData, parseIngredient };
