import { describe, expect, it } from 'vitest';
import type { ChatUserItem, LimitsResponse, LimitWindow } from '../../shared/api.js';
import { LimitSleepGate } from '../sleep.js';
import { AGY_LIMIT_BACK_NOTE, AGY_WAIT_ROW_PREFIX, AgyLimitWait } from './limitwait.js';

const T0 = Date.parse('2026-11-22T12:00:00Z');
const RESET = new Date(T0 + 3600_000).toISOString();

/** A gate of Antigravity's limit on numbers the test sets, and a session's host that writes down what it is asked. */
function harness() {
  let windows: LimitWindow[] = [{ kind: 'five_hour', used: 40, resets_at: RESET }];
  const now = T0;
  const limits = {
    get: async (): Promise<LimitsResponse> => ({ windows, fetched_at: new Date(now).toISOString() }),
    onRead: () => () => undefined,
  };
  const held: Array<[string, string | null]> = [];
  const gate = new LimitSleepGate({ agent: 'antigravity', limits, enabled: () => true, changed: () => undefined, held: (id, until) => held.push([id, until]), log: () => undefined, now: () => now });
  const did: string[] = [];
  const rows: ChatUserItem[] = [];
  let active = false;
  let hits = 0;
  const queue: Array<() => Promise<unknown>> = [];
  const wait = new AgyLimitWait({
    id: 's1',
    hold: (id, respond) => {
      const h = gate.hold(id, respond);
      return h ? { drop: () => gate.drop(h) } : null;
    },
    hit: async () => {
      hits++;
      await gate.tick();
    },
    active: () => active,
    putRow: (item) => rows.push(item),
    dropRow: (id, back) => did.push(`drop ${id.startsWith(AGY_WAIT_ROW_PREFIX) ? 'row' : id}${back ? ' back' : ''}`),
    deliver: async (payload, note) => void did.push(`deliver ${String(payload)}${note ? ` + ${note}` : ''}`),
    goOn: async (note) => void did.push(`goOn ${note ?? '-'}`),
    stopped: async () => void did.push('stopped'),
    resumed: () => void did.push('resumed'),
    run: (fn) => queue.push(fn),
    log: (l) => did.push(`log ${l}`),
  });
  return {
    gate,
    wait,
    did,
    rows,
    held,
    get hits() {
      return hits;
    },
    setActive(v: boolean) {
      active = v;
    },
    /** the window at the cap, the gate not told yet */
    spent() {
      windows = [{ kind: 'five_hour', used: 100, resets_at: RESET }];
    },
    async asleep() {
      this.spent();
      await gate.tick();
    },
    async flush() {
      while (queue.length) await queue.shift()!();
    },
  };
}

