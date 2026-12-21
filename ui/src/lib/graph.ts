/**
 * Pure helpers of the task graph (components/Graph.tsx): focus on the selected node, tooltips, text of the plates,
 * label placement.
 *
 * Text lives in screen space — 13 px at any zoom. Inside a plate it takes as many lines as the plate's height on screen
 * holds (`plateLines`), the title wrapped at spaces (`wrapText`). A plate too small for a line gets an outside label
 * only when it matters: labels are placed greedily by importance (selected → neighbours → search matches → tasks
 * waiting for the user → the rest), each tries below, above, right and left of its node; where it would cover a placed
 * label or another node it drops its title and tries again, then is hidden. The selected label is always shown; the
 * hovered one is added on top last and moves nothing. No DOM here: text width comes from the caller.
 */
import type { AgentKind, GraphEdgeKind } from '@shared/api';
import { GRAPH_EDGE_LABEL, RECORD_STATUS_LABEL, REVIEW_WAIT_LABEL, SESSION_STATE_LABEL, TASK_STATUS_LABEL, oneLine, sessionStateLabel, shorten, taskRef } from '@shared/labels';

export interface GraphLink {
  from: string;
  to: string;
  kind: GraphEdgeKind;
}

// ---------- focus ------------------------------------------------------------------------------------------------

/** Nodes joined to `id` by an edge, in either direction. */
export function neighbours(edges: readonly GraphLink[], id: string): Set<string> {
  const out = new Set<string>();
  for (const e of edges) {
    if (e.from === id && e.to !== id) out.add(e.to);
    else if (e.to === id && e.from !== id) out.add(e.from);
  }
  return out;
}

export interface Focus {
  /** the selected node (the panel's task or record), null = nothing selected */
  id: string | null;
  near: ReadonlySet<string>;
  nodeFaded(id: string): boolean;
  edgeFaded(e: GraphLink): boolean;
}

/**
 * What stays bright. Selected node → it, its neighbours and the edges that touch it. Search → the matches and their
 * edges. Both → the union, so typing a search with the panel open still finds nodes. Neither → everything.
 */
export function graphFocus(edges: readonly GraphLink[], id: string | null, isMatch: ((id: string) => boolean) | null): Focus {
  const near = id ? neighbours(edges, id) : new Set<string>();
  const any = id !== null || isMatch !== null;
  const lit = (n: string) => n === id || near.has(n) || (isMatch?.(n) ?? false);
  return {
    id,
    near,
    nodeFaded: (n) => any && !lit(n),
    edgeFaded: (e) => any && !(id !== null && (e.from === id || e.to === id)) && !(isMatch !== null && (isMatch(e.from) || isMatch(e.to))),
  };
}

// ---------- tooltips ---------------------------------------------------------------------------------------------

/** The tooltip's line for links whose structural kinds point both ways or close a cycle. */
export const LOOP_TEXT = 'связи по кругу';

/** Why a task links to another: `link_reasons` of the card that owns the link. */
export type ReasonsOf = (task: string) => Readonly<Record<string, string>> | undefined;

/** All links between two nodes: `kinds` owned by `down`, `back` owned by `up` (lib/layout.ts `Pair`). */
export interface TitledPair {
  up: string;
  down: string;
  kinds: readonly GraphEdgeKind[];
  back?: readonly GraphEdgeKind[];
  loop?: boolean;
}

/**
 * A line per owning card: «T-024 «…» входит в и зависит от T-015 «…»: <причина>» — the kinds in the order of «Связи»
 * joined by «и», the reason from the owner's `link_reasons`; `ref` gives «id «title»». A record: «D-… «…» — решение
 * задачи T-… «…»». A loop adds «связи по кругу».
 */
export function pairTitle(p: TitledPair, ref: (id: string) => string, reasonsOf?: ReasonsOf): string {
  const line = (owner: string, other: string, kinds: readonly GraphEdgeKind[]) => {
    if (!kinds.length) return '';
    const verbs = kinds.map((k) => GRAPH_EDGE_LABEL[k]).join(' и ');
    const head = kinds[0] === 'decision' ? `${ref(owner)} — ${verbs} ${ref(other)}` : `${ref(owner)} ${verbs} ${ref(other)}`;
    const why = oneLine(reasonsOf?.(owner)?.[other] ?? '');
    return why ? `${head}: ${why}` : head;
  };
  return [line(p.down, p.up, p.kinds), line(p.up, p.down, p.back ?? []), p.loop ? LOOP_TEXT : ''].filter(Boolean).join('\n');
}

