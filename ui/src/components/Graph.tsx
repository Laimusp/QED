/**
 * Task graph «ветками» (lib/layout.ts): plates from left to right — the base on the left, its continuation on the
 * right; branches in a column, tasks without a branch in a grid below. Closed tasks show only where an open task stands
 * on them («закрытые» shows them all), «связана с» only at the selected and the hovered task («все связи» shows all).
 *
 * Everything is drawn in screen px: each render maps the layout (scene px) through pan and zoom, so lines stay 1–2 px
 * and text 13 px at any zoom; a plate holds as many text lines as its height on screen allows (lib/graph.ts). A new
 * layout flies the plates to their places (--t-slow, none under prefers-reduced-motion). Plates are not dragged: the
 * layout comes from the cards.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import type { Graph as ApiGraph, RecordSummary } from '@shared/api';
import { GRAPH_EDGE_LABEL, TASK_STATUS_LABEL, plural, taskRef } from '@shared/labels';
import { rest } from '../api';
import { IcState } from '../icons2';
import { LOOP_TEXT, estimateWidth, graphFocus, labelRole, nodeTitle, pairTitle, placeLabels, plateLines, wrapText, type GraphLink, type LabelFont, type LabelNode, type Measure } from '../lib/graph';
import { ARROW, isOpen, hiddenLinks, layoutGraph, routeBetween, routePath, type GraphLayout, type Pair, type Plate, type Pt } from '../lib/layout';
import { motionMs } from '../lib/motion';
import { shownState, type ShownState } from '../lib/sessionstate';
import { matchesQuery } from '../lib/text';
import { addToast, isLive, openRecord, selectTask, sessionsByTask, tasksById, useStore } from '../store';
import { glyphTitle } from '../lib/agent';
import { agentOf } from '@shared/api';

interface Tf {
  x: number;
  y: number;
  k: number;
}

const MIN_K = 0.1;
const MAX_K = 2;
/** first look: the whole graph when its titles still read at that zoom (one line), else readable from the top left */
const FIT_READABLE_K = 0.625;
const START_K = 0.875;
/** screen px of air around the drawing (the buttons and the legend are rows of their own) */
const PAD = { top: 16, bottom: 16, x: 24 };
/** text inside a plate: left and right padding, screen px */
const TEXT_X = 10;
/** room for the session glyph at the end of the first line, screen px */
const GLYPH = 18;
/** a title squeezed next to the number needs this much room, else the number stands alone (≈ 5 letters) */
const MIN_HEAD = 48;

/** Pan and zoom per project, and the switches: they survive Board ↔ Graph (that remounts the component). */
const views = new Map<string, Tf>();
const toggles = { records: false, closed: false, related: false };

/** Label width on a canvas with the fonts of tokens.css (13 px), cached; the estimate when there is no canvas. */
const widthCache = new Map<string, number>();
let canvas: { ctx: CanvasRenderingContext2D; fonts: Record<LabelFont, string> } | null | undefined;
const measure: Measure = (text, font) => {
  const key = `${font}\u0000${text}`;
  const hit = widthCache.get(key);
  if (hit !== undefined) return hit;
  if (canvas === undefined) {
    canvas = null;
    const ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
    if (ctx) {
      const css = getComputedStyle(document.documentElement);
      const sans = css.getPropertyValue('--font').trim() || 'sans-serif';
      const mono = css.getPropertyValue('--mono').trim() || 'monospace';
      const fonts: Record<LabelFont, string> = { mono: `13px ${mono}`, sans: `13px ${sans}`, 'sans-medium': `500 13px ${sans}`, 'sans-bold': `600 13px ${sans}` };
      ctx.font = fonts.sans;
      if (ctx.font.includes('13px')) canvas = { ctx, fonts }; // a font string the canvas rejects keeps «10px sans-serif»
    }
  }
  let w = estimateWidth(text, font);
  if (canvas) {
    canvas.ctx.font = canvas.fonts[font];
    w = canvas.ctx.measureText(text).width;
  }
  if (widthCache.size > 5000) widthCache.clear();
  widthCache.set(key, w);
  return w;
};

