/**
 * Claude limits (GET /api/limits): parsing Anthropic's answer (both shapes), the cache and the request budget, every
 * failure mode, the login file. No network: fetch and the login are injected; the HTTP route runs on a real server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMITS_REFRESH_MIN_MS, LIMITS_TTL_MS, type LimitsResponse } from '../shared/api.js';
import {
  LIVE_FRESH_MS,
  LIVE_HIT_CLEAR_MS,
  LIVE_RESERVE_TTL_MS,
  LimitsService,
  LoginUnreadable,
  OAUTH_BETA,
  RATE_LIMIT_BACKOFF_MS,
  RATE_LIMIT_MAX_MS,
  USAGE_URL,
  claudeHome,
  parseLogin,
  parseUsage,
  readClaudeLogin,
  retryAfterMs,
  throttleWaitMs,
  type ClaudeLogin,
} from './limits.js';
import { startServer, type RunningServer } from './serve.js';

const TOKEN = ['sk', 'ant', 'oat01', 'secret', 'token', 'for', 'tests'].join('-');
const SCOPES = ['user:inference', 'user:profile', 'user:sessions:claude_code'];
/** The shape Claude Code 2.1.308 gets: per-window objects plus the `limits[]` list (per-model weeks live there). */
const USAGE = {
  five_hour: { utilization: 34.0, resets_at: '2026-10-22T14:00:00.123456+00:00', limit_dollars: null, locked_reason: null },
  seven_day: { utilization: 12, resets_at: '2026-10-25T09:59:59.640703+00:00' },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 6, resets_at: null },
  limits: [
    { kind: 'session', group: 'session', percent: 34, severity: 'normal', resets_at: '2026-10-22T14:00:00.123456+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 12, severity: 'normal', resets_at: '2026-10-25T10:00:00.09+00:00', scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 3, resets_at: '2026-10-25T10:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
  ],
  extra_usage: { is_enabled: false },
};

interface Call {
  url: string;
  headers: Record<string, string>;
}

function harness(opts: { login?: ClaudeLogin | null; answers?: Array<() => Response | Promise<Response>>; refreshMinMs?: number } = {}) {
  let now = Date.parse('2026-10-22T12:00:00Z');
  const calls: Call[] = [];
  const answers = opts.answers ?? [];
  let login: ClaudeLogin | null = opts.login === undefined ? { token: TOKEN, expiresAt: now + 3600_000, scopes: SCOPES } : opts.login;
  const svc = new LimitsService({
    now: () => now,
    refreshMinMs: opts.refreshMinMs,
    readLogin: () => login,
    fetch: async (input, init) => {
      const h = new Headers(init?.headers);
      calls.push({ url: String(input), headers: Object.fromEntries(h.entries()) });
      const next = answers.shift() ?? (() => Response.json(USAGE));
      return next();
    },
  });
  return {
    svc,
    calls,
    tick: (ms: number) => {
      now += ms;
    },
    setLogin: (l: ClaudeLogin | null) => {
      login = l;
    },
    get now() {
      return now;
    },
  };
}

