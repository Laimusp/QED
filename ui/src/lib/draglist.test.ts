import { describe, expect, it } from 'vitest';
import {
  AUTO_SCROLL_EDGE,
  AUTO_SCROLL_MAX_PX,
  RUBBER_MAX,
  autoScrollDelta,
  groupDragBounds,
  insertLineY,
  insertSlot,
  measureGap,
  neighborShift,
  rubberClamp,
  slotInGroup,
  targetDy,
  type RowRect,
} from './draglist';

describe('draglist.ts (T-324): variable-height drag geometry and auto-scroll', () => {
  // Variable heights: short 44px, tall 70px, short 44px with 2px gap
  const rects: RowRect[] = [
    { top: 0, height: 44 }, // mid 22
    { top: 46, height: 70 }, // mid 81
    { top: 118, height: 44 }, // mid 140
  ];
  const gap = 2;

  it('measureGap derives actual gap between rows with fallback', () => {
    expect(measureGap(rects)).toBe(2);
    expect(measureGap([{ top: 0, height: 44 }])).toBe(2);
    expect(measureGap([])).toBe(2);
  });

  it('targetDy and groupDragBounds compute exact pixel offsets for variable row heights', () => {
    // Move short row 2 (top 118, h 44) up to slot 1 (past tall 70+2) and slot 0 (past 70+2 + 44+2)
    expect(targetDy(rects, gap, 2, 1)).toBe(-72);
    expect(targetDy(rects, gap, 2, 0)).toBe(-118);
    expect(groupDragBounds(rects, gap, 2)).toEqual({ min: -118, max: 0 });

    // Move short row 0 (top 0, h 44) down to slot 1 (past tall 70+2) and slot 2 (past 70+2 + 44+2)
    expect(targetDy(rects, gap, 0, 1)).toBe(72);
    expect(targetDy(rects, gap, 0, 2)).toBe(118);
    expect(groupDragBounds(rects, gap, 0)).toEqual({ min: 0, max: 118 });

    // Move tall row 1 (top 46, h 70) up to 0 and down to 2
    expect(groupDragBounds(rects, gap, 1)).toEqual({ min: -46, max: 46 });
  });

  it('slotInGroup and neighborShift keep rows aligned with zero overlap across variable heights', () => {
    // Drag row 2 (h 44, step 46) upward across row 1 mid (81) and row 0 mid (22)
    expect(slotInGroup(rects, 2, 100)).toBe(2);
    expect(slotInGroup(rects, 2, 80)).toBe(1);
    expect(slotInGroup(rects, 2, 21)).toBe(0);

    // At slot 1: row 1 shifts down by +46 → [92, 162], row 2 lands at [46, 90] (gap = 2px!)
    expect(neighborShift(rects, gap, 2, 1, 0)).toBe(0);
    expect(neighborShift(rects, gap, 2, 1, 1)).toBe(46);
    expect(neighborShift(rects, gap, 2, 1, 2)).toBe(0);

    // Drag tall row 1 (h 70, step 72) down to slot 2: row 2 shifts up by -72 → [46, 90], row 1 lands at [92, 162]
    expect(slotInGroup(rects, 1, 141)).toBe(2);
    expect(neighborShift(rects, gap, 1, 2, 2)).toBe(-72);
    expect(rects[2].top + neighborShift(rects, gap, 1, 2, 2)).toBe(46);
    expect(rects[1].top + targetDy(rects, gap, 1, 2)).toBe(92);
  });

  it('rubberClamp applies gentle resistance beyond bounds capped at RUBBER_MAX', () => {
    expect(rubberClamp(10, -40, 40)).toBe(10);
    expect(rubberClamp(-48, -40, 40)).toBe(-42);
    expect(rubberClamp(-500, -40, 40)).toBe(-40 - RUBBER_MAX);
    expect(rubberClamp(500, -40, 40)).toBe(40 + RUBBER_MAX);
  });

  it('insertSlot and insertLineY pick exact foreign insertion slot and hairline coordinate', () => {
    expect(insertSlot(rects, 10)).toBe(0);
    expect(insertSlot(rects, 50)).toBe(1);
    expect(insertSlot(rects, 100)).toBe(2);
    expect(insertSlot(rects, 160)).toBe(3);

    expect(insertLineY(rects, gap, 0)).toBe(0);
    expect(insertLineY(rects, gap, 1)).toBe(45);
    expect(insertLineY(rects, gap, 2)).toBe(117);
    expect(insertLineY(rects, gap, 3)).toBe(162);
    expect(insertLineY([], gap, 0)).toBeNull();
  });

  it('autoScrollDelta returns 0 in middle, negative near top, positive near bottom', () => {
    expect(autoScrollDelta(200, 0, 400)).toBe(0);
    expect(autoScrollDelta(AUTO_SCROLL_EDGE, 0, 400)).toBe(0);
    expect(autoScrollDelta(0, 0, 400)).toBe(-AUTO_SCROLL_MAX_PX);
    expect(autoScrollDelta(-20, 0, 400)).toBe(-AUTO_SCROLL_MAX_PX);
    expect(autoScrollDelta(400, 0, 400)).toBe(AUTO_SCROLL_MAX_PX);
    expect(autoScrollDelta(420, 0, 400)).toBe(AUTO_SCROLL_MAX_PX);
    expect(autoScrollDelta(AUTO_SCROLL_EDGE / 2, 0, 400)).toBeLessThan(0);
    expect(autoScrollDelta(400 - AUTO_SCROLL_EDGE / 2, 0, 400)).toBeGreaterThan(0);
  });
});
