/**
 * Touch long-press state machine for opening a popup menu on a phone button (T-325, ui/design/phone-sessions.md).
 * Pure logic so unit tests can drive the full lifecycle in Node without a DOM:
 * - starts a timer (`LONG_PRESS_MS`) on a primary touch `pointerdown`;
 * - cancels on movement >= `SWIPE_SLOP`, a second touch, scroll, `pointerup`/`pointercancel`, blur, or disable;
 * - once triggered, holds `heldPointerId` until that pointer lifts, then swallows the browser's delayed synthetic `click`
 *   (and blocks native `contextmenu` throughout) so lifting the finger never launches a default chat or opens a browser menu.
 */
import { SWIPE_SLOP } from './swipe';

/** Hold duration (ms) before the agent menu opens on a phone «+ Чат» button. */
export const LONG_PRESS_MS = 420;

/**
 * Safety window (ms) after `pointerup` of a triggered long-press to swallow the browser's synthetic `click` or native
 * `contextmenu`. Cleared immediately once the click is consumed or a fresh touch begins.
 */
export const LONG_PRESS_SWALLOW_MS = 500;

export interface LongPressStart {
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
}

export interface LongPressMove {
  pointerId: number;
  clientX: number;
  clientY: number;
}

export interface LongPressClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

const defaultClock: LongPressClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

export interface LongPressOptions {
  onTrigger: (pointerId: number) => void;
  delay?: number;
  slop?: number;
  swallowMs?: number;
  clock?: LongPressClock;
}

export interface LongPressController {
  /** Starts tracking a primary touch press; returns true while pending. A secondary pointer cancels an active hold. */
  down(e: LongPressStart, enabled: boolean): boolean;
  /** Cancels pending press if the tracked finger moved at least `slop` px; returns true if cancelled. */
  move(e: LongPressMove): boolean;
  /** Cancels pending press when a second touch arrives anywhere on screen; returns true if cancelled. */
  otherDown(pointerId: number): boolean;
  /** Handles `pointerup` / `pointercancel` for `pointerId` (cancels pending or starts post-release click swallow). */
  up(pointerId: number): void;
  /** Cancels any pending hold (scroll, disable, blur) without clearing an already-triggered pointer's click swallow. */
  cancel(): void;
  /** Releases an already-triggered held pointer on window blur so a missing `pointerup` cannot get stuck. */
  blur(): void;
  /** True if the button's `click` belongs to a completed long-press and must be ignored (consumes the swallow flag). */
  consumeClick(): boolean;
  /** True if a `contextmenu` event on the button comes from touch or an active/recent long-press and must be prevented. */
  blocksContextMenu(pointerType?: string): boolean;
  isPending(): boolean;
  isHeld(): boolean;
  /** Clears timers and resets all state (on unmount). */
  dispose(): void;
}

export function createLongPress(opts: LongPressOptions): LongPressController {
  const delay = opts.delay ?? LONG_PRESS_MS;
  const slop = opts.slop ?? SWIPE_SLOP;
  const swallowMs = opts.swallowMs ?? LONG_PRESS_SWALLOW_MS;
  const clock = opts.clock ?? defaultClock;

  let pending: { pointerId: number; startX: number; startY: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let heldPointerId: number | null = null;
  let swallowUntil = 0;

  const clearPending = () => {
    if (timer !== null) {
      clock.clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };

  return {
    down(e, enabled) {
      if (pending && e.pointerId !== pending.pointerId) {
        clearPending();
        return false;
      }
      if (heldPointerId === null) swallowUntil = 0;
      if (!enabled || e.pointerType !== 'touch' || !e.isPrimary) return false;
      clearPending();
      pending = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY };
      timer = clock.setTimeout(() => {
        if (!pending) return;
        const id = pending.pointerId;
        timer = null;
        pending = null;
        heldPointerId = id;
        opts.onTrigger(id);
      }, delay);
      return true;
    },

    move(e) {
      if (!pending || e.pointerId !== pending.pointerId) return false;
      if (Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY) >= slop) {
        clearPending();
        return true;
      }
      return false;
    },

    otherDown(pointerId) {
      if (!pending || pointerId === pending.pointerId) return false;
      clearPending();
      return true;
    },

    up(pointerId) {
      if (pending && pointerId === pending.pointerId) {
        clearPending();
        return;
      }
      if (heldPointerId !== null && pointerId === heldPointerId) {
        heldPointerId = null;
        swallowUntil = clock.now() + swallowMs;
      }
    },

    cancel() {
      clearPending();
    },

    blur() {
      clearPending();
      if (heldPointerId !== null) {
        heldPointerId = null;
        swallowUntil = clock.now() + swallowMs;
      }
    },

    consumeClick() {
      if (heldPointerId !== null) return true;
      if (swallowUntil > 0) {
        const active = clock.now() <= swallowUntil;
        swallowUntil = 0;
        return active;
      }
      return false;
    },

    blocksContextMenu(pointerType) {
      return pointerType === 'touch' || pending !== null || heldPointerId !== null || (swallowUntil > 0 && clock.now() <= swallowUntil);
    },

    isPending: () => pending !== null,
    isHeld: () => heldPointerId !== null,

    dispose() {
      clearPending();
      heldPointerId = null;
      swallowUntil = 0;
    },
  };
}
