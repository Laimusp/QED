/**
 * The pages of the PDF stage (T-309) as pdf.js draws them: React lays out a white sheet per page (`PdfStage.tsx`, its
 * size from `pdflayout.ts`), this puts into a sheet its canvas, its text layer and its links — imperatively, outside
 * React's render: a canvas is drawn over many frames and must outlive a re-render.
 *
 * - One canvas is drawn at a time: the seen pages top down, then one beside them each way (`drawOrder`). A page whose
 *   canvas is of another size than its sheet now needs (a new zoom, a new width) is drawn anew on a canvas of its own
 *   while the old one, stretched by CSS, stays in its place — the new one takes its place only when it is whole.
 * - A canvas never passes the ceiling of pixels (`canvasDensity`): at a big zoom it is drawn less dense.
 * - Pages farther than `KEEP_AROUND` from the seen ones give their canvas back (`width = 0` — Safari frees its memory
 *   only so), and so do the farthest ones while all the canvases held pass `CANVAS_BUDGET` × the ceiling (a big zoom on
 *   a phone); a sheet that leaves the DOM gives back everything.
 * - The text layer (pdf.js `TextLayer`: transparent text over the picture — selection, copying, Ctrl+F) and the links
 *   of a page come after its first canvas; when the drawing is idle, the other pages in the DOM get their text too.
 *   They are laid out in % of the sheet and in its `--total-scale-factor`: a new zoom moves them with no new work.
 * - The real size of each page: from the page itself once pdf.js has it (the first page's size stands in until then).
 */
import { markText, selectMatch } from './documentText';
import type { Hit } from './pdfsearch';
import { TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  CANVAS_BUDGET,
  DRAW_AROUND,
  canvasDensity,
  canvasSize,
  drawOrder,
  keepsCanvas,
  mountRange,
  overBudget,
  type CanvasLimits,
  type DocLayout,
  type PageSize,
} from './pdflayout';

/** What the stage shows now: the layout, the seen pages, the screen's density. */
export interface PagesView {
  layout: DocLayout;
  first: number;
  last: number;
  dpr: number;
  rotation: number;
}

export interface PagesHooks {
  /** the sizes of the pages changed (a page is not as the first one): the whole new list */
  onSizes(sizes: PageSize[]): void;
  /** a link inside the document: to page `i` */
  onGoTo(i: number, xy?: { x: number; y: number }): void;
}

/** The text layer of a sheet: none yet, being built, there, failed (not tried again on this sheet). */
type TextState = 'none' | 'building' | 'done' | 'failed';

interface Slot {
  /** the page's sheet in the DOM; null — not mounted */
  el: HTMLElement | null;
  canvas: HTMLCanvasElement | null;
  /** the canvas's pixels («900x1164») */
  drawn: string | null;
  /** the size a drawing failed at: not tried again until the size changes */
  failed: string | null;
  text: TextLayer | null;
  textDiv: HTMLElement | null;
  textState: TextState;
  links: HTMLElement | null;
  note: HTMLElement | null;
}

/** Sizes of pages are learnt for this many pages at most (a document of more keeps the first page's size for the rest until shown). */
const SIZE_SCAN_MAX = 2000;

const emptySlot = (): Slot => ({ el: null, canvas: null, drawn: null, failed: null, text: null, textDiv: null, textState: 'none', links: null, note: null });

function dropCanvas(c: HTMLCanvasElement): void {
  c.remove();
  // Safari keeps a detached canvas's memory until its size is 0
  c.width = 0;
  c.height = 0;
}

function isCancel(e: unknown): boolean {
  const name = typeof e === 'object' && e !== null ? (e as { name?: unknown }).name : undefined;
  return name === 'RenderingCancelledException' || name === 'AbortException';
}

/** A URL a link of a PDF may open: the web, mail, a phone number (pdf.js has checked it already). */
const SAFE_URL_RE = /^(?:https?:|mailto:|tel:)/i;

