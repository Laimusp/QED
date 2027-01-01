/**
 * The arithmetic of the PDF stage (T-309): where its pages stand at a zoom, how dense the canvas of a page may be,
 * which pages the scroller shows, which one is «current» and which ones get a canvas. No DOM here: PdfStage.tsx feeds
 * it numbers.
 *
 * Zoom 1 is «by the width of the screen»: the first page as wide as the scroller (its padding aside), yet never larger
 * than 1.25 × its natural size — on a PC a page 1400 px wide would read as a poster (pdf.js calls this zoom «auto»).
 * The other pages get the first one's scale, but a page wider than the screen at it (a landscape page among portrait
 * ones) is made as wide as the screen: at 100 % every page is seen whole.
 *
 * Zoom `z` is the layout at 1 scaled by `z` as a whole, across and down — the pages, the gaps, the padding, the content's
 * width: `useDocZoom` keeps the point under the finger by scaling its offset in the content by the zoom's change (a fixed
 * gap would move a point on page 80 by 80 gaps × the change; pages centred in a scroller-wide content would slide aside).
 * So the content is as wide as its widest page and its padding, and CSS centres it in a wider scroller. Edges are
 * rounded where they stand, not sizes summed: no page drifts by the rounding of those above it.
 */

/** A page's size in PDF units (1/72 inch), its rotation applied: `page.getViewport({ scale: 1 })`. */
export interface PageSize {
  w: number;
  h: number;
}

/** A page laid out: whole CSS px within the content, and its scale (CSS px per PDF unit — its canvas and text layer). */
export interface PageBox {
  top: number;
  left: number;
  w: number;
  h: number;
  scale: number;
}

/** What the scroll arithmetic needs of a page: where it stands down the content. */
export type Band = Pick<PageBox, 'top' | 'h'>;

export interface DocLayout {
  pages: PageBox[];
  /** the content's size: the widest page and its padding; narrower than the scroller — centred by CSS */
  width: number;
  height: number;
}

/** The room round the pages at zoom 1: `pad` — at the edges of the content, `gap` — between two pages. */
export interface Spacing {
  pad: number;
  gap: number;
}

export const SPACING_DESK: Spacing = { pad: 16, gap: 16 };
/** a phone: the page takes the screen, 8 at its sides */
export const SPACING_TOUCH: Spacing = { pad: 8, gap: 8 };

/** CSS px per PDF unit at a page's natural size: 96 px and 72 points per inch. */
export const CSS_PER_PT = 96 / 72;
/** Zoom 1 never shows a page larger than this × its natural size. */
export const FIT_MAX_NATURAL = 1.25;

/** CSS px per PDF unit at zoom 1: the page `refWidth` (PDF units) as wide as the scroller's room, no larger than 1.25 × natural. */
export function fitScale(refWidth: number, viewWidth: number, pad: number): number {
  const cap = CSS_PER_PT * FIT_MAX_NATURAL;
  if (!(refWidth > 0)) return cap;
  return Math.min(room(viewWidth, pad) / refWidth, cap);
}

/** The zoom at which the page `refWidth` and its padding fill the scroller exactly (more than 1 when zoom 1 stops at the cap). */
export function widthZoom(refWidth: number, viewWidth: number, pad: number): number {
  if (!(refWidth > 0)) return 1;
  const view = Number.isFinite(viewWidth) ? viewWidth : 0;
  return Math.max(1, view) / (refWidth * fitScale(refWidth, viewWidth, pad) + 2 * pad);
}

/** The width a page may take: the scroller's, its padding aside; at least 1 px (a scroller not measured yet). */
function room(viewWidth: number, pad: number): number {
  return Math.max(1, (Number.isFinite(viewWidth) ? viewWidth : 0) - 2 * pad);
}

