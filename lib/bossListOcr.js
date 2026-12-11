// Reads the game's boss list screenshot (one row per boss: title + name on
// the left, "2 h 44 m left" in the middle, the cave, the drops) into
// [{ boss, minutesLeft, text }]. Used by the PC bot (discord-bot/) to set
// boss timers straight from the game's own countdown -- never by the
// website (tesseract.js + sharp are PC-only, see lib/caveOcrScan.js).
//
// Pure function of the image and the boss names: no Discord, no database.
const path = require('path');
const { setBossNames, findBossInText } = require('./bosses');

const OCR_DATA_DIR = path.join(__dirname, '..', 'ocr-data');

let workerPromise = null;
function getWorker() {
  if (!workerPromise) {
    const { createWorker, PSM } = require('tesseract.js');
    workerPromise = (async () => {
      const worker = await createWorker('eng', 1, { langPath: OCR_DATA_DIR, gzip: false, cacheMethod: 'none' });
      // SPARSE_TEXT: the list is short bits of text spread over a wide row.
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, user_defined_dpi: '300' });
      return worker;
    })();
    workerPromise.catch(() => { workerPromise = null; }); // let the next call retry
  }
  return workerPromise;
}

// Light text on a dark panel -> dark text on white, about 2x so the small
// time digits read cleanly. Width is capped: a 4K shot needs no upscaling.
async function prepare(buffer) {
  const sharp = require('sharp');
  const meta = await sharp(buffer).metadata();
  const width = Math.min(3600, Math.max(1, Math.round((meta.width || 1800) * (meta.width < 2400 ? 2 : 1))));
  return sharp(buffer).rotate().resize({ width }).grayscale().negate().normalise().png().toBuffer();
}

// OCR mixes up digits and letters in "31 m left" ("3l m", "3I m", "O h").
const DIGITISH = { l: '1', I: '1', '|': '1', i: '1', O: '0', o: '0', S: '5', B: '8', Z: '2' };
const digitsOf = (s) => Number(String(s).replace(/[lI|iOoSBZ]/g, (c) => DIGITISH[c]));
const NUM = '[0-9lI|iOoSBZ]{1,3}';
// "2 h 44 m left", "31 m left", "1 d 3 h left", "45 s left"; the spaces are optional.
const TIME_RE = new RegExp(`(?:(${NUM})\\s*d\\s*)?(?:(${NUM})\\s*h\\s*)?(?:(${NUM})\\s*m(?:in)?\\s*)?(?:(${NUM})\\s*s\\s*)?left`, 'i');

/** "2 h 44 m left" -> 164 (minutes, seconds as a fraction), or null. */
function parseTimeLeft(text) {
  const m = TIME_RE.exec(text || '');
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return null;
  const [d, h, min, s] = [m[1], m[2], m[3], m[4]].map((v) => (v ? digitsOf(v) : 0));
  if ([d, h, min, s].some((v) => !Number.isFinite(v))) return null;
  if (h > 23 + (d ? 0 : 100) || min > 59 || s > 59) return null;
  return d * 1440 + h * 60 + min + s / 60;
}

// Tesseract's lines with their boxes.
function linesOf(data) {
  const out = [];
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const text = (line.text || '').replace(/\s+/g, ' ').trim();
        if (text) out.push({ text, box: line.bbox });
      }
    }
  }
  return out;
}

const midY = (b) => (b.y0 + b.y1) / 2;

/**
 * @param {Buffer} buffer  the screenshot
 * @param {{ name: string }[]} bosses  the Boss Timers list
 * @returns {Promise<{ rows: { boss: string, minutesLeft: number, text: string }[], isBossList: boolean }>}
 *   isBossList: the shot has the list's "… left" countdowns at all.
 */
async function readBossList(buffer, bosses) {
  const worker = await getWorker();
  const image = await prepare(buffer);
  const { data } = await worker.recognize(image, {}, { blocks: true, text: true });
  const lines = linesOf(data);
  // Any word of a boss's own name, one OCR typo allowed (lib/bosses.js).
  setBossNames(bosses.map((b) => b.name));
  const bossIn = (text) => findBossInText(text)?.boss || null;

  const times = [];
  const names = [];
  for (const line of lines) {
    const minutesLeft = parseTimeLeft(line.text);
    if (minutesLeft !== null) {
      times.push({ ...line, minutesLeft });
      // The name can share the line with the time when the row is read as one line.
      const before = line.text.slice(0, TIME_RE.exec(line.text).index);
      const boss = bossIn(before);
      if (boss) names.push({ ...line, boss });
      continue;
    }
    const boss = bossIn(line.text);
    if (boss) names.push({ ...line, boss });
  }

  // Each countdown belongs to the boss name on the same row: the name whose
  // line is closest vertically, within one row's height.
  const rows = [];
  const used = new Set();
  for (const t of times) {
    const rowHeight = Math.max(t.box.y1 - t.box.y0, 1) * 3;
    let best = null;
    for (const n of names) {
      if (used.has(n)) continue;
      const d = Math.abs(midY(n.box) - midY(t.box));
      if (d <= rowHeight && (!best || d < best.d)) best = { n, d };
    }
    if (!best) continue;
    used.add(best.n);
    if (rows.some((r) => r.boss === best.n.boss)) continue; // first sighting wins
    rows.push({ boss: best.n.boss, minutesLeft: t.minutesLeft, text: `${best.n.text} · ${t.text}` });
  }
  return { rows, isBossList: times.length > 0 };
}

module.exports = { readBossList, parseTimeLeft };
