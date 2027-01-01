/**
 * A PowerPoint file read into what the viewer draws (T-309): the slides, each a list of positioned items — shapes with
 * their geometry, fill, line and text; pictures; tables; groups; charts — with every property resolved the way
 * PowerPoint resolves it: a placeholder takes its place and its text styles from the layout and the master, a colour of
 * the theme goes through the master's colour map, a shape without a fill of its own takes the theme's style. No DOM: the
 * same reading runs in the tests; the page draws the result (officeSlides.ts).
 *
 * Units: a box in px of the slide at 96 dpi (EMU / 9525), a font size in pt.
 */
import { alternate, bool, child, find, kids, num, parseXml, path, type XNode } from './officeXml';

export const EMU_PX = 9525;
const px = (emu: number | undefined, dflt = 0): number => (emu === undefined ? dflt : emu / EMU_PX);

// ---------- the model ----------------------------------------------------------------------------------------------

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0…1 */
  a: number;
}

export type Fill =
  | { type: 'solid'; color: Rgba }
  | { type: 'grad'; stops: { pos: number; color: Rgba }[]; angle: number; radial: boolean }
  | { type: 'image'; src: string; tile: boolean };

export interface Line {
  /** px */
  width: number;
  color: Rgba;
  /** 'solid', 'dash', 'dot', 'lgDash', 'sysDash', 'sysDot', 'dashDot'… */
  dash: string;
  /** arrow ends: 'triangle', 'arrow', 'stealth', 'diamond', 'oval' */
  head?: string;
  tail?: string;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  /** degrees clockwise */
  rot: number;
  flipH: boolean;
  flipV: boolean;
}

export interface RunModel {
  text: string;
  /** a line break inside the paragraph (`a:br`) */
  br?: boolean;
  /** pt */
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: Rgba | null;
  /** a CSS-ready family name (no quotes) */
  font: string;
  /** % of the size up (superscript) or down */
  baseline: number;
  caps: 'none' | 'all' | 'small';
  /** pt between letters */
  spacing: number;
  highlight: Rgba | null;
  /** an http(s) or mailto link */
  href?: string;
}

export interface Spacing {
  /** % of the font's line (100 — single) */
  pct?: number;
  /** pt */
  pt?: number;
}

export interface BulletModel {
  text: string;
  font?: string;
  color?: Rgba;
  /** % of the first run's size */
  sizePct: number;
}

export interface ParaModel {
  align: 'left' | 'center' | 'right' | 'justify';
  /** px: the left edge of the text, and the first line's shift (negative — a hanging bullet) */
  marL: number;
  indent: number;
  line: Spacing;
  before: Spacing;
  after: Spacing;
  bullet: BulletModel | null;
  runs: RunModel[];
  /** pt: the size of an empty paragraph's line */
  endSize: number;
  rtl: boolean;
}

export interface TextModel {
  anchor: 't' | 'ctr' | 'b';
  /** px */
  inset: { l: number; t: number; r: number; b: number };
  wrap: boolean;
  /** 'horz', 'vert', 'vert270', 'eaVert'… */
  vert: string;
  paras: ParaModel[];
  /** autofit: the factor the sizes shrink by, and the share line spacing loses */
  fontScale: number;
  lineReduce: number;
}

export type Geom = { prst: string; adj: Record<string, number> } | { paths: CustPath[] };

export interface CustPath {
  w: number;
  h: number;
  fill: boolean;
  stroke: boolean;
  /** SVG path data in the path's own units */
  d: string;
}

export interface ShapeItem {
  kind: 'shape';
  box: Box;
  geom: Geom;
  fill: Fill | null;
  line: Line | null;
  text: TextModel | null;
}

export interface PicItem {
  kind: 'pic';
  box: Box;
  /** the picture's path inside the file; null — none (a broken link) */
  src: string | null;
  /** crop of each side, a share of the picture (0.1 — 10 %; negative — an empty band) */
  crop: { l: number; t: number; r: number; b: number };
  geom: Geom;
  line: Line | null;
}

export interface CellModel {
  text: TextModel | null;
  fill: Fill | null;
  borders: { l: Line | null; r: Line | null; t: Line | null; b: Line | null };
  colSpan: number;
  rowSpan: number;
  /** covered by a merged cell: not drawn */
  merged: boolean;
}

export interface TableItem {
  kind: 'table';
  box: Box;
  /** px */
  cols: number[];
  rows: { h: number; cells: CellModel[] }[];
}

export interface GroupItem {
  kind: 'group';
  box: Box;
  children: Item[];
}

export interface ChartSeries {
  name: string;
  color: Rgba;
  values: (number | null)[];
  /** a pie's slices: each its own colour */
  pointColors: (Rgba | null)[];
}

export interface ChartModel {
  type: 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter';
  /** a bar chart lying (`bar`) or standing (`col`) */
  horizontal: boolean;
  stacked: 'none' | 'stacked' | 'percent';
  categories: string[];
  series: ChartSeries[];
  title: string;
  legend: 'r' | 'b' | 't' | 'l' | 'none';
  /** pt of the text */
  textColor: Rgba;
}

export interface ChartItem {
  kind: 'chart';
  box: Box;
  chart: ChartModel | null;
}

export type Item = ShapeItem | PicItem | TableItem | GroupItem | ChartItem;

export interface SlideModel {
  /** 1-based */
  number: number;
  hidden: boolean;
  title: string;
  notes: string;
  bg: Fill | null;
  items: Item[];
}

export interface Deck {
  /** px */
  w: number;
  h: number;
  slides: SlideModel[];
}

/** Where the parts of the file come from (JSZip in the page, a map in the tests). */
export interface PptxSource {
  text(path: string): Promise<string | null>;
}

// ---------- parts and links ---------------------------------------------------------------------------------------

interface Rel {
  type: string;
  /** a path inside the file, or an URL when external */
  target: string;
  external: boolean;
}

interface Part {
  path: string;
  xml: XNode;
  rels: Map<string, Rel>;
}

/** `ppt/slides/slide1.xml` + `../media/image1.png` → `ppt/media/image1.png`. */
export function resolvePath(base: string, target: string): string {
  if (target.startsWith('/')) return normalize(target.slice(1));
  const dir = base.slice(0, base.lastIndexOf('/') + 1);
  return normalize(dir + target);
}

function normalize(p: string): string {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (s === '..') out.pop();
    else if (s !== '.' && s !== '') out.push(s);
  }
  return out.join('/');
}

function relsPath(part: string): string {
  const i = part.lastIndexOf('/');
  return `${part.slice(0, i + 1)}_rels/${part.slice(i + 1)}.rels`;
}

function relOfType(part: Part, suffix: string): Rel | null {
  for (const r of part.rels.values()) if (r.type.endsWith(suffix)) return r;
  return null;
}

class Reader {
  private parts = new Map<string, Promise<Part | null>>();
  constructor(readonly src: PptxSource) {}

  part(p: string): Promise<Part | null> {
    let got = this.parts.get(p);
    if (!got) {
      got = this.load(p);
      this.parts.set(p, got);
    }
    return got;
  }

  private async load(p: string): Promise<Part | null> {
    const text = await this.src.text(p);
    if (text === null) return null;
    const xml = parseXml(text);
    if (!xml) return null;
    const rels = new Map<string, Rel>();
    const rt = await this.src.text(relsPath(p));
    const rx = rt ? parseXml(rt) : null;
    for (const r of kids(rx, 'Relationship')) {
      const id = r.attrs.Id;
      const target = r.attrs.Target ?? '';
      if (!id) continue;
      const external = r.attrs.TargetMode === 'External';
      rels.set(id, { type: r.attrs.Type ?? '', target: external ? target : resolvePath(p, target), external });
    }
    return { path: p, xml, rels };
  }
}

// ---------- colours ------------------------------------------------------------------------------------------------

interface Theme {
  colors: Record<string, Rgba>;
  major: string;
  minor: string;
  fills: XNode[];
  lines: XNode[];
  bgFills: XNode[];
}

interface ColorCtx {
  theme: Theme;
  /** bg1 → lt1, tx1 → dk1… */
  map: Record<string, string>;
  /** the colour a theme style puts in place of `phClr` */
  ph?: Rgba | null;
}

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

