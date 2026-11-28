// Seeds the Night Crows boss-drop items (lib/nightCrowsItems.js) into the
// item list (item_categories), with their in-game icons.
//
//   node --env-file=.env.local scripts/seed-nightcrows-items.js           # dry run: prints the plan
//   node --env-file=.env.local scripts/seed-nightcrows-items.js --apply   # writes it
//
// Icons come from nightcrows.th.gl (its item database; icon files on
// cdn.th.gl) and are saved under public/item-icons/, so the site serves them
// itself. Commit them with the rest of public/.
//
// - An item Capital already has (same name ignoring case/punctuation, or the
//   shorter name the guild uses -- see SAME_ITEM) is not added again; it
//   only gets the icon if it has none.
// - Other Capital items without an icon get one too when th.gl has an item
//   of exactly that name.
// - New items are added hidden (kept out of the loot pickers) so the
//   pickers don't suddenly grow by 100+ entries; unhide any you need on the
//   site. The screenshot loot reader knows hidden items too.
// - Never overwrites an icon someone already set.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sql, ensureSchema } = require('../lib/db');
const { NIGHT_CROWS_ITEMS } = require('../lib/nightCrowsItems');

const APPLY = process.argv.includes('--apply');
const ICON_DIR = path.join(__dirname, '..', 'public', 'item-icons');
const DB_URL = 'https://nightcrows.th.gl/db';
const ICON_URL = (id) => `https://cdn.th.gl/night-crows/icons/db/${id}.webp`;

// Game name -> the name Capital already uses for that same item.
const SAME_ITEM = {
  'Brilliant Weapon Enhancement Scroll': 'Brilliant Weapon Enhancement',
  'Brilliant Armor Enhancement Scroll': 'Brilliant Armor Enhancement',
  'Brilliant Accessory Enhancement Scroll': 'Brilliant Accessory Enhancement',
  'Pitch-black Weapon Enhancement Scroll': 'Pitch-black Weapon Enhancement',
  'Pitch-black Armor Enhancement Scroll': 'Pitch-black Armor Enhancement',
  'Pitch-black Accessory Enhancement Scroll': 'Pitch-black Accessory Enhancement',
  'Brilliant Weapon Refinement Stone': 'Brilliant Weapon Refinement',
  'Brilliant Armor Refinement Stone': 'Brilliant Armor Refinement',
  'Brilliant Accessory Refinement Stone': 'Brilliant Accessory Refinement',
  'Magical Rune Slate': 'Rune Slate',
  "House of Merowinger's Gaiters": "Merowinger's Gaiters",
  "House of Grimaldi's Wand": "Grimaldi's Wand",
  "Betelgeuse's Veneration": "Betelguese's Veneration",
};

const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const slug = (s) => String(s).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Every item on th.gl's database page: { id, name, section }. Bound copies
// ("Frozen Tear (Bound)") are separate entries with their own names.
async function loadThglItems() {
  const res = await fetch(DB_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`${DB_URL} answered ${res.status}`);
  const html = (await res.text()).replace(/\\"/g, '"');
  const re = /\{"id":"([a-z]+_\d+)","name":"([^"]+)","section":"([a-z_]+)"/g;
  const byKey = new Map();
  // Prefer gear/materials over chests, recipes and collections that share a name.
  const rank = (section) => (['gear', 'materials', 'consumables'].includes(section) ? 0 : 1);
  for (let m; (m = re.exec(html)); ) {
    const item = { id: m[1], name: m[2], section: m[3] };
    const k = key(item.name);
    const prev = byKey.get(k);
    if (!prev || rank(item.section) < rank(prev.section)) byKey.set(k, item);
  }
  return byKey;
}

async function downloadIcon(thglId, name) {
  const file = `${slug(name)}.webp`;
  const dest = path.join(ICON_DIR, file);
  if (!fs.existsSync(dest)) {
    const res = await fetch(ICON_URL(thglId), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`icon for ${name} (${thglId}) answered ${res.status}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }
  return `/item-icons/${file}`;
}

(async () => {
  await ensureSchema();
  const thgl = await loadThglItems();
  console.log(`nightcrows.th.gl: ${thgl.size} item names`);
  const { rows: existing } = await sql`SELECT id, name, icon_url FROM item_categories`;
  const capByKey = new Map(existing.map((r) => [key(r.name), r]));

  const plan = { add: [], icon: [], skip: [] };
  const seen = new Set();
  for (const gameName of NIGHT_CROWS_ITEMS) {
    const thglItem = thgl.get(key(gameName));
    const target = capByKey.get(key(SAME_ITEM[gameName] || gameName));
    if (target) {
      seen.add(target.id);
      if (!target.icon_url && thglItem) plan.icon.push({ row: target, thglItem, from: gameName });
      else plan.skip.push(`${target.name}${target.icon_url ? ' (has icon)' : ' (no icon on th.gl)'}`);
    } else {
      plan.add.push({ name: gameName, thglItem });
    }
  }
  // Capital items outside the boss-drop list: icon by exact name.
  for (const row of existing) {
    if (seen.has(row.id) || row.icon_url) continue;
    const thglItem = thgl.get(key(row.name));
    if (thglItem) plan.icon.push({ row, thglItem, from: thglItem.name });
  }

  console.log(`\nNew items (${plan.add.length}), added hidden:`);
  for (const a of plan.add) console.log(`  + ${a.name}${a.thglItem ? '' : '  (no icon found)'}`);
  console.log(`\nIcons for existing items (${plan.icon.length}):`);
  for (const i of plan.icon) console.log(`  ~ ${i.row.name}${i.from !== i.row.name ? `  (game: ${i.from})` : ''}`);
  console.log(`\nAlready fine (${plan.skip.length}).`);

  if (!APPLY) {
    console.log('\nDry run -- nothing written. Run again with --apply to write it.');
    process.exit(0);
  }

  fs.mkdirSync(ICON_DIR, { recursive: true });
  let added = 0, iconed = 0, failed = 0;
  for (const a of plan.add) {
    let iconUrl = null;
    try {
      if (a.thglItem) iconUrl = await downloadIcon(a.thglItem.id, a.name);
    } catch (err) {
      failed++;
      console.error(`  ! ${err.message}`);
    }
    await sql`
      INSERT INTO item_categories (id, name, icon_url, hidden)
      VALUES (${crypto.randomUUID()}, ${a.name}, ${iconUrl}, true)
      ON CONFLICT (name) DO NOTHING
    `;
    added++;
  }
  for (const i of plan.icon) {
    try {
      const iconUrl = await downloadIcon(i.thglItem.id, i.row.name);
      await sql`UPDATE item_categories SET icon_url = ${iconUrl} WHERE id = ${i.row.id} AND icon_url IS NULL`;
      iconed++;
    } catch (err) {
      failed++;
      console.error(`  ! ${err.message}`);
    }
  }
  await sql`
    INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description)
    VALUES (${crypto.randomUUID()}, NULL, 'seed script', 'system', 'create', 'item_category', NULL,
      ${`Seeded Night Crows items: ${added} added (hidden), ${iconed} icons set on existing items`})
  `.catch(() => {});
  console.log(`\nDone: ${added} items added, ${iconed} icons set, ${failed} problem(s).`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
