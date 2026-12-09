// 库存：家里常备的东西（调料、米面、干货……），这本小本本里的人共用，存在 plans 集合里这本的 pantry 那条。
//   items  { key: { name, inStock, updatedAt } }    inStock：false 表示用完了，买菜清单里会提醒
// 买菜清单会自动对比库存：家里有的不再提醒买。
const cloud = require("./cloud");
const { createSharedDoc } = require("./shared-doc");
const { baseName, keyOf } = require("../utils/shopping");

// 一键加入的常用调料
const COMMON_SEASONINGS = [
  "盐", "白糖", "生抽", "老抽", "蚝油", "料酒", "醋", "香油",
  "食用油", "白胡椒粉", "淀粉", "鸡精", "八角", "花椒", "干辣椒", "五香粉",
];

function normalize(doc) {
  const p = { items: {} };
  const items = (doc && doc.items) || {};
  Object.keys(items).forEach((key) => {
    const it = items[key];
    if (it && it.name) p.items[key] = { name: String(it.name), inStock: it.inStock !== false, updatedAt: Number(it.updatedAt) || 0 };
  });
  return p;
}

const doc = createSharedDoc({ id: "pantry", cacheKey: "pantry_cache", label: "库存", normalize });

// { key: { name, inStock } }，买菜清单对比用
function getItems() {
  return JSON.parse(JSON.stringify(doc.current().items));
}

// 列表：家里有的、用完了的，各自按名字排
function list() {
  const items = doc.current().items;
  const all = Object.keys(items).map((key) => Object.assign({ key }, items[key]));
  const byName = (a, b) => a.name.localeCompare(b.name, "zh");
  return { inStock: all.filter((i) => i.inStock).sort(byName), outOfStock: all.filter((i) => !i.inStock).sort(byName) };
}

// 加进库存（已经有的就标成「有」）。names 可以是一个名字或者一组名字；返回加了几样
function add(names) {
  const items = doc.current().items;
  const now = Date.now();
  const added = {};
  [].concat(names).forEach((n) => {
    const name = baseName(n);
    const key = keyOf(name);
    if (!name || (items[key] && items[key].inStock) || added[key]) return;
    added[key] = { name: (items[key] && items[key].name) || name, inStock: true, updatedAt: now };
  });
  const keys = Object.keys(added);
  if (!keys.length) return 0;
  addItems(added, doc.write);
  return keys.length;
}

function addItems(items, write) {
  const keys = Object.keys(items);
  return write(
    (p) => Object.assign(p.items, items),
    (_) => {
      const data = {};
      keys.forEach((key) => {
        data[`items.${key}`] = _.set(items[key]);
      });
      return data;
    }
  );
}

// 备份里的两种库存状态都可以补进来。同名项保留目标本的状态。
async function restore(items) {
  const existing = doc.current().items;
  const added = {};
  items.forEach((item) => {
    const name = baseName(item && item.name);
    const key = keyOf(name);
    if (!name || existing[key] || added[key]) return;
    added[key] = { name, inStock: item.inStock !== false, updatedAt: Number(item.updatedAt) || Date.now() };
  });
  const count = Object.keys(added).length;
  const skipped = items.length - count;
  if (!count) return { written: 0, skipped, failed: 0, message: "" };
  try {
    await addItems(added, doc.writeConfirmed);
    return { written: count, skipped, failed: 0, message: "" };
  } catch (err) {
    return { written: 0, skipped, failed: count, message: cloud.explain(err).message };
  }
}

// 用完了 / 补上了
function setInStock(key, inStock) {
  const item = doc.current().items[key];
  if (!item) return;
  doc.write(
    (p) => {
      p.items[key].inStock = inStock;
      p.items[key].updatedAt = Date.now();
    },
    () => ({ [`items.${key}.inStock`]: inStock, [`items.${key}.updatedAt`]: Date.now() })
  );
}

function remove(key) {
  doc.write(
    (p) => {
      delete p.items[key];
    },
    (_) => ({ [`items.${key}`]: _.remove() })
  );
}

module.exports = {
  COMMON_SEASONINGS,
  getVersion: doc.getVersion,
  sync: doc.sync,
  whenFresh: doc.whenFresh,
  syncIfStale: doc.syncIfStale,
  getItems,
  list,
  add,
  restore,
  setInStock,
  remove,
};