export function hexRgba(hex: string | undefined): Rgba | null {
  if (!hex || !/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const v = parseInt(hex, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255, a: 1 };
}

const PRESET: Record<string, string> = {
  black: '000000',
  white: 'FFFFFF',
  red: 'FF0000',
  green: '008000',
  lime: '00FF00',
  blue: '0000FF',
  yellow: 'FFFF00',
  cyan: '00FFFF',
  magenta: 'FF00FF',
  gray: '808080',
  grey: '808080',
  ltGray: 'D3D3D3',
  dkGray: 'A9A9A9',
  orange: 'FFA500',
  navy: '000080',
  purple: '800080',
  silver: 'C0C0C0',
  maroon: '800000',
  olive: '808000',
  teal: '008080',
};

const COLOR_TAGS = new Set(['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr', 'hslClr']);

/** The first colour element right inside `n` (a `solidFill`, a `buClr`, a `fontRef`). */
export function colorIn(n: XNode | null | undefined, ctx: ColorCtx): Rgba | null {
  if (!n) return null;
  for (const c of n.children) if (COLOR_TAGS.has(c.name)) return readColor(c, ctx);
  return null;
}

const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h /= 6;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    const tt = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}

/** A colour element with its modifiers (`lumMod`, `tint`, `alpha`…) applied in order. */
export function readColor(el: XNode, ctx: ColorCtx): Rgba | null {
  let base: Rgba | null = null;
  switch (el.name) {
    case 'srgbClr':
      base = hexRgba(el.attrs.val);
      break;
    case 'sysClr':
      base = hexRgba(el.attrs.lastClr) ?? (el.attrs.val === 'window' ? WHITE : BLACK);
      break;
    case 'prstClr':
      base = hexRgba(PRESET[el.attrs.val ?? '']) ?? BLACK;
      break;
    case 'scrgbClr': {
      const c = (k: string) => Math.round(clamp01(toSrgb((num(el, k) ?? 0) / 100000)) * 255);
      base = { r: c('r'), g: c('g'), b: c('b'), a: 1 };
      break;
    }
    case 'hslClr': {
      const [r, g, b] = hslToRgb(((num(el, 'hue') ?? 0) / 60000 / 360) % 1, (num(el, 'sat') ?? 0) / 100000, (num(el, 'lum') ?? 0) / 100000);
      base = { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255), a: 1 };
      break;
    }
    case 'schemeClr': {
      const v = el.attrs.val ?? '';
      if (v === 'phClr') base = ctx.ph ?? BLACK;
      else base = ctx.theme.colors[ctx.map[v] ?? v] ?? ctx.theme.colors[v] ?? null;
      break;
    }
  }
  if (!base) return null;
  return applyMods(base, el.children);
}

function applyMods(c: Rgba, mods: XNode[]): Rgba {
  let r = c.r / 255;
  let g = c.g / 255;
  let b = c.b / 255;
  let a = c.a;
  for (const m of mods) {
    const v = (num(m, 'val') ?? 0) / 100000;
    switch (m.name) {
      case 'alpha':
        a = v;
        break;
      case 'alphaMod':
        a *= v;
        break;
      case 'alphaOff':
        a += v;
        break;
      case 'tint': {
        // v of the colour, the rest white — in linear light, as PowerPoint mixes
        [r, g, b] = [r, g, b].map((x) => toSrgb(toLin(x) * v + (1 - v)));
        break;
      }
      case 'shade':
        [r, g, b] = [r, g, b].map((x) => toSrgb(toLin(x) * v));
        break;
      case 'lumMod':
      case 'lumOff':
      case 'satMod':
      case 'satOff':
      case 'hueMod':
      case 'hueOff': {
        let [h, s, l] = rgbToHsl(r, g, b);
        if (m.name === 'lumMod') l *= v;
        else if (m.name === 'lumOff') l += v;
        else if (m.name === 'satMod') s *= v;
        else if (m.name === 'satOff') s += v;
        else if (m.name === 'hueMod') h = (h * v) % 1;
        else h = (h + (num(m, 'val') ?? 0) / 60000 / 360) % 1;
        [r, g, b] = hslToRgb(h, clamp01(s), clamp01(l));
        break;
      }
      case 'comp': {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb((h + 0.5) % 1, s, l);
        break;
      }
      case 'inv':
        [r, g, b] = [1 - r, 1 - g, 1 - b];
        break;
      case 'gray': {
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        [r, g, b] = [y, y, y];
        break;
      }
    }
  }
  const to = (x: number) => Math.round(clamp01(x) * 255);
  return { r: to(r), g: to(g), b: to(b), a: clamp01(a) };
}

function readTheme(part: Part | null): Theme {
  const theme: Theme = { colors: {}, major: 'Calibri', minor: 'Calibri', fills: [], lines: [], bgFills: [] };
  const te = part?.xml.name === 'theme' ? part.xml : null;
  const scheme = path(te, 'themeElements', 'clrScheme');
  for (const c of scheme?.children ?? []) {
    const el = c.children[0];
    if (!el) continue;
    const col = el.name === 'sysClr' ? hexRgba(el.attrs.lastClr) : el.name === 'srgbClr' ? hexRgba(el.attrs.val) : null;
    if (col) theme.colors[c.name] = col;
  }
  theme.colors.dk1 ??= BLACK;
  theme.colors.lt1 ??= WHITE;
  const fonts = path(te, 'themeElements', 'fontScheme');
  const face = (n: XNode | null) => path(n, 'latin')?.attrs.typeface || kids(n, 'font').find((f) => f.attrs.script === 'Cyrl')?.attrs.typeface;
  theme.major = face(child(fonts, 'majorFont')) || theme.major;
  theme.minor = face(child(fonts, 'minorFont')) || theme.minor;
  const fmt = path(te, 'themeElements', 'fmtScheme');
  theme.fills = child(fmt, 'fillStyleLst')?.children ?? [];
  theme.lines = child(fmt, 'lnStyleLst')?.children ?? [];
  theme.bgFills = child(fmt, 'bgFillStyleLst')?.children ?? [];
  return theme;
}

const DEFAULT_MAP: Record<string, string> = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };

function readClrMap(n: XNode | null): Record<string, string> | null {
  if (!n) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(n.attrs)) out[k] = v;
  return Object.keys(out).length ? out : null;
}

// ---------- fills and lines -----------------------------------------------------------------------------------------

const FILL_TAGS = new Set(['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill']);

/** The fill element right inside a `spPr` / `bgPr` / `tcPr`; undefined — the element says nothing about the fill. */
function fillEl(n: XNode | null | undefined): XNode | undefined {
  return n?.children.find((c) => FILL_TAGS.has(c.name));
}

/** A fill element → a fill; null — none (`noFill`, a group's fill outside a group). */
function readFill(el: XNode | undefined, ctx: ColorCtx, part: Part, groupFill: Fill | null = null): Fill | null {
  if (!el) return null;
  switch (el.name) {
    case 'solidFill': {
      const c = colorIn(el, ctx);
      return c ? { type: 'solid', color: c } : null;
    }
    case 'gradFill': {
      const stops = kids(child(el, 'gsLst'), 'gs')
        .map((gs) => ({ pos: (num(gs, 'pos') ?? 0) / 100000, color: colorIn(gs, ctx) }))
        .filter((s): s is { pos: number; color: Rgba } => s.color !== null)
        .sort((a, b) => a.pos - b.pos);
      if (stops.length === 0) return null;
      if (stops.length === 1) return { type: 'solid', color: stops[0].color };
      const lin = child(el, 'lin');
      return { type: 'grad', stops, angle: (num(lin, 'ang') ?? 0) / 60000, radial: !!child(el, 'path') && !lin };
    }
    case 'blipFill': {
      const id = child(el, 'blip')?.attrs['r:embed'];
      const rel = id ? part.rels.get(id) : undefined;
      if (!rel || rel.external) return null;
      return { type: 'image', src: rel.target, tile: !!child(el, 'tile') };
    }
    case 'pattFill': {
      // a pattern drawn as its foreground over its background, half and half
      const fg = colorIn(child(el, 'fgClr'), ctx) ?? BLACK;
      const bg = colorIn(child(el, 'bgClr'), ctx) ?? WHITE;
      return {
        type: 'solid',
        color: { r: Math.round((fg.r + bg.r) / 2), g: Math.round((fg.g + bg.g) / 2), b: Math.round((fg.b + bg.b) / 2), a: (fg.a + bg.a) / 2 },
      };
    }
    case 'grpFill':
      return groupFill;
    default:
      return null;
  }
}

/** A theme style by its index (`fillRef idx="2"`), its `phClr` the ref's own colour. */
function styleFill(ref: XNode | null, ctx: ColorCtx, part: Part): Fill | null {
  const idx = num(ref, 'idx') ?? 0;
  if (!ref || idx === 0) return null;
  const list = idx >= 1000 ? ctx.theme.bgFills : ctx.theme.fills;
  const el = list[idx >= 1000 ? idx - 1001 : idx - 1];
  return readFill(el, { ...ctx, ph: colorIn(ref, ctx) }, part);
}

