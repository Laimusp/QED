/**
 * Motion helpers for the board (ui/design/motion.md): motion tokens for the Web Animations API and the FLIP math.
 * The pure parts (no DOM) are unit-tested; `motionMs` / `cssToken` read tokens.css, so durations and easing have
 * one source — and `prefers-reduced-motion` (tokens zero the durations) turns every animation off in one place.
 */

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface Vec {
  x: number;
  y: number;
}
export const ZERO: Vec = { x: 0, y: 0 };

export function toBox(r: { left: number; top: number; width: number; height: number }): Box {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/** Same top-left corner (sub-pixel layout noise ignored). */
export function near(a: Box, b: Box, eps = 0.5): boolean {
  return Math.abs(a.left - b.left) < eps && Math.abs(a.top - b.top) < eps;
}

/** Same size: a width/height change means the container reflowed (panel, window), not that the list reordered. */
export function sameSize(a: Box, b: Box, eps = 1): boolean {
  return Math.abs(a.width - b.width) <= eps && Math.abs(a.height - b.height) <= eps;
}

/** The box's centre is inside `clip` (the visible part of a scrolling column). */
export function centerInside(b: Box, clip: Box): boolean {
  const cx = b.left + b.width / 2;
  const cy = b.top + b.height / 2;
  return cx >= clip.left && cx <= clip.left + clip.width && cy >= clip.top && cy <= clip.top + clip.height;
}

/** The part of `a` inside `b`; none — a box of zero size. */
export function intersect(a: Box, b: Box): Box {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const width = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - left);
  const height = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - top);
  return { left, top, width, height };
}

/** Offset that puts an element laid out at `rest` back where it was seen (`first`) — the "invert" of FLIP. */
export function invert(first: Box, rest: Box): Vec {
  return { x: first.left - rest.left, y: first.top - rest.top };
}

/** Computed `translate` ("none" | "12px" | "12px -4px" | "12px -4px 0px") → px vector; anything else → 0. */
export function parseTranslate(v: unknown): Vec {
  if (typeof v !== 'string') return ZERO;
  const parts = v.trim().split(/\s+/);
  const x = parseFloat(parts[0]);
  if (!Number.isFinite(x)) return ZERO;
  const y = parts.length > 1 ? parseFloat(parts[1]) : 0;
  return { x, y: Number.isFinite(y) ? y : 0 };
}

/** CSS time ("200ms", ".2s", "0s") → ms; empty / garbage → 0. */
export function parseTime(v: unknown): number {
  if (typeof v !== 'string') return 0;
  const m = /^\s*(-?[\d.]+)(ms|s)\s*$/i.exec(v);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return m[2].toLowerCase() === 's' ? n * 1000 : n;
}

export function cssToken(name: string): string {
  if (typeof document === 'undefined') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** A duration token (`--t-fast | --t-base | --t-slow`) in ms; 0 under prefers-reduced-motion (tokens.css). */
export function motionMs(token: '--t-fast' | '--t-base' | '--t-slow'): number {
  return parseTime(cssToken(token));
}

export function motionEase(): string {
  return cssToken('--ease') || 'ease-out';
}

export interface FlipItemInput {
  key: string;
  /** visual top in scroll-content coordinates, corrected for enter scale when needed */
  visualTop: number;
  /** active vertical WAAPI `translate` offset (px); 0 when not moving */
  translateY: number;
  /** true while a FLIP animation is active on this element */
  moving: boolean;
  /** true when the element has a non-zero box intersecting the scroll viewport */
  visible: boolean;
  /** true when pointer drag currently controls the element (preserve previous rest position, do not animate) */
  dragged: boolean;
}

export interface FlipPlan {
  /** next map of key → layout rest top in scroll-content coordinates */
  rest: Map<string, number>;
  /** items whose layout moved and should glide from `translate: 0 ${dy}px` to `0 0` */
  moves: Array<{ key: string; dy: number }>;
  /** items whose running FLIP animation should be cancelled without launching a new one */
  stops: string[];
  /** newly added visible items to animate in */
  enters: string[];
}

/**
 * Scroll-safe vertical FLIP planner (T-369): compares layout rest positions (`visualTop - translateY`) against `prev`
 * so unrelated re-renders mid-flight never read an animated coordinate or invert a running glide. When layout shifts
 * while an item is mid-flight, the new flight starts from where the item was visually (`prevRest + translateY`).
 */
export function planVerticalFlip(
  items: readonly FlipItemInput[],
  prev: ReadonlyMap<string, number> | null,
  captured: ReadonlyMap<string, number> | null,
  eps = 1,
): FlipPlan {
  const rest = new Map<string, number>();
  const moves: Array<{ key: string; dy: number }> = [];
  const stops: string[] = [];
  const enters: string[] = [];
  for (const item of items) {
    if (item.dragged) {
      const kept = prev?.get(item.key);
      if (kept !== undefined) rest.set(item.key, kept);
      continue;
    }
    const at = item.visualTop - item.translateY;
    rest.set(item.key, at);
    if (!prev) continue;
    if (captured) {
      const from = captured.get(item.key);
      if (from !== undefined) {
        const dy = from - at;
        if (Math.abs(dy) > eps) moves.push({ key: item.key, dy });
        else if (item.moving) stops.push(item.key);
      }
      continue;
    }
    const prevRest = prev.get(item.key);
    if (prevRest === undefined) {
      if (item.visible) enters.push(item.key);
      continue;
    }
    if (Math.abs(prevRest - at) <= eps) continue;
    const dy = prevRest + item.translateY - at;
    if (Math.abs(dy) > eps) moves.push({ key: item.key, dy });
    else if (item.moving) stops.push(item.key);
  }
  return { rest, moves, stops, enters };
}
