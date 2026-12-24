/**
 * Procedural Canvas 2D winter landscapes for Board and Sessions (T-379, ui/design/winter.md).
 * Four paired compositions («Лунная бухта», «Ночной экспресс», «Северное сияние», «Сочельник») with fixed sky-fade
 * softness (30% on Board, 50% in Sessions) and dedicated miniature compositions for the Sessions column.
 */
import type { WinterSceneIndex } from './winter';

export const WINTER_BOARD_FADE = 30;
export const WINTER_SESSION_FADE = 50;

const PI = Math.PI;
const TAU = PI * 2;
const { sin, cos, min, max, abs } = Math;

let c!: CanvasRenderingContext2D;
let W = 0;
let H = 0;
let P: readonly string[] = [];
let s = 1;
let variant: WinterSceneIndex = 0;
let thumb = false;
let R: () => number = () => 0;

function random(seed: number): () => number {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function rng(a: number, b: number): number {
  return a + (b - a) * R();
}
function clamp(x: number, a = 0, b = 1): number {
  return max(a, min(b, x));
}
function smooth(t: number): number {
  t = clamp(t);
  return t * t * (3 - 2 * t);
}
function at(x: number, y: number, k: number, fn: () => void): void {
  c.save();
  c.translate(x, y);
  c.scale(k, k);
  fn();
  c.restore();
}
function alpha(a: number, fn: () => void): void {
  c.save();
  c.globalAlpha *= clamp(a);
  fn();
  c.restore();
}
function paint(f?: string | CanvasGradient | null, b?: string | CanvasGradient | null, w?: number): void {
  if (f) {
    c.fillStyle = f;
    c.fill();
  }
  if (b) {
    c.strokeStyle = b;
    if (w !== undefined) c.lineWidth = w;
    c.stroke();
  }
}
function rect(x: number, y: number, w: number, h: number, f: string | CanvasGradient): void {
  c.fillStyle = f;
  c.fillRect(x, y, w, h);
}
function oval(x: number, y: number, rx: number, ry: number, f: string | CanvasGradient): void {
  c.beginPath();
  c.ellipse(x, y, rx, ry, 0, 0, TAU);
  paint(f);
}
function dot(x: number, y: number, r: number, f: string | CanvasGradient): void {
  oval(x, y, r, r, f);
}

const paths = new Map<string, Path2D>();
function path(d: string, f?: string | CanvasGradient | null, b?: string | CanvasGradient | null, w = 1): void {
  let p = paths.get(d);
  if (!p) {
    p = new Path2D(d);
    if (paths.size < 256) paths.set(d, p);
  }
  if (f) {
    c.fillStyle = f;
    c.fill(p);
  }
  if (b) {
    c.strokeStyle = b;
    c.lineWidth = w;
    c.stroke(p);
  }
}
function line(a: readonly number[], b?: string | CanvasGradient | null, w = 1, f?: string | CanvasGradient | null): void {
  c.beginPath();
  c.moveTo(a[0], a[1]);
  for (let i = 2; i < a.length; i += 2) c.lineTo(a[i], a[i + 1]);
  paint(f, b, w);
}
function stops(g: CanvasGradient, st: readonly (readonly [number, string])[]): CanvasGradient {
  st.forEach(([n, v]) => g.addColorStop(n, v));
  return g;
}
function grad(y: number, a: string, z: number, b: string): CanvasGradient {
  return stops(c.createLinearGradient(0, y, 0, z), [
    [0, a],
    [1, b],
  ]);
}
function glow(x: number, y: number, r: number, color: string, a = 1, h = r): void {
  if (r < 0.1) return;
  c.save();
  c.translate(x, y);
  c.scale(1, h / r);
  c.globalAlpha *= a;
  const f = stops(c.createRadialGradient(0, 0, 0, 0, 0, r), [
    [0, color],
    [0.24, color + '9c'],
    [0.58, color + '37'],
    [1, color + '00'],
  ]);
  rect(-r, -r, r * 2, r * 2, f);
  c.restore();
}
function star(x: number, y: number, r: number, col: string): void {
  at(x, y, r, () => path('M0-1.3Q.1-.14 1 0Q.12.08 0 1.3Q-.09.12-1 0Q-.12-.1 0-1.3Z', col));
}
function light(x: number, y: number, k = 1, col = '#ffb357'): void {
  glow(x, y, k * 7, col, 0.72);
  dot(x, y, 1.22 * k, '#ffe9b6');
}

const palettes: readonly (readonly string[])[] = [
  ['#192733', '#334c61', '#2b4257', '#223649', '#1b2c3b', '#142333', '#0c1824', '#86a7bb', '#49677e', '#293f54', '#98b6cc'],
  ['#27283e', '#755769', '#423f5a', '#34364f', '#282c44', '#1c2236', '#111724', '#a9adc9', '#636586', '#343d5a', '#c5c6e0'],
  ['#142c36', '#376268', '#264658', '#1b3646', '#142c39', '#0f232e', '#091a23', '#85b7bf', '#457587', '#254255', '#aed3d9'],
  ['#342738', '#986155', '#5c4354', '#433549', '#302b3e', '#222339', '#161827', '#c9adab', '#806d7d', '#453b53', '#d5cad3'],
];

type Rgb = [number, number, number];

// Calculate colour before quantising it. A common threshold for all channels
// breaks up 8-bit bands without adding colour noise to the dark graphite.
function rgb(hex: string): Rgb {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function blend(p: Rgb, q: Rgb, x: number): Rgb {
  return [p[0] + (q[0] - p[0]) * x, p[1] + (q[1] - p[1]) * x, p[2] + (q[2] - p[2]) * x];
}
function skyRamp(start: number, end: number, fn: (t: number) => Rgb): void {
  const { width: w, height: h } = c.canvas;
  if (w <= 0 || h <= 1) return;
  start = clamp(start, 0, h - 1);
  end = clamp(end, start + 1, h);
  const first = Math.floor(start);
  const finish = Math.ceil(end);
  const n = finish - first;
  if (n <= 0) return;
  const buf = c.createImageData(w, n);
  const pixels = buf.data;
  const rand = random(16439);
  for (let j = 0, idx = 0; j < n; j++) {
    const t = clamp((first + j + 0.5 - start) / (end - start));
    const [r, g, b] = fn(t);
    for (let i = 0; i < w; i++) {
      const threshold = rand() - 0.5;
      pixels[idx++] = r + threshold;
      pixels[idx++] = g + threshold;
      pixels[idx++] = b + threshold;
      pixels[idx++] = 255;
    }
  }
  c.save();
  c.resetTransform();
  if (first > 0) {
    const color = fn(0);
    rect(0, 0, w, first, 'rgb(' + color.join(',') + ')');
  }
  if (finish < h) {
    const color = fn(1);
    rect(0, finish, w, h - finish, 'rgb(' + color.join(',') + ')');
  }
  c.putImageData(buf, 0, first);
  c.restore();
}

function sky(fade: number, session = false): void {
  const top = 300 - H;
  const end = session ? 300 : 216;
  const start = session
    ? 300 - min(H * 0.956, 190 * (0.87 + (1.6 * fade) / 100))
    : 90 - (fade / 100) * min(414, max(34, 90 - top - H * 0.036));
  const base = rgb(session ? '#1b1917' : '#161513');
  const blue = rgb(P[0]);
  const horizon = rgb(P[1]);
  const haze = rgb(['#203549', '#333148', '#1a3b46', '#462f3c'][variant]);
  const color = (t: number): Rgb => {
    const y = start + t * (end - start);
    if (session) {
      const middle = variant === 0 ? rgb('#1e262e') : blue;
      const lower = variant === 0 ? rgb('#233340') : horizon;
      return blend(blend(base, middle, smooth(t / 0.81)), lower, smooth(((y - 300) / 190 + 0.76) / 0.76));
    }
    const dark = blend(blue, haze, smooth((y - 70) / 115));
    return blend(blend(base, dark, smooth(t / 0.94)), horizon, smooth((y - 126) / 90));
  };
  if (thumb) {
    const g = c.createLinearGradient(0, start, 0, end);
    for (let i = 0; i <= 48; i++) g.addColorStop(i / 48, 'rgb(' + color(i / 48).join(',') + ')');
    rect(0, top, W, H, g);
  } else {
    skyRamp(((start - top) * c.canvas.height) / H, ((end - top) * c.canvas.height) / H, color);
  }
  if (variant === 2) aurora();
  if (variant === 3) glow(0.52 * W, 224, min(530, W * 0.6), '#ff9558', 0.29, 115);
  for (let i = 0; i < W * 0.16; i++) {
    const x = R() * W;
    const y = rng(max(top, -95), 198);
    const r = rng(0.3, 1.13);
    const op = rng(0.12, 0.9) * smooth((y + 100) / 180);
    alpha(op, () => {
      if (i % 10 === 0) {
        glow(x, y, 7, '#ffd9a1', 0.24);
        star(x, y, rng(1.7, 3.2), '#ffdfaf');
      } else {
        dot(x, y, r, '#c6daea');
      }
    });
  }
}

function aurora(): void {
  c.save();
  c.globalCompositeOperation = 'screen';
  for (let i = 0; i < 3; i++) {
    const phase = [1.6, 2.4, -1.7][i];
    const col = ['#5abbff', '#59efcb', '#7ddf97'][i];
    const l = R() * 12;
    for (let x = -40; x < W + 48; x += 0.95) {
      const a = x / 235;
      const step = x / W;
      const rad = sin(phase + a + sin(a * 1.6) * 0.6);
      const y = 112 + rad * 32 + sin(a * 3 + phase) * 9 + i * 13 - 13 * cos(step * 6);
      const len = (65 + 34 * sin(3 * a + phase)) * rng(0.88, 1.3);
      const op = (0.16 + 0.095 * sin(x / 87 + phase) + 0.07 * cos(x / 46)) * rng(0.63, 1) * (0.86 + 0.14 * sin(x * 0.45 + l));
      c.globalAlpha = clamp(op * 0.68);
      const sh = c.createLinearGradient(x, y, x + len * 0.28, y - len);
      stops(sh, [
        [0, col + '00'],
        [0.14, col + 'da'],
        [0.26, col],
        [0.44, col + '8b'],
        [0.8, col + '19'],
        [1, col + '00'],
      ]);
      line([x - 3, y + 8, x + len * 0.28, y - len], sh, 1.91);
    }
  }
  c.restore();
}

function moon(x: number, y: number, r: number, full = false): void {
  glow(x, y, r * 5.2, '#ffdea2', 0.13);
  glow(x, y, r * 2.7, '#fff2bb', 0.16);
  at(x, y, r, () => {
    if (full) {
      dot(0, 0, 1, '#f9e3b9');
      for (let i = 0; i < 17; i++) {
        const t = R() * TAU;
        const d = 0.8 * R();
        dot(sin(t) * d, cos(t) * d, rng(0.02, 0.16), '#a887621c');
      }
    } else {
      c.rotate(-0.43);
      path('M.41-.91A1 1 0 1 0 .9 .435A.9 .9 0 0 1 .41-.91Z', '#fbe6ae');
    }
  });
}

function hills(seed: number, base: number, amp: number, col: string, spikes = 0): void {
  const y = (x: number) => base + sin(x * 0.012 + seed) * amp + sin(x * 0.031 + seed) * amp * 0.25 + cos(x * 0.052 - seed) * 2;
  const a = [-10, 305];
  for (let x = -10; x <= W + 10; x += 3) {
    const b = y(x) + rng(-1.3, 1.3);
    a.push(x, b);
    if (spikes) {
      const h = rng(5, spikes);
      a.push(x + 1.5, b - h * 0.5, x + 0.6, b - h * 0.43, x + 2, b - h, x + 4, b - h * 0.34, x + 3, b - h * 0.4, x + 5, b);
    }
  }
  line([...a, W + 10, 305], null, 0, col);
}

function mountain(x: number, y: number, w: number, h: number, near: boolean): void {
  const k = near ? 1 : 0;
  const cap = [
    ['#435d72', '#558098'],
    ['#776379', '#ad8792'],
    ['#46717b', '#76a2a3'],
    ['#855861', '#ac807c'],
  ][variant][k];
  at(x, y, 1, () => {
    c.scale(w / 100, h / 100);
    path('M-150 107L-92 60L-78 55L-53 34L-47 32L-34 21L-24 19L-5 2L0 0L17 16L26 19L50 40L55 40L73 56L125 91L140 107Z', P[near ? 3 : 2]);
    path(
      'M0 0L17 16L26 19L50 40L55 40L73 56L125 91L62 65L38 45L33 48L4 13L10 32L0 21L-12 38L-8 22L-29 47L-20 27L-43 50L-42 45L-80 69L-40 36L-25 23L-24 19L-5 2Z',
      cap,
    );
    path('M-6 6L0 0 17 16 26 19 47 39 25 24 26 28 8 12 3 10 1 16 -3 9 -14 15Z', P[10] + '80');
    path('M0 2L-15 33L-7 23L-16 45L-36 64L-18 50L-10 48L-39 81L-63 87L-18 97L12 70L1 73L22 59L3 25L14 38Z', P[4] + 'aa');
  });
}

function forest(y: number, h = 58): void {
  for (let x = -13; x < W + 18; x += rng(5, 16)) {
    const b = y + sin(x / 49) * 3 + sin(x / 103) * 5;
    pine(x, b, rng(17, h) * (0.83 + 0.17 * cos(x / 53)), 1);
  }
}

function pine(x: number, y: number, h: number, t = 0, wide = 1): void {
  const bark = t === 1 ? P[4] : t === 2 ? P[6] : P[5];
  const shade = t === 1 ? P[3] : t === 2 ? P[5] : P[4];
  at(x, y, h / 100, () => {
    c.scale(wide * rng(0.83, 1.06), 1);
    path('M-1.8 0L0-101 1.8 0Z', bark);
    const layers = h < 44 ? 6 : 9;
    for (let i = layers - 1; i >= 0; i--) {
      const v = i / layers;
      const w = 4.5 + 23 * v;
      const l = 13 + 12 * v;
      for (const n of [-1, 1]) {
        c.save();
        c.translate(0, -100 + 82 * v + rng(-1.8, 1.8));
        c.scale(((n * w) / 25) * rng(0.85, 1.16), l / 24);
        path('M-1 -1Q3 8 14 12L11 12Q18 17 24 17L21 18L27 21L22 22L23 24L16 22L16.5 24L11 22L10 24L4 21L0 22L-2 17Z', bark);
        path('M0 2Q5 10 15 13L10 13Q16 18 26 20L19 20L9 16L13 19L4 15L1 11Z', shade);
        c.globalAlpha *= t === 1 ? 0.24 : t === 2 ? 0.62 : 0.77;
        if (n === -1) c.globalAlpha *= 0.71;
        path(
          i % 2
            ? 'M0 0Q4 8 15 12L12 12L21 17L13 15L14 17L6 13L3 12Z'
            : 'M0 0Q4 8 16 12L12 12Q17 16 25 17L21 18L10 15L11 17L4 12Z',
          P[8],
        );
        if (h > 44) path('M1 3Q6 10 16 12L10 12Q14 15 22 17L13 15L8 12L9 14L4 10Z', P[10]);
        c.restore();
      }
    }
  });
}

function snowbank(y: number, amp: number, phase: number, top: string, bot: string, rise?: number): void {
  const a = [-5, 305];
  for (let x = -5; x <= W + 10; x += 5) {
    const level = y + amp * (sin(x / 112 + phase) + 0.36 * cos(x / 61 + phase));
    a.push(x, rise === undefined ? level : level + (200 - level) * smooth(1 - abs(x - rise) / 103));
  }
  line([...a, W + 10, 305], null, 0, grad(y - amp, top, 309, bot));
}

function garland(x: number, y: number, w: number, sag: number, n: number, k = 1, festive = false): void {
  const a: number[] = [];
  for (let i = 0; i <= 32; i++) a.push(x + (w * i) / 32, y + sag * 4 * (i / 32) * (1 - i / 32));
  line(a, '#1a2131', k * 1.3);
  line(a, '#ffcd8285', k * 0.6);
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    light(
      x + w * t,
      y + 4 * sag * t * (1 - t) + 0.9 * k,
      rng(0.71, 1.12) * k,
      festive ? ['#ffd674', '#ec7156', '#ffc06e', '#fff4ba', '#69cfc8'][i % 5] : '#ffc372',
    );
  }
}

function fir(x: number, y: number, h: number, festive = false): void {
  oval(x, y, h * 0.34, h * 0.047, P[6] + 'b0');
  pine(x, y, h, 0, 1.28);
  at(x, y, h / 100, () => {
    for (let j = 0; j < 5; j++) {
      const w = 7 + j * 4.4;
      at(0, -83 + j * 15, 1, () => {
        c.rotate(j % 2 ? 0.13 : -0.13);
        garland(-w, 0, w * 2, 4.5 + j * 0.7, 5 + j * 2, 1.04, festive);
      });
      for (let i = 0; i < j + 2; i++) {
        const a = rng(-w * 0.86, w * 0.86);
        const b = rng(-75 + j * 15, -69 + j * 15);
        dot(a, b, 1.52, i % 2 ? '#c46248' : '#efb45f');
        dot(a - 0.5, b - 0.4, 0.56, '#ffe0ab');
      }
    }
    glow(0, -100, 24, '#ffaf3f', 0.68);
    path('M0 -107L1.8 -102 7 -102 3 -99 4 -94 0 -97 -4 -94 -3 -99 -7 -102 -1.8 -102Z', '#ffe3a2');
  });
}

function smoke(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    path('M-1 0C-8-7 13-9 4-17S-7-25 7-35Q-5-26 8-20C23-10 0-6 1 0Z', grad(-35, '#b3ccdf00', 0, '#bfd6e058'));
  });
}

