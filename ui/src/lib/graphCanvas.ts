import { type Box, captions, contains, graphFocus, wrapText, type Caption, type GraphLink, type ScreenNode } from './graph';
import type { Pair, Pt, TaskNetwork } from './layout';

export interface Dot {
  id: string;
  title: string;
  detail: string;
  status: string;
  record: boolean;
  waiting: boolean;
}

export interface Scene {
  network: TaskNetwork;
  points: Pt[];
  dots: Dot[];
  links: GraphLink[];
  focus: string | null;
  matches: ReadonlySet<string> | null;
  describe: (pair: Pair) => string;
}

/** Pan in fractions of the viewport, zoom relative to "fit". */
export interface Camera extends Pt {
  k: number;
}

export const home = (): Camera => ({ x: 0, y: 0, k: 1 });

export function zoomAt(c: Camera, factor: number, anchor: Pt): Camera {
  const k = Math.min(24, Math.max(0.35, c.k * factor));
  const ratio = k / c.k;
  return { k, x: anchor.x + (c.x - anchor.x) * ratio, y: anchor.y + (c.y - anchor.y) * ratio };
}

/** Fit all connected components. Adapt to portrait and to the shallow strip above the dock without stretching a pair
 * of nodes across the whole screen. The geometry is independent of panel/session state. */
export function project(points: Pt[], width: number, height: number) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { x, y } of points) {
    left = Math.min(x, left);
    right = Math.max(x, right);
    top = Math.min(y, top);
    bottom = Math.max(y, bottom);
  }
  const padX = Math.min(width * 0.13, points.length < 20 ? 100 : 55);
  const padY = Math.min(height * 0.16, 55);
  const sx = (width - 2 * padX) / Math.max(1, right - left);
  const sy = (height - 2 * padY) / Math.max(1, bottom - top);
  const unit = Math.min(sx, sy, 100);
  const xScale = Math.min(sx, unit * 2.8, 130);
  const yScale = Math.min(sy, unit * 2.8, 105);
  return {
    unit,
    points: points.map((p) => ({
      x: (p.x - (left + right) / 2) * xScale,
      y: (p.y - (top + bottom) / 2) * yScale,
    })),
  };
}

type Edge = TaskNetwork['edges'][number];
/** Frame direct neighbours when a panel opens, with enough room for names around the group. */
export function frameGroup(layout: ReturnType<typeof project>, network: TaskNetwork, id: string, w: number, h: number): Camera {
  const centre = network.index.get(id);
  if (centre === undefined || !w || !h) return home();
  const p = layout.points[centre];
  let left = p.x, right = p.x, top = p.y, bottom = p.y;
  for (const { a, b } of network.edges) {
    if (a !== centre && b !== centre) continue;
    const other = layout.points[a === centre ? b : a];
    left = Math.min(left, other.x);
    right = Math.max(right, other.x);
    top = Math.min(top, other.y);
    bottom = Math.max(bottom, other.y);
  }
  const k = Math.max(1, Math.min(9, w * 0.74 / Math.max(1, right - left), h * 0.71 / Math.max(1, bottom - top)));
  if (k < 1.15 || !network.degree[centre]) return home();
  return { k, x: -(left + right) * k / (2 * w), y: -(top + bottom) * k / (2 * h) };
}

export type Hit = { node: number } | { edge: Edge };

export function pick(nodes: ScreenNode[], labels: Caption[], edges: Edge[], at: Pt, touch: boolean): Hit | null {
  const { x, y } = at;
  let closest = Infinity;
  let hit: Hit | null = null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const d = (x - n.x) ** 2 + (y - n.y) ** 2;
    if (d < closest && d <= Math.max(touch ? 22 : 16, n.r + 2) ** 2) {
      closest = d;
      hit = { node: i };
    }
  }
  if (hit && closest < 36) return hit;
  const label = labels.find((l) => contains(l, x, y));
  if (label) return { node: nodes.findIndex((n) => n.id === label.id) };
  if (hit) return hit;
  closest = touch ? 64 : 12;
  for (const e of edges) {
    const a = nodes[e.a], b = nodes[e.b];
    if (a.faded && b.faded) continue;
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy);
    if (!(t > 0 && t < 1)) continue;
    const d = (x - a.x - t * dx) ** 2 + (y - a.y - t * dy) ** 2;
    if (d < closest) {
      closest = d;
      hit = { edge: e };
    }
  }
  return hit;
}

