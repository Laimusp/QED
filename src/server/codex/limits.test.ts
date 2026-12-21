import { describe, expect, it } from 'vitest';
import type { LimitSleep, LimitsResponse } from '../../shared/api.js';
import { sleepNoticeText, wakeNoticeText, windowsText } from '../sleep.js';
import { CodexLimits, type LimitsRequest } from './limits.js';

const T0 = Date.parse('2026-11-18T12:00:00Z');
const sec = (ms: number) => ms / 1000;

/** `account/rateLimits/read` of codex-cli 0.170: the 5 hours (primary) and the week (secondary) of the `codex` bucket. */
function answer(five: number, week: number, fiveReset = T0 + 3600_000) {
  const snap = { limitId: 'codex', primary: { usedPercent: five, windowDurationMins: 300, resetsAt: sec(fiveReset) }, secondary: { usedPercent: week, windowDurationMins: 10080, resetsAt: sec(T0 + 4 * 86400_000) } };
  return { rateLimits: snap, rateLimitsByLimitId: { codex: snap } };
}

function source(reply: () => unknown, o: { now?: () => number; connected?: () => boolean } = {}) {
  const calls: string[] = [];
  const request: LimitsRequest = async (m) => {
    calls.push(m);
    return reply();
  };
  const limits = new CodexLimits({ request: () => (o.connected?.() === false ? null : request), now: o.now ?? (() => T0) });
  const told: LimitsResponse[] = [];
  limits.onRead((r) => told.push(r));
  return { limits, calls, told };
}

describe("Codex's own limits (T-232)", () => {
  it('a read through the session app-server: the 5 hours and the week, kept within the TTL', async () => {
    let now = T0;
    const { limits, calls, told } = source(() => answer(42, 10), { now: () => now });
    const r = await limits.get();
    expect(calls).toEqual(['account/rateLimits/read']);
    expect(r.windows).toEqual([
      { kind: 'five_hour', used: 42, resets_at: new Date(T0 + 3600_000).toISOString() },
      { kind: 'seven_day', used: 10, resets_at: new Date(T0 + 4 * 86400_000).toISOString() },
    ]);
    expect(r.problem).toBeUndefined();
    expect(told).toHaveLength(1);
    now += 60_000;
    await limits.get();
    expect(calls).toHaveLength(1);
    // «refresh» goes past the cache after the minimum interval
    await limits.get(true);
    expect(calls).toHaveLength(2);
  });

  it('no session connected: no read, the numbers say so and keep what was read', async () => {
    let connected = true;
    let now = T0;
    const { limits, calls } = source(() => answer(50, 5), { now: () => now, connected: () => connected });
    await limits.get();
    connected = false;
    now += 200_000;
    const r = await limits.get();
    expect(calls).toHaveLength(1);
    expect(r.problem).toBe('failed');
    expect(r.windows[0]).toMatchObject({ kind: 'five_hour', used: 50 });
  });

  it("a rolling update merges into the last read; another bucket is not the sessions'", async () => {
    const { limits, told } = source(() => answer(40, 10));
    await limits.get();
    limits.update({ rateLimits: { limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: null }, secondary: null } });
    let r = told.at(-1)!;
    // the reset not told: the one known stays while the share grows; the week stays as read
    expect(r.windows).toEqual([
      { kind: 'five_hour', used: 99, resets_at: new Date(T0 + 3600_000).toISOString() },
      { kind: 'seven_day', used: 10, resets_at: new Date(T0 + 4 * 86400_000).toISOString() },
    ]);
    const n = told.length;
    limits.update({ rateLimits: { limitId: 'codex_other_model', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: sec(T0) } } });
    limits.update({ nothing: true });
    expect(told).toHaveLength(n);
    // the window rolled over (the share dropped) and no reset told: none is guessed
    limits.update({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300 } } });
    r = told.at(-1)!;
    expect(r.windows[0]).toEqual({ kind: 'five_hour', used: 1, resets_at: null });
  });

  it('a stop on the limit reads past the cache once for a burst of stops; numbers already at the cap need no read', async () => {
    let now = T0;
    let used = 80;
    const { limits, calls } = source(() => answer(used, 10), { now: () => now });
    await limits.get();
    now += 30_000;
    used = 100;
    await Promise.all([limits.hit(), limits.hit(), limits.hit()]);
    expect(calls).toHaveLength(2);
    now += 30_000;
    await limits.hit();
    expect(calls).toHaveLength(2);
  });

  it('a failed read keeps the old numbers with the problem', async () => {
    let fail = false;
    let now = T0;
    const limits = new CodexLimits({
      request: () => async () => {
        if (fail) throw new Error('connect ECONNREFUSED');
        return answer(30, 3);
      },
      now: () => now,
    });
    await limits.get();
    fail = true;
    now += 200_000;
    const r = await limits.get();
    expect(r.problem).toBe('failed');
    expect(r.windows[0].used).toBe(30);
  });
});

describe('the words of the sleep at Codex limit', () => {
  const sleep: LimitSleep = { since: new Date(T0).toISOString(), until: new Date(T0 + 3600_000).toISOString(), windows: [{ kind: 'five_hour', used: 100, resets_at: new Date(T0 + 3600_000).toISOString() }], agent: 'codex' };
  it("Codex's limit is named Codex's, Claude's stays as it was", () => {
    expect(windowsText(sleep.windows, 'codex')).toBe('лимит Codex на 5 часов — 100 %');
    expect(windowsText(sleep.windows)).toBe('лимит на 5 часов — 100 %');
    expect(sleepNoticeText(sleep, T0)).toMatch(/^Лимит Codex на исходе: лимит Codex на 5 часов — 100 %\. Сессии Codex спят до \S+ и продолжат сами$/);
    expect(sleepNoticeText({ ...sleep, agent: undefined }, T0)).toMatch(/^Лимит Claude на исходе: лимит на 5 часов — 100 %\. Сессии Claude спят до /);
    expect(wakeNoticeText('reset', 'codex')).toBe('Сессии Codex проснулись: лимит Codex снова есть');
    expect(wakeNoticeText('manual', 'codex')).toBe('Сессии Codex проснулись: их разбудили до сброса лимита');
    expect(wakeNoticeText('reset')).toBe('Сессии Claude проснулись: лимит Claude снова есть');
  });
});
