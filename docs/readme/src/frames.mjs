#!/usr/bin/env node
/**
 * Frames of the README pictures for a look before a commit: any moment, any width, with reduced motion.
 *
 *   node docs/readme/src/frames.mjs                         # every scene: 6 moments, desktop and phone
 *   node docs/readme/src/frames.mjs hero --times 0,3.2,7    # chosen moments of one scene
 *   node docs/readme/src/frames.mjs board --width 358 --dpr 3
 *   node docs/readme/src/frames.mjs --img                   # as GitHub shows it: <img>, real time
 *   node docs/readme/src/frames.mjs --img --reduce          # the same pictures with reduced motion
 *
 * A frame at t: the SVG is laid inline into a page and every CSS animation is paused at t (Web Animations API), so a
 * frame is the same on every run. --img loads the file as an <img>, as a README does, and shoots it after the given
 * seconds of real time. PNGs go to a new temporary folder, printed at the end. Needs Chrome (env CHROME or the usual
 * path).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pics = path.resolve(here, '..');
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : dflt;
};
const named = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && !['--img', '--reduce'].includes(argv[i - 1])));
const available = ['hero', 'board', 'branches'];
const scenes = named.length ? named : available;
if (scenes.some((name) => !available.includes(name))) throw new Error(`Укажите название анимации из списка ${available.join(', ')}`);
const moments = arg('--times', null)?.split(',').map(Number);
if (moments?.some((t, i) => !Number.isFinite(t) || t < 0 || (flag('--img') && i && t < moments[i - 1]))) {
  throw new Error('Укажите секунды по возрастанию через запятую');
}
for (const key of ['--width', '--dpr']) {
  const value = Number(arg(key, flag(key) ? NaN : 1));
  if (!Number.isFinite(value) || value <= 0 || (key === '--width' && !Number.isInteger(value))) {
    throw new Error(`Проверьте значение ${key}`);
  }
}
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-frames-'));

function period(svg) {
  const m = /animation:k\d+ ([\d.]+)s/.exec(svg);
  return m ? Number(m[1]) : 0;
}

// A linked SVG is a separate document. Set the browser preference as well as the page emulation.
const chrome = await launch(flag('--reduce') ? ['--force-prefers-reduced-motion'] : []);
try {
  for (const name of scenes) {
    const file = path.join(pics, `${name}.svg`);
    const svg = fs.readFileSync(file, 'utf8');
    const T = period(svg);
    const times = moments ?? (flag('--reduce') ? [0] : [0, 1, 2, 3, 4, 5].map((i) => +(T * i / 6).toFixed(2)));
    const vw = Number(/width="(\d+)"/.exec(svg)[1]);
    const vh = Number(/height="(\d+)"/.exec(svg)[1]);
    const widths = arg('--width', null) ? [Number(arg('--width'))] : [vw, 358];
    for (const width of widths) {
      const dpr = Number(arg('--dpr', width < 500 ? 3 : 1.5));
      const height = Math.ceil(width * vh / vw);
      const page = await chrome.page({ width, height, dpr });
      if (flag('--reduce') || flag('--img')) {
        await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: flag('--reduce') ? 'reduce' : 'no-preference' }] });
      }
      const html = path.join(out, `${name}-${width}.html`);
      const body = flag('--img')
        ? `<img src="${pathToFileURL(file).href}" style="display:block;width:100%">`
        : svg.replace(/^<svg /, '<svg style="display:block;width:100%;height:auto" ');
      fs.writeFileSync(html, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#fff}</style>${body}`);
      await page.goto(pathToFileURL(html).href);
      if (flag('--img')) {
        let waited = 0;
        for (const t of times) {
          await sleep(Math.max(0, t * 1000 - waited));
          waited = t * 1000;
          const png = path.join(out, `${name}-${width}-img-${t.toFixed(2)}.png`);
          await page.shot(png);
          console.log(png);
        }
      } else {
        for (const t of flag('--reduce') ? [0] : times) {
          await page.eval(`(() => { for (const a of document.getAnimations()) { a.pause(); a.currentTime = ${t * 1000}; } return true; })()`);
          await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
          const png = path.join(out, `${name}-${width}-${flag('--reduce') ? 'reduce' : t.toFixed(2)}.png`);
          await page.shot(png);
          console.log(png);
        }
      }
      await page.close();
    }
  }
} finally {
  await chrome.close();
}
console.log(`кадры: ${out}`);
process.exit(0);
