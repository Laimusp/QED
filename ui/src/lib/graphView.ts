import { frameGroup, home, painter, pick, project, zoomAt, type Camera, type Hit, type Scene } from './graphCanvas';
import { contains, type Box } from './graph';
import type { Pt } from './layout';

const views = new Map<string, Camera>();
const distance = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** A single frame per burst of input. The pointer never updates the React tree or restarts the layout worker. */
export function graphView(canvas: HTMLCanvasElement, tip: HTMLElement, repo: string, choose: (id: string | null, touch: boolean) => void) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const paint = painter(ctx);
  let scene: Scene | null = null;
  let layout: ReturnType<typeof project>;
  let frame: ReturnType<typeof paint.draw> | null = null;
  let camera = views.get(repo) ?? home();
  let w = 0, h = 0, raf = 0;
  let hover: Hit | null = null;
  let obstacle: Box | undefined;
  let hoverLabel: Box | undefined;
  let dirty = true;
  let follow = false;
  let cursor: Pt | null = null;
  const pointers = new Map<number, Pt>();
  let tap: Pt | null = null;

  function schedule() {
    if (!raf) raf = requestAnimationFrame(render);
  }
  // Highlighting the neighbourhood can reposition its captions. Keep the original label clickable until the pointer leaves.
  function hitAt(at: Pt, touch: boolean) {
    if (!scene || !frame) return null;
    if (!touch && hover && 'node' in hover && hoverLabel && contains(hoverLabel, at.x, at.y)) return hover;
    const hit = pick(frame.nodes, frame.labels, scene.network.edges, at, touch);
    const id = hit && 'node' in hit ? scene.dots[hit.node].id : null;
    hoverLabel = id ? frame.labels.find((l) => l.id === id && contains(l, at.x, at.y)) : undefined;
    return hit;
  }
  function render() {
    raf = 0;
    if (!scene || !w || !h) return;
    if (!dirty && cursor && frame) {
      const hit = hitAt(cursor, false);
      cursor = null;
      if (hover && hit && ('node' in hit && 'node' in hover ? hit.node === hover.node :
        'edge' in hit && 'edge' in hover && hit.edge === hover.edge)) return;
      if (!hover && !hit) return;
      hover = hit;
      canvas.style.cursor = !hit ? '' : 'node' in hit ? 'pointer' : 'help';
      showTip(hit);
    }
    cursor = null;
    dirty = false;
    frame = paint.draw(scene, layout, camera, w, h, hover, obstacle);
  }
  function showTip(hit: Hit | null) {
    obstacle = undefined;
    tip.hidden = !hit;
    if (!hit || !scene) return;
    tip.textContent = 'node' in hit ? scene.dots[hit.node].detail : scene.describe(hit.edge.pair);
    const i = 'node' in hit ? hit.node : hit.edge.a;
    const a = layout.points[i];
    const b = 'edge' in hit ? layout.points[hit.edge.b] : a;
    const x = (0.5 + camera.x) * w + (a.x + b.x) * camera.k / 2;
    const y = (0.5 + camera.y) * h + (a.y + b.y) * camera.k / 2;
    const width = tip.offsetWidth, height = tip.offsetHeight;
    const x0 = Math.max(4, Math.min(w - width - 4, x - width / 2));
    const y0 = Math.max(4, Math.min(h - height - 4, y > height + 30 ? y - height - 25 : y + 25));
    tip.style.left = x0 + 'px';
    tip.style.top = y0 + 'px';
    obstacle = { x0, y0, x1: x0 + width, y1: y0 + height };
  }
  function clear() {
    dirty = true;
    obstacle = undefined;
    hoverLabel = undefined;
    hover = cursor = null;
    tip.hidden = true;
    canvas.style.cursor = '';
    schedule();
  }
  function resize() {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx!.setTransform(scale, 0, 0, scale, 0, 0);
    if (scene) {
      layout = project(scene.points, w, h);
      if (follow && scene.focus) camera = frameGroup(layout, scene.network, scene.focus, w, h);
    }
    frame = null;
    clear();
  }
  function move(c: Camera) {
    camera = c;
    follow = false;
    if (!scene?.focus) views.set(repo, c);
    clear();
  }
  function reveal(index: number) {
    const p = layout.points[index];
    if (!p || !w || !h) return;
    move({ x: -p.x * camera.k / w, y: -p.y * camera.k / h, k: camera.k });
  }
  function update(next: Scene) {
    const changed = scene && scene.network.key !== next.network.key;
    const selected = scene?.focus !== next.focus;
    const searched = next.matches && !selected && next.matches !== scene?.matches;
    if (!scene || changed) layout = project(next.points, w, h);
    scene = next;
    frame = null;
    clear();
    if (changed) views.delete(repo);
    if (changed || selected) {
      follow = !!scene.focus;
      camera = scene.focus ? frameGroup(layout, scene.network, scene.focus, w, h) : views.get(repo) ?? home();
    }
    if (searched && scene.matches?.size === 1 && (camera.k > 1 || camera.x || camera.y))
      reveal(scene.network.index.get([...scene.matches][0])!);
  }

  function local(e: MouseEvent): Pt {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  const anchor = (p: Pt) => ({ x: p.x / w - 0.5, y: p.y / h - 0.5 });
  function wheel(e: WheelEvent) {
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? h : 1);
    move(zoomAt(camera, Math.exp(-dy * 0.002), anchor(local(e))));
  }
  function down(e: PointerEvent) {
    if (e.button !== 0 || !scene || pointers.size >= 2) return;
    const at = local(e);
    pointers.set(e.pointerId, at);
    tap = pointers.size === 1 ? at : null;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* pointer already released */ }
  }
  function drag(e: PointerEvent) {
    const at = local(e);
    const prev = pointers.get(e.pointerId);
    if (!prev) {
      if (!pointers.size && e.pointerType !== 'touch') {
        cursor = at;
        schedule();
      }
      return;
    }
    if (tap && distance(tap, at) < 5) return;
    tap = null;
    canvas.classList.add('panning');
    pointers.set(e.pointerId, at);
    const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)?.[1];
    let start = prev, end = at;
    let c = camera;
    if (other) {
      start = middle(prev, other);
      end = middle(at, other);
      c = zoomAt(c, Math.max(1, distance(at, other)) / Math.max(1, distance(prev, other)), anchor(start));
    }
    move({ ...c, x: c.x + (end.x - start.x) / w, y: c.y + (end.y - start.y) / h });
  }
  function up(e: PointerEvent) {
    if (!pointers.delete(e.pointerId)) return;
    if (!pointers.size) canvas.classList.remove('panning');
    const start = tap;
    tap = null;
    if (!scene || !frame || !start || e.type !== 'pointerup' || distance(local(e), start) >= 5) return;
    const touch = e.pointerType === 'touch';
    const hit = hitAt(start, touch);
    clear();
    if (hit && 'edge' in hit) {
      hover = hit;
      showTip(hit);
    } else choose(hit ? scene.dots[hit.node].id : null, touch);
  }
  function double(e: MouseEvent) {
    if (frame && scene && !pick(frame.nodes, frame.labels, scene.network.edges, local(e), false)) move(home());
  }
  function key(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey || !scene) return;
    const index = hover && 'node' in hover ? hover.node : scene.network.index.get(scene.focus ?? '') ?? -1;
    if (e.key.startsWith('Arrow')) {
      const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      const n = scene.dots.length;
      const node = index < 0 ? (step > 0 ? 0 : n - 1) : (index + step + n) % n;
      if (camera.k > 1 || camera.x || camera.y) reveal(node);
      hoverLabel = undefined;
      hover = { node };
      showTip(hover);
      schedule();
    } else if (e.key === 'Enter' && index >= 0) choose(scene.dots[index].id, false);
    else if (e.key === '+' || e.key === '=' || e.key === '-') zoom(e.key === '-' ? 0.8 : 1.25);
    else if (e.key === '0') move(home());
    else if (e.key === 'Escape') clear();
    else return;
    e.preventDefault();
  }
  function zoom(factor: number) {
    move(zoomAt(camera, factor, { x: 0, y: 0 }));
  }

  const ctrl = new AbortController();
  const options = { signal: ctrl.signal };
  canvas.addEventListener('wheel', wheel, { ...options, passive: false });
  canvas.addEventListener('pointerdown', down, options);
  canvas.addEventListener('pointermove', drag, options);
  canvas.addEventListener('pointerup', up, options);
  canvas.addEventListener('pointercancel', up, options);
  canvas.addEventListener('lostpointercapture', up, options);
  canvas.addEventListener('pointerleave', clear, options);
  canvas.addEventListener('dblclick', double, options);
  canvas.addEventListener('keydown', key, options);
  canvas.addEventListener('blur', clear, options);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  document.fonts?.addEventListener('loadingdone', () => { paint.resetText(); clear(); }, options);
  resize();
  return {
    update, zoom, fit: () => move(home()),
    destroy() {
      ctrl.abort();
      observer.disconnect();
      cancelAnimationFrame(raf);
    },
  };
}
