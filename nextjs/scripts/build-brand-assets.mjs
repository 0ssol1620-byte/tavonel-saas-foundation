import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const mark = JSON.parse(await fs.readFile(path.join(root, 'lib/brand-mark.json'), 'utf8'));
// The page-seal mark (deliverables/tavonel_symbol_v2_2.svg, adopted 2026-12-12): a sheet with its
// bottom-right corner cut at 45 degrees and a T chamfered at the same angle. Both are paths inside
// the mark's own viewBox, so the standalone assets are the same drawing as the component: no
// transform, no overhang, transparent ground.
const { sheet, letter } = mark;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${mark.viewBox}" width="32" height="32"><path d="${sheet.d}" fill="${sheet.fill}"/><path d="${letter.d}" fill="${letter.fill}"/></svg>\n`;
const target = path.join(root, 'public/brand');
const ICON_SIZES = [16, 32, 48];
// 1024 and 128 are the rasters the MCP directory registration and its listing card read.
const PNG_SIZES = [32, 128, 192, 512, 1024];
const png = (sharp, size) => sharp(Buffer.from(svg), { density: Math.ceil(72 * size / 32) * 2 }).resize(size, size).png().toBuffer();
if (process.argv.includes('--check')) {
  for (const file of [`brand/${mark.version}.svg`, 'icon.svg']) {
    if (await fs.readFile(path.join(root, 'public', file), 'utf8') !== svg) throw Error(`Brand geometry drift: ${file}`);
  }
  for (const size of PNG_SIZES) {
    const buf = await fs.readFile(path.join(target, `${mark.version}-${size}.png`));
    if (buf.readUInt32BE(16) !== size || buf.readUInt32BE(20) !== size) throw Error(`Invalid ${size}px raster`);
  }
  const ico = await fs.readFile(path.join(target, `${mark.version}.ico`));
  if (ico.readUInt16LE(2) !== 1 || ico.readUInt16LE(4) !== ICON_SIZES.length) throw Error('Invalid icon directory');
  if (!ico.equals(await fs.readFile(path.join(root, 'public/favicon.ico')))) throw Error('Fallback icon drift');
  console.log('Canonical brand assets verified');
} else {
  // Next already pins sharp in the lockfile; no network or image model is involved.
  const nextRequire = createRequire(import.meta.resolve('next/package.json'));
  const { default: sharp } = await import(pathToFileURL(nextRequire.resolve('sharp')).href);
  const rasters = await Promise.all(ICON_SIZES.map(size => png(sharp, size)));
  const header = Buffer.alloc(6 + ICON_SIZES.length * 16);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(ICON_SIZES.length, 4);
  let offset = header.length;
  rasters.forEach((buf, index) => {
    const entry = 6 + index * 16;
    header[entry] = ICON_SIZES[index]; header[entry + 1] = ICON_SIZES[index];
    header.writeUInt16LE(1, entry + 4); header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(buf.length, entry + 8); header.writeUInt32LE(offset, entry + 12);
    offset += buf.length;
  });
  const ico = Buffer.concat([header, ...rasters]);
  await fs.mkdir(target, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(target, `${mark.version}.svg`), svg),
    fs.writeFile(path.join(root, 'public/icon.svg'), svg),
    ...(await Promise.all(PNG_SIZES.map(async size => fs.writeFile(
      path.join(target, `${mark.version}-${size}.png`),
      size === 32 ? rasters[1] : await png(sharp, size),
    )))),
    fs.writeFile(path.join(target, `${mark.version}.ico`), ico),
    fs.writeFile(path.join(root, 'public/favicon.ico'), ico),
  ]);
  console.log(`Canonical SVG, ${PNG_SIZES.join('/')}px PNG and ${ICON_SIZES.join('/')}px ICO written`);
}
