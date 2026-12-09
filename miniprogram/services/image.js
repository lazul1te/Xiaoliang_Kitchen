// 照片：从相册选或者拍照 → 压缩 → 传到云存储；删菜、换照片时把云上的旧照片删掉。
// 显示照片用 components/cloud-image（换成这本里的人都能看的链接），删照片交给云函数（见 services/photo.js）。
// 照片按本本放：books/<本本id>/covers/……，云函数靠这个判断你能不能看
const cloud = require("./cloud");
const photo = require("./photo");
const book = require("./book");
const ui = require("../utils/ui");
const { newId } = require("../utils/id");

// 已经传到云存储的照片，路径是 cloud:// 开头；刚选的照片是手机上的临时文件
function isCloudFile(path) {
  return typeof path === "string" && path.indexOf("cloud://") === 0;
}

function compress(src, width, quality) {
  return new Promise((resolve) => {
    wx.compressImage({
      src,
      quality,
      compressedWidth: width,
      success: (res) => resolve(res.tempFilePath),
      fail: () => resolve(src), // 压不了就用原图
    });
  });
}

// 选一张照片（相册或拍照），返回压缩后的临时路径；取消了返回空字符串
function choose() {
  return new Promise((resolve) => {
    wx.chooseMedia({
      count: 1,
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      sizeType: ["compressed"],
      success: (res) => resolve(compress(res.tempFiles[0].tempFilePath, 1080, 80)),
      fail: (err) => {
        ui.apiFail("选照片", err);
        resolve("");
      },
    });
  });
}

async function upload(filePath, folder, bookId) {
  cloud.init();
  if (!bookId && !book.currentId()) await book.ready();
  const ext = (/\.(jpe?g|png|webp|gif)$/i.exec(filePath) || [".jpg"])[0].toLowerCase();
  const res = await wx.cloud.uploadFile({ cloudPath: `books/${bookId || book.currentId()}/${folder}/${newId()}${ext}`, filePath });
  return res.fileID;
}

// 成品照传两张：大图给详情页，小图给列表（一次显示很多张，用小图省流量）。
// folder：菜品封面放 covers，做菜记录的照片放 logs
async function uploadCover(tempPath, folder, bookId = book.currentId()) {
  if (!bookId) {
    await book.ready();
    bookId = book.currentId();
  }
  const thumbPath = await compress(tempPath, 320, 70);
  const results = await Promise.allSettled([upload(tempPath, folder || "covers", bookId), upload(thumbPath, "thumbs", bookId)]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) {
    await remove(results.filter((result) => result.status === "fulfilled").map((result) => result.value), bookId);
    throw failed.reason;
  }
  return { cover: results[0].value, thumb: results[1].value };
}

function uploadPhoto(tempPath, bookId) {
  return upload(tempPath, "steps", bookId);
}

// 删掉云存储里的照片（家人传的也能删）。删不掉也不影响使用，只是多占一点空间，所以不报错
function remove(fileIDs, bookId) {
  return photo.remove(fileIDs, bookId);
}

module.exports = { isCloudFile, choose, uploadCover, uploadPhoto, remove };
