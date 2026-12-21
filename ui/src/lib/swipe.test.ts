import { describe, expect, it } from 'vitest';
import {
  atSideEdge,
  CLAIM_FROM,
  claimsMove,
  DOCK_EDGE,
  DOCK_FLICK_MIN,
  DOCK_FLICK_SPEED,
  DOCK_SLANT,
  dockSwipeTarget,
  DRAG_SHARE,
  EDGE_RESIST,
  FLICK_MIN,
  FLICK_SPEED,
  SPEED_WINDOW_MS,
  SWIPE_SLOP,
  swipeAxis,
  swipePos,
  swipeSpeed,
  swipeTarget,
  type SwipeSample,
} from './swipe';

/** Chrome's touch slop on Android (dp): the browser begins its own gesture on the first move past it. */
const CHROME_SLOP = 8;

const W = 412;

describe('swipeAxis: the browser scrolls what starts vertical, the board swipes what starts horizontal', () => {
  it('under the slop nothing is decided — a tap stays a tap', () => {
    expect(swipeAxis(0, 0)).toBeNull();
    expect(swipeAxis(SWIPE_SLOP - 1, -(SWIPE_SLOP - 1))).toBeNull();
  });

  it('strictly more horizontal — a swipe, either way', () => {
    expect(swipeAxis(SWIPE_SLOP, 0)).toBe('x');
    expect(swipeAxis(-14, 9)).toBe('x');
  });

  it('more vertical, or an even diagonal, is the browser’s scroll (pan-y lets it scroll those)', () => {
    expect(swipeAxis(3, SWIPE_SLOP)).toBe('y');
    expect(swipeAxis(12, -12)).toBe('y');
    expect(swipeAxis(-9, 40)).toBe('y');
  });
});

describe('claimsMove: the board takes a sideways move from the browser before the browser begins a gesture of its own', () => {
  it('a swipe — every move, whichever way the finger goes then', () => {
    expect(claimsMove('x', -40, 3)).toBe(true);
    expect(claimsMove('x', 2, 30)).toBe(true);
  });

  it('a scroll — never: the browser scrolls the column', () => {
    expect(claimsMove('y', 30, 2)).toBe(false);
    expect(claimsMove('y', 0, -40)).toBe(false);
  });

  it('before the axis — a move gone more sideways, either way', () => {
    expect(claimsMove(null, CLAIM_FROM, 0)).toBe(true);
    expect(claimsMove(null, -6, 4)).toBe(true);
    expect(claimsMove(null, 9, -2)).toBe(true);
  });

  it('before the axis — not a move gone more up or down, nor an even diagonal (the browser scrolls those), nor a jitter', () => {
    expect(claimsMove(null, 3, 7)).toBe(false);
    expect(claimsMove(null, -6, -6)).toBe(false);
    expect(claimsMove(null, CLAIM_FROM - 1, 0)).toBe(false);
    expect(claimsMove(null, 0, 0)).toBe(false);
  });

  it('the move where the browser would begin its gesture is already decided: the board tells the axis only later', () => {
    expect(CLAIM_FROM).toBeLessThan(CHROME_SLOP);
    expect(SWIPE_SLOP).toBeGreaterThan(CHROME_SLOP);
    // just past the slop and more sideways — taken, though the axis is not told yet
    expect(swipeAxis(8.5, 1)).toBeNull();
    expect(claimsMove(null, 8.5, 1)).toBe(true);
    // just past the slop and more vertical — left to the browser's scroll
    expect(swipeAxis(1, 8.5)).toBeNull();
    expect(claimsMove(null, 1, 8.5)).toBe(false);
  });
});

describe('swipePos: the strip follows the finger, slower where there is no column', () => {
  it('between columns — exactly the finger: left moves towards the next column', () => {
    expect(swipePos(0, -W / 4, W, 3)).toBeCloseTo(0.25);
    expect(swipePos(1, W / 2, W, 3)).toBeCloseTo(0.5);
    expect(swipePos(1, -W, W, 3)).toBeCloseTo(2);
  });

  it('a swipe that began while the strip still slid starts where it stood', () => {
    expect(swipePos(0.6, -W * 0.1, W, 3)).toBeCloseTo(0.7);
  });

  it('right of the first and left of the last column — only the part past the edge is resisted', () => {
    expect(swipePos(0, 100, W, 3)).toBeCloseTo((-100 / W) * EDGE_RESIST);
    expect(swipePos(2, -100, W, 3)).toBeCloseTo(2 + (100 / W) * EDGE_RESIST);
    expect(swipePos(0.2, W * 0.3, W, 3)).toBeCloseTo(-0.1 * EDGE_RESIST);
  });

  it('a board of no width does not move', () => {
    expect(swipePos(1, 50, 0, 3)).toBe(1);
  });
});