describe('limits: parsing', () => {
  it('both shapes: 5 hours and the week from the objects, model weeks from the list and the old keys; times to the minute', () => {
    expect(parseUsage(USAGE)).toEqual([
      { kind: 'five_hour', used: 34, resets_at: '2026-10-22T14:00:00.000Z' },
      { kind: 'seven_day', used: 12, resets_at: '2026-10-25T10:00:00.000Z' },
      { kind: 'seven_day_model', model: 'Fable', used: 3, resets_at: '2026-10-25T10:00:00.000Z' },
      { kind: 'seven_day_model', model: 'Sonnet', used: 6, resets_at: null },
    ]);
  });
  it('only the list: session → 5 hours, weekly_all → the week; one window per model family', () => {
    expect(
      parseUsage({
        limits: [
          { kind: 'session', percent: 20, resets_at: '2026-10-22T14:10:00.4+00:00' },
          { kind: 'weekly_all', percent: '7', resets_at: null },
          { kind: 'weekly_scoped', percent: 50, scope: { model: { display_name: 'Sonnet' } } },
          { kind: 'weekly_scoped', percent: 51, scope: { model: { display_name: 'sonnet' } } },
          { kind: 'weekly_scoped', percent: 9, scope: null },
          { kind: 'something_new', percent: 1 },
        ],
        seven_day_sonnet: { utilization: 49, resets_at: null },
      }),
    ).toEqual([
      { kind: 'five_hour', used: 20, resets_at: '2026-10-22T14:10:00.000Z' },
      { kind: 'seven_day', used: 7, resets_at: null },
      { kind: 'seven_day_model', model: 'Sonnet', used: 50, resets_at: null },
    ]);
  });
  it('malformed answers → null; a bad window does not spoil the good ones', () => {
    expect(parseUsage(null)).toBeNull();
    expect(parseUsage([])).toBeNull();
    expect(parseUsage({ error: { type: 'x' } })).toBeNull();
    expect(parseUsage({ five_hour: { utilization: 'abc' }, seven_day: { utilization: '40', resets_at: 'garbage' } })).toEqual([
      { kind: 'seven_day', used: 40, resets_at: null },
    ]);
    expect(parseUsage({ five_hour: { utilization: -3, resets_at: null } })).toEqual([{ kind: 'five_hour', used: 0, resets_at: null }]);
  });
  it('login file shape: accessToken + expiresAt (ms) + scopes', () => {
    expect(parseLogin({ claudeAiOauth: { accessToken: 'a', expiresAt: 1761130000000, refreshToken: 'r', scopes: ['user:profile', 7] } })).toEqual({
      token: 'a',
      expiresAt: 1761130000000,
      scopes: ['user:profile'],
    });
    expect(parseLogin({ claudeAiOauth: { accessToken: 'a' } })).toEqual({ token: 'a', expiresAt: null, scopes: null });
    expect(parseLogin({ claudeAiOauth: { accessToken: '' } })).toBeNull();
    expect(parseLogin({ other: 1 })).toBeNull();
    expect(parseLogin('x')).toBeNull();
  });
  it('Retry-After: seconds or a date; a throttled read waits it, 5 min when zero or absent, never above an hour', () => {
    const now = Date.parse('2026-10-22T12:00:00Z');
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('Thu, 22 Oct 2026 12:05:00 GMT', now)).toBe(300_000);
    expect(retryAfterMs(null, now)).toBeNull();
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(throttleWaitMs('120', now)).toBe(120_000);
    expect(throttleWaitMs('0', now)).toBe(RATE_LIMIT_BACKOFF_MS);
    expect(throttleWaitMs(null, now)).toBe(RATE_LIMIT_BACKOFF_MS);
    expect(throttleWaitMs('7200', now)).toBe(RATE_LIMIT_MAX_MS);
  });
});

describe('limits: the login file', () => {
  let home: string;
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-лимиты-'));
  });
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  it('QED_CLAUDE_HOME → CLAUDE_CONFIG_DIR → ~/.claude', () => {
    expect(claudeHome({ QED_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: '/other' })).toBe(path.resolve(home));
    expect(claudeHome({ CLAUDE_CONFIG_DIR: home })).toBe(path.resolve(home));
    expect(claudeHome({})).toBe(path.join(os.homedir(), '.claude'));
  });
  it('reads .credentials.json: no file → no login; a half-written file → LoginUnreadable; no OAuth part → no login', () => {
    const env = { QED_CLAUDE_HOME: home };
    if (process.platform !== 'darwin') expect(readClaudeLogin(env)).toBeNull();
    fs.writeFileSync(path.join(home, '.credentials.json'), '{ "claudeAiOauth": { "accessTo', 'utf8');
    expect(() => readClaudeLogin(env)).toThrow(LoginUnreadable);
    fs.writeFileSync(path.join(home, '.credentials.json'), '', 'utf8');
    expect(() => readClaudeLogin(env)).toThrow(LoginUnreadable);
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ somethingElse: true }), 'utf8');
    expect(readClaudeLogin(env)).toBeNull();
    fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: 1761130000000, scopes: SCOPES } }), 'utf8');
    expect(readClaudeLogin(env)).toEqual({ token: TOKEN, expiresAt: 1761130000000, scopes: SCOPES });
  });
});