function windowPane(x: number, y: number, w: number, h: number, lit = true): void {
  rect(x - 1, y - 1, w + 2, h + 2, '#1c1b22');
  if (lit) {
    glow(x + w / 2, y + h / 2, w * 2.65, '#ff9b38', 0.55);
    rect(x, y, w, h, grad(y, '#ffe69a', y + h, '#ee944a'));
  } else {
    rect(x, y, w, h, P[8]);
  }
  rect(x + w * 0.46, y, 0.75, h, '#64351fc9');
  rect(x, y + h * 0.45, w, 0.73, '#64351fc9');
  rect(x - 1, y + h, w + 2, 1, '#b9bdbe');
}

function cabin(x: number, y: number, k: number, style = 0, lit = true): void {
  at(x, y, k, () => {
    oval(3, 1, 47, 3, P[5] + 'bb');
    if (style !== 2) smoke(18, -42, 1);
    rect(15, -45, 6, 16, '#28303a');
    rect(14, -46, 8, 2, P[10]);
    path('M-33-23L-13-41L8-21V0H-33Z', style ? '#53373a' : '#3e3131');
    rect(7, -22, 31, 22, '#202732');
    for (let i = -21; i < 0; i += 3) rect(-32, i, 70, 0.6, '#131e2977');
    path('M-13-41H17L43-19H7Z', grad(-41, P[7], -17, P[8]));
    path('M-36-19L-13-41L8-19H42', null, P[6], 5);
    path('M-36-20L-13-42H18L43-20H8L-13-42', null, P[10], 3.7);
    path('M-30-25L-13-40L4-24', null, '#b6cadd77', 1.2);
    for (const p of [-27, -5, 14, 26]) windowPane(p, -14, 6, 8, lit && (p !== 26 || !style));
    rect(-17, -15, 8.5, 15, P[6]);
    rect(-16, -14, 6, 13, '#362929');
    dot(-11, -6, 0.68, '#edc576');
    glow(-13, -26, 9, '#ff9a37', 0.38);
    dot(-13, -26, 3, '#ffce87');
    rect(-13.5, -29, 0.8, 6, '#784531');
    rect(-16, -26, 6, 0.8, '#784531');
    path('M-35 1Q-25-3-18 0M-8 0Q-1-2 10 0T41 0', null, P[10], 1.7);
    if (lit) {
      glow(-13, 2, 23, '#ffb457', 0.56, 5);
      glow(20, 1, 17, '#ffaf54', 0.32, 3);
    }
    if (style === 1) garland(7, -18, 33, 1.8, 9, 0.73);
  });
}