const label = (map: Readonly<Record<string, string>>, key: string | null | undefined) => (key ? map[key] ?? key : '');

/** Node tooltip: «T-002 «Кэш ответов API» — в работе, ждёт тебя» / «D-… «…» — действует»; `agent` — its session's (T-241: «Codex работает»). */
export function nodeTitle(n: { id: string; kind: 'task' | 'record'; label: string; status: string; live?: string | null; agent?: AgentKind }): string {
  const head = taskRef(n.id, n.label, 60);
  if (n.kind === 'record') return `${head} — ${label(RECORD_STATUS_LABEL, n.status)}`;
  const live = n.live === 'review' ? REVIEW_WAIT_LABEL : n.live === 'running' ? sessionStateLabel({ state: 'running', agent: n.agent }) : label(SESSION_STATE_LABEL, n.live);
  return `${head} — ${label(TASK_STATUS_LABEL, n.status)}${live ? `, ${live}` : ''}`;
}

// ---------- labels -----------------------------------------------------------------------------------------------

/** Why a node gets a label, strongest first; `hover` is not a node's role — `placeLabels` adds that label on top. */
export type NodeRole = 'focus' | 'near' | 'match' | 'waiting' | 'other';
export type LabelRole = 'hover' | NodeRole;
const RANK: Record<NodeRole, number> = { focus: 0, near: 1, match: 2, waiting: 3, other: 4 };

export function labelRole(id: string, c: { focus: Focus; isMatch: ((id: string) => boolean) | null; waiting: boolean }): NodeRole {
  if (id === c.focus.id) return 'focus';
  if (c.focus.near.has(id)) return 'near';
  if (c.isMatch?.(id)) return 'match';
  return c.waiting ? 'waiting' : 'other';
}

export const LABEL = {
  /** below this zoom a task keeps its number only when it matters (hovered, selected, neighbour, match, waiting) */
  idMinK: 0.6,
  /** record titles are many and alike: for everyone only once zoomed in */
  recordTitleMinK: 1.2,
  /** title line length (`shorten`, cut at a word) */
  titleChars: 32,
  /** line box, px (13 px text) */
  lineH: 16,
  /** baseline inside a line box, px */
  ascent: 12,
  /** node edge → label box, px */
  gap: 3,
  /** air around a label box in the overlap test (the halo is 2 px) */
  pad: 2,
} as const;

/** 13 px: mono for numbers, sans 400 / 500 (plate titles) / 600 (the selected label). */
export type LabelFont = 'mono' | 'sans' | 'sans-medium' | 'sans-bold';
/** Width in px of `text` at 13 px. */
export type Measure = (text: string, font: LabelFont) => number;

/** Rough width when there is no canvas (tests): Segoe UI ≈ 0.55 em, Cascadia Mono 0.6 em. */
export const estimateWidth: Measure = (text, font) => text.length * 13 * (font === 'mono' ? 0.6 : font === 'sans-bold' ? 0.59 : font === 'sans-medium' ? 0.57 : 0.55);

export interface LabelNode {
  id: string;
  kind: 'task' | 'record';
  title: string;
  role: NodeRole;
  faded: boolean;
  /** node centre on screen, px */
  x: number;
  y: number;
  /** a round node: its outer radius on screen (stroke and session ring included), px */
  ext: number;
  /** a plate: half its width and height on screen, px (then `ext` is not used) */
  hw?: number;
  hh?: number;
  /** an obstacle only: the node shows its text itself (a plate tall enough for a line) */
  skip?: boolean;
}

export interface LabelLine {
  kind: 'id' | 'title';
  text: string;
  /** baseline on screen, px */
  y: number;
}
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** Where the label sits relative to its node, in the order they are tried. */
export type LabelSide = 'below' | 'above' | 'right' | 'left';
const SIDES: readonly LabelSide[] = ['below', 'above', 'right', 'left'];

