/**
 * A slide of the model (officePptx.ts) drawn into the page (T-309): a box of the slide's own size in px, its items
 * absolutely placed — geometry as SVG, text as real text (it is found by Ctrl+F, selected, copied, and stays sharp under
 * the stage's CSS zoom), pictures as `<img>` of Blob URLs. Built with DOM calls only: no string of the file ever becomes
 * HTML, so a crafted presentation cannot run a script in the board.
 */
import { axisLabel, barSegments, niceTicks, pieSlices, valueRange } from './officeChart';
import { presetPath, dashArray } from './officeGeom';
import type {
  Box,
  ChartModel,
  Deck,
  Fill,
  Geom,
  GroupItem,
  Item,
  Line,
  ParaModel,
  PicItem,
  Rgba,
  ShapeItem,
  SlideModel,
  TableItem,
  TextModel,
} from './officePptx';

const SVG = 'http://www.w3.org/2000/svg';

/** Where a picture of the file is: a Blob URL; null — a kind the browser does not draw (EMF, WMF, TIFF). */
export type MediaUrl = (src: string) => string | null;

let ids = 0;
const uid = (k: string) => `fvs-${k}-${++ids}`;

export const css = (c: Rgba | null | undefined): string => (c ? `rgba(${c.r},${c.g},${c.b},${Math.round(c.a * 1000) / 1000})` : 'transparent');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function place(e: HTMLElement, b: Pick<Box, 'x' | 'y' | 'w' | 'h'>, ox = 0, oy = 0): void {
  e.style.position = 'absolute';
  e.style.left = `${b.x - ox}px`;
  e.style.top = `${b.y - oy}px`;
  e.style.width = `${Math.max(0, b.w)}px`;
  e.style.height = `${Math.max(0, b.h)}px`;
}

/** The CSS of a background: a colour, a gradient, a picture stretched or tiled. */
function cssBackground(e: HTMLElement, f: Fill | null, media: MediaUrl): void {
  if (!f) return;
  if (f.type === 'solid') e.style.backgroundColor = css(f.color);
  else if (f.type === 'grad') e.style.backgroundImage = cssGradient(f);
  else {
    const url = media(f.src);
    if (!url) return;
    e.style.backgroundImage = `url("${url}")`;
    e.style.backgroundSize = f.tile ? 'auto' : '100% 100%';
    e.style.backgroundRepeat = f.tile ? 'repeat' : 'no-repeat';
  }
}

function cssGradient(f: Extract<Fill, { type: 'grad' }>): string {
  const stops = f.stops.map((s) => `${css(s.color)} ${Math.round(s.pos * 1000) / 10}%`).join(', ');
  // OOXML 0° — left to right, 90° — top to bottom; CSS 90deg — left to right
  return f.radial ? `radial-gradient(ellipse at center, ${stops})` : `linear-gradient(${f.angle + 90}deg, ${stops})`;
}

