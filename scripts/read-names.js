// Tests the cave attendance OCR on local screenshots, without Discord:
//   npm run read-names -- path/to/shot1.png [shot2.jpg ...]
// Prints every nameplate read. With DATABASE_URL set (e.g. in .env.local),
// also shows how the names match Capital's Members list -- the same sure /
// not-sure split the Discord Review uses.
const fs = require('fs');
const path = require('path');
for (const f of ['.env.local', '.env']) {
  const p = path.join(__dirname, '..', f);
  if (fs.existsSync(p)) process.loadEnvFile(p);
}
const { readNamesFromScreenshot } = require('../lib/attendanceOcr');

(async () => {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error('usage: npm run read-names -- <screenshot> [more screenshots]');
    process.exit(1);
  }
  const perScreenshot = [];
  for (const file of files) {
    const started = Date.now();
    const names = await readNamesFromScreenshot(fs.readFileSync(file));
    perScreenshot.push(names);
    console.log(`\n${file} -- ${names.length} nameplate(s) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    for (const n of names) console.log(`  ${n.uncertain ? '?' : ' '} ${n.name}  [${n.color}]`);
  }
  if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
    const { loadContext, matchMembers } = require('../lib/caveOcrScan');
    const { members } = await loadContext();
    const { sure, unsure } = matchMembers(perScreenshot, members);
    console.log(`\nSure (${sure.length}): ${sure.map((m) => m.name).join(', ') || '-'}`);
    console.log(`Not sure (${unsure.length}): ${unsure.map((m) => `${m.name} (read as ${m.readAs})`).join(', ') || '-'}`);
  } else {
    console.log('\n(Set DATABASE_URL to also match against the Members list.)');
  }
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
