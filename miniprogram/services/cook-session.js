// 一起做的进度：只存在这台手机上（不传云上，每本小本本各存一份），退出了、微信被关了，回来能接着做。开饭记下来以后清掉。
//   dishIds  一起做的菜（按建议的先后）
//   entries  { 菜品id: { dish, qty } }   开始做时的原料、步骤和份数
//   tab      正在看哪个："prep" 备菜，或者菜品 id
//   pos      { 菜品id: 第几步 }
//   done     { 菜品id: 份数 }   已做好的份数
//   prep     { 原料key: true }  备好了的
//   timers   { "菜品id:第几步": { remaining, running, endAt } }   按结束时间算，回来补算
const storage = require("../utils/storage");
const book = require("./book");

const KEY = "cook_session";

function sessionAt(key) {
  const s = storage.get(key);
  if (!s || !Array.isArray(s.dishIds)) return null;
  const done = {};
  for (const [id, qty] of Object.entries(s.done || {})) {
    // 旧版只记是否做好。先按一份恢复，开饭时可以核对调整。
    if (qty === true) done[id] = 1;
    else if (Number.isSafeInteger(qty) && qty > 0) done[id] = qty;
  }
  return {
    orderId: s.orderId || "",
    dishIds: s.dishIds,
    entries: s.entries || {},
    tab: s.tab || "prep",
    pos: s.pos || {},
    done,
    prep: s.prep || {},
    timers: s.timers || {},
    startedAt: Number(s.startedAt) || 0,
  };
}

function load(order, bookId = book.currentId()) {
  if (!order) return null;
  const session = sessionAt(book.cacheKey(KEY, bookId));
  if (!session) return null;
  if (session.orderId) return session.orderId === order.id ? session : null;
  // 旧版只记时间。只接回当时已经存在的旧单，重新下单后从头开始。
  return order.id.startsWith("legacy-") && order.orderedAt && session.startedAt >= order.orderedAt ? session : null;
}

function saveAt(key, session) {
  try {
    storage.set(key, Object.assign({}, session, { updatedAt: Date.now() }));
  } catch (e) {} // 存不下也不影响做菜，只是退出后不能接着做
}

function save(session, order, bookId) {
  if (order) saveAt(book.cacheKey(KEY, bookId), Object.assign({}, session, { orderId: order.id }));
}

function clear(order, bookId = book.currentId()) {
  if (!order || load(order, bookId)) storage.remove(book.cacheKey(KEY, bookId));
}

function soloKey(dishId, bookId) {
  return book.cacheKey(`solo_cook_${dishId}`, bookId);
}

function loadSolo(dishId, bookId) {
  return sessionAt(soloKey(dishId, bookId));
}

function saveSolo(session, dishId, bookId) {
  saveAt(soloKey(dishId, bookId), session);
}

function clearSolo(dishId, bookId) {
  storage.remove(soloKey(dishId, bookId));
}

// 菜篮页的「继续做菜」：还有没做完的、菜还在菜篮里 → { done, total }，没有返回 null
function progress(basket, order) {
  const s = load(order);
  if (!s) return null;
  const ids = s.dishIds.filter((id) => basket[id]);
  if (!ids.length) return null;
  return { done: ids.filter((id) => s.done[id]).length, total: ids.length };
}

module.exports = { load, save, clear, progress, loadSolo, saveSolo, clearSolo };