/** The font of a run as a CSS stack: its own family first, a similar one of the device after it. */
export function fontStack(name: string): string {
  const clean = name.replace(/["\\;{}]/g, '').trim() || 'Calibri';
  const lower = clean.toLowerCase();
  const tail = /mono|courier|consol|code/.test(lower)
    ? 'Consolas, "Courier New", monospace'
    : /times|georgia|cambria|garamond|serif|book|palatino|baskerville|playfair|merriweather|lora|minion|bodoni|didot/.test(lower) && !/sans/.test(lower)
      ? '"Times New Roman", Georgia, serif'
      : 'Calibri, Carlito, "Segoe UI", Roboto, Arial, sans-serif';
  return `"${clean}", ${tail}`;
}

/** The whole slide: its background (white when none is said), the master's, the layout's and its own items. */
export function drawSlide(slide: SlideModel, deck: Pick<Deck, 'w' | 'h'>, media: MediaUrl): HTMLElement {
  const root = el('div', 'fv-slide');
  root.style.width = `${deck.w}px`;
  root.style.height = `${deck.h}px`;
  root.style.backgroundColor = '#fff';
  cssBackground(root, slide.bg, media);
  for (const it of slide.items) {
    const e = drawItem(it, media, 0, 0);
    if (e) root.appendChild(e);
  }
  return root;
}

function drawItem(it: Item, media: MediaUrl, ox: number, oy: number): HTMLElement | null {
  try {
    switch (it.kind) {
      case 'shape':
        return drawShape(it, media, ox, oy);
      case 'pic':
        return drawPic(it, media, ox, oy);
      case 'table':
        return drawTable(it, ox, oy);
      case 'group':
        return drawGroup(it, media, ox, oy);
      case 'chart':
        return drawChart(it.chart, it.box, ox, oy);
    }
  } catch {
    // one odd item never takes the slide with it
    return null;
  }
}

function transform(e: HTMLElement, b: Box, flip: boolean): void {
  const t: string[] = [];
  if (b.rot) t.push(`rotate(${b.rot}deg)`);
  if (flip && (b.flipH || b.flipV)) t.push(`scale(${b.flipH ? -1 : 1}, ${b.flipV ? -1 : 1})`);
  if (t.length) e.style.transform = t.join(' ');
}

function drawGroup(g: GroupItem, media: MediaUrl, ox: number, oy: number): HTMLElement {
  const e = el('div');
  place(e, g.box, ox, oy);
  transform(e, g.box, true);
  for (const c of g.children) {
    const ce = drawItem(c, media, g.box.x, g.box.y);
    if (ce) e.appendChild(ce);
  }
  return e;
}

/** The path of a geometry in a box w × h. */
function geomPaths(g: Geom, w: number, h: number): { d: string; fill: boolean; stroke: boolean; scale?: [number, number] }[] {
  if ('prst' in g) {
    const p = presetPath(g.prst, w, h, g.adj);
    return [{ d: p.d, fill: !p.open, stroke: true }];
  }
  return g.paths.map((p) => ({ d: p.d, fill: p.fill, stroke: p.stroke, scale: [p.w > 0 ? w / p.w : 1, p.h > 0 ? h / p.h : 1] as [number, number] }));
}

/** An SVG of a geometry with its fill and line, flipped as the shape is (its text is not). */
function drawGeometry(g: Geom, b: Box, fill: Fill | null, line: Line | null, media: MediaUrl): SVGSVGElement {
  const w = Math.max(b.w, 0.01);
  const h = Math.max(b.h, 0.01);
  const svg = svgEl('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}` });
  svg.style.position = 'absolute';
  svg.style.left = '0';
  svg.style.top = '0';
  svg.style.overflow = 'visible';
  const defs = svgEl('defs');
  svg.appendChild(defs);
  const outer = svgEl('g');
  if (b.flipH || b.flipV) outer.setAttribute('transform', `translate(${b.flipH ? w : 0} ${b.flipV ? h : 0}) scale(${b.flipH ? -1 : 1} ${b.flipV ? -1 : 1})`);
  svg.appendChild(outer);
  const fillValue = paint(fill, defs, w, h, media);
  const markers = line ? arrowMarkers(line, defs) : null;
  for (const p of geomPaths(g, w, h)) {
    const path = svgEl('path', { d: p.d });
    if (p.scale) {
      path.setAttribute('transform', `scale(${p.scale[0]} ${p.scale[1]})`);
      path.setAttribute('vector-effect', 'non-scaling-stroke');
    }
    path.setAttribute('fill', p.fill ? fillValue : 'none');
    path.setAttribute('fill-rule', 'evenodd');
    if (line && p.stroke) {
      path.setAttribute('stroke', css(line.color));
      path.setAttribute('stroke-width', String(line.width));
      path.setAttribute('stroke-linejoin', 'round');
      const dash = dashArray(line.dash, line.width);
      if (dash) path.setAttribute('stroke-dasharray', dash);
      if (markers?.start) path.setAttribute('marker-start', `url(#${markers.start})`);
      if (markers?.end) path.setAttribute('marker-end', `url(#${markers.end})`);
    } else path.setAttribute('stroke', 'none');
    outer.appendChild(path);
  }
  return svg;
}

/** A fill as an SVG paint: a colour, or a gradient / a picture defined in `defs`. */
function paint(f: Fill | null, defs: SVGDefsElement, w: number, h: number, media: MediaUrl): string {
  if (!f) return 'none';
  if (f.type === 'solid') return css(f.color);
  if (f.type === 'grad') {
    const id = uid('g');
    const g = f.radial
      ? svgEl('radialGradient', { id, cx: '50%', cy: '50%', r: '70%' })
      : svgEl('linearGradient', { id, x1: '0', y1: '0', x2: '1', y2: '0', gradientTransform: `rotate(${f.angle} 0.5 0.5)` });
    for (const s of f.stops) g.appendChild(svgEl('stop', { offset: s.pos, 'stop-color': css({ ...s.color, a: 1 }), 'stop-opacity': s.color.a }));
    defs.appendChild(g);
    return `url(#${id})`;
  }
  const url = media(f.src);
  if (!url) return 'none';
  const id = uid('p');
  const p = svgEl('pattern', { id, patternUnits: 'userSpaceOnUse', width: w, height: h });
  p.appendChild(svgEl('image', { href: url, width: w, height: h, preserveAspectRatio: 'none' }));
  defs.appendChild(p);
  return `url(#${id})`;
}

function arrowMarkers(line: Line, defs: SVGDefsElement): { start?: string; end?: string } {
  const make = (type: string, start: boolean): string => {
    const id = uid('m');
    const m = svgEl('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: start ? 1 : 9,
      refY: 5,
      markerWidth: 4,
      markerHeight: 4,
      orient: 'auto',
      markerUnits: 'strokeWidth',
    });
    const d =
      type === 'oval'
        ? 'M5 1 A4 4 0 1 1 5 9 A4 4 0 1 1 5 1 Z'
        : type === 'diamond'
          ? 'M5 0 L10 5 L5 10 L0 5 Z'
          : start
            ? 'M10 0 L0 5 L10 10 Z'
            : 'M0 0 L10 5 L0 10 Z';
    m.appendChild(svgEl('path', { d, fill: css(line.color) }));
    defs.appendChild(m);
    return id;
  };
  return { start: line.head ? make(line.head, true) : undefined, end: line.tail ? make(line.tail, false) : undefined };
}

function drawShape(s: ShapeItem, media: MediaUrl, ox: number, oy: number): HTMLElement {
  const e = el('div');
  place(e, s.box, ox, oy);
  transform(e, s.box, false);
  if (s.fill || s.line) e.appendChild(drawGeometry(s.geom, s.box, s.fill, s.line, media));
  if (s.text) e.appendChild(drawText(s.text));
  return e;
}

function drawPic(p: PicItem, media: MediaUrl, ox: number, oy: number): HTMLElement {
  const e = el('div');
  place(e, p.box, ox, oy);
  transform(e, p.box, false);
  const clip = el('div');
  clip.style.position = 'absolute';
  clip.style.inset = '0';
  clip.style.overflow = 'hidden';
  if ('prst' in p.geom && p.geom.prst !== 'rect') clip.style.clipPath = `path("${presetPath(p.geom.prst, p.box.w, p.box.h, p.geom.adj).d}")`;
  const url = p.src ? media(p.src) : null;
  if (url) {
    const img = el('img');
    img.src = url;
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.loading = 'lazy';
    const { l, t, r, b } = p.crop;
    const sw = 1 - l - r;
    const sh = 1 - t - b;
    const iw = sw > 0.001 ? p.box.w / sw : p.box.w;
    const ih = sh > 0.001 ? p.box.h / sh : p.box.h;
    img.style.position = 'absolute';
    img.style.left = `${-l * iw}px`;
    img.style.top = `${-t * ih}px`;
    img.style.width = `${iw}px`;
    img.style.height = `${ih}px`;
    img.style.maxWidth = 'none';
    if (p.box.flipH || p.box.flipV) img.style.transform = `scale(${p.box.flipH ? -1 : 1}, ${p.box.flipV ? -1 : 1})`;
    clip.appendChild(img);
  } else clip.className = 'fv-slide-nopic';
  e.appendChild(clip);
  if (p.line) e.appendChild(drawGeometry(p.geom, { ...p.box, flipH: false, flipV: false }, null, p.line, media));
  return e;
}

/** A text body: its paragraphs in the box less its insets, pinned to the top, the middle or the bottom. */
function drawText(t: TextModel): HTMLElement {
  const box = el('div', 'fv-slide-text');
  box.style.position = 'absolute';
  box.style.inset = '0';
  box.style.display = 'flex';
  box.style.flexDirection = 'column';
  box.style.justifyContent = t.anchor === 'ctr' ? 'center' : t.anchor === 'b' ? 'flex-end' : 'flex-start';
  box.style.padding = `${t.inset.t}px ${t.inset.r}px ${t.inset.b}px ${t.inset.l}px`;
  if (t.vert === 'vert' || t.vert === 'eaVert' || t.vert === 'wordArtVert' || t.vert === 'mongolianVert') box.style.writingMode = 'vertical-rl';
  else if (t.vert === 'vert270') {
    box.style.writingMode = 'vertical-rl';
    box.style.transform = 'rotate(180deg)';
  }
  drawParas(box, t);
  return box;
}

function drawParas(into: HTMLElement, t: TextModel): void {
  const scale = t.fontScale;
  for (const p of t.paras) into.appendChild(drawPara(p, t, scale));
}

function spacing(sp: ParaModel['before'], size: number, scale: number): string {
  if (sp.pt !== undefined) return `${sp.pt * scale}pt`;
  return `${((sp.pct ?? 0) / 100) * size * 1.2 * scale}pt`;
}

function drawPara(p: ParaModel, t: TextModel, scale: number): HTMLElement {
  const e = el('div', 'fv-slide-p');
  const first = p.runs.find((r) => !r.br && r.text !== '');
  const size = first?.size ?? p.endSize;
  e.style.fontSize = `${size * scale}pt`;
  e.style.textAlign = p.align;
  e.style.whiteSpace = t.wrap ? 'pre-wrap' : 'pre';
  if (p.rtl) e.style.direction = 'rtl';
  const lineFactor = p.line.pct !== undefined ? Math.max(0.5, p.line.pct / 100 - t.lineReduce) : null;
  e.style.lineHeight = lineFactor !== null ? String(1.2 * lineFactor) : `${(p.line.pt ?? 0) * scale}pt`;
  e.style.marginTop = spacing(p.before, size, scale);
  e.style.marginBottom = spacing(p.after, size, scale);
  e.style.paddingLeft = `${p.marL}px`;
  e.style.textIndent = `${p.indent}px`;
  if (p.bullet) {
    const b = el('span', 'fv-slide-bullet');
    b.textContent = p.bullet.text;
    b.style.display = 'inline-block';
    b.style.textIndent = '0';
    if (p.indent < 0) b.style.minWidth = `${-p.indent}px`;
    else b.style.marginRight = '0.5em';
    b.style.fontSize = `${(size * scale * p.bullet.sizePct) / 100}pt`;
    const firstRun = first ?? p.runs[0];
    b.style.color = css(p.bullet.color ?? firstRun?.color ?? null);
    b.style.fontFamily = fontStack(p.bullet.font ?? firstRun?.font ?? 'Arial');
    b.style.whiteSpace = 'pre';
    e.appendChild(b);
  }
  if (!first) {
    const z = el('span');
    z.textContent = '\u200b';
    z.style.fontSize = `${p.endSize * scale}pt`;
    e.appendChild(z);
    return e;
  }
  for (const r of p.runs) {
    if (r.br) {
      e.appendChild(el('br'));
      continue;
    }
    if (r.text === '') continue;
    const s = r.href ? el('a') : el('span');
    if (s instanceof HTMLAnchorElement && r.href) {
      s.href = r.href;
      s.target = '_blank';
      s.rel = 'noopener noreferrer';
    }
    s.textContent = r.text;
    const st = s.style;
    st.fontSize = `${r.size * scale * (r.baseline ? 0.65 : 1)}pt`;
    st.fontFamily = fontStack(r.font);
    if (r.bold) st.fontWeight = '700';
    if (r.italic) st.fontStyle = 'italic';
    const deco = [r.underline ? 'underline' : '', r.strike ? 'line-through' : ''].filter(Boolean).join(' ');
    if (deco) st.textDecoration = deco;
    if (r.color) st.color = css(r.color);
    if (r.spacing) st.letterSpacing = `${r.spacing * scale}pt`;
    if (r.caps === 'all') st.textTransform = 'uppercase';
    else if (r.caps === 'small') st.fontVariant = 'small-caps';
    if (r.baseline) st.verticalAlign = r.baseline > 0 ? 'super' : 'sub';
    if (r.highlight) st.backgroundColor = css(r.highlight);
    e.appendChild(s);
  }
  return e;
}

function border(l: Line | null): string {
  if (!l) return 'none';
  return `${Math.max(1, l.width)}px ${l.dash === 'solid' ? 'solid' : l.dash.toLowerCase().includes('dot') ? 'dotted' : 'dashed'} ${css(l.color)}`;
}

function drawTable(tb: TableItem, ox: number, oy: number): HTMLElement {
  const e = el('div');
  place(e, { ...tb.box, w: tb.cols.reduce((s, c) => s + c, 0) || tb.box.w, h: tb.box.h }, ox, oy);
  e.style.height = 'auto';
  const table = el('table', 'fv-slide-table');
  table.style.width = `${tb.cols.reduce((s, c) => s + c, 0)}px`;
  const cg = el('colgroup');
  for (const w of tb.cols) {
    const c = el('col');
    c.style.width = `${w}px`;
    cg.appendChild(c);
  }
  table.appendChild(cg);
  const body = el('tbody');
  for (const row of tb.rows) {
    const tr = el('tr');
    tr.style.height = `${row.h}px`;
    for (const cell of row.cells) {
      if (cell.merged) continue;
      const td = el('td');
      if (cell.colSpan > 1) td.colSpan = cell.colSpan;
      if (cell.rowSpan > 1) td.rowSpan = cell.rowSpan;
      if (cell.fill?.type === 'solid') td.style.backgroundColor = css(cell.fill.color);
      else if (cell.fill?.type === 'grad') td.style.backgroundImage = cssGradient(cell.fill);
      td.style.borderLeft = border(cell.borders.l);
      td.style.borderRight = border(cell.borders.r);
      td.style.borderTop = border(cell.borders.t);
      td.style.borderBottom = border(cell.borders.b);
      const t = cell.text;
      if (t) {
        td.style.padding = `${t.inset.t}px ${t.inset.r}px ${t.inset.b}px ${t.inset.l}px`;
        td.style.verticalAlign = t.anchor === 'ctr' ? 'middle' : t.anchor === 'b' ? 'bottom' : 'top';
        drawParas(td, t);
      } else td.style.padding = '4.8px 9.6px';
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
  table.appendChild(body);
  e.appendChild(table);
  return e;
}

// ---------- charts -------------------------------------------------------------------------------------------------

function text(x: number, y: number, s: string, size: number, color: string, anchor: 'start' | 'middle' | 'end' = 'middle', weight = 400): SVGTextElement {
  const t = svgEl('text', { x, y, 'font-size': size, fill: color, 'text-anchor': anchor, 'font-weight': weight, 'dominant-baseline': 'middle' });
  t.textContent = s;
  return t;
}

/** A chart from its saved numbers: bars, lines, areas or a pie, an axis with round numbers, a legend, the title. */
function drawChart(c: ChartModel | null, box: Box, ox: number, oy: number): HTMLElement {
  const e = el('div', 'fv-slide-chart');
  place(e, box, ox, oy);
  if (!c || c.series.length === 0) return e;
  const w = box.w;
  const h = box.h;
  const fs = Math.max(10, Math.min(16, h / 28));
  const ink = css(c.textColor);
  const svg = svgEl('svg', { width: w, height: h, viewBox: `0 0 ${w} ${h}` });
  svg.style.fontFamily = fontStack('Calibri');
  e.appendChild(svg);
  let top = 8;
  if (c.title) {
    svg.appendChild(text(w / 2, top + fs, c.title, fs * 1.3, ink, 'middle', 600));
    top += fs * 2.6;
  }
  const pie = c.type === 'pie' || c.type === 'doughnut';
  const legendItems = pie
    ? c.categories.map((name, i) => ({ name, color: c.series[0].pointColors[i] ?? c.series[0].color }))
    : c.series.map((s) => ({ name: s.name, color: s.color }));
  let bottom = h - 8;
  let right = w - 8;
  if (c.legend === 'b' || c.legend === 't') {
    const rowY = c.legend === 'b' ? bottom - fs / 2 : top + fs / 2;
    const widths = legendItems.map((it) => fs * 1.2 + it.name.length * fs * 0.55 + fs);
    const total = widths.reduce((s, x) => s + x, 0);
    let x = Math.max(8, (w - total) / 2);
    legendItems.forEach((it, i) => {
      svg.appendChild(svgEl('rect', { x, y: rowY - fs * 0.35, width: fs * 0.7, height: fs * 0.7, fill: css(it.color) }));
      svg.appendChild(text(x + fs, rowY, it.name, fs, ink, 'start'));
      x += widths[i];
    });
    if (c.legend === 'b') bottom -= fs * 2;
    else top += fs * 2;
  } else if (c.legend === 'r' || c.legend === 'l') {
    const lw = Math.min(w * 0.3, Math.max(...legendItems.map((it) => it.name.length)) * fs * 0.55 + fs * 2);
    const x0 = c.legend === 'r' ? w - lw : 8;
    let y = (top + bottom) / 2 - (legendItems.length * fs * 1.5) / 2;
    for (const it of legendItems) {
      svg.appendChild(svgEl('rect', { x: x0, y: y - fs * 0.35, width: fs * 0.7, height: fs * 0.7, fill: css(it.color) }));
      svg.appendChild(text(x0 + fs, y, it.name, fs, ink, 'start'));
      y += fs * 1.5;
    }
    if (c.legend === 'r') right -= lw;
  }
  const left0 = c.legend === 'l' ? Math.min(w * 0.3, 160) : 8;
  if (pie) {
    const cx = (left0 + right) / 2;
    const cy = (top + bottom) / 2;
    const r = Math.max(4, Math.min(right - left0, bottom - top) / 2 - 4);
    const s0 = c.series[0];
    pieSlices(s0.values).forEach((sl, i) => {
      if (sl.share <= 0) return;
      const at = (a: number, rr: number) => `${cx + rr * Math.sin(a)} ${cy - rr * Math.cos(a)}`;
      const large = sl.end - sl.start > Math.PI ? 1 : 0;
      const d =
        sl.share >= 0.9999
          ? `M${cx - r} ${cy} A${r} ${r} 0 1 1 ${cx + r} ${cy} A${r} ${r} 0 1 1 ${cx - r} ${cy} Z`
          : `M${cx} ${cy} L${at(sl.start, r)} A${r} ${r} 0 ${large} 1 ${at(sl.end, r)} Z`;
      svg.appendChild(svgEl('path', { d, fill: css(s0.pointColors[i] ?? s0.color), stroke: '#fff', 'stroke-width': 1.5 }));
    });
    if (c.type === 'doughnut') svg.appendChild(svgEl('circle', { cx, cy, r: r * 0.5, fill: '#fff' }));
    return e;
  }
  const range = valueRange(c);
  const ticks = niceTicks(range.lo, range.hi, 5);
  const vmin = ticks[0];
  const vmax = ticks[ticks.length - 1];
  const percent = c.stacked === 'percent';
  const labelW = Math.max(...ticks.map((v) => axisLabel(v, percent).length)) * fs * 0.6 + 8;
  const n = Math.max(1, c.categories.length);
  const grid = '#d9d9d9';
  if (c.horizontal) {
    const catW = Math.min(w * 0.3, Math.max(...c.categories.map((s) => s.length)) * fs * 0.55 + 8);
    const x0 = left0 + catW;
    const x1 = right - 8;
    const y0 = top;
    const y1 = bottom - fs * 1.6;
    const X = (v: number) => x0 + ((v - vmin) / (vmax - vmin || 1)) * (x1 - x0);
    for (const v of ticks) {
      svg.appendChild(svgEl('line', { x1: X(v), y1: y0, x2: X(v), y2: y1, stroke: grid, 'stroke-width': 1 }));
      svg.appendChild(text(X(v), y1 + fs * 0.8, axisLabel(v, percent), fs, ink));
    }
    const band = (y1 - y0) / n;
    for (let k = 0; k < n; k++) {
      // the first category at the bottom, as PowerPoint draws a lying bar chart
      const by = y1 - (k + 1) * band;
      svg.appendChild(text(x0 - 6, by + band / 2, c.categories[k] ?? '', fs, ink, 'end'));
      const segs = barSegments(c, k);
      const side = c.stacked === 'none';
      const bh = side ? (band * 0.7) / c.series.length : band * 0.6;
      segs.forEach((sg, si) => {
        const y = side ? by + band * 0.15 + (c.series.length - 1 - si) * bh : by + band * 0.2;
        const a = X(Math.min(sg.from, sg.to));
        const b = X(Math.max(sg.from, sg.to));
        svg.appendChild(svgEl('rect', { x: a, y, width: Math.max(0, b - a), height: bh, fill: css(c.series[si].color) }));
      });
    }
    return e;
  }
  const x0 = left0 + labelW;
  const x1 = right;
  const y0 = top + fs * 0.5;
  const y1 = bottom - fs * 1.8;
  const Y = (v: number) => y1 - ((v - vmin) / (vmax - vmin || 1)) * (y1 - y0);
  for (const v of ticks) {
    svg.appendChild(svgEl('line', { x1: x0, y1: Y(v), x2: x1, y2: Y(v), stroke: grid, 'stroke-width': 1 }));
    svg.appendChild(text(x0 - 6, Y(v), axisLabel(v, percent), fs, ink, 'end'));
  }
  const band = (x1 - x0) / n;
  for (let k = 0; k < n; k++) svg.appendChild(text(x0 + band * (k + 0.5), y1 + fs * 0.9, clip(c.categories[k] ?? '', band, fs), fs, ink));
  if (c.type === 'bar') {
    for (let k = 0; k < n; k++) {
      const segs = barSegments(c, k);
      const side = c.stacked === 'none';
      const bw = side ? (band * 0.7) / c.series.length : band * 0.6;
      segs.forEach((sg, si) => {
        const x = side ? x0 + band * k + band * 0.15 + si * bw : x0 + band * k + band * 0.2;
        const a = Y(Math.max(sg.from, sg.to));
        const b = Y(Math.min(sg.from, sg.to));
        svg.appendChild(svgEl('rect', { x, y: a, width: bw, height: Math.max(0, b - a), fill: css(c.series[si].color) }));
      });
    }
  } else {
    for (const s of c.series) {
      const pts = s.values.map((v, k) => (v === null ? null : `${x0 + band * (k + 0.5)},${Y(v)}`)).filter((p): p is string => p !== null);
      if (pts.length === 0) continue;
      if (c.type === 'area') {
        const first = x0 + band * 0.5;
        const last = x0 + band * (s.values.length - 0.5);
        svg.appendChild(
          svgEl('polygon', { points: `${first},${Y(Math.max(vmin, 0))} ${pts.join(' ')} ${last},${Y(Math.max(vmin, 0))}`, fill: css({ ...s.color, a: 0.75 }) }),
        );
      } else {
        svg.appendChild(svgEl('polyline', { points: pts.join(' '), fill: 'none', stroke: css(s.color), 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
        for (const p of pts) {
          const [px, py] = p.split(',');
          svg.appendChild(svgEl('circle', { cx: px, cy: py, r: 3, fill: css(s.color) }));
        }
      }
    }
  }
  return e;
}

/** A category's name cut to its band: «Очень длинн…». */
function clip(s: string, band: number, fs: number): string {
  const max = Math.max(3, Math.floor(band / (fs * 0.55)));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A single slide in the show or the overview. Recreate SVG IDs, never clone the ribbon's IDs. */
export function fitDrawing(host: HTMLElement, deck: Deck, index: number, media: MediaUrl) {
  const page = drawSlide(deck.slides[index], deck, media);
  if (host.hasAttribute('aria-hidden')) {
    for (const link of page.querySelectorAll('a')) link.removeAttribute('href');
  }
  host.replaceChildren(page);
  const fit = () => {
    page.style.zoom = String(Math.min(host.clientWidth / deck.w, host.clientHeight / deck.h));
  };
  const observer = new ResizeObserver(fit);
  observer.observe(host);
  fit();
  return () => {
    observer.disconnect();
    page.remove();
  };
}
