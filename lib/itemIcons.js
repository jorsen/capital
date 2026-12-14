// Names a loot-list row by its icon: the row's icon tile (lib/lootOcr.js
// iconTile, 32 x 32) is compared with every Night Crows item icon stored
// with the app (public/item-icons/, from nightcrows.th.gl).
//
// The stored icons are the item art on a transparent background; in the
// game the same art sits on a tile in the item's grade color. So only the
// art's own pixels are compared (the background is left out), each side
// contrast-normalized per color channel -- screenshots differ in brightness
// and JPEG quality -- plus how the overall color leans (purple Frozen Tear
// vs. blue-white Piece of the Sky). The art is tried at three sizes and a few
// pixels off center, since the tile's crop isn't exact.
//
// Tested on a Corrupted Gatphillian list: 9 rows of 9 named right, among
// them a row whose text read as "Corrupted" (Meticulous Aircraft Component).
//
// The icons, shrunk to the sizes compared, are kept in data/ so a restart
// doesn't redo it (~1 minute for ~1,700 icons); rebuilt when icons change.
const fs = require('fs');
const path = require('path');
const { sql } = require('./db');

const T = 32; // tile size (lib/lootOcr.js TILE)
const SCALES = [0.78, 0.86, 0.94];
const SHIFT = 2;
const ALPHA_MIN = 160;
const CHROMA_WEIGHT = 0.8;
const PREFILTER = 160; // candidates kept by color before the full comparison
const ICON_DIR = path.join(__dirname, '..', 'public', 'item-icons');
const CACHE_FILE = path.join(__dirname, '..', 'data', 'item-icon-library.json');

let libraryPromise = null;

// [{ name, file }] for every item with a stored icon.
async function iconItems() {
  const { rows } = await sql`SELECT name, icon_url FROM item_categories WHERE icon_url LIKE '/item-icons/%'`;
  return rows
    .map((r) => ({ name: r.name, file: path.join(ICON_DIR, path.basename(r.icon_url)) }))
    .filter((r) => fs.existsSync(r.file));
}

// One icon at one size: its opaque pixels' RGB and positions, plus the
// per-channel mean/sd and color lean used by the comparison.
function variantOf(rgba, size) {
  const xs = [], ys = [], px = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const j = (y * size + x) * 4;
      if (rgba[j + 3] < ALPHA_MIN) continue;
      xs.push(x); ys.push(y); px.push(rgba[j], rgba[j + 1], rgba[j + 2]);
    }
  }
  return { size, xs, ys, px };
}

async function buildLibrary() {
  const sharp = require('sharp');
  const items = await iconItems();
  const signature = `${items.length}:${items.map((i) => i.name).sort().join('|').length}`;
  try {
    const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (cached.signature === signature && cached.version === 1) return prepare(cached.items);
  } catch { /* no cache yet */ }
  const out = [];
  for (const it of items) {
    try {
      const variants = [];
      for (const sc of SCALES) {
        const s = Math.round(T * sc);
        const data = await sharp(it.file).resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).ensureAlpha().raw().toBuffer();
        variants.push(variantOf(data, s));
      }
      out.push({ name: it.name, variants });
    } catch { /* unreadable icon: skipped */ }
  }
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ version: 1, signature, items: out }));
  } catch (err) {
    console.error('item icons: cache not saved:', err.message);
  }
  return prepare(out);
}

function prepare(items) {
  for (const it of items) {
    for (const v of it.variants) {
      v.xs = Int16Array.from(v.xs);
      v.ys = Int16Array.from(v.ys);
      v.px = Uint8Array.from(v.px);
      v.stats = stats(v.px);
    }
    it.lean = it.variants[1].stats.lean;
  }
  return items.filter((it) => it.variants.every((v) => v.xs.length >= 20));
}