/** Wrapped titles, cached: the width goes in 4 px steps, so zooming rewraps a plate only now and then. */
const wrapCache = new Map<string, string[]>();
function wrapped(text: string, width: number, max: number, font: LabelFont): string[] {
  const w = Math.floor(width / 4) * 4;
  const key = `${font}\u0000${max}\u0000${w}\u0000${text}`;
  let hit = wrapCache.get(key);
  if (!hit) {
    if (wrapCache.size > 4000) wrapCache.clear();
    hit = wrapText(text, w, max, font, measure);
    wrapCache.set(key, hit);
  }
  return hit;
}

const moreText = (n: number) => `ещё ${n} ${plural(n, ['закрытая подзадача', 'закрытые подзадачи', 'закрытых подзадач'])}`;

/** Legend sample: the scene's `.link` classes drawn at 1:1. */
function LinkSample({ cls, arrow }: { cls: string; arrow?: boolean }) {
  return (
    <svg className="sample" width="20" height="10" viewBox="0 0 20 10" aria-hidden="true">
      <g className={`link ${cls}`}>
        <line className="line" x1="1" y1="5" x2={arrow ? 13 : 19} y2="5" />
        {arrow && <path className="tip" d="M12 1.5L19 5 12 8.5z" />}
      </g>
    </svg>
  );
}

interface TextRow {
  key: string;
  cls: string;
  text: ReactNode;
}

