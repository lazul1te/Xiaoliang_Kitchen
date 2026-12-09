// 一顿饭：开饭时记下的一条 meals 记录。每道做了的菜另外各有一条做菜记录（cook_logs，带 mealId）
const { MEALS, orderNoText, peopleText, dateText } = require("./order");
const { dateValue, toLogCard } = require("./log");

const text = (v) => (v === undefined || v === null ? "" : String(v)).trim();
const quantity = (v) => Math.max(1, parseInt(v, 10) || 1);

// 整理成统一的格式：存进去、读出来都过一遍
function normalizeMeal(m) {
  const now = Date.now();
  return {
    _id: text(m._id),
    no: Number(m.no) > 0 ? Number(m.no) : 0, // 点菜单编号；没下单直接做的是 0
    date: /^\d{4}-\d{2}-\d{2}$/.test(m.date || "") ? m.date : dateValue(Number(m.createdAt) || now),
    meal: MEALS.indexOf(m.meal) >= 0 ? m.meal : "晚饭",
    items: (Array.isArray(m.items) ? m.items : [])
      .map((i) => ({ dishId: text(i && i.dishId), dishName: text(i && i.dishName), qty: quantity(i && i.qty) }))
      .filter((i) => i.dishId),
    flavors: (Array.isArray(m.flavors) ? m.flavors : []).map(text).filter(Boolean),
    note: text(m.note), // 这顿的心得
    orderedBy: text(m.orderedBy),
    cook: text(m.cook),
    photo: text(m.photo), // 整桌照片（大图）
    photoThumb: text(m.photoThumb), // 整桌照片（小图），记录页用
    createdAt: Number(m.createdAt) || now,
    updatedAt: Number(m.updatedAt) || now,
  };
}

// 以仍关联这顿的记录为准。旧快照用于补份数和顺序，记录删掉后对应的菜不再出现。
function mealEntries(meal, logs = []) {
  if (!meal || !meal._id) return [];
  const snapshot = Array.isArray(meal.items) ? meal.items : [];
  const positions = new Map();
  snapshot.forEach((item, index) => {
    if (item && item.dishId) positions.set(item.dishId, index);
  });
  const prefix = `${meal._id}-`;
  return logs
    .filter((log) => log.mealId === meal._id && log.dishId)
    .map((log) => {
      const namedPosition = positions.get(log.dishId);
      const id = text(log._id);
      const suffix = id.startsWith(prefix) ? id.slice(prefix.length) : "";
      // 开饭时生成的记录 ID 带原来的位置；导入时重新分配 ID，可以按菜品匹配快照。
      const slot = /^[1-9]\d*$/.test(suffix) ? Number(suffix) - 1 : snapshot.length;
      const position = slot < snapshot.length ? slot : namedPosition;
      const saved = snapshot[position];
      return {
        log,
        position: position === undefined ? snapshot.length : position,
        item: {
          dishId: log.dishId,
          dishName: log.dishName || (snapshot[namedPosition] || {}).dishName || "这道菜已经删掉了",
          qty: quantity(log.mealQty || (saved && saved.qty)),
        },
      };
    })
    .sort((a, b) => a.position - b.position || a.log.createdAt - b.log.createdAt);
}

function itemsForMeal(meal, logs) {
  return mealEntries(meal, logs).map(({ item }) => item);
}

// 卡片和小票使用同一组记录、份数和顺序。
function mealCard(meal, logs, names) {
  return {
    _id: meal._id,
    title: meal.meal,
    noText: meal.no ? orderNoText(meal.no) : "",
    peopleText: peopleText(meal),
    photo: meal.photoThumb || meal.photo,
    note: meal.note,
    dishes: mealEntries(meal, logs).map(({ log, item }) => {
      const card = toLogCard(Object.assign({}, log, { dishName: item.dishName }), names);
      return Object.assign(card, { qtyText: item.qty > 1 ? `×${item.qty}` : "" });
    }),
  };
}

// 「分享这顿饭」的小票（utils/ticket.js 画）：盖着「已开饭」，每道菜的分数、这顿的心得。
// logs：这顿的做菜记录；names：{ 菜品id: 现在的菜名 }（菜改过名的话用新名字）
function mealTicket(meal, logs, names) {
  return {
    title: meal.no ? "点菜单" : "这一顿",
    noText: meal.no ? orderNoText(meal.no) : "",
    lines: [`${dateText(meal.date)} · ${meal.meal}`].concat(peopleText(meal) ? [peopleText(meal)] : []),
    items: mealEntries(meal, logs).map(({ log, item }) => ({
      name: `${(names && names[item.dishId]) || item.dishName}${item.qty > 1 ? ` ×${item.qty}` : ""}`,
      right: log.rating ? "★".repeat(log.rating) + "☆".repeat(5 - log.rating) : "",
    })),
    notes: meal.note ? [meal.note] : [],
    stamp: "已开饭",
  };
}

module.exports = { normalizeMeal, mealEntries, itemsForMeal, mealCard, mealTicket };
