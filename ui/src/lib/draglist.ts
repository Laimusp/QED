/**
 * Pure geometry and auto-scroll helpers for pointer drag reordering of variable-height rows (T-324):
 * shared by PC `SessionList` and phone `SessionPicker`.
 */

export interface RowRect {
  /** row top in scrollable container content coordinates (`rect.top - box.top + box.scrollTop`) */
  top: number;
  /** row height (`offsetHeight` / `rect.height`) */
  height: number;
}

/** Pointer movement (px) before a drag activates; less counts as a click/tap. */
export const DRAG_THRESHOLD = 4;
/** Soft resistance past the ends of a constrained group (matches `ProjectMenu.tsx`). */
export const RUBBER = 0.25;
export const RUBBER_MAX = 12;
/** Edge zone (px) inside a scrollable list that triggers auto-scroll while dragging. */
export const AUTO_SCROLL_EDGE = 44;
/** Peak auto-scroll speed (px per 60fps frame) right at the container edge. */
export const AUTO_SCROLL_MAX_PX = 10;

/** Measures vertical layout gap between consecutive rows (falls back to `fallback` for 0–1 rows). */
export function measureGap(rects: readonly RowRect[], fallback = 2): number {
  if (rects.length < 2) return fallback;
  const g = rects[1].top - (rects[0].top + rects[0].height);
  return Number.isFinite(g) && g >= 0 ? g : fallback;
}

/** Measures `elements` in content coordinates of scrollable `container` (must be called before drag transforms). */
export function measureRows(elements: readonly HTMLElement[], container: HTMLElement): { rects: RowRect[]; gap: number } {
  const base = container.getBoundingClientRect().top - container.scrollTop;
  const rects: RowRect[] = elements.map((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top - base, height: r.height };
  });
  return { rects, gap: measureGap(rects) };
}

/**
 * Exact `translateY` needed to place row `from` into slot `to` inside a variable-height list:
 * equals the negative sum of heights+gaps of rows passed moving up, or positive sum moving down.
 */
export function targetDy(rects: readonly RowRect[], gap: number, from: number, to: number): number {
  if (from === to || !rects.length) return 0;
  let dy = 0;
  if (to > from) {
    for (let i = from + 1; i <= to; i++) dy += rects[i].height + gap;
  } else {
    for (let i = to; i < from; i++) dy -= rects[i].height + gap;
  }
  return dy;
}

/** Exact `[min, max]` `translateY` bounds keeping row `from` inside its group. */
export function groupDragBounds(rects: readonly RowRect[], gap: number, from: number): { min: number; max: number } {
  if (rects.length <= 1) return { min: 0, max: 0 };
  return {
    min: targetDy(rects, gap, from, 0),
    max: targetDy(rects, gap, from, rects.length - 1),
  };
}

/** Applies soft rubber-band resistance beyond `[min, max]`. */
export function rubberClamp(raw: number, min: number, max: number, factor = RUBBER, limit = RUBBER_MAX): number {
  if (raw < min) return min - Math.min(limit, (min - raw) * factor);
  if (raw > max) return max + Math.min(limit, (raw - max) * factor);
  return raw;
}

/**
 * Target slot index (`0 .. rects.length - 1`) for row `from` whose visual vertical center is `dragMid`
 * (in the same content coordinate space as `rects`). Uses fixed original midpoints — monotonic and jitter-free.
 */
export function slotInGroup(rects: readonly RowRect[], from: number, dragMid: number): number {
  const n = rects.length;
  if (n <= 1) return 0;
  const startMid = rects[from].top + rects[from].height / 2;
  let to = from;
  if (dragMid < startMid) {
    for (let i = from - 1; i >= 0; i--) {
      if (dragMid < rects[i].top + rects[i].height / 2) to = i;
      else break;
    }
  } else if (dragMid > startMid) {
    for (let i = from + 1; i < n; i++) {
      if (dragMid > rects[i].top + rects[i].height / 2) to = i;
      else break;
    }
  }
  return to;
}

/**
 * Visual `translateY` shift for neighbor row `index` (`index !== from`) when row `from` moves to slot `to`:
 * rows passed on the way down shift up by `-(height + gap)`, rows passed on the way up shift down by `+(height + gap)`.
 */
export function neighborShift(rects: readonly RowRect[], gap: number, from: number, to: number, index: number): number {
  if (index === from || from === to || !rects[from]) return 0;
  const step = rects[from].height + gap;
  if (from < index && index <= to) return -step;
  if (to <= index && index < from) return step;
  return 0;
}

/**
 * Insertion index (`0 .. rects.length`) when dropping a foreign row at vertical coordinate `y`
 * over another group's rows: compares `y` against each row's midpoint.
 */
export function insertSlot(rects: readonly RowRect[], y: number): number {
  for (let i = 0; i < rects.length; i++) {
    if (y < rects[i].top + rects[i].height / 2) return i;
  }
  return rects.length;
}

/**
 * Content-Y coordinate for the horizontal insertion line (and settling target) at slot `index` (`0 .. rects.length`)
 * inside a target group. Returns `null` when the group has no rows.
 */
export function insertLineY(rects: readonly RowRect[], gap: number, index: number): number | null {
  if (!rects.length) return null;
  if (index <= 0) return rects[0].top;
  if (index >= rects.length) {
    const last = rects[rects.length - 1];
    return last.top + last.height;
  }
  const prev = rects[index - 1];
  const next = rects[index];
  return (prev.top + prev.height + next.top) / 2;
}

/**
 * Resolves which group index (`0 .. groups.length - 1`) contains `y` (in the same coordinate space as `groups`),
 * bridging small inter-group gaps (`<= maxGap`) and the top padding above the first group (`topPadding`) so
 * cross-group dragging never flickers in seams between groups or at the top edge of the list. Returns `-1` outside.
 */
export function groupAtY(groups: readonly RowRect[], y: number, topPadding = 0, maxGap = 12): number {
  if (!groups.length) return -1;
  if (y < groups[0].top) return y >= groups[0].top - topPadding ? 0 : -1;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (y <= g.top + g.height) return i;
    const next = groups[i + 1];
    if (next && y < next.top) {
      if (next.top - (g.top + g.height) > maxGap) return -1;
      const mid = (g.top + g.height + next.top) / 2;
      return y < mid ? i : i + 1;
    }
  }
  return -1;
}

/**
 * Auto-scroll delta (px per normalized 60fps frame) for pointer at `clientY` against a scrollable container's
 * viewport `[boxTop, boxBottom]`. Returns 0 outside the edge zones.
 */
export function autoScrollDelta(
  clientY: number,
  boxTop: number,
  boxBottom: number,
  edge = AUTO_SCROLL_EDGE,
  maxPx = AUTO_SCROLL_MAX_PX,
): number {
  if (boxBottom - boxTop <= 0 || edge <= 0) return 0;
  const fromTop = clientY - boxTop;
  if (fromTop < edge) {
    const ratio = Math.min(1, Math.max(0, (edge - fromTop) / edge));
    return -Math.max(1, Math.round(ratio * ratio * maxPx));
  }
  const fromBottom = boxBottom - clientY;
  if (fromBottom < edge) {
    const ratio = Math.min(1, Math.max(0, (edge - fromBottom) / edge));
    return Math.max(1, Math.round(ratio * ratio * maxPx));
  }
  return 0;
}