describe('the turns of a session on Antigravity at the sleep at its limit (T-252)', () => {
  it('awake: nothing waits, the turn starts at once', () => {
    const h = harness();
    expect(h.wait.park()).toBe(false);
    expect(h.wait.waiting).toBe(false);
    expect(h.wait.holdMessage('привет', 'p1')).toBe(false);
    expect(h.rows).toEqual([]);
  });

  it('asleep: a message waits as a queued row and goes in its order once they wake', async () => {
    const h = harness();
    await h.asleep();
    expect(h.wait.park()).toBe(true);
    expect(h.wait.holdMessage('первое', 'p1')).toBe(true);
    expect(h.wait.park()).toBe(true);
    expect(h.wait.holdMessage('/qed-done T-1', 'p2', 2)).toBe(true);
    expect(h.rows.map((r) => [r.text, r.queued, r.command, r.images])).toEqual([
      ['первое', true, undefined, undefined],
      ['/qed-done T-1', true, true, 2],
    ]);
    // the board says the session sleeps — once
    expect(h.held).toEqual([['s1', RESET]]);
    h.gate.wakeNow();
    expect(h.wait.waiting).toBe(false);
    await h.flush();
    expect(h.did).toEqual(['deliver p1', 'drop row', 'deliver p2', 'drop row']);
  });

  it('a turn failed on the limit: the numbers are read now, it sleeps on them and goes on with the note', async () => {
    const h = harness();
    // the numbers the gate saw do not show it yet: the read after the failure does
    h.spent();
    await h.wait.limitStopped();
    expect(h.hits).toBe(1);
    expect(h.wait.waiting).toBe(true);
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual(['resumed', `goOn ${AGY_LIMIT_BACK_NOTE}`]);
  });

  it('a turn failed with no window at the cap: it stays «кончился лимит», nothing goes on by itself', async () => {
    const h = harness();
    await h.wait.limitStopped();
    expect(h.wait.waiting).toBe(false);
    expect(h.wait.pending).toBe(true);
    // the gate falls asleep later (the next read): the failed turn takes its place then
    await h.asleep();
    h.wait.sleepBegan();
    expect(h.wait.waiting).toBe(true);
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual(['resumed', `goOn ${AGY_LIMIT_BACK_NOTE}`]);
  });

  it('a failed turn and a held message: the message goes with the note, no turn of its own', async () => {
    const h = harness();
    await h.asleep();
    await h.wait.limitStopped();
    h.wait.park();
    h.wait.holdMessage('ещё', 'p1');
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual([`deliver p1 + ${AGY_LIMIT_BACK_NOTE}`, 'drop row']);
  });

  it("a Stop's going on waits with its words", async () => {
    const h = harness();
    await h.asleep();
    expect(h.wait.parkGoOn('QED: допиши критерии')).toBe(true);
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual(['goOn QED: допиши критерии']);
    // awake: it goes at once (the caller sends it)
    expect(h.wait.parkGoOn(null)).toBe(false);
  });

  it('Esc while asleep with no turn: the held messages go back into the field and the turn ends stopped', async () => {
    const h = harness();
    await h.asleep();
    h.wait.park();
    h.wait.holdMessage('первое', 'p1');
    h.setActive(true);
    expect(h.wait.interrupt()).toBe(false);
    h.setActive(false);
    expect(h.wait.interrupt()).toBe(true);
    await h.flush();
    expect(h.did).toEqual(['drop row back', 'stopped']);
    expect(h.wait.waiting).toBe(false);
    expect(h.held.at(-1)).toEqual(['s1', null]);
    // they wake later: nothing is sent
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual(['drop row back', 'stopped']);
  });

  it('a turn of its own or a rewind: the failed turn no longer goes on, the session leaves the gate', async () => {
    const h = harness();
    await h.asleep();
    await h.wait.limitStopped();
    expect(h.wait.waiting).toBe(true);
    h.wait.turnStarted();
    expect(h.wait.waiting).toBe(false);
    await h.wait.limitStopped();
    h.wait.rewound();
    expect(h.wait.waiting).toBe(false);
    h.gate.wakeNow();
    await h.flush();
    expect(h.did).toEqual([]);
  });

  it('a new conversation drops the held messages without giving them back; close leaves the gate', async () => {
    const h = harness();
    await h.asleep();
    h.wait.park();
    h.wait.holdMessage('x', 'p1');
    h.wait.reset();
    await h.flush();
    expect(h.did).toEqual(['drop row']);
    h.wait.park();
    h.wait.close();
    expect(h.held.at(-1)).toEqual(['s1', null]);
    expect(h.wait.park()).toBe(false);
  });

  it('a failed send after the wake is a line in the journal, not a throw', async () => {
    const h = harness();
    await h.asleep();
    const dropped: Array<[string, boolean]> = [];
    const failed: string[] = [];
    const wait = new AgyLimitWait({
      id: 's2',
      hold: (id, respond) => {
        const g = h.gate.hold(id, respond);
        return g ? { drop: () => h.gate.drop(g) } : null;
      },
      active: () => false,
      putRow: () => undefined,
      dropRow: (id, back) => void dropped.push([id, back]),
      deliver: async () => Promise.reject(new Error('ACP закрыт')),
      goOn: async () => undefined,
      stopped: async () => undefined,
      resumed: () => undefined,
      run: (fn) => void fn(),
      onDeliverFailed: (why) => void failed.push(why),
      log: (l) => h.did.push(l),
    });
    wait.park();
    wait.holdMessage('x', 'p');
    h.gate.wakeNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.did.at(-1)).toMatch(/s2: сообщение после сна у лимита не отправлено: ACP закрыт/);
    expect(dropped).toEqual([[expect.stringMatching(/^agy-wait:/), true]]);
    expect(failed).toEqual(['ACP закрыт']);
  });

  it('T-326 (В15): hasParked stays true while woken user messages drain and Esc cancels queued draining messages', async () => {
    const h = harness();
    await h.asleep();
    h.wait.park();
    h.wait.holdMessage('первое', 'p1');
    h.wait.holdMessage('второе', 'p2');
    h.gate.wakeNow();
    // Both messages are now queued in `host.run` — `hasParked` and `held` stay true until drained
    expect(h.wait.waiting).toBe(false);
    expect(h.wait.hasParked).toBe(true);
    expect(h.wait.held).toBe(true);
    // Esc while active drops queued draining messages without claiming no turn needs cancelling
    h.setActive(true);
    expect(h.wait.interrupt()).toBe(false);
    expect(h.wait.hasParked).toBe(false);
    await h.flush();
    expect(h.did).toEqual(['drop row back', 'drop row back']);
  });
});
