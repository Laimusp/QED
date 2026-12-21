/** Thresholds of the stall journal (ui/src/diag.ts): what counts as a frame gap worth a line. */

/** A frame later than this froze the picture for the eye. */
export const FRAME_GAP_MIN_MS = 1_000;
/** Longer is a sleeping computer or a locked screen, not a stall. */
export const FRAME_GAP_MAX_MS = 60_000;
/** Main-thread tasks from this long on are reported. */
export const LONG_TASK_MIN_MS = 300;

/**
 * How late a frame came — from the moment it was due (`due`, the probe's timer) to the moment it was drawn (`got`):
 * a busy main thread delays the timer, a stuck renderer delays the frame; both freeze the picture. null below a
 * second, above a minute (sleep), or when the board was hidden at any moment since the probe was set (`since`): the
 * browser stops timers and frames of a hidden page on purpose.
 */
export function frameGap(since: number, due: number, got: number, lastHiddenAt: number): number | null {
  const gap = got - due;
  if (gap < FRAME_GAP_MIN_MS || gap > FRAME_GAP_MAX_MS) return null;
  if (lastHiddenAt >= since) return null;
  return Math.round(gap);
}

/**
 * KB that came over the network for the page and its requests (Resource Timing `transferSize`: 0 for an answer from
 * the browser's cache); undefined — the browser does not tell sizes.
 */
export function transferKb(entries: ReadonlyArray<{ transferSize?: number }>): number | undefined {
  if (!entries.length || typeof entries[0].transferSize !== 'number') return undefined;
  let bytes = 0;
  for (const e of entries) bytes += typeof e.transferSize === 'number' && e.transferSize > 0 ? e.transferSize : 0;
  return Math.round(bytes / 1024);
}

/** A long animation frame as the browser times it (Long Animation Frames API, Chrome 123+), the part the line needs. */
export interface FrameScript {
  duration: number;
  /** what called it: `DOMWebSocket.onmessage`, `TimerHandler:setTimeout`, `FrameRequestCallback`… */
  invoker?: string;
  sourceFunctionName?: string;
  sourceURL?: string;
  sourceCharPosition?: number;
  forcedStyleAndLayoutDuration?: number;
}
export interface FrameTiming {
  startTime: number;
  duration: number;
  /** the frame's drawing began (animation callbacks, style, layout); 0 — no drawing in it */
  renderStart?: number;
  styleAndLayoutStart?: number;
  scripts?: readonly FrameScript[];
}

/** The longest line of `what` (`describeStall`): the journal keeps lines short. */
export const WHAT_MAX = 600;
/** Scripts named in the line: the longest ones. */
const TOP_SCRIPTS = 3;

/**
 * What the board did while its main thread stood (T-208), one line for the stall journal: the frame's split (scripts,
 * drawing, style and layout, layout forced by scripts), its longest scripts (caller, function, file:character — the
 * build's own positions), the board's steps of that time (lib/trail.ts) and its state (`context`). A frame with almost
 * no work in it (scripts and drawing far below its length) means the thread did not get the processor: a busy or sleepy
 * computer, not the board.
 */
export function describeStall(frame: FrameTiming | null, steps: readonly { what: string; ms?: number }[], context: string): string {
  const parts: string[] = [];
  if (frame) {
    const end = frame.startTime + frame.duration;
    const scripts = frame.scripts ?? [];
    const script = scripts.reduce((a, s) => a + s.duration, 0);
    const forced = scripts.reduce((a, s) => a + (s.forcedStyleAndLayoutDuration ?? 0), 0);
    const render = frame.renderStart ? end - frame.renderStart : 0;
    const layout = frame.styleAndLayoutStart ? end - frame.styleAndLayoutStart : 0;
    const split = [`frame ${ms(frame.duration)}ms`, `script ${ms(script)}`, `render ${ms(render)}`, `layout ${ms(layout)}`];
    if (forced >= 1) split.push(`forced ${ms(forced)}`);
    parts.push(split.join(' '));
    const top = [...scripts].sort((a, b) => b.duration - a.duration).slice(0, TOP_SCRIPTS).filter((s) => s.duration >= 1);
    if (top.length) parts.push(top.map(scriptLine).join('; '));
  }
  if (steps.length) parts.push(`steps ${steps.map((s) => (s.ms === undefined ? s.what : `${s.what} ${s.ms}ms`)).join(', ')}`);
  if (context) parts.push(context);
  const line = parts.join(' · ');
  return line.length > WHAT_MAX ? `${line.slice(0, WHAT_MAX - 1)}…` : line;
}

const ms = (v: number): number => Math.max(0, Math.round(v));

function scriptLine(s: FrameScript): string {
  const file = (s.sourceURL ?? '').split(/[?#]/)[0].split('/').pop() ?? '';
  const where = file ? ` ${s.sourceFunctionName || '?'}@${file}:${s.sourceCharPosition ?? -1}` : s.sourceFunctionName ? ` ${s.sourceFunctionName}` : '';
  return `${s.invoker || 'script'} ${ms(s.duration)}ms${where}`;
}

/**
 * The frame of a long task: the shortest long animation frame that holds it (a task is a part of a frame); null — none
 * (the browser does not time frames, or none held it).
 */
export function frameOf<T extends FrameTiming>(frames: readonly T[], taskStart: number, taskMs: number): T | null {
  let best: T | null = null;
  for (const f of frames) {
    if (f.startTime > taskStart + 1 || f.startTime + f.duration < taskStart + taskMs - 1) continue;
    if (!best || f.duration < best.duration) best = f;
  }
  return best;
}
