// Builds lib/itemGrades.json: each item's grade (common, uncommon, rare,
// epic, legendary, mythic) from nightcrows.th.gl, for every item name
// Capital knows (the item list and cave loot records). The loot-list reader
// uses it with the icon's frame color to tell apart items whose cut-off
// names are the same ("...e Scroll of Escalation": Arcane is Rare, Higher
// Arcane Epic, Superior Arcane Legendary).
//
//   node --env-file=.env.local scripts/fetch-item-grades.js
//
// Run it again after adding items. Commit lib/itemGrades.json.
const fs = require('fs');
const path = require('path');
const { sql } = require('../lib/db');
const { SAME_ITEM } = require('../lib/gameItemNames');

const OUT = path.join(__dirname, '..', 'lib', 'itemGrades.json');
const GRADES = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic'];
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const UA = { 'User-Agent': 'Mozilla/5.0' };

async function thglItems() {
  const html = (await (await fetch('https://nightcrows.th.gl/db', { headers: UA })).text()).replace(/\\"/g, '"');
  const re = /\{"id":"([a-z]+_\d+)","name":"([^"]+)","section":"([a-z_]+)"/g;
  const byKey = new Map();
  const rank = (section) => (['gear', 'materials', 'consumables'].includes(section) ? 0 : 1);
  for (let m; (m = re.exec(html)); ) {
    const item = { id: m[1], name: m[2], section: m[3] };
    const prev = byKey.get(key(item.name));
    if (!prev || rank(item.section) < rank(prev.section)) byKey.set(key(item.name), item);
  }
  return byKey;
}

// The grade named most often on the item's page.
async function gradeOf(item) {
  const html = await (await fetch(`https://nightcrows.th.gl/db/${item.section}/${item.id}`, { headers: UA })).text();
  let best = null, bestCount = 0;
  for (const g of GRADES) {
    const n = (html.match(new RegExp(`[^a-zA-Z.]${g}[^a-zA-Z.]`, 'g')) || []).length;
    if (n > bestCount) [best, bestCount] = [g, n];
  }
  return best ? best.toLowerCase() : null;
}

(async () => {
  const [{ rows: catalog }, { rows: dropped }] = await Promise.all([
    sql`SELECT name FROM item_categories`,
    sql`SELECT DISTINCT item AS name FROM cave_records`,
  ]);
  const names = [...new Set([...catalog, ...dropped].map((r) => r.name))].sort();
  const gameNameFor = new Map(Object.entries(SAME_ITEM).map(([game, ours]) => [key(ours), game]));
  const thgl = await thglItems();
  const grades = {};
  const missing = [];
  const queue = [...names];
  const worker = async () => {
    for (let name; (name = queue.shift()); ) {
      const item = thgl.get(key(name)) || thgl.get(key(gameNameFor.get(key(name)) || ''));
      if (!item) { missing.push(name); continue; }
      try {
        const g = await gradeOf(item);
        if (g) grades[name] = g; else missing.push(name);
      } catch {
        missing.push(name);
      }
    }
  };
  await Promise.all([1, 2, 3, 4].map(worker));
  const sorted = Object.fromEntries(Object.entries(grades).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(OUT, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`Wrote ${Object.keys(sorted).length} grades to ${path.relative(process.cwd(), OUT)}.`);
  if (missing.length) console.log(`No grade found (not on nightcrows.th.gl by that name): ${missing.sort().join(', ')}`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