function lamp(x: number, y: number, k = 1): void {
  at(x, y, k, () => {
    glow(0, 0, 23, '#ffc471', 0.38, 4);
    rect(-1, -30, 2, 30, P[6]);
    rect(-2, -6, 4, 6, P[6]);
    rect(-3, -2, 6, 2, P[6]);
    path('M0-44L5-38H4L3-29H-3L-4-38H-5Z', P[6]);
    path('M-5-38L0-43L5-38', null, P[10], 1.6);
    glow(0, -34, 19, '#ff9c36', 0.65);
    path('M-3-37H3L2-31H-2Z', '#ffe0a2');
    rect(-0.4, -37, 0.8, 6, '#a3582780');
  });
}

function fence(x: number, y: number, w: number, k = 1): void {
  at(x, y, k, () => {
    const n = Math.ceil(w / k / 20);
    const l = w / k;
    for (const a of [-11, -5]) {
      rect(0, a, l, 2.6, P[6]);
      rect(0, a - 1, l, 1, P[7]);
    }
    for (let i = 0; i <= n; i++) {
      const px = (l * i) / n;
      rect(px - 1.7, -15, 3.4, 15, P[6]);
      oval(px, -15, 2.6, 1.4, P[10]);
    }
  });
}

function tower(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    rect(-11, -50, 21, 51, '#44373c');
    rect(4, -50, 6, 51, '#322c37');
    for (const a of [-8, -2, 4]) windowPane(a, -21, 3, 8);
    path('M-15-47L-9-56H8L14-47Z', P[6]);
    path('M-15-48L-9-56H8L14-48', null, P[10], 2);
    rect(-8, -72, 16, 19, '#4e4043');
    for (const a of [-6, 0]) windowPane(a, -68, 4, 11);
    path('M-11-71L-5-81L0-99L5-81L11-71Z', P[5]);
    path('M-11-71L-5-81L0-99L1-81L-3-71Z', P[7]);
    rect(-0.6, -103, 1.2, 9, P[6]);
    light(0, -102, 0.8);
    glow(0, -38, 15, '#ffad52', 0.38);
    dot(0, -38, 6, '#ffdc97');
    line([-3, -40, 0, -38, 1, -42], '#502a23', 1);
  });
}

