import { describe, expect, it, vi } from 'vitest';
import {
  DOUBLE_TAP_DIST,
  DOUBLE_TAP_HOLD_MS,
  DOUBLE_TAP_MS,
  DOUBLE_TAP_SLOP,
  DOUBLE_TAP_SWALLOW_MS,
  createDoubleTap,
} from './doubletap';

function fakeClock() {
  let time = 1_000;
  return {
    clock: { now: () => time },
    advance: (ms: number) => {
      time += ms;
    },
    set: (ms: number) => {
      time = ms;
    },
  };
}

const touch = (
  over: Partial<{ pointerId: number; pointerType: string; isPrimary: boolean; clientX: number; clientY: number }> = {},
) => ({
  pointerId: 1,
  pointerType: 'touch',
  isPrimary: true,
  clientX: 180,
  clientY: 320,
  ...over,
});

describe('createDoubleTap (T-355)', () => {
  it('triggers once on two crisp touch taps on the same target and arms synthetic click swallow', () => {
    const { clock, advance } = fakeClock();
    const onTrigger = vi.fn();
    const dt = createDoubleTap<string>({ onTrigger, clock });

    expect(dt.down(touch({ pointerId: 1 }), 'msg-1')).toBe(true);
    advance(60);
    expect(dt.up({ pointerId: 1, clientX: 182, clientY: 321 })).toBeNull();
    expect(dt.hasFirst()).toBe(true);
    expect(dt.isSwallowing()).toBe(false);

    advance(150);
    expect(dt.down(touch({ pointerId: 2, clientX: 195, clientY: 330 }), 'msg-1')).toBe(true);
    advance(50);
    const hit = dt.up({ pointerId: 2, clientX: 196, clientY: 331 });
    expect(hit).toEqual({ x: 196, y: 331, target: 'msg-1' });
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith({ x: 196, y: 331, target: 'msg-1' });
    expect(dt.hasFirst()).toBe(false);
    expect(dt.isSwallowing()).toBe(true);

    // Swallow remains active across multiple synthetic events (mousedown/mouseup/click/dblclick) until expiry or next press
    advance(DOUBLE_TAP_SWALLOW_MS);
    expect(dt.isSwallowing()).toBe(true);
    advance(1);
    expect(dt.isSwallowing()).toBe(false);
  });

  it('clears swallow immediately on a fresh pointerdown or clearSwallow', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(40);
    dt.up({ pointerId: 1, clientX: 180, clientY: 320 });
    advance(100);
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 2, clientX: 180, clientY: 320 })).not.toBeNull();
    expect(dt.isSwallowing()).toBe(true);

    // Third tap clears swallow immediately and starts a fresh first tap (no triple-tap trigger)
    advance(60);
    expect(dt.down(touch({ pointerId: 3 }), 'm1')).toBe(true);
    expect(dt.isSwallowing()).toBe(false);
    advance(40);
    expect(dt.up({ pointerId: 3, clientX: 180, clientY: 320 })).toBeNull();
    expect(dt.hasFirst()).toBe(true);

    dt.clearSwallow();
    expect(dt.isSwallowing()).toBe(false);
  });

  it('does not trigger when gap exceeds DOUBLE_TAP_MS, starting a fresh first tap instead', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(40);
    dt.up({ pointerId: 1, clientX: 180, clientY: 320 });

    advance(DOUBLE_TAP_MS + 1);
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 2, clientX: 180, clientY: 320 })).toBeNull();
    expect(dt.hasFirst()).toBe(true);

    // A quick tap right after that slow second tap completes the new pair
    advance(120);
    dt.down(touch({ pointerId: 3 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 3, clientX: 180, clientY: 320 })).toEqual({ x: 180, y: 320, target: 'm1' });
  });

  it('does not count a long press (> DOUBLE_TAP_HOLD_MS) as a tap, preserving text selection', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(DOUBLE_TAP_HOLD_MS + 1);
    expect(dt.up({ pointerId: 1, clientX: 180, clientY: 320 })).toBeNull();
    expect(dt.hasFirst()).toBe(false);

    // A short tap followed by a long press does not trigger either
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(50);
    dt.up({ pointerId: 2, clientX: 180, clientY: 320 });
    advance(100);
    dt.down(touch({ pointerId: 3 }), 'm1');
    advance(DOUBLE_TAP_HOLD_MS + 1);
    expect(dt.up({ pointerId: 3, clientX: 180, clientY: 320 })).toBeNull();
    expect(dt.hasFirst()).toBe(false);
  });

  it('requires same target and distance within DOUBLE_TAP_DIST', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    // Different target restarts pair on the new target
    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(40);
    dt.up({ pointerId: 1, clientX: 180, clientY: 320 });
    advance(100);
    dt.down(touch({ pointerId: 2 }), 'm2');
    advance(40);
    expect(dt.up({ pointerId: 2, clientX: 180, clientY: 320 })).toBeNull();
    advance(100);
    dt.down(touch({ pointerId: 3 }), 'm2');
    advance(40);
    expect(dt.up({ pointerId: 3, clientX: 180, clientY: 320 })).toEqual({ x: 180, y: 320, target: 'm2' });

    // Too far apart (> DOUBLE_TAP_DIST)
    dt.reset();
    dt.down(touch({ pointerId: 4, clientX: 100, clientY: 200 }), 'm1');
    advance(40);
    dt.up({ pointerId: 4, clientX: 100, clientY: 200 });
    advance(100);
    dt.down(touch({ pointerId: 5, clientX: 100 + DOUBLE_TAP_DIST + 1, clientY: 200 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 5, clientX: 100 + DOUBLE_TAP_DIST + 1, clientY: 200 })).toBeNull();
    expect(dt.hasFirst()).toBe(true);
  });

  it('cancels on drag >= DOUBLE_TAP_SLOP, scroll/cancel, second finger, or ineligible tap', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    // Drag cancels first tap
    dt.down(touch({ pointerId: 1, clientX: 180, clientY: 320 }), 'm1');
    expect(dt.move({ pointerId: 1, clientX: 185, clientY: 325 })).toBe(false); // hypot(5,5)=7.07 < 10
    expect(dt.move({ pointerId: 1, clientX: 180, clientY: 320 + DOUBLE_TAP_SLOP })).toBe(true);
    expect(dt.isActive()).toBe(false);
    expect(dt.up({ pointerId: 1, clientX: 180, clientY: 320 + DOUBLE_TAP_SLOP })).toBeNull();
    expect(dt.hasFirst()).toBe(false);

    // Scroll between tap 1 and tap 2 cancels first tap
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(40);
    dt.up({ pointerId: 2, clientX: 180, clientY: 320 });
    expect(dt.hasFirst()).toBe(true);
    dt.cancel();
    expect(dt.hasFirst()).toBe(false);

    // Second finger (pinch) cancels both active and pending taps
    dt.down(touch({ pointerId: 3 }), 'm1');
    advance(40);
    dt.up({ pointerId: 3, clientX: 180, clientY: 320 });
    advance(80);
    dt.down(touch({ pointerId: 4 }), 'm1');
    expect(dt.otherDown(5)).toBe(true);
    expect(dt.isActive()).toBe(false);
    expect(dt.hasFirst()).toBe(false);

    // Tap on a button / outside feed (target === null or otherDown while waiting) clears first tap
    dt.down(touch({ pointerId: 6 }), 'm1');
    advance(40);
    dt.up({ pointerId: 6, clientX: 180, clientY: 320 });
    advance(80);
    expect(dt.down(touch({ pointerId: 7 }), null)).toBe(false);
    expect(dt.hasFirst()).toBe(false);

    dt.down(touch({ pointerId: 8 }), 'm1');
    advance(40);
    dt.up({ pointerId: 8, clientX: 180, clientY: 320 });
    expect(dt.otherDown(9)).toBe(true);
    expect(dt.hasFirst()).toBe(false);
  });

  it('ignores mouse/pen and non-primary touches, and handles clock jump backwards safely', () => {
    const { clock, advance, set } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    expect(dt.down(touch({ pointerType: 'mouse' }), 'm1')).toBe(false);
    expect(dt.down(touch({ pointerType: 'pen' }), 'm1')).toBe(false);
    expect(dt.down(touch({ isPrimary: false }), 'm1')).toBe(false);

    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(40);
    dt.up({ pointerId: 1, clientX: 180, clientY: 320 });
    set(500); // clock went backwards
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 2, clientX: 180, clientY: 320 })).toBeNull();
  });

  it('cancel preserves an active post-trigger swallow window while reset clears it', () => {
    const { clock, advance } = fakeClock();
    const dt = createDoubleTap<string>({ clock });

    dt.down(touch({ pointerId: 1 }), 'm1');
    advance(40);
    dt.up({ pointerId: 1, clientX: 180, clientY: 320 });
    advance(100);
    dt.down(touch({ pointerId: 2 }), 'm1');
    advance(40);
    expect(dt.up({ pointerId: 2, clientX: 180, clientY: 320 })).not.toBeNull();

    dt.cancel();
    expect(dt.isSwallowing()).toBe(true);

    dt.reset();
    expect(dt.isSwallowing()).toBe(false);
  });
});
