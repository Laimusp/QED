/**
 * The board's last steps (T-208): what it handled just before a stall — a heavy message of the server (its type, size
 * and how long its handling took, the board's drawing for it included), a project switch, a terminal's snapshot of the
 * screen. The stall journal (ui/src/diag.ts) adds the steps of a long task's time to its line: the next stall says what
 * the board was doing, not only that it stood.
 */

export interface Step {
  /** when it began (performance.now()) */
  at: number;
  /** what, in a few words: `ws:state 1500K`, `switch`, `term:snapshot 210K` */
  what: string;
  /** how long it took, ms; absent — a moment */
  ms?: number;
}

/** Steps kept: the last ones — a stall is matched with those of its own time. */
export const TRAIL_MAX = 24;
/** A message of the server is a step when its handling took this long or more (ms)… */
export const STEP_MIN_MS = 8;
/** …or it is this big (characters): a terminal's frames and small changes go past by hundreds and say nothing. */
export const STEP_MIN_CHARS = 64 * 1024;

const steps: Step[] = [];

const now = (): number => (typeof performance === 'undefined' ? Date.now() : performance.now());

export function note(what: string, ms?: number, at: number = now()): void {
  steps.push(ms === undefined ? { at, what } : { at, what, ms: Math.round(ms) });
  if (steps.length > TRAIL_MAX) steps.shift();
}

/**
 * A message of the server handled (`type`, `chars` long, its handling begun at `at`): a step when it was heavy. Called
 * in a microtask queued after the handling — React draws the store's change in a microtask queued during it, so the
 * time counts the drawing too.
 */
export function noteMessage(type: string, chars: number, at: number): void {
  const ms = now() - at;
  if (ms < STEP_MIN_MS && chars < STEP_MIN_CHARS) return;
  note(`ws:${type} ${kChars(chars)}`, ms, at);
}

/** The steps begun from `from` to `to` (performance.now()), oldest first. */
export function stepsBetween(from: number, to: number): Step[] {
  return steps.filter((s) => s.at >= from && s.at <= to);
}

/** test helper */
export function clearTrail(): void {
  steps.length = 0;
}

/** A size in K (thousands of characters or bytes), one decimal under 10. */
export function kChars(n: number): string {
  const k = n / 1024;
  return `${k < 10 ? Math.round(k * 10) / 10 : Math.round(k)}K`;
}