/** The pages one under another at `zoom`, each centred across the content (`sizes[0]` sets the scale of zoom 1). */
export function layoutPages(sizes: readonly PageSize[], zoom: number, viewWidth: number, sp: Spacing): DocLayout {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  const view = Number.isFinite(viewWidth) && viewWidth > 0 ? Math.floor(viewWidth) : 0;
  const fit = fitScale(sizes.length ? side(sizes[0].w, 612) : 612, view, sp.pad);
  const roomAt1 = room(view, sp.pad);
  const pad = sp.pad * z;
  const gap = sp.gap * z;
  let widest = 0;
  const exact = sizes.map((p) => {
    const w = side(p.w, 612);
    const h = side(p.h, 792);
    const scale = Math.min(fit, roomAt1 / w) * z;
    widest = Math.max(widest, w * scale);
    return { w: w * scale, h: h * scale, scale };
  });
  const across = widest + 2 * pad;
  // the float noise of a scale (374.00000001) is no pixel of its own
  const width = Math.max(1, Math.ceil(across - 1e-6));
  const pages: PageBox[] = [];
  let y = pad;
  for (const e of exact) {
    const top = Math.round(y);
    const w = Math.max(1, Math.round(e.w));
    pages.push({ top, left: Math.round((across - e.w) / 2), w, h: Math.max(1, Math.round(y + e.h) - top), scale: e.scale });
    y += e.h + gap;
  }
  const height = pages.length ? Math.round(y - gap + pad) : Math.round(2 * pad);
  return { pages, width, height };
}

/** A side of a page that is no number (a broken MediaBox) is a Letter page's. */
function side(v: number, letter: number): number {
  return Number.isFinite(v) && v > 0 ? v : letter;
}

/** The first page whose bottom is below `y` (the page at `y` or the next after a gap); `pages.length` — none. */
function firstEndingAfter(pages: readonly Band[], y: number): number {
  let lo = 0;
  let hi = pages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid].top + pages[mid].h > y) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The last page whose top is above `y`; −1 — none. */
function lastStartingBefore(pages: readonly Band[], y: number): number {
  let lo = 0;
  let hi = pages.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid].top < y) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** The pages seen in the window [top, top + height) of the content (indexes, both ends in); null — none (a gap, an empty document). */
export function visibleRange(pages: readonly Band[], top: number, height: number): { first: number; last: number } | null {
  if (!pages.length || !(height > 0)) return null;
  const first = firstEndingAfter(pages, top);
  const last = lastStartingBefore(pages, top + height);
  return first <= last ? { first, last } : null;
}

/**
 * The page the counter «3 / 12» names: the one that takes the most of the window (the upper one of two equal);
 * scrolled to the very end — the last page (a short last page is never «the most» otherwise). An empty window between
 * pages — the page above it.
 */
export function currentPage(pages: readonly Band[], top: number, height: number, contentHeight: number): number {
  if (!pages.length) return 0;
  if (top > 0 && top + height >= contentHeight - 1) return pages.length - 1;
  const r = visibleRange(pages, top, height);
  if (!r) return Math.min(pages.length - 1, Math.max(0, firstEndingAfter(pages, top) - 1));
  let best = r.first;
  let most = -1;
  for (let i = r.first; i <= r.last; i++) {
    const p = pages[i];
    const seen = Math.min(p.top + p.h, top + height) - Math.max(p.top, top);
    // Identical landscape sheets can differ by one rounded pixel. Keep the upper page on a tie.
    if (seen > most + 1) {
      most = seen;
      best = i;
    }
  }
  return best;
}

/** The scroll that puts the top of page `i` at the top of the window, half a gap of the dark background above it. */
export function scrollToPage(layout: DocLayout, i: number): number {
  const k = Math.min(layout.pages.length - 1, Math.max(0, i));
  const p = layout.pages[k];
  if (!p) return 0;
  const above = k > 0 ? p.top - (layout.pages[k - 1].top + layout.pages[k - 1].h) : p.top;
  return Math.max(0, p.top - Math.ceil(above / 2));
}

/** Where the window's top is: a page and a share of its height (negative — in the room above it). */
export interface ScrollAnchor {
  page: number;
  frac: number;
}

export function anchorAt(pages: readonly Band[], top: number): ScrollAnchor | null {
  if (!pages.length) return null;
  const i = Math.min(pages.length - 1, firstEndingAfter(pages, top));
  const p = pages[i];
  return { page: i, frac: (top - p.top) / p.h };
}

/** The scroll that brings the anchor back to the top of the window after the pages were laid out anew. */
export function scrollForAnchor(pages: readonly Band[], a: ScrollAnchor): number {
  const p = pages[Math.min(pages.length - 1, Math.max(0, a.page))];
  return p ? Math.max(0, Math.round(p.top + a.frac * p.h)) : 0;
}

// ---------- canvases: which pages get one, how dense ----------------------------------------------------------------

/** A canvas's ceiling: its pixels and its side. iOS Safari draws nothing past 16.7 M pixels and caps all canvases of a page together. */
export interface CanvasLimits {
  pixels: number;
  side: number;
}