/** Reuse measured text over many frames. Geometry and hit testing are in CSS pixels, even on a Retina display. */
export function painter(ctx: CanvasRenderingContext2D) {
  const style = getComputedStyle(ctx.canvas);
  const css = (name: string) => style.getPropertyValue('--' + name).trim();
  const font = css('font');
  const normal = '500 13px ' + font;
  const bold = '600 13px ' + font;
  const colors = {
    bg: css('bg-0'), text: css('fg-0'), dim: css('fg-1'), grey: css('fg-2'),
    accent: css('accent'), warn: css('warn'), danger: css('err'),
    hub: css('graph-hub'), link: css('graph-link'), quiet: css('graph-quiet'), record: css('graph-record'),
  };
  const names = new Map<string, { lines: string[]; width: number }>();
  const label = (title: string, width: number, limit: number, strong: boolean) => {
    const key = [strong, width, limit, title].join('|');
    const old = names.get(key);
    if (old) return old;
    ctx.font = strong ? bold : normal;
    const measure = (s: string) => ctx.measureText(s).width;
    const lines = wrapText(title, width, limit, 'sans-medium', measure);
    const result = { lines, width: Math.max(0, ...lines.map(measure)) };
    if (names.size > 4096) names.clear();
    names.set(key, result);
    return result;
  };

  function draw(scene: Scene, layout: ReturnType<typeof project>, camera: Camera, w: number, h: number, hover: Hit | null, obstacle?: Box) {
    const { network, dots, matches } = scene;
    const over = hover && 'node' in hover ? dots[hover.node]?.id : null;
    const edge = hover && 'edge' in hover ? hover.edge : null;
    const focus = graphFocus(scene.links, over ?? scene.focus, matches ? (id) => matches.has(id) : null);
    const step = layout.unit * camera.k;
    const size = Math.max(0.4, Math.min(1.65, Math.sqrt(step / 38)));
    const nodes = dots.map((dot, i): ScreenNode => {
      const { id, record, waiting, status } = dot;
      const degree = network.degree[i];
      const active = id === focus.id || i === edge?.a || i === edge?.b;
      const rank = active ? 5000 : matches?.has(id) ? 4000 : focus.near.has(id) ? 2000 :
        waiting ? 1500 : status === 'doing' ? 1000 : status === 'backlog' ? 500 : record ? -100 : 0;
      const base = record ? 6.5 : 4.5 + Math.min(8, Math.sqrt(degree) * 1.65);
      const r = Math.max(active ? 7 : record ? 3.5 : 2, base * size);
      return {
        id, x: (0.5 + camera.x) * w + layout.points[i].x * camera.k,
        y: (0.5 + camera.y) * h + layout.points[i].y * camera.k, r,
        priority: rank + Math.min(90, degree), faded: !active && (edge !== null || focus.nodeFaded(id)),
      };
    });

    ctx.lineJoin = 'round';
    ctx.clearRect(0, 0, w, h);
    const faint: Edge[] = [], secondary: Edge[] = [], primary: Edge[] = [], important: Edge[] = [];
    const overview = !matches && !focus.id && !edge && nodes.length > 90 && camera.k < 1.8;
    const far = (Math.max(120, Math.min(w, h) * 0.28) * camera.k ** 2) ** 2;
    for (const [i, e] of network.edges.entries()) {
      const { a, b, pair: p } = e;
      const u = nodes[a], v = nodes[b];
      if (Math.max(u.x, v.x) < 0 || Math.min(u.x, v.x) > w || Math.max(u.y, v.y) < 0 || Math.min(u.y, v.y) > h) continue;
      if (edge ? edge !== e : focus.edgeFaded(scene.links[i])) faint.push(e);
      else if (overview && (u.x - v.x) ** 2 + (u.y - v.y) ** 2 > far) faint.push(e);
      else if (edge || p.wait || p.loop || p.up === focus.id || p.down === focus.id || p.kinds.some((k) => k === 'supersedes' || k === 'conflict')) important.push(e);
      else if (p.structural) primary.push(e);
      else secondary.push(e);
    }

    // One stroke per ordinary layer, with the most numerous links kept quiet in the overview.
    const dense = Math.min(1, Math.sqrt(55 / Math.max(1, nodes.length)) * camera.k);
    function layer(list: Edge[], color: string, alpha: number) {
      if (!list.length) return;
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.globalAlpha = alpha;
      for (const { a, b } of list) {
        ctx.moveTo(nodes[a].x, nodes[a].y);
        ctx.lineTo(nodes[b].x, nodes[b].y);
      }
      ctx.stroke();
    }
    layer(faint, colors.link, 0.045);
    layer(secondary, colors.link, 0.08 + dense * 0.21);
    layer(primary, colors.link, 0.28 + dense * 0.28);
    ctx.globalAlpha = 1;
    for (const e of important) {
      const p = e.pair;
      const replaced = p.kinds.includes('supersedes');
      const arrow = p.wait ?? (replaced ? p.up : null);
      const a = nodes[arrow === p.up ? e.b : e.a], b = nodes[arrow === p.up ? e.a : e.b];
      const color = p.kinds.includes('conflict') ? colors.danger : replaced ? colors.record : p.loop || p.wait ? colors.warn :
        p.kinds[0] === 'decision' || p.kinds[0] === 'builds_on' ? colors.record : colors.accent;
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = e === edge || arrow ? 2 : 1.5;
      if (!p.structural || p.loop) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (arrow) {
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        if (d < a.r + b.r + 5) continue;
        const ux = (b.x - a.x) / d, uy = (b.y - a.y) / d;
        const x = b.x - ux * (b.r + 2), y = b.y - uy * (b.r + 2);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x - ux * 8 + uy * 4, y - uy * 8 - ux * 4);
        ctx.lineTo(x - ux * 8 - uy * 4, y - uy * 8 + ux * 4);
        ctx.fill();
      }
    }

    for (let i = 0; i < nodes.length; i++) {
      const { x, y, r, id, faded } = nodes[i];
      if (x + r < -8 || x - r > w + 8 || y + r < -8 || y - r > h + 8) continue;
      const { record, waiting, status } = dots[i];
      const degree = network.degree[i];
      const selected = id === focus.id || id === scene.focus || matches?.has(id);
      const tone = record ? colors.record : status === 'dropped' ? colors.grey :
        status === 'doing' ? colors.accent : degree >= 8 ? colors.hub : degree >= 3 ? colors.link : colors.quiet;
      ctx.globalAlpha = faded ? 0.22 : 1;
      ctx.beginPath();
      if (record) {
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r);
        ctx.lineTo(x - r, y);
        ctx.closePath();
      } else ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = status === 'backlog' || status === 'dropped' ? colors.bg : tone;
      ctx.lineWidth = record ? 1 : 2;
      ctx.strokeStyle = status === 'backlog' ? colors.hub : status === 'dropped' ? colors.grey : colors.bg;
      ctx.fill();
      ctx.stroke();
      if (selected || waiting || status === 'doing') {
        ctx.beginPath();
        ctx.arc(x, y, r + 3, 0, Math.PI * 2);
        ctx.lineWidth = selected || waiting ? 2 : 1.5;
        ctx.strokeStyle = selected ? colors.text : waiting ? colors.warn : colors.accent;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    const labels = captions(nodes, w, h, camera.k, (id, max, lines, strong) =>
      label(dots[network.index.get(id)!].title, max, lines, strong), obstacle);
    for (const { x0, x1, y0, y1, leader } of labels) {
      if (!leader) continue;
      ctx.strokeStyle = colors.dim;
      ctx.globalAlpha = 0.8;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(leader.x, leader.y);
      ctx.lineTo((x0 + x1) / 2, leader.y > y1 ? y1 : y0);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 5;
    ctx.strokeStyle = colors.bg;
    ctx.textAlign = 'center';
    for (const l of labels) {
      ctx.font = l.bold ? bold : normal;
      ctx.fillStyle = l.bold ? colors.text : colors.hub;
      const x = Math.round((l.x0 + l.x1) / 2);
      l.lines.forEach((s, i) => {
        const y = Math.round(l.y0 + 16 + i * 17);
        ctx.strokeText(s, x, y);
        ctx.fillText(s, x, y);
      });
    }
    return { nodes, labels };
  }
  return { draw, resetText: () => names.clear() };
}
