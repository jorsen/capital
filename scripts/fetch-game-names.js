// Builds lib/gameNames.json: item and boss names as the game shows them in
// other languages, from nightcrows.th.gl (the game's own text), under the
// English name Capital uses. The loot-list reader uses it to read a list from
// a game set to Thai, Traditional Chinese, Korean or Japanese.
//
//   node --env-file=.env.local scripts/fetch-game-names.js
//
// Only reads the database. Run it again after adding items or when the game
// adds new ones, and commit lib/gameNames.json.
const fs = require('fs');
const path = require('path');
const { sql } = require('../lib/db');
const { SAME_ITEM } = require('../lib/gameItemNames');

const OUT = path.join(__dirname, '..', 'lib', 'gameNames.json');
const BASE = 'https://nightcrows.th.gl';
const LANGS = { en: '', th: '/th', zh: '/zh-TW', ko: '/ko', ja: '/ja' };
// Where loot is listed. Gear first: a name shared with a box is the gear's.
const ITEM_SECTIONS = ['equipment', 'materials', 'consumables', 'boxes'];
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Every entry of one database page: id -> { name, group }.
async function entries(lang, section) {
  const url = `${BASE}${LANGS[lang]}/db/${section}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const html = (await res.text()).replace(/\\"/g, '"');
  const out = new Map();
  for (const m of html.matchAll(/\{"id":"([a-z0-9_]+)","name":"([^"]+)","groupId":"([^"]*)"/g)) {
    out.set(m[1], { name: m[2].replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).trim(), group: m[3] });
  }
  if (!out.size) throw new Error(`${url}: no entries found (has the site's layout changed?)`);
  return out;
}

// { key(English name): { en, th: [...], zh: [...], ko: [...], ja: [...] } }
function collect(pages, keep = () => true) {
  const byKey = new Map();
  for (const section of pages) {
    const here = new Map();
    for (const [id, { name, group }] of section.en) {
      if (!keep(group)) continue;
      const k = key(name);
      if (byKey.has(k)) continue; // an earlier section has it
      const e = here.get(k) || { en: name, th: [], zh: [], ko: [], ja: [] };
      for (const lang of ['th', 'zh', 'ko', 'ja']) {
        const n = section[lang].get(id)?.name;
        if (n && n !== name && !e[lang].includes(n)) e[lang].push(n);
      }
      here.set(k, e);
    }
    for (const [k, e] of here) byKey.set(k, e);
  }
  return byKey;
}

const namesOnly = ({ en, ...rest }) => Object.fromEntries(Object.entries(rest).filter(([, v]) => v.length));

(async () => {
  const jobs = [...ITEM_SECTIONS, 'bestiary'].flatMap((section) => Object.keys(LANGS).map((lang) => ({ section, lang })));
  const pages = {};
  const queue = [...jobs];
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (let job; (job = queue.shift()); ) (pages[job.section] ||= {})[job.lang] = await entries(job.lang, job.section);
  }));

  const [{ rows: catalog }, { rows: dropped }] = await Promise.all([
    sql`SELECT name FROM item_categories`,
    sql`SELECT DISTINCT item AS name FROM cave_records`,
  ]);
  const gameNameFor = new Map(Object.entries(SAME_ITEM).map(([game, ours]) => [key(ours), key(game)]));
  const gameItems = collect(ITEM_SECTIONS.map((s) => pages[s]));
  const items = {};
  const missing = [];
  for (const name of [...new Set([...catalog, ...dropped].map((r) => r.name))].sort()) {
    const e = gameItems.get(gameNameFor.get(key(name))) || gameItems.get(key(name));
    if (e) items[name] = namesOnly(e);
    else missing.push(name);
  }
  // Every boss, so one added to Boss Timers later is known already.
  const bosses = {};
  for (const e of collect([pages.bestiary], (group) => /boss/i.test(group)).values()) bosses[e.en] = namesOnly(e);

  const lines = (o) => Object.entries(o).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n');
  fs.writeFileSync(OUT, `{\n  "bosses": {\n${lines(bosses)}\n  },\n  "items": {\n${lines(items)}\n  }\n}\n`);
  console.log(`Wrote ${Object.keys(items).length} items and ${Object.keys(bosses).length} bosses to ${path.relative(process.cwd(), OUT)}.`);
  if (missing.length) console.log(`Not on nightcrows.th.gl by that name (${missing.length}): ${missing.join(', ')}`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