export class PdfPages {
  readonly pdf: PDFDocumentProxy;
  private search = '';
  private hit: Hit | null = null;
  private pending = false;
  private marked = new Map<number, HTMLElement[][]>();
  private readonly limits: CanvasLimits;
  private readonly hooks: PagesHooks;
  private readonly slots: Slot[];
  private readonly proxies = new Map<number, Promise<PDFPageProxy>>();
  private readonly refs = new Map<number, (el: HTMLDivElement | null) => void>();
  private sizes: PageSize[];
  /** `sizes` was given to React (`pageSizes`, `onSizes`): a change copies it first */
  private handed = true;
  private readonly known: boolean[];
  private view: PagesView | null = null;
  private drawing: { i: number; key: string; task: RenderTask | null } | null = null;
  private texting = false;
  private sizing = false;
  private frame = 0;
  private sizesTimer: ReturnType<typeof setTimeout> | null = null;
  private selecting: Element | null = null;
  private dead = false;

  constructor(pdf: PDFDocumentProxy, first: PDFPageProxy, limits: CanvasLimits, hooks: PagesHooks) {
    this.pdf = pdf;
    this.limits = limits;
    this.hooks = hooks;
    const n = pdf.numPages;
    this.slots = Array.from({ length: n }, emptySlot);
    const vp = first.getViewport({ scale: 1 });
    this.sizes = Array.from({ length: n }, () => ({ w: vp.width, h: vp.height }));
    this.known = Array.from({ length: n }, (_, i) => i === 0);
    this.proxies.set(0, Promise.resolve(first));
    document.addEventListener('pointerdown', this.onDown, true);
    document.addEventListener('pointerup', this.onUp, true);
    document.addEventListener('pointercancel', this.onUp, true);
  }

  get count(): number {
    return this.slots.length;
  }

  /** The sizes known now (the first page's for the pages not fetched yet). */
  get pageSizes(): PageSize[] {
    return this.sizes;
  }

  /** The ref of page `i`'s sheet: the same function every render (React calls a new one with null and the element again). */
  ref(i: number): (el: HTMLDivElement | null) => void {
    let r = this.refs.get(i);
    if (!r) {
      r = (el) => this.attach(i, el);
      this.refs.set(i, r);
    }
    return r;
  }

  /** The page stream uses exactly the normalization of TextLayer below. */
  async textAt(i: number, signal: AbortSignal) {
    const page = await this.page(i);
    if (this.dead || signal.aborted) return '';
    const content = await page.getTextContent({ disableNormalization: true });
    if (this.dead || signal.aborted) return '';
    return content.items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
  }

  find(query: string, hit: Hit | null) {
    const changed = query !== this.search;
    this.search = query;
    this.hit = hit;
    this.pending = !!hit;
    if (changed) {
      this.slots.forEach((s, i) => { if (s.textState === 'done') this.highlight(i); });
    } else {
      for (const [i, groups] of this.marked) this.select(i, groups);
    }
    if (this.pending && hit) this.hooks.onGoTo(hit.page);
  }

  private highlight(i: number) {
    const layer = this.slots[i].textDiv;
    if (!layer) return;
    const groups = markText(layer, this.search);
    this.marked.set(i, groups);
    this.select(i, groups);
  }

  private select(i: number, groups: HTMLElement[][]) {
    const current = this.hit?.page === i;
    selectMatch(groups, current ? this.hit!.index : -1, this.pending && current);
    if (current && groups[this.hit!.index]) this.pending = false;
  }

  setView(v: PagesView): void {
    this.view = v;
    this.schedule();
  }

  destroy(): void {
    this.dead = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    if (this.sizesTimer) clearTimeout(this.sizesTimer);
    this.drawing?.task?.cancel();
    for (let i = 0; i < this.slots.length; i++) this.release(this.slots[i]);
    document.removeEventListener('pointerdown', this.onDown, true);
    document.removeEventListener('pointerup', this.onUp, true);
    document.removeEventListener('pointercancel', this.onUp, true);
    // the measuring canvases of the text layers (pdf.js's own, in <body>) once no layer is being built
    TextLayer.cleanup();
  }