// Per-channel mean and sd of an RGB list, and its color lean (each
// channel's share of the brightness).
function stats(px) {
  const n = px.length / 3;
  const mean = [0, 0, 0], sd = [0, 0, 0];
  for (let i = 0; i < px.length; i += 3) for (let c = 0; c < 3; c++) mean[c] += px[i + c];
  for (let c = 0; c < 3; c++) mean[c] /= n || 1;
  for (let i = 0; i < px.length; i += 3) for (let c = 0; c < 3; c++) sd[c] += (px[i + c] - mean[c]) ** 2;
  for (let c = 0; c < 3; c++) sd[c] = Math.sqrt(sd[c] / (n || 1)) || 1;
  const L = (mean[0] + mean[1] + mean[2]) / 3 || 1;
  return { mean, sd, lean: [mean[0] / L, mean[1] / L, mean[2] / L] };
}

const leanDistance = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

// How unlike the tile one icon variant is, at its best placement (lower is
// closer; the same item scores ~0.2-1.0, other items mostly 0.6+).
function variantScore(tile, v, shift = SHIFT) {
  const off = Math.round((T - v.size) / 2);
  const n = v.xs.length;
  const A = new Float32Array(n * 3);
  const idx = new Int32Array(n);
  let best = Infinity;
  for (let dy = -shift; dy <= shift; dy++) {
    for (let dx = -shift; dx <= shift; dx++) {
      let m = 0;
      for (let k = 0; k < n; k++) {
        const tx = v.xs[k] + off + dx, ty = v.ys[k] + off + dy;
        if (tx < 0 || ty < 0 || tx >= T || ty >= T) continue;
        const i = (ty * T + tx) * 3;
        A[m * 3] = tile[i]; A[m * 3 + 1] = tile[i + 1]; A[m * 3 + 2] = tile[i + 2];
        idx[m] = k;
        m++;
      }
      if (m < n * 0.8) continue;
      const a = stats(A.subarray(0, m * 3));
      const b = v.stats;
      let d = 0;
      for (let k = 0; k < m; k++) {
        const kk = idx[k] * 3;
        for (let c = 0; c < 3; c++) {
          const za = (A[k * 3 + c] - a.mean[c]) / a.sd[c];
          const zb = (v.px[kk + c] - b.mean[c]) / b.sd[c];
          d += Math.abs(za - zb);
        }
      }
      const total = d / (m * 3) + leanDistance(a.lean, b.lean) * CHROMA_WEIGHT;
      if (total < best) best = total;
    }
  }
  return best;
}

// The library, loaded once (from data/ when it's there).
function library() {
  libraryPromise ||= buildLibrary().catch((err) => {
    libraryPromise = null;
    throw err;
  });
  return libraryPromise;
}

// The items whose icon looks most like the tile: [{ name, score }], best
// first. `tileB64`: lib/lootOcr.js iconTile.
async function rankByIcon(tileB64, { top = 5 } = {}) {
  if (!tileB64) return [];
  const tile = Buffer.from(tileB64, 'base64');
  if (tile.length !== T * T * 3) return [];
  const items = await library();
  // A quick look first (middle size, centered only), then the full
  // comparison for the closest ones.
  const shortlist = items
    .map((it) => ({ it, quick: variantScore(tile, it.variants[1], 0) }))
    .sort((a, b) => a.quick - b.quick)
    .slice(0, PREFILTER);
  return shortlist
    .map(({ it }) => ({ name: it.name, score: Math.min(...it.variants.map((v) => variantScore(tile, v))) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, top);
}

// How unlike the tile one named item's icon is (Infinity: no icon for it).
async function iconScoreFor(tileB64, name) {
  if (!tileB64 || !name) return Infinity;
  const tile = Buffer.from(tileB64, 'base64');
  if (tile.length !== T * T * 3) return Infinity;
  const it = (await library()).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  return it ? Math.min(...it.variants.map((v) => variantScore(tile, v))) : Infinity;
}

module.exports = { rankByIcon, iconScoreFor, library };