function readLine(ln: XNode | null, styleLn: XNode | null, ctx: ColorCtx, stylePh: Rgba | null): Line | null {
  if (!ln && !styleLn) return null;
  const own = fillEl(ln);
  const fromStyle = fillEl(styleLn);
  const el = own ?? fromStyle;
  if (!el || el.name === 'noFill') return null;
  const c = el.name === 'solidFill' ? colorIn(el, own ? ctx : { ...ctx, ph: stylePh }) : el.name === 'gradFill' ? colorIn(find(el, 'gs'), ctx) : null;
  if (!c) return null;
  const w = num(ln, 'w') ?? num(styleLn, 'w') ?? 9525;
  const dash = path(ln, 'prstDash')?.attrs.val ?? path(styleLn, 'prstDash')?.attrs.val ?? 'solid';
  const end = (k: string) => {
    const t = (child(ln, k) ?? child(styleLn, k))?.attrs.type;
    return t && t !== 'none' ? t : undefined;
  };
  return { width: Math.max(w / EMU_PX, 0.75), color: c, dash, head: end('headEnd'), tail: end('tailEnd') };
}

// ---------- placeholders, layouts, masters -------------------------------------------------------------------------

interface Ph {
  type: string;
  idx?: string;
  node: XNode;
}

interface MasterInfo {
  part: Part;
  theme: Theme;
  map: Record<string, string>;
  phs: Ph[];
  title: XNode | null;
  body: XNode | null;
  other: XNode | null;
}

interface LayoutInfo {
  part: Part;
  master: MasterInfo;
  map: Record<string, string> | null;
  phs: Ph[];
  showMasterSp: boolean;
}

function phOf(sp: XNode): { type: string; idx?: string } | null {
  const nv = sp.children.find((c) => c.name.startsWith('nv'));
  const ph = path(nv, 'nvPr', 'ph');
  if (!ph) return null;
  return { type: ph.attrs.type ?? 'body', idx: ph.attrs.idx };
}

function collectPhs(tree: XNode | null): Ph[] {
  const out: Ph[] = [];
  for (const sp of tree?.children ?? []) {
    const ph = phOf(sp);
    if (ph) out.push({ ...ph, node: sp });
  }
  return out;
}

const TITLE_TYPES = new Set(['title', 'ctrTitle']);
const BODY_TYPES = new Set(['body', 'subTitle', 'obj']);

/** The layout's placeholder a slide's one inherits from: by `idx`, else by type (a title — a centred title too). */
function matchLayoutPh(phs: Ph[], ph: { type: string; idx?: string }): Ph | null {
  if (ph.idx !== undefined) {
    const byIdx = phs.find((p) => p.idx === ph.idx);
    if (byIdx) return byIdx;
  }
  const same = phs.find((p) => p.type === ph.type);
  if (same) return same;
  if (TITLE_TYPES.has(ph.type)) return phs.find((p) => TITLE_TYPES.has(p.type)) ?? null;
  return null;
}

/** The master's placeholder: by type, a subtitle and an object — the body. */
function matchMasterPh(phs: Ph[], type: string): Ph | null {
  const t = TITLE_TYPES.has(type) ? 'title' : BODY_TYPES.has(type) ? 'body' : type;
  return phs.find((p) => p.type === t) ?? (BODY_TYPES.has(type) ? (phs.find((p) => p.type === 'body') ?? null) : null);
}

// ---------- reading a deck -----------------------------------------------------------------------------------------

interface DeckCtx {
  reader: Reader;
  defaultText: XNode | null;
  tableStyles: Map<string, XNode>;
  masters: Map<string, Promise<MasterInfo | null>>;
  layouts: Map<string, Promise<LayoutInfo | null>>;
}

/** The deck; throws when the file has no presentation in it. */
export async function readDeck(src: PptxSource, signal?: { aborted: boolean }): Promise<Deck> {
  const reader = new Reader(src);
  let presPath = 'ppt/presentation.xml';
  // the package's own relations name the main part (a ppsx, a potx keep it at the same place, but a file may not)
  const relsText = await src.text('_rels/.rels');
  const relsXml = relsText ? parseXml(relsText) : null;
  for (const r of kids(relsXml, 'Relationship')) if ((r.attrs.Type ?? '').endsWith('/officeDocument')) presPath = resolvePath('', r.attrs.Target ?? presPath);
  const pres = await reader.part(presPath);
  if (!pres || pres.xml.name !== 'presentation') throw new Error('в файле нет презентации');
  const sz = child(pres.xml, 'sldSz');
  const w = px(num(sz, 'cx'), 960);
  const h = px(num(sz, 'cy'), 540);
  const tsRel = relOfType(pres, '/tableStyles');
  const tsPart = tsRel ? await reader.part(tsRel.target) : null;
  const tableStyles = new Map<string, XNode>();
  for (const s of kids(tsPart?.xml, 'tblStyle')) if (s.attrs.styleId) tableStyles.set(s.attrs.styleId.toUpperCase(), s);
  const ctx: DeckCtx = { reader, defaultText: child(pres.xml, 'defaultTextStyle'), tableStyles, masters: new Map(), layouts: new Map() };
  const ids = kids(child(pres.xml, 'sldIdLst'), 'sldId');
  const slides: SlideModel[] = [];
  for (let i = 0; i < ids.length; i++) {
    if (signal?.aborted) break;
    const rel = pres.rels.get(ids[i].attrs['r:id'] ?? '');
    if (!rel || rel.external) continue;
    const slide = await readSlide(ctx, rel.target, slides.length + 1);
    if (slide) slides.push(slide);
  }
  return { w, h, slides };
}

async function master(ctx: DeckCtx, p: string): Promise<MasterInfo | null> {
  let got = ctx.masters.get(p);
  if (!got) {
    got = (async () => {
      const part = await ctx.reader.part(p);
      if (!part) return null;
      const themeRel = relOfType(part, '/theme');
      const theme = readTheme(themeRel ? await ctx.reader.part(themeRel.target) : null);
      const tx = child(part.xml, 'txStyles');
      return {
        part,
        theme,
        map: readClrMap(child(part.xml, 'clrMap')) ?? DEFAULT_MAP,
        phs: collectPhs(path(part.xml, 'cSld', 'spTree')),
        title: child(tx, 'titleStyle'),
        body: child(tx, 'bodyStyle'),
        other: child(tx, 'otherStyle'),
      };
    })();
    ctx.masters.set(p, got);
  }
  return got;
}

async function layout(ctx: DeckCtx, p: string): Promise<LayoutInfo | null> {
  let got = ctx.layouts.get(p);
  if (!got) {
    got = (async () => {
      const part = await ctx.reader.part(p);
      if (!part) return null;
      const mRel = relOfType(part, '/slideMaster');
      const m = mRel ? await master(ctx, mRel.target) : null;
      if (!m) return null;
      return {
        part,
        master: m,
        map: readClrMap(path(part.xml, 'clrMapOvr', 'overrideClrMapping')),
        phs: collectPhs(path(part.xml, 'cSld', 'spTree')),
        showMasterSp: bool(part.xml, 'showMasterSp') ?? true,
      };
    })();
    ctx.layouts.set(p, got);
  }
  return got;
}

/** What a shape is read against: its part (links), colours, the layout and master of its slide, the slide's number. */
interface ShapeCtx {
  deck: DeckCtx;
  part: Part;
  color: ColorCtx;
  layout: LayoutInfo | null;
  master: MasterInfo;
  /** the slide's own shapes: placeholders inherit; the layout's and master's: they are drawn as they are */
  onSlide: boolean;
  number: number;
}

function paragraphs(shape: XNode) {
  return kids(child(shape, 'txBody'), 'p').map((p) =>
    p.children.map((r) => r.name === 'br' ? '\n' : kidsText(r)).join(''),
  ).join('\n').trim();
}

/** Notes use their own relationship, independent of slide order or the slide part's number. */
async function slideNotes(reader: Reader, slide: Part): Promise<string> {
  const rel = relOfType(slide, '/notesSlide');
  if (rel?.external) return '';
  const fallback = /^ppt\/slides\/slide(\d+)\.xml$/.exec(slide.path);
  const target = rel?.target ?? (fallback && `ppt/notesSlides/notesSlide${fallback[1]}.xml`);
  if (!target) return '';
  try {
    const notes = await reader.part(target);
    const tree = path(notes?.xml, 'cSld', 'spTree');
    return kids(tree, 'sp').filter((s) => {
      const ph = phOf(s);
      return !ph || ph.type === 'body';
    }).map(paragraphs).filter(Boolean).join('\n\n');
  } catch {
    return ''; // a damaged optional part must not cost the slide itself
  }
}

