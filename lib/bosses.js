// Boss finder for the loot-list reader (lib/lootOcr.js, copied from
// Sovereign). Same findBossInText() API as Sovereign's lib/bosses.js, but the
// names are Capital's own Boss Timers list, which lives in the database: the
// PC bot calls setBossNames() with it before reading a screenshot.
//
// A boss is recognized by any word of its name that no other boss shares
// ("dardaloca", "tigdal"), allowing one typo in words of 5+ letters and two
// in words of 8+ -- loot lists show "Dardaloca of Fear-Kurashi".

let BOSS_WORDS = [];

const words = (text) => String(text || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) || [];

function setBossNames(names) {
  const all = (names || []).filter(Boolean).map((boss) => ({ boss, words: [...new Set(words(boss).filter((w) => w.length >= 4 && w !== 'boss'))] }));
  const count = new Map();
  for (const b of all) for (const w of b.words) count.set(w, (count.get(w) || 0) + 1);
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

/**
 * @returns {{ schedule: 'cave', label: 'Cave', boss: string } | null}
 *   the first boss mentioned in the text
 */
function findBossInText(text) {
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
