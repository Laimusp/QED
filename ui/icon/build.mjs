/**
 * node ui/icon/build.mjs [--check] — one SVG for the board, installed apps, notifications and Windows.
 * @napi-rs/canvas is already in the development lockfile (optional dependency of pdfjs-dist).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.dirname(here);
const svg = fs.readFileSync(path.join(here, 'qed.svg'), 'utf8');
const mark = await loadImage(Buffer.from(svg));
if (mark.width !== 1024 || mark.height !== 1024) throw new Error('qed.svg: нужен размер 1024 × 1024');

// Downsample each size directly from the master with antialiasing. Even at 16 px the transparent
// margin is one pixel. For maskable the furthest tip is 0.45 of the side from centre: 7/8 puts it inside 0.40.
function render(size, masked = false) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  const pad = masked ? size / 16 : 0;
  ctx.drawImage(mark, pad, pad, size - 2 * pad, size - 2 * pad);
  const { data } = ctx.getImageData(0, 0, size, size);
  let visible = false;
  for (let i = 0; i < size * size; i++) {
    if (!data[i * 4 + 3]) continue;
    visible = true;
    const x = i % size;
    const y = Math.floor(i / size);
    if (!x || !y || x === size - 1 || y === size - 1) throw new Error(`${size} px: нет прозрачного поля`);
    if (masked && Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) > size * 0.4) {
      throw new Error(`${size} px: часть знака выходит за безопасный круг`);
    }
  }
  if (!visible) throw new Error(`${size} px: пустой значок`);
  return canvas;
}

/** 32-bit BMP icon image: straight RGBA → straight BGRA, rows bottom-up, then the 1-bit AND mask */
function dib(size, rgba) {
  const maskRow = Math.ceil(size / 32) * 4;
  const pixels = size * size * 4;
  const out = Buffer.alloc(40 + pixels + maskRow * size);
  out.writeUInt32LE(40, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8); // colour rows + mask rows
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  out.writeUInt32LE(pixels + maskRow * size, 20);
  let p = 40;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const a = rgba[i + 3];
      out[p++] = rgba[i + 2];
      out[p++] = rgba[i + 1];
      out[p++] = rgba[i];
      out[p++] = a;
    }
  }
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) if (rgba[(y * size + x) * 4 + 3] < 128) out[p + (x >> 3)] |= 0x80 >> (x & 7);
    p += maskRow;
  }
  return out;
}

/** ICO container: 6-byte header, 16-byte entry per image, then the images (PNG or BMP) */
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); // 0 = 256
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((im) => im.data)]);
}

const outputs = new Map();
const favicon = svg.replace('width="1024" height="1024"', 'width="32" height="32"');
outputs.set('public/favicon.svg', Buffer.from(favicon));

const entries = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256].map((size) => {
  const canvas = render(size);
  if ([16, 32, 48].includes(size)) outputs.set(`public/icon-${size}.png`, canvas.toBuffer('image/png'));
  const data = size === 256 ? canvas.toBuffer('image/png') : dib(size, canvas.getContext('2d').getImageData(0, 0, size, size).data);
  return { size, data };
});
outputs.set('public/favicon.ico', ico(entries));
for (const size of [192, 512]) outputs.set(`public/icon-${size}.png`, render(size).toBuffer('image/png'));
outputs.set('public/apple-touch-icon.png', render(180, true).toBuffer('image/png'));
outputs.set('public/icon-maskable-512.png', render(512, true).toBuffer('image/png'));

// Version the URLs, keeping the installed application's id, scope and start_url. Process the manifest
// before its link. The worker's offline page must also work on a device with no cached files.
for (const file of ['public/manifest.webmanifest', 'index.html', 'showcase.html', 'public/sw.js', 'src/components/DiscordSettings.tsx', 'src/showcase/ChatShowcase.tsx']) {
  let text = fs.readFileSync(path.join(ui, file), 'utf8');
  if (file === 'public/sw.js') {
    text = text.replace(/const OFFLINE_ICON = '.*';/, `const OFFLINE_ICON = 'data:image/svg+xml;base64,${Buffer.from(favicon).toString('base64')}';`);
  }
  text = text.replace(/\/(favicon\.(?:ico|svg)|(?:icon-(?:maskable-)?\d+|apple-touch-icon)\.png|manifest\.webmanifest)(?:\?v=[a-f0-9]+)?(?=["'])/g, (_, name) => {
    const hash = createHash('sha256').update(outputs.get('public/' + name)).digest('hex').slice(0, 12);
    return `/${name}?v=${hash}`;
  });
  outputs.set(file, Buffer.from(text));
}

const check = process.argv.includes('--check');
for (const [name, buf] of outputs) {
  const file = path.join(ui, name);
  if (fs.existsSync(file) && fs.readFileSync(file).equals(buf)) continue;
  if (check) {
    console.error(`ui/${name}: запусти node ui/icon/build.mjs`);
    process.exitCode = 1;
  } else {
    fs.writeFileSync(file, buf);
    console.log(`ui/${name}`);
  }
}
