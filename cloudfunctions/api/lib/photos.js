// 照片：免费环境的云存储只有上传的人能读，而且改不了，所以看、删、读家人传的照片都交给云函数（管理员身份）。
// 只处理你是成员的那几本里的照片：新照片放在 books/<bookId>/covers|thumbs|steps|logs|wishes/ 下面，
// 以前的照片（路径里没有 books/）算旧数据变成的那本（legacy）的
const { cloud, _, fail, randomId, hash, myBookIds, memberBook, planId, findOne, fetchAll, writing, isCollectionMissing, runBookWrite, LEGACY_ID } = require("./common");

const OWN = /^cloud:\/\/[^/]+\/(?:books\/([\w-]+)\/)?(covers|thumbs|steps|logs|wishes)\/[^/]+$/;
const BATCH = 50; // getTempFileURL / deleteFile 一次最多 50 个
const MAX_IDS = 200;
const MAX_READ = 2 * 1024 * 1024; // 导出时一张照片最大 2MB（压缩过的照片一般 300KB 以内）
const FILE_NOT_FOUND = -503003; // wx-server-sdk 的 STORAGE_FILE_NONEXIST
const COPY_PREFIX = "restore-copy-";
const copiesId = (bookId) => `restore-photos-${hash(bookId).slice(0, 32)}`;

// 照片是哪本的，不是这个小程序的照片返回空字符串
function bookOf(fileID) {
  const m = typeof fileID === "string" ? OWN.exec(fileID) : null;
  return m ? m[1] || LEGACY_ID : "";
}

// 分成你能用的、不能用的（不是你那几本里的）
async function sortOut(ctx, list) {
  const mine = await myBookIds(ctx);
  const ids = (Array.isArray(list) ? list : []).filter((id) => typeof id === "string").slice(0, MAX_IDS);
  return { ok: ids.filter((id) => mine[bookOf(id)] === true), denied: ids.filter((id) => mine[bookOf(id)] !== true) };
}

function fileNotFound(result) {
  return result && (result.status === FILE_NOT_FOUND || result.errCode === FILE_NOT_FOUND || result.code === "STORAGE_FILE_NONEXIST");
}

const cleanupFailed = () => fail("PHOTO_CLEANUP_FAILED", "还有照片没删掉，可以稍后继续清理");

// 删整本时核对每张照片。只有删掉或确认已不存在，才能清理保存这些文件 ID 的记录。
async function removeAll(ids, { strict = false } = {}) {
  const list = [...new Set(ids.filter(bookOf))];
  const batches = [];
  for (let i = 0; i < list.length; i += BATCH) batches.push(list.slice(i, i + BATCH));
  const results = await Promise.allSettled(batches.map(async (fileList) => cloud.deleteFile({ fileList })));
  let removed = 0;
  for (let i = 0; i < batches.length; i++) {
    const result = results[i];
    if (result.status === "rejected") {
      if (!strict) throw result.reason;
      if (batches[i].length === 1 && fileNotFound(result.reason)) continue;
      throw cleanupFailed();
    }
    const fileList = result.value && result.value.fileList;
    if (!Array.isArray(fileList)) {
      if (strict) throw cleanupFailed();
      continue;
    }
    if (!strict) {
      removed += fileList.filter((file) => file && file.status === 0).length;
      continue;
    }
    const byID = new Map(fileList.filter(Boolean).map((file) => [file.fileID, file]));
    for (const id of batches[i]) {
      const file = byID.get(id);
      if (file && file.status === 0) removed += 1;
      else if (!fileNotFound(file)) throw cleanupFailed();
    }
  }
  return removed;
}

// 普通删图需要保留菜谱、步骤、记录和想吃清单还在用的文件。
async function referencedFiles(ids, bookIds) {
  const matchesPhoto = _.or([{ photo: _.in(ids) }, { photoThumb: _.in(ids) }]);
  const photoFields = { photo: true, photoThumb: true };
  const [dishes, meals, logs, wishes] = await Promise.all([
    fetchAll("dishes", _.or([{ cover: _.in(ids) }, { coverThumb: _.in(ids) }, { steps: _.elemMatch({ image: _.in(ids) }) }]),
      { cover: true, coverThumb: true, steps: true }),
    fetchAll("meals", matchesPhoto, photoFields),
    fetchAll("cook_logs", matchesPhoto, photoFields),
    Promise.all(bookIds.map((id) => findOne("plans", planId({ _id: id, legacy: id === LEGACY_ID }, "wishes")))),
  ]);
  const used = new Set();
  for (const dish of dishes) {
    used.add(dish.cover).add(dish.coverThumb);
    for (const step of dish.steps || []) if (step) used.add(step.image);
  }
  for (const wish of wishes) {
    if (wish && wish.items) for (const item of Object.values(wish.items)) if (item) used.add(item.photo).add(item.photoThumb);
  }
  for (const row of meals.concat(logs)) used.add(row.photo).add(row.photoThumb);
  return used;
}

