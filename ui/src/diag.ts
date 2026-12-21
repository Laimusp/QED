/**
 * Journal of terminal stalls (SPEC §«HTTP/WS API» POST /api/diag → `~/.qed/diag.jsonl` on the server): what makes a terminal
 * look frozen — a frame of the visible board coming a second late, a long main-thread task, a lost GPU context
 * (terminals.ts), a WebSocket reconnect (boot.ts) — and how long the page took to show the board (`board-load`).
 * Batched: one request per 5 s at most, 50 events; a server without the route (an older QED) answers 404 and the
 * batch is dropped.
 *
 * A long task and a frame gap carry `what` (T-208): what the board was doing — the frame's scripts and drawing (Long
 * Animation Frames), its last heavy steps (lib/trail.ts) and its state (`setDiagContext`, boot.ts). The server keeps the
 * field once its journal knows it (src/server/diag.ts `parseDiag`); until then it is dropped there.
 */
import type { DiagEvent } from '@shared/api';
import { rest } from './api';
import { LONG_TASK_MIN_MS, describeStall, frameGap, frameOf, transferKb, type FrameTiming } from './lib/diag';
import { stepsBetween } from './lib/trail';

/** An event of the journal with what the board was doing (`what`; the server's DiagEvent gets the field with T-208). */
export type BoardDiagEvent = DiagEvent & { what?: string };

/** When the board's code started: the page and its scripts had loaded (the board is one bundle). */
const codeAt = typeof performance === 'undefined' ? 0 : performance.now();
let loadReported = false;

const FLUSH_MS = 5_000;
const MAX_QUEUE = 50;
/** How often a frame is asked for to measure the gap: a constant frame loop would cost the board a frame per vsync. */
const PROBE_EVERY_MS = 250;

let queue: BoardDiagEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;

/** The board's state for a stall's line: tasks, tabs, terminals, chats (boot.ts); '' — none given. */
let context: () => string = () => '';
export function setDiagContext(fn: () => string): void {
  context = fn;
}

/** The page's own part of the state: its elements, whether it is seen and focused, its memory, how long it lives. */
function pageContext(): string {
  const parts: string[] = [];
  try {
    parts.push(context());
  } catch {
    /* a broken context must not cost the line */
  }
  parts.push(`dom ${document.getElementsByTagName('*').length}`, document.visibilityState, document.hasFocus() ? 'focused' : 'unfocused');
  const heap = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory?.usedJSHeapSize;
  if (typeof heap === 'number') parts.push(`heap ${Math.round(heap / 1048576)}MB`);
  parts.push(`up ${Math.round(performance.now() / 60_000)}min`);
  return parts.filter(Boolean).join(' ');
}

export function report(ev: Omit<BoardDiagEvent, 'at'>): void {
  if (queue.length >= MAX_QUEUE) return;
  queue.push({ ...ev, at: new Date().toISOString() });
  flushTimer ??= setTimeout(flush, FLUSH_MS);
}

function flush(): void {
  flushTimer = null;
  const events = queue;
  queue = [];
  if (events.length) rest.diag(events).catch(() => undefined);
}

/**
 * The board got its first `state` (boot.ts): how long since the page started, once per page — with the part the page
 * and its scripts took and the KB that came over the network. A slow launch on a phone is a line of the journal then.
 */
export function reportBoardLoad(): void {
  if (loadReported || typeof performance === 'undefined') return;
  loadReported = true;
  let kb: number | undefined;
  try {
    kb = transferKb([...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')] as PerformanceResourceTiming[]);
  } catch {
    kb = undefined;
  }
  report({ kind: 'board-load', ms: Math.round(performance.now()), page: Math.round(codeAt), ...(kb === undefined ? {} : { kb }) });
}

export function startDiag(): void {
  if (started || typeof document === 'undefined') return;
  started = true;
  let lastHiddenAt = document.hidden ? performance.now() : -Infinity;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) lastHiddenAt = performance.now();
  });
  const probe = (): void => {
    const since = performance.now();
    const due = since + PROBE_EVERY_MS;
    setTimeout(() => {
      requestAnimationFrame(() => {
        const got = performance.now();
        const ms = frameGap(since, due, got, lastHiddenAt);
        if (ms !== null) report({ kind: 'frame-gap', ms, what: describeStall(null, stepsBetween(due - STEPS_BEFORE_MS, got), pageContext()) });
        probe();
      });
    }, PROBE_EVERY_MS);
  };
  probe();
  /** the long animation frames of the last moments (≥ FRAME_KEEP_MS): a long task is reported with its frame */
  const frames: FrameTiming[] = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as FrameTiming[]) {
        if (e.duration < FRAME_KEEP_MS) continue;
        frames.push(e);
        if (frames.length > FRAMES_MAX) frames.shift();
      }
    }).observe({ type: 'long-animation-frame', buffered: false });
  } catch {
    /* no frame timing in this browser: the line has the steps and the state */
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.duration < LONG_TASK_MIN_MS) continue;
        const start = e.startTime;
        const dur = e.duration;
        // the state now, the frame when the browser has timed it: it reports a frame after the frame has ended
        const now = pageContext();
        setTimeout(() => {
          const what = describeStall(frameOf(frames, start, dur), stepsBetween(start - STEPS_BEFORE_MS, start + dur), now);
          report({ kind: 'long-task', ms: Math.round(dur), what });
        }, FRAME_WAIT_MS);
      }
    }).observe({ type: 'longtask', buffered: false });
  } catch {
    /* no long-task timing in this browser */
  }
}

/** Frames this long or longer are kept for the line of a long task (the browser reports from 50 ms). */
const FRAME_KEEP_MS = 100;
const FRAMES_MAX = 32;
/** How long a long task waits for its frame to be reported before its line goes. */
const FRAME_WAIT_MS = 1_000;
/** Steps begun this long before a long task belong to it too: a message handled, then drawn. */
const STEPS_BEFORE_MS = 200;