function water(y: number, mx: number, warmPoints: readonly number[]): void {
  const k = c.canvas.height / H;
  const cut = (y + H - 300) * k;
  rect(0, y, W, 301 - y, grad(y, P[8], 300, P[5]));
  const mirror = document.createElement('canvas');
  const len = Math.ceil(117 * k);
  if (len > 0 && c.canvas.width > 0) {
    mirror.height = len;
    mirror.width = c.canvas.width;
    const mctx = mirror.getContext('2d');
    if (mctx) mctx.drawImage(c.canvas, 0, len - cut);
    c.save();
    const ripples = random(2384);
    for (let row = 0; row < 300 - y; row += 1) {
      const shift = (ripples() - 0.5) * (2 + row * 0.27);
      c.globalAlpha = (0.46 - 0.004 * row) * (0.75 + 0.25 * ripples());
      c.drawImage(mirror, 0, len - (row + 1) * 1.38 * k, mirror.width, k * 1.38, shift, y + row, W, 1.3);
    }
    c.restore();
  }
  for (let i = 0; i < W * 0.78; i++) {
    const x = R() * W;
    const b = rng(y, 301);
    rect(x, b, rng(1, 26), rng(0.25, 1.3), i % 3 ? P[10] + '27' : P[5] + '44');
  }
  function streak(x: number, a: number, lenS: number, col: string): void {
    glow(x, y + lenS * 0.34, 14 * a, col, 0.22, lenS * 0.83);
    for (let i = 0; i < lenS * 0.97; i++) {
      const t = R();
      const w = rng(1, 12) * a * (1 + t);
      alpha(rng(0.12, 0.7) * (1 - t * 0.7), () => rect(x - w * 0.5 + rng(-6, 6) * a, y + t * lenS, w, rng(0.33, 1.55), col));
    }
  }
  streak(mx, 1.8, 78, '#ffe0a2');
  for (const x of warmPoints) streak(x, 0.72, rng(15, 35), '#ffb65c');
  rect(0, y, W, 1.6, P[10] + 'a8');
}

function bank(x: number, y: number, w: number, dir: number): void {
  c.save();
  c.translate(x, y);
  c.scale((dir * w) / 100, 1);
  const shore = 'M-3-7C32-8 71-4 94 7C110 15 91 19 84 22C73 27 96 28 102 34C110 43 70 42 110 58L154 76V121H-3Z';
  at(0, 2.7, 1, () => path(shore, P[5]));
  path(shore, grad(-7, P[7], 47, P[9]));
  path('M0-6Q56-8 94 8Q55-5 0-3Z', P[10]);
  c.restore();
}

function farVillage(x: number, y: number, n: number, k = 1): void {
  for (let i = 0; i < n; i++) {
    const a = x + (i - (n - 1) / 2) * 28 * k;
    cabin(a + rng(-7, 7), y + rng(0, 3), rng(0.29, 0.54) * k, i % 3);
    if (i % 2) pine(a + 14 * k, y + 3, rng(18, 34) * k);
  }
}

function bridge(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    // Both approaches meet the far shore and share the arch's spring line.
    for (const dir of [-1, 1]) {
      c.save();
      c.scale(dir, 1);
      const reach = dir > 0 ? (W * 0.23) / k : 167;
      const shore = `M112 -2H${reach - 19}Q${reach + 9} 7 ${reach - 5} 17C${reach - 12} 23 ${reach + 4} 23 ${reach - 2} 27C${reach - 6} 35 103 34 68 31L82 14Z`;
      path(shore, grad(-2, P[7], 34, P[9]));
      path(`M${reach - 2} 27C${reach - 6} 35 103 34 68 31Q119 40 ${reach - 9} 32Q${reach} 30 ${reach - 2} 27Z`, P[5]);
      c.restore();
    }
    path('M-106 9Q0-17 106 9V32H68C53-6-53-6-68 32H-106Z', grad(1, P[8], 32, P[5]));
    path('M-68 32C-53-6 53-6 68 32', null, P[4], 4);
    for (let i = 1; i < 20; i++) {
      const t = (PI * i) / 20;
      line([68 * cos(t), 32 - 29 * sin(t), 74 * cos(t), 32 - 34 * sin(t)], P[8], 0.9);
    }
    path('M-106 9Q0-17 106 9', null, P[10], 3.7);
    path('M-106-1Q0-27 106-1', null, P[5], 1.9);
    for (let i = -100; i <= 100; i += 10) rect(i - 0.9, 13 * (i / 106) ** 2 - 14, 1.8, 10, P[5]);
    for (const i of [-76, -37, 37, 76]) lamp(i, 13 * (i / 106) ** 2 - 4, 0.63);
    for (const dir of [-1, 1]) {
      c.save();
      c.scale(dir, 1);
      path('M68 31Q87 26 100 10L119 3L136 19L125 32Q95 34 68 31Z', grad(-2, P[7], 34, P[9]));
      path('M98 11Q109 6 124 6', null, P[10], 1.7);
      for (let i = 0; i < 4; i++) {
        if (dir < 0 || i > 1) pine(110 + i * 12, i % 2 ? 7 : 13, i % 2 ? 35 : 51);
      }
      for (let i = 0; i < 16; i++) rect(rng(60, 145), rng(36, 47), rng(3, 14), 0.8, P[10] + '63');
      c.restore();
    }
  });
}

function edges(n = 0, inset = 1): void {
  for (const side of [-1, 1]) {
    const x = side < 0 ? W : 0;
    let j = 0;
    for (let pos of [87, 60, 30, 3]) {
      let h = [53, 91, 125, 159][j++] + rng(-17, 15);
      if (W < 600) {
        pos *= 0.57;
        h *= 0.76;
      }
      pine(x + pos * side * inset, 291 - rng(0, 12), h * (1 - 0.09 * n), 2);
    }
  }
  snowbank(294, 5, 1.4, P[5], P[6]);
}

function bay(): void {
  const small = W < 710;
  const mx = 0.37 * W;
  moon(mx, 103, 16.3);
  hills(1, 164, 18, P[2]);
  hills(4, 182, 12, P[3]);
  hills(2, 202, 9, P[3], 22);
  forest(224, 50);
  snowbank(215, 4, 0, P[7], P[8]);
  const bx = 0.545 * W;
  const bk = min(1.11, W / 1110);
  const vx = small ? 0.64 * W : bx + 111 * bk;
  tower(vx, 215, 0.65);
  farVillage(vx + (small ? 0 : W < 1050 ? 33 : 51), 218, small ? 3 : W < 1050 ? 4 : 6, 0.93);
  farVillage(0.115 * W, 217, max(2, Math.floor(W / 148)), 0.81);
  if (W > 930) farVillage(0.89 * W, 218, 5, 0.88);
  for (let i = 0; i < W; i += rng(5, 19)) if (R() < 0.51) light(i, rng(209, 219), rng(0.34, 0.79));
  water(223, mx, [vx, vx + 20, vx - 35, 0.12 * W, 0.9 * W]);
  if (!small) bridge(bx, 222, bk);
  const left = W * 0.3;
  const right = W * 0.326;
  bank(0, 230, left, 1);
  bank(W, 229, right, -1);
  const hx = 0.166 * W;
  const fx = 0.792 * W;
  for (const i of [0.07, 0.1, 0.237, 0.271, 0.7, 0.747, 0.876, 0.894, 0.922, 0.947]) pine(W * i, 235 + sin(i * 50) * 3, rng(41, 95));
  if (!small) {
    cabin(hx + max(61, W * 0.061), 232, 0.66, 1);
    if (W > 935) cabin(fx + max(108, W * 0.08), 230, 0.84);
    cabin(fx + 54, 234, 0.61, 1);
  }
  const hk = small ? 0.82 : 1.13;
  cabin(hx, 237, hk);
  fir(fx, 243, small ? 81 : 111);
  if (!small) {
    if (W > 905) fence(hx + 50, 253, min(W * 0.247 - hx - 50, 95), 0.89);
    lamp(hx + 49, 253, 0.9);
    lamp(0.723 * W, 245, 0.8);
    fence(fx + 33, 253, min(W * 0.15, 198), 1.04);
  }
  lamp(small ? hx + 41 : hx - 41, small ? 247 : 251, small ? 0.82 : 1.04);
  for (let i = 0; i < 2; i++) {
    const w = W * (i ? 0.285 : 0.23);
    at(i ? W : 0, 0, 1, () => {
      c.scale(((i ? -1 : 1) * w) / 100, 1);
      path('M0 259Q25 247 83 274T150 311H0Z', grad(260, P[8], 305, P[5]));
      path('M0 261Q29 250 83 274Q29 253 0 266Z', P[7] + '99');
    });
  }
  at(hx - 13 * hk, 237, 1, () => {
    c.scale(min(1, W / 615), 1);
    path('M-4 0C-50 13 14 17 26 23Q47 31-20 67H23Q97 27 35 17C22 14-29 10 4 0Z', grad(0, P[10] + '87', 64, P[10] + '29'));
  });
  if (W > 990) {
    pine(0.24 * W, 274, 60, 2);
    pine(0.261 * W, 275, 42, 2);
    pine(0.843 * W, 272, 73, 2);
    pine(0.864 * W, 273, 56, 2);
  }
  edges();
}