export interface PlacedLabel {
  id: string;
  nodeKind: 'task' | 'record';
  role: LabelRole;
  faded: boolean;
  side: LabelSide;
  /** text x on screen, px; `anchor` is its SVG text-anchor */
  x: number;
  anchor: 'middle' | 'start' | 'end';
  lines: LabelLine[];
  /** occupied area: the lines plus `LABEL.pad`, `LABEL.gap` away from the node */
  box: Box;
}

interface Want {
  kind: 'id' | 'title';
  text: string;
  font: LabelFont;
}

/** The lines a node asks for at zoom `k`, top to bottom. */
function wanted(n: LabelNode, role: LabelRole, k: number): Want[] {
  const named = role === 'hover' || role === 'focus' || role === 'near' || role === 'match';
  const title = oneLine(n.title) ? shorten(n.title, LABEL.titleChars) : '';
  const titleLine: Want = { kind: 'title', text: title, font: role === 'focus' ? 'sans-bold' : 'sans' };
  if (n.kind === 'record') return title && (named || k >= LABEL.recordTitleMinK) ? [titleLine] : [];
  if (k < LABEL.idMinK && role === 'other') return [];
  const id: Want = { kind: 'id', text: n.id, font: 'mono' };
  return named && title ? [id, titleLine] : [id];
}

interface Spot {
  side: LabelSide;
  box: Box;
  /** top of the first line box */
  top: number;
  x: number;
  anchor: PlacedLabel['anchor'];
}

/** The label's box on `side`: centred under / over the node, or level with it to the right / left. */
function spot(n: LabelNode, lines: Want[], side: LabelSide, measure: Measure): Spot {
  const { pad, gap } = LABEL;
  const w = Math.max(...lines.map((l) => measure(l.text, l.font)));
  const h = lines.length * LABEL.lineH;
  const ex = n.hw ?? n.ext;
  const ey = n.hh ?? n.ext;
  if (side === 'below' || side === 'above') {
    const top = side === 'below' ? n.y + ey + gap + pad : n.y - ey - gap - pad - h;
    return { side, top, x: n.x, anchor: 'middle', box: { x0: n.x - w / 2 - pad, x1: n.x + w / 2 + pad, y0: top - pad, y1: top + h + pad } };
  }
  const top = n.y - h / 2;
  const y0 = top - pad;
  const y1 = top + h + pad;
  if (side === 'right') {
    const x0 = n.x + ex + gap;
    return { side, top, x: x0 + pad, anchor: 'start', box: { x0, x1: x0 + w + 2 * pad, y0, y1 } };
  }
  const x1 = n.x - ex - gap;
  return { side, top, x: x1 - pad, anchor: 'end', box: { x0: x1 - w - 2 * pad, x1, y0, y1 } };
}

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
/** Does box `b` cover node `n` — its disc, or its plate? */
function covers(b: Box, n: LabelNode): boolean {
  if (n.hw !== undefined && n.hh !== undefined) return overlaps(b, { x0: n.x - n.hw, x1: n.x + n.hw, y0: n.y - n.hh, y1: n.y + n.hh });
  const dx = Math.max(b.x0, Math.min(n.x, b.x1)) - n.x;
  const dy = Math.max(b.y0, Math.min(n.y, b.y1)) - n.y;
  return dx * dx + dy * dy < n.ext * n.ext;
}

function placed(n: LabelNode, role: LabelRole, faded: boolean, s: Spot, lines: Want[]): PlacedLabel {
  return {
    id: n.id,
    nodeKind: n.kind,
    role,
    faded,
    side: s.side,
    x: s.x,
    anchor: s.anchor,
    lines: lines.map((l, i) => ({ kind: l.kind, text: l.text, y: s.top + i * LABEL.lineH + LABEL.ascent })),
    box: s.box,
  };
}

/**
 * Greedy placement in screen space (see the file header). Returns labels in paint order, the most important last.
 * Placed labels never overlap each other or a bright node other than their own (a bright label may cover a dimmed
 * node); the exception is a selected label with no free spot — it goes below its node anyway.
 *
 * `hover` (the node under the cursor) is placed after the others and never moves them: it takes the side of the
 * node's own label (below: the number stays put, the title appears under it) or another free side, else covers
 * what is there. Hovering across the graph thus changes one label at a time, nothing jumps around.
 */