async function readSlide(deck: DeckCtx, p: string, number: number): Promise<SlideModel | null> {
  const part = await deck.reader.part(p);
  if (!part || part.xml.name !== 'sld') return null;
  const lRel = relOfType(part, '/slideLayout');
  const lay = lRel ? await layout(deck, lRel.target) : null;
  const m = lay?.master ?? null;
  const tree = path(part.xml, 'cSld', 'spTree');
  const title = collectPhs(tree)
    .filter((ph) => TITLE_TYPES.has(ph.type) || (lay && TITLE_TYPES.has(matchLayoutPh(lay.phs, ph)?.type ?? '')))
    .map((ph) => paragraphs(ph.node)).find(Boolean) ?? '';
  const meta = { number, title, notes: await slideNotes(deck.reader, part), hidden: bool(part.xml, 'show') === false };
  if (!m) return { ...meta, bg: null, items: [] };
  const map = readClrMap(path(part.xml, 'clrMapOvr', 'overrideClrMapping')) ?? lay?.map ?? m.map;
  const color: ColorCtx = { theme: m.theme, map };
  const base = { deck, color, layout: lay, master: m, number };
  // the background: the slide's own, else its layout's, else the master's
  let bg: Fill | null = null;
  for (const [pt, holder] of [
    [part, part.xml],
    [lay?.part ?? null, lay?.part.xml ?? null],
    [m.part, m.part.xml],
  ] as const) {
    const b = path(holder, 'cSld', 'bg');
    if (!b || !pt) continue;
    const bgPr = child(b, 'bgPr');
    bg = bgPr ? readFill(fillEl(bgPr), color, pt) : styleFill(child(b, 'bgRef'), color, pt);
    break;
  }
  const items: Item[] = [];
  const showMaster = bool(part.xml, 'showMasterSp') ?? true;
  if (showMaster && lay) {
    if (lay.showMasterSp) items.push(...(await readTree(path(m.part.xml, 'cSld', 'spTree'), { ...base, part: m.part, onSlide: false }, null)));
    items.push(...(await readTree(path(lay.part.xml, 'cSld', 'spTree'), { ...base, part: lay.part, onSlide: false }, null)));
  }
  items.push(...(await readTree(path(part.xml, 'cSld', 'spTree'), { ...base, part, onSlide: true }, null)));
  return { ...meta, bg, items };
}

/** A tree of shapes (`spTree`, a group's content) → items; a group maps its children's coordinates to the slide's. */
async function readTree(tree: XNode | null, ctx: ShapeCtx, group: GroupMap | null): Promise<Item[]> {
  const out: Item[] = [];
  for (const n of tree?.children ?? []) {
    const nodes = n.name === 'AlternateContent' ? alternate(n) : [n];
    for (const el of nodes) {
      const item = await readItem(el, ctx, group);
      if (item) out.push(item);
    }
  }
  return out;
}

/** A group's map of its children's coordinates (in EMU) onto the slide's px, and its fill for `grpFill`. */
interface GroupMap {
  map(x: number, y: number, w: number, h: number): { x: number; y: number; w: number; h: number };
  fill: Fill | null;
}

function readXfrm(xfrm: XNode | null, group: GroupMap | null): Box | null {
  const off = child(xfrm, 'off');
  const ext = child(xfrm, 'ext');
  if (!off || !ext) return null;
  const raw = { x: num(off, 'x') ?? 0, y: num(off, 'y') ?? 0, w: num(ext, 'cx') ?? 0, h: num(ext, 'cy') ?? 0 };
  const m = group ? group.map(raw.x, raw.y, raw.w, raw.h) : { x: px(raw.x), y: px(raw.y), w: px(raw.w), h: px(raw.h) };
  return { ...m, rot: (num(xfrm, 'rot') ?? 0) / 60000, flipH: bool(xfrm, 'flipH') ?? false, flipV: bool(xfrm, 'flipV') ?? false };
}

async function readItem(n: XNode, ctx: ShapeCtx, group: GroupMap | null): Promise<Item | null> {
  switch (n.name) {
    case 'sp':
    case 'cxnSp':
      return readShape(n, ctx, group);
    case 'pic':
      return readPic(n, ctx, group);
    case 'grpSp':
      return readGroup(n, ctx, group);
    case 'graphicFrame':
      return readFrame(n, ctx, group);
    default:
      return null;
  }
}

async function readGroup(n: XNode, ctx: ShapeCtx, parent: GroupMap | null): Promise<Item | null> {
  const pr = child(n, 'grpSpPr');
  const xfrm = child(pr, 'xfrm');
  const box = readXfrm(xfrm, parent);
  const off = child(xfrm, 'off');
  const ext = child(xfrm, 'ext');
  const chOff = child(xfrm, 'chOff');
  const chExt = child(xfrm, 'chExt');
  const gx = num(off, 'x') ?? 0;
  const gy = num(off, 'y') ?? 0;
  const sx = (num(chExt, 'cx') ?? 0) > 0 ? (num(ext, 'cx') ?? 0) / (num(chExt, 'cx') as number) : 1;
  const sy = (num(chExt, 'cy') ?? 0) > 0 ? (num(ext, 'cy') ?? 0) / (num(chExt, 'cy') as number) : 1;
  const cx0 = num(chOff, 'x') ?? 0;
  const cy0 = num(chOff, 'y') ?? 0;
  const fill = readFill(fillEl(pr), ctx.color, ctx.part, parent?.fill ?? null);
  const map: GroupMap = {
    fill,
    map: (x, y, w, h) => {
      const inGroup = { x: gx + (x - cx0) * sx, y: gy + (y - cy0) * sy, w: w * sx, h: h * sy };
      return parent ? parent.map(inGroup.x, inGroup.y, inGroup.w, inGroup.h) : { x: px(inGroup.x), y: px(inGroup.y), w: px(inGroup.w), h: px(inGroup.h) };
    },
  };
  const children = await readTree(n, ctx, map);
  if (children.length === 0) return null;
  return { kind: 'group', box: box ?? { x: 0, y: 0, w: 0, h: 0, rot: 0, flipH: false, flipV: false }, children };
}

function readGeom(spPr: XNode | null): Geom | null {
  const prst = child(spPr, 'prstGeom');
  if (prst) {
    const adj: Record<string, number> = {};
    for (const gd of kids(child(prst, 'avLst'), 'gd')) {
      const m = /^val\s+(-?\d+)/.exec(gd.attrs.fmla ?? '');
      if (gd.attrs.name && m) adj[gd.attrs.name] = Number(m[1]);
    }
    return { prst: prst.attrs.prst ?? 'rect', adj };
  }
  const cust = child(spPr, 'custGeom');
  if (cust) {
    const paths = kids(child(cust, 'pathLst'), 'path')
      .map(custPath)
      .filter((p): p is CustPath => p !== null);
    return paths.length ? { paths } : { prst: 'rect', adj: {} };
  }
  return null;
}