function viaduct(y: number): void {
  const pitch = clamp(W / 10, 72, 108);
  for (let x = W * 0.5 - Math.ceil((W * 0.5) / pitch + 0.5) * pitch; x < W + pitch; x += pitch) {
    at(x, y, 1, () => {
      c.scale(pitch / 100, 1);
      path('M-.6 0H100.6V116H89V54C89 0 11 0 11 54V116H-.6Z', grad(0, '#444254', 80, P[5]));
      path('M11 116V54C11 0 89 0 89 54V116H85V56C85 7 15 7 15 56V116Z', P[6]);
      path('M8 116V53C8-3 92-3 92 53V116', null, '#79718588', 3);
      for (let i = 0; i < 16; i++) {
        const a = (PI * i) / 15;
        line([50 + 40 * cos(a), 53 - 41 * sin(a), 50 + 45 * cos(a), 53 - 46 * sin(a)], P[5], 1.4);
      }
      rect(-12, 58, 24, 4, P[5]);
      rect(-12, 58, 24, 1.6, P[7]);
    });
  }
  rect(0, y, W, 6, P[4]);
  rect(0, y, W, 2, P[10]);
  rect(0, y - 3, W, 3, P[6]);
}

function train(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    for (let j = 49; j >= 0; j--) {
      const d = j / 49;
      const bx = -d * 245;
      const by = -34 - 41 * (1 - Math.exp(-d * 5)) + sin(d * 12) * 3;
      const r = 4 + d * 28;
      glow(bx - 17, by + rng(-4, 4) * d - 3, r * 1.63, '#d7cedd', 0.29 * (1 - d), r);
    }
    for (let i = 0; i < 4; i++) {
      at(-171 - i * 91, 0, 1, () => {
        rect(i === 3 ? 0 : -6, -8, i === 3 ? 92 : 98, 3, P[6]);
        rect(2, -6, 82, 2, P[6]);
        rect(0, -29, 86, 24, '#633139');
        rect(0, -27, 86, 14, '#483343');
        rect(0, -12, 86, 1.4, '#db9862');
        rect(-1, -30, 88, 3, P[6]);
        path('M-2-29Q-3-33 10-33H77Q85-33 88-29Z', P[10]);
        for (let z = 6; z < 80; z += 10) {
          const col = R() < 0.15 ? '#b37653' : '#ffce87';
          glow(z + 3, -20, 11, '#ff9b4b', 0.5);
          rect(z, -25, 6.6, 9, col);
          rect(z, -23, 7, 0.8, '#835834');
        }
        for (const z of [8, 17, 68, 77]) dot(z, -4, 4, P[6]);
      });
    }
    rect(-79, -29, 28, 21, '#722f31');
    rect(-82, -32, 34, 4, P[6]);
    rect(-81, -33, 32, 1.7, P[10]);
    windowPane(-75, -26, 8, 12);
    windowPane(-64, -26, 8, 12);
    rect(-52, -22, 47, 14, grad(-23, '#646276', -9, P[6]));
    rect(-80, -10, 79, 4, '#a04536');
    rect(-79, -11, 75, 1, '#da9a62');
    rect(-48, -26, 10, 6, P[6]);
    rect(-49, -26, 12, 2, '#ac7556');
    for (const i of [-32, -24, -10]) rect(i, -22, 1.2, 12, '#b67d50');
    path('M-20-22L-21-30L-25-35H-10L-14-30V-22Z', P[6]);
    rect(-25, -36, 15, 2, '#b47a56');
    path('M-9-9H0L7 0H-9Z', '#963e34');
    for (let i = 0; i < 5; i++) {
      const a = -70 + i * 14;
      dot(a, -6, 6, P[6]);
      dot(a, -6, 4.6, '#924e49');
      dot(a, -6, 3, P[6]);
    }
    line([-70, -6, -56, -4, -27, -4, -14, -6], '#b29b8d', 1.5);
    const g = stops(c.createLinearGradient(-5, 0, 81, 0), [
      [0, '#ffb25188'],
      [1, '#ffba6400'],
    ]);
    rect(-6, -22, 3, 12, P[6]);
    path('M-4-21L82-31V-1L-4-16Z', g);
    light(-4, -18, 2.4);
  });
}

function express(): void {
  const small = W < 740;
  moon(0.745 * W, 78, 17, true);
  for (let x = -80; x < W + 120; x += rng(107, 199)) {
    let y = rng(93, 143);
    if (abs(x - 0.745 * W) < 34) y = max(105, y);
    mountain(x, y, rng(100, 185), 231 - y, false);
  }
  for (let x = 30; x < W + 130; x += rng(155, 284)) {
    let y = rng(100, 156);
    if (abs(x - 0.745 * W) < 34) y = max(105, y);
    mountain(x, y, rng(117, 192), 246 - y, true);
  }
  hills(12, 191, 12, P[3], 20);
  hills(39, 214, 11, P[4], 29);
  snowbank(239, 3, 3, P[8], P[5]);
  farVillage(W * 0.51, 243, Math.round(W / 107), 0.73);
  snowbank(256, 5, 0.7, P[9], P[5]);
  viaduct(190);
  const engine = W * 0.617;
  const scale = min(1.04, W / 1035 + 0.12);
  const tail = engine - 445 * scale;
  const house = min(0.124 * W, tail - 43);
  train(engine, 187, scale);
  for (const i of [0, 1]) {
    at(i ? W : 0, 0, 1, () => {
      const w = W * (i ? 0.213 : 0.195);
      c.scale(((i ? -1 : 1) * w) / 100, 1);
      path('M0 154L37 168L62 188L91 190L103 218L111 223L129 281L185 305H0Z', P[5]);
      path('M0 151L32 167L49 185Q66 190 91 190L103 217L88 198L73 196L61 196L36 191L0 178Z', P[7]);
      path('M0 216Q93 212 186 300H0Z', grad(215, P[8], 300, P[5]));
    });
  }
  for (const x of [0.02, 0.06, 0.08, 0.113, 0.881, 0.913, 0.941, 0.992]) pine(x * W, 190, rng(57, 106));
  if (!small) {
    tower(0.913 * W, 189, 0.86);
    cabin(0.861 * W, 192, 0.94, 1);
    lamp(0.808 * W, 193, 0.87);
    if (house > 90) cabin(house, 191, 0.8);
  } else {
    cabin(0.849 * W, 193, 0.75);
  }
  for (const x of [0.067, 0.104, 0.152, 0.186, 0.206, 0.219, 0.241, 0.75, 0.781, 0.827, 0.866, 0.927, 0.965]) {
    const t = min(x, 1 - x) / (1.86 * (x < 0.5 ? 0.195 : 0.213));
    const y = 216 - 8 * t + 92 * t * t + rng(2, 13);
    const underHouse = (house > 90 && abs(x * W - house) < 33) || abs(x * W - W * (small ? 0.849 : 0.861)) < 37;
    const overTrack = x * W > tail - 12 && x < 0.81;
    const limit = underHouse ? 194 : overTrack ? 189 : 163;
    pine(x * W, y, min(rng(39, 80), y - limit - rng(0, 8)));
  }
  snowbank(286, 11, 0.74, P[8], P[5]);
  edges(1);
}

