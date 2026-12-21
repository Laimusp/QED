/**
 * A finger swipes the phone's board from column to column (ui/design/phone.md §«Вёрстка телефона»): which way it goes, how far the columns
 * follow it, where they settle. Pure functions — the hook (components/useBoardSwipe.ts) feeds them pointer events.
 *
 * The browser picks the axis first. The board allows only vertical panning (`touch-action: pan-y pinch-zoom`): a
 * gesture whose first movement is more vertical than horizontal scrolls the column — the browser takes it and cancels
 * the pointer, so a scroll never switches a column; a more horizontal one scrolls nothing and is the board's. The same
 * rule decides here, so the two never disagree on a gesture that is clearly one or the other. A sideways one the board
 * also takes from the browser (`claimsMove`): otherwise its fling would eat the next tap.
 */

/** Movement (px) after which a press is a swipe or a scroll; under it — a tap (Chrome's touch slop is 8 dp). */
export const SWIPE_SLOP = 10;
/** A flick switches the column from this speed (px/ms)… */
export const FLICK_SPEED = 0.3;
/** …if the finger went at least this far (px) its way. */
export const FLICK_MIN = 24;
/** A slow drag switches past this share of the board's width. */
export const DRAG_SHARE = 1 / 3;
/** Past the first or the last column the strip follows the finger at this rate: there is nothing more that way. */
export const EDGE_RESIST = 0.3;
/** The speed of the release is the speed over this last stretch of movement (ms). */
export const SPEED_WINDOW_MS = 100;

/** Before the axis is told, a sideways move is the board's from this far (dp) — well under Chrome's touch slop (8 dp). */
export const CLAIM_FROM = 2;

/** `x` — the board's swipe, `y` — the browser's scroll, null — the finger has not moved enough to tell. */
export type SwipeAxis = 'x' | 'y' | null;

export function swipeAxis(dx: number, dy: number): SwipeAxis {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < SWIPE_SLOP) return null;
  // strictly more horizontal: an even diagonal is a scroll for the browser too
  return ax > ay ? 'x' : 'y';
}

/**
 * Whether the board takes a touchmove from the browser (`preventDefault`); `dx`, `dy` — from the press, in dp.
 *
 * A sideways gesture the browser took for its own ends in an invisible fling: `pan-y` drops its scrolling, but the fling
 * runs on for a second or two, and a tap meanwhile only stops it — no click, the first tap after a swipe did nothing.
 * The browser builds no gesture, and so no fling, when the move where it would begin one is taken; and once it has
 * begun, it no longer lets the page take the moves. That move comes at Chrome's touch slop (8 dp), before the board
 * tells the axis (SWIPE_SLOP), so until then every move that has gone more sideways than up or down is taken. On that
 * move the browser decides the same way (more horizontal — `pan-y` scrolls nothing), so a scroll is never taken; a move
 * under its slop builds nothing, and a tap stays a tap.
 */
export function claimsMove(axis: SwipeAxis, dx: number, dy: number): boolean {
  if (axis) return axis === 'x';
  const ax = Math.abs(dx);
  return ax > Math.abs(dy) && ax >= CLAIM_FROM;
}

/**
 * Where the strip stands, in columns (1.5 — halfway from the second to the third), when the finger moved `dx` px since
 * the swipe began with the strip at `base`, over a board `width` wide. Past the first or the last of `count` columns
 * it follows at EDGE_RESIST.
 */
export function swipePos(base: number, dx: number, width: number, count: number): number {
  const pos = width > 0 ? base - dx / width : base;
  const last = count - 1;
  if (pos < 0) return pos * EDGE_RESIST;
  if (pos > last) return last + (pos - last) * EDGE_RESIST;
  return pos;
}

/** A point of the finger's way: time (ms), x (px). */
export type SwipeSample = readonly [t: number, x: number];

/** Speed (px/ms, signed like x) over the last SPEED_WINDOW_MS of `samples` (in time order); a finger that stood still before letting go — 0. */
export function swipeSpeed(samples: readonly SwipeSample[]): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  let first = last;
  for (let i = samples.length - 2; i >= 0 && last[0] - samples[i][0] <= SPEED_WINDOW_MS; i--) first = samples[i];
  const dt = last[0] - first[0];
  return dt > 0 ? (last[1] - first[1]) / dt : 0;
}

/**
 * The column the board settles on when the finger lets go: it moved `dx` (px) from the press, at `speed` (px/ms), over
 * a board `width` wide, from column `index` of `count`. Left (dx < 0) is the next column. A flick goes its way — or
 * back to where it started when it flicks against the drag (the person changed their mind); a slow drag switches past
 * DRAG_SHARE of the width. Never past the first or the last column.
 */
export function swipeTarget(index: number, count: number, dx: number, speed: number, width: number): number {
  let step = 0;
  if (Math.abs(speed) >= FLICK_SPEED && Math.abs(dx) >= FLICK_MIN) step = Math.sign(speed) === Math.sign(dx) ? -Math.sign(dx) : 0;
  else if (width > 0 && Math.abs(dx) >= width * DRAG_SHARE) step = -Math.sign(dx);
  return Math.min(count - 1, Math.max(0, index + step));
}

/**
 * A swipe between the sessions of the phone's open terminal (components/useDockSwipe.ts, T-122) is held to more than a
 * column's: a terminal is scrolled up and down all the time, and a session switched by a stray flick loses the place.
 * It starts anywhere but the screen's side edges, where Android's back gesture lives (the owner goes back by that
 * gesture: a swipe from the very edge would be both); it switches past a third of the width, or flung at least
 * DOCK_FLICK_MIN px at DOCK_FLICK_SPEED; and only on a way that went clearly sideways — up or down at most one part to
 * DOCK_SLANT parts across.
 */
export const DOCK_EDGE = 32;
export const DOCK_FLICK_MIN = 64;
export const DOCK_FLICK_SPEED = 0.4;
export const DOCK_SLANT = 1.5;

/** A press `x` px from the left of a screen `width` wide lies on a side edge (DOCK_EDGE): the system's, not the swipe's. */
export function atSideEdge(x: number, width: number): boolean {
  return x < DOCK_EDGE || x > width - DOCK_EDGE;
}

/**
 * The session the open terminal goes to when the finger lets go: it moved `dx`, `dy` (px) from the press, at `speed`
 * (px/ms, along x), over a screen `width` wide, from tab `index` of `count`. Left (dx < 0) is the next tab. A way too
 * steep (DOCK_SLANT) stays; otherwise as `swipeTarget`, with the flick held to DOCK_FLICK_MIN and DOCK_FLICK_SPEED.
 */
export function dockSwipeTarget(index: number, count: number, dx: number, dy: number, speed: number, width: number): number {
  if (Math.abs(dy) * DOCK_SLANT > Math.abs(dx)) return index;
  let step = 0;
  if (Math.abs(speed) >= DOCK_FLICK_SPEED && Math.abs(dx) >= DOCK_FLICK_MIN) step = Math.sign(speed) === Math.sign(dx) ? -Math.sign(dx) : 0;
  else if (width > 0 && Math.abs(dx) >= width * DRAG_SHARE) step = -Math.sign(dx);
  return Math.min(count - 1, Math.max(0, index + step));
}
