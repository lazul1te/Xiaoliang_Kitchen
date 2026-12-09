// 从文件导入：两种拿到内容的办法
// - 从微信聊天里选 .json 文件（手机上的文件先分享到「文件传输助手」，电脑上的文件拖进去）
// - 粘贴：用备忘录、记事本打开文件，全选复制，再点「粘贴复制的内容」（不用经过聊天）
// 内容可以是备份文件，也可以是照着导入模板写的菜谱
const importService = require("../../services/import");
const ui = require("../../utils/ui");
const fileUtil = require("../../utils/file");

Page({
  data: {
    status: "idle", // idle 还没选文件 / ready 选好了 / working 导入中 / done 导完了
    file: null,
    progress: "",
    result: null,
    report: null,
    canRetry: false,
  },

  onChoose() {
    if (this.data.status === "working") return;
    wx.chooseMessageFile({
      count: 1,
      type: "file",
      extension: ["json"],
      success: (res) => this.readFile(res.tempFiles[0]),
      fail: (err) => ui.apiFail("选文件", err),
    });
  },

  async readFile(tempFile) {
    if (this.data.status === "working") return;
    const selection = (this.selection || 0) + 1;
    this.selection = selection;
    try {
      const { data, summary } = await importService.readFile(tempFile.path);
      if (this.selection === selection && this.data.status !== "working") this.showReady(data, summary, tempFile.name);
    } catch (err) {
      if (this.selection === selection) ui.alert("打不开这个文件", ui.errorText(err));
    }
  },

  // 粘贴：读剪贴板里复制的文字
  async onPaste() {
    if (this.data.status === "working") return;
    const selection = (this.selection || 0) + 1;
    this.selection = selection;
    const text = await fileUtil.readClipboard();
    if (text === null || this.selection !== selection || this.data.status === "working") return;
    try {
      const { data, summary } = await importService.readText(text);
      if (this.selection === selection && this.data.status !== "working") this.showReady(data, summary, "复制的内容");
    } catch (err) {
      if (this.selection === selection) ui.alert("导入不了", ui.errorText(err));
    }
  },

  showReady(data, summary, name) {
    this.importing = data;
    this.setData({
      status: "ready",
      result: null,
      report: null,
      canRetry: false,
      file: Object.assign({}, summary, {
        name,
        skipText: summary.skipNames.join("、"),
        sourceWarningText: summary.sourceWarnings.join("、"),
      }),
    });
  },

  async onImport() {
    if (this.data.status !== "ready" && !(this.data.status === "done" && this.data.canRetry)) return;
    this.selection = (this.selection || 0) + 1;
    this.setData({ status: "working", progress: "准备导入…" });
    try {
      const result = await importService.importData(this.importing, (progress) => this.setData({ progress }), {
        bookId: this.data.file.bookId,
        detailed: true,
      });
      const { added, skipped, logsAdded, logsError, ...report } = result;
      report.sections = report.sections.filter((row) => row.written || row.skipped || row.failed || row.message);
      const canRetry = report.uncheckedPhotos > 0 || report.unavailablePhotos > 0 || report.sections.some((row) => row.failed || (row.key === "plan" && row.message));
      this.setData({ status: "done", result: { added, skipped, logsAdded, logsError }, report, canRetry });
      const logs = report.sections.find((row) => row.key === "logs");
      if (added && logs && logs.failed && !logs.written) {
        ui.alert("菜谱导进来了，做菜记录没导进去", logs.message);
      } else if (this.data.file.dishCount && !canRetry && !report.sections.some((row) => row.written)) {
        ui.toast("这些菜都已经有了");
      }
    } catch (err) {
      if (err.code === "BOOK_CHANGED") {
        this.importing = null;
        this.setData({ status: "idle", file: null, result: null, report: null, canRetry: false });
        ui.alert("请确认导入目标", ui.errorText(err));
      } else {
        this.setData({ status: "ready" });
        ui.alert("导入中断", `${ui.errorText(err)}\n可用同一份文件补导，已写入的内容会检查是否重复。`);
      }
    }
  },

  onGoMenu() {
    wx.switchTab({ url: "/pages/menu/index" });
  },
});