function deer(x: number, y: number, k: number, horns = true): void {
  at(x, y, k, () => {
    path('M-16-19L-9-17L-8-12L-4 0H-6L-12-11Z', P[5]);
    path(
      'M-19-24L-16-29Q-7-26 5-28L13-41L12-46L17-43L20-44L25-40L24-38L18-38L15-24L10-16L13 0H10L5-16L2 0H0L2-17L-8-18L-14-11L-12 0H-14L-18-12L-14-19L-17-23L-21-25L-22-29Z',
      P[6],
    );
    path('M-16-28Q-7-26 5-28L13-41', null, P[7], 1.1);
    dot(19, -41, 0.67, P[10]);
    if (horns) {
      path('M17-43Q8-47 8-59M10-51Q3-53 3-58M9-54L12-58M18-44Q14-51 19-61M17-55L14-61M16.5-50Q21-51 23-56', null, P[6], 1.45);
    }
  });
}

function chalet(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    path('M-28 0L-3-55L28 0Z', '#512e25');
    path('M-3-55L25-55L53 0H25Z', grad(-50, P[7], 0, P[9]));
    path('M-30 0L-3-57L27 0', null, P[5], 5);
    path('M-30 0L-3-57L27 0M-3-57L25-57L55 0', null, P[10], 3);
    glow(-3, -14, 44, '#ffa237', 0.4);
    path('M-21-3L-3-44L18-3Z', grad(-38, '#ffb051', -4, '#ffd092'));
    for (const a of [-12, -3, 6]) rect(a - 1, a === -3 ? -46 : -24, 2, a === -3 ? 44 : 22, '#533530');
    rect(-18, -16, 32, 2, '#492d26');
    rect(-28, -2, 56, 3, P[5]);
    glow(0, 2, 35, '#ffc177', 0.46, 7);
  });
}

function north(): void {
  moon(0.22 * W, 87, 14);
  for (let x = -55; x < W + 120; x += rng(117, 201)) {
    const y = rng(99, 159);
    mountain(x, y, rng(110, 200), 230 - y, false);
  }
  for (let x = 23; x < W + 160; x += rng(183, 312)) {
    const y = rng(127, 168);
    mountain(x, y, rng(132, 208), 230 - y, true);
  }
  hills(7, 188, 10, P[3], 22);
  forest(216, 42);
  const a = max(130, W * 0.276);
  const hx = min(0.712 * W, W - 164);
  const next = hx + max(91, W * 0.085);
  // Leave a strip of snow behind the antlers.
  snowbank(212, 3, 2, P[7], P[8], a + 14);
  chalet(hx, 215, 1.1);
  chalet(next, 214, 0.74);
  if (W > 695) {
    chalet(hx - 81, 213, 0.62);
    farVillage(min(W * 0.205, a - 73), 213, 4, 0.83);
  }
  for (const x of [0.087 * W, 0.138 * W, a - 29, a + 58, max(next + 61, 0.861 * W), max(next + 80, 0.88 * W), 0.947 * W]) pine(x, 217, rng(45, 76));
  water(219, 0.225 * W, [hx - 8, hx + 7, next]);
  for (let i = 0; i < 54; i++) {
    const x = rng(W * 0.3, W * 0.64);
    rect(x, rng(222, 292), rng(5, 85), rng(0.2, 1.5), '#84e7be2e');
  }
  bank(0, 245, W * 0.41, 1);
  bank(W, 241, W * 0.275, -1);
  for (const v of [0.03, 0.079, 0.12, 0.143, 0.856, 0.884, 0.934, 0.96]) {
    const h = rng(57, 148);
    pine(v < 0.5 ? min(v * W, a - 56 - h * 0.27) : max(v * W, next + 44 + h * 0.23), 253, h);
  }
  oval(a, 265, min(40, 0.361 * W - a), 2.4, P[5] + '80');
  deer(a, 265, 0.97);
  oval(a - 35, 267, 21, 1.7, P[5] + '80');
  c.save();
  c.translate(a - 35, 267);
  c.scale(-1, 1);
  deer(0, 0, 0.62, false);
  c.restore();
  // Seat the last planks on the bank, even on a wide board.
  const b = max(0.747 * W - 31, 0.785 * W - 61);
  at(b, 266, 1, () => {
    oval(-12, 5, 47, 2, P[5] + '55');
    path('M-56 0L-42-9H64V0Z', P[5]);
    for (let i = -49; i < 58; i += 7) line([i, 0, i + 6, -9], P[8], 0.68);
    rect(-56, -0.5, 120, 2.2, P[6]);
    for (const i of [-44, -16, 20, 47]) {
      rect(i, -16, 3, 22, P[6]);
      oval(i + 1, -16, 2.5, 1.6, P[10]);
    }
    lamp(31, -3, 0.94);
  });
  snowbank(292, 7, 3, P[9], P[5]);
  edges();
}

function townhouse(x: number, y: number, k: number, t: number): void {
  at(x, y, k, () => {
    const f = ['#70403b', '#514056', '#744d3c', '#344252'][t % 4];
    rect(-26, -55, 52, 55, f);
    rect(21, -52, 10, 52, P[5]);
    rect(12, -85, 5, 24, P[5]);
    rect(11, -86, 7, 2, P[10]);
    path('M-28-51L-4-78L23-51V-45H-28Z', f);
    path('M-4-78H11L36-51H22Z', P[8]);
    path('M-31-50L-4-79L23-50H35', null, P[6], 5);
    path('M-31-51L-4-80L23-51H35M-4-80H10L35-51', null, P[10], 3.7);
    for (let i = 0; i < 3; i++) {
      windowPane(-21 + 15 * i, -44, 8, 11, R() > 0.2);
      if (i !== 1) windowPane(-21 + 15 * i, -19, 8, 13);
    }
    windowPane(-8, -62, 8, 10);
    rect(-26, -27, 50, 2, P[6]);
    rect(-26, -28, 50, 1, P[10]);
    rect(-8, -20, 9, 20, '#251d27');
    garland(-25, -26, 45, 4, 10, 0.89, true);
    glow(0, 0, 28, '#ffb059', 0.38, 4);
  });
}

function kiosk(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    rect(-27, -32, 54, 32, '#553332');
    rect(-24, -26, 48, 13, '#ec9950');
    glow(0, -16, 42, '#ffa648', 0.52);
    for (let i = -20; i <= 20; i += 5) {
      const h = rng(2, 7);
      rect(i, -13 - h, 4, h, i % 2 ? '#965235' : '#653832');
    }
    rect(-29, -14, 58, 3, '#372333');
    rect(-27, -13, 54, 1, '#efc084');
    path('M-32-26L-21-43H21L32-26Z', '#9a3934');
    for (let i = -3; i <= 3; i++) line([i * 6, -42, i * 8.6, -26], '#e9cbaa', 3.3);
    path('M-32-26L-21-43H21L32-26M-31-26H31', null, P[10], 3.7);
    garland(-29, -25, 58, 3.8, 11, 0.85);
    oval(0, 0.5, 34, 2, P[8]);
  });
}

function snowman(x: number, y: number, k: number): void {
  at(x, y, k, () => {
    oval(3, 0, 20, 3, P[5] + 'bb');
    dot(0, -11, 12, P[7]);
    dot(2, -13, 10, P[10]);
    dot(0, -26, 8.5, P[10]);
    for (const i of [6, 12, 17]) dot(4, -i, 1.35, P[5]);
    rect(-8, -21, 17, 3.6, '#ad4945');
    rect(-7, -20, 3.7, 10, '#b84938');
    dot(3, -28, 1.1, P[5]);
    path('M4-26L14-24L4-23Z', '#e18c46');
    c.rotate(-0.07);
    rect(-10, -33, 21, 3, P[6]);
    rect(-6, -42, 13, 11, P[6]);
    rect(-6, -36, 13, 2, '#aa4035');
    line([-9, -13, -18, -22, -18, -27], P[5], 1.6);
    line([-18, -22, -23, -24], P[5], 1.6);
  });
}

