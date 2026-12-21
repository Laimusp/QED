/**
 * The geometry of the sheet viewer's grid (T-309): where each row and column starts (sums of their sizes, px at
 * 100 %), which of them the screen shows (only those are drawn: a sheet of a hundred thousand rows costs a phone the
 * fifty it sees), how far to scroll so a cell comes into view past the frozen rows and the heads.
 *
 * The canvas, at zoom `z`: the head of the columns (`head` px high) and the frozen rows stick at the top, the numbers of
 * the rows (`side` px wide) and the frozen columns at the left; row `r` starts at `(head + start(r)) · z`, column `c` at
 * `(side + start(c)) · z`.
 */

/** The rows or the columns of a sheet: where each starts, px at 100 %. */
export class Axis {
  private readonly starts: Float64Array;

  constructor(
    readonly count: number,
    size: (i: number) => number,
  ) {
    this.starts = new Float64Array(count + 1);
    let at = 0;
    for (let i = 0; i < count; i++) {
      this.starts[i] = at;
      at += Math.max(0, size(i));
    }
    this.starts[count] = at;
  }

  /** where item `i` starts (`count` — the end of the last) */
  start(i: number): number {
    return this.starts[Math.max(0, Math.min(i, this.count))];
  }

  size(i: number): number {
    return this.start(i + 1) - this.start(i);
  }

  get total(): number {
    return this.starts[this.count];
  }

  /** the item at `pos` (px at 100 %): the last one starting at or before it, within 0 … count − 1 */
  at(pos: number): number {
    let lo = 0;
    let hi = this.count - 1;
    if (hi < 0) return 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/** Items `from` … `to − 1` to draw. */
export interface Span {
  from: number;
  to: number;
}

/** Drawn items come in steps of this many: a scroll of a few px draws nothing anew. */
const STEP = 8;

/**
 * The items of `axis` past the `frozen` ones the screen shows: the scroller at `scroll` px with `view` px of room, the
 * head (or the side) `head` px at 100 %, zoom `z`; `over` items more on each side.
 */
export function visibleSpan(axis: Axis, frozen: number, scroll: number, view: number, head: number, z: number, over: number): Span {
  if (axis.count <= frozen) return { from: frozen, to: frozen };
  const lo = scroll / z + axis.start(frozen);
  const hi = (scroll + view) / z - head;
  const a = Math.max(frozen, axis.at(lo) - over);
  const b = Math.min(axis.count, axis.at(Math.max(lo, hi)) + 1 + over);
  return { from: Math.max(frozen, Math.floor(a / STEP) * STEP), to: Math.min(axis.count, Math.ceil(b / STEP) * STEP) };
}

/**
 * The scroll that brings item `i` into view past the head and the frozen items (unchanged when it is in view already;
 * a frozen item is always in view). `size` — how many items it spans (a merged cell).
 */
export function scrollToShow(axis: Axis, frozen: number, i: number, scroll: number, view: number, head: number, z: number, size = 1): number {
  if (i < frozen) return scroll;
  const top = (head + axis.start(i)) * z;
  const bottom = (head + axis.start(i + size)) * z;
  const shownTop = scroll + (head + axis.start(frozen)) * z;
  const shownBottom = scroll + view;
  if (top < shownTop) return Math.max(0, scroll - (shownTop - top));
  if (bottom > shownBottom) return Math.max(0, Math.min(scroll + (bottom - shownBottom), scroll + (top - shownTop)));
  return scroll;
}

/** Plural words for counts in Russian: 1 ячейка, 2 ячейки, 5 ячеек. */
export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