  private attach(i: number, el: HTMLDivElement | null): void {
    const s = this.slots[i];
    if (!s || s.el === el) return;
    this.release(s);
    this.marked.delete(i);
    if (this.drawing?.i === i) this.drawing.task?.cancel();
    s.el = el;
    this.schedule();
  }

  /** Everything a sheet holds goes: the canvas, the text, the links, the note. */
  private release(s: Slot): void {
    if (s.canvas) dropCanvas(s.canvas);
    s.canvas = null;
    s.drawn = null;
    s.failed = null;
    s.text?.cancel();
    s.textDiv?.remove();
    s.text = null;
    s.textDiv = null;
    s.textState = 'none';
    s.links?.remove();
    s.links = null;
    s.note?.remove();
    s.note = null;
  }

  private schedule(): void {
    if (this.frame || this.dead) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.pump();
    });
  }

  /** The canvas page `i` needs now: its pixels as «900x1164». */
  private keyFor(i: number, v: PagesView): string {
    const b = v.layout.pages[i];
    if (!b) return '';
    const { cw, ch } = canvasSize(b.w, b.h, canvasDensity(b.w, b.h, v.dpr, this.limits));
    return `${cw}x${ch}x${v.rotation}`;
  }

  private wanted(i: number, v: PagesView): boolean {
    return i >= v.first - DRAW_AROUND && i <= v.last + DRAW_AROUND;
  }

  private pump(): void {
    const v = this.view;
    if (!v || this.dead) return;
    const n = this.slots.length;
    const held: { i: number; px: number }[] = [];
    for (let i = 0; i < n; i++) {
      const s = this.slots[i];
      if (!s.canvas) continue;
      if (keepsCanvas(i, v.first, v.last)) held.push({ i, px: s.canvas.width * s.canvas.height });
      else this.free(i);
    }
    for (const i of overBudget(held, v.first, v.last, CANVAS_BUDGET * this.limits.pixels)) this.free(i);
    const d = this.drawing;
    if (d) {
      // a drawing nobody needs any more (scrolled away, a new zoom) stops; its end schedules the next one
      if (d.task && (!this.wanted(d.i, v) || this.keyFor(d.i, v) !== d.key)) d.task.cancel();
      return;
    }
    for (const i of drawOrder(v.first, v.last, n)) {
      const s = this.slots[i];
      if (!s.el) continue;
      const key = this.keyFor(i, v);
      if (!key || s.drawn === key || s.failed === key) continue;
      void this.draw(i, key);
      return;
    }
    this.idle(v);
  }

  /** Frees the canvas of page `i` and pdf.js's own memory of it (its drawing commands, its pictures); its text layer stays. */
  private free(i: number): void {
    const s = this.slots[i];
    if (s.canvas) dropCanvas(s.canvas);
    s.canvas = null;
    s.drawn = null;
    void this.proxies.get(i)?.then((p) => p.cleanup(), () => {});
  }

  /** The drawing is idle: the text of one more page in the DOM, nearest to the seen ones first; the sizes of all pages. */
  private idle(v: PagesView): void {
    if (!this.texting) {
      const { lo, hi } = mountRange(v.first, v.last, this.slots.length);
      const mid = (v.first + v.last) / 2;
      let best = -1;
      for (let i = lo; i <= hi; i++) {
        const s = this.slots[i];
        if (s?.el && s.textState === 'none' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
      }
      if (best >= 0) {
        this.texting = true;
        void this.ensureText(best).finally(() => {
          this.texting = false;
          this.schedule();
        });
      }
    }
    if (!this.sizing) void this.learnSizes();
  }

  private page(i: number): Promise<PDFPageProxy> {
    let p = this.proxies.get(i);
    if (!p) {
      p = this.pdf.getPage(i + 1).then((pg) => {
        this.noteSize(i, pg);
        return pg;
      });
      // a page that did not come is asked for again next time
      p.catch(() => this.proxies.delete(i));
      this.proxies.set(i, p);
    }
    return p;
  }

  private noteSize(i: number, pg: PDFPageProxy): void {
    if (this.dead) return;
    this.known[i] = true;
    const vp = pg.getViewport({ scale: 1 });
    const was = this.sizes[i];
    if (Math.abs(was.w - vp.width) < 0.5 && Math.abs(was.h - vp.height) < 0.5) return;
    // the list React holds is never changed under it: a copy once per new layout
    if (this.handed) {
      this.sizes = this.sizes.slice();
      this.handed = false;
    }
    this.sizes[i] = { w: vp.width, h: vp.height };
    // many pages learnt in a row make one new layout, not one each
    this.sizesTimer ??= setTimeout(() => {
      this.sizesTimer = null;
      if (this.dead) return;
      this.handed = true;
      this.hooks.onSizes(this.sizes);
    }, 80);
  }

  /** The sizes of all pages, one after another (a page's dictionary is small; with `Range` it is a request or none). */
  private async learnSizes(): Promise<void> {
    this.sizing = true;
    const n = Math.min(this.slots.length, SIZE_SCAN_MAX);
    for (let i = 1; i < n && !this.dead; i++) {
      if (this.known[i]) continue;
      try {
        await this.page(i);
      } catch {
        this.known[i] = true; // a broken page keeps the first page's size
      }
    }
  }

  private async draw(i: number, key: string): Promise<void> {
    const s = this.slots[i];
    const el = s.el;
    const d: { i: number; key: string; task: RenderTask | null } = { i, key, task: null };
    this.drawing = d;
    let canvas: HTMLCanvasElement | null = null;
    try {
      const page = await this.page(i);
      const v = this.view;
      if (this.dead || !el || s.el !== el || !v || !this.wanted(i, v) || this.keyFor(i, v) !== key) return;
      const [cw, ch] = key.split('x').map(Number);
      const vp = page.getViewport({ scale: v.layout.pages[i].scale, rotation: page.rotate + v.rotation });
      canvas = document.createElement('canvas');
      canvas.className = 'pdf-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.width = cw;
      canvas.height = ch;
      d.task = page.render({ canvas, viewport: vp, transform: [cw / vp.width, 0, 0, ch / vp.height, 0, 0], background: '#ffffff' });
      await d.task.promise;
      if (this.dead || s.el !== el) return;
      // the whole new picture over the old one in one step: no frame of a blank or half-drawn page
      el.insertBefore(canvas, el.firstChild);
      if (s.canvas) dropCanvas(s.canvas);
      s.canvas = canvas;
      canvas = null;
      s.drawn = key;
      s.failed = null;
      s.note?.remove();
      s.note = null;
      if (s.textState === 'none') void this.ensureText(i);
    } catch (e) {
      if (!isCancel(e) && !this.dead && el && s.el === el) {
        s.failed = key;
        if (!s.canvas) this.showNote(s, 'Страница не нарисовалась');
      }
    } finally {
      if (canvas) dropCanvas(canvas);
      if (this.drawing === d) this.drawing = null;
      this.schedule();
    }
  }

  private showNote(s: Slot, text: string): void {
    if (!s.el || s.note) return;
    const note = document.createElement('div');
    note.className = 'pdf-page-note';
    note.textContent = text;
    s.el.append(note);
    s.note = note;
  }

  /** The text layer and the links of page `i` (once per sheet). */
  private async ensureText(i: number): Promise<void> {
    const s = this.slots[i];
    const el = s.el;
    if (!el || s.textState !== 'none') return;
    s.textState = 'building';
    try {
      const page = await this.page(i);
      const v = this.view;
      if (this.dead || s.el !== el || !v) return;
      const div = document.createElement('div');
      div.className = 'textLayer';
      const layer = new TextLayer({
        textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
        container: div,
        viewport: page.getViewport({ scale: v.layout.pages[i].scale, rotation: page.rotate + v.rotation }),
      });
      s.text = layer;
      s.textDiv = div;
      el.append(div);
      await layer.render();
      if (this.dead || s.el !== el) return;
      // the end of the text: while a selection is dragged it covers the empty part of the page (`.selecting`), so the
      // selection does not jump to the start of the layer
      const end = document.createElement('div');
      end.className = 'endOfContent';
      div.append(end);
      s.text = null;
      s.textState = 'done';
      if (this.search) this.highlight(i);
      await this.addLinks(s, el, page);
    } catch (e) {
      if (!this.dead && s.el === el) s.textState = isCancel(e) ? 'none' : 'failed';
    }
  }

  /** The links of a page: a web address opens in a new tab, a place in the document scrolls to its page. */
  private async addLinks(s: Slot, el: HTMLElement, page: PDFPageProxy): Promise<void> {
    const annots = await page.getAnnotations({ intent: 'display' });
    if (this.dead || s.el !== el) return;
    const vp = page.getViewport({ scale: 1, rotation: page.rotate + (this.view?.rotation ?? 0) });
    let box: HTMLElement | null = null;
    for (const a of annots as Array<{ subtype?: unknown; rect?: unknown; url?: unknown; dest?: unknown }>) {
      if (a.subtype !== 'Link' || !Array.isArray(a.rect) || a.rect.length !== 4) continue;
      const url = typeof a.url === 'string' && SAFE_URL_RE.test(a.url) ? a.url : null;
      const dest = typeof a.dest === 'string' || Array.isArray(a.dest) ? a.dest : null;
      if (!url && !dest) continue;
      const [r0, r1, r2, r3] = a.rect as number[];
      const [x1, y1] = vp.convertToViewportPoint(r0, r1) as [number, number];
      const [x2, y2] = vp.convertToViewportPoint(r2, r3) as [number, number];
      const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;
      const link = document.createElement('a');
      link.className = 'pdf-link';
      link.style.left = pct(Math.min(x1, x2), vp.width);
      link.style.top = pct(Math.min(y1, y2), vp.height);
      link.style.width = pct(Math.abs(x2 - x1), vp.width);
      link.style.height = pct(Math.abs(y2 - y1), vp.height);
      if (url) {
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = url;
      } else {
        link.href = '#';
        link.title = 'К месту в документе';
        link.addEventListener('click', (e) => {
          e.preventDefault();
          void this.goTo(dest);
        });
      }
      box ??= document.createElement('div');
      box.append(link);
    }
    if (box) {
      box.className = 'pdf-links';
      el.append(box);
      s.links = box;
    }
  }

  async goTo(dest: unknown): Promise<void> {
    try {
      const explicit: unknown = typeof dest === 'string' ? await this.pdf.getDestination(dest) : dest;
      if (!Array.isArray(explicit)) return;
      const ref: unknown = explicit[0];
      let index = -1;
      if (typeof ref === 'number' && Number.isInteger(ref)) index = ref;
      else if (typeof ref === 'object' && ref !== null) index = await this.pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
      if (this.dead || index < 0 || index >= this.count) return;
      if (explicit[1]?.name === 'XYZ') {
        const pg = await this.page(index);
        if (this.dead) return;
        const vp = pg.getViewport({ scale: 1, rotation: pg.rotate + (this.view?.rotation ?? 0) });
        const [x, y] = vp.convertToViewportPoint(explicit[2] ?? pg.view[0], explicit[3] ?? pg.view[3]);
        if (Number.isFinite(x) && Number.isFinite(y)) return this.hooks.onGoTo(index, { x: x / vp.width, y: y / vp.height });
      }
      this.hooks.onGoTo(index);
    } catch {
      /* a broken link leads nowhere */
    }
  }

  // a selection dragged across a page: its text layer's end covers the empty part of it (see `.selecting` in the CSS)
  private readonly onDown = (e: PointerEvent): void => {
    const t = e.target;
    const layer = t instanceof Element ? t.closest('.pdf-page .textLayer') : null;
    if (!layer) return;
    this.selecting?.classList.remove('selecting');
    layer.classList.add('selecting');
    this.selecting = layer;
  };

  private readonly onUp = (): void => {
    this.selecting?.classList.remove('selecting');
    this.selecting = null;
  };
}
