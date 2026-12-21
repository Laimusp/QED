// The QED icon set (ui/icon/build.mjs → ui/public): every reference resolves, declared sizes match the files.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT } from '../src/shared/api.js';
import { appIdFor, boardUrl } from '../src/server/window.js';
import { LAUNCHER_ICON } from '../src/skills/install.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'ui', 'public');
const read = (file: string) => fs.readFileSync(path.join(pub, file));
const urlFor = (file: string) => `/${file}?v=${createHash('sha256').update(read(file)).digest('hex').slice(0, 12)}`;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** width × height from the IHDR chunk */
function pngSize(buf: Buffer): [number, number] {
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  expect(buf.toString('latin1', 12, 16)).toBe('IHDR');
  expect(buf[25]).toBe(6); // RGBA
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

/** ICO entries: size (0 → 256) and the image bytes */
function icoImages(buf: Buffer): { size: number; data: Buffer }[] {
  expect(buf.readUInt16LE(0)).toBe(0);
  expect(buf.readUInt16LE(2)).toBe(1);
  const n = buf.readUInt16LE(4);
  return Array.from({ length: n }, (_, i) => {
    const e = 6 + 16 * i;
    const w = buf.readUInt8(e) || 256;
    expect(buf.readUInt8(e + 1) || 256).toBe(w);
    const len = buf.readUInt32LE(e + 8);
    const off = buf.readUInt32LE(e + 12);
    expect(off + len).toBeLessThanOrEqual(buf.length);
    return { size: w, data: buf.subarray(off, off + len) };
  });
}

describe('icon set', () => {
  it('the tab, phone, showcase, Discord download and manifest use the current file versions', () => {
    const html = fs.readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
    expect(html).toContain(`<link rel="icon" href="${urlFor('favicon.ico')}" sizes="32x32" />`);
    expect(html).toContain(`<link rel="icon" href="${urlFor('favicon.svg')}" type="image/svg+xml" sizes="any" />`);
    expect(html).toContain(`<link rel="apple-touch-icon" href="${urlFor('apple-touch-icon.png')}" />`);
    expect(html).toContain(`<link rel="manifest" href="${urlFor('manifest.webmanifest')}" />`);
    expect(fs.readFileSync(path.join(root, 'ui', 'showcase.html'), 'utf8')).toContain(urlFor('favicon.svg'));
    expect(fs.readFileSync(path.join(root, 'ui', 'src/components/DiscordSettings.tsx'), 'utf8')).toContain(urlFor('icon-maskable-512.png'));
    expect(pngSize(read('apple-touch-icon.png'))).toEqual([180, 180]);
  });

  it('the tab and README keep the exact curves and two flat colours of the master', () => {
    const master = fs.readFileSync(path.join(root, 'ui', 'icon', 'qed.svg'), 'utf8');
    expect(master).toContain('viewBox="0 0 64 64"');
    expect(master.match(/fill="[^"]+"/g)).toEqual(['fill="#3985f4"', 'fill="#12a36a"']);
    expect(read('favicon.svg').toString('utf8')).toBe(master.replace('width="1024" height="1024"', 'width="32" height="32"'));
    expect(fs.readFileSync(path.join(root, 'docs', 'readme', 'mark.svg'), 'utf8')).toBe(master);
  });

  it('manifest: installable as an app window, every icon exists with its declared size', () => {
    const m = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8'));
    expect(m).toMatchObject({ name: 'QED', short_name: 'QED', start_url: '/', scope: '/', display: 'standalone' });
    // the app's identity: «/» resolves to the board's one address — the id whose `--app-id=` shortcut `--open` and
    // QED.exe look for in the Start menu (the same Chrome derived from start_url before the field existed)
    expect(m.id).toBe('/');
    const url = boardUrl(DEFAULT_PORT);
    expect(new URL(m.id, new URL(m.start_url, url)).href).toBe(url);
    expect(appIdFor(url)).toBe('fdbdpdcjpmknfhkjdkfddlpebgehpaah');
    // a second launch (the desktop icon) brings the open window forward instead of opening another one
    expect(m.launch_handler).toEqual({ client_mode: 'focus-existing' });
    const icons = m.icons as { src: string; sizes: string; type: string; purpose: string }[];
    for (const ic of icons) {
      const [w, h] = ic.sizes.split('x').map(Number);
      expect(ic.type).toBe('image/png');
      const file = `icon-${ic.purpose === 'maskable' ? 'maskable-' : ''}${w}.png`;
      expect(ic.src).toBe(urlFor(file));
      expect(pngSize(read(file))).toEqual([w, h]);
    }
    // The browser builds the installed window's taskbar icon from the small sizes.
    expect(icons.map((ic) => `${ic.sizes} ${ic.purpose}`)).toEqual(['16x16 any', '32x32 any', '48x48 any', '192x192 any', '512x512 any', '512x512 maskable']);
  });

  it('favicon.ico (also the desktop shortcut icon): 16–256 px, 32-bit BMP below 256 px, PNG for 256', () => {
    expect(LAUNCHER_ICON).toBe(path.join(pub, 'favicon.ico'));
    const images = icoImages(fs.readFileSync(LAUNCHER_ICON));
    expect(images.map((im) => im.size)).toEqual([16, 20, 24, 32, 40, 48, 64, 96, 128, 256]);
    for (const { size, data } of images) {
      if (size < 256) {
        expect(data.readUInt32LE(0)).toBe(40); // BITMAPINFOHEADER
        expect(data.readInt32LE(4)).toBe(size);
        expect(data.readInt32LE(8)).toBe(size * 2); // colour + AND mask
        expect(data.readUInt16LE(14)).toBe(32);
        expect(data.length).toBe(40 + size * size * 4 + Math.ceil(size / 32) * 4 * size);
        const colours = new Set<number>();
        let badMask = 0;
        for (let i = 0; i < size * size; i++) {
          const pixel = data.readUInt32LE(40 + i * 4);
          const alpha = pixel >>> 24;
          if (alpha === 255) colours.add(pixel & 0xffffff);
          const x = i % size;
          const offset = 40 + size * size * 4 + Math.floor(i / size) * Math.ceil(size / 32) * 4 + (x >> 3);
          if (Boolean(data[offset] & (0x80 >> (x & 7))) !== (alpha < 128)) badMask++;
        }
        expect(badMask).toBe(0);
        expect(data.readUInt32LE(40)).toBe(0);
        expect(colours).toEqual(new Set([0x3985f4, 0x12a36a]));
      } else {
        expect(pngSize(data)).toEqual([size, size]);
      }
    }
  });
});
