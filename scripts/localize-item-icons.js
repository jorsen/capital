// Copies item icons that point at nightcrows.th.gl's image server
// (cdn.th.gl) into public/item-icons/, and points the items at the copies.
// That server refuses images shown on other websites (hotlink protection:
// 403 with our site as the referrer), so linked icons showed up broken.
// Icons missing on the server too are cleared (the site shows a blank tile).
//
//   node --env-file=.env.local scripts/localize-item-icons.js
//
// Safe to run again: only items still pointing at cdn.th.gl are touched.
// Commit public/item-icons/ afterwards.
const fs = require('fs');
const path = require('path');
const { sql } = require('../lib/db');

const ICON_DIR = path.join(__dirname, '..', 'public', 'item-icons');
const slug = (s) => String(s).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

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

(async () => {
  const { rows } = await retry(() => sql`SELECT id, name, icon_url FROM item_categories WHERE icon_url LIKE 'https://cdn.th.gl/%'`);
  console.log(`${rows.length} items link to cdn.th.gl`);
  fs.mkdirSync(ICON_DIR, { recursive: true });
  let saved = 0, missing = 0, failed = 0;
  const queue = [...rows];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let r; (r = queue.shift()); ) {
      const file = `${slug(r.name)}.webp`;
      try {
        let res = null;
        for (let t = 0; t < 3 && !(res && (res.ok || res.status === 404)); t++) {
          res = await fetch(r.icon_url, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null); // no referrer
        }
        if (res && res.ok) {
          fs.writeFileSync(path.join(ICON_DIR, file), Buffer.from(await res.arrayBuffer()));
          await retry(() => sql`UPDATE item_categories SET icon_url = ${`/item-icons/${file}`} WHERE id = ${r.id}`);
          saved++;
        } else if (res && res.status === 404) {
          await retry(() => sql`UPDATE item_categories SET icon_url = NULL WHERE id = ${r.id}`);
          missing++;
        } else {
          failed++;
        }
      } catch (err) {
        failed++;
        console.error(`  ! ${r.name}: ${err.message}`);
      }
      const n = saved + missing + failed;
      if (n % 100 === 0) process.stdout.write(`\r  ${n}/${rows.length}`);
    }
  }));
  console.log(`\nDone: ${saved} icons copied into public/item-icons, ${missing} missing on the server (cleared), ${failed} failed (run again).`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
