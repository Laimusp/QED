/**
 * Touch double-tap state machine for opening the rewind menu on a chat message (T-355, ui/design/chat-rewind.md).
 * Pure logic with an injectable clock so unit tests can drive every timing and gesture boundary in Node without a DOM:
 * - tracks only primary touch presses (`pointerType === 'touch' && isPrimary`); mouse/pen stay untouched;
 * - each tap must stay within `slop` px (`SWIPE_SLOP`) and finish within `maxHold` ms (so long-press text selection and
 *   scrolling never count as a tap);
 * - a second tap on the same target within `maxGap` ms of the first tap's lift and within `maxDist` px triggers once;
 * - cancels pending taps on movement >= `slop`, a second finger, scroll, `pointercancel`, blur, or ineligible target;
 * - arms a short post-trigger swallow window (`swallowMs`) so delayed synthetic mouse/click/dblclick events from the
 *   second tap cannot auto-click the opened menu item, dismiss the shield, or select a stray word, and clears the window
 *   as soon as the next real pointer press starts.
 */
import { SWIPE_SLOP } from './swipe';

/** Max gap (ms) from the first tap's lift to the second tap's press. */
export const DOUBLE_TAP_MS = 350;
/** Max duration (ms) of a single tap; longer presses are long-presses (text selection). */
export const DOUBLE_TAP_HOLD_MS = 300;
/** Max distance (px) between the first and second tap (matches `--ctl-xl` touch target). */
export const DOUBLE_TAP_DIST = 44;
/** Movement (px) during one tap before it becomes a scroll or swipe. */
export const DOUBLE_TAP_SLOP = SWIPE_SLOP;
/** Safety window (ms) after trigger to swallow the second tap's synthetic click / dblclick. */
export const DOUBLE_TAP_SWALLOW_MS = 500;

export interface DoubleTapStart {
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
}

export interface DoubleTapMove {
  pointerId: number;
  clientX: number;
  clientY: number;
}

export interface DoubleTapEnd {
  pointerId: number;
  clientX: number;
  clientY: number;
}

export interface DoubleTapTrigger<T> {
  x: number;
  y: number;
  target: T;
}

export interface DoubleTapClock {
  now: () => number;
}

const defaultClock: DoubleTapClock = {
  now: () => Date.now(),
};

export interface DoubleTapOptions<T> {
  onTrigger?: (hit: DoubleTapTrigger<T>) => void;
  maxGap?: number;
  maxHold?: number;
  maxDist?: number;
  slop?: number;
  swallowMs?: number;
  clock?: DoubleTapClock;
}

export interface DoubleTapController<T> {
  /** Starts tracking a primary touch tap on `target` (null = ineligible control/gap, cancels pending first tap). */
  down(e: DoubleTapStart, target: T | null): boolean;
  /** Cancels the current tap (and pending first tap) if the tracked finger moved >= `slop` px. */
  move(e: DoubleTapMove): boolean;
  /** Cancels pending tap state when a second finger touches or a press lands outside the feed. */
  otherDown(pointerId: number): boolean;
  /** Completes a tracked tap; returns the trigger payload when this tap completes a valid double-tap. */
  up(e: DoubleTapEnd): DoubleTapTrigger<T> | null;
  /** Cancels active/pending taps (scroll, pointercancel, blur, selection) without dropping an active click swallow. */
  cancel(): void;
  /** Clears the post-trigger synthetic event swallow window (on a fresh real pointer or key event). */
  clearSwallow(): void;
  /** True while delayed synthetic mouse/click/dblclick events from the triggering second tap should be ignored. */
  isSwallowing(): boolean;
  isActive(): boolean;
  hasFirst(): boolean;
  /** Resets all state including the swallow window. */
  reset(): void;
}

export function createDoubleTap<T = string>(opts: DoubleTapOptions<T> = {}): DoubleTapController<T> {
  const maxGap = opts.maxGap ?? DOUBLE_TAP_MS;
  const maxHold = opts.maxHold ?? DOUBLE_TAP_HOLD_MS;
  const maxDist = opts.maxDist ?? DOUBLE_TAP_DIST;
  const slop = opts.slop ?? DOUBLE_TAP_SLOP;
  const swallowMs = opts.swallowMs ?? DOUBLE_TAP_SWALLOW_MS;
  const clock = opts.clock ?? defaultClock;

  let active: { pointerId: number; startX: number; startY: number; at: number; target: T } | null = null;
  let first: { x: number; y: number; upAt: number; target: T } | null = null;
  let swallowUntil = 0;

  return {
    down(e, target) {
      if (active && e.pointerId !== active.pointerId) {
        active = null;
        first = null;
        return false;
      }
      swallowUntil = 0;
      if (e.pointerType !== 'touch' || !e.isPrimary || target === null) {
        active = null;
        first = null;
        return false;
      }
      const now = clock.now();
      if (
        first &&
        (now < first.upAt ||
          now - first.upAt > maxGap ||
          first.target !== target ||
          Math.hypot(e.clientX - first.x, e.clientY - first.y) > maxDist)
      ) {
        first = null;
      }
      active = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, at: now, target };
      return true;
    },

    move(e) {
      if (!active || e.pointerId !== active.pointerId) return false;
      if (Math.hypot(e.clientX - active.startX, e.clientY - active.startY) >= slop) {
        active = null;
        first = null;
        return true;
      }
      return false;
    },

    otherDown(pointerId) {
      if (active && pointerId !== active.pointerId) {
        active = null;
        first = null;
        return true;
      }
      if (!active && first) {
        first = null;
        return true;
      }
      return false;
    },

    up(e) {
      if (!active || e.pointerId !== active.pointerId) return null;
      const cur = active;
      active = null;
      const now = clock.now();
      if (now < cur.at || now - cur.at > maxHold) {
        first = null;
        return null;
      }
      if (Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) >= slop) {
        first = null;
        return null;
      }
      if (
        first &&
        first.target === cur.target &&
        cur.at >= first.upAt &&
        cur.at - first.upAt <= maxGap &&
        Math.hypot(cur.startX - first.x, cur.startY - first.y) <= maxDist
      ) {
        first = null;
        swallowUntil = now + swallowMs;
        const hit: DoubleTapTrigger<T> = { x: e.clientX, y: e.clientY, target: cur.target };
        opts.onTrigger?.(hit);
        return hit;
      }
      first = { x: e.clientX, y: e.clientY, upAt: now, target: cur.target };
      return null;
    },

    cancel() {
      active = null;
      first = null;
    },

    clearSwallow() {
      swallowUntil = 0;
    },

    isSwallowing() {
      return swallowUntil > 0 && clock.now() <= swallowUntil;
    },

    isActive: () => active !== null,
    hasFirst: () => first !== null,

    reset() {
      active = null;
      first = null;
      swallowUntil = 0;
    },
  };
}
