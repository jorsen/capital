// Builds assets/capital-records.ico from public/favicon.svg (the site's
// "CR" logo): one PNG per size Windows uses, packed into an .ico container.
//   node scripts/make-icon.js
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const svg = fs.readFileSync(path.join(__dirname, '..', 'public', 'favicon.svg'));
const out = path.join(__dirname, '..', 'assets', 'capital-records.ico');

(async () => {
  const pngs = [];
  for (const size of SIZES) pngs.push(await sharp(svg, { density: Math.max(72, (72 * size) / 64 * 2) }).resize(size, size).png().toBuffer());
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach((png, i) => {
    const size = SIZES[i];
    const e = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, e); // 0 means 256
    dir.writeUInt8(size >= 256 ? 0 : size, e + 1);
    dir.writeUInt8(0, e + 2); // no palette
    dir.writeUInt8(0, e + 3);
    dir.writeUInt16LE(1, e + 4); // color planes
    dir.writeUInt16LE(32, e + 6); // bits per pixel
    dir.writeUInt32LE(png.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  fs.writeFileSync(out, Buffer.concat([header, dir, ...pngs]));
  console.log(`Wrote ${out} (${SIZES.join(', ')} px)`);
})();
