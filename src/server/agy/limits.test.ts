import { describe, expect, it } from 'vitest';
import type { HelperLimitWindow, HelperLimits, LimitSleep, LimitsResponse } from '../../shared/api.js';
import { LimitSleepGate, sleepNoticeText, wakeNoticeText, windowsText } from '../sleep.js';
import { AGY_QUOTA_LEFT_REFUSAL, AgyLimits, agyLimitsResponse, geminiWindows, quotaOrCountry, spendsGemini, type AgyLimitsSource, type AgyReadMode } from './limits.js';

const T0 = Date.parse('2026-11-22T12:00:00Z');
const iso = (t: number) => new Date(t).toISOString();

function quota(five: number, week: number, o: { at?: number; problem?: HelperLimits['problem']; more?: HelperLimitWindow[] } = {}): HelperLimits {
  return {
    id: 'antigravity',
    windows: [
      { kind: 'five_hour', group: 'Gemini', used: five, resets_at: iso(T0 + 3600_000) },
      { kind: 'seven_day', group: 'Gemini', used: week, resets_at: iso(T0 + 4 * 86400_000) },
      { kind: 'five_hour', group: 'Claude и GPT', used: 100, resets_at: iso(T0 + 1800_000) },
      ...(o.more ?? []),
    ],
    fetched_at: iso(o.at ?? T0),
    ...(o.problem ? { problem: o.problem } : {}),
  };
}

/** The registry as the gate sees it: a read per mode, and its reads told to the listeners. */
function registry(reply: () => HelperLimits) {
  const reads: AgyReadMode[] = [];
  const fns = new Set<(l: HelperLimits) => void>();
  const source: AgyLimitsSource = {
    read: async (mode) => {
      reads.push(mode);
      const l = reply();
      for (const fn of fns) fn(l);
      return l;
    },
    onRead: (fn) => {
      fns.add(fn);
      return () => fns.delete(fn);
    },
  };
  const poll = (l: HelperLimits) => {
    for (const fn of fns) fn(l);
  };
  return { source, reads, poll, listeners: () => fns.size };
}