function eve(): void {
  const small = W < 670;
  moon(0.623 * W, 83, 15.4);
  hills(6, 157, 12, P[2]);
  hills(7, 177, 7, P[3], 21);
  forest(216, 54);
  for (let x = 14; x < W; x += rng(39, 73)) cabin(x, 211 + rng(-6, 4), rng(0.45, 0.83), 1);
  const tx = 0.269 * W;
  const tx2 = 0.5 * W;
  // Reserve space for the lamps in the gaps between the stall roofs.
  const inner = max(small ? 90 : 105, W * 0.155);
  const tall = max(inner + 46, W * 0.209);
  const outer = max(tall + 50, W * 0.249);
  const sideTree = max(outer + 70, W * 0.328);
  const nearLamp = min(inner - 46, 93);
  tower(tx, 216, small ? 1 : 1.26);
  snowbank(218, 5, 0, P[7], P[8]);
  for (let x = 33, n = 0; x < W + 30; x += rng(49, 60), n++) {
    if (abs(x - tx) < 50 || abs(x - tx2) < max(51, W * 0.115) || abs(x - W * 0.703) < 39) continue;
    if (!small && abs(abs(x - tx2) - sideTree) < 42) continue;
    townhouse(x, rng(213, 226), rng(0.78, 1.12), n);
  }
  for (const a of [0.087, 0.185, 0.347, 0.681, 0.735, 0.865, 0.937]) {
    const d = abs(a * W - tx2);
    if (d < 48 || abs(a * W - tx) < 29 || abs(d - tall) < 14 || abs(d - inner) < 21) continue;
    if (!small && (abs(d - sideTree) < 27 || abs(d - outer) < 24)) continue;
    pine(a * W, 229, rng(55, 109));
  }
  snowbank(224, 4, 1, P[7], P[9]);
  for (let x = 0; x < W; x += 11) {
    if (abs(x - tx2) > 0.14 * W) light(x, 226 + sin(x / 24) * 1.6, 0.65);
  }
  if (!small) {
    const count = Math.ceil((W * 0.4) / 170);
    const pitch = (tx2 - 46) / count;
    for (const dir of [-1, 1]) {
      for (let i = 0; i < count; i++) {
        const x = tx2 + dir * (46 + i * pitch);
        garland(x, 179, dir * pitch, 14, Math.ceil(pitch / 12), 1.04, true);
        rect(x - 0.8, 175, 1.7, 58, P[5]);
        light(x, 175, 1.07);
      }
    }
  }
  kiosk(tx2 - inner, 238, 0.98);
  kiosk(tx2 + inner, 238, 0.94);
  if (!small) {
    kiosk(tx2 - outer, 243, 1.12);
    kiosk(tx2 + outer, 244, 1.1);
  }
  oval(tx2, 251, min(165, W * 0.26), 13, P[9] + '70');
  oval(tx2, 249, min(148, W * 0.25), 12, P[7]);
  glow(tx2, 244, 111, '#ffb75a', 0.6, 22);
  fir(tx2, 244, small ? 121 : 144, true);
  for (const dir of [-1, 1]) {
    const end = small ? min(tall + W * 0.15, tx2 - 43) : sideTree - 36;
    lamp(tx2 + dir * tall, 255, 1.52);
    lamp(tx2 + dir * nearLamp, 247, 0.85);
    fence(tx2 + (dir > 0 ? tall + 8 : -end), 264, end - tall - 8, 1.1);
    if (!small) fir(tx2 + dir * sideTree, 263, 96, true);
  }
  snowbank(276, 8, 0.64, P[8], P[5]);
  snowman(tx2 + min(inner - 5, 144), 283, 0.99);
  for (let i = 0; i < 14; i++) {
    const b = i / 14;
    oval(tx2 - 96 * b * b - 10 * sin(b * 5) + (i % 2) * 6, 258 + b * 41, 1.45 + b * 1.65, 0.8 + b * 0.63, P[5] + '9c');
  }
  edges(0, small ? 1 : clamp((tx2 - sideTree - 41) / 91, 0.42, 1));
}

function setup(canvas: HTMLCanvasElement, w: number, h: number, willReadFrequently: boolean): boolean {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const res = clamp(dpr, 1, 2);
  const cw = Math.round(w * res);
  const ch = Math.round(h * res);
  if (cw <= 0 || ch <= 0) return false;
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently });
  if (!ctx) return false;
  c = ctx;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  return true;
}

// Board artwork and miniature scenes share a colour palette and one selection.
let landscape: HTMLCanvasElement | null = null;
let landscapeKey = '';

export function renderBoardScene(canvas: HTMLCanvasElement, v: WinterSceneIndex, small = false): void {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  if (!setup(canvas, w, h, !small)) return;
  variant = v;
  P = palettes[v];
  R = random(13569 + v * 173);
  thumb = small;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  s = small ? min(w / 514, h / 247) : min(clamp((vh / 900) * 1.09, 0.92, 1.2), w / 423, max(0.5, (h - 107) / 212));
  H = h / s;
  W = w / s;
  c.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, canvas.height - (300 * canvas.height) / H);
  sky(WINTER_BOARD_FADE);
  const foreground = () => {
    R = random(6146 + v * 132);
    [bay, express, north, eve][v]();
  };
  if (small) {
    foreground();
    return;
  }
  const key = [v, W, H, canvas.width, canvas.height].join('/');
  const screen = c;
  if (!landscape) landscape = document.createElement('canvas');
  if (key !== landscapeKey) {
    landscape.width = canvas.width;
    landscape.height = canvas.height;
    const lctx = landscape.getContext('2d', { willReadFrequently: true });
    if (!lctx) return;
    c = lctx;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    c.setTransform(screen.getTransform());
    foreground();
    landscapeKey = key;
    c = screen;
  }
  c.resetTransform();
  c.drawImage(landscape, 0, 0);
}

// Sessions panel. All heights are measured in the board's y = 300 frame.
function miniLandscape(v: WinterSceneIndex): void {
  c.save();
  try {
    switch (v) {
      case 0:
        miniBay();
        break;
      case 1:
        miniExpress();
        break;
      case 2:
        miniNorth();
        break;
      case 3:
        miniEve();
        break;
    }
  } finally {
    c.restore();
  }
}

function miniEdges(left: readonly (readonly [number, number])[], right: readonly (readonly [number, number])[]): void {
  for (const [dir, trees] of [
    [1, left],
    [-1, right],
  ] as const) {
    for (const [inset, h] of trees) pine((dir === 1 ? 0 : W) + dir * inset, 291 - inset * 0.14, h, 2);
  }
  snowbank(294, 5, 1.4, P[5], P[6]);
}

function miniBay(): void {
  const mx = W * 0.535;
  const hx = mx - 104;
  moon(mx, 125, 16);
  hills(1, 168, 15, P[2]);
  hills(4, 182, 12, P[3]);
  hills(2, 197, 7, P[3], 17);
  forest(211, 34);
  snowbank(204, 3, 0, P[7], P[8]);
  tower(mx + 64, 205, 0.56);
  farVillage(mx + 76, 207, 4, 0.77);
  for (let x = 6; x < W; x += rng(10, 26)) light(x, rng(204, 209), rng(0.35, 0.68));
  water(211, mx, [mx + 64, mx + 48]);
  bridge(mx, 211, 0.5);
  for (const dx of [-38, -18.5, 18.5, 38]) {
    for (let i = 0; i < 9; i++) rect(mx + dx + rng(-4, 1), rng(228, 243), rng(1, 6), 0.84, '#ffc07566');
  }
  bank(0, 231, mx - 42, 1);
  bank(W, 223, W - mx - 63, -1);
  for (let x = 12; x < hx - 32; x += rng(12, 21)) pine(x, 231, rng(51, 86));
  pine(hx + 31, 233, 60);
  pine(hx + 43, 236, 41);
  pine(mx + 83, 232, 41);
  for (let x = mx + 97; x < W + 12; x += rng(10, 21)) pine(x, 234, rng(49, 91));
  cabin(hx, 240, 0.97);
  lamp(hx + 45, 249, 0.79);
  fence(mx + 86, 251, W - mx - 86, 0.81);
  snowbank(288, 8, 2, P[8], P[5]);
  at(hx - 13, 241, 1, () => {
    path('M-3 0C-37 12 13 14 16 24Q19 35-30 60H3Q48 31 25 21C9 13-21 11 4 0Z', grad(0, P[10] + '9c', 59, P[10] + '26'));
  });
  miniEdges(
    [
      [47, 52],
      [25, 94],
      [2, 133],
    ],
    [
      [55, 48],
      [38, 77],
      [19, 102],
      [0, 137],
    ],
  );
}

