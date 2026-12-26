/**
 * What a stall's line says (T-208): the board's last heavy steps (lib/trail.ts) and the frame's split into scripts and
 * drawing (lib/diag.ts `describeStall`, `frameOf`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WHAT_MAX, describeStall, frameOf, type FrameTiming } from './diag';
import { STEP_MIN_CHARS, STEP_MIN_MS, TRAIL_MAX, clearTrail, kChars, note, noteMessage, stepsBetween } from './trail';

beforeEach(() => {
  clearTrail();
});

afterEach(() => {
  clearTrail();
  vi.restoreAllMocks();
});

describe('the trail of the board’s steps', () => {
  it('a message of the server is a step when heavy — long to handle or big; light ones pass', () => {
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000 + STEP_MIN_MS - 1);
    noteMessage('term', 300, 1000);
    now.mockReturnValue(2000 + 2);
    noteMessage('state', STEP_MIN_CHARS + 10, 2000);
    now.mockReturnValue(3000 + 950);
    noteMessage('chat', 2048, 3000);
    expect(stepsBetween(0, 10_000)).toEqual([
      { at: 2000, what: 'ws:state 64K', ms: 2 },
      { at: 3000, what: 'ws:chat 2K', ms: 950 },
    ]);
  });

  it('steps of a time only, the last TRAIL_MAX kept', () => {
    for (let i = 0; i < TRAIL_MAX + 5; i++) note(`s${i}`, undefined, i * 10);
    const all = stepsBetween(-1, 1e9);
    expect(all).toHaveLength(TRAIL_MAX);
    expect(all[0].what).toBe('s5');
    expect(stepsBetween(100, 120).map((s) => s.what)).toEqual(['s10', 's11', 's12']);
  });

  it('sizes in K', () => {
    expect(kChars(1536)).toBe('1.5K');
    expect(kChars(1_600_000)).toBe('1563K');
  });
});

describe('a stall’s line', () => {
  const frame: FrameTiming = {
    startTime: 100,
    duration: 1233,
    renderStart: 1233,
    styleAndLayoutStart: 1243,
    scripts: [
      { duration: 40, invoker: 'TimerHandler:setTimeout', sourceFunctionName: 'tick', sourceURL: 'https://qed.example.com/assets/index-AbC.js', sourceCharPosition: 9 },
      { duration: 950, invoker: 'DOMWebSocket.onmessage', sourceFunctionName: '', sourceURL: 'https://qed.example.com/assets/index-AbC.js?x=1', sourceCharPosition: 610502, forcedStyleAndLayoutDuration: 73 },
      { duration: 0.2, invoker: 'FrameRequestCallback' },
    ],
  };

  it('the split, the longest scripts with their place in the build, the steps and the state', () => {
    expect(describeStall(frame, [{ what: 'ws:state 1563K', ms: 950 }, { what: 'switch' }], 'tasks 208 tabs 4')).toBe(
      'frame 1233ms script 990 render 100 layout 90 forced 73 · DOMWebSocket.onmessage 950ms ?@index-AbC.js:610502; TimerHandler:setTimeout 40ms tick@index-AbC.js:9 · steps ws:state 1563K 950ms, switch · tasks 208 tabs 4',
    );
  });

  it('no frame timing in the browser: the steps and the state; nothing at all — an empty line', () => {
    expect(describeStall(null, [], 'tasks 3')).toBe('tasks 3');
    expect(describeStall(null, [], '')).toBe('');
  });

  it('never longer than WHAT_MAX', () => {
    const line = describeStall(frame, Array.from({ length: 80 }, (_, i) => ({ what: `ws:chat ${i}K`, ms: i })), 'x'.repeat(200));
    expect(line.length).toBe(WHAT_MAX);
    expect(line.endsWith('…')).toBe(true);
  });

  it('a long task’s frame: the shortest one that holds it; none — null', () => {
    const outer = { startTime: 0, duration: 2000 };
    const inner = { startTime: 500, duration: 700 };
    expect(frameOf([outer, inner], 520, 600)).toBe(inner);
    expect(frameOf([outer, inner], 1500, 400)).toBe(outer);
    expect(frameOf([inner], 1500, 400)).toBeNull();
  });
});
