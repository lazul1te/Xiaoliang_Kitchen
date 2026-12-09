// 开饭啦：这顿做了哪些菜（没做的取消勾选，留在菜篮下次做）、整桌照片、每道菜打个分、掌勺、心得，一次记下来。
// 先下单再开饭：从菜篮「做好了，开饭」、一起做或忘了开饭的提醒（?date=那天）进来，有做菜进度时按进度填份数。
// 每道做了的菜各记一条做菜记录，日期默认是点菜单上那天；记好以后点菜单的编号就用掉了，一起做的进度清掉。
// ?id=这一顿：改一改记好的一顿（整桌照片、哪天、哪一顿、掌勺、心得、每道菜的分数），做了哪些菜不能改
const dishService = require("../../services/dish");
const bookService = require("../../services/book");
const planService = require("../../services/plan");
const mealService = require("../../services/meal");
const logService = require("../../services/log");
const imageService = require("../../services/image");
const cookSession = require("../../services/cook-session");
const storage = require("../../utils/storage");
const ui = require("../../utils/ui");
const { dateValue } = require("../../utils/log");
const { mealEntries } = require("../../utils/meal");
const { MEALS, dateText, orderNoText, recentNames } = require("../../utils/order");

const COOK_NAME_KEY = "cook_name"; // 这台手机上次写的掌勺（打卡页、菜篮也用）

function servingDish(dish, availableQty, { qty = availableQty, checked = false, rating = 0 } = {}) {
  return { id: dish._id, dishId: dish._id, name: dish.name, availableQty, qty: Math.min(availableQty, qty), checked, rating };
}