function miniExpress(): void {
  const mid = W / 2;
  const k = min(0.76, (W - 70) / 452);
  const engine = mid + 174 * k;
  moon(mid + 75, 125, 15.5, true);
  for (let x = mid - 149; x > -140; x -= 125) mountain(x, 149, 117, 84, false);
  for (let x = mid + 141; x < W + 145; x += 125) mountain(x, 145, 111, 85, false);
  mountain(mid + 17, 149, 119, 81, false);
  mountain(mid - 65, 128, 112, 112, true);
  mountain(mid + 115, 165, 116, 79, true);
  hills(12, 199, 8, P[3], 16);
  hills(39, 225, 10, P[4], 22);
  snowbank(248, 5, 3, P[8], P[5]);
  farVillage(mid + 36, 252, 3, 0.69);
  snowbank(264, 4, 0.7, P[9], P[5]);
  viaduct(210);
  // Let the steam stand out against the moonlit ridge.
  at(engine, 207, k, () => {
    for (let i = 0; i < 15; i++) {
      const t = i / 14;
      glow(-17 - 132 * t, -39 - 49 * (1 - Math.exp(-4 * t)) + sin(10 * t) * 4, 7 + 34 * t, '#eadde5', 0.34 * (1 - t), 6 + 16 * t);
    }
  });
  train(engine, 207, k);
  for (const dir of [1, -1]) {
    const end = dir === 1 ? engine - 445 * k : W - engine - 30 * k;
    at(dir === 1 ? 0 : W, 0, 1, () => {
      c.scale(dir, 1);
      const ledge = max(8, end - 6);
      rect(0, 210, ledge, 95, P[5]);
      at(ledge, 210, 1, () => {
        path('M-1 0H12L18 22L26 30L34 63L83 95H-1Z', P[5]);
        path('M-2 0H12L16 17L10 6L-2 4Z', P[7]);
      });
      for (let x = 1; x < ledge - 7; x += rng(11, 18)) pine(x, 211, rng(39, 75));
      path(`M0 224Q${ledge + 27} 239 ${ledge + 92} 306H0Z`, grad(224, P[8], 300, P[5]));
    });
  }
  snowbank(285, 8, 0.95, P[8], P[5]);
  miniEdges(
    [
      [60, 38],
      [42, 56],
      [21, 75],
      [1, 107],
    ],
    [
      [64, 34],
      [39, 60],
      [20, 88],
      [2, 124],
    ],
  );
}

function miniNorth(): void {
  const mx = W * 0.46;
  const a = mx - 55;
  const hx = mx + 80;
  moon(mx, 132, 12);
  for (let x = mx - 54; x > -160; x -= 129) mountain(x, 161, 118, 71, false);
  for (let x = mx + 68; x < W + 165; x += 138) mountain(x, 157, 126, 76, false);
  mountain(mx - 125, 151, 108, 84, true);
  mountain(mx + 158, 149, 122, 87, true);
  hills(7, 193, 7, P[3], 16);
  forest(216, 32);
  snowbank(218, 3, 2, P[7], P[8], a + 13);
  for (let x = hx + 41; x < W + 15; x += rng(13, 25)) pine(x, 221, rng(38, 68));
  pine(hx - 30, 220, 42);
  pine(hx - 41, 222, 29);
  chalet(hx, 221, 0.94);
  water(226, mx, [hx - 8, hx + 4]);
  for (let i = 0; i < 34; i++) rect(rng(mx - 15, hx + 5), rng(228, 292), rng(4, 45), rng(0.32, 1.2), '#84e7be35');
  bank(0, 237, a + 45, 1);
  bank(W, 244, W - hx - 27, -1);
  for (let x = 5; x < a - 62; x += rng(12, 21)) pine(x, 241, rng(58, 103));
  for (let x = W - 5; x > hx + 49; x -= rng(12, 20)) pine(x, 250, rng(54, 99));
  oval(a, 262, 24, 2.1, P[5] + '80');
  deer(a, 262, 1);
  oval(a - 37, 267, 16, 1.7, P[5] + '80');
  at(a - 37, 267, 1, () => {
    c.scale(-1, 1);
    deer(0, 0, 0.61, false);
  });
  snowbank(286, 7, 3, P[9], P[5]);
  miniEdges(
    [
      [35, 55],
      [19, 92],
      [0, 142],
    ],
    [
      [52, 45],
      [36, 73],
      [16, 106],
      [0, 126],
    ],
  );
}

function miniEve(): void {
  const tx = W * 0.49;
  moon(tx + 72, 128, 12.5);
  hills(6, 173, 10, P[2]);
  hills(7, 190, 7, P[3], 15);
  forest(220, 38);
  snowbank(215, 4, 0, P[7], P[8]);
  tower(tx - 64, 221, 0.83);
  for (const dir of [-1, 1]) {
    for (let d = 115; d < (dir < 0 ? tx : W - tx) + 27; d += 50) townhouse(tx + dir * d, 224, rng(0.74, 0.93), d % 4);
  }
  townhouse(tx + 67, 225, 0.72, 2);
  snowbank(227, 3, 1, P[7], P[9]);
  for (const dir of [-1, 1]) {
    const post = tx + dir * 46;
    rect(post - 1, 188, 2, 43, P[5]);
    light(post, 188, 1);
    garland(post, 190, dir * 99, 13, 13, 1, true);
    pine(tx + dir * 144, 232, 81);
  }
  oval(tx, 254, 77, 11, P[9] + '70');
  oval(tx, 252, 74, 10, P[7]);
  glow(tx, 250, 81, '#ffb75a', 0.56, 20);
  fir(tx, 251, 119, true);
  lamp(tx - 86, 256, 1.18);
  lamp(tx + 97, 250, 1.09);
  fence(tx - 140, 263, 46, 0.93);
  fence(tx + 106, 259, 40, 0.87);
  snowbank(275, 6, 0.64, P[8], P[5]);
  snowman(tx + 65, 280, 0.87);
  for (let i = 0; i < 14; i++) {
    const t = i / 14;
    oval(tx - 9 - 66 * t * t - 9 * sin(t * 5) + (i % 2) * 6, 263 + t * 38, 1.4 + t * 1.6, 0.8 + t * 0.6, P[5] + '9c');
  }
  miniEdges(
    [
      [44, 49],
      [26, 77],
      [3, 116],
    ],
    [
      [49, 44],
      [29, 65],
      [11, 96],
      [0, 121],
    ],
  );
}

export function renderSessionsScene(cv: HTMLCanvasElement, v: WinterSceneIndex): void {
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (!w || !h) return;
  if (!setup(cv, w, h, true)) return;
  variant = v;
  P = palettes[v];
  R = random(12211 + v * 173);
  thumb = false;
  s = min(w / 347.23, 1.16, max(0.62, (h - 118) / 188));
  W = w / s;
  H = h / s;
  c.setTransform(cv.width / W, 0, 0, cv.height / H, 0, cv.height - (300 * cv.height) / H);
  sky(WINTER_SESSION_FADE, true);
  R = random(8211 + v * 173);
  c.save();
  miniLandscape(v);
  c.restore();
  c.resetTransform();
}
