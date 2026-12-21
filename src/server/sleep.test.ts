/**
 * The sleep at the limit (T-101): when the agents fall asleep and wake, what holds them, the reads it asks for. The gate
 * runs on a fake LimitsService and its own clock; the hook route and «Разбудить сейчас» run on a real server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHAT_SESSION_HEADER, LIMITS_REFRESH_MIN_MS, LIMITS_TTL_MS, ROUTES, type AgentKind, type AppState, type LimitSleep, type LimitsResponse, type LimitWindow, type SessionInfo } from '../shared/api.js';
import { LimitsService } from './limits.js';
import { startServer, type RunningServer } from './serve.js';
import { boardSessionSettings, shouldInjectStatusLine } from './sessions.js';
import { LimitSleepGate, SLEEP_IDLE_CHECK_MS, SLEEP_WAKE_GRACE_MS, adaptiveThreshold, clockText, sleepNoticeText, type SleepLoad, type WakeReason } from './sleep.js';

const T0 = Date.parse('2026-10-30T12:00:00Z');
const RESET_5H = '2026-10-30T14:00:00.000Z';
const RESET_WEEK = '2026-11-02T09:00:00.000Z';

const win = (kind: LimitWindow['kind'], used: number, resets_at: string | null, model?: string): LimitWindow => ({ kind, used, resets_at, ...(model ? { model } : {}) });
const answer = (windows: LimitWindow[], at: number, problem?: LimitsResponse['problem']): LimitsResponse => ({
  windows,
  fetched_at: new Date(at).toISOString(),
  ...(problem ? { problem } : {}),
});

function harness(opts: { enabled?: boolean; agent?: AgentKind; load?: () => SleepLoad; liveFresh?: () => boolean } = {}) {
  let now = T0;
  let enabled = opts.enabled ?? true;
  let resp: LimitsResponse = answer([win('five_hour', 40, RESET_5H), win('seven_day', 20, RESET_WEEK)], now);
  const gets: boolean[] = [];
  const readers = new Set<(r: LimitsResponse) => void>();
  const limits = {
    get: (refresh = false) => {
      gets.push(refresh);
      for (const fn of readers) fn(resp);
      return Promise.resolve(resp);
    },
    onRead: (fn: (r: LimitsResponse) => void) => {
      readers.add(fn);
      return () => readers.delete(fn);
    },
    isLiveFresh: () => opts.liveFresh?.() ?? false,
  };
  const changes: Array<{ sleep: LimitSleep | null; prev: LimitSleep | null; why?: WakeReason }> = [];
  const held: Array<[string, string | null]> = [];
  const gate = new LimitSleepGate({
    limits: limits as unknown as LimitsService,
    enabled: () => enabled,
    ...(opts.load ? { load: opts.load } : {}),
    ...(opts.agent ? { agent: opts.agent } : {}),
    changed: (sleep, prev, why) => changes.push({ sleep, prev, why }),
    held: (id, until) => held.push([id, until]),
    log: () => {},
    now: () => now,
  });
  // `start` is not called: no timers, the test looks with `tick`; reads are told through `onRead` as in the service
  limits.onRead((r) => (gate as unknown as { evaluate(r: LimitsResponse): void }).evaluate(r));
  return {
    gate,
    gets,
    changes,
    held,
    /** a read someone (a board) asked for: told to the gate */
    read(windows: LimitWindow[], problem?: LimitsResponse['problem'], limitHit?: string) {
      resp = { ...answer(windows, problem ? T0 - 60_000 : now, problem), ...(limitHit ? { limit_hit: limitHit } : {}) };
      for (const fn of readers) fn(resp);
    },
    /** what the next read of the gate itself gives */
    next(windows: LimitWindow[], problem?: LimitsResponse['problem'], limitHit?: string) {
      resp = { ...answer(windows, problem ? T0 - 60_000 : now, problem), ...(limitHit ? { limit_hit: limitHit } : {}) };
    },
    at(ms: number) {
      now = ms;
    },
    setEnabled(v: boolean) {
      enabled = v;
    },
    get now() {
      return now;
    },
  };
}