/** A phone or a tablet: 5 MP a page (pdf.js's own ceiling for iOS and Android) — a few pages drawn stay in its memory. */
export const CANVAS_TOUCH: CanvasLimits = { pixels: 5_242_880, side: 8192 };
/** A PC: 16.7 MP, the ceiling of Safari on a Mac too. */
export const CANVAS_DESK: CanvasLimits = { pixels: 16_777_216, side: 16_384 };

/** Pixels of the canvas per CSS px of a page `w × h`: the screen's own (`dpr`), less where the canvas would pass its ceiling. */
export function canvasDensity(w: number, h: number, dpr: number, lim: CanvasLimits): number {
  const want = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  if (!(w > 0) || !(h > 0)) return want;
  return Math.min(want, Math.sqrt(lim.pixels / (w * h)), lim.side / w, lim.side / h);
}

/** The canvas of a page `w × h` at `density`: whole pixels, at least one, never past the ceiling the density was chosen for. */
export function canvasSize(w: number, h: number, density: number): { cw: number; ch: number } {
  return { cw: Math.max(1, Math.floor(w * density)), ch: Math.max(1, Math.floor(h * density)) };
}

/** Pages drawn beside the seen ones, each way: scrolling on shows a page already drawn. */
export const DRAW_AROUND = 1;
/** A drawn page keeps its canvas this far from the seen ones; farther it is freed (a phone's memory). */
export const KEEP_AROUND = 3;
/** Pages in the DOM (white sheets, their text for Ctrl+F) this far from the seen ones… */
export const MOUNT_AROUND = 6;
/** …or all of them, the document being this short: Ctrl+F of the browser finds a word on any page. */
export const MOUNT_ALL_MAX = 60;

/** The order pages are drawn in: the seen ones top down, then the ones beside them, nearest first, below before above. */
export function drawOrder(first: number, last: number, count: number, around = DRAW_AROUND): number[] {
  if (count <= 0) return [];
  const lo = Math.max(0, Math.min(first, count - 1));
  const hi = Math.max(lo, Math.min(last, count - 1));
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  for (let k = 1; k <= around; k++) {
    if (hi + k < count) out.push(hi + k);
    if (lo - k >= 0) out.push(lo - k);
  }
  return out;
}

/** The pages in the DOM: all of a short document, else the seen ones and `MOUNT_AROUND` each way. */
export function mountRange(first: number, last: number, count: number): { lo: number; hi: number } {
  if (count <= 0) return { lo: 0, hi: -1 };
  if (count <= MOUNT_ALL_MAX) return { lo: 0, hi: count - 1 };
  return { lo: Math.max(0, first - MOUNT_AROUND), hi: Math.min(count - 1, last + MOUNT_AROUND) };
}

/** Whether page `i` keeps its canvas while `first…last` are seen. */
export function keepsCanvas(i: number, first: number, last: number): boolean {
  return i >= first - KEEP_AROUND && i <= last + KEEP_AROUND;
}

/** All the canvases held stay within this many × a canvas's cap (a phone at 500 %: the drawn ones only, no spare). */
export const CANVAS_BUDGET = 4;

/** The canvases to free over the budget of pixels: the farthest from the seen pages first, never one drawn now. */
export function overBudget(held: readonly { i: number; px: number }[], first: number, last: number, budget: number): number[] {
  let total = held.reduce((sum, h) => sum + h.px, 0);
  const away = (i: number) => (i < first ? first - i : i > last ? i - last : 0);
  const out: number[] = [];
  for (const h of [...held].sort((a, b) => away(b.i) - away(a.i))) {
    if (total <= budget || away(h.i) <= DRAW_AROUND) break;
    out.push(h.i);
    total -= h.px;
  }
  return out;
}

/** The number typed in «стр. [ ] / 12»: a page 1…count, or null (empty, not a number, past the end). */
export function parsePageInput(text: string, count: number): number | null {
  const t = text.trim();
  if (!/^\d{1,7}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= count ? n : null;
}

/** Sizes already include the rotation in the file, only the user's quarter-turns remain. */
export function rotateSizes(sizes: PageSize[], degrees: number): PageSize[] {
  return degrees % 180 ? sizes.map(({ w, h }) => ({ w: h, h: w })) : sizes;
}

export function savedAnchor(raw: string | null, count: number): ScrollAnchor | null {
  if (!raw) return null;
  try {
    const { page, frac } = JSON.parse(raw);
    return Number.isInteger(page) && page >= 0 && page < count && Number.isFinite(frac) && Math.abs(frac) <= 1
      ? { page, frac } : null;
  } catch {
    return null;
  }
}