/** A custom geometry's path → SVG path data in its own units (numbers only; a path by guide names is skipped). */
export function custPath(p: XNode): CustPath | null {
  const w = num(p, 'w') ?? 0;
  const h = num(p, 'h') ?? 0;
  const d: string[] = [];
  let cur = { x: 0, y: 0 };
  const pt = (n: XNode | null) => {
    const x = Number(n?.attrs.x);
    const y = Number(n?.attrs.y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  };
  for (const c of p.children) {
    if (c.name === 'moveTo' || c.name === 'lnTo') {
      const q = pt(child(c, 'pt'));
      if (!q) return null;
      d.push(`${c.name === 'moveTo' ? 'M' : 'L'}${q.x} ${q.y}`);
      cur = q;
    } else if (c.name === 'cubicBezTo' || c.name === 'quadBezTo') {
      const ps = kids(c, 'pt').map(pt);
      if (ps.some((q) => !q) || ps.length !== (c.name === 'cubicBezTo' ? 3 : 2)) return null;
      const qs = ps as { x: number; y: number }[];
      d.push(`${c.name === 'cubicBezTo' ? 'C' : 'Q'}${qs.map((q) => `${q.x} ${q.y}`).join(' ')}`);
      cur = qs[qs.length - 1];
    } else if (c.name === 'arcTo') {
      const wR = Number(c.attrs.wR);
      const hR = Number(c.attrs.hR);
      const st = Number(c.attrs.stAng) / 60000;
      const sw = Number(c.attrs.swAng) / 60000;
      if (![wR, hR, st, sw].every(Number.isFinite)) return null;
      const arc = arcTo(cur, wR, hR, st, sw);
      d.push(arc.d);
      cur = arc.end;
    } else if (c.name === 'close') d.push('Z');
  }
  if (d.length === 0) return null;
  return { w, h, fill: p.attrs.fill !== 'none', stroke: p.attrs.stroke !== '0' && p.attrs.stroke !== 'false', d: d.join(' ') };
}

/** A point of an ellipse at a «visual» angle (as OOXML measures it) from its centre. */
function ellipseAt(wR: number, hR: number, deg: number): { x: number; y: number } {
  const a = (deg * Math.PI) / 180;
  const t = Math.atan2(wR * Math.sin(a), hR * Math.cos(a));
  return { x: wR * Math.cos(t), y: hR * Math.sin(t) };
}

/** OOXML `arcTo` from the current point → SVG arc commands and where it ends. */
export function arcTo(cur: { x: number; y: number }, wR: number, hR: number, stDeg: number, swDeg: number): { d: string; end: { x: number; y: number } } {
  const s = ellipseAt(wR, hR, stDeg);
  const c = { x: cur.x - s.x, y: cur.y - s.y };
  const parts: string[] = [];
  let left = swDeg;
  let at = stDeg;
  let end = cur;
  // SVG cannot draw a whole ellipse in one arc: halves
  while (Math.abs(left) > 1e-9) {
    const step = Math.abs(left) > 180 ? 180 * Math.sign(left) : left;
    const e = ellipseAt(wR, hR, at + step);
    end = { x: c.x + e.x, y: c.y + e.y };
    parts.push(`A${wR} ${hR} 0 0 ${step > 0 ? 1 : 0} ${round(end.x)} ${round(end.y)}`);
    at += step;
    left -= step;
  }
  return { d: parts.join(' '), end };
}

const round = (v: number) => Math.round(v * 1000) / 1000;

function shapeStyle(n: XNode, ctx: ShapeCtx) {
  const style = child(n, 'style');
  const lnRef = child(style, 'lnRef');
  const lnIdx = num(lnRef, 'idx') ?? 0;
  return {
    fill: child(style, 'fillRef'),
    lnStyle: lnIdx > 0 ? (ctx.color.theme.lines[lnIdx - 1] ?? null) : null,
    lnColor: colorIn(lnRef, ctx.color),
    font: child(style, 'fontRef'),
  };
}

async function readShape(n: XNode, ctx: ShapeCtx, group: GroupMap | null): Promise<Item | null> {
  const ph = phOf(n);
  // the layout's and master's placeholders are drawn by the slides that fill them, never by themselves
  if (ph && !ctx.onSlide) return null;
  const lph = ph && ctx.layout ? matchLayoutPh(ctx.layout.phs, ph) : null;
  const mph = ph ? matchMasterPh(ctx.master.phs, lph?.type ?? ph.type) : null;
  const chain = [n, lph?.node, mph?.node].filter((x): x is XNode => !!x);
  const spPr = child(n, 'spPr');
  let box: Box | null = null;
  for (const s of chain) {
    box = readXfrm(path(s, 'spPr', 'xfrm'), s === n ? group : null);
    if (box) break;
  }
  if (!box) return null;
  const style = shapeStyle(n, ctx);
  let fill: Fill | null = null;
  let fillSaid = false;
  for (const s of chain) {
    const el = fillEl(child(s, 'spPr'));
    if (el) {
      fill = readFill(el, ctx.color, ctx.part, group?.fill ?? null);
      fillSaid = true;
      break;
    }
  }
  if (!fillSaid) fill = styleFill(style.fill, ctx.color, ctx.part);
  const lnOwn = chain.map((s) => path(s, 'spPr', 'ln')).find((x) => !!x) ?? null;
  const line = readLine(lnOwn, style.lnStyle, ctx.color, style.lnColor);
  const geom = readGeom(spPr) ?? chain.map((s) => readGeom(child(s, 'spPr'))).find((g) => !!g) ?? { prst: 'rect', adj: {} };
  const text = readText(n, chain, ph, ctx, style.font);
  if (ph && !fill && !line && !text) return null;
  return { kind: 'shape', box, geom, fill, line, text };
}

async function readPic(n: XNode, ctx: ShapeCtx, group: GroupMap | null): Promise<Item | null> {
  const ph = phOf(n);
  const lph = ph && ctx.layout ? matchLayoutPh(ctx.layout.phs, ph) : null;
  const spPr = child(n, 'spPr');
  const box = readXfrm(child(spPr, 'xfrm'), group) ?? (lph ? readXfrm(path(lph.node, 'spPr', 'xfrm'), null) : null);
  if (!box) return null;
  const blipFill = child(n, 'blipFill');
  const id = child(blipFill, 'blip')?.attrs['r:embed'];
  const rel = id ? ctx.part.rels.get(id) : undefined;
  const src = rel && !rel.external ? rel.target : null;
  const r = child(blipFill, 'srcRect');
  const c = (k: string) => (num(r, k) ?? 0) / 100000;
  const style = shapeStyle(n, ctx);
  return {
    kind: 'pic',
    box,
    src,
    crop: { l: c('l'), t: c('t'), r: c('r'), b: c('b') },
    geom: readGeom(spPr) ?? { prst: 'rect', adj: {} },
    line: readLine(child(spPr, 'ln'), style.lnStyle, ctx.color, style.lnColor),
  };
}

async function readFrame(n: XNode, ctx: ShapeCtx, group: GroupMap | null): Promise<Item | null> {
  const box = readXfrm(child(n, 'xfrm'), group);
  if (!box) return null;
  const data = path(n, 'graphic', 'graphicData');
  const tbl = child(data, 'tbl');
  if (tbl) return readTable(tbl, box, ctx);
  const chartRef = child(data, 'chart');
  if (chartRef) {
    const rel = ctx.part.rels.get(chartRef.attrs['r:id'] ?? '');
    const part = rel && !rel.external ? await ctx.deck.reader.part(rel.target) : null;
    return { kind: 'chart', box, chart: part ? readChart(part.xml, ctx.color) : null };
  }
  const relIds = child(data, 'relIds');
  if (relIds) return readDiagram(relIds, box, ctx);
  // an embedded object (a workbook, an equation): its picture
  const pic = find(data, 'pic');
  if (pic) {
    const item = await readPic(pic, ctx, null);
    if (item && item.kind === 'pic') return { ...item, box };
  }
  return null;
}

/** SmartArt: PowerPoint keeps a drawing of it (shapes, as a slide's) — drawn in the frame's place. */
async function readDiagram(relIds: XNode, box: Box, ctx: ShapeCtx): Promise<Item | null> {
  const dmRel = ctx.part.rels.get(relIds.attrs['r:dm'] ?? '');
  const dm = dmRel && !dmRel.external ? await ctx.deck.reader.part(dmRel.target) : null;
  const drawingId = find(dm?.xml, 'dataModelExt')?.attrs.relId;
  let rel = drawingId ? ctx.part.rels.get(drawingId) : undefined;
  if (!rel) {
    // the drawing of the only diagram on the slide
    const drawings = [...ctx.part.rels.values()].filter((r) => r.type.endsWith('/diagramDrawing'));
    if (drawings.length === 1) rel = drawings[0];
  }
  const drawing = rel && !rel.external ? await ctx.deck.reader.part(rel.target) : null;
  const tree = child(drawing?.xml, 'spTree');
  if (!drawing || !tree) return null;
  const x0 = box.x * EMU_PX;
  const y0 = box.y * EMU_PX;
  const map: GroupMap = { fill: null, map: (x, y, w, h) => ({ x: px(x0 + x), y: px(y0 + y), w: px(w), h: px(h) }) };
  const children = await readTree(tree, { ...ctx, part: drawing, onSlide: false }, map);
  return children.length ? { kind: 'group', box: { ...box, rot: 0, flipH: false, flipV: false }, children } : null;
}

// ---------- text ---------------------------------------------------------------------------------------------------

/** Where a paragraph of a level looks for its properties, most specific first. */
type LevelSource = XNode | null;

function levelOf(list: XNode | null, lvl: number): XNode[] {
  if (!list) return [];
  const own = child(list, `lvl${lvl + 1}pPr`);
  const dflt = child(list, 'defPPr');
  return [own, dflt].filter((x): x is XNode => !!x);
}

interface TextCtx {
  ctx: ShapeCtx;
  /** list styles, most specific first: the shape's, the layout's placeholder's, the master's, the master's text styles */
  lists: LevelSource[];
  /** the theme style's font and colour (`p:style/a:fontRef`) — under the shape's own lists, over the master's */
  fontRef: XNode | null;
  fontRefAt: number;
  /** the text of a table cell: bold, italic, a colour of the table style */
  cellText?: { bold?: boolean; italic?: boolean; color?: Rgba | null; font?: string };
}

function readText(n: XNode, chain: XNode[], ph: { type: string } | null, ctx: ShapeCtx, fontRef: XNode | null): TextModel | null {
  const body = child(n, 'txBody');
  if (!body) return null;
  const m = ctx.master;
  const lists: LevelSource[] = chain.map((s) => path(s, 'txBody', 'lstStyle'));
  const fontRefAt = lists.length;
  if (ph) {
    lists.push(TITLE_TYPES.has(ph.type) ? m.title : BODY_TYPES.has(ph.type) ? m.body : m.other);
    lists.push(ctx.deck.defaultText);
  } else {
    lists.push(ctx.deck.defaultText, m.other);
  }
  const bodyPrs = chain.map((s) => path(s, 'txBody', 'bodyPr')).filter((x): x is XNode => !!x);
  return readTextBody(body, bodyPrs, { ctx, lists, fontRef, fontRefAt });
}

function pick<T>(nodes: (XNode | null | undefined)[], get: (n: XNode) => T | undefined): T | undefined {
  for (const n of nodes) {
    if (!n) continue;
    const v = get(n);
    if (v !== undefined) return v;
  }
  return undefined;
}

function readTextBody(body: XNode, bodyPrs: XNode[], t: TextCtx): TextModel | null {
  const at = (k: string) => pick(bodyPrs, (b) => num(b, k));
  const anchorRaw = pick(bodyPrs, (b) => b.attrs.anchor);
  const anchor = anchorRaw === 'ctr' || anchorRaw === 'b' ? anchorRaw : 't';
  const autofit = child(bodyPrs[0] ?? null, 'normAutofit');
  const fontScale = (num(autofit, 'fontScale') ?? 100000) / 100000;
  const lineReduce = (num(autofit, 'lnSpcReduction') ?? 0) / 100000;
  const paras: ParaModel[] = [];
  const counters: number[] = [];
  let any = false;
  for (const p of kids(body, 'p')) {
    const para = readPara(p, t, counters);
    if (para.runs.some((r) => !r.br && r.text.trim() !== '')) any = true;
    paras.push(para);
  }
  if (!any) return null;
  return {
    anchor,
    inset: { l: px(at('lIns'), 9.6), t: px(at('tIns'), 4.8), r: px(at('rIns'), 9.6), b: px(at('bIns'), 4.8) },
    wrap: pick(bodyPrs, (b) => b.attrs.wrap) !== 'none',
    vert: pick(bodyPrs, (b) => b.attrs.vert) ?? 'horz',
    paras,
    fontScale: fontScale > 0 ? fontScale : 1,
    lineReduce,
  };
}

const ALIGN: Record<string, ParaModel['align']> = {
  l: 'left',
  ctr: 'center',
  r: 'right',
  just: 'justify',
  dist: 'justify',
  justLow: 'justify',
  thaiDist: 'justify',
};

function spacingOf(n: XNode | null): Spacing | undefined {
  if (!n) return undefined;
  const pct = num(child(n, 'spcPct'), 'val');
  if (pct !== undefined) return { pct: pct / 1000 };
  const pts = num(child(n, 'spcPts'), 'val');
  if (pts !== undefined) return { pt: pts / 100 };
  return undefined;
}

function readPara(p: XNode, t: TextCtx, counters: number[]): ParaModel {
  const pPr = child(p, 'pPr');
  const lvl = Math.min(8, Math.max(0, num(pPr, 'lvl') ?? 0));
  const upperLv = t.lists.slice(0, t.fontRefAt).flatMap((l) => levelOf(l, lvl));
  const lowerLv = t.lists.slice(t.fontRefAt).flatMap((l) => levelOf(l, lvl));
  const pprs = [pPr, ...upperLv, ...lowerLv];
  const lv = { upper: upperLv.map((l) => child(l, 'defRPr')), lower: lowerLv.map((l) => child(l, 'defRPr')) };
  const runs: RunModel[] = [];
  for (const r of p.children) {
    if (r.name === 'r' || r.name === 'fld') {
      let text = child(r, 't')?.text ?? '';
      if (r.name === 'fld' && r.attrs.type === 'slidenum') text = String(t.ctx.number);
      runs.push(readRun(child(r, 'rPr'), lv, text, t));
    } else if (r.name === 'br') {
      runs.push({ ...readRun(child(r, 'rPr'), lv, '', t), br: true });
    }
  }
  const endSize = readRun(child(p, 'endParaRPr'), lv, '', t).size;
  // the bullet: the first list that says anything about it decides its kind
  const kindNode = pick(pprs, (n) => n.children.find((c) => c.name === 'buNone' || c.name === 'buChar' || c.name === 'buAutoNum' || c.name === 'buBlip'));
  let bullet: BulletModel | null = null;
  const hasText = runs.some((r) => !r.br && r.text !== '');
  while (counters.length > lvl + 1) counters.pop();
  if (kindNode && hasText && (kindNode.name === 'buChar' || kindNode.name === 'buAutoNum')) {
    const fontNode = pick(pprs, (n) => child(n, 'buFont') ?? undefined);
    const font = fontNode?.attrs.typeface;
    const clrNode = pick(pprs, (n) => (child(n, 'buClrTx') ? null : (child(n, 'buClr') ?? undefined)));
    const color = clrNode ? (colorIn(clrNode, t.ctx.color) ?? undefined) : undefined;
    const szPct = pick(pprs, (n) => num(child(n, 'buSzPct'), 'val'));
    let text: string;
    if (kindNode.name === 'buChar') {
      text = bulletChar(kindNode.attrs.char ?? '•', font);
      counters[lvl] = 0;
    } else {
      const start = num(kindNode, 'startAt') ?? 1;
      counters[lvl] = (counters[lvl] ?? 0) + 1;
      text = autoNumber(kindNode.attrs.type ?? 'arabicPeriod', start + counters[lvl] - 1);
    }
    bullet = {
      text,
      font: font && !/wingdings|symbol|webdings/i.test(font) ? themeFont(font, t.ctx) : undefined,
      color,
      sizePct: szPct !== undefined ? szPct / 1000 : 100,
    };
  } else if (hasText) counters[lvl] = 0;
  const marL = pick(pprs, (n) => num(n, 'marL'));
  const indent = pick(pprs, (n) => num(n, 'indent'));
  return {
    align: ALIGN[pick(pprs, (n) => n.attrs.algn) ?? 'l'] ?? 'left',
    marL: px(marL),
    indent: px(indent),
    line: pick(pprs, (n) => spacingOf(child(n, 'lnSpc'))) ?? { pct: 100 },
    before: pick(pprs, (n) => spacingOf(child(n, 'spcBef'))) ?? { pt: 0 },
    after: pick(pprs, (n) => spacingOf(child(n, 'spcAft'))) ?? { pt: 0 },
    bullet,
    runs,
    endSize,
    rtl: pick(pprs, (n) => bool(n, 'rtl')) ?? false,
  };
}

/** A bullet of a symbol font (Wingdings, Symbol) → the same look in Unicode: a phone has no Wingdings. */
export function bulletChar(ch: string, font: string | undefined): string {
  if (!font || !/wingdings|symbol|webdings/i.test(font)) return ch;
  const map: Record<string, string> = {
    '§': '▪',
    Ø: '➢',
    ü: '✓',
    q: '❑',
    v: '❖',
    n: '■',
    l: '●',
    o: '○',
    Ü: '➔',
    à: '➔',
    è: '➔',
    ð: '⇒',
    '·': '•',
    '': '•',
    '': '▪',
    '': '➢',
    '': '✓',
    '': '❖',
    '': '■',
    '': '●',
  };
  return map[ch] ?? '•';
}

/** `arabicPeriod` 3 → «3.», `alphaLcParenR` 2 → «b)», `romanUcPeriod` 4 → «IV.». */
export function autoNumber(type: string, n: number): string {
  let core: string;
  if (type.startsWith('alphaLc')) core = alpha(n).toLowerCase();
  else if (type.startsWith('alphaUc')) core = alpha(n);
  else if (type.startsWith('romanLc')) core = roman(n).toLowerCase();
  else if (type.startsWith('romanUc')) core = roman(n);
  else if (type.startsWith('circleNum')) core = n >= 1 && n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : String(n);
  else core = String(n);
  if (type.endsWith('ParenBoth')) return `(${core})`;
  if (type.endsWith('ParenR')) return `${core})`;
  if (type.endsWith('Period')) return `${core}.`;
  if (type.endsWith('Minus')) return `- ${core} -`;
  return core;
}

function alpha(n: number): string {
  let s = '';
  let k = Math.max(1, n);
  while (k > 0) {
    k--;
    s = String.fromCharCode(65 + (k % 26)) + s;
    k = Math.floor(k / 26);
  }
  return s;
}

function roman(n: number): string {
  if (n <= 0 || n >= 4000) return String(n);
  const t: [number, string][] = [
    [1000, 'M'],
    [900, 'CM'],
    [500, 'D'],
    [400, 'CD'],
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let s = '';
  let k = n;
  for (const [v, r] of t)
    while (k >= v) {
      s += r;
      k -= v;
    }
  return s;
}

/** `+mn-lt` → the theme's body font, `+mj-lt` → its headings' font; a name as it is. */
function themeFont(face: string, ctx: ShapeCtx): string {
  if (face.startsWith('+mj')) return ctx.color.theme.major;
  if (face.startsWith('+mn')) return ctx.color.theme.minor;
  return face;
}

/**
 * A run's properties: its own `rPr`, then the list styles over the theme style's font (the shape's, the layout's and
 * master's placeholders'), then that font or a table style's text, then the master's and the deck's default styles.
 */
function readRun(own: XNode | null, lv: { upper: (XNode | null)[]; lower: (XNode | null)[] }, text: string, t: TextCtx): RunModel {
  const upper = [own, ...lv.upper];
  const lower = lv.lower;
  const ref = t.fontRef;
  const cell = t.cellText;
  const get = <T>(f: (n: XNode) => T | undefined, mid?: T) => pick(upper, f) ?? mid ?? pick(lower, f);
  const colorOfFill = (el: XNode | undefined): Rgba | null | undefined => {
    if (!el) return undefined;
    if (el.name === 'solidFill') return colorIn(el, t.ctx.color);
    if (el.name === 'gradFill') return colorIn(find(el, 'gs'), t.ctx.color);
    if (el.name === 'noFill') return { r: 0, g: 0, b: 0, a: 0 };
    return undefined;
  };
  const ownColor = pick(upper, (n) => colorOfFill(fillEl(n)) ?? undefined);
  const midColor = cell?.color ?? (ref ? colorIn(ref, t.ctx.color) : null) ?? undefined;
  let color: Rgba | null = ownColor ?? midColor ?? pick(lower, (n) => colorOfFill(fillEl(n)) ?? undefined) ?? null;
  const hl = own ? child(own, 'hlinkClick') : null;
  const hrel = hl ? t.ctx.part.rels.get(hl.attrs['r:id'] ?? '') : undefined;
  const href = hrel?.external && /^(https?:|mailto:)/i.test(hrel.target) ? hrel.target : undefined;
  if (href && !ownColor) color = t.ctx.color.theme.colors[t.ctx.color.map.hlink ?? 'hlink'] ?? color;
  const refFace = ref && (ref.attrs.idx === 'major' || ref.attrs.idx === 'minor') ? (ref.attrs.idx === 'major' ? '+mj-lt' : '+mn-lt') : undefined;
  const face = get((n) => child(n, 'latin')?.attrs.typeface || undefined, cell?.font ?? refFace);
  const u = get((n) => n.attrs.u);
  const strike = get((n) => n.attrs.strike);
  const cap = get((n) => n.attrs.cap);
  return {
    text,
    size: (get((n) => num(n, 'sz')) ?? 1800) / 100,
    bold: get((n) => bool(n, 'b'), cell?.bold) ?? false,
    italic: get((n) => bool(n, 'i'), cell?.italic) ?? false,
    underline: !!u && u !== 'none',
    strike: !!strike && strike !== 'noStrike',
    color,
    font: themeFont(face ?? '+mn-lt', t.ctx),
    baseline: (get((n) => num(n, 'baseline')) ?? 0) / 1000,
    caps: cap === 'all' ? 'all' : cap === 'small' ? 'small' : 'none',
    spacing: (get((n) => num(n, 'spc')) ?? 0) / 100,
    highlight: colorIn(own ? child(own, 'highlight') : null, t.ctx.color),
    href,
  };
}

// ---------- tables -------------------------------------------------------------------------------------------------

const BUILTIN_STYLES: Record<string, { accent: string; kind: 'medium2' | 'grid' | 'none' }> = {
  '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}': { accent: 'accent1', kind: 'medium2' },
  '{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}': { accent: 'dk1', kind: 'medium2' },
  '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE8}': { accent: 'accent2', kind: 'medium2' },
  '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}': { accent: 'accent3', kind: 'medium2' },
  '{00A15C55-8517-42AA-B614-E9B94910E393}': { accent: 'accent4', kind: 'medium2' },
  '{7DF18680-E054-41AD-8BC1-D1AEF772440D}': { accent: 'accent5', kind: 'medium2' },
  '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}': { accent: 'accent6', kind: 'medium2' },
  '{5940675A-B579-460E-94D1-54222C63F5DA}': { accent: 'tx1', kind: 'grid' },
  '{2D5ABB26-0587-4C30-8999-92F81FD0307C}': { accent: 'tx1', kind: 'none' },
};

/** PowerPoint's own table styles that a file names without writing them down (python-pptx's default among them). */
function builtinStyle(id: string): XNode | null {
  const b = BUILTIN_STYLES[id.toUpperCase()];
  if (!b || b.kind === 'none') return null;
  const ln = (w: number, c: string) => `<ln w="${w}"><solidFill><schemeClr val="${c}"/></solidFill></ln>`;
  if (b.kind === 'grid') {
    const all = ['left', 'right', 'top', 'bottom', 'insideH', 'insideV'].map((s) => `<${s}>${ln(12700, 'tx1')}</${s}>`).join('');
    return parseXml(`<tblStyle><wholeTbl><tcTxStyle><schemeClr val="tx1"/></tcTxStyle><tcStyle><tcBdr>${all}</tcBdr></tcStyle></wholeTbl></tblStyle>`);
  }
  const a = b.accent;
  const fill = (tint?: number) => `<fill><solidFill><schemeClr val="${a}">${tint ? `<tint val="${tint}"/>` : ''}</schemeClr></solidFill></fill>`;
  const all = ['left', 'right', 'top', 'bottom', 'insideH', 'insideV'].map((s) => `<${s}>${ln(12700, 'lt1')}</${s}>`).join('');
  const strong = `<tcTxStyle b="on"><fontRef idx="minor"/><schemeClr val="lt1"/></tcTxStyle>`;
  return parseXml(
    `<tblStyle><wholeTbl><tcTxStyle><fontRef idx="minor"/><schemeClr val="dk1"/></tcTxStyle><tcStyle><tcBdr>${all}</tcBdr>${fill(20000)}</tcStyle></wholeTbl>` +
      `<band1H><tcStyle>${fill(40000)}</tcStyle></band1H><band1V><tcStyle>${fill(40000)}</tcStyle></band1V>` +
      `<lastCol>${strong}<tcStyle>${fill()}</tcStyle></lastCol><firstCol>${strong}<tcStyle>${fill()}</tcStyle></firstCol>` +
      `<lastRow>${strong}<tcStyle><tcBdr><top>${ln(38100, 'lt1')}</top></tcBdr>${fill()}</tcStyle></lastRow>` +
      `<firstRow>${strong}<tcStyle><tcBdr><bottom>${ln(38100, 'lt1')}</bottom></tcBdr>${fill()}</tcStyle></firstRow></tblStyle>`,
  );
}

function readTable(tbl: XNode, box: Box, ctx: ShapeCtx): TableItem {
  const pr = child(tbl, 'tblPr');
  const flag = (k: string) => bool(pr, k) ?? false;
  const styleId = (path(pr, 'tableStyleId')?.text ?? '').trim().toUpperCase();
  const style = (styleId && (ctx.deck.tableStyles.get(styleId) ?? builtinStyle(styleId))) || null;
  const cols = kids(child(tbl, 'tblGrid'), 'gridCol').map((g) => px(num(g, 'w')));
  const rowsX = kids(tbl, 'tr');
  const nr = rowsX.length;
  const nc = cols.length;
  const rows = rowsX.map((tr, ri) => {
    const cells = kids(tr, 'tc').map((tc, ci): CellModel => {
      // the parts of the style that reach this cell, in PowerPoint's order (a later one wins)
      const parts: string[] = ['wholeTbl'];
      const bodyRow = ri - (flag('firstRow') ? 1 : 0);
      const bodyCol = ci - (flag('firstCol') ? 1 : 0);
      if (flag('bandCol') && bodyCol >= 0) parts.push(bodyCol % 2 === 0 ? 'band1V' : 'band2V');
      if (flag('bandRow') && bodyRow >= 0) parts.push(bodyRow % 2 === 0 ? 'band1H' : 'band2H');
      if (flag('lastCol') && ci === nc - 1) parts.push('lastCol');
      if (flag('firstCol') && ci === 0) parts.push('firstCol');
      if (flag('lastRow') && ri === nr - 1) parts.push('lastRow');
      if (flag('firstRow') && ri === 0) parts.push('firstRow');
      let fill: Fill | null = null;
      const borders: CellModel['borders'] = { l: null, r: null, t: null, b: null };
      const txt: NonNullable<TextCtx['cellText']> = {};
      for (const name of parts) {
        const s = child(style, name);
        if (!s) continue;
        const tcStyle = child(s, 'tcStyle');
        const f = child(tcStyle, 'fill');
        if (f) fill = readFill(fillEl(f), ctx.color, ctx.part);
        else if (child(tcStyle, 'fillRef')) fill = styleFill(child(tcStyle, 'fillRef'), ctx.color, ctx.part);
        const bdr = child(tcStyle, 'tcBdr');
        const edge = (k: string) => {
          const e = child(bdr, k);
          if (!e) return undefined;
          const lnN = child(e, 'ln');
          return lnN ? readLine(lnN, null, ctx.color, null) : null;
        };
        const set = (side: keyof CellModel['borders'], ...keys: string[]) => {
          for (const k of keys) {
            const v = edge(k);
            if (v !== undefined) {
              borders[side] = v;
              return;
            }
          }
        };
        set('l', ci === 0 ? 'left' : 'insideV');
        set('r', ci === nc - 1 ? 'right' : 'insideV');
        set('t', ri === 0 ? 'top' : 'insideH');
        set('b', ri === nr - 1 ? 'bottom' : 'insideH');
        if (name !== 'wholeTbl') {
          // a part's own outer edges count inside the table too (the line under the header)
          set('t', 'top');
          set('b', 'bottom');
          set('l', 'left');
          set('r', 'right');
        }
        const tx = child(s, 'tcTxStyle');
        if (tx) {
          if (tx.attrs.b) txt.bold = tx.attrs.b === 'on';
          if (tx.attrs.i) txt.italic = tx.attrs.i === 'on';
          const c = colorIn(tx, ctx.color);
          if (c) txt.color = c;
          const fr = child(tx, 'fontRef')?.attrs.idx;
          if (fr === 'major' || fr === 'minor') txt.font = fr === 'major' ? '+mj-lt' : '+mn-lt';
        }
      }
      const tcPr = child(tc, 'tcPr');
      const own = fillEl(tcPr);
      if (own) fill = readFill(own, ctx.color, ctx.part);
      for (const [side, k] of [
        ['l', 'lnL'],
        ['r', 'lnR'],
        ['t', 'lnT'],
        ['b', 'lnB'],
      ] as const) {
        const lnN = child(tcPr, k);
        if (lnN) borders[side] = readLine(lnN, null, ctx.color, null);
      }
      const body = child(tc, 'txBody');
      const mar = (k: string, d: number) => px(num(tcPr, k), d);
      const anchor = tcPr?.attrs.anchor;
      const text = body
        ? readTextBody(body, [], { ctx, lists: [child(body, 'lstStyle'), ctx.deck.defaultText, ctx.master.other], fontRef: null, fontRefAt: 1, cellText: txt })
        : null;
      if (text) {
        text.inset = { l: mar('marL', 9.6), r: mar('marR', 9.6), t: mar('marT', 4.8), b: mar('marB', 4.8) };
        text.anchor = anchor === 'ctr' || anchor === 'b' ? anchor : 't';
      }
      return {
        text,
        fill,
        borders,
        colSpan: num(tc, 'gridSpan') ?? 1,
        rowSpan: num(tc, 'rowSpan') ?? 1,
        merged: bool(tc, 'hMerge') === true || bool(tc, 'vMerge') === true,
      };
    });
    return { h: px(num(tr, 'h')), cells };
  });
  return { kind: 'table', box, cols, rows };
}

// ---------- charts -------------------------------------------------------------------------------------------------

/** A chart's numbers as PowerPoint last saved them (its cache): the type, series, categories, colours, title. */
export function readChart(space: XNode, color: ColorCtx): ChartModel | null {
  const chart = child(space, 'chart');
  const plot = child(chart, 'plotArea');
  if (!plot) return null;
  const kinds: Record<string, ChartModel['type']> = {
    barChart: 'bar',
    bar3DChart: 'bar',
    lineChart: 'line',
    line3DChart: 'line',
    areaChart: 'area',
    area3DChart: 'area',
    pieChart: 'pie',
    pie3DChart: 'pie',
    doughnutChart: 'doughnut',
    scatterChart: 'scatter',
  };
  const body = plot.children.find((c) => kinds[c.name]);
  if (!body) return null;
  const type = kinds[body.name];
  const accents = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'];
  const accent = (i: number): Rgba => {
    const base = color.theme.colors[accents[i % 6]] ?? BLACK;
    const round = Math.floor(i / 6);
    if (round === 0) return base;
    const k = round % 2 === 1 ? 0.6 : 1.4;
    const f = (v: number) => Math.round(clamp01((v / 255) * k) * 255);
    return { r: f(base.r), g: f(base.g), b: f(base.b), a: 1 };
  };
  const cache = (n: XNode | null): { idx: number; v: string }[] =>
    kids(find(n, 'strCache') ?? find(n, 'numCache') ?? find(n, 'strLit') ?? find(n, 'numLit'), 'pt').map((pt) => ({
      idx: num(pt, 'idx') ?? 0,
      v: child(pt, 'v')?.text ?? '',
    }));
  const sers = kids(body, 'ser');
  let categories: string[] = [];
  const series: ChartSeries[] = sers.map((s, i) => {
    const catPts = cache(child(s, 'cat') ?? child(s, 'xVal'));
    const valPts = cache(child(s, 'val') ?? child(s, 'yVal'));
    if (catPts.length && categories.length === 0) {
      const n = Math.max(...catPts.map((p) => p.idx)) + 1;
      categories = Array.from({ length: n }, (_, k) => catPts.find((p) => p.idx === k)?.v ?? '');
    }
    const count = Math.max(categories.length, valPts.length ? Math.max(...valPts.map((p) => p.idx)) + 1 : 0);
    const values = Array.from({ length: count }, (_, k) => {
      const v = valPts.find((p) => p.idx === k)?.v;
      const x = v === undefined || v === '' ? NaN : Number(v);
      return Number.isFinite(x) ? x : null;
    });
    const name = cache(child(s, 'tx'))[0]?.v ?? child(child(s, 'tx'), 'v')?.text ?? `Ряд ${i + 1}`;
    const sp = child(s, 'spPr');
    const own = fillEl(sp);
    const lineFill = fillEl(path(sp, 'ln'));
    const c =
      (type === 'line' || type === 'scatter' ? (lineFill ? colorIn(lineFill, color) : null) : null) ??
      (own?.name === 'solidFill' ? colorIn(own, color) : null) ??
      accent(i);
    const pointColors = values.map((_, k) => {
      const dPt = kids(s, 'dPt').find((d) => num(child(d, 'idx'), 'val') === k);
      const f = fillEl(child(dPt, 'spPr'));
      return f?.name === 'solidFill' ? colorIn(f, color) : type === 'pie' || type === 'doughnut' ? accent(k) : null;
    });
    return { name, color: c, values, pointColors };
  });
  if (categories.length === 0) categories = Array.from({ length: Math.max(0, ...series.map((s) => s.values.length)) }, (_, k) => String(k + 1));
  const grouping = child(body, 'grouping')?.attrs.val;
  const titleNode = child(chart, 'title');
  const autoDeleted = bool(child(chart, 'autoTitleDeleted'), 'val') ?? false;
  const title = titleNode
    ? kids(find(titleNode, 'rich') ?? titleNode, 'p')
        .map((p) => kidsText(p))
        .join(' ')
        .trim() || (sers.length === 1 && !autoDeleted ? series[0].name : '')
    : '';
  const legendNode = child(chart, 'legend');
  const pos = child(legendNode, 'legendPos')?.attrs.val;
  return {
    type,
    horizontal: child(body, 'barDir')?.attrs.val === 'bar',
    stacked: grouping === 'stacked' ? 'stacked' : grouping === 'percentStacked' ? 'percent' : 'none',
    categories,
    series,
    title,
    legend: !legendNode ? 'none' : pos === 'r' || pos === 't' || pos === 'l' ? pos : 'b',
    textColor: { r: 89, g: 89, b: 89, a: 1 },
  };
}

function kidsText(n: XNode): string {
  if (n.name === 't') return n.text;
  return n.children.map(kidsText).join('');
}