describe('the sleep at the limit: falling asleep', () => {
  it('99 % of the 5 hours puts them to sleep until its reset; 98.9 % and the week of one model do not', async () => {
    const h = harness();
    h.read([win('five_hour', 98.9, RESET_5H), win('seven_day', 20, RESET_WEEK), win('seven_day_model', 100, RESET_WEEK, 'Fable')]);
    expect(h.gate.current()).toBeNull();
    expect(h.gate.hold('s1', () => {})).toBeNull();
    h.read([win('five_hour', 99, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    expect(h.gate.current()).toEqual({ since: new Date(T0).toISOString(), until: RESET_5H, windows: [{ kind: 'five_hour', used: 99, resets_at: RESET_5H }] });
    expect(h.changes).toHaveLength(1);
    expect(h.changes[0].prev).toBeNull();
  });

  it('both windows at the cap: they sleep until the later reset, the windows in order', () => {
    const h = harness();
    h.read([win('five_hour', 100, RESET_5H), win('seven_day', 99.4, RESET_WEEK)]);
    expect(h.gate.current()?.until).toBe(RESET_WEEK);
    expect(h.gate.current()?.windows.map((w) => w.kind)).toEqual(['five_hour', 'seven_day']);
  });

  it('a spent window whose reset is behind (Anthropic has not rolled it over) puts nobody to sleep', () => {
    const h = harness();
    h.at(Date.parse(RESET_5H) + 5_000);
    h.read([win('five_hour', 100, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    expect(h.gate.current()).toBeNull();
  });

  it('old numbers (a failed read) still put them to sleep — a share only grows within its window', () => {
    const h = harness();
    h.read([win('five_hour', 99.2, RESET_5H)], 'offline');
    expect(h.gate.current()?.until).toBe(RESET_5H);
  });

  it('with the setting off a read at the cap changes nothing', () => {
    const h = harness({ enabled: false });
    h.read([win('five_hour', 100, RESET_5H)]);
    expect(h.gate.current()).toBeNull();
    expect(h.changes).toEqual([]);
  });

  it('the gate reads by itself: the cache below 90 %, past it every minute', async () => {
    const h = harness();
    await h.gate.tick();
    expect(h.gets).toEqual([false]);
    h.next([win('five_hour', 91, RESET_5H)]);
    await h.gate.tick();
    await h.gate.tick();
    expect(h.gets).toEqual([false, false, true]);
    expect((h.gate as unknown as { nextDelay(): number }).nextDelay()).toBe(LIMITS_REFRESH_MIN_MS);
    h.next([win('five_hour', 30, RESET_5H)]);
    await h.gate.tick();
    expect((h.gate as unknown as { nextDelay(): number }).nextDelay()).toBe(LIMITS_TTL_MS);
  });

  it('off: no reads at all, the file is looked at once a minute', async () => {
    const h = harness({ enabled: false });
    await h.gate.tick();
    expect(h.gets).toEqual([]);
    expect((h.gate as unknown as { nextDelay(): number }).nextDelay()).toBe(SLEEP_IDLE_CHECK_MS);
  });
});

describe('the sleep at the limit: held calls', () => {
  it('a held call waits for the wake-up; the session is marked once, unmarked when its last call goes', () => {
    const h = harness();
    h.read([win('five_hour', 99, RESET_5H)]);
    let a = 0;
    let b = 0;
    const ha = h.gate.hold('s1', () => a++);
    const hb = h.gate.hold('s1', () => b++);
    const hc = h.gate.hold(null, () => {});
    expect(ha && hb && hc).toBeTruthy();
    expect(h.held).toEqual([['s1', RESET_5H]]);
    h.gate.drop(ha!);
    expect(h.held).toEqual([['s1', RESET_5H]]);
    h.gate.drop(hb!);
    expect(h.held).toEqual([
      ['s1', RESET_5H],
      ['s1', null],
    ]);
    // dropped calls are not answered on the wake-up
    h.gate.wakeNow();
    expect([a, b]).toEqual([0, 0]);
  });

  it('a later reset moves the wake-up: held sessions get the new time, the change says what it was', () => {
    const h = harness();
    h.read([win('five_hour', 99, RESET_5H), win('seven_day', 80, RESET_WEEK)]);
    h.gate.hold('s1', () => {});
    h.read([win('five_hour', 100, RESET_5H), win('seven_day', 99, RESET_WEEK)]);
    expect(h.gate.current()?.until).toBe(RESET_WEEK);
    expect(h.held).toEqual([
      ['s1', RESET_5H],
      ['s1', RESET_WEEK],
    ]);
    expect(h.changes.at(-1)?.prev?.until).toBe(RESET_5H);
    // the same numbers again: no change
    const n = h.changes.length;
    h.read([win('five_hour', 100, RESET_5H), win('seven_day', 99, RESET_WEEK)]);
    expect(h.changes).toHaveLength(n);
  });
});

describe('the sleep at the limit: waking', () => {
  it('after the reset a read shows the new window: every held call goes, the sessions are unmarked', async () => {
    const h = harness();
    h.read([win('five_hour', 99.5, RESET_5H)]);
    let answered = 0;
    h.gate.hold('s1', () => answered++);
    h.gate.hold('s2', () => answered++);
    // before the reset and its grace nothing is read, nothing wakes
    h.at(Date.parse(RESET_5H) + SLEEP_WAKE_GRACE_MS - 1);
    await h.gate.tick();
    expect(h.gets).toEqual([]);
    expect(answered).toBe(0);
    h.at(Date.parse(RESET_5H) + SLEEP_WAKE_GRACE_MS);
    h.next([win('five_hour', 2, '2026-10-30T19:00:00.000Z')]);
    await h.gate.tick();
    expect(h.gets).toEqual([true]);
    expect(answered).toBe(2);
    expect(h.gate.current()).toBeNull();
    expect(h.held.filter(([, u]) => u === null).map(([id]) => id).sort()).toEqual(['s1', 's2']);
    expect(h.changes.at(-1)).toMatchObject({ sleep: null, why: 'reset' });
    expect(h.gate.hold('s1', () => {})).toBeNull();
  });

  it('a failed read after the reset wakes them all the same: the reset time is behind', async () => {
    const h = harness();
    h.read([win('five_hour', 99.5, RESET_5H)]);
    let answered = 0;
    h.gate.hold('s1', () => answered++);
    h.at(Date.parse(RESET_5H) + SLEEP_WAKE_GRACE_MS);
    h.next([win('five_hour', 99.5, RESET_5H)], 'offline');
    await h.gate.tick();
    expect(answered).toBe(1);
    expect(h.changes.at(-1)?.why).toBe('reset');
  });

  it('fresh numbers below the cap before the reset wake them; old ones do not', () => {
    const h = harness();
    h.read([win('five_hour', 99.5, RESET_5H)]);
    h.at(T0 + 60_000);
    h.read([win('five_hour', 40, RESET_5H)], 'rate-limited');
    expect(h.gate.current()).not.toBeNull();
    h.read([win('five_hour', 40, RESET_5H)]);
    expect(h.gate.current()).toBeNull();
  });

  it('«Разбудить сейчас»: the calls go, the same windows do not put them to sleep again, the next window does', () => {
    const h = harness();
    h.read([win('five_hour', 99.5, RESET_5H)]);
    let answered = 0;
    h.gate.hold('s1', () => answered++);
    h.gate.wakeNow();
    expect(answered).toBe(1);
    expect(h.changes.at(-1)).toMatchObject({ sleep: null, why: 'manual' });
    h.read([win('five_hour', 100, RESET_5H)]);
    expect(h.gate.current()).toBeNull();
    // the next 5 hours run out too: they sleep again
    h.at(Date.parse(RESET_5H) + 3600_000);
    h.read([win('five_hour', 99, '2026-10-30T19:00:00.000Z')]);
    expect(h.gate.current()?.until).toBe('2026-10-30T19:00:00.000Z');
  });

  it('the setting goes off while they sleep: they wake at the next look', async () => {
    const h = harness();
    h.read([win('five_hour', 99.5, RESET_5H)]);
    let answered = 0;
    h.gate.hold('s1', () => answered++);
    h.setEnabled(false);
    await h.gate.tick();
    expect(answered).toBe(1);
    expect(h.changes.at(-1)).toMatchObject({ sleep: null, why: 'off' });
  });
});

describe('the sleep at the limit: words', () => {
  it('the phone is told the windows and the wake-up in local time', () => {
    const now = new Date(2026, 9, 30, 12, 0).getTime();
    const until = new Date(2026, 9, 30, 18, 20).toISOString();
    expect(clockText(until, now)).toBe('18:20');
    expect(clockText(new Date(2026, 9, 31, 9, 5).toISOString(), now)).toBe('завтра 09:05');
    expect(clockText(new Date(2026, 10, 2, 10, 0).toISOString(), now)).toBe('пн 10:00');
    expect(sleepNoticeText({ since: new Date(now).toISOString(), until, windows: [{ kind: 'five_hour', used: 99.7, resets_at: until }] }, now)).toBe(
      'Лимит Claude на исходе: лимит на 5 часов — 99 %. Сессии Claude спят до 18:20 и продолжат сами',
    );
  });
});

describe('POST /hook/gate and DELETE /api/limits/sleep', () => {
  let srv: RunningServer;
  let dir: string;
  const SESSION = 'dddddddd-0000-4000-8000-000000000101';
  const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const state = async () => (await (await fetch(`${srv.url}${ROUTES.state}`)).json()) as AppState;
  const gate = (session?: string) =>
    fetch(`${srv.url}${ROUTES.hookGate}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(session ? { [CHAT_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x'.repeat(3_000_000) } }),
    });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sleep-'));
    const settingsFile = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ limit_sleep: true }));
    const limits = new LimitsService({
      readLogin: () => ({ token: 'sk-ant-oat01-test', expiresAt: null, scopes: ['user:inference', 'user:profile'] }),
      fetch: async () => Response.json({ five_hour: { utilization: 99.3, resets_at: resetAt }, seven_day: { utilization: 40, resets_at: null } }),
    });
    srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(dir, 'recent.json'), settingsFile, log: () => {}, limits, watch: false, limitSleep: true });
    // a session of the board, known from its hook
    await fetch(`${srv.url}${ROUTES.hook}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'user-prompt-submit', session_id: SESSION, task: null, cwd: dir, payload: {} }),
    });
    for (let i = 0; i < 100 && !(await state()).limit_sleep; i++) await new Promise((r) => setTimeout(r, 20));
  });
  afterAll(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('asleep: the call is held (its input never read), the session says so; «Разбудить сейчас» lets it go', async () => {
    const s = await state();
    expect(s.limit_sleep).toMatchObject({ windows: [{ kind: 'five_hour', used: 99.3 }] });
    const held = await gate(SESSION);
    expect(held.status).toBe(200);
    const body = held.text();
    let answered = false;
    void body.then(() => (answered = true));
    await new Promise((r) => setTimeout(r, 100));
    expect(answered).toBe(false);
    const mine = (await state()).sessions.find((x: SessionInfo) => x.session_id === SESSION);
    expect(mine?.asleep).toBe(s.limit_sleep?.until);

    const woke = await fetch(`${srv.url}${ROUTES.limitSleep}`, { method: 'DELETE' });
    expect(await woke.json()).toEqual({ sleep: null });
    expect(JSON.parse((await body).trim())).toEqual({});
    const after = await state();
    expect(after.limit_sleep).toBeNull();
    expect(after.sessions.find((x: SessionInfo) => x.session_id === SESSION)?.asleep).toBeUndefined();
  });

  it('awake: `{}` at once; the gate is the PC’s only and takes POST only', async () => {
    const r = await gate(SESSION);
    expect(await r.json()).toEqual({});
    expect((await fetch(`${srv.url}${ROUTES.hookGate}`)).status).toBe(405);
  });
});

describe('T-273: adaptive sleep threshold, live freshness, emergency sleep, and statusLine settings', () => {
  it('adaptiveThreshold: 99 % for 1 calm session, shifts down for parallel sessions, subagents, and burn rate (Claude, Codex, Antigravity)', () => {
    expect(adaptiveThreshold('claude', { sessions: 1, subagents: 0 }, 0.2, true)).toEqual({ at: 99, sessions: 1, subagents: 0, burn_per_min: 0.2 });
    expect(adaptiveThreshold('codex', { sessions: 1, subagents: 0 }, 0.4, true).at).toBe(99);
    expect(adaptiveThreshold('antigravity', { sessions: 1, subagents: 0 }, 0.0, false).at).toBe(99);
    // 2 Claude sessions calm → 98 %
    expect(adaptiveThreshold('claude', { sessions: 2, subagents: 0 }, 0.2, true).at).toBe(98);
    // 1 Claude session + 3 subagents + 1.5 %/min → 96 %
    expect(adaptiveThreshold('claude', { sessions: 1, subagents: 3 }, 1.5, true).at).toBe(96);
    // 6 Claude sessions + 2.5 %/min (22.11 incident) → 95 % (live), 92 % (polled)
    expect(adaptiveThreshold('claude', { sessions: 6, subagents: 0 }, 2.5, true).at).toBe(95);
    expect(adaptiveThreshold('claude', { sessions: 6, subagents: 0 }, 2.5, false).at).toBe(92);
    // 4 Codex sessions calm → 96 %, with 1 %/min → 95 %, capped at 91 %
    expect(adaptiveThreshold('codex', { sessions: 4, subagents: 0 }, 0.2, true).at).toBe(96);
    expect(adaptiveThreshold('codex', { sessions: 4, subagents: 0 }, 1.0, true).at).toBe(95);
    expect(adaptiveThreshold('codex', { sessions: 8, subagents: 4 }, 3.0, true).at).toBe(91);
    // Antigravity polled compatibility
    expect(adaptiveThreshold('antigravity', { sessions: 3, subagents: 0 }, 1.0, false).at).toBe(94);
  });

  it('gate shifts threshold with sessions, subagents and burn rate, preserves hysteresis while asleep, and reacts via checkLoad', () => {
    let load: SleepLoad = { sessions: 1, subagents: 0 };
    const h = harness({ load: () => load, liveFresh: () => true });
    // 1 calm session at 95.5 % stays awake
    h.read([win('five_hour', 90, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    h.at(T0 + 2 * 60_000);
    h.read([win('five_hour', 95.5, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    // burn rate is 2.75 %/min → even 1 session shifts threshold to 97 % (ceil(2.75 * 0.5) = 2 → 97 %), still awake at 95.5 %
    expect(h.gate.current()).toBeNull();
    expect(h.gate.thresholdInfo()?.at).toBe(97);

    // 4 more sessions + 2 subagents start → checkLoad drops threshold below 95.5 % and puts them to sleep immediately
    load = { sessions: 5, subagents: 2 };
    h.gate.checkLoad();
    expect(h.gate.current()).not.toBeNull();
    expect(h.gate.current()?.threshold).toMatchObject({ at: 94, sessions: 5, subagents: 2 });
    expect(h.gate.current()?.until).toBe(RESET_5H);

    // hysteresis: load drops to 0 while sleeping and fresh poll returns 95.5 % — must NOT wake prematurely before reset
    load = { sessions: 0, subagents: 0 };
    h.at(T0 + 10 * 60_000);
    h.read([win('five_hour', 95.5, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    expect(h.gate.current()).not.toBeNull();
    expect(h.gate.current()?.threshold?.at).toBe(94);

    // real drop below entry threshold wakes them
    h.at(T0 + 11 * 60_000);
    h.read([win('five_hour', 40, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    expect(h.gate.current()).toBeNull();
  });

  it('when live data is fresh, the gate disables 1-minute polling even at >= 90 %', async () => {
    let fresh = true;
    const h = harness({ liveFresh: () => fresh });
    h.next([win('five_hour', 94, RESET_5H), win('seven_day', 20, RESET_WEEK)]);
    await h.gate.tick();
    await h.gate.tick();
    expect(h.gets).toEqual([false, false]);
    expect((h.gate as unknown as { nextDelay(): number }).nextDelay()).toBe(LIMITS_TTL_MS);
    // once live pushes stop, fallback 1-minute polling resumes
    fresh = false;
    await h.gate.tick();
    expect(h.gets).toEqual([false, false, true]);
    expect((h.gate as unknown as { nextDelay(): number }).nextDelay()).toBe(LIMITS_REFRESH_MIN_MS);
  });

  it('emergency sleep on StopFailure rate_limit during 429 backoff sleeps immediately until active window reset and updates on later API answer', () => {
    const h = harness();
    h.read([win('five_hour', 92, RESET_5H), win('seven_day', 40, RESET_WEEK)]);
    expect(h.gate.current()).toBeNull();
    // 429 backoff + StopFailure rate_limit
    h.at(T0 + 60_000);
    h.read([win('five_hour', 92, RESET_5H), win('seven_day', 40, RESET_WEEK)], 'rate-limited', new Date(T0 + 60_000).toISOString());
    expect(h.gate.current()).toEqual({
      since: new Date(T0 + 60_000).toISOString(),
      until: RESET_5H,
      windows: [{ kind: 'five_hour', used: 92, resets_at: RESET_5H }],
      emergency: true,
    });
    expect(sleepNoticeText(h.gate.current()!, T0 + 60_000)).toContain('сессия остановилась на лимите');

    // later API answer reveals seven_day is actually 100 % → extends until to RESET_WEEK and clears emergency flag
    h.at(T0 + 360_000);
    h.read([win('five_hour', 95, RESET_5H), win('seven_day', 100, RESET_WEEK)]);
    expect(h.gate.current()).toEqual({
      since: new Date(T0 + 60_000).toISOString(),
      until: RESET_WEEK,
      windows: [{ kind: 'seven_day', used: 100, resets_at: RESET_WEEK }],
    });
  });

  it('shouldInjectStatusLine: injects when empty or QED, preserves custom status lines', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sl-'));
    try {
      const env = { QED_CLAUDE_HOME: tmp };
      // no settings.json → inject
      expect(shouldInjectStatusLine(env)).toBe(true);
      expect(JSON.parse(boardSessionSettings(4242, undefined, env))).toHaveProperty('statusLine.command', expect.stringMatching(/ hook status$/));
      // A QED command installed by an earlier board session can be refreshed.
      fs.writeFileSync(path.join(tmp, 'settings.json'), boardSessionSettings(4242, undefined, env));
      expect(shouldInjectStatusLine(env)).toBe(true);
      // custom user statusLine → preserve (do not inject statusLine in --settings)
      fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'node ~/my-custom-status.js' } }));
      expect(shouldInjectStatusLine(env)).toBe(false);
      expect(JSON.parse(boardSessionSettings(4242, undefined, env)).statusLine).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HTTP end-to-end: POST /hook/limits updates LimitsService, GET /api/limits exposes sleep_threshold, and StopFailure during 429 immediately sleeps other Claude sessions', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sleep-e2e-'));
    const settingsFile = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ limit_sleep: true }));
    let apiCalls = 0;
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
    const weekReset = new Date(Date.now() + 3 * 86400_000).toISOString();
    const limits = new LimitsService({
      readLogin: () => ({ token: 'sk-ant-oat01-test', expiresAt: null, scopes: ['user:inference', 'user:profile'] }),
      fetch: async () => {
        apiCalls++;
        if (apiCalls === 1) return Response.json({ five_hour: { utilization: 85, resets_at: futureReset }, seven_day: { utilization: 30, resets_at: weekReset } });
        return new Response('{}', { status: 429, headers: { 'retry-after': '600' } });
      },
    });
    const server = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile, log: () => {}, limits, watch: false, limitSleep: true });
    try {
      // Wait for initial read (85 %)
      for (let i = 0; i < 50 && apiCalls === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(apiCalls).toBe(1);

      // Push live limits via POST /hook/limits → updates GET /api/limits + sleep_threshold without hitting Anthropic
      const post = await fetch(`${server.url}${ROUTES.hookLimits}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 'eeeeeeee-0000-4000-8000-000000000001',
          windows: [
            { kind: 'five_hour', used: 91.5, resets_at: futureReset },
            { kind: 'seven_day', used: 31.0, resets_at: weekReset },
          ],
        }),
      });
      expect(post.status).toBe(200);
      const lim = (await (await fetch(`${server.url}${ROUTES.limits}`)).json()) as LimitsResponse;
      expect(lim.windows[0].used).toBe(91.5);
      expect(lim.sleep_threshold).toMatchObject({ at: 99 });
      expect(apiCalls).toBe(1);

      // Force 429 backoff via refresh
      await limits.get(true);
      // Now StopFailure rate_limit arrives from session 1 during 429 backoff
      const sf = await fetch(`${server.url}${ROUTES.hook}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'stop-failure', session_id: 'eeeeeeee-0000-4000-8000-000000000001', task: null, cwd: tmp, payload: { error: 'rate_limit' } }),
      });
      expect(sf.status).toBe(200);

      // Gate immediately enters emergency sleep and holds session 2 at /hook/gate
      const st = (await (await fetch(`${server.url}${ROUTES.state}`)).json()) as AppState;
      expect(st.limit_sleep).toMatchObject({ emergency: true, windows: [{ kind: 'five_hour', used: 91.5 }] });
      const gateRes = await fetch(`${server.url}${ROUTES.hookGate}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: 'eeeeeeee-0000-4000-8000-000000000002' },
        body: JSON.stringify({ hook_event_name: 'PreToolUse' }),
      });
      let released = false;
      const bodyP = gateRes.text().then(() => (released = true));
      await new Promise((r) => setTimeout(r, 80));
      expect(released).toBe(false);
      await fetch(`${server.url}${ROUTES.limitSleep}`, { method: 'DELETE' });
      await bodyP;
      expect(released).toBe(true);
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HTTP end-to-end: parallel running Claude sessions and subagents lower GET /api/limits sleep_threshold and trigger adaptive sleep below 99 %', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sleep-load-'));
    const settingsFile = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ limit_sleep: true }));
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
    const weekReset = new Date(Date.now() + 3 * 86400_000).toISOString();
    const limits = new LimitsService({
      readLogin: () => ({ token: 'sk-ant-oat01-test', expiresAt: null, scopes: ['user:inference', 'user:profile'] }),
      fetch: async () => Response.json({ five_hour: { utilization: 95.5, resets_at: futureReset }, seven_day: { utilization: 30, resets_at: weekReset } }),
    });
    const server = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile, log: () => {}, limits, watch: false, limitSleep: true });
    try {
      // Wait for initial read (95.5 %) — 0 running sessions → threshold 99 %, stays awake
      for (let i = 0; i < 50; i++) {
        const l = (await (await fetch(`${server.url}${ROUTES.limits}`)).json()) as LimitsResponse;
        if (l.windows.length) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(((await (await fetch(`${server.url}${ROUTES.state}`)).json()) as AppState).limit_sleep).toBeNull();
      // Start 1 running session → still 99 %, awake
      await fetch(`${server.url}${ROUTES.hook}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'user-prompt-submit', session_id: 'ffffffff-0000-4000-8000-000000000001', task: null, cwd: tmp, payload: {} }),
      });
      expect(((await (await fetch(`${server.url}${ROUTES.limits}`)).json()) as LimitsResponse).sleep_threshold).toMatchObject({ at: 99, sessions: 1, subagents: 0 });
      expect(((await (await fetch(`${server.url}${ROUTES.state}`)).json()) as AppState).limit_sleep).toBeNull();

      // Start 7 more running sessions (total 8 running → margin ceil(0.5*7)=4 → threshold 95 %) → 95.5 % triggers adaptive sleep at once!
      for (let n = 2; n <= 8; n++) {
        await fetch(`${server.url}${ROUTES.hook}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'user-prompt-submit', session_id: `ffffffff-0000-4000-8000-00000000000${n}`, task: null, cwd: tmp, payload: {} }),
        });
      }
      const st = (await (await fetch(`${server.url}${ROUTES.state}`)).json()) as AppState;
      expect(st.limit_sleep).toMatchObject({
        windows: [{ kind: 'five_hour', used: 95.5 }],
        threshold: { at: 95, sessions: 8, subagents: 0 },
      });
    } finally {
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