describe("Antigravity's own limits for the sleep (T-252)", () => {
  it("the gate's windows are the group «Gemini»: 5 hours, then the week", () => {
    const r = agyLimitsResponse(quota(42, 10));
    expect(r.windows).toEqual([
      { kind: 'five_hour', used: 42, resets_at: iso(T0 + 3600_000) },
      { kind: 'seven_day', used: 10, resets_at: iso(T0 + 4 * 86400_000) },
    ]);
    expect(r.fetched_at).toBe(iso(T0));
    expect(r.problem).toBeUndefined();
    // a group of its own (Argon's week) and «Claude и GPT» are not the sessions' default quota
    expect(geminiWindows([{ kind: 'seven_day', group: 'Gemini 4 Argon', used: 100, resets_at: null }])).toEqual([]);
    expect(agyLimitsResponse(null)).toEqual({ windows: [], fetched_at: null });
  });

  it("a model's problem in the gate's words: a lapsed login is «expired», a refusal by country «failed»", () => {
    expect(agyLimitsResponse(quota(1, 1, { problem: 'stale-login' })).problem).toBe('expired');
    expect(agyLimitsResponse(quota(1, 1, { problem: 'blocked' })).problem).toBe('failed');
    expect(agyLimitsResponse(quota(1, 1, { problem: 'rate-limited' })).problem).toBe('rate-limited');
    expect(agyLimitsResponse(quota(1, 1, { problem: 'offline' })).problem).toBe('offline');
  });

  it('reads through the registry: ttl, refresh; every read of the registry (its poll) is told once', async () => {
    let five = 42;
    const reg = registry(() => quota(five, 10));
    const limits = new AgyLimits({ source: reg.source, wanted: () => true, now: () => T0 });
    const told: LimitsResponse[] = [];
    limits.onRead((r) => told.push(r));
    const r = await limits.get();
    expect(reg.reads).toEqual(['ttl']);
    expect(r.windows[0]).toMatchObject({ kind: 'five_hour', used: 42 });
    expect(told).toHaveLength(1);
    await limits.get(true);
    expect(reg.reads).toEqual(['ttl', 'refresh']);
    // the board's poll of the registry reaches the gate too: no read of its own
    five = 95;
    reg.poll(quota(95, 10, { at: T0 + 60_000 }));
    expect(told.at(-1)?.windows[0]).toMatchObject({ used: 95 });
    expect(reg.reads).toHaveLength(2);
    limits.dispose();
    expect(reg.listeners()).toBe(0);
  });

  it('nobody uses Antigravity: no read, the kept numbers with «failed»', async () => {
    let wanted = true;
    const reg = registry(() => quota(50, 5));
    const limits = new AgyLimits({ source: reg.source, wanted: () => wanted, now: () => T0 });
    await limits.get();
    wanted = false;
    const r = await limits.get(true);
    expect(reg.reads).toEqual(['ttl']);
    expect(r.problem).toBe('failed');
    expect(r.windows[0]).toMatchObject({ used: 50 });
  });

  it('a turn failed on the quota: a read now, unless the numbers already show the cap or are just read', async () => {
    let now = T0;
    let five = 60;
    const reg = registry(() => quota(five, 10, { at: now }));
    const limits = new AgyLimits({ source: reg.source, wanted: () => true, now: () => now });
    await limits.get();
    // a read 2 s ago tells the moment of the failure
    now += 2_000;
    await limits.hit();
    expect(reg.reads).toEqual(['ttl']);
    // later: past the cache
    now += 60_000;
    five = 100;
    await limits.hit();
    expect(reg.reads).toEqual(['ttl', 'force']);
    // at the cap with the reset ahead: nothing to read
    now += 60_000;
    await limits.hit();
    expect(reg.reads).toHaveLength(2);
  });

  it('a failed read of the registry never throws to the gate', async () => {
    const source: AgyLimitsSource = { read: async () => Promise.reject(new Error('нет сети')), onRead: () => () => undefined };
    const lines: string[] = [];
    const limits = new AgyLimits({ source, wanted: () => true, log: (l) => lines.push(l) });
    await expect(limits.get()).resolves.toEqual({ windows: [], fetched_at: null });
    await expect(limits.hit()).resolves.toBeUndefined();
    expect(lines[0]).toContain('нет сети');
  });

  it("the quota of a session's model: spent, left, or not known", async () => {
    let now = T0;
    const reg = registry(() => quota(30, 10, { more: [{ kind: 'seven_day', group: 'Gemini 4 Argon', used: 100, resets_at: iso(T0 + 86400_000) }] }));
    const limits = new AgyLimits({ source: reg.source, wanted: () => true, now: () => now });
    expect(limits.quotaOf('gemini-4-neon')).toBeNull();
    await limits.get();
    expect(limits.quotaOf('gemini-4-neon')).toBe('left');
    expect(limits.quotaOf(undefined)).toBe('left');
    expect(limits.quotaOf('gemini-4-argon')).toBe('spent');
    expect(limits.quotaOf('claude-opus-5-5')).toBe('spent');
    expect(limits.quotaOf('gpt-oss-120b')).toBe('spent');
    expect(limits.quotaOf('llama-3')).toBeNull();
    // old numbers tell nothing
    now += 5 * 60_000;
    expect(limits.quotaOf('gemini-4-neon')).toBeNull();
    // near the cap: a refusal of the quota may well be the quota — not told either way; at the sleep's threshold — spent
    for (const [five, want] of [[95, null], [99, 'spent'], [89, 'left']] as const) {
      const near = new AgyLimits({ source: registry(() => quota(five, 10)).source, wanted: () => true, now: () => T0 });
      await near.get();
      expect(near.quotaOf('gemini-4-neon')).toBe(want);
    }
  });

  it('whose quota the gate watches: Gemini models and the default; Argon, Claude and GPT through agy — not', () => {
    const groups = ['Gemini', 'Gemini 4 Argon', 'Claude и GPT'];
    expect(spendsGemini(undefined, groups)).toBe(true);
    expect(spendsGemini('gemini-4-neon', groups)).toBe(true);
    expect(spendsGemini('gemini-3.8-flash', groups)).toBe(true);
    expect(spendsGemini('gemini-4-argon', groups)).toBe(false);
    expect(spendsGemini('claude-sonnet-5-5', groups)).toBe(false);
    // no numbers of Argon's own group yet: it counts as Gemini
    expect(spendsGemini('gemini-4-argon', ['Gemini'])).toBe(true);
    // T-303: QED provider sessions never spend Antigravity's Google quota
    const limits = new AgyLimits({ source: registry(() => quota(50, 10)).source, wanted: () => true, now: () => T0 });
    expect(limits.spends({ agy_model: 'gemini-4-neon' })).toBe(true);
    expect(limits.spends({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487' })).toBe(false);
  });

  it('a refusal read as the quota while the quota is left — no assumption about the cause; anything else as it was', () => {
    const f = { kind: 'quota', stop: 'rate_limit', text: 'Ошибка Antigravity: кончилась квота модели' };
    expect(quotaOrCountry(f, 'left')).toEqual({ kind: 'other', stop: 'unknown', text: AGY_QUOTA_LEFT_REFUSAL });
    expect(quotaOrCountry(f, 'spent')).toBe(f);
    expect(quotaOrCountry(f, null)).toBe(f);
    const cap = { kind: 'capacity', stop: 'server_error', text: 'x' };
    expect(quotaOrCountry(cap, 'left')).toBe(cap);
  });

  it('the gate of Antigravity: asleep at 99 % of Gemini 5 hours, the sleep and its words name Antigravity', async () => {
    let five = 40;
    let now = T0;
    const reg = registry(() => quota(five, 10, { at: now }));
    const limits = new AgyLimits({ source: reg.source, wanted: () => true, now: () => now });
    const changes: Array<LimitSleep | null> = [];
    const gate = new LimitSleepGate({ agent: 'antigravity', limits, enabled: () => true, changed: (s) => changes.push(s), held: () => undefined, log: () => undefined, now: () => now });
    // «Claude и GPT» at 100 % puts nobody to sleep: the sessions spend Gemini
    await gate.tick();
    expect(gate.current()).toBeNull();
    five = 99;
    now += 60_000;
    await gate.tick();
    const sleep = gate.current();
    expect(sleep).toMatchObject({ agent: 'antigravity', until: iso(T0 + 3600_000), windows: [{ kind: 'five_hour', used: 99 }] });
    expect(changes).toHaveLength(1);
    expect(windowsText(sleep!.windows, 'antigravity')).toBe('лимит Antigravity на 5 часов — 99 %');
    expect(sleepNoticeText(sleep!, now)).toMatch(/^Лимит Antigravity на исходе: лимит Antigravity на 5 часов — 99 %\. Сессии Antigravity спят до \S+ и продолжат сами$/);
    expect(wakeNoticeText('reset', 'antigravity')).toBe('Сессии Antigravity проснулись: лимит Antigravity снова есть');
    expect(wakeNoticeText('off', 'antigravity')).toBe('Сессии Antigravity проснулись: сон у лимита выключен в настройках');
    gate.wakeNow();
    expect(gate.current()).toBeNull();
  });
});