describe('swipeSpeed: the speed of the last stretch before letting go', () => {
  it('nothing or one point — standing still', () => {
    expect(swipeSpeed([])).toBe(0);
    expect(swipeSpeed([[10, 50]])).toBe(0);
  });

  it('only the last SPEED_WINDOW_MS count: a slow start does not dilute a quick end', () => {
    const s: SwipeSample[] = [
      [0, 300],
      [200, 290],
      [400, 280],
      [450, 230],
      [400 + SPEED_WINDOW_MS, 180],
    ];
    expect(swipeSpeed(s)).toBeCloseTo((180 - 280) / SPEED_WINDOW_MS);
  });

  it('a finger that stood still before the release (the release itself is the last point) — 0', () => {
    expect(swipeSpeed([[0, 300], [50, 200], [400, 200]])).toBe(0);
  });
});

describe('swipeTarget: where the board settles', () => {
  it('a flick goes to the neighbour its way: left — the next column, right — the previous one', () => {
    expect(swipeTarget(1, 3, -FLICK_MIN, -FLICK_SPEED, W)).toBe(2);
    expect(swipeTarget(1, 3, 40, 0.8, W)).toBe(0);
  });

  it('a flick shorter than FLICK_MIN, or slower than FLICK_SPEED and short of the share, stays', () => {
    expect(swipeTarget(1, 3, -(FLICK_MIN - 1), -2, W)).toBe(1);
    expect(swipeTarget(1, 3, -60, -(FLICK_SPEED - 0.01), W)).toBe(1);
  });

  it('a flick against the drag goes back: the person changed their mind', () => {
    expect(swipeTarget(1, 3, -200, 0.6, W)).toBe(1);
    expect(swipeTarget(1, 3, 200, -0.6, W)).toBe(1);
  });

  it('a slow drag switches past DRAG_SHARE of the width, not before', () => {
    expect(swipeTarget(0, 3, -(W * DRAG_SHARE), 0, W)).toBe(1);
    expect(swipeTarget(0, 3, -(W * DRAG_SHARE - 1), 0, W)).toBe(0);
    expect(swipeTarget(2, 3, W * DRAG_SHARE + 5, 0.05, W)).toBe(1);
  });

  it('never past the first or the last column', () => {
    expect(swipeTarget(0, 3, 300, 1.2, W)).toBe(0);
    expect(swipeTarget(2, 3, -300, -1.2, W)).toBe(2);
  });

  it('one column per gesture, however long and fast', () => {
    expect(swipeTarget(0, 3, -W, -3, W)).toBe(1);
  });
});

describe('the open terminal: a swipe between sessions (T-122)', () => {
  const W = 393;
  it('starts anywhere but the side edges, where the back gesture is', () => {
    expect(atSideEdge(DOCK_EDGE - 1, W)).toBe(true);
    expect(atSideEdge(W - DOCK_EDGE + 1, W)).toBe(true);
    expect(atSideEdge(DOCK_EDGE, W)).toBe(false);
    expect(atSideEdge(W / 2, W)).toBe(false);
    expect(atSideEdge(W - DOCK_EDGE, W)).toBe(false);
  });
  it('a flick switches from DOCK_FLICK_MIN at DOCK_FLICK_SPEED: left — the next session, right — the one before', () => {
    expect(dockSwipeTarget(1, 3, -DOCK_FLICK_MIN, 0, -DOCK_FLICK_SPEED, W)).toBe(2);
    expect(dockSwipeTarget(1, 3, DOCK_FLICK_MIN, 0, DOCK_FLICK_SPEED, W)).toBe(0);
  });
  it('a short or slow flick that switches a column of the board leaves the session', () => {
    expect(swipeTarget(1, 3, -40, -0.8, W)).toBe(2);
    expect(dockSwipeTarget(1, 3, -40, 0, -0.8, W)).toBe(1);
    expect(dockSwipeTarget(1, 3, -100, 0, -(DOCK_FLICK_SPEED - 0.01), W)).toBe(1);
  });
  it('a slow drag switches past a third of the width', () => {
    expect(dockSwipeTarget(0, 2, -(W * DRAG_SHARE), 0, 0, W)).toBe(1);
    expect(dockSwipeTarget(0, 2, -(W * DRAG_SHARE - 1), 0, 0, W)).toBe(0);
  });
  it('a slanted way stays, however far and fast', () => {
    expect(dockSwipeTarget(1, 3, -200, 200 / DOCK_SLANT + 1, -2, W)).toBe(1);
    expect(dockSwipeTarget(1, 3, -200, 200 / DOCK_SLANT - 1, -2, W)).toBe(2);
  });
  it('a flick against the drag goes back; never past the first or the last session', () => {
    expect(dockSwipeTarget(1, 3, -200, 0, 0.6, W)).toBe(1);
    expect(dockSwipeTarget(0, 3, 300, 0, 1.2, W)).toBe(0);
    expect(dockSwipeTarget(2, 3, -300, 0, -1.2, W)).toBe(2);
  });
});
