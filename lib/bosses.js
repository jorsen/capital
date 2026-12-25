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

function setBossNames(names) {
  const all = (names || []).filter(Boolean).map((boss) => ({ boss, words: [...new Set(words(boss).filter((w) => w.length >= 4 && w !== 'boss'))] }));
  const count = new Map();
  for (const b of all) for (const w of b.words) count.set(w, (count.get(w) || 0) + 1);
  const same = (s) => words(s).join(' ');
  FOREIGN_BOSSES = all.flatMap(({ boss }) => {
    const entry = Object.entries(GAME_BOSSES).find(([en]) => same(en) === same(boss));
    return Object.entries(entry?.[1] || {}).flatMap(([lang, list]) => list.map((name) => ({ boss, lang, key: keyFor(lang)(name) })));
  });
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
function findForeignBoss(text, lang) {
  const key = keyFor(lang)(text);
  const hits = FOREIGN_BOSSES
    .filter((b) => b.lang === lang)
    .map((b) => ({ boss: b.boss, d: substringDistance(b.key, key), allowed: Math.floor(b.key.length * (lang === 'th' ? 0.15 : 0.25)) }))
    .filter((b) => b.d <= b.allowed)
    .sort((a, b) => a.d - b.d);
  if (!hits.length || (hits[1] && hits[1].d === hits[0].d && hits[1].boss !== hits[0].boss)) return null;
  return hits[0].boss;
}

/**
 * @returns {{ schedule: 'cave', label: 'Cave', boss: string } | null}
 *   the first boss mentioned in the text
 */
function findBossInText(text, { lang = textLang(text) } = {}) {
  const foreign = lang && findForeignBoss(text, lang);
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

module.exports = { setBossNames, findBossInText, bossTitle };