export function Graph() {
  const tasks = useStore((s) => s.tasks);
  const sessions = useStore((s) => s.sessions);
  // a task whose session waits only for its second opinion is not one that waits for you (T-180)
  const reviews = useStore((s) => s.reviews);
  const records = useStore((s) => s.records);
  const search = useStore((s) => s.search);
  const selected = useStore((s) => s.selected);
  const panelRecord = useStore((s) => s.panelRecord);
  const repoRoot = useStore((s) => s.repo?.root ?? '');
  const [showRecords, setShowRecords] = useState(toggles.records);
  const [showClosed, setShowClosed] = useState(toggles.closed);
  const [showRelated, setShowRelated] = useState(toggles.related);
  const [serverGraph, setServerGraph] = useState<ApiGraph | null>(null);
  const [serverRecords, setServerRecords] = useState<RecordSummary[] | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    toggles.records = showRecords;
    toggles.closed = showClosed;
    toggles.related = showRelated;
  }, [showRecords, showClosed, showRelated]);

  // «заменяет» between records (and full record tags trimmed in `?slim=1` WS state) comes from `GET /api/state?records=1`
  useEffect(() => {
    if (!showRecords) return;
    let alive = true;
    rest
      .state(true)
      .then((st) => {
        if (!alive) return;
        setServerGraph(st.graph);
        setServerRecords(st.records);
      })
      .catch((e: Error) => addToast('error', `записи решений для графа не загрузились: ${e.message}`));
    return () => {
      alive = false;
    };
  }, [showRecords, records]);

  const activeRecords = showRecords && serverRecords ? serverRecords : records;

  const byTask = tasksById(tasks);
  // the selected task shows even when the filter hides it; an open one is always on the graph — a click on it does
  // not lay the graph out again
  const selectedTask = selected ? byTask.get(selected) : undefined;
  const keep = !showClosed && selectedTask && !isOpen(selectedTask.status) ? selectedTask.id : null;
  const layout = useMemo<GraphLayout>(
    () =>
      layoutGraph({
        tasks,
        records: showRecords ? records : undefined,
        supersedes: showRecords && serverGraph ? serverGraph.edges.filter((e) => e.kind === 'supersedes') : undefined,
        showClosed,
        keep,
      }),
    [tasks, records, showRecords, serverGraph, showClosed, keep],
  );

  const recordById = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const liveByTask = useMemo(() => {
    const m = new Map<string, ShownState>();
    for (const [task, s] of sessionsByTask(sessions)) if (isLive(s)) m.set(task, shownState(s, reviews.get(task)));
    return m;
  }, [sessions, reviews]);

  const links = useMemo<GraphLink[]>(() => layout.pairs.map((p) => ({ from: p.up, to: p.down, kind: p.kinds[0] })), [layout]);
  const q = search.trim();
  const isMatch = useMemo(() => {
    if (!q) return null;
    const hits = new Set<string>();
    for (const t of tasks) if (matchesQuery(q, { id: t.id, title: t.title, tags: t.tags })) hits.add(t.id);
    if (showRecords) for (const r of activeRecords) if (matchesQuery(q, { id: r.id, title: r.title, tags: r.tags })) hits.add(r.id);
    return (id: string) => hits.has(id);
  }, [q, tasks, activeRecords, showRecords]);
  // the panel's record when it is on the graph, else the panel's task
  const focusId = panelRecord && layout.plates.has(panelRecord) ? panelRecord : selected && layout.plates.has(selected) ? selected : null;
  const focus = useMemo(() => graphFocus(links, focusId, isMatch), [links, focusId, isMatch]);
  const hiddenMatches = isMatch ? tasks.filter((t) => isMatch(t.id) && !layout.plates.has(t.id)).length : 0;
  const hiddenOfFocus = focusId && byTask.has(focusId) ? hiddenLinks(tasks, layout.plates, focusId) : 0;

  // ---- pan and zoom (per project)
  const svgRef = useRef<SVGSVGElement>(null);
  const rootRef = useRef(repoRoot);
  rootRef.current = repoRoot;
  // App.tsx remounts the graph per project: the view starts from that project's one
  const [tf, setTfState] = useState<Tf | null>(() => views.get(repoRoot) ?? null);
  const setTf = useCallback((v: Tf | ((t: Tf) => Tf)) => {
    setTfState((t) => {
      const next = typeof v === 'function' ? v(t ?? { x: PAD.x, y: PAD.top, k: 1 }) : v;
      views.set(rootRef.current, next);
      return next;
    });
  }, []);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  /** `all` — the whole graph whatever the zoom («по центру», double click); else the first look (see FIT_READABLE_K) */
  const view = useCallback(
    (all: boolean) => {
      const svg = svgRef.current;
      const w = svg?.clientWidth ?? 0;
      const h = svg?.clientHeight ?? 0;
      if (!w || !h) return;
      const { width, height, plates } = layoutRef.current;
      if (!plates.size) return setTf({ x: PAD.x, y: PAD.top, k: 1 });
      const fit = Math.min((w - 2 * PAD.x) / width, (h - PAD.top - PAD.bottom) / height, 1);
      if (all || fit >= FIT_READABLE_K) {
        const k = Math.min(MAX_K, Math.max(MIN_K, fit));
        setTf({ k, x: (w - width * k) / 2, y: PAD.top + Math.max(0, (h - PAD.top - PAD.bottom - height * k) / 2) });
      } else setTf({ k: START_K, x: PAD.x, y: PAD.top });
    },
    [setTf],
  );
  // the first look at this project, as soon as the scene has a size
  useLayoutEffect(() => {
    if (!tf) view(false);
  });

  // wheel zoom around the cursor (native listener: React's onWheel is passive)
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      setTf((t) => {
        const k = Math.min(MAX_K, Math.max(MIN_K, t.k * Math.pow(1.0015, -e.deltaY)));
        const ratio = k / t.k;
        return { k, x: px - (px - t.x) * ratio, y: py - (py - t.y) * ratio };
      });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [setTf]);

  // pan by dragging anywhere; a press that did not move is a click on the plate under it. The pointer is captured only
  // once the press moves: a click and a double click keep the plate as their target, the hover does not blink
  const panRef = useRef<{ sx: number; sy: number; ox: number; oy: number; id: string | null; moved: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const plateAt = (target: EventTarget | null) => (target instanceof Element ? (target.closest('[data-id]')?.getAttribute('data-id') ?? null) : null);
  const onDown = (e: RPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const t = tf ?? { x: PAD.x, y: PAD.top, k: 1 };
    panRef.current = { sx: e.clientX, sy: e.clientY, ox: t.x, oy: t.y, id: plateAt(e.target), moved: 0 };
  };
  const onMove = (e: RPointerEvent<SVGSVGElement>) => {
    const p = panRef.current;
    if (!p) return;
    p.moved = Math.max(p.moved, Math.abs(e.clientX - p.sx) + Math.abs(e.clientY - p.sy));
    if (p.moved < 4) return;
    if (!panning) {
      setPanning(true);
      setHover(null);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic or already-released pointer */
      }
    }
    setTf((t) => ({ ...t, x: p.ox + (e.clientX - p.sx), y: p.oy + (e.clientY - p.sy) }));
  };
  const endPan = (e: RPointerEvent<SVGSVGElement>) => {
    const p = panRef.current;
    panRef.current = null;
    setPanning(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    return p;
  };
  // the system took the pointer (a long touch, a gesture): no click
  const onCancel = (e: RPointerEvent<SVGSVGElement>) => void endPan(e);
  const onUp = (e: RPointerEvent<SVGSVGElement>) => {
    const p = endPan(e);
    if (!p || p.moved >= 4 || !p.id) return;
    const plate = layout.plates.get(p.id);
    if (plate?.kind === 'more') setShowClosed(true);
    else if (plate?.kind === 'record') {
      const owner = recordById.get(plate.id)?.task;
      if (owner) selectTask(owner);
      openRecord(plate.id);
    } else if (plate) selectTask(plate.id);
  };

  // ---- flight: a new layout moves the plates from where they are drawn now
  const [, frame] = useReducer((x: number) => x + 1, 0);
  const drawnRef = useRef<Map<string, Pt>>(new Map());
  const flightRef = useRef<{ layout: GraphLayout; from: Map<string, Pt>; t0: number; dur: number } | null>(null);
  if (flightRef.current?.layout !== layout) {
    const from = drawnRef.current;
    let moved = false;
    for (const [id, p] of layout.plates) {
      const was = from.get(id);
      if (was && (was.x !== p.x || was.y !== p.y)) moved = true;
    }
    flightRef.current = { layout, from: new Map(from), t0: performance.now(), dur: moved ? motionMs('--t-slow') : 0 };
  }
  const fl = flightRef.current;
  const progress = fl.dur > 0 ? Math.min(1, (performance.now() - fl.t0) / fl.dur) : 1;
  const flying = progress < 1;
  const ease = 1 - Math.pow(1 - progress, 3);
  useEffect(() => {
    if (!flying) return;
    const id = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(id);
  });
  const boxes = new Map<string, Plate>();
  for (const p of layout.plates.values()) {
    const a = flying ? fl.from.get(p.id) : undefined;
    boxes.set(p.id, a ? { ...p, x: a.x + (p.x - a.x) * ease, y: a.y + (p.y - a.y) * ease } : p);
  }
  drawnRef.current = new Map([...boxes].map(([id, b]) => [id, { x: b.x, y: b.y }]));

  // ---- drawing, screen px
  const T = tf ?? { x: PAD.x, y: PAD.top, k: 1 };
  const k = T.k;
  // on the pixel grid: a 1 px line sits on a pixel's middle, a 2 px one between two pixels — both stay sharp
  const px = (v: number, half: boolean) => Math.round(v) + (half ? 0.5 : 0);
  const thin = (p: Pt): Pt => ({ x: px(T.x + p.x * k, true), y: px(T.y + p.y * k, true) });
  const bold = (p: Pt): Pt => ({ x: px(T.x + p.x * k, false), y: px(T.y + p.y * k, false) });
  // arrow tips: 8 px down to zoom 0.6, then smaller with the plates (4 px at 0.1)
  const tipSize = Math.max(4, Math.min(ARROW, 4 + (k - 0.1) * 8));
  const hoverId = hover && boxes.has(hover) ? hover : null;
  const touches = (p: Pair, id: string | null) => id !== null && (p.up === id || p.down === id);
  const ref = (id: string) => taskRef(id, byTask.get(id)?.title ?? recordById.get(id)?.title);
  const reasonsOf = (id: string) => byTask.get(id)?.link_reasons;

  const linkEls: ReactNode[] = [];
  // the legend names only what the graph shows
  const shown = { tree: false, wait: false, related: false, loop: false, decision: false, supersedes: false };
  let anyRelated = false;
  for (const p of layout.pairs) {
    const related = !p.structural && p.kinds.includes('related');
    anyRelated ||= related;
    const hot = touches(p, hoverId) || touches(p, focusId);
    if (related && !showRelated && !hot) continue;
    const waits = p.wait !== null && !p.loop;
    shown.related ||= related;
    shown.loop ||= p.loop;
    shown.wait ||= waits;
    shown.decision ||= p.kinds[0] === 'decision';
    shown.supersedes ||= p.kinds[0] === 'supersedes';
    shown.tree ||= p.structural && p.kinds[0] !== 'decision' && !p.loop && !waits;
    const a = boxes.get(p.up)!;
    const b = boxes.get(p.down)!;
    const route = (!flying && layout.routes.get(p.key)) || routeBetween(a, b, boxes.values());
    const more = b.kind === 'more';
    const kind = p.kinds[0];
    const cls = ['link', p.structural ? (more ? 'more' : kind === 'decision' ? 'decision' : 'tree') : kind, waits ? 'blocking' : '', p.loop ? 'loop' : '', hot ? 'hot' : '', focus.edgeFaded({ from: p.up, to: p.down, kind }) ? 'faded' : '']
      .filter(Boolean)
      .join(' ');
    // «зависит от» between open tasks: the arrow points at the waiting one; «заменяет»: at the replaced record
    const tipAt = waits ? p.wait : kind === 'supersedes' ? p.up : null;
    const { d, tip } = routePath(route, waits ? bold : thin, tipAt === null ? null : tipAt === route.to ? 'end' : 'start', tipSize);
    const title = more ? `${moreText(b.hidden?.length ?? 0)} — у ${ref(p.up)}` : pairTitle(p, ref, reasonsOf);
    linkEls.push(
      <g key={p.key} className={cls}>
        <title>{title}</title>
        <path className="hit" d={d} />
        <path className="line" d={d} />
        {tip && <path className="tip" d={tip} />}
      </g>,
    );
  }

  const plateEls: ReactNode[] = [];
  const textEls: ReactNode[] = [];
  const labelNodes: LabelNode[] = [];
  for (const b of boxes.values()) {
    const X = T.x + b.x * k;
    const Y = T.y + b.y * k;
    const W = b.w * k;
    const H = b.h * k;
    const task = b.kind === 'task' ? byTask.get(b.id) : undefined;
    const rec = b.kind === 'record' ? recordById.get(b.id) : undefined;
    const live = task ? (liveByTask.get(task.id) ?? null) : null;
    const waits = live === 'waiting' || live === 'needs_input';
    const faded = focus.nodeFaded(b.id);
    const status = task?.status ?? rec?.status ?? '';
    const closed = !!task && !isOpen(task.status);
    const sel = b.id === focus.id;
    const cls = ['plate', b.kind, status, closed ? 'closed' : '', sel ? 'selected' : '', b.id === hoverId ? 'hover' : '', faded ? 'faded' : ''].filter(Boolean).join(' ');
    const title = task
      ? nodeTitle({ id: task.id, kind: 'task', label: task.title, status: task.status, live, agent: agentOf(sessionsByTask(sessions).get(task.id)) })
      : rec
        ? nodeTitle({ id: rec.id, kind: 'record', label: rec.title, status: rec.status })
        : `${moreText(b.hidden?.length ?? 0)}: ${(b.hidden ?? []).map((id) => ref(id)).join(', ')}`;
    const inset = Math.min(10, H / 4);
    plateEls.push(
      <g key={b.id} data-id={b.id} className={cls} onPointerEnter={() => setHover(b.id)} onPointerLeave={() => setHover((h) => (h === b.id ? null : h))}>
        <title>{title}</title>
        {/* a 1 px frame on a pixel's middle, the selected 2 px one between pixels */}
        <rect className="body" x={px(X, !sel)} y={px(Y, !sel)} width={Math.round(X + W) - Math.round(X)} height={Math.round(Y + H) - Math.round(Y)} rx={Math.min(8, Math.max(2, 8 * k))} />
        {waits && <rect className="bar" x={X} y={Y + inset} width={3} height={H - 2 * inset} rx={1.5} />}
      </g>,
    );

    // text inside: as many 16 px lines as the plate holds on screen
    const n = plateLines(b.h, k);
    const tx = Math.min(TEXT_X, Math.max(4, TEXT_X * k));
    const avail = W - 2 * tx;
    const rows: TextRow[] = [];
    let glyph: ShownState | null = null;
    if (n > 0 && avail > 0) {
      if (task) {
        const idW = measure(task.id, 'mono');
        if (live && idW + GLYPH <= avail) glyph = live;
        const room = avail - idW - (glyph ? GLYPH : 0);
        const word = task.status === 'backlog' ? '' : ` · ${TASK_STATUS_LABEL[task.status]}`;
        // one line: the number and the start of the title (the frame tells the status); more: the status word too
        const head = n === 1 && room >= MIN_HEAD ? wrapped(task.title, room - 5, 1, 'sans-medium')[0] : undefined;
        const wordFits = n > 1 && !!word && measure(word, 'sans') <= room;
        rows.push({
          key: 'id',
          cls: 'head',
          text: (
            <>
              <tspan className="id">{task.id}</tspan>
              {wordFits && <tspan className="st">{word}</tspan>}
              {head && <tspan className="title">{` ${head}`}</tspan>}
            </>
          ),
        });
        wrapped(task.title, avail, Math.min(n - 1, 3), 'sans-medium').forEach((line, i) => rows.push({ key: `t${i}`, cls: 'title', text: line }));
      } else if (rec) {
        wrapped(rec.title, avail, Math.min(n, 2), 'sans').forEach((line, i) => rows.push({ key: `t${i}`, cls: 'title', text: line }));
      } else {
        wrapped(moreText(b.hidden?.length ?? 0), avail, 1, 'sans').forEach((line, i) => rows.push({ key: `t${i}`, cls: 'title', text: line }));
      }
    }
    if (rows.length) {
      const top = Y + (H - rows.length * 16) / 2;
      textEls.push(
        <g key={b.id} className={`${b.kind}${closed ? ' closed' : ''}${faded ? ' faded' : ''}`}>
          {rows.map((r, i) => (
            <text key={r.key} className={r.cls} x={X + tx} y={top + i * 16 + 12}>
              {r.text}
            </text>
          ))}
          {glyph && <IcState state={glyph} size={12} x={X + W - tx - 12} y={top + 2} title={task ? glyphTitle(sessionsByTask(sessions).get(task.id), glyph) : undefined} />}
        </g>,
      );
    }
    // too small for a line: an outside label, only when the plate matters (selected, neighbour, match, waiting, hovered)
    labelNodes.push({
      id: b.id,
      kind: b.kind === 'record' ? 'record' : 'task',
      title: task?.title ?? rec?.title ?? '',
      role: labelRole(b.id, { focus, isMatch, waiting: waits }),
      faded,
      x: X + W / 2,
      y: Y + H / 2,
      ext: 0,
      hw: W / 2,
      hh: H / 2,
      skip: rows.length > 0 || b.kind === 'more',
    });
  }
  const labels = placeLabels(labelNodes, k, { hover: hoverId, measure });

  const hints: ReactNode[] = [];
  const hasPlates = layout.plates.size > 0;
  const closedLabel = hasPlates ? 'закрытые' : tasks.some((t) => t.status === 'dropped')
    ? tasks.some((t) => t.status === 'done') ? 'Показать закрытые и отменённые' : 'Показать отменённые'
    : 'Показать закрытые';
  if (hiddenMatches > 0) {
    hints.push(
      <button key="matches" className="linklike dim" onClick={() => setShowClosed(true)} title="Показать закрытые задачи">
        ещё {hiddenMatches} {plural(hiddenMatches, ['совпадение', 'совпадения', 'совпадений'])} среди закрытых
      </button>,
    );
  }
  if (hiddenOfFocus > 0) {
    hints.push(
      <span key="hidden" className="dim">
        ещё {hiddenOfFocus} {plural(hiddenOfFocus, ['связь', 'связи', 'связей'])} с закрытыми задачами — видно в панели
      </span>,
    );
  }
  const toggle = (on: boolean) => `btn${on ? ' on' : ' ghost'}`;

  return (
    <div className="graph">
      {tasks.length > 0 && (
        <div className="tools">
          {hasPlates && (
            <button className={toggle(showRecords)} aria-pressed={showRecords} onClick={() => setShowRecords((v) => !v)} title={showRecords ? 'Убрать записи решений с графа' : 'Показать записи решений на графе'}>
              решения
            </button>
          )}
          {layout.hiddenClosed > 0 && (
            <button className={toggle(showClosed)} aria-pressed={showClosed} onClick={() => setShowClosed((v) => !v)} title={showClosed ? 'Оставить закрытые задачи, на которые опираются открытые' : 'Показать все закрытые и отменённые задачи'}>
              {closedLabel} · {layout.hiddenClosed}
            </button>
          )}
          {hasPlates && anyRelated && (
            <button className={toggle(showRelated)} aria-pressed={showRelated} onClick={() => setShowRelated((v) => !v)} title={showRelated ? '«Связана с» — только у выбранной задачи' : 'Показать все связи «связана с»'}>
              все связи
            </button>
          )}
          {hasPlates && (
            <button className="btn ghost" onClick={() => view(true)} title="Показать весь граф">
              по центру
            </button>
          )}
          {hints}
        </div>
      )}
      <svg
        ref={svgRef}
        className={panning ? 'panning' : undefined}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onDoubleClick={(e) => {
          if (!plateAt(e.target)) view(true);
        }}
      >
        <g className="links">{linkEls}</g>
        <g className="plates">{plateEls}</g>
        <g className="ptext" aria-hidden="true">
          {textEls}
        </g>
        <g className="labels" aria-hidden="true">
          {labels.map((l) => (
            <g key={l.id} className={`lbl ${l.nodeKind} ${l.role}${l.faded ? ' faded' : ''}`}>
              {l.lines.map((ln) => (
                <text key={ln.kind} className={ln.kind} x={l.x} y={ln.y} textAnchor={l.anchor}>
                  {ln.text}
                </text>
              ))}
            </g>
          ))}
        </g>
      </svg>
      <div className="legend">
        {shown.tree && (
          <span>
            <LinkSample cls="tree" /> {GRAPH_EDGE_LABEL.parent}, {GRAPH_EDGE_LABEL.depends_on}
          </span>
        )}
        {shown.wait && (
          <span>
            <LinkSample cls="tree blocking" arrow /> {GRAPH_EDGE_LABEL.depends_on} незакрытой — стрелка к той, что ждёт
          </span>
        )}
        {hasPlates && anyRelated && (
          <span>
            <LinkSample cls="related" /> {GRAPH_EDGE_LABEL.related}
            {showRelated ? '' : ' — у выбранной задачи'}
          </span>
        )}
        {shown.loop && (
          <span>
            <LinkSample cls="tree loop" /> {LOOP_TEXT}
          </span>
        )}
        {shown.decision && (
          <span>
            <LinkSample cls="decision" /> {GRAPH_EDGE_LABEL.decision}
          </span>
        )}
        {shown.supersedes && (
          <span>
            <LinkSample cls="supersedes" arrow /> {GRAPH_EDGE_LABEL.supersedes}
          </span>
        )}
        {layout.plates.size > 0 && <span>без пометки — в очереди</span>}
      </div>
    </div>
  );
}
