import { describe, expect, it } from 'vitest';
import { PULL_PX, STICK_PX, pullOf, stickAfterScroll, type ScrollSpot } from './scrollStick';

const at = (dist: number, height = 5000, view = 700): ScrollSpot => ({ dist, height, view });

describe('stickAfterScroll', () => {
  it('a slow pull up from the bottom lets go at its first pixels, inside the old 40 px zone (T-311)', () => {
    // the bug: each scroll event of a slow drag was still «at the bottom», and every new entry took the feed back
    let stuck = true;
    let last: ScrollSpot | null = at(0);
    for (const d of [2, 4, 7, 10]) {
      stuck = stickAfterScroll({ now: at(d), last, stuck, pulling: false });
      last = at(d);
      expect(stuck).toBe(false);
    }
  });

  it('a finger that goes up keeps the feed free even at the end: that end is our own scroll of a moment ago', () => {
    expect(stickAfterScroll({ now: at(0), last: at(3), stuck: false, pulling: true })).toBe(false);
    expect(stickAfterScroll({ now: at(0, 5200), last: at(3), stuck: true, pulling: true })).toBe(false);
  });

  it('the end itself is the bottom', () => {
    expect(stickAfterScroll({ now: at(0), last: at(300), stuck: false, pulling: false })).toBe(true);
    expect(stickAfterScroll({ now: at(0.6), last: null, stuck: false, pulling: false })).toBe(true);
  });

  it('coming down to the end takes the bottom again inside the zone, not before', () => {
    expect(stickAfterScroll({ now: at(STICK_PX - 1), last: at(80), stuck: false, pulling: false })).toBe(true);
    expect(stickAfterScroll({ now: at(STICK_PX + 5), last: at(80), stuck: false, pulling: false })).toBe(false);
  });

  it('a feed that changed its size keeps what was: the move may be the browser’s', () => {
    // new text below while the feed follows: the next measure takes it down, the event does not let go
    expect(stickAfterScroll({ now: at(30, 5100), last: at(0), stuck: true, pulling: false })).toBe(true);
    expect(stickAfterScroll({ now: at(600, 5600), last: at(0), stuck: true, pulling: false })).toBe(true);
    // the keyboard came up: the visible part is smaller
    expect(stickAfterScroll({ now: at(20, 5000, 400), last: at(0), stuck: true, pulling: false })).toBe(true);
    // read above, an entry came below: the feed stays where it is read
    expect(stickAfterScroll({ now: at(20, 4980), last: at(60), stuck: false, pulling: false })).toBe(false);
  });

  it('the same place keeps what was', () => {
    expect(stickAfterScroll({ now: at(20), last: at(20), stuck: true, pulling: false })).toBe(true);
    expect(stickAfterScroll({ now: at(20), last: at(20), stuck: false, pulling: false })).toBe(false);
  });

  it('the first event of a shown feed keeps what was', () => {
    expect(stickAfterScroll({ now: at(15), last: null, stuck: true, pulling: false })).toBe(true);
    expect(stickAfterScroll({ now: at(15), last: null, stuck: false, pulling: false })).toBe(false);
  });

  it('scrolled far up, the feed stays free', () => {
    expect(stickAfterScroll({ now: at(900), last: at(800), stuck: true, pulling: false })).toBe(false);
  });
});

describe('pullOf', () => {
  it('a finger down the screen pulls toward older entries, up — toward newer', () => {
    expect(pullOf(0, PULL_PX)).toBe('older');
    expect(pullOf(2, 30)).toBe('older');
    expect(pullOf(0, -PULL_PX)).toBe('newer');
  });

  it('a tap’s shake and a sideways move do not count', () => {
    expect(pullOf(0, PULL_PX - 1)).toBe(null);
    expect(pullOf(-3, 2)).toBe(null);
    expect(pullOf(40, 10)).toBe(null);
  });
});
