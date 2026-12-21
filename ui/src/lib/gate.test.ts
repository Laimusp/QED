import { describe, expect, it } from 'vitest';
import { FRAME_GAP_MAX_MS, frameGap, transferKb } from './diag';
import { ReattachGate } from './reattach';

describe('ReattachGate', () => {
  it('re-attaches on the first state after a connect only', () => {
    const g = new ReattachGate();
    expect(g.take()).toBe(false); // a state without a connect (cannot happen, but harmless)
    g.opened();
    expect(g.take()).toBe(true); // first state of the connection
    expect(g.take()).toBe(false); // new task, worktree, removed record: terminals stay as they are
    expect(g.take()).toBe(false);
    g.opened(); // reconnect
    expect(g.take()).toBe(true);
  });
});

describe('frameGap', () => {
  it('reports a visible board whose frame came a second or more after it was due', () => {
    // probe set at 750, due at 1000
    expect(frameGap(750, 1000, 1999, -Infinity)).toBeNull();
    expect(frameGap(750, 1000, 2000, -Infinity)).toBe(1000);
    expect(frameGap(750, 1000, 4200.4, -Infinity)).toBe(3200);
  });

  it('skips a board hidden since the probe was set (timers and frames stop on purpose) and a sleeping computer', () => {
    expect(frameGap(750, 1000, 5000, 750)).toBeNull();
    expect(frameGap(750, 1000, 5000, 900)).toBeNull(); // hidden while the timer waited
    expect(frameGap(750, 1000, 5000, 3000)).toBeNull();
    expect(frameGap(750, 1000, 5000, 749)).toBe(4000); // visible again before the probe was set
    expect(frameGap(0, 0, FRAME_GAP_MAX_MS + 1, -Infinity)).toBeNull();
  });
});

describe('transferKb', () => {
  it('sums what came over the network; answers from the browser cache count 0; no sizes → unknown', () => {
    // a launch after T-041: the page asked again (304, headers only), the bundle from the cache, the state by REST
    expect(transferKb([{ transferSize: 300 }, { transferSize: 0 }, { transferSize: 1748 }])).toBe(2);
    // a cold launch before it: the bundle and the styles as they are
    expect(transferKb([{ transferSize: 1200 }, { transferSize: 927_300 }, { transferSize: 59_200 }])).toBe(965);
    expect(transferKb([])).toBeUndefined();
    expect(transferKb([{}, { transferSize: 5000 }])).toBeUndefined(); // a browser without sizes
  });
});
