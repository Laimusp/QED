import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowWatch, promptShown } from './window.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const LIVE = path.resolve(here, '../../../fixtures/chat/live');
/** A screen of Claude Code 2.1.316 (`"tui": "fullscreen"`, 120×40) read live in T-126. */
const screen = (name: string) => fs.readFileSync(path.join(LIVE, `screen-${name}.txt`), 'utf8').replace(/\r/g, '').split('\n');

describe('promptShown (T-126): Claude Code’s input box on its screen', () => {
  it('a window waits — no box: a permission of the conversation, of an agent, a question, the plan', () => {
    for (const name of ['permission', 'agent-permission', 'question', 'plan']) expect([name, promptShown(screen(name))]).toEqual([name, false]);
  });

  it('answered — the box is back under the work going on (the prompt with a no-break space, a hint in it)', () => {
    for (const name of ['permission-answered', 'agent-permission-answered']) expect([name, promptShown(screen(name))]).toEqual([name, true]);
  });

  it('the box is the last two rules: a typed draft of lines, bash mode; a numbered choice or a rule of a window is no box', () => {
    const rule = '─'.repeat(40);
    expect(promptShown(['● текст', rule, '❯ строка один', '  строка два', rule, '  ⏸ manual mode on'])).toBe(true);
    expect(promptShown([rule, '! git status', rule])).toBe(true);
    expect(promptShown([rule, '❯', rule])).toBe(true);
    expect(promptShown([rule, '❯ 1. Yes', '  2. No', rule])).toBe(false);
    expect(promptShown([rule, ' Bash command', ' Do you want to proceed?', ' ❯ 1. Yes', 'Esc to cancel'])).toBe(false);
    // a box higher up is not the box: the window under it has its own rules
    expect(promptShown([rule, '❯ ', rule, rule, ' Pick a color', rule])).toBe(false);
    expect(promptShown([rule, rule])).toBe(false);
    expect(promptShown([])).toBe(false);
  });
});

describe('WindowWatch (T-126)', () => {
  const lookMs = 5;
  const confirmMs = 10;
  const bothReadsMs = lookMs + confirmMs;
  let watch: WindowWatch | null = null;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    watch?.stop();
    vi.useRealTimers();
  });

  function setup(first: string[] | null) {
    let lines = first;
    const reads: number[] = [];
    const closed: string[] = [];
    watch = new WindowWatch({
      screen: async () => (reads.push(Date.now()), lines),
      closed: (id) => closed.push(id),
      lookMs,
      confirmMs,
    });
    return { watch, closed, reads, set: (l: string[] | null) => (lines = l) };
  }

  it('the window seen open, then the box twice — closed once; the next window has to be seen open again', async () => {
    const t = setup(screen('permission'));
    t.watch.watch('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    expect(t.closed).toEqual([]);
    t.set(screen('permission-answered'));
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(bothReadsMs - 1);
    expect(t.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.closed).toEqual(['s']);
    // the box stays: nothing more to tell
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(bothReadsMs);
    expect(t.closed).toEqual(['s']);
    // another window, answered too
    t.set(screen('agent-permission'));
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    t.set(screen('agent-permission-answered'));
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(bothReadsMs);
    expect(t.closed).toEqual(['s', 's']);
  });

  it('the box before any window was seen (just asked, not drawn yet) is no answer', async () => {
    const t = setup(screen('permission-answered'));
    t.watch.watch('s');
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(bothReadsMs);
    expect(t.closed).toEqual([]);
  });

  it('the box once, the window again on the second read (a redraw): still open', async () => {
    const t = setup(screen('question'));
    t.watch.watch('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    t.set(screen('permission-answered'));
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(lookMs); // the first read saw the box
    t.set(screen('question'));
    await vi.advanceTimersByTimeAsync(confirmMs);
    expect(t.closed).toEqual([]);
  });

  it('no screen (no mirror, the process gone), a session no longer watched: nothing', async () => {
    const t = setup(null);
    t.watch.watch('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    expect(t.closed).toEqual([]);
    t.set(screen('plan'));
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    t.set(screen('permission-answered'));
    t.watch.forget('s');
    t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(bothReadsMs);
    expect(t.closed).toEqual([]);
    // output of a session not watched reads nothing
    const n = t.reads.length;
    t.watch.poke('other');
    await vi.advanceTimersByTimeAsync(lookMs);
    expect(t.reads.length).toBe(n);
  });

  it('a burst of output is one read', async () => {
    const t = setup(screen('plan'));
    t.watch.watch('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    const n = t.reads.length;
    for (let i = 0; i < 20; i++) t.watch.poke('s');
    await vi.advanceTimersByTimeAsync(lookMs);
    expect(t.reads.length).toBe(n + 1);
  });
});