describe('limits: requests to Anthropic', () => {
  it('asks the usage endpoint with the OAuth token, the beta header and its own name', async () => {
    const h = harness();
    const r = await h.svc.get();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe(USAGE_URL);
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h.calls[0].headers['anthropic-beta']).toBe(OAUTH_BETA);
    expect(h.calls[0].headers['user-agent']).toMatch(/^qed\/\d+\.\d+\.\d+/);
    expect(r.problem).toBeUndefined();
    expect(r.windows.map((w) => w.model ?? w.kind)).toEqual(['five_hour', 'seven_day', 'Fable', 'Sonnet']);
    expect(r.fetched_at).toBe(new Date(h.now).toISOString());
  });
  it('the answer never carries the token', async () => {
    const h = harness();
    expect(JSON.stringify(await h.svc.get())).not.toContain(TOKEN);
    h.setLogin({ token: TOKEN, expiresAt: 1, scopes: SCOPES });
    h.tick(LIMITS_TTL_MS);
    expect(JSON.stringify(await h.svc.get())).not.toContain(TOKEN);
  });
  it('one request per TTL, shared by parallel callers', async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.svc.get(), h.svc.get()]);
    expect(h.calls).toHaveLength(1);
    expect(b).toEqual(a);
    h.tick(LIMITS_TTL_MS - 1);
    await h.svc.get();
    expect(h.calls).toHaveLength(1);
    h.tick(1);
    await h.svc.get();
    expect(h.calls).toHaveLength(2);
  });
  it('refresh skips the cache, but not more often than LIMITS_REFRESH_MIN_MS', async () => {
    const h = harness();
    await h.svc.get();
    await h.svc.get(true);
    expect(h.calls).toHaveLength(1);
    h.tick(LIMITS_REFRESH_MIN_MS);
    await h.svc.get(true);
    expect(h.calls).toHaveLength(2);
  });
});

describe('limits: failures keep the last numbers and say why', () => {
  it('no login → no-login, no request', async () => {
    const h = harness({ login: null });
    const r = await h.svc.get();
    expect(h.calls).toHaveLength(0);
    expect(r).toEqual({ windows: [], fetched_at: null, problem: 'no-login' } satisfies LimitsResponse);
  });
  it('a login without the profile scope may not read usage → no-login, no request', async () => {
    const h = harness({ login: { token: TOKEN, expiresAt: null, scopes: ['user:inference'] } });
    expect((await h.svc.get()).problem).toBe('no-login');
    expect(h.calls).toHaveLength(0);
  });
  it('expired login (expiresAt passed) → expired, no request; the old windows stay', async () => {
    const h = harness();
    const fresh = await h.svc.get();
    h.setLogin({ token: TOKEN, expiresAt: h.now - 1, scopes: SCOPES });
    h.tick(LIMITS_TTL_MS);
    const r = await h.svc.get();
    expect(h.calls).toHaveLength(1);
    expect(r.problem).toBe('expired');
    expect(r.windows).toEqual(fresh.windows);
    expect(r.fetched_at).toBe(fresh.fetched_at);
  });
  it('401 and a 403 with an error body → expired; the refused token is not sent again, a renewed one is', async () => {
    for (const refusal of [() => new Response('{}', { status: 401 }), () => Response.json({ type: 'error', error: { type: 'permission_error' } }, { status: 403 })]) {
      const h = harness({ answers: [refusal] });
      expect((await h.svc.get()).problem).toBe('expired');
      h.tick(LIMITS_TTL_MS);
      expect((await h.svc.get()).problem).toBe('expired');
      expect(h.calls).toHaveLength(1);
      h.setLogin({ token: `${TOKEN}-renewed`, expiresAt: h.now + 3600_000, scopes: SCOPES });
      h.tick(LIMITS_TTL_MS);
      const r = await h.svc.get();
      expect(h.calls).toHaveLength(2);
      expect(r.problem).toBeUndefined();
    }
  });
  it('throttling — 429, a bare 403, a 200 with rate_limit_error — waits Retry-After or 5 min', async () => {
    const cases: Array<[() => Response, number]> = [
      [() => new Response('{}', { status: 429, headers: { 'retry-after': '600' } }), 600_000],
      [() => new Response('', { status: 403 }), RATE_LIMIT_BACKOFF_MS],
      [() => Response.json({ error: { type: 'rate_limit_error', message: 'slow down' } }), RATE_LIMIT_BACKOFF_MS],
      [() => new Response('{}', { status: 429, headers: { 'retry-after': '0' } }), RATE_LIMIT_BACKOFF_MS],
    ];
    for (const [answer, wait] of cases) {
      const h = harness({ answers: [answer] });
      expect((await h.svc.get()).problem).toBe('rate-limited');
      h.tick(Math.max(LIMITS_TTL_MS, wait - 1_000));
      expect((await h.svc.get()).problem).toBe('rate-limited');
      expect(h.calls).toHaveLength(1);
      h.tick(LIMITS_TTL_MS);
      expect((await h.svc.get()).problem).toBeUndefined();
      expect(h.calls).toHaveLength(2);
    }
  });
  it('network error → offline; 500 or a strange body → failed; the next round tries again', async () => {
    const h = harness({
      answers: [
        () => {
          throw new TypeError('fetch failed');
        },
        () => new Response('oops', { status: 500 }),
        () => new Response('not json', { status: 200 }),
        () => Response.json({ nothing: true }),
      ],
    });
    expect((await h.svc.get()).problem).toBe('offline');
    for (const want of ['failed', 'failed', 'failed'] as const) {
      h.tick(LIMITS_TTL_MS);
      expect((await h.svc.get()).problem).toBe(want);
    }
    h.tick(LIMITS_TTL_MS);
    expect((await h.svc.get()).problem).toBeUndefined();
    expect(h.calls).toHaveLength(5);
  });
  it('a login file caught mid-write is read again; still broken → failed, the old numbers stay', async () => {
    let reads = 0;
    let broken = 1;
    const svc = new LimitsService({
      readLogin: () => {
        reads++;
        if (broken-- > 0) throw new LoginUnreadable('не JSON');
        return { token: TOKEN, expiresAt: null, scopes: SCOPES };
      },
      fetch: async () => Response.json(USAGE),
      ttlMs: 0,
      refreshMinMs: 0,
      loginRetryMs: 5,
    });
    const ok = await svc.get();
    expect(reads).toBe(2);
    expect(ok.problem).toBeUndefined();
    broken = 2;
    const r = await svc.get();
    expect(r.problem).toBe('failed');
    expect(r.windows).toEqual(ok.windows);
  });
  it('a stalled answer is cut by the timeout → offline', async () => {
    const svc = new LimitsService({
      timeoutMs: 50,
      readLogin: () => ({ token: TOKEN, expiresAt: null, scopes: null }),
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    });
    expect((await svc.get()).problem).toBe('offline');
  });
});

