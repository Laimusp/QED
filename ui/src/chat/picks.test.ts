import { describe, expect, it } from 'vitest';
import { ModelPicks, type ModelPick } from './picks';

/** A switch the test answers by hand: its pick, and `done(ok)`. */
function deferredRuns() {
  const calls: Array<{ pick: ModelPick; done: (ok: boolean) => void }> = [];
  const run = (pick: ModelPick) => new Promise<boolean>((resolve) => calls.push({ pick, done: resolve }));
  return { calls, run };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the model picked in the chat (T-152)', () => {
  it('the chip names the pick at once; after the switch — the session’s own', async () => {
    const picks = new ModelPicks();
    const { calls, run } = deferredRuns();
    expect(picks.shown('s', undefined, undefined)).toEqual({ profile: undefined, model: undefined });
    const going = picks.pick('s', { profile: 'p1' }, run, undefined);
    expect(picks.shown('s', undefined, undefined)).toEqual({ profile: 'p1', model: undefined });
    expect(calls).toHaveLength(1);
    calls[0].done(true);
    await going;
    // the server answered: the session itself names the profile now
    expect(picks.shown('s', 'p1', undefined)).toEqual({ profile: 'p1', model: undefined });
    // refused: the session’s own again
    const back = picks.pick('s', { profile: 'p2' }, run, undefined);
    calls[1].done(false);
    await back;
    expect(picks.shown('s', 'p1', undefined)).toEqual({ profile: 'p1', model: undefined });
  });

  it('quick picks in a row: one switch at a time, only the last one goes after it', async () => {
    const picks = new ModelPicks();
    const { calls, run } = deferredRuns();
    const first = picks.pick('s', { profile: 'p1' }, run, undefined);
    void picks.pick('s', { profile: 'p2' }, run, undefined);
    void picks.pick('s', { profile: null, model: 'sonnet' }, run, undefined);
    expect(calls.map((c) => c.pick)).toEqual([{ profile: 'p1' }]);
    expect(picks.shown('s', undefined, undefined)).toEqual({ profile: undefined, model: 'sonnet' });
    calls[0].done(true);
    await tick();
    expect(calls.map((c) => c.pick)).toEqual([{ profile: 'p1' }, { profile: null, model: 'sonnet' }]);
    calls[1].done(true);
    await first;
    // a plain model: no field in the session — the chip keeps it until an answer names a model
    expect(picks.shown('s', undefined, undefined)).toEqual({ profile: undefined, model: 'sonnet' });
    expect(picks.shown('s', undefined, 'claude-sonnet-5-5')).toEqual({ profile: undefined, model: 'claude-sonnet-5-5' });
    // other sessions are their own
    expect(picks.shown('t', undefined, 'opus')).toEqual({ profile: undefined, model: 'opus' });
  });

  it('`/model` into the session: named until a newer answer, not over a profile', () => {
    const picks = new ModelPicks();
    picks.plain('s', 'haiku', 'claude-opus-5-5');
    expect(picks.shown('s', undefined, 'claude-opus-5-5')).toEqual({ profile: undefined, model: 'haiku' });
    expect(picks.shown('s', 'p1', 'claude-opus-5-5')).toEqual({ profile: 'p1', model: 'claude-opus-5-5' });
    expect(picks.shown('s', undefined, 'claude-haiku-5-5')).toEqual({ profile: undefined, model: 'claude-haiku-5-5' });
  });

  it('a switch that throws counts as refused and lets the next one go', async () => {
    const picks = new ModelPicks();
    await picks.pick('s', { profile: 'p1' }, () => Promise.reject(new Error('нет связи')), undefined);
    expect(picks.shown('s', undefined, undefined)).toEqual({ profile: undefined, model: undefined });
    const { calls, run } = deferredRuns();
    void picks.pick('s', { profile: 'p2' }, run, undefined);
    expect(calls).toHaveLength(1);
  });
});
