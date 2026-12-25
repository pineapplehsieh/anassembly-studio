// 圖片自動最佳化（在 GitHub Actions 裡跑，也可以在本機手動跑：node .github/scripts/optimize-media.js）
//
// 做兩件事：
//  1. 幫每一張 JPG／PNG／WebP 在旁邊產生一份 .avif（同樣畫質下檔案大約只有 JPEG 的 4 成）。
//     前台會優先讀 .avif，瀏覽器不支援或檔案還沒產生就自動退回原圖，不會破圖。
//  2. 幫每張照片算一個 ThumbHash（約 25 個字元的模糊縮影），存到 content/media.json。
//     前台圖片還沒載入完成時，先顯示這個模糊縮影，不再是一片空白。
//
// 檔案位置：
//  - 範圍：images／images2～N／uploads／thumbs 底下的圖片
//  - 結果：<原圖同資料夾>/<同檔名>.avif 與 content/media.json（只放原圖，縮圖共用同一個 hash）
//  - .github/media-state.json：記錄「這份 .avif 是依哪個大小的原圖做的」，原圖被換掉（大小不同）時會重做。
//    只有這支腳本自己用，訪客不會下載。
//
// 這支腳本可以重複執行，已經做過的會直接略過；原圖不見了，對應的 .avif 與紀錄也會一併清掉。
const fs = require("fs");
const path = require("path");

let sharp, thumbhash;
try {
  sharp = require("sharp");
  thumbhash = require("thumbhash");
} catch (e) {
  console.error("缺少套件：請先執行 npm i --no-save sharp thumbhash");
  process.exit(1);
}

const ROOT = process.cwd();
const RASTER_RE = /\.(png|jpe?g|webp)$/i;
const AVIF_QUALITY = Number(process.env.AVIF_QUALITY || 55);
const AVIF_EFFORT = Number(process.env.AVIF_EFFORT || 4);
const MANIFEST = "content/media.json";
const STATE = ".github/media-state.json";

function readJson(rel, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8")); } catch (e) { return fallback; }
}
function listRoots() {
  return fs.readdirSync(ROOT, { withFileTypes: true })
    .filter(e => e.isDirectory() && /^(images\d*|uploads|thumbs)$/i.test(e.name))
    .map(e => e.name);
}
function walk(dir, out) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const rel = dir + "/" + e.name;
    if (e.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}
const avifOf = rel => rel.replace(RASTER_RE, ".avif");
const baseOf = rel => rel.replace(/\.[^./]+$/, "");

(async () => {
  const manifest = readJson(MANIFEST, {});
  const state = readJson(STATE, {});
  const all = [];
  listRoots().forEach(r => walk(r, all));

  const rasters = all.filter(f => RASTER_RE.test(f));
  const rasterSet = new Set(rasters);
  const avifs = all.filter(f => /\.avif$/i.test(f));

  // 同一個檔名同時有 jpg 與 png 時只處理 jpg（兩者會搶同一個 .avif）
  const claimed = new Map();
  const todo = [];
  for (const rel of rasters) {
    const a = avifOf(rel);
    if (claimed.has(a)) { console.warn(`略過 ${rel}：${claimed.get(a)} 已經佔用 ${a}`); continue; }
    claimed.set(a, rel);
    todo.push(rel);
  }

  let made = 0, hashed = 0, skipped = 0, failed = 0;
  const isOriginal = rel => !rel.startsWith("thumbs/");
  for (const rel of todo) {
    const abs = path.join(ROOT, rel);
    const size = fs.statSync(abs).size;
    const a = avifOf(rel);
    const needAvif = !fs.existsSync(path.join(ROOT, a)) || state[rel] !== size;
    const needHash = isOriginal(rel) && /\.(jpe?g|webp)$/i.test(rel) && (needAvif || !manifest[rel]);
    if (!needAvif && !needHash) {
      // 已經是最新的：確保登記在清單裡（PNG 沒有 hash，值是空字串，只表示「旁邊有 .avif」）
      if (isOriginal(rel) && manifest[rel] === undefined) manifest[rel] = "";
      skipped++; continue;
    }
    try {
      const meta = await sharp(abs).metadata();
      if ((meta.pages || 1) > 1) { skipped++; continue; } // 動畫 WebP 不轉
      if (needAvif) {
        await sharp(abs).rotate().avif({ quality: AVIF_QUALITY, effort: AVIF_EFFORT }).toFile(path.join(ROOT, a));
        made++;
      }
      if (needHash) {
        const { data, info } = await sharp(abs).rotate().resize(100, 100, { fit: "inside" })
          .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        manifest[rel] = Buffer.from(thumbhash.rgbaToThumbHash(info.width, info.height, data)).toString("base64");
        hashed++;
      }
      if (isOriginal(rel) && manifest[rel] === undefined) manifest[rel] = "";
      state[rel] = size;
    } catch (e) {
      failed++;
      console.warn(`處理失敗 ${rel}：${e.message}`);
    }
  }

  // 清掉沒有原圖的 .avif、以及已經不存在的紀錄
  let removed = 0;
  for (const f of avifs) {
    const hasSource = [".jpg", ".jpeg", ".png", ".webp", ".JPG", ".JPEG", ".PNG"].some(ext => rasterSet.has(baseOf(f) + ext));
    if (!hasSource) { fs.unlinkSync(path.join(ROOT, f)); removed++; }
  }
  for (const k of Object.keys(manifest)) if (!rasterSet.has(k)) delete manifest[k];
  for (const k of Object.keys(state)) if (!rasterSet.has(k)) delete state[k];

  const sorted = obj => Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  const write = (rel, obj) => {
    const text = JSON.stringify(sorted(obj), null, 1) + "\n";
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || fs.readFileSync(abs, "utf8") !== text) fs.writeFileSync(abs, text);
  };
  write(MANIFEST, manifest);
  write(STATE, state);

  const lines = `圖片最佳化：新做 AVIF ${made} 張、模糊縮影 ${hashed} 張、已是最新 ${skipped} 張、清掉多餘 ${removed} 個、失敗 ${failed} 張`;
  console.log(lines);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines + "\n");
})();
