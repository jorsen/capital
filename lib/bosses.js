// Boss finder for the loot-list reader (lib/lootOcr.js, copied from
// Sovereign). Same findBossInText() API as Sovereign's lib/bosses.js, but the
// names are Capital's own Boss Timers list, which lives in the database: the
// PC bot calls setBossNames() with it before reading a screenshot.
//
// A boss is recognized by any word of its name that no other boss shares
// ("dardaloca", "tigdal"), allowing one typo in words of 5+ letters and two
// in words of 8+ -- loot lists show "Dardaloca of Fear-Kurashi".

// The same bosses as a game in another language shows them on its loot list
// ("ทิกดัลที่บ้าคลั่ง-Player" = Frenzied Tigdal): the game's own names, from
// lib/gameNames.json (scripts/fetch-game-names.js).
const { textLang, keyFor, substringDistance } = require('./gameText');
const { bosses: GAME_BOSSES } = require('./gameNames.json');

let BOSS_WORDS = [];
let FOREIGN_BOSSES = [];

const words = (text) => String(text || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) || [];
const same = (s) => words(s).join(' ');

// Each boss's names in the game's other languages: [{ boss, lang, key }],
// `boss` being the name as given (the Boss Timers list's).
function gameNamesOf(bossNames) {
  return (bossNames || []).filter(Boolean).flatMap((boss) => {
    const entry = Object.entries(GAME_BOSSES).find(([en]) => same(en) === same(boss));
    return Object.entries(entry?.[1] || {}).flatMap(([lang, list]) => list.map((name) => ({ boss, lang, key: keyFor(lang)(name) })));
  });
}

function setBossNames(names) {
  const all = (names || []).filter(Boolean).map((boss) => ({ boss, words: [...new Set(words(boss).filter((w) => w.length >= 4 && w !== 'boss'))] }));
  const count = new Map();
  for (const b of all) for (const w of b.words) count.set(w, (count.get(w) || 0) + 1);
  FOREIGN_BOSSES = gameNamesOf(names);
  BOSS_WORDS = all.flatMap((b) => b.words.filter((w) => count.get(w) === 1).map((word) => ({ word, boss: b.boss })));
}

// Edit distance where swapping two neighboring letters counts as one typo.
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// OCR slips allowed: ~15% of the letters for Thai, 1 in 4 characters for the
// others (their names are short, each character read right or wrong whole).
// The closest boss wins; two equally close: none, rather than a guess.
const slipRate = (lang) => (lang === 'th' ? 0.15 : 0.25);
function findForeignBoss(text, lang, { partial = false } = {}) {
  return matchGameName(text, lang, FOREIGN_BOSSES, { partial });
}

// The boss whose name (in `lang`) is in the text, among `names` (from
// gameNamesOf), or null. `partial`: a piece of one boss's name counts too.
function matchGameName(text, lang, names, { partial = false } = {}) {
  const key = keyFor(lang)?.(text) || '';
  if (!key) return null;
  const hits = names
    .filter((b) => b.lang === lang)
    .map((b) => ({ boss: b.boss, d: substringDistance(b.key, key), allowed: Math.floor(b.key.length * slipRate(lang)) }))
    .filter((b) => b.d <= b.allowed)
    .sort((a, b) => a.d - b.d);
  if (hits.length && !(hits[1] && hits[1].d === hits[0].d && hits[1].boss !== hits[0].boss)) return hits[0].boss;
  return partial ? findCutOffBoss(key, lang, names) : null;
}

// A loot list's boss column is narrow: a long name is cut off at both ends
// ("แห่งความสยองขวัญ - Kuras" for ดัลดาโรก้าแห่งความสยองขวัญ-Kurashi, Dardaloca
// of Fear). The piece that shows is found inside each boss's full name. It
// must be long enough to mean something, and clearly closer to one boss than
// to any other: "แห่งความ" ("of the") is in five bosses, so it names none.
const CUT_OFF_MIN_LETTERS = { th: 8, zh: 3, ko: 3, ja: 3 };
function findCutOffBoss(key, lang, names) {
  if (key.length < (CUT_OFF_MIN_LETTERS[lang] || 3)) return null;
  const allowed = Math.floor(key.length * slipRate(lang));
  const best = new Map();   // boss -> closest distance over its names
  for (const b of names) {
    if (b.lang !== lang) continue;
    const d = substringDistance(key, b.key);
    if (!best.has(b.boss) || d < best.get(b.boss)) best.set(b.boss, d);
  }
  const [first, second] = [...best].sort((a, b) => a[1] - b[1]);
  if (!first || first[1] > allowed) return null;
  if (second && second[1] < first[1] + Math.max(2, allowed + 1)) return null;
  return first[0];
}

/**
 * @returns {{ schedule: 'cave', label: 'Cave', boss: string } | null}
 *   the first boss mentioned in the text
 */
function findBossInText(text, { lang = textLang(text), partial = false } = {}) {
  const foreign = lang && findForeignBoss(text, lang, { partial });
  if (foreign) return { schedule: 'cave', label: 'Cave', boss: foreign };
  for (const w of words(text)) {
    const allowed = w.length >= 8 ? 2 : w.length >= 5 ? 1 : 0;
    const hit = BOSS_WORDS.find((b) => b.word === w || (allowed && Math.abs(b.word.length - w.length) <= allowed && editDistance(b.word, w) <= allowed));
    if (hit) return { schedule: 'cave', label: 'Cave', boss: hit.boss };
  }
  return null;
}

function bossTitle({ boss }) {
  return boss;
}

// A boss typed in a post in the game's other languages -- Thai, Chinese,
// Korean or Japanese ("ดัลดาโรก้าแห่งความสยองขวัญ", "恐懼之達爾達洛卡", or just
// "ดัลดาโรก้า" as the English posts write "Dardaloca") -- as its name on
// `bossNames` (the Boss Timers list), or null. Each language in the text is
// tried: the whole name first, then a word that is a clear piece of one
// boss's name. Two bosses named: null, rather than a guess.
const TYPED_LANGS = ['th', 'zh', 'ko', 'ja'];
let typedCache = { list: null, names: [] };
function findTypedGameBoss(text, bossNames) {
  const list = (bossNames || []).join('\n');
  if (typedCache.list !== list) typedCache = { list, names: gameNamesOf(bossNames) };
  const { names } = typedCache;
  const found = new Set();
  for (const lang of TYPED_LANGS) {
    if (!keyFor(lang)(text)) continue;
    const whole = matchGameName(text, lang, names);
    if (whole) { found.add(whole); continue; }
    for (const piece of String(text).split(/[\s,.:;!?()[\]{}"'|/\\-]+/)) {
      const boss = matchGameName(piece, lang, names, { partial: true });
      if (boss) found.add(boss);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

module.exports = { setBossNames, findBossInText, bossTitle, findTypedGameBoss };