describe('limits: a session stopped on the limit (T-100)', () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('reads anew at once, past the cache; the mark goes with a read begun after the stop', async () => {
    const h = harness();
    await h.svc.get();
    h.tick(LIMITS_REFRESH_MIN_MS);
    h.svc.noteLimitHit();
    const r = await h.svc.get();
    expect(h.calls).toHaveLength(2);
    expect(r.limit_hit).toBeUndefined();
    expect(r.problem).toBeUndefined();
  });

  it('the numbers cannot be read (a login that ran out while all sessions sat idle): the mark stays with the reason; the renewed login clears it', async () => {
    const h = harness();
    await h.svc.get();
    h.setLogin({ token: TOKEN, expiresAt: h.now - 1, scopes: SCOPES });
    h.tick(LIMITS_REFRESH_MIN_MS);
    const hitAt = new Date(h.now).toISOString();
    h.svc.noteLimitHit();
    let r = await h.svc.get();
    expect(r).toMatchObject({ problem: 'expired', limit_hit: hitAt });
    expect(h.calls).toHaveLength(1);
    // more stops of the same burst: no more reads, the first stop's time stays
    h.tick(1000);
    h.svc.noteLimitHit();
    await settle();
    expect((await h.svc.get()).limit_hit).toBe(hitAt);
    // Claude Code renewed its login: the next read on schedule brings the numbers and takes the mark away
    h.setLogin({ token: 'renewed', expiresAt: h.now + 3600_000, scopes: SCOPES });
    h.tick(LIMITS_TTL_MS);
    r = await h.svc.get();
    expect(r.limit_hit).toBeUndefined();
    expect(r.problem).toBeUndefined();
    expect(h.calls).toHaveLength(2);
  });

  it('a read in flight from before the stop says nothing about it: one more read follows, one for the whole burst', async () => {
    const h = harness({ refreshMinMs: 0 });
    const first = h.svc.get();
    h.tick(1000);
    for (let i = 0; i < 5; i++) h.svc.noteLimitHit();
    const r1 = await first;
    expect(r1.limit_hit).toBeDefined();
    await settle();
    const r2 = await h.svc.get();
    expect(h.calls).toHaveLength(2);
    expect(r2.limit_hit).toBeUndefined();
  });

  it('the read waits out the minimum interval after the last one: Anthropic throttles a burst of reads', async () => {
    const h = harness({ refreshMinMs: 40 });
    await h.svc.get();
    h.tick(10);
    h.svc.noteLimitHit();
    await settle();
    expect(h.calls).toHaveLength(1);
    expect((await h.svc.get()).limit_hit).toBeDefined();
    h.tick(30);
    await new Promise((r) => setTimeout(r, 80));
    expect(h.calls).toHaveLength(2);
    expect((await h.svc.get()).limit_hit).toBeUndefined();
  });

  it('numbers that already show a spent window with its reset ahead say it themselves: no mark, no read', async () => {
    const spent = { ...USAGE, five_hour: { utilization: 100, resets_at: '2026-10-22T14:00:00Z' } };
    const h = harness({ answers: [() => Response.json(spent)], refreshMinMs: 0 });
    await h.svc.get();
    h.tick(1000);
    h.svc.noteLimitHit();
    await settle();
    expect(h.calls).toHaveLength(1);
    expect((await h.svc.get()).limit_hit).toBeUndefined();
    // past that reset the old 100 % says nothing: the stop is news again
    h.tick(3 * 3600_000);
    h.setLogin({ token: TOKEN, expiresAt: h.now + 3600_000, scopes: SCOPES });
    h.svc.noteLimitHit();
    await settle();
    expect(h.calls).toHaveLength(2);
  });

  it('a turn of any session that ends with a Stop after the stop takes the mark away', async () => {
    const h = harness({ login: null });
    h.svc.noteLimitHit();
    h.svc.noteTurnEnded(); // the same moment: not after it
    expect((await h.svc.get()).limit_hit).toBeDefined();
    h.tick(1);
    h.svc.noteTurnEnded();
    expect((await h.svc.get()).limit_hit).toBeUndefined();
  });
});

