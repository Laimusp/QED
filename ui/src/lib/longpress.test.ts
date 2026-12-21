import { describe, expect, it, vi } from 'vitest';
import { LONG_PRESS_MS, LONG_PRESS_SWALLOW_MS, createLongPress, type LongPressClock } from './longpress';
import { SWIPE_SLOP } from './swipe';

/** Deterministic clock so long-press timings and swallow windows never flake under load. */
function fakeClock() {
  let time = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: LongPressClock = {
    now: () => time,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: time + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      timers.delete(id as unknown as number);
    },
  };
  const advance = (ms: number) => {
    time += ms;
    for (;;) {
      const ready = [...timers.entries()].filter(([, t]) => t.at <= time).sort((a, b) => a[1].at - b[1].at);
      if (!ready.length) break;
      const [id, task] = ready[0];
      timers.delete(id);
      task.fn();
    }
  };
  return { clock, advance, pendingTimers: () => timers.size };
}

const touchDown = (over: Partial<{ pointerId: number; pointerType: string; isPrimary: boolean; clientX: number; clientY: number }> = {}) => ({
  pointerId: 1,
  pointerType: 'touch',
  isPrimary: true,
  clientX: 340,
  clientY: 800,
  ...over,
});

describe('createLongPress (T-325)', () => {
  it('triggers after LONG_PRESS_MS on touch, blocks contextmenu, and swallows the release click once', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    expect(lp.down(touchDown({ pointerId: 7 }), true)).toBe(true);
    expect(lp.isPending()).toBe(true);
    expect(lp.blocksContextMenu('')).toBe(true);

    advance(LONG_PRESS_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();

    advance(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith(7);
    expect(lp.isPending()).toBe(false);
    expect(lp.isHeld()).toBe(true);
    expect(lp.blocksContextMenu('')).toBe(true);

    // Finger stays held for 2 seconds before lifting — release still arms the click swallow
    advance(2_000);
    expect(lp.consumeClick()).toBe(true); // click while still held is swallowed too
    lp.up(7);
    expect(lp.isHeld()).toBe(false);
    expect(lp.blocksContextMenu('')).toBe(true);

    // Delayed synthetic click right after pointerup is swallowed once
    advance(20);
    expect(lp.consumeClick()).toBe(true);
    // Consumed: an immediate next click passes through
    expect(lp.consumeClick()).toBe(false);
    expect(lp.blocksContextMenu('mouse')).toBe(false);
  });

  it('short tap cancels timer before LONG_PRESS_MS and lets the click run normally', () => {
    const { clock, advance, pendingTimers } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    expect(lp.down(touchDown(), true)).toBe(true);
    advance(120);
    lp.up(1);
    expect(pendingTimers()).toBe(0);
    expect(lp.isPending()).toBe(false);

    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();
    expect(lp.consumeClick()).toBe(false);
  });

  it('tolerates jitter under SWIPE_SLOP and cancels once finger moves SWIPE_SLOP or more', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    lp.down(touchDown({ clientX: 300, clientY: 800 }), true);
    // jitter < SWIPE_SLOP: keeps running (hypot(6, 6) = 8.48 < 10)
    expect(lp.move({ pointerId: 1, clientX: 306, clientY: 806 })).toBe(false);
    // unrelated pointer is ignored
    expect(lp.move({ pointerId: 99, clientX: 0, clientY: 0 })).toBe(false);
    expect(lp.isPending()).toBe(true);

    // move >= SWIPE_SLOP cancels
    expect(lp.move({ pointerId: 1, clientX: 300 + SWIPE_SLOP, clientY: 800 })).toBe(true);
    expect(lp.isPending()).toBe(false);
    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();
    expect(lp.consumeClick()).toBe(false);
  });

  it('cancels on second touch, scroll, or blur', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    // second touch via otherDown
    lp.down(touchDown({ pointerId: 1 }), true);
    expect(lp.otherDown(1)).toBe(false);
    expect(lp.otherDown(2)).toBe(true);
    expect(lp.isPending()).toBe(false);
    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();

    // second touch directly on button (down with new pointerId)
    lp.down(touchDown({ pointerId: 3 }), true);
    expect(lp.down(touchDown({ pointerId: 4, isPrimary: false }), true)).toBe(false);
    expect(lp.isPending()).toBe(false);

    // scroll / external cancel
    lp.down(touchDown({ pointerId: 5 }), true);
    lp.cancel();
    expect(lp.isPending()).toBe(false);

    // blur while pending
    lp.down(touchDown({ pointerId: 6 }), true);
    lp.blur();
    expect(lp.isPending()).toBe(false);

    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('clears stale swallow on fresh press when browser never emits a click after long-press', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    lp.down(touchDown({ pointerId: 1 }), true);
    advance(LONG_PRESS_MS);
    lp.up(1);
    // Browser did not fire click; user quickly does a short tap 100 ms later
    advance(100);
    expect(lp.down(touchDown({ pointerId: 2 }), true)).toBe(true);
    advance(80);
    lp.up(2);
    expect(lp.consumeClick()).toBe(false);
  });

  it('expires click swallow after LONG_PRESS_SWALLOW_MS and handles blur while held', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    lp.down(touchDown({ pointerId: 1 }), true);
    advance(LONG_PRESS_MS);
    expect(lp.isHeld()).toBe(true);

    lp.blur();
    expect(lp.isHeld()).toBe(false);
    advance(LONG_PRESS_SWALLOW_MS + 1);
    expect(lp.consumeClick()).toBe(false);
  });

  it('ignores mouse/pen pointers and disabled state, and always blocks touch contextmenu', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    expect(lp.down(touchDown({ pointerType: 'mouse' }), true)).toBe(false);
    expect(lp.down(touchDown({ pointerType: 'pen' }), true)).toBe(false);
    expect(lp.down(touchDown({ pointerType: 'touch' }), false)).toBe(false);
    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();

    expect(lp.blocksContextMenu('touch')).toBe(true);
    expect(lp.blocksContextMenu('mouse')).toBe(false);
    expect(lp.blocksContextMenu('')).toBe(false);
  });

  it('dispose clears pending timers and resets held state', () => {
    const { clock, advance, pendingTimers } = fakeClock();
    const onTrigger = vi.fn();
    const lp = createLongPress({ onTrigger, clock });

    lp.down(touchDown({ pointerId: 1 }), true);
    expect(pendingTimers()).toBe(1);
    lp.dispose();
    expect(pendingTimers()).toBe(0);
    expect(lp.isPending()).toBe(false);
    advance(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();
  });
});