export function placeLabels(nodes: readonly LabelNode[], k: number, opts: { hover?: string | null; measure?: Measure } = {}): PlacedLabel[] {
  const measure = opts.measure ?? estimateWidth;
  const order = [...nodes].sort(
    (a, b) => RANK[a.role] - RANK[b.role] || (a.kind === b.kind ? 0 : a.kind === 'task' ? -1 : 1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const out: PlacedLabel[] = [];
  // a dimmed node may sit under a bright label; a dimmed label never covers a bright node
  const free = (n: LabelNode, faded: boolean, b: Box) =>
    !out.some((l) => l.id !== n.id && overlaps(l.box, b)) && !nodes.some((o) => o.id !== n.id && (!o.faded || faded) && covers(b, o));
  for (const n of order) {
    if (n.skip) continue;
    const lines = wanted(n, n.role, k);
    if (!lines.length) continue;
    const forced = n.role === 'focus';
    // the others may drop the title: the number is shorter and still names the node
    const variants = forced || lines.length === 1 ? [lines] : [lines, lines.slice(0, 1)];
    let pick: (Spot & { lines: Want[] }) | null = null;
    for (const v of variants) {
      const s = SIDES.map((side) => spot(n, v, side, measure)).find((c) => free(n, n.faded, c.box));
      if (s) {
        pick = { ...s, lines: v };
        break;
      }
    }
    if (!pick && forced) pick = { ...spot(n, lines, 'below', measure), lines };
    if (pick) out.push(placed(n, n.role, n.faded, pick, pick.lines));
  }
  out.reverse();

  const h = opts.hover ? nodes.find((n) => n.id === opts.hover && !n.skip) : undefined;
  const lines = h && h.role !== 'focus' ? wanted(h, 'hover', k) : [];
  if (h && lines.length) {
    const own = out.findIndex((l) => l.id === h.id);
    const side = own >= 0 ? out[own].side : 'below';
    if (own >= 0) out.splice(own, 1);
    const spots = [side, ...SIDES.filter((s) => s !== side)].map((s) => spot(h, lines, s, measure));
    out.push(placed(h, 'hover', false, spots.find((c) => free(h, false, c.box)) ?? spots[0], lines));
  } else if (h) {
    // the selected node under the cursor keeps its label; it just paints last
    const own = out.findIndex((l) => l.id === h.id);
    if (own >= 0) out.push(...out.splice(own, 1));
  }
  return out;
}

// ---------- text inside plates -----------------------------------------------------------------------------------

/** How many 16 px lines of 13 px text a plate `h` scene px tall holds at zoom `k` (4 px of air above and below). */
export function plateLines(h: number, k: number): number {
  return Math.max(0, Math.floor((h * k - 8) / LABEL.lineH));
}

/**
 * `text` in at most `max` lines no wider than `width` px, broken at spaces; a word longer than a line is cut. What
 * does not fit goes into the last line, which then ends with «…» (cut at a word when that keeps most of the line).
 */
export function wrapText(text: string, width: number, max: number, font: LabelFont, measure: Measure): string[] {
  const words = oneLine(text).split(' ').filter(Boolean);
  if (!words.length || max < 1 || width <= 0) return [];
  const fits = (s: string) => measure(s, font) <= width;
  // the longest head of `s` that fits with `tail` after it; cut between characters, never inside a surrogate pair
  const head = (s: string, tail: string) => {
    const chars = Array.from(s);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (fits(chars.slice(0, m).join('') + tail)) lo = m;
      else hi = m - 1;
    }
    return chars.slice(0, lo).join('');
  };
  const out: string[] = [];
  while (words.length && out.length < max - 1) {
    let line = words.shift()!;
    if (!fits(line)) {
      const cut = head(line, '') || Array.from(line)[0];
      if (cut.length < line.length) words.unshift(line.slice(cut.length));
      out.push(cut);
      continue;
    }
    while (words.length && fits(`${line} ${words[0]}`)) line += ` ${words.shift()}`;
    out.push(line);
  }
  if (words.length) {
    const rest = words.join(' ');
    if (fits(rest)) out.push(rest);
    else {
      let cut = head(rest, '…');
      const sp = cut.lastIndexOf(' ');
      if (sp > cut.length / 2) cut = cut.slice(0, sp);
      cut = cut.replace(/[\s,.;:—–-]+$/u, '');
      out.push(`${cut}…`);
    }
  }
  return out;
}
