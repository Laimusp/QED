/**
 * Canvas 2D snowfall engine with a shared rAF driver (T-403, ui/design/winter.md).
 * Draws Board (94 flakes), compact Sessions/Phone/Preview (44 flakes), and Chat edge strips (24 flakes split 12+12
 * into left/right narrow canvases) without CSS `mask-image` or per-flake DOM layers. Edge alpha fade (6% top, 3%
 * bottom) is applied via `globalAlpha`, the 6-arm Crystal and soft snow dot are cached into offscreen canvas sprites,
 * `dpr` is capped at 2, frame `dt` is clamped to 50 ms, and rAF pauses completely on `data-wnmotion="off"`,
 * `prefers-reduced-motion: reduce`, `document.hidden`, or 0×0 canvas size.
 */
import { REDUCED_MOTION_QUERY } from './winter';

export type SnowVariant = 'board' | 'compact' | 'edge-left' | 'edge-right';

export const SNOW_MAX_DPR = 2;
export const SNOW_MAX_DT_MS = 50;
export const SNOW_TOP_FADE = 0.06;
export const SNOW_BOTTOM_FADE = 0.03;
export const SNOW_DRIFT_HALF_PERIOD = 5.2;
export const SNOW_EDGE_WIDTH = 28;

export interface SnowFlake {
  readonly big: boolean;
  readonly size: number;
  /** Percentage [0..100] in full modes; px offset from the outer edge [1..11] in edge modes. */
  readonly x: number;
  readonly opacity: number;
  readonly wind: number;
  /** Fall duration in seconds. */
  readonly duration: number;
  /** Initial vertical drop progress in [0, 1). */
  readonly dropPhase: number;
  /** Deterministic vertical fraction in [0, 1) when motion is disabled. */
  readonly still: number;
  /** Initial drift/rotation phase offset in seconds. */
  readonly driftDelay: number;
}

export interface SnowFlakePose {
  readonly x: number;
  readonly y: number;
  readonly rot: number;
  readonly alpha: number;
}

export interface SnowSprites {
  readonly crystal: CanvasImageSource | null;
  readonly dot: CanvasImageSource | null;
}

