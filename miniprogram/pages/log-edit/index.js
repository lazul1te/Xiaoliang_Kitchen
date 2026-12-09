// 打卡：记一次做菜（成品照、哪天做的、好吃程度、心得、谁掌勺）。也用来修改、删除已有的记录
const dishService = require("../../services/dish");
const bookService = require("../../services/book");
const logService = require("../../services/log");
const planService = require("../../services/plan");
const mealService = require("../../services/meal");
const cookSession = require("../../services/cook-session");
const imageService = require("../../services/image");
const ui = require("../../utils/ui");
const { dateValue, dateToTime } = require("../../utils/log");

// 以前写过的掌勺名字（最近的在前，最多 4 个）
function recentCooks(logs, lastName) {
  const names = [];
  [lastName].concat(logs.map((l) => l.cook)).forEach((n) => {
    const name = String(n || "").trim();
    if (name && names.indexOf(name) < 0) names.push(name);
  });
  return names.slice(0, 4);
}

Page({
  data: {
    form: null, // { _id, dishId, date, photo, rating, note, cook }
    isEdit: false,
    dishLocked: false, // 从某道菜进来的，不用再选菜
    mealId: "",
    mealPhoto: "",
    mealNote: "",
    detachFromMeal: false,
    dishName: "",
    showDishPicker: false, // 选菜面板
    today: "",
    yesterday: "",
    cookNames: [], // 以前写过的掌勺名字，点一下就行
    stars: [1, 2, 3, 4, 5],
    ratingLabels: ["点星星打个分", "不太行", "一般", "还不错", "好吃", "超好吃"],
    showCoverOption: false, // 「用这张照片当这道菜的成品照」
    useAsCover: false,
    showPlanOption: false, // 「从菜篮里拿掉这道菜」
    removeFromPlan: false,
  },

  async onLoad(options = {}) {
    this.options = options;
    this.solo = !options.id && options.solo === "1" && !!options.dishId;
    this.fromOrders = options.fromOrders === "1";
    let log = null;
    let logs = [];
    let meal = null;
    let bookId;
    try {
      this.dishes = await dishService.listDishes();
      if (options.id) log = await logService.getLog(options.id);
      bookId = bookService.currentId();
      logs = await logService.listLogs().catch(() => []);
      if (log && log.mealId) meal = (await mealService.listMeals()).find((m) => m._id === log.mealId) || null;
    } catch (err) {
      await ui.alert("没读到数据", ui.errorText(err));
      wx.navigateBack();
      return;
    }
    if (options.id && !log) {
      await ui.alert("这条记录找不到了", "可能已经被删掉了");
      wx.navigateBack();
      return;
    }
    const form = log
      ? { _id: log._id, dishId: log.dishId, date: dateValue(log.cookedAt), photo: log.photo, rating: log.rating, note: log.note, cook: log.cook }
      : { _id: "", dishId: options.dishId || "", date: this.startDate(options.date), photo: "", rating: 0, note: "", cook: logService.getCookName() };
    // 修改记录时日期没动，就保留原来的时间
    this.originalDate = form.date;
    this.originalCookedAt = log ? log.cookedAt : 0;
    this.logEdit = log ? { bookId, log } : null;
    this.hasOwnPhoto = !!(log && (log.photo || log.photoThumb));
    wx.setNavigationBarTitle({ title: log ? "修改记录" : "打卡" });
    this.setData({
      form,
      isEdit: !!log,
      dishLocked: !log && !!options.dishId,
      mealId: meal ? meal._id : "",
      mealPhoto: meal ? meal.photo || meal.photoThumb : "",
      mealNote: meal ? meal.note : "",
      detachFromMeal: false,
      today: dateValue(Date.now()),
      yesterday: dateValue(Date.now() - 24 * 3600 * 1000),
      cookNames: recentCooks(logs, logService.getCookName()),
    });
    this.refreshDish();
  },

  onShow() {
    if (!this.viewingMeal) return;
    this.viewingMeal = false;
    if (!this.dirty) return this.onLoad(this.options);
  },

  // 从日历上点某一天来补记的，日期就用那天（不能晚于今天）
  startDate(date) {
    const today = dateValue(Date.now());
    return /^\d{4}-\d{2}-\d{2}$/.test(date || "") && date <= today ? date : today;
  },

  refreshDish() {
    const index = this.dishes.findIndex((d) => d._id === this.data.form.dishId);
    const dish = this.dishes[index];
    const inPlan = !this.solo && !this.data.isEdit && !!dish && !!planService.getBasket()[dish._id];
    this.setData({
      dishName: dish ? dish.name : this.data.form.dishId ? "这道菜已经删掉了" : "",
      showPlanOption: inPlan,
      removeFromPlan: inPlan,
    });
    this.refreshCoverOption();
  },

  // 新拍的照片才能顺便当菜的成品照；这道菜还没有成品照时默认勾上
  refreshCoverOption() {
    const dish = this.dishes.find((d) => d._id === this.data.form.dishId);
    const photo = this.data.form.photo;
    const show = !!dish && !!photo && !imageService.isCloudFile(photo);
    this.setData({ showCoverOption: show, useAsCover: show && !dish.cover });
  },

  // ---------- 没保存就离开时提醒一下 ----------

  markDirty() {
    if (this.dirty) return;
    this.dirty = true;
    if (wx.enableAlertBeforeUnload) wx.enableAlertBeforeUnload({ message: "还没保存，确定要离开吗？", fail() {} });
  },

  leave(go) {
    const wasDirty = this.dirty;
    this.dirty = false;
    if (wasDirty && wx.disableAlertBeforeUnload) wx.disableAlertBeforeUnload({ complete: () => go() });
    else go();
  },

  // ---------- 表单 ----------

  onOpenDishPicker() {
    this.setData({ showDishPicker: true });
  },

  onCloseDishPicker() {
    this.setData({ showDishPicker: false });
  },

  async onDishPicked(e) {
    const id = e.detail.id;
    // 面板里的菜可能是刚刚新加的，这里的列表里还没有
    if (!this.dishes.some((d) => d._id === id)) this.dishes = await dishService.listDishes();
    this.setData({ showDishPicker: false, "form.dishId": id });
    this.refreshDish();
    this.markDirty();
  },

  onQuickDate(e) {
    if (this.data.mealId && !this.data.detachFromMeal) return;
    this.setData({ "form.date": e.currentTarget.dataset.date });
    this.markDirty();
  },

  onDateChange(e) {
    if (this.data.mealId && !this.data.detachFromMeal) return;
    this.setData({ "form.date": e.detail.value });
    this.markDirty();
  },

  onPickCook(e) {
    this.setData({ "form.cook": e.currentTarget.dataset.name });
    this.markDirty();
  },

  async onChoosePhoto() {
    const path = await imageService.choose();
    if (!path) return;
    this.setData({ "form.photo": path });
    this.refreshCoverOption();
    this.markDirty();
  },

  onRemovePhoto() {
    this.setData({ "form.photo": "" });
    this.refreshCoverOption();
    this.markDirty();
  },

  // 再点一下同一颗星，就是不打分
  onStarTap(e) {
    const value = e.currentTarget.dataset.value;
    this.setData({ "form.rating": this.data.form.rating === value ? 0 : value });
    this.markDirty();
  },

  // 心得、掌勺共用：data-field 写的是 form 里的字段名
  onInput(e) {
    this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value });
    this.markDirty();
  },

  onToggleCover() {
    this.setData({ useAsCover: !this.data.useAsCover });
  },

  onTogglePlan() {
    if (!this.data.showPlanOption || this.solo) return;
    this.setData({ removeFromPlan: !this.data.removeFromPlan });
  },

  onOpenMeal() {
    const id = this.data.mealId;
    if (!id) return;
    if (this.fromOrders && !this.dirty) {
      wx.navigateBack();
      return;
    }
    this.viewingMeal = true;
    wx.navigateTo({
      url: `/pages/orders/index?mealId=${id}`,
      fail: () => { this.viewingMeal = false; },
    });
  },

  async onToggleDetach() {
    if (!this.data.mealId || this.saving) return;
    if (this.data.detachFromMeal) {
      this.setData({ detachFromMeal: false, "form.date": this.originalDate });
      return;
    }
    const ok = await ui.confirm({
      title: "移出这顿？",
      content: "保存后会保留为单独的做菜记录，可以改日期。如果这是最后一道菜，这顿和整桌照片也会删除。",
      confirmText: "移出",
    });
    if (!ok) return;
    this.setData({ detachFromMeal: true });
    this.markDirty();
  },

  // ---------- 保存 / 删除 ----------

  async onSave() {
    if (this.saving) return;
    const f = this.data.form;
    if (!f.dishId) {
      ui.toast("选一道菜");
      return;
    }
    this.saving = true;
    wx.showLoading({ title: "保存中", mask: true });
    let count = 0;
    try {
      const cookedAt = this.data.isEdit && f.date === this.originalDate ? this.originalCookedAt : dateToTime(f.date);
      const log = await logService.saveLog(
        { _id: f._id, dishId: f.dishId, cookedAt, photo: f.photo, rating: f.rating, note: f.note, cook: f.cook },
        {
          useAsCover: this.data.showCoverOption && this.data.useAsCover,
          removeFromPlan: !this.solo && this.data.showPlanOption && this.data.removeFromPlan,
          detachFromMeal: this.data.detachFromMeal,
          editor: this.logEdit,
        }
      );
      if (this.solo) cookSession.clearSolo(log.dishId);
      if (!this.data.isEdit) {
        const dish = await dishService.getDish(log.dishId).catch(() => null);
        count = dish ? dish.cookCount : 0;
      }
      wx.hideLoading();
    } catch (err) {
      wx.hideLoading();
      this.saving = false;
      const uncertain = this.logEdit && ["NETWORK", "TIMEOUT", "SERVER"].includes(err.code);
      ui.alert(uncertain ? "暂未确认保存" : "保存失败", uncertain ? `${ui.errorText(err)}。可以在这页再试一次。` : ui.errorText(err));
      return;
    }
    let message = this.data.isEdit ? "已保存" : count ? `打卡成功！做过 ${count} 次了` : "打卡成功！";
    if (this.data.detachFromMeal) message = "已保存为单独记录";
    this.leave(() => wx.navigateBack({ success: () => ui.toast(message) }));
  },

  async onDelete() {
    if (this.saving) return;
    const effects = ["这条做菜记录会删除。"];
    if (this.hasOwnPhoto) effects.push("这道菜在本条记录里的成品照也会删除。");
    if (this.data.mealId) effects.push("这道菜会从这顿移除。如果是最后一道菜，这顿和整桌照片也会删除。");
    const ok = await ui.confirm({
      title: "删除这条记录？",
      content: effects.join(""),
      confirmText: "删除",
      danger: true,
    });
    if (!ok || this.saving) return;
    this.saving = true;
    wx.showLoading({ title: "删除中", mask: true });
    try {
      await logService.removeLog(this.data.form._id, this.logEdit);
    } catch (err) {
      wx.hideLoading();
      this.saving = false;
      const uncertain = ["NETWORK", "TIMEOUT", "SERVER"].includes(err.code);
      ui.alert(uncertain ? "暂未确认删除" : "删除失败", uncertain ? `${ui.errorText(err)}。可以在这页再试一次。` : ui.errorText(err));
      return;
    }
    wx.hideLoading();
    this.leave(() => wx.navigateBack({ success: () => ui.toast("已删除") }));
  },
});