describe('GET /api/limits', () => {
  let srv: RunningServer;
  let home: string;
  let fetches = 0;
  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-limits-home-'));
    const limits = new LimitsService({
      readLogin: () => ({ token: TOKEN, expiresAt: null, scopes: SCOPES }),
      fetch: async () => {
        fetches++;
        return Response.json(USAGE);
      },
    });
    srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(home, 'recent.json'), settingsFile: path.join(home, 'settings.json'), mergeRetryMs: 0, log: () => {}, limits, watch: false });
  });
  afterAll(async () => {
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('answers without an open project; refresh=1 inside the minimum interval reuses the copy', async () => {
    const r = await fetch(`${srv.url}/api/limits`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as LimitsResponse;
    expect(body.windows[0]).toMatchObject({ kind: 'five_hour', used: 34 });
    const again = await fetch(`${srv.url}/api/limits?refresh=1`);
    expect(again.status).toBe(200);
    expect(fetches).toBe(1);
  });
  it('a foreign page is refused like every /api route', async () => {
    const r = await fetch(`${srv.url}/api/limits`, { headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
  });
  it('T-100: a StopFailure on the limit sent to /hook marks the limits at once; another error does not', async () => {
    const limitHit = async () => ((await (await fetch(`${srv.url}/api/limits`)).json()) as LimitsResponse).limit_hit;
    const post = (error: string) =>
      fetch(`${srv.url}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'stop-failure', session_id: 'cccccccc-0000-4000-8000-000000000003', task: null, cwd: os.tmpdir(), payload: { error } }),
      });
    expect((await post('overloaded')).status).toBe(200);
    expect(await limitHit()).toBeUndefined();
    expect((await post('rate_limit')).status).toBe(200);
    // the numbers were read a moment ago: the read after the stop waits out the minimum interval, the mark is there now
    expect(await limitHit()).toEqual(expect.any(String));
  });
});

describe('limits: live updates from statusLine (T-273)', () => {
  it('merges five_hour and seven_day, keeps per-model weeks, stays monotone within a window, accepts rollover, and extends reserve TTL', async () => {
    const h = harness();
    const seen: LimitsResponse[] = [];
    h.svc.onRead((r) => seen.push(r));
    await h.svc.get();
    expect(h.calls).toHaveLength(1);
    expect(h.svc.isLiveFresh()).toBe(false);

    h.tick(10_000);
    expect(
      h.svc.ingestLive([
        { kind: 'five_hour', used: 91.4, resets_at: '2026-10-22T14:00:10.000Z' },
        { kind: 'seven_day', used: 25.2, resets_at: '2026-10-25T10:00:00.000Z' },
      ]),
    ).toBe(true);
    expect(h.svc.isLiveFresh()).toBe(true);
    expect(seen.at(-1)?.windows).toEqual([
      { kind: 'five_hour', used: 91.4, resets_at: '2026-10-22T14:00:00.000Z' },
      { kind: 'seven_day', used: 25.2, resets_at: '2026-10-25T10:00:00.000Z' },
      { kind: 'seven_day_model', model: 'Fable', used: 3, resets_at: '2026-10-25T10:00:00.000Z' },
      { kind: 'seven_day_model', model: 'Sonnet', used: 6, resets_at: null },
    ]);

    // out-of-order lower value from a parallel session in the same window does not roll backwards
    h.tick(1_000);
    h.svc.ingestLive([{ kind: 'five_hour', used: 90.1, resets_at: '2026-10-22T14:00:00.000Z' }]);
    expect(seen.at(-1)?.windows[0].used).toBe(91.4);

    // stale packet from an earlier window reset is ignored
    expect(h.svc.ingestLive([{ kind: 'five_hour', used: 99, resets_at: '2026-10-22T09:00:00.000Z' }])).toBe(false);

    // while live is fresh, get(false) skips Anthropic past normal LIMITS_TTL_MS until LIVE_RESERVE_TTL_MS
    h.tick(LIMITS_TTL_MS);
    h.svc.ingestLive([
      { kind: 'five_hour', used: 92.0, resets_at: '2026-10-22T14:00:00.000Z' },
      { kind: 'seven_day', used: 25.5, resets_at: '2026-10-25T10:00:00.000Z' },
    ]);
    await h.svc.get(false);
    expect(h.calls).toHaveLength(1);
    h.tick(LIVE_RESERVE_TTL_MS - LIMITS_TTL_MS);
    await h.svc.get(false);
    expect(h.calls).toHaveLength(2);

    // window rolled over to a newer reset → lower percentage accepted
    h.tick(10_000);
    h.svc.ingestLive([{ kind: 'five_hour', used: 1.2, resets_at: '2026-10-22T19:00:00.000Z' }]);
    expect(seen.at(-1)?.windows[0]).toEqual({ kind: 'five_hour', used: 1.2, resets_at: '2026-10-22T19:00:00.000Z' });

    // after LIVE_FRESH_MS without pushes, live is no longer fresh
    h.tick(LIVE_FRESH_MS);
    expect(h.svc.isLiveFresh()).toBe(false);
  });

  it('reserve poll 429 while live data is fresh keeps backoff without marking live numbers stale; StopFailure tells readers immediately', async () => {
    const h = harness({ answers: [() => new Response('{}', { status: 429 })] });
    const seen: LimitsResponse[] = [];
    h.svc.onRead((r) => seen.push(r));
    h.svc.ingestLive([
      { kind: 'five_hour', used: 88, resets_at: '2026-10-22T14:00:00.000Z' },
      { kind: 'seven_day', used: 40, resets_at: '2026-10-25T10:00:00.000Z' },
    ]);
    // reserve poll gets 429 — live data is fresh so problem stays hidden while backoff is recorded
    const r = await h.svc.get(false);
    expect(h.calls).toHaveLength(1);
    expect(r.problem).toBeUndefined();
    expect(r.windows[0].used).toBe(88);

    // StopFailure during 429 backoff notifies onRead synchronously with limit_hit so sleep gate can react at once
    const before = seen.length;
    h.tick(10_000);
    h.svc.noteLimitHit();
    expect(seen.length).toBeGreaterThan(before);
    expect(seen.at(-1)?.limit_hit).toBe(new Date(h.now).toISOString());
    // out-of-order <100 % push 2 s later does not clear limit_hit; push after LIVE_HIT_CLEAR_MS does
    h.tick(2_000);
    h.svc.ingestLive([{ kind: 'five_hour', used: 90, resets_at: '2026-10-22T14:00:00.000Z' }]);
    expect(seen.at(-1)?.limit_hit).toBeDefined();
    h.tick(LIVE_HIT_CLEAR_MS);
    h.svc.ingestLive([{ kind: 'five_hour', used: 91, resets_at: '2026-10-22T14:00:00.000Z' }]);
    expect(seen.at(-1)?.limit_hit).toBeUndefined();
  });
});