async function rememberCopy(ctx, book, fileID) {
  await writing("plans", () => runBookWrite(ctx, book._id, async (transaction) => {
    const ref = transaction.collection("plans").doc(copiesId(book._id));
    const { data } = await ref.get();
    if (data) await ref.update({ data: { files: _.set(data.files.concat(fileID)) } });
    else await ref.set({ data: { bookId: book._id, files: [fileID] } });
  }));
}

// 补导写入引用时，一起移除临时登记。回包丢失的未引用副本仍会随删本清理。
async function settleCopies(transaction, book, ids) {
  const kept = new Set(ids.filter((id) => bookOf(id) === book._id && id.split("/").pop().startsWith(COPY_PREFIX)));
  if (!kept.size) return;
  const ref = transaction.collection("plans").doc(copiesId(book._id));
  let row;
  try {
    row = (await ref.get()).data;
  } catch (err) {
    if (!isCollectionMissing(err)) throw err;
  }
  if (!row) return;
  const files = row.files.filter((id) => !kept.has(id));
  if (files.length !== row.files.length) await ref.update({ data: { files: _.set(files) } });
}

// 复制照片到已校验过成员身份的目标本。旧菜谱可能引用另一本，仍需校验照片所属本。
async function copy(ctx, fileID, bookId, prefix = "c") {
  const m = typeof fileID === "string" ? OWN.exec(fileID) : null;
  if (!m || (await myBookIds(ctx))[m[1] || LEGACY_ID] !== true) return "";
  try {
    const res = await cloud.downloadFile({ fileID });
    if (!Buffer.isBuffer(res.fileContent) || !res.fileContent.length) return "";
    const ext = (/\.\w+$/.exec(fileID) || [".jpg"])[0];
    const up = await cloud.uploadFile({ cloudPath: `books/${bookId}/${m[2]}/${randomId(prefix)}${ext}`, fileContent: res.fileContent });
    return up.fileID || "";
  } catch (err) {
    return "";
  }
}

// 换临时链接：{ urls: { 文件ID: 链接 }, missing: [已经不在了的], denied: [不是你那几本里的] }
async function urls(ctx, { fileIDs }) {
  const { ok, denied } = await sortOut(ctx, fileIDs);
  const out = { urls: {}, missing: [], denied };
  for (let i = 0; i < ok.length; i += BATCH) {
    const res = await cloud.getTempFileURL({ fileList: ok.slice(i, i + BATCH) });
    res.fileList.forEach((f) => {
      if (f.status === 0 && f.tempFileURL) out.urls[f.fileID] = f.tempFileURL;
      else out.missing.push(f.fileID);
    });
  }
  return out;
}

async function removeFiles(ctx, { bookId, fileIDs }) {
  if (bookId) await memberBook(ctx, bookId);
  const mine = await myBookIds(ctx);
  const ids = [...new Set((Array.isArray(fileIDs) ? fileIDs : []).slice(0, MAX_IDS))]
    .filter((id) => mine[bookOf(id)] === true && (!bookId || bookOf(id) === bookId));
  if (!ids.length) return { removed: 0 };
  // 旧客户端未传本本 ID，也只清理已经没有引用的、自己所在本本里的照片。
  const used = await referencedFiles(ids, Object.keys(mine));
  return { removed: await removeAll(ids.filter((id) => !used.has(id))) };
}

async function copyBookPhoto(ctx, { bookId, fileID, independent }) {
  const book = await memberBook(ctx, bookId);
  if (independent === true || bookOf(fileID) !== book._id) {
    const copied = await copy(ctx, fileID, book._id, COPY_PREFIX);
    if (!copied) return { fileID: "" };
    try {
      await rememberCopy(ctx, book, copied);
      return { fileID: copied };
    } catch (err) {
      await removeAll([copied], { strict: true }).catch(() => {});
      throw err;
    }
  }
  // 同一本可以继续用原图，先确认云端还留着这张。
  try {
    const { fileList } = await cloud.getTempFileURL({ fileList: [fileID] });
    return { fileID: fileList.some((file) => file.fileID === fileID && file.status === 0 && file.tempFileURL) ? fileID : "" };
  } catch (err) {
    return { fileID: "" };
  }
}

// 读一张照片的内容（base64），导出备份时用
async function readFile(ctx, { fileID }) {
  const { ok } = await sortOut(ctx, [fileID]);
  if (!ok.length) throw fail("NOT_MEMBER", "这张照片不是你的小本本里的");
  try {
    const res = await cloud.downloadFile({ fileID });
    if (res.fileContent.length > MAX_READ) return { tooBig: true };
    return { base64: res.fileContent.toString("base64") };
  } catch (err) {
    return { missing: true };
  }
}

module.exports = {
  bookOf,
  removeAll,
  referencedFiles,
  copy,
  copiesId,
  settleCopies,
  actions: { urls, removeFiles, readFile, copyBookPhoto },
};