Page({
  data: {
    ready: false,
    dishes: [], // 菜篮里的菜 [{ dishId, name, availableQty, qty, checked, rating }]，qty 是这顿勾选的份数
    madeCount: 0, // 勾上了几道
    photo: "", // 整桌照片（手机上的临时文件）
    date: "",
    today: "",
    yesterday: "",
    dateLabel: "",
    meal: "",
    meals: MEALS,
    cook: "",
    names: [], // 以前写过的名字，点一下就行
    note: "",
    orderText: "", // 「点菜单 No.012」
    isEdit: false, // 改一改记好的一顿
    stars: [1, 2, 3, 4, 5],
  },

  async onLoad(options = {}) {
    if (options.id) {
      await this.loadMeal(options.id);
      return;
    }
    let dishes;
    let logs = [];
    try {
      dishes = await dishService.listDishes();
      this.bookId = bookService.currentId();
      logs = await logService.listLogs().catch(() => []);
      await planService.sync().catch(() => {});
    } catch (err) {
      await ui.alert("没读到数据", ui.errorText(err));
      wx.navigateBack();
      return;
    }
    if (this.bookId !== bookService.currentId()) {
      wx.navigateBack();
      return;
    }
    const plan = planService.getPlan();
    const planned = dishes.filter((d) => plan.items[d._id]);
    if (!planned.length) {
      await ui.alert("菜篮是空的", "先去菜单点几道菜，做好了再来记");
      wx.navigateBack();
      return;
    }
    const order = plan.order;
    if (!order || (options.orderId && options.orderId !== order.id)) {
      // 点菜单撤掉了（可能是家人在别的手机上撤的）
      await ui.alert(
        options.orderId ? "这张点菜单已结束" : "还没下单",
        options.orderId ? "回点菜单看看现在进行到哪了" : "先下单，做好了再来开饭"
      );
      wx.navigateBack();
      return;
    }
    const now = Date.now();
    const today = dateValue(now);
    // 日期：忘了开饭时是点菜单那天；点的是以后的日子但今天就做了，记在今天
    const want = options.date || order.date;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(want) && want <= today ? want : today;
    const cook = order.cook || storage.get(COOK_NAME_KEY) || "";
    const session = cookSession.load(order, this.bookId);
    const done = session ? session.done : {};
    const someDone = planned.some((dish) => done[dish._id]);
    const started = new Set(session ? session.dishIds : []);
    this.photoUploads = new Map();
    this.basket = plan.items;
    this.order = order;
    this.setData({
      ready: true,
      dishes: planned.map((dish) => {
        const id = dish._id;
        const availableQty = plan.items[id];
        if (!session) return servingDish(dish, availableQty, { checked: true });
        // 补勾未标记完成的菜时，也优先用开做时的份数。
        const entry = session.entries[id];
        const qty = done[id] || (entry && entry.qty) || availableQty;
        const checked = someDone ? !!done[id] : started.has(id);
        return servingDish(dish, availableQty, { qty, checked });
      }),
      date,
      today,
      yesterday: dateValue(now - 24 * 3600 * 1000),
      dateLabel: dateText(date),
      meal: order.meal,
      cook,
      names: recentNames([cook, storage.get(COOK_NAME_KEY), order.orderedBy].concat(bookService.memberNames(), logs.map((l) => l.cook))),
      orderText: `点菜单 ${orderNoText(order.no)}`,
    });
    this.countMade();
  },

  // 改一改：读出记好的这一顿和它的做菜记录
  async loadMeal(id) {
    let meal;
    let bookId;
    let logs = [];
    let dishes = [];
    try {
      meal = (await mealService.listMeals()).find((m) => m._id === id);
      bookId = bookService.currentId();
      logs = await logService.listLogs();
      dishes = await dishService.listDishes();
    } catch (err) {
      await ui.alert("没读到数据", ui.errorText(err));
      wx.navigateBack();
      return;
    }
    if (bookId !== bookService.currentId()) {
      wx.navigateBack();
      return;
    }
    const mine = mealEntries(meal, logs);
    if (!mine.length) {
      await ui.alert("这一顿找不到了", "可能已经被删掉了");
      wx.navigateBack();
      return;
    }
    const names = new Map(dishes.map(({ _id, name }) => [_id, name]));
    const now = Date.now();
    wx.setNavigationBarTitle({ title: "改一改这一顿" });
    this.mealId = id;
    this.mealEdit = {
      bookId,
      meal,
      ratings: Object.fromEntries(mine.map(({ log }) => [log._id, log.rating])),
    };
    this.setData({
      ready: true,
      isEdit: true,
      dishes: mine.map(({ log, item }) => ({
        id: log._id, dishId: item.dishId, name: names.get(item.dishId) || item.dishName, qty: item.qty, checked: true, rating: log.rating,
      })),
      photo: meal.photo,
      date: meal.date,
      today: dateValue(now),
      yesterday: dateValue(now - 24 * 3600 * 1000),
      dateLabel: dateText(meal.date),
      meal: meal.meal,
      cook: meal.cook,
      note: meal.note,
      names: recentNames([meal.cook, storage.get(COOK_NAME_KEY), meal.orderedBy].concat(bookService.memberNames(), logs.map((l) => l.cook))),
    });
    this.countMade();
  },

  countMade() {
    this.setData({ madeCount: this.data.dishes.filter((d) => d.checked).length });
  },

  // ---------- 表单 ----------

  async onChoosePhoto() {
    const path = await imageService.choose();
    if (path) this.setData({ photo: path });
  },

  onRemovePhoto() {
    this.setData({ photo: "" });
  },

  onToggleDish(e) {
    if (this.data.isEdit) return; // 记好的一顿不改做了哪些菜，要删某道菜去它自己的记录里删
    const i = e.currentTarget.dataset.i;
    this.setData({ [`dishes[${i}].checked`]: !this.data.dishes[i].checked });
    this.countMade();
  },

  onChangeQty(e) {
    if (this.data.isEdit) return;
    const { i, delta } = e.currentTarget.dataset;
    const dish = this.data.dishes[i];
    if (!dish || !dish.checked || (delta !== -1 && delta !== 1)) return;
    const qty = Math.max(1, Math.min(dish.availableQty, dish.qty + delta));
    this.setData({ [`dishes[${i}].qty`]: qty });
  },

  // 再点一下同一颗星，就是不打分
  onStar(e) {
    const { i, value } = e.currentTarget.dataset;
    this.setData({ [`dishes[${i}].rating`]: this.data.dishes[i].rating === value ? 0 : value });
  },

  onQuickDate(e) {
    const date = e.currentTarget.dataset.date;
    this.setData({ date, dateLabel: dateText(date) });
  },

  onDateChange(e) {
    this.setData({ date: e.detail.value, dateLabel: dateText(e.detail.value) });
  },

  onPickMeal(e) {
    this.setData({ meal: e.currentTarget.dataset.meal });
  },

  // 再点一下同一个名字就是不填
  onPickCook(e) {
    const name = e.currentTarget.dataset.name;
    this.setData({ cook: this.data.cook === name ? "" : name });
  },

  async onAddCook() {
    const name = await ui.prompt({ title: "谁掌勺", placeholder: "写个名字" });
    if (!name) return;
    if (name.length > 10) {
      ui.toast("最多 10 个字");
      return;
    }
    this.setData({ cook: name, names: recentNames([name].concat(this.data.names)) });
  },

  onNoteInput(e) {
    this.setData({ note: e.detail.value });
  },

  // ---------- 记下来 ----------

  async refreshOrder() {
    await planService.sync().catch(() => {});
    const { order, items } = planService.getPlan();
    if (bookService.currentId() !== this.bookId || !order || order.id !== this.order.id) {
      wx.navigateBack();
      return;
    }
    const dishes = await dishService.listDishes();
    if (bookService.currentId() !== this.bookId) {
      wx.navigateBack();
      return;
    }
    this.order = order;
    this.basket = items;
    const current = new Map(this.data.dishes.map((row) => [row.dishId, row]));
    this.setData({
      dishes: dishes.filter((dish) => items[dish._id]).map((dish) => servingDish(dish, items[dish._id], current.get(dish._id))),
    });
    this.countMade();
  },

  async onSave() {
    if (this.saving) return;
    if (this.data.isEdit) {
      await this.saveEdit();
      return;
    }
    const made = this.data.dishes.filter((d) => d.checked);
    if (!made.length) {
      ui.toast("勾上这顿做了的菜");
      return;
    }
    this.saving = true;
    wx.showLoading({ title: "正在记下来", mask: true });
    const { date, meal, cook, note, photo } = this.data;
    const input = {
      date, meal, cook, note, photo,
      order: this.order,
      bookId: this.bookId,
      uploads: this.photoUploads,
      expectedItems: this.basket,
      dishes: made.map((d) => ({ dishId: d.dishId, qty: d.qty, rating: d.rating })),
    };
    let result;
    try {
      result = await mealService.finish(input).catch(async (err) => {
        if (err.code !== "BASKET_CHANGED") throw err;
        wx.hideLoading();
        const ok = await ui.confirm({
          title: "家人刚改过菜篮",
          content: "可以按这页勾选的菜和份数记下来，剩下的菜会留在菜篮里。也可以先看一眼更新后的菜篮。",
          confirmText: "按这页记",
          cancelText: "看菜篮",
        });
        if (!ok) {
          await this.refreshOrder();
          return null;
        }
        wx.showLoading({ title: "正在记下来", mask: true });
        return mealService.finish(Object.assign({}, input, { acceptChanges: true }));
      });
    } catch (err) {
      wx.hideLoading();
      const uncertain = ["NETWORK", "TIMEOUT", "SERVER"].includes(err.code);
      const message = ui.errorText(err);
      await ui.alert(uncertain ? "暂未确认开饭" : "没记上", uncertain ? `${message}。可以在这页重试，同一单只记一顿。` : message);
      if (["BASKET_REDUCED", "ORDER_CHANGED", "ORDER_GONE"].includes(err.code)) await this.refreshOrder();
      return;
    } finally {
      wx.hideLoading();
      this.saving = false;
    }
    if (!result) return;
    cookSession.clear(this.order, this.bookId);
    if (cook && !result.repeated) {
      try {
        storage.set(COOK_NAME_KEY, cook);
      } catch (err) {}
    }
    // 去记录页看这一天，那边给这一顿盖个「已开饭」的章
    wx.switchTab({ url: "/pages/logs/index", success: () => { if (result.repeated) ui.toast("这顿已经记好了"); } });
  },

  async saveEdit() {
    this.saving = true;
    wx.showLoading({ title: "保存中", mask: true });
    const { date, meal, cook, note, photo } = this.data;
    const ratings = {};
    this.data.dishes.forEach((d) => {
      ratings[d.id] = d.rating;
    });
    try {
      await mealService.update(this.mealId, { date, meal, cook, note, photo, ratings }, this.mealEdit);
    } catch (err) {
      wx.hideLoading();
      this.saving = false;
      ui.alert("保存失败", ui.errorText(err));
      return;
    }
    wx.hideLoading();
    wx.navigateBack({ success: () => ui.toast("已保存") });
  },
});
