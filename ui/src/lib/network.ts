import type { Pt } from './layout';

/** Only the topology crosses the worker boundary. No background simulation while the user is reading or panning. */
interface Topology {
  ids: string[];
  owners: number[];
  links: [number, number, boolean][];
}

const angle = Math.PI * (3 - Math.sqrt(5));
const cell = (x: number, y: number) => y * 65536 + x;

/** A few local modularity passes keep tightly linked families together even if one topic crosses the whole project.
 * The structural ties carry more weight. Isolated nodes keep their own group. */
function communities(n: number, links: Topology['links']) {
  const neighbours = Array.from({ length: n }, () => new Map<number, number>());
  const degree = new Float64Array(n);
  let total = 0;
  for (const [a, b, strong] of links) {
    const weight = strong ? 3 : 1;
    neighbours[a].set(b, weight);
    neighbours[b].set(a, weight);
    degree[a] += weight;
    degree[b] += weight;
    total += weight * 2;
  }
  const group = Array.from(degree, (_, i) => i);
  const mass = degree.slice();
  for (let pass = 0; pass < 10; pass++) {
    let moved = false;
    for (let i = n - 1; i >= 0; i--) {
      if (!degree[i]) continue;
      const scores = new Map<number, number>();
      for (const [j, weight] of neighbours[i]) scores.set(group[j], (scores.get(group[j]) ?? 0) + weight);
      let best = group[i];
      mass[best] -= degree[i];
      const gain = (g: number) => (scores.get(g) ?? 0) - degree[i] * mass[g] / total;
      for (const g of scores.keys()) if (gain(g) > gain(best)) best = g;
      mass[best] += degree[i];
      moved ||= best !== group[i];
      group[i] = best;
    }
    if (!moved) break;
  }
  return group;
}

/**
 * Seed connected nodes by community. A spiral gives unrelated tasks some room of their own.
 * Short springs hold families together. A topic can pull a lone task into a group, but hundreds of cross-links must
 * not collapse all families into one. Both the attraction and the number of relaxation passes are bounded.
 */
export function arrange(key: string): Pt[] {
  const { ids, links, owners }: Topology = JSON.parse(key);
  const n = ids.length - owners.length;
  const degree = new Uint32Array(n);
  for (const [a, b] of links) {
    degree[a]++;
    degree[b]++;
  }
  const groups = communities(n, links);
  const sizes = new Map<number, number>();
  for (const g of groups) sizes.set(g, (sizes.get(g) ?? 0) + 1);
  // Seed the largest family at the centre, then distribute the rest by occupied area.
  const centres = new Map<number, Pt>();
  let used = 0;
  for (const [g, count] of [...sizes].sort((a, b) => b[1] - a[1])) {
    const t = centres.size * angle;
    const r = used ? 1.53 * Math.sqrt(used) : 0;
    centres.set(g, { x: r * Math.cos(t), y: r * Math.sin(t) });
    used += count;
  }
  const targets = groups.map((g) => centres.get(g)!);
  const placed = new Uint32Array(n);
  const points = targets.map((centre, i) => {
    const rank = placed[groups[i]]++;
    const r = 1.05 * Math.sqrt(rank);
    const t = rank * angle;
    return { x: centre.x + r * Math.cos(t), y: centre.y + r * Math.sin(t) };
  });
  if (!n) return points;

  const springs = links.map(([a, b, strong]) => ({
    a, b,
    pull: groups[a] !== groups[b] ? (strong ? 0.016 : 0.003) : strong ? 0.14 : 0.066,
    length: strong ? 1.9 : 2.8,
  }));
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  const next = new Int32Array(ids.length);
  const grid = new Map<number, number>();
  const passes = n < 2 ? 0 : n > 2000 ? 44 : 90;
  for (let step = 0; step < passes; step++) {
    const cool = 1 - step / passes;
    fx.fill(0);
    fy.fill(0);
    for (const { a, b, length, pull } of springs) {
      const dx = points[a].x - points[b].x;
      const dy = points[a].y - points[b].y;
      const d = Math.sqrt(dx * dx + dy * dy) || 0.001;
      const f = pull * Math.min(7, d - length) / d;
      fx[a] -= dx * f;
      fy[a] -= dy * f;
      fx[b] += dx * f;
      fy[b] += dy * f;
    }

    // One visit per nearby pair. The last passes open gaps between nodes instead of moving entire groups.
    const reach = 3.5;
    grid.clear();
    for (let i = 0; i < n; i++) {
      const p = points[i];
      const x = Math.floor(p.x / reach);
      const y = Math.floor(p.y / reach);
      for (let v = y - 1; v <= y + 1; v++) {
        for (let u = x - 1; u <= x + 1; u++) {
          for (let j = grid.get(cell(u, v)) ?? -1; j >= 0; j = next[j]) {
            const dx = p.x - points[j].x;
            const dy = p.y - points[j].y;
            const d2 = dx * dx + dy * dy;
            if (d2 >= reach * reach) continue;
            const d = Math.sqrt(d2) || 0.001;
            const f = (0.095 * (reach - d) / (d + 0.4) + Math.max(0, 1.65 - d) * 0.65) / d;
            fx[i] += dx * f;
            fy[i] += dy * f;
            fx[j] -= dx * f;
            fy[j] -= dy * f;
          }
        }
      }
      const k = cell(x, y);
      next[i] = grid.get(k) ?? -1;
      grid.set(k, i);
    }
    for (let i = 0; i < n; i++) {
      const p = points[i];
      const gravity = sizes.get(groups[i]) === 1 ? 0.025 : 0.042;
      const dx = fx[i] - gravity * (p.x - targets[i].x);
      const dy = fy[i] - gravity * (p.y - targets[i].y);
      const move = Math.min(1 / Math.sqrt(1 + degree[i] * 0.12), (0.04 + cool * 0.85) / (Math.sqrt(dx * dx + dy * dy) || 1));
      p.x += dx * move;
      p.y += dy * move;
    }
  }

  // Dense stars can still have coincident leaves. A final local search guarantees a minimum separation.
  grid.clear();
  const placedRecords = new Uint32Array(n);
  for (let i = 0; i < ids.length; i++) {
    const owner = owners[i - n];
    const record = i >= n;
    const origin = record ? points[owner] : points[i];
    const ox = origin.x, oy = origin.y;
    const p = points[i] = { x: ox, y: oy };
    // Place records around the owner, starting just outside its disc. Continue a large fan where we left off.
    for (let attempt = record ? placedRecords[owner] + 1 : 0; ; attempt++) {
      if (attempt) {
        const r = Math.sqrt(attempt) * 0.43 + (record ? 0.65 : 0);
        const t = (attempt + i) * angle;
        p.x = ox + Math.cos(t) * r;
        p.y = oy + Math.sin(t) * r;
      }
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      let free = true;
      for (let v = y - 1; free && v <= y + 1; v++) {
        for (let u = x - 1; free && u <= x + 1; u++) {
          for (let j = grid.get(cell(u, v)) ?? -1; j >= 0; j = next[j]) {
            if ((p.x - points[j].x) ** 2 + (p.y - points[j].y) ** 2 < 1) free = false;
          }
        }
      }
      if (free) {
        const k = cell(x, y);
        next[i] = grid.get(k) ?? -1;
        grid.set(k, i);
        if (record) placedRecords[owner] = attempt;
        break;
      }
    }
  }
  return points;
}
