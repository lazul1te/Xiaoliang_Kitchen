// 从备份文件或中文模板，将内容合并到预览时选中的小本本。
const api = require("./api");
const book = require("./book");
const cloud = require("./cloud");
const db = require("./db");
const store = require("./store");
const imageService = require("./image");
const pantryService = require("./pantry");
const wishService = require("./wish");
const planService = require("./plan");
const { photoReferences } = require("./export");
const { normalizeLog, timeOf } = require("../utils/log");
const { normalizeMeal } = require("../utils/meal");
const { normalizeDish, parseDuration } = require("../utils/dish");

const APP = "nashoucai-xiaobenben";
const FORMAT = 1;
const UNCATEGORIZED = "未分类";
const PHOTO_BATCH = 100;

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

// 验证文件里没打包的原图。检查失败时保留引用，明确提示这部分尚未核实。
async function preparePhotos(data, fs, temps, assertTarget) {
  const photos = record(data.photos);
  const referenced = photoReferences(data.dishes, array(data.logs), array(data.wishes), array(data.meals));
  const withContent = new Set(referenced.filter((ref) => isPhotoContent(photos[ref])));
  const refs = referenced.filter((ref) => !withContent.has(ref));
  const missing = new Set(refs.filter((ref) => !imageService.isCloudFile(ref)));
  const cloudRefs = refs.filter(imageService.isCloudFile);
  let unchecked = 0;
  for (let i = 0; i < cloudRefs.length; i += PHOTO_BATCH) {
    assertTarget();
    const ids = cloudRefs.slice(i, i + PHOTO_BATCH);
    try {
      const res = await api.call("urls", { fileIDs: ids });
      const unavailable = new Set(array(res.missing).concat(array(res.denied)));
      ids.forEach((id) => {
        if (unavailable.has(id)) missing.add(id);
        else if (!res.urls || !res.urls[id]) unchecked += 1;
      });
    } catch (err) {
      unchecked += ids.length;
    }
  }
  const paths = new Map();
  const toLocal = (ref) => {
    if (withContent.has(ref)) {
      if (paths.has(ref)) return paths.get(ref);
      const path = `${wx.env.USER_DATA_PATH}/import-${temps.length}.jpg`;
      temps.push(path);
      fs.writeFileSync(path, photos[ref], "base64");
      paths.set(ref, path);
      return path;
    }
    return imageService.isCloudFile(ref) && !missing.has(ref) ? ref : "";
  };
  return { toLocal, unavailable: missing.size, unchecked };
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

async function withUploads(toLocal, assertTarget, save) {
  const uploaded = [];
  const cover = async (ref, folder) => {
    const path = toLocal(ref);
    if (!path || imageService.isCloudFile(path)) return { cover: path, thumb: "" };
    assertTarget();
    const files = await imageService.uploadCover(path, folder);
    uploaded.push(files.cover, files.thumb);
    return files;
  };
  const step = async (ref) => {
    const path = toLocal(ref);
    if (!path || imageService.isCloudFile(path)) return path;
    assertTarget();
    const fileID = await imageService.uploadPhoto(path);
    uploaded.push(fileID);
    return fileID;
  };
  try {
    return await save(cover, step);
  } catch (err) {
    // 网络错误可能发生在写入已经成功之后，此时要保留记录引用的照片。
    const error = cloud.explain(err);
    if (uploaded.length && error.code !== "NETWORK" && error.code !== "TIMEOUT") await imageService.remove(uploaded);
    throw err;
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
  const temps = [];
  let fs;

  try {
    const target = await targetBook(bookId);
    const assertTarget = () => checkTarget(target._id);
    const collection = (name) => db.collection(name, target._id);
    await store.sync();
    assertTarget();
    fs = wx.getFileSystemManager();
    progress("正在检查备份里的照片…");
    const photos = await preparePhotos(data, fs, temps, assertTarget);
    const report = makeReport();
    const dishes = data.dishes.filter(nameOf);
    const existingDishes = store.listDishes();
    const names = new Map(existingDishes.map((d) => [d.name, d._id]));
    const targetIds = new Set(existingDishes.map((d) => d._id));
    const sourceIds = new Set(dishes.map((d) => d._id).filter(Boolean));
    const dishMap = new Map();
    const dishId = (id) => (id && (dishMap.get(id) || (targetIds.has(id) ? id : ""))) || "";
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
      const category = { name, sort: ++sort, createdAt: Date.now() };
      const { _id } = await collection("categories").add({ data: category });
      categories.set(name, _id);
      if (book.currentId() === target._id) store.setCategories(store.listCategories().concat(Object.assign(category, { _id })));
      return true;
    });

    await restoreRows(dishes, report.dishes, assertTarget, async (d, i) => {
      const name = nameOf(d);
      if (names.has(name)) {
        dishMap.set(d._id, names.get(name));
        return false;
      }
      const categoryId = categories.get(dishCategory(d));
      if (!categoryId) throw new Error(`先恢复分类「${dishCategory(d)}」，再补导这道菜`);
      progress(`正在导入第 ${i + 1}/${dishes.length} 道菜：${name}`);
      // 明确指定目标本，避免上传照片期间换本后把菜写到另一个本本。
      await withUploads(photos.toLocal, assertTarget, async (cover, step) => {
        const files = await cover(d.cover, "covers");
        const steps = [];
        for (const st of array(d.steps).filter(Boolean)) {
          steps.push(Object.assign({}, st, { image: await step(st.image) }));
        }
        const dish = normalizeDish(Object.assign({}, d, {
          name,
          categoryId,
          cover: files.cover,
          coverThumb: files.thumb,
          steps,
          sample: false,
          updatedAt: Date.now(),
        }));
        delete dish._id;
        assertTarget();
        const { _id } = await collection("dishes").add({ data: dish });
        dishMap.set(d._id, _id);
        names.set(name, _id);
        if (book.currentId() === target._id) store.putDish(Object.assign(dish, { _id }));
      });
      return true;
    });

    const mealMap = new Map();
    const meals = array(data.meals);
    const mealTimes = new Map(store.listMeals().map((m) => [`${m.date}/${m.createdAt}`, m._id]));
    await restoreRows(meals, report.meals, assertTarget, async (source, i) => {
      const m = normalizeMeal(record(source));
      if (m.items.some((it) => blockingDish(it.dishId))) throw new Error("先恢复这顿饭关联的菜谱，再补导这顿饭");
      const items = m.items.map((it) => Object.assign({}, it, { dishId: dishId(it.dishId) })).filter((it) => it.dishId);
      if (!items.length) return false;
      const timeKey = `${m.date}/${m.createdAt}`;
      if (mealTimes.has(timeKey)) {
        mealMap.set(m._id, mealTimes.get(timeKey));
        return false;
      }
      progress(`正在导入第 ${i + 1}/${meals.length} 顿饭`);
      await withUploads(photos.toLocal, assertTarget, async (cover) => {
        const files = await cover(m.photo, "logs");
        const meal = Object.assign({}, m, { items, photo: files.cover, photoThumb: files.thumb });
        delete meal._id;
        assertTarget();
        const { _id } = await collection("meals").add({ data: meal });
        mealMap.set(m._id, _id);
        mealTimes.set(timeKey, _id);
        if (book.currentId() === target._id) store.putMeal(Object.assign(meal, { _id }));
      });
      return true;
    });

    const logs = array(data.logs);
    const byDish = new Map();
    const rememberLog = (log) => {
      if (!byDish.has(log.dishId)) byDish.set(log.dishId, []);
      byDish.get(log.dishId).push(log);
    };
    store.listLogs().forEach(rememberLog);
    let logsLinked = 0;
    await restoreRows(logs, report.logs, assertTarget, async (l, i) => {
      if (!l) return false;
      const id = dishId(l.dishId);
      if (!id) return false;
      const cookedAt = timeOf(l.cookedAt);
      const matching = byDish.get(id) || [];
      const same = matching.find((x) => x.cookedAt === cookedAt);
      const mealId = mealMap.get(l.mealId) || "";
      const pendingMealImport = JSON.stringify([Number(data.exportedAt) || 0, data.bookName || "", l._id || "", l.mealId || "", l.dishId, cookedAt]);
      if (same || matching.some((x) => Math.abs(x.cookedAt - cookedAt) < 60 * 1000)) {
        if (!same || same.mealId || !mealId) return false;
        const original = await db.findOne("cook_logs", same._id, target._id);
        // 只修复这份备份先前写入、当时还没有整顿记录的做菜记录。
        if (!original || original.mealId || original.pendingMealImport !== pendingMealImport) return false;
        assertTarget();
        const data = { mealId, pendingMealImport: db.command().remove() };
        const res = await collection("cook_logs").doc(same._id).update({ data });
        if (!res.stats.updated) throw cloud.notWritten();
        Object.assign(same, { mealId, mealQty: original.mealQty });
        logsLinked += 1;
        if (book.currentId() === target._id) store.putLog(same);
        return true;
      }
      progress(`正在导入做菜记录 ${i + 1}/${logs.length}`);
      await withUploads(photos.toLocal, assertTarget, async (cover) => {
        const files = await cover(l.photo, "logs");
        const dish = store.getDish(id);
        const log = normalizeLog(Object.assign({}, l, { dishId: id, dishName: dish ? dish.name : l.dishName, mealId, photo: files.cover, photoThumb: files.thumb }));
        const doc = Object.assign({}, log);
        delete doc._id;
        if (l.mealId && !mealId) {
          doc.pendingMealImport = pendingMealImport;
          const qty = parseInt(l.mealQty, 10);
          if (qty > 0) doc.mealQty = qty;
        }
        assertTarget();
        const { _id } = await collection("cook_logs").add({ data: doc });
        log._id = _id;
        rememberLog(log);
        if (book.currentId() === target._id) store.putLog(log);
      });
      return true;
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
      try {
        await wishService.sync();
        assertTarget();
        const wishNames = new Set(wishService.list().map((w) => nameOf(w)));
        await restoreRows(wishes, report.wishes, assertTarget, async (w, i) => {
          const name = nameOf(w);
          if (wishNames.has(name) || names.has(name)) return false;
          progress(`正在导入想吃清单 ${i + 1}/${wishes.length}`);
          await wishService.save(Object.assign({}, w, { key: "", name, photo: photos.toLocal(w.photo) }), { bookId: target._id });
          wishNames.add(name);
          return true;
        });
      } catch (err) {
        assertTarget();
        report.wishes.failed = wishes.length;
        report.wishes.message = cloud.explain(err).message;
      }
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
      added: report.dishes.written,
      skipped: report.dishes.skipped,
      logsAdded: report.logs.written - logsLinked,
      logsError: report.logs.message || report.meals.message,
    };
    return detailed
      ? Object.assign(result, {
          sections: Object.entries(report).map(([key, section]) => Object.assign({ key }, section)),
          unavailablePhotos: photos.unavailable,
          uncheckedPhotos: photos.unchecked,
          logsLinked,
        })
      : result;
  } finally {
    temps.forEach((path) => {
      try {
        fs.unlinkSync(path);
      } catch (err) {}
    });
    restoring = false;
  }
}

module.exports = { readFile, readText, importData, parseIngredient };
