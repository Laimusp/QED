import type { AgentKind } from '@shared/api';
import type { EdgeKind } from './layout';
import {
  GRAPH_EDGE_LABEL,
  MERGE_ACTIVE_SESSION_LABEL,
  MERGE_WAIT_SESSION_LABEL,
  RELATION_LABEL,
  RECORD_STATUS_LABEL,
  RELEASE_DONE_SESSION_LABEL,
  RELEASE_WAIT_SESSION_LABEL,
  REVIEW_WAIT_LABEL,
  SESSION_STATE_LABEL,
  TASK_CLOSED_SESSION_LABEL,
  TASK_STATUS_LABEL,
  oneLine,
  sessionStateLabel,
  taskRef,
} from '@shared/labels';

export interface GraphLink {
  from: string;
  to: string;
  kind: EdgeKind;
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
  kinds: readonly EdgeKind[];
  back?: readonly EdgeKind[];
  loop?: boolean;
}

/**
 * A line per owning card: «T-024 «…» входит в и зависит от T-015 «…»: <причина>» — the kinds in the order of «Связи»
 * joined by «и», the reason from the owner's `link_reasons`; `ref` gives «id «title»». A record: «D-… «…» — решение
 * задачи T-… «…»». A loop adds «связи по кругу».
 */
export function pairTitle(p: TitledPair, ref: (id: string) => string, reasonsOf?: ReasonsOf): string {
  const line = (owner: string, other: string, kinds: readonly EdgeKind[]) => {
    if (!kinds.length) return '';
    const verbs = kinds.map((k) => k === 'conflict' || k === 'builds_on' ? RELATION_LABEL[k] : GRAPH_EDGE_LABEL[k]).join(' и ');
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
  const live =
    n.live === 'review'
      ? REVIEW_WAIT_LABEL
      : n.live === 'merge'
        ? MERGE_WAIT_SESSION_LABEL
        : n.live === 'merging'
          ? MERGE_ACTIVE_SESSION_LABEL
          : n.live === 'release'
            ? RELEASE_WAIT_SESSION_LABEL
            : n.live === 'released'
              ? RELEASE_DONE_SESSION_LABEL
              : n.live === 'closed'
                ? TASK_CLOSED_SESSION_LABEL
                : n.live === 'running'
                  ? sessionStateLabel({ state: 'running', agent: n.agent })
                  : label(SESSION_STATE_LABEL, n.live);
  return `${head} — ${label(TASK_STATUS_LABEL, n.status)}${live ? `, ${live}` : ''}`;
}

export type LabelFont = 'sans' | 'sans-medium' | 'sans-bold';
export type Measure = (text: string, font: LabelFont) => number;
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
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

export interface ScreenNode {
  id: string;
  x: number;
  y: number;
  r: number;
  priority: number;
  faded: boolean;
}

export interface Caption extends Box {
  id: string;
  lines: string[];
  bold: boolean;
  leader?: { x: number; y: number };
}

export const contains = (b: Box, x: number, y: number) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;

/** Screen-space occupancy grid. Try several sides before dropping a name. Never shorten a title into an unhelpful id. */
export function captions(
  nodes: readonly ScreenNode[], width: number, height: number, zoom: number,
  label: (id: string, width: number, lines: number, bold: boolean) => { lines: string[]; width: number },
  obstacle?: Box,
): Caption[] {
  const cells = new Map<number, Box[]>();
  const check = (box: Box, insert: boolean) => {
    for (let y = Math.floor(box.y0 / 32); y <= Math.floor(box.y1 / 32); y++) {
      for (let x = Math.floor(box.x0 / 64); x <= Math.floor(box.x1 / 64); x++) {
        const key = y * 65536 + x;
        const here = cells.get(key);
        if (insert) {
          if (here) here.push(box);
          else cells.set(key, [box]);
        } else if (here?.some((o) => box.x0 < o.x1 && o.x0 < box.x1 && box.y0 < o.y1 && o.y0 < box.y1)) return false;
      }
    }
    return true;
  };
  if (obstacle) check(obstacle, true);
  const order = nodes.filter((n) => !n.faded && n.x >= 0 && n.x <= width && n.y >= 0 && n.y <= height);
  order.sort((a, b) => b.priority - a.priority);
  for (const { x, y, r } of order) check({ x0: x - r, x1: x + r, y0: y - r, y1: y + r }, true);
  const out: Caption[] = [];
  const crowded = order.length > 22;
  const budget = Math.max(2, Math.ceil(width * height * Math.min(zoom, 3) / (crowded ? 34000 : 10000)));
  for (const [i, n] of order.entries()) {
    if (out.length >= budget || i > budget * 10) break;
    const bold = n.priority >= 1000;
    const max = Math.min(width - 18, bold || !crowded ? 195 : 132);
    const { lines, width: text } = label(n.id, max, bold || !crowded ? 2 : 1, bold);
    if (!lines.length) continue;
    const w = Math.ceil(text) + 10;
    const h = lines.length * 17 + 6;
    const gap = n.r + 4;
    const cx = Math.max(1, Math.min(n.x - w / 2, width - w - 1));
    const cy = n.y - h / 2;
    const spots = [[cx, n.y + gap], [cx, n.y - gap - h], [n.x + gap, cy], [n.x - gap - w, cy]];
    // On a very dense screen even the most important nodes may have no adjacent gap. Use the clear margin
    // above/below the map and draw a leader back to the node. Only the first few titles may use this space.
    if (i < 3 && zoom === 1 && crowded) {
      const y = n.y < height / 2 ? 3 : height - h - 3;
      spots.push([cx, y], [4, y], [width - w - 4, y]);
    }
    for (const [side, [x0, y0]] of spots.entries()) {
      const box = { x0, y0, x1: x0 + w, y1: y0 + h };
      if (x0 < 0 || y0 < 0 || box.x1 > width || box.y1 > height || !check(box, false)) continue;
      out.push({ ...box, id: n.id, lines, bold, leader: side < 4 ? undefined : { x: n.x, y: n.y } });
      check(box, true);
      break;
    }
  }
  return out;
}
