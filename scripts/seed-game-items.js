// Seeds every Night Crows item of Rare grade or better (gear and materials)
// into the item list, and writes every item's grade to lib/itemGrades.json.
// Source: nightcrows.th.gl's equipment and materials listings, whose name
// colors are the grades. Cash-shop-only items (costume / glider tickets,
// cash accessories, coupons) are left out: bosses never drop them.
//
//   node --env-file=.env.local scripts/seed-game-items.js           # dry run
//   node --env-file=.env.local scripts/seed-game-items.js --apply   # writes
//
// New items are added hidden (out of the loot pickers' way -- the loot
// reader and "add loot" search still know them), with their icon copied
// into public/item-icons (nightcrows.th.gl refuses its images on other sites). Items Capital already has (same name, or
// the guild's shorter name, lib/gameItemNames.js) aren't added again.
// lib/itemGrades.json is used by the loot reader with each icon's frame
// color; commit it after running.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sql, ensureSchema } = require('../lib/db');
const { SAME_ITEM, capitalNameFor } = require('../lib/gameItemNames');

const APPLY = process.argv.includes('--apply');
const UA = { 'User-Agent': 'Mozilla/5.0' };
const LISTS = ['https://nightcrows.th.gl/db/equipment', 'https://nightcrows.th.gl/db/materials'];
const ICON_URL = (id) => `https://cdn.th.gl/night-crows/icons/db/${id}.webp`;
const GRADE_BY_COLOR = {
  '#d2cdbe': 'common',
  '#589c89': 'uncommon',
  '#71c7e7': 'rare',
  '#9d71b9': 'epic',
  '#f2bb8f': 'legendary',
  '#f3e6aa': 'mythic',
  '#ffd966': 'mythic',
  '#e05a5a': 'red',
};
const SEED_GRADES = new Set(['rare', 'epic', 'legendary', 'mythic', 'red']);
const SKIP_GROUPS = /CostumeTicket|GliderTicket|CashAccessory|DiscountCoupon/i;
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// The database connection can drop for a moment (ECONNRESET): retry.
async function retry(fn, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

async function gameItems() {
  const re = /\{"id":"([a-z]+_\d+)","name":"([^"]+)","groupId":"([^"]*)",(?:"text":"[^"]*",)?"color":"(#[0-9a-fA-F]{6})"/g;
  const items = new Map();
  for (const url of LISTS) {
    const res = await fetch(url, { headers: UA });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const html = (await res.text()).replace(/\\"/g, '"');
    for (let m; (m = re.exec(html)); ) {
      const name = m[2];
      if (/\(Bound\)$/.test(name) || items.has(name)) continue;
      items.set(name, { id: m[1], name, group: m[3], grade: GRADE_BY_COLOR[m[4].toLowerCase()] || null });
    }
  }
  return [...items.values()];
}

(async () => {
  await retry(() => ensureSchema());
  const items = await gameItems();
  console.log(`nightcrows.th.gl: ${items.length} items (not counting "(Bound)" copies)`);
  const byKey = new Map(items.map((i) => [key(i.name), i]));

  // Grades for every game item, and for Capital's own names of them.
  const grades = {};
  for (const i of items) if (i.grade) grades[i.name] = i.grade;
  for (const [game, ours] of Object.entries(SAME_ITEM)) if (byKey.get(key(game))?.grade) grades[ours] = byKey.get(key(game)).grade;
  const { rows: existing } = await retry(() => sql`SELECT name FROM item_categories`);
  const have = new Set(existing.map((r) => key(r.name)));
  const haveLower = new Set(existing.map((r) => r.name.toLowerCase()));
  // Already in Capital under its own (shorter) name: not added again.
  const known = (i) => have.has(key(i.name)) || Boolean(capitalNameFor(i.name, haveLower) && have.has(key(capitalNameFor(i.name, haveLower))));

  const toAdd = items.filter((i) => SEED_GRADES.has(i.grade) && !SKIP_GROUPS.test(i.group) && !known(i));
  const count = {};
  for (const i of toAdd) count[i.grade] = (count[i.grade] || 0) + 1;
  console.log(`To add (hidden): ${toAdd.length} -- ${JSON.stringify(count)}`);
  console.log(`  e.g. ${toAdd.slice(0, 12).map((i) => i.name).join(', ')} ...`);

  const out = path.join(__dirname, '..', 'lib', 'itemGrades.json');
  const sorted = Object.fromEntries(Object.entries(grades).sort(([a], [b]) => a.localeCompare(b)));
  if (!APPLY) {
    console.log(`\nDry run -- nothing written (would write ${Object.keys(sorted).length} grades). Run with --apply.`);
    process.exit(0);
  }
  fs.writeFileSync(out, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`Wrote ${Object.keys(sorted).length} grades to lib/itemGrades.json`);

  let added = 0;
  for (let i = 0; i < toAdd.length; i += 50) {
    const batch = toAdd.slice(i, i + 50);
    await Promise.all(batch.map((it) => retry(() => sql`
      INSERT INTO item_categories (id, name, icon_url, hidden)
      VALUES (${crypto.randomUUID()}, ${it.name}, ${ICON_URL(it.id)}, true)
      ON CONFLICT (name) DO NOTHING
    `)));
    added += batch.length;
    process.stdout.write(`\r  added ${added}/${toAdd.length}`);
  }
  await sql`
    INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description)
    VALUES (${crypto.randomUUID()}, NULL, 'seed script', 'system', 'create', 'item_category', NULL,
      ${`Seeded ${added} Night Crows items of Rare grade or better (hidden)`})
  `.catch(() => {});
  console.log(`\nDone: ${added} items added (hidden). Copying their icons into the app...`);
  // nightcrows.th.gl refuses its images on other sites: copy them into
  // public/item-icons (scripts/localize-item-icons.js).
  require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'localize-item-icons.js')], { stdio: 'inherit', env: process.env });
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