export interface SnowDriverEnv {
  readonly isHidden: () => boolean;
  readonly isMotionOff: () => boolean;
  readonly getDpr: () => number;
  readonly requestFrame: (cb: (ts: number) => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly getSprites?: () => SnowSprites;
  readonly subscribeEnv?: (onChange: () => void, onResize: () => void) => () => void;
  readonly observeResize?: (el: HTMLCanvasElement, onResize: () => void) => () => void;
}

export interface SnowDriver {
  attach(canvas: HTMLCanvasElement, variant: SnowVariant): () => void;
  sync(): void;
  resize(canvas?: HTMLCanvasElement): void;
  isRunning(): boolean;
  surfaceCount(): number;
  getElapsed(): number;
}

function random(seed: number): () => number {
  let s = seed;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function generateFullFlakes(phone: boolean): readonly SnowFlake[] {
  const r = random(338);
  const count = phone ? 44 : 94;
  const out: SnowFlake[] = [];
  for (let i = 0; i < count; i++) {
    const big = i % 11 === 2;
    const dim = i % 3 === 0;
    const size = big ? 7 + r() * 4 : dim ? 1 + r() : 1.6 + r() * 1.9;
    const light = big ? 0.78 : dim ? 0.46 : 0.73;
    const x = phone
      ? i % 3 === 1
        ? r() * 100
        : (i % 2 === 0 ? 0.1 : 97.8) + r() * 1.5
      : i % 3 === 0
        ? r() * 100
        : (i % 4) * 32.85 + r() * 1.5;
    const duration = 15 + r() * 17 + (dim ? 10 : 0);
    const opacity = light * (0.43 + 0.57 * r());
    const wind = r() * 15 - 7;
    const dropPhase = r();
    const still = r();
    const driftDelay = r() * 7;
    out.push({ big, size, x, opacity, wind, duration, dropPhase, still, driftDelay });
  }
  return out;
}

function generateEdgeFlakes(): { left: readonly SnowFlake[]; right: readonly SnowFlake[] } {
  const r = random(302);
  const left: SnowFlake[] = [];
  const right: SnowFlake[] = [];
  for (let i = 0; i < 24; i++) {
    const big = i % 11 === 2;
    const dim = i % 3 === 0;
    const size = big ? 7 + r() * 4 : dim ? 1 + r() : 1.6 + r() * 1.9;
    const light = big ? 0.78 : dim ? 0.46 : 0.73;
    const x = 1 + r() * 10;
    const duration = 15 + r() * 17 + (dim ? 10 : 0);
    const opacity = light * (0.43 + 0.57 * r());
    const wind = 2;
    const dropPhase = r();
    const still = r();
    const driftDelay = r() * 7;
    const flake: SnowFlake = { big, size, x, opacity, wind, duration, dropPhase, still, driftDelay };
    if (i % 2 === 0) left.push(flake);
    else right.push(flake);
  }
  return { left, right };
}

let cachedFlakes: Record<SnowVariant, readonly SnowFlake[]> | null = null;

export function buildSnowFlakes(variant: SnowVariant): readonly SnowFlake[] {
  if (!cachedFlakes) {
    const edges = generateEdgeFlakes();
    cachedFlakes = {
      board: generateFullFlakes(false),
      compact: generateFullFlakes(true),
      'edge-left': edges.left,
      'edge-right': edges.right,
    };
  }
  return cachedFlakes[variant];
}

export function clampSnowDpr(dpr: number): number {
  if (!Number.isFinite(dpr) || dpr <= 1) return 1;
  return Math.min(SNOW_MAX_DPR, dpr);
}

export function clampSnowDt(dtMs: number): number {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return 0;
  return Math.min(SNOW_MAX_DT_MS, dtMs);
}

export function snowEdgeFade(y: number, height: number): number {
  if (height <= 0 || y <= 0 || y >= height) return 0;
  const topEnd = height * SNOW_TOP_FADE;
  if (y < topEnd) return y / topEnd;
  const bottomStart = height * (1 - SNOW_BOTTOM_FADE);
  if (y > bottomStart) return (height - y) / (height - bottomStart);
  return 1;
}

export function snowFlakePose(
  flake: SnowFlake,
  variant: SnowVariant,
  width: number,
  height: number,
  elapsedSec: number,
  still: boolean,
): SnowFlakePose {
  const half = flake.size * 0.5;
  let y: number;
  let dx: number;
  let rot: number;
  if (still) {
    y = flake.still * height + half;
    dx = 0;
    rot = 0;
  } else {
    const progress = (((flake.dropPhase + elapsedSec / flake.duration) % 1) + 1) % 1;
    y = -14 + progress * (height + 24) + half;
    const u = (elapsedSec + flake.driftDelay) / SNOW_DRIFT_HALF_PERIOD;
    const c = Math.cos(Math.PI * u);
    dx = -c * flake.wind;
    rot = flake.big ? ((-12 + 102 * (0.5 - 0.5 * c)) * Math.PI) / 180 : 0;
  }
  let x: number;
  if (variant === 'edge-left') {
    x = flake.x + half + dx;
  } else if (variant === 'edge-right') {
    x = width - (flake.x + half) - dx;
  } else {
    x = (flake.x / 100) * width + half + dx;
  }
  const alpha = flake.opacity * snowEdgeFade(y, height);
  return { x, y, rot, alpha };
}

const DOT_SPRITE_SIZE = 32;
const DOT_CORE_RADIUS = 5.5;
const DOT_DRAW_SCALE = (DOT_SPRITE_SIZE * 0.5) / DOT_CORE_RADIUS;

let cachedCrystal: HTMLCanvasElement | null = null;
let cachedDot: HTMLCanvasElement | null = null;

function createCrystalSprite(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  if (cachedCrystal) return cachedCrystal;
  const cv = document.createElement('canvas');
  cv.width = 48;
  cv.height = 48;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  ctx.scale(2, 2);
  ctx.strokeStyle = '#ebf8ff';
  ctx.lineWidth = 1.75;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 0; i < 6; i++) {
    ctx.save();
    ctx.translate(12, 12);
    ctx.rotate((i * Math.PI) / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -10.4);
    ctx.moveTo(-2.9, -8);
    ctx.lineTo(0, -5.3);
    ctx.lineTo(2.9, -8);
    ctx.stroke();
    ctx.restore();
  }
  cachedCrystal = cv;
  return cv;
}

function createDotSprite(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  if (cachedDot) return cachedDot;
  const cv = document.createElement('canvas');
  cv.width = DOT_SPRITE_SIZE;
  cv.height = DOT_SPRITE_SIZE;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  const mid = DOT_SPRITE_SIZE * 0.5;
  const halo = ctx.createRadialGradient(mid, mid, DOT_CORE_RADIUS * 0.65, mid, mid, mid - 0.5);
  halo.addColorStop(0, 'rgba(165, 213, 255, 0.30)');
  halo.addColorStop(0.45, 'rgba(165, 213, 255, 0.14)');
  halo.addColorStop(1, 'rgba(165, 213, 255, 0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, DOT_SPRITE_SIZE, DOT_SPRITE_SIZE);
  ctx.fillStyle = '#dfedf7';
  ctx.beginPath();
  ctx.arc(mid, mid, DOT_CORE_RADIUS, 0, Math.PI * 2);
  ctx.fill();
  cachedDot = cv;
  return cv;
}

function defaultSprites(): SnowSprites {
  return { crystal: createCrystalSprite(), dot: createDotSprite() };
}

export function drawSnowFrame(
  ctx: CanvasRenderingContext2D,
  flakes: readonly SnowFlake[],
  variant: SnowVariant,
  width: number,
  height: number,
  elapsedSec: number,
  still: boolean,
  sprites?: SnowSprites,
): void {
  ctx.clearRect(0, 0, width, height);
  if (width <= 0 || height <= 0) return;
  const { crystal, dot } = sprites ?? defaultSprites();
  for (let i = 0; i < flakes.length; i++) {
    const flake = flakes[i];
    const pose = snowFlakePose(flake, variant, width, height, elapsedSec, still);
    if (pose.alpha <= 0.004) continue;
    ctx.globalAlpha = pose.alpha;
    if (flake.big) {
      if (crystal) {
        const half = flake.size * 0.5;
        ctx.save();
        ctx.translate(pose.x, pose.y);
        if (pose.rot !== 0) ctx.rotate(pose.rot);
        ctx.drawImage(crystal, -half, -half, flake.size, flake.size);
        ctx.restore();
      }
    } else if (dot) {
      const drawSz = flake.size * DOT_DRAW_SCALE;
      const half = drawSz * 0.5;
      ctx.drawImage(dot, pose.x - half, pose.y - half, drawSz, drawSz);
    } else {
      ctx.fillStyle = '#dfedf7';
      ctx.beginPath();
      ctx.arc(pose.x, pose.y, flake.size * 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

interface SnowSurface {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly variant: SnowVariant;
  readonly flakes: readonly SnowFlake[];
  width: number;
  height: number;
  dpr: number;
  scaleX: number;
  scaleY: number;
  unobserveResize: (() => void) | null;
}

export function createSnowDriver(env: SnowDriverEnv): SnowDriver {
  const surfaces = new Set<SnowSurface>();
  const byCanvas = new Map<HTMLCanvasElement, SnowSurface>();
  let rafId = 0;
  let lastTs = 0;
  let elapsedSec = 0;
  let unsubEnv: (() => void) | null = null;
  let lastStill = false;

  const sprites = (): SnowSprites => (env.getSprites ? env.getSprites() : defaultSprites());

  const paintOne = (surface: SnowSurface, still: boolean): void => {
    if (surface.width <= 0 || surface.height <= 0) return;
    surface.ctx.setTransform(surface.scaleX, 0, 0, surface.scaleY, 0, 0);
    drawSnowFrame(surface.ctx, surface.flakes, surface.variant, surface.width, surface.height, elapsedSec, still, sprites());
  };

  const measureOne = (surface: SnowSurface): boolean => {
    const { canvas } = surface;
    const w = Math.round(canvas.clientWidth);
    const h = Math.round(canvas.clientHeight);
    if (w <= 0 || h <= 0) {
      const changed = surface.width !== 0 || surface.height !== 0;
      surface.width = 0;
      surface.height = 0;
      surface.scaleX = 1;
      surface.scaleY = 1;
      if (canvas.width !== 0) canvas.width = 0;
      if (canvas.height !== 0) canvas.height = 0;
      return changed;
    }
    const dpr = clampSnowDpr(env.getDpr());
    const bw = Math.max(1, Math.round(w * dpr));
    const bh = Math.max(1, Math.round(h * dpr));
    const changed = surface.width !== w || surface.height !== h || surface.dpr !== dpr || canvas.width !== bw || canvas.height !== bh;
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    surface.width = w;
    surface.height = h;
    surface.dpr = dpr;
    surface.scaleX = bw / w;
    surface.scaleY = bh / h;
    return changed;
  };

  const hasVisibleSurface = (): boolean => {
    for (const s of surfaces) {
      if (s.width > 0 && s.height > 0) return true;
    }
    return false;
  };

  const shouldAnimate = (): boolean => surfaces.size > 0 && !env.isHidden() && !env.isMotionOff() && hasVisibleSurface();

  const stopLoop = (): void => {
    if (rafId !== 0) {
      env.cancelFrame(rafId);
      rafId = 0;
    }
    lastTs = 0;
  };

  const tick = (ts: number): void => {
    rafId = 0;
    if (!shouldAnimate()) {
      lastTs = 0;
      return;
    }
    const dtMs = lastTs > 0 ? clampSnowDt(ts - lastTs) : 0;
    lastTs = ts;
    elapsedSec += dtMs / 1000;
    for (const s of surfaces) {
      if (s.width > 0 && s.height > 0) paintOne(s, false);
    }
    rafId = env.requestFrame(tick);
  };

  const syncLoop = (): void => {
    if (shouldAnimate()) {
      if (rafId === 0) {
        lastTs = 0;
        rafId = env.requestFrame(tick);
      }
    } else {
      stopLoop();
    }
    if (surfaces.size === 0 && unsubEnv) {
      unsubEnv();
      unsubEnv = null;
    }
  };

  const resize = (canvas?: HTMLCanvasElement): void => {
    const still = env.isMotionOff();
    const hidden = env.isHidden();
    if (canvas) {
      const s = byCanvas.get(canvas);
      if (s) {
        const changed = measureOne(s);
        if (changed && !hidden && s.width > 0 && s.height > 0) paintOne(s, still);
      }
    } else {
      for (const s of surfaces) {
        const changed = measureOne(s);
        if (changed && !hidden && s.width > 0 && s.height > 0) paintOne(s, still);
      }
    }
    syncLoop();
  };

  const sync = (): void => {
    const still = env.isMotionOff();
    const hidden = env.isHidden();
    syncLoop();
    if (!hidden && (still !== lastStill || still)) {
      for (const s of surfaces) {
        if (s.width > 0 && s.height > 0) paintOne(s, still);
      }
    }
    lastStill = still;
  };

  const attach = (canvas: HTMLCanvasElement, variant: SnowVariant): (() => void) => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return () => {};
    const surface: SnowSurface = {
      canvas,
      ctx,
      variant,
      flakes: buildSnowFlakes(variant),
      width: 0,
      height: 0,
      dpr: 1,
      scaleX: 1,
      scaleY: 1,
      unobserveResize: null,
    };
    const wasEmpty = surfaces.size === 0;
    surfaces.add(surface);
    byCanvas.set(canvas, surface);
    if (wasEmpty && env.subscribeEnv) {
      unsubEnv = env.subscribeEnv(sync, () => resize());
    }
    if (env.observeResize) {
      surface.unobserveResize = env.observeResize(canvas, () => resize(canvas));
    }
    lastStill = env.isMotionOff();
    measureOne(surface);
    if (!env.isHidden() && surface.width > 0 && surface.height > 0) {
      paintOne(surface, lastStill);
    }
    syncLoop();
    return () => {
      surface.unobserveResize?.();
      surface.unobserveResize = null;
      surfaces.delete(surface);
      if (byCanvas.get(canvas) === surface) byCanvas.delete(canvas);
      syncLoop();
    };
  };

  return {
    attach,
    sync,
    resize,
    isRunning: () => rafId !== 0,
    surfaceCount: () => surfaces.size,
    getElapsed: () => elapsedSec,
  };
}

let sharedDriver: SnowDriver | null = null;

function createBrowserEnv(): SnowDriverEnv {
  let sharedRo: ResizeObserver | null = null;
  const roCallbacks = new Map<Element, () => void>();

  return {
    isHidden: () => typeof document !== 'undefined' && document.hidden,
    isMotionOff: () => {
      if (typeof document !== 'undefined' && document.documentElement.dataset.wnmotion === 'off') return true;
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia(REDUCED_MOTION_QUERY).matches;
      }
      return false;
    },
    getDpr: () => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
    subscribeEnv: (onChange, onResize) => {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      document.addEventListener('visibilitychange', onChange);
      window.addEventListener('resize', onResize);
      const mql = typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_MOTION_QUERY) : null;
      if (mql && typeof mql.addEventListener === 'function') mql.addEventListener('change', onChange);
      let mo: MutationObserver | null = null;
      if (typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(onChange);
        mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-wnmotion'] });
      }
      return () => {
        document.removeEventListener('visibilitychange', onChange);
        window.removeEventListener('resize', onResize);
        if (mql && typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onChange);
        mo?.disconnect();
      };
    },
    observeResize: (el, onResize) => {
      if (typeof ResizeObserver === 'undefined') return () => {};
      if (!sharedRo) {
        sharedRo = new ResizeObserver((entries) => {
          for (const entry of entries) {
            roCallbacks.get(entry.target)?.();
          }
        });
      }
      roCallbacks.set(el, onResize);
      sharedRo.observe(el);
      return () => {
        roCallbacks.delete(el);
        sharedRo?.unobserve(el);
        if (roCallbacks.size === 0 && sharedRo) {
          sharedRo.disconnect();
          sharedRo = null;
        }
      };
    },
  };
}

function getSharedDriver(): SnowDriver {
  if (!sharedDriver) sharedDriver = createSnowDriver(createBrowserEnv());
  return sharedDriver;
}

export function attachSnowCanvas(canvas: HTMLCanvasElement, variant: SnowVariant): () => void {
  return getSharedDriver().attach(canvas, variant);
}

export function syncWinterSnow(): void {
  sharedDriver?.sync();
}
