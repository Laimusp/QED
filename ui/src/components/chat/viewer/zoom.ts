/**
 * The arithmetic of zoom in the file viewer (T-309, ui/design/chat-files.md §«Зум»): no DOM here, the hooks
 * (useZoom.ts) feed it numbers. Two kinds of stage:
 * - a picture — a canvas: the picture is placed by `View` (its top-left corner and its scale) inside the stage; a pinch,
 *   the wheel, a double tap zoom around a point that stays under the finger or the cursor; it never leaves the stage;
 * - a document (PDF, Word, a sheet, a text, a base) — a scroller: the stage lays its content out at zoom `z` itself; the
 *   gesture shows a live scale and, once it ends, the scroller is moved so the point under the finger stays there.
 */

export interface Size {
  w: number;
  h: number;
}

/** Pan and fit use the rotated box, the image and clipboard keep the original pixels. */
export function rotatedSize(original: Size, turns: number): Size {
  return turns % 2 ? { w: original.h, h: original.w } : original;
}

export function swipeAction(dx: number, dy: number): 'close' | -1 | 1 | null {
  if (dy > 80 && dy > Math.abs(dx) * 1.5) return 'close';
  return Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.5 ? (dx < 0 ? 1 : -1) : null;
}

/** A picture on the stage: its top-left corner (px of the stage) and its scale (1 — a pixel of the picture per px). */
export interface View {
  x: number;
  y: number;
  s: number;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The scale that fits the whole picture into the stage; a small picture is not blown up past its own size. */
export function fitScale(img: Size, stage: Size): number {
  if (img.w <= 0 || img.h <= 0 || stage.w <= 0 || stage.h <= 0) return 1;
  return Math.min(stage.w / img.w, stage.h / img.h, 1);
}

/** How far a picture zooms in: 8 × the fitted size, and at least 4 pixels of the screen per pixel of the picture. */
export function maxScale(fit: number): number {
  return Math.max(fit * 8, 4);
}

/** The picture fitted and centred. */
export function fitView(img: Size, stage: Size): View {
  const s = fitScale(img, stage);
  return { s, x: (stage.w - img.w * s) / 2, y: (stage.h - img.h * s) / 2 };
}

/**
 * Keeps a picture on the stage: along an axis where it is narrower than the stage it is centred, where it is wider its
 * edges never come inside the stage (no empty band beside a zoomed picture).
 */
export function clampView(v: View, img: Size, stage: Size): View {
  const axis = (pos: number, len: number, room: number) => (len <= room ? (room - len) / 2 : clamp(pos, room - len, 0));
  return { s: v.s, x: axis(v.x, img.w * v.s, stage.w), y: axis(v.y, img.h * v.s, stage.h) };
}

/** The picture at scale `s` (within fit…max) with the point (px, py) of the stage over the same spot of the picture. */
export function zoomViewAt(v: View, s: number, px: number, py: number, img: Size, stage: Size): View {
  const fit = fitScale(img, stage);
  const to = clamp(s, fit, maxScale(fit));
  const ix = (px - v.x) / v.s;
  const iy = (py - v.y) / v.s;
  return clampView({ s: to, x: px - ix * to, y: py - iy * to }, img, stage);
}

/** The picture moved by (dx, dy), kept on the stage. */
export function panView(v: View, dx: number, dy: number, img: Size, stage: Size): View {
  return clampView({ s: v.s, x: v.x + dx, y: v.y + dy }, img, stage);
}

/** Zoomed in past the fitted size (a finger then pans the picture instead of turning to the next file). */
export function isZoomed(v: View, img: Size, stage: Size): boolean {
  return v.s > fitScale(img, stage) * 1.01;
}

/**
 * A double tap or a double click: zoomed in — back to the fitted picture; fitted — in to its own pixels (a picture
 * larger than the screen) or 2.5 × (one that fits already), around the point.
 */
export function toggleViewAt(v: View, px: number, py: number, img: Size, stage: Size): View {
  if (isZoomed(v, img, stage)) return fitView(img, stage);
  const fit = fitScale(img, stage);
  const to = fit < 0.75 ? 1 : fit * 2.5;
  return zoomViewAt(v, to, px, py, img, stage);
}

/**
 * A step of the wheel → a factor of the scale: a mouse notch (~100, with Ctrl or without) ≈ ×1.22; a pinch of a touchpad
 * (Ctrl set by the browser, small deltas of pixels) faster per unit. `ctrl` — the event's ctrlKey: a large delta with it is
 * a mouse's notch under Ctrl, not a pinch.
 */
export function wheelFactor(deltaY: number, deltaMode: number, ctrl: boolean): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const k = ctrl && deltaMode === 0 && Math.abs(px) < 40 ? 0.01 : 0.002;
  return Math.exp(-clamp(px, -250, 250) * k);
}

// ---------- a document: a zoom factor of the layout -------------------------------------------------------------

/** The steps of «−» and «+» of a document (and Ctrl + / Ctrl −): as a browser's own zoom. */
export const DOC_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5] as const;
export const DOC_MIN = DOC_STEPS[0];
export const DOC_MAX = DOC_STEPS[DOC_STEPS.length - 1];

/** The next step of a document's zoom up (+1) or down (−1) from `z`. */
export function stepZoom(z: number, dir: 1 | -1, steps: readonly number[] = DOC_STEPS): number {
  if (dir > 0) return steps.find((s) => s > z * 1.001) ?? steps[steps.length - 1];
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i] < z * 0.999) return steps[i];
  return steps[0];
}

/** «125 %» of a zoom factor. */
export function zoomPercent(z: number): number {
  return Math.round(z * 100);
}

/**
 * Where the scroller of a document goes once its content is laid out at a new zoom: the point of the content that
 * was under (fx, fy) of the scroller's box stays under it. `ratio` — new zoom / old zoom; `scroll` — the scroll before.
 */
export function anchoredScroll(scroll: { left: number; top: number }, fx: number, fy: number, ratio: number): { left: number; top: number } {
  return { left: Math.max(0, (scroll.left + fx) * ratio - fx), top: Math.max(0, (scroll.top + fy) * ratio - fy) };
}

/** The distance and the middle of two touches. */
export function pinchOf(a: { x: number; y: number }, b: { x: number; y: number }): { d: number; x: number; y: number } {
  return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
