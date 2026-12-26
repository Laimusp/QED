import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentKind, HelperId, LimitsResponse, ServerMessage } from '../../shared/api.js';
import type { ClaudeLogin } from '../limits.js';
import { pidAlive } from '../proc.js';
import { writeHelperSettings } from '../settings.js';
import type { AgyCredential } from './agy.js';
import { runHelper, type HelperRun } from './proc.js';
import { HelperRefusal, HelperRegistry, clock } from './registry.js';
import { helpersRoute } from './routes.js';

const FAKE_CODEX = path.resolve('fixtures/helpers/fake-codex.mjs');
const FAKE_AGY = path.resolve('fixtures/helpers/fake-agy.mjs');
const FAKE_CLAUDE = path.resolve('fixtures/fake-claude.mjs');
const MIN = 60_000;

const SUMMARY = (geminiLeft = 0.97, argonLeft = 1) => ({
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [
        { window: 'weekly', resetTime: new Date(Date.now() + 6 * 86400_000).toISOString(), remainingFraction: 0.99 },
        { window: '5h', resetTime: new Date(Date.now() + 3 * 3600_000).toISOString(), remainingFraction: geminiLeft },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { window: 'weekly', resetTime: new Date(Date.now() + 6 * 86400_000).toISOString(), remainingFraction: 1 },
        { window: '5h', resetTime: new Date(Date.now() + 2 * 3600_000).toISOString(), remainingFraction: 1 },
      ],
    },
    { displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', resetTime: new Date(Date.now() + 5 * 86400_000).toISOString(), remainingFraction: argonLeft }] },
  ],
});

interface Google {
  url: string;
  calls: string[];
  tokens: string[];
  /** the answer per method; default — 200 with the project and SUMMARY() */
  answer: (method: string, token: string) => { status: number; body: unknown };
}

let dir: string;
let settingsFile: string;
let google: Google;
let googleServer: http.Server;
let messages: ServerMessage[];
let logs: string[];
let now: number;
let cred: AgyCredential | null;
let credReads: number;
let runs: string[];
let registries: HelperRegistry[];
/** the board's main agent the registry is told (T-241) */
let main: AgentKind;
/** Claude Code's login the registry reads (T-241); null — none */
let claudeLogin: ClaudeLogin | null;
/** Claude's limits as LimitsService would answer, and its readers */
let claudeAnswer: LimitsResponse;
let claudeReaders: Array<(r: LimitsResponse) => void>;
let claudeGets: number;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-helpers-'));
  settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ chat_effort: 'high', other: { keep: 1 } }));
  process.env.QED_CODEX_BIN = FAKE_CODEX;
  process.env.QED_AGY_BIN = FAKE_AGY;
  process.env.FAKE_CODEX_DIR = dir;
  process.env.FAKE_AGY_DIR = dir;
  process.env.QED_HOME = path.join(dir, 'qed-home');
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
  main = 'claude';
  claudeLogin = { token: 'c-tok', expiresAt: null, scopes: ['user:profile'], plan: 'max' };
  claudeAnswer = { windows: [], fetched_at: null };
  claudeReaders = [];
  claudeGets = 0;
  messages = [];
  logs = [];
  now = Date.now();
  cred = { token: 'tok-1', expiresAt: Date.now() + 3600_000, auth: 'consumer', email: 'g@example.com' };
  credReads = 0;
  runs = [];
  registries = [];
  google = {
    url: '',
    calls: [],
    tokens: [],
    answer: (method) =>
      method === 'loadCodeAssist'
        ? { status: 200, body: { currentTier: { id: 'standard-tier' }, cloudaicompanionProject: 'proj', ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_LOCATION' }] } }
        : method === 'retrieveUserQuotaSummary'
          ? { status: 200, body: SUMMARY() }
          : { status: 200, body: { buckets: [] } },
  };
  googleServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const method = (req.url ?? '').replace('/v1internal:', '');
      const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      google.calls.push(method);
      google.tokens.push(token);
      const a = google.answer(method, token);
      res.writeHead(a.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => googleServer.listen(0, '127.0.0.1', () => r()));
  google.url = `http://127.0.0.1:${(googleServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const r of registries) r.dispose();
  for (const k of ['QED_CODEX_BIN', 'QED_AGY_BIN', 'QED_CLAUDE_BIN', 'FAKE_CODEX_DIR', 'FAKE_AGY_DIR', 'QED_HOME', 'FAKE_CODEX_ACCOUNT', 'FAKE_CODEX_USED', 'FAKE_CODEX_REACHED', 'FAKE_CODEX_RATE_ERROR', 'FAKE_CODEX_LOGIN_OK', 'FAKE_CODEX_LOGIN_HOLD', 'FAKE_AGY_FAIL', 'FAKE_AGY_MODELS'])
    delete process.env[k];
  googleServer.closeAllConnections();
  await new Promise<void>((r) => googleServer.close(() => r()));
  // the fake app-servers exit with their stdin; give them a moment before the folder goes
  await waitFor(() => !fs.readdirSync(dir).some((f) => f.startsWith('pid-')), 3000);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(ok: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
}

function make(opts: { missing?: HelperId[]; ttlMs?: number; refreshMinMs?: number; limitsWaitMs?: number; onAgyModels?: (stdout: string) => void; onAgyPlanModelsFailed?: () => void; wantedAgents?: () => Iterable<AgentKind> } = {}): HelperRegistry {
  const reg = new HelperRegistry({
    log: (l) => logs.push(l),
    broadcast: (m) => messages.push(m),
    settingsFile,
    autoStart: false,
    locate: async (id) => (opts.missing?.includes(id) ? null : id === 'codex' ? FAKE_CODEX : id === 'claude' ? FAKE_CLAUDE : FAKE_AGY),
    run: (id: HelperId, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<HelperRun> => {
      runs.push(`${id} ${args.join(' ')}`);
      return runHelper(id, args, { timeoutMs, env });
    },
    readAgyCredential: async () => {
      credReads++;
      if (cred && fs.existsSync(path.join(dir, 'renewed'))) {
        fs.unlinkSync(path.join(dir, 'renewed'));
        fs.rmSync(path.join(dir, 'renew'), { force: true });
        cred = { ...cred, token: `${cred.token}-renewed`, expiresAt: now + 3600_000 };
      }
      return cred ? { ...cred } : null;
    },
    cloudCodeUrl: google.url,
    now: () => now,
    ttlMs: opts.ttlMs,
    refreshMinMs: opts.refreshMinMs,
    limitsWaitMs: opts.limitsWaitMs,
    mainAgent: () => main,
    wantedAgents: opts.wantedAgents,
    onAgyModels: opts.onAgyModels,
    onAgyPlanModelsFailed: opts.onAgyPlanModelsFailed,
    readClaudeLogin: () => claudeLogin,
    claudeLimits: {
      get: async () => {
        claudeGets++;
        return claudeAnswer;
      },
      onRead: (fn) => {
        claudeReaders.push(fn);
        return () => {
          claudeReaders = claudeReaders.filter((f) => f !== fn);
        };
      },
    },
  });
  registries.push(reg);
  return reg;
}

const calls = () => (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n') : []);
const count = (list: string[], what: string) => list.filter((x) => x === what).length;
const settings = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));

describe('nothing connected', () => {
  it('list() spawns nothing; limits and defaults are empty; no request to Google', async () => {
    const reg = make();
    expect(reg.list().map((h) => [h.id, h.state, h.enabled])).toEqual([
      ['codex', 'off', false],
      ['antigravity', 'off', false],
      ['claude', 'off', false],
    ]);
    expect(await reg.limits()).toEqual({ helpers: [] });
    expect(reg.defaultReviewAgents()).toEqual([]);
    reg.boardOpened();
    reg.boardClosed();
    expect(runs).toEqual([]);
    expect(calls()).toEqual([]);
    expect(credReads).toBe(0);
    expect(google.calls).toEqual([]);
  });

  it('the settings opened: --version of all three, nothing else; programs(true) checks logins without enabling defaults', async () => {
    const reg = make();
    const list = await reg.programs();
    expect(list.map((h) => [h.id, h.state, h.version])).toEqual([
      ['codex', 'off', '9.9.9'],
      ['antigravity', 'off', '1.4.7'],
      ['claude', 'off', '2.1.306'],
    ]);
    expect(runs.sort()).toEqual(['antigravity --version', 'claude --version', 'codex --version']);
    expect(messages.some((m) => m.type === 'helpers')).toBe(true);
    // opened again at once: the kept answer, no second run
    await reg.programs();
    expect(runs).toHaveLength(3);
    // check=true checks logins and exposes auth_state while keeping enabled=false
    const checked = await reg.programs(true);
    expect(checked.every((h) => !h.enabled)).toBe(true);
    expect(await waitFor(() => reg.list().find((h) => h.id === 'codex')?.auth_state === 'ready')).toBe(true);
    expect(reg.list().find((h) => h.id === 'codex')).toMatchObject({ enabled: false, state: 'off', auth_state: 'ready' });
  });

  it('not installed: missing, no process at all, connect does not enable it', async () => {
    const reg = make({ missing: ['codex', 'antigravity', 'claude'] });
    expect((await reg.programs()).map((h) => h.state)).toEqual(['missing', 'missing', 'missing']);
    expect((await reg.connect('codex')).state).toBe('missing');
    expect(settings().helpers).toBeUndefined();
    expect(runs).toEqual([]);
    expect(await reg.reviewCheck('codex')).toMatchObject({ id: 'codex', ok: false });
  });
});

describe('Codex', () => {
  it('connect: enabled, ready with the plan and the e-mail; the limits follow', async () => {
    const reg = make();
    const info = await reg.connect('codex');
    expect(info).toMatchObject({ id: 'codex', state: 'ready', enabled: true, plan: 'plus', account: 'person@example.com', version: '9.9.9' });
    expect(info.checked_at).not.toBeNull();
    expect(settings()).toMatchObject({ chat_effort: 'high', other: { keep: 1 }, helpers: { codex: { enabled: true } } });
    const lim = await reg.limits();
    expect(lim.helpers).toHaveLength(1);
    expect(lim.helpers[0]).toMatchObject({ id: 'codex', windows: [{ kind: 'five_hour', group: '', used: 55 }, { kind: 'seven_day', group: '', used: 9 }] });
    expect(lim.helpers[0].problem).toBeUndefined();
    expect(messages.some((m) => m.type === 'helper-limits' && m.limits.helpers[0]?.windows.length === 2)).toBe(true);
    expect(messages.filter((m) => m.type === 'helpers').at(-1)).toMatchObject({ helpers: [{ id: 'codex', state: 'ready' }, { id: 'antigravity', state: 'off' }, { id: 'claude', state: 'off' }] });
  });

  it('no login → no-login with the hint; the limits say no-login', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    const reg = make();
    const info = await reg.connect('codex');
    expect(info.state).toBe('no-login');
    expect(info.problem).toMatch(/^не выполнен вход → .*codex login/);
    const lim = await reg.limits();
    expect(lim.helpers[0]).toMatchObject({ id: 'codex', windows: [], problem: 'no-login' });
    expect(count(calls(), 'account/rateLimits/read')).toBe(0);
  });

  it('an API key → api-key, no limits asked', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'apikey';
    const reg = make();
    expect((await reg.connect('codex')).state).toBe('api-key');
    expect((await reg.limits()).helpers[0]).toMatchObject({ problem: 'api-key', windows: [] });
    expect(count(calls(), 'account/rateLimits/read')).toBe(0);
    expect(await reg.reviewCheck('codex')).toEqual({ id: 'codex', ok: true, version: '9.9.9' });
  });

  it('two connects at once share one check', async () => {
    const reg = make();
    const [a, b] = await Promise.all([reg.connect('codex'), reg.connect('codex')]);
    expect(a.state).toBe('ready');
    expect(b.state).toBe('ready');
    // one account/read of the check (the limits read after it may add its own)
    expect(count(calls(), 'initialize')).toBe(1);
  });

  it('the cache: one read within the TTL, a refresh not sooner than the minimum, one read in flight', async () => {
    const reg = make({ ttlMs: 3 * MIN, refreshMinMs: MIN });
    await reg.connect('codex');
    await waitFor(() => count(calls(), 'account/rateLimits/read') === 1);
    await reg.limits();
    await reg.limits(true);
    expect(count(calls(), 'account/rateLimits/read')).toBe(1);
    now += MIN + 1;
    await Promise.all([reg.limits(true), reg.limits(true), reg.limits()]);
    expect(count(calls(), 'account/rateLimits/read')).toBe(2);
    now += 3 * MIN + 1;
    await reg.limits();
    expect(count(calls(), 'account/rateLimits/read')).toBe(3);
  });

  it('a rate limit of OpenAI → rate-limited, the next reads wait', async () => {
    process.env.FAKE_CODEX_RATE_ERROR = 'unexpected status 429 Too Many Requests';
    const reg = make({ ttlMs: MIN });
    await reg.connect('codex');
    await waitFor(() => count(calls(), 'account/rateLimits/read') === 1);
    expect((await reg.limits()).helpers[0].problem).toBe('rate-limited');
    now += MIN + 1;
    await reg.limits();
    expect(count(calls(), 'account/rateLimits/read')).toBe(1); // within the 5 min of waiting
  });

  it('a network error of Codex → offline, the old numbers stay', async () => {
    const reg = make({ ttlMs: MIN });
    await reg.connect('codex');
    await waitFor(() => count(calls(), 'account/rateLimits/read') === 1);
    reg.dispose();
    process.env.FAKE_CODEX_RATE_ERROR = 'stream disconnected before completion: error sending request';
    const reg2 = make({ ttlMs: MIN });
    await reg2.connect('codex');
    const lim = await reg2.limits();
    expect(lim.helpers[0].problem).toBe('offline');
  });

  it('reviewCheck: a used-up window → not ok «лимит до ЧЧ:ММ»', async () => {
    process.env.FAKE_CODEX_USED = '100,40';
    const reg = make();
    await reg.connect('codex');
    const p = await reg.reviewCheck('codex');
    expect(p.ok).toBe(false);
    expect(p.reason).toMatch(/^Codex: лимит до (\d\d\.\d\d )?\d\d:\d\d$/);
  });

  it('reviewCheck: OpenAI says the usage is reached', async () => {
    process.env.FAKE_CODEX_USED = '80,40';
    process.env.FAKE_CODEX_REACHED = '1';
    const reg = make();
    await reg.connect('codex');
    const p = await reg.reviewCheck('codex');
    expect(p).toMatchObject({ ok: false });
    expect(p.reason).toMatch(/лимит до/);
  });

  it('reviewCheck: no login → its line; works for one-off check even when disabled by default', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    const reg = make();
    const p = await reg.reviewCheck('codex');
    expect(p).toMatchObject({ id: 'codex', ok: false });
    expect(p.reason).toMatch(/^Codex: не выполнен вход → /);
    reg.dispose();
    // now logged in, still disabled by default: one-off reviewCheck succeeds without enabling
    delete process.env.FAKE_CODEX_ACCOUNT;
    const reg2 = make();
    const ok = await reg2.reviewCheck('codex');
    expect(ok).toMatchObject({ id: 'codex', ok: true, version: '9.9.9' });
    expect(reg2.defaultReviewAgents()).toEqual([]);
  });

  it('«Отключить»: off, out of limits and defaults, the app-server closes', async () => {
    const reg = make();
    await reg.connect('codex');
    expect(reg.codex.running()).toBe(true);
    const info = await reg.patch('codex', { enabled: false });
    expect(info.state).toBe('off');
    expect(settings().helpers.codex.enabled).toBe(false);
    expect((await reg.limits()).helpers).toEqual([]);
    expect(reg.defaultReviewAgents()).toEqual([]);
    expect(reg.codex.running()).toBe(false);
  });

  it('T-395: legacy full_access in settings.json is ignored on read and rejected on PATCH', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ helpers: { codex: { enabled: true, full_access: true } } }));
    const reg = make();
    expect(reg.list().find((h) => h.id === 'codex')?.enabled).toBe(true);
    await expect(reg.patch('codex', { full_access: true } as never)).rejects.toMatchObject({ status: 400 });
  });

  it('dispose: the app-server process exits', async () => {
    const reg = make();
    await reg.connect('codex');
    const pid = reg.codex.pid();
    expect(pidAlive(pid)).toBe(true);
    reg.dispose();
    expect(await waitFor(() => !pidAlive(pid))).toBe(true);
    expect(await reg.limits()).toEqual({ helpers: [] });
    await expect(reg.connect('codex')).rejects.toBeInstanceOf(HelperRefusal);
  });
});

describe('Codex login from the board', () => {
  it('never over an existing login', async () => {
    const reg = make();
    await expect(reg.startLogin(false)).rejects.toThrow(/вход в Codex уже выполнен \(person@example\.com\)/);
    expect(count(calls(), 'account/login/start')).toBe(0);
  });

  it('in the browser: the page, then the completion → ready', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    const reg = make();
    await reg.connect('codex');
    const info = await reg.startLogin(false);
    expect(info.login?.url).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(info.login?.code).toBeUndefined();
    expect(info.login?.expires_at).toBeTruthy();
    expect(await waitFor(() => reg.list()[0].state === 'ready' && !reg.list()[0].login)).toBe(true);
    expect(reg.list()[0]).toMatchObject({ plan: 'pro', account: 'new@example.com' });
    expect(messages.some((m) => m.type === 'helpers' && m.helpers[0].login)).toBe(true);
  });

  it('by a code; a failed one keeps no-login with its line; cancel', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    process.env.FAKE_CODEX_LOGIN_OK = '0';
    const reg = make();
    await reg.connect('codex');
    const info = await reg.startLogin(true);
    expect(info.login).toMatchObject({ url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH' });
    expect(await waitFor(() => !reg.list()[0].login)).toBe(true);
    expect(reg.list()[0]).toMatchObject({ state: 'no-login' });
    expect(reg.list()[0].problem).toMatch(/вход Codex не прошёл/);
    process.env.FAKE_CODEX_LOGIN_HOLD = '1';
    reg.dispose();
    const reg2 = make();
    await reg2.connect('codex');
    expect((await reg2.startLogin(true)).login).toBeTruthy();
    // the same kind again → the same login; cancel → gone
    expect((await reg2.startLogin(true)).login?.code).toBe('ABCD-EFGH');
    expect(count(calls(), 'account/login/start')).toBe(2);
    expect((await reg2.cancelLogin()).login).toBeUndefined();
    expect(await waitFor(() => count(calls(), 'account/login/cancel') === 1)).toBe(true);
  });

  it('from a device the login goes by a code whatever the body says', async () => {
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    process.env.FAKE_CODEX_LOGIN_HOLD = '1';
    const reg = make();
    await reg.connect('codex');
    const r = await helpersRoute(reg, { method: 'POST', path: '/api/helpers/codex/login', refresh: false, body: { device: false }, device: true });
    expect(r.status).toBe(200);
    expect((r.body as { login?: { code?: string } }).login?.code).toBe('ABCD-EFGH');
  });
});

describe('Antigravity', () => {
  it('connect: the record + agy models with shared agy-main home + Google → ready, models, three groups', async () => {
    const reg = make();
    const info = await reg.connect('antigravity');
    expect(info).toMatchObject({ state: 'ready', enabled: true, account: 'g@example.com', version: '1.4.7', model: null });
    expect(info.models?.[0]).toBe('gemini-4-argon-medium');
    expect(calls().find((c) => c.startsWith('models'))).toBe(`models ${path.join(dir, 'qed-home', 'agy-main')}`);
    const lim = await reg.limits();
    expect(lim.helpers[0].id).toBe('antigravity');
    expect(lim.helpers[0].windows.map((w) => `${w.group}/${w.kind}/${w.used}`)).toEqual([
      'Gemini/five_hour/3',
      'Gemini/seven_day/1',
      'Gemini 4 Argon/seven_day/0',
      'Claude и GPT/five_hour/0',
      'Claude и GPT/seven_day/0',
    ]);
    expect(reg.list()[1].plan).toBe('standard-tier');
    expect(google.tokens.every((t) => t === 'tok-1')).toBe(true);
    // the token never reaches a message to the boards nor the journal
    expect(JSON.stringify(messages)).not.toContain('tok-1');
    expect(logs.join('\n')).not.toContain('tok-1');
  });

  it('no record, agy models works → ready, limits unsupported, Google not asked', async () => {
    cred = null;
    const reg = make();
    expect((await reg.connect('antigravity')).state).toBe('ready');
    expect((await reg.limits()).helpers[0]).toMatchObject({ problem: 'unsupported', windows: [] });
    expect(google.calls).toEqual([]);
  });

  it('no record, agy models fails → no-login with the hint', async () => {
    cred = null;
    process.env.FAKE_AGY_FAIL = '1';
    const reg = make();
    const info = await reg.connect('antigravity');
    expect(info.state).toBe('no-login');
    expect(info.problem).toMatch(/набери agy в терминале/);
    expect((await reg.limits()).helpers[0].problem).toBe('no-login');
  });

  it('agy models fails and Google refuses the country → blocked', async () => {
    process.env.FAKE_AGY_FAIL = '1';
    google.answer = (method) =>
      method === 'loadCodeAssist'
        ? { status: 200, body: { cloudaicompanionProject: 'p', ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_LOCATION' }] } }
        : { status: 403, body: { error: { details: [{ reason: 'UNSUPPORTED_LOCATION' }] } } };
    const reg = make();
    const info = await reg.connect('antigravity');
    expect(info.state).toBe('blocked');
    const p = await reg.reviewCheck('antigravity');
    expect(p).toMatchObject({ id: 'antigravity', ok: false });
  });

  it('agy models fails with a login, Google answers → failed with what to do', async () => {
    process.env.FAKE_AGY_FAIL = '1';
    google.answer = (method) => (method === 'loadCodeAssist' ? { status: 200, body: { cloudaicompanionProject: 'p' } } : { status: 200, body: SUMMARY() });
    const reg = make();
    const info = await reg.connect('antigravity');
    expect(info.state).toBe('failed');
    expect(info.problem).toMatch(/agy models не сработал →/);
  });

  it('401: agy models renews the login once, the read goes on with the new token', async () => {
    const reg = make({ ttlMs: MIN });
    await reg.connect('antigravity');
    await reg.limits();
    google.calls.length = 0;
    google.answer = (method, token) =>
      token === 'tok-1' ? { status: 401, body: { error: { code: 401 } } } : method === 'loadCodeAssist' ? { status: 200, body: { cloudaicompanionProject: 'p' } } : { status: 200, body: SUMMARY(0.5) };
    fs.writeFileSync(path.join(dir, 'renew'), '1');
    now += MIN + 1;
    const lim = await reg.limits();
    expect(lim.helpers[0].problem).toBeUndefined();
    expect(lim.helpers[0].windows[0]).toMatchObject({ group: 'Gemini', kind: 'five_hour', used: 50 });
    expect(count(runs, 'antigravity models')).toBe(2);
  });

  it('401 and agy does not renew → stale-login; Google is not asked again with that token', async () => {
    const reg = make({ ttlMs: MIN });
    await reg.connect('antigravity');
    await reg.limits();
    google.answer = () => ({ status: 401, body: { error: { code: 401 } } });
    now += MIN + 1;
    expect((await reg.limits()).helpers[0].problem).toBe('stale-login');
    const asked = google.calls.length;
    const modelsRuns = count(runs, 'antigravity models');
    now += MIN + 1;
    expect((await reg.limits()).helpers[0].problem).toBe('stale-login');
    expect(google.calls.length).toBe(asked);
    expect(count(runs, 'antigravity models')).toBe(modelsRuns); // once per token
    // the old numbers stay with their time
    expect((await reg.limits()).helpers[0].windows.length).toBe(5);
  });

  it('a lapsed token: agy models first, Google never sees the lapsed one', async () => {
    cred = { token: 'old', expiresAt: now - 1000, auth: 'consumer', email: '' };
    fs.writeFileSync(path.join(dir, 'renew'), '1');
    const reg = make();
    reg['slots'].antigravity.models = ['gemini-3.8-flash-high'];
    reg['slots'].antigravity.modelsAt = now;
    await reg.connect('antigravity');
    await reg.limits();
    expect(google.tokens).not.toContain('old');
    expect(google.tokens[0]).toBe('old-renewed');
  });

  it('the network down → offline', async () => {
    const reg = make();
    googleServer.closeAllConnections();
    await new Promise<void>((r) => googleServer.close(() => r()));
    await reg.connect('antigravity');
    expect((await reg.limits()).helpers[0].problem).toBe('offline');
    googleServer = http.createServer();
    await new Promise<void>((r) => googleServer.listen(0, '127.0.0.1', () => r()));
  });

  it('a slow Google does not hold the board: the answer comes, the numbers follow as helper-limits', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const orig = googleServer.listeners('request')[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
    googleServer.removeAllListeners('request');
    googleServer.on('request', (req, res) => void gate.then(() => orig(req, res)));
    const reg = make({ limitsWaitMs: 100 });
    await reg.connect('antigravity'); // the check does not wait for the limits
    const started = Date.now();
    const lim = await reg.limits();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(lim.helpers[0]).toMatchObject({ id: 'antigravity', windows: [], fetched_at: null });
    release();
    expect(await waitFor(() => messages.some((m) => m.type === 'helper-limits' && m.limits.helpers[0]?.windows.length === 5))).toBe(true);
  });

  it('the model: from the list or null; an unknown one is refused; Codex takes one of its own (T-243)', async () => {
    const reg = make();
    await reg.connect('antigravity');
    expect((await reg.patch('antigravity', { model: 'gemini-3.8-flash-high' })).model).toBe('gemini-3.8-flash-high');
    expect(settings().helpers.antigravity).toEqual({ enabled: true, model: 'gemini-3.8-flash-high' });
    await expect(reg.patch('antigravity', { model: 'gemini-9-nope' })).rejects.toThrow(/нет в списке agy models/);
    await expect(reg.patch('antigravity', { model: 'bad name!' })).rejects.toThrow(/одним словом/);
    expect((await reg.patch('codex', { model: 'gpt-5' })).model).toBe('gpt-5');
    await expect(reg.patch('codex', { model: 'gpt 5' })).rejects.toThrow(/одним словом/);
    // T-251: a family and its level apart; a whole id of the list stays a choice too
    const fam = await reg.patch('antigravity', { model: 'gemini-4-argon', effort: 'high' });
    expect(fam).toMatchObject({ model: 'gemini-4-argon', effort: 'high' });
    expect(settings().helpers.antigravity).toEqual({ enabled: true, model: 'gemini-4-argon', effort: 'high' });
    await expect(reg.patch('antigravity', { effort: 'low' })).rejects.toThrow(/у модели gemini 4 argon medium нет глубины «низкая» → выбери одну из: средняя, высокая/);
    await expect(reg.patch('antigravity', { effort: 'ultra' })).rejects.toThrow(/нужна одна из: low, medium, high, xhigh, max/);
    expect((await reg.patch('antigravity', { effort: null })).effort).toBeNull();
    await expect(reg.patch('antigravity', { color: 1 } as never)).rejects.toThrow(/неизвестное поле/);
    expect((await reg.patch('antigravity', { model: null })).model).toBeNull();
    expect(settings().helpers.antigravity).toEqual({ enabled: true });
  });

  it('reviewCheck: the strongest by default; its quota used up → the next one; the chosen one stays', async () => {
    cred = { token: 'tok-1', expiresAt: now + 24 * 3600_000, auth: 'consumer', email: '' };
    const reg = make();
    await reg.connect('antigravity');
    await reg.limits();
    let p = await reg.reviewCheck('antigravity');
    expect(p).toEqual({ id: 'antigravity', ok: true, model: 'gemini-4-argon', effort: 'high', version: '1.4.7' });
    // Argon's week used up → Gemini 3.8 Flash
    google.answer = (method) => (method === 'loadCodeAssist' ? { status: 200, body: { cloudaicompanionProject: 'p' } } : { status: 200, body: method === 'retrieveUserQuotaSummary' ? SUMMARY(0.97, 0) : { buckets: [] } });
    await reg.limits(true);
    now += 61 * MIN;
    p = await reg.reviewCheck('antigravity');
    expect(p).toMatchObject({ ok: true, model: 'gemini-3.8-flash-high' });
    // the person chose Argon: no switch, not ok with the time
    await reg.patch('antigravity', { model: 'gemini-4-argon-high' });
    p = await reg.reviewCheck('antigravity');
    expect(p.ok).toBe(false);
    expect(p.reason).toMatch(/^Antigravity: лимит до /);
  });

  it('reviewCheck does not run agy models again while its list is fresh or cached', async () => {
    cred = { token: 'tok-1', expiresAt: now + 24 * 3600_000, auth: 'consumer', email: '' };
    const reg = make();
    await reg.connect('antigravity');
    const before = count(runs, 'antigravity models');
    await reg.reviewCheck('antigravity');
    await reg.reviewCheck('antigravity');
    expect(count(runs, 'antigravity models')).toBe(before);
    now += 61 * MIN;
    const p = await reg.reviewCheck('antigravity');
    expect(p).toMatchObject({ id: 'antigravity', ok: true, model: 'gemini-4-argon', effort: 'high' });
    expect(count(runs, 'antigravity models')).toBe(before);
  });

  it('T-251 / T-395: reviewCheck resolves Antigravity family + effort cleanly (no fallback)', async () => {
    process.env.FAKE_AGY_MODELS = 'gemini-4-neon-high,gemini-4-neon-xhigh,gemini-4-neon-low,gemini-4-carbon-medium,gemini-4-carbon-high,gemini-4-carbon-low,gemini-3.8-flash-high,gemini-3.8-flash-low';
    const offered: string[] = [];
    const reg = make({ onAgyModels: (out) => offered.push(out) });
    await reg.connect('antigravity');
    expect(offered).toHaveLength(1);
    expect(offered[0]).toContain('gemini-4-neon-xhigh\t');
    // nothing chosen: the strongest at «высокая», not xhigh
    expect(await reg.reviewCheck('antigravity')).toMatchObject({ ok: true, model: 'gemini-4-neon', effort: 'high' });
    await reg.patch('antigravity', { model: 'gemini-4-neon', effort: 'xhigh' });
    expect(await reg.reviewCheck('antigravity')).toMatchObject({ ok: true, model: 'gemini-4-neon', effort: 'xhigh' });
    // a level alone, for the strongest: low stays low
    await reg.patch('antigravity', { model: null, effort: 'low' });
    expect(await reg.reviewCheck('antigravity')).toMatchObject({ ok: true, model: 'gemini-4-neon', effort: 'low' });
    // the family's own level when none is chosen (agy lists it first); an older choice — a whole id — parses cleanly
    await reg.patch('antigravity', { model: 'gemini-4-carbon', effort: null });
    expect(await reg.reviewCheck('antigravity')).toMatchObject({ ok: true, model: 'gemini-4-carbon', effort: 'medium' });
    await reg.patch('antigravity', { model: 'gemini-3.8-flash-low' });
    expect(await reg.reviewCheck('antigravity')).toMatchObject({ ok: true, model: 'gemini-3.8-flash', effort: 'low' });
    expect(reg.list().find((h) => h.id === 'antigravity')).toMatchObject({ model: 'gemini-3.8-flash-low', effort: null });
  });

  it('T-363: plan change in limits refreshes agy models automatically without manual recheck, deduplicates concurrent triggers, and signals failure', async () => {
    process.env.FAKE_AGY_MODELS = 'gemini-4-helium-high,gemini-4-helium-low,gemini-4-hydrogen-high';
    let plan = 'Google AI Pro';
    google.answer = (method) =>
      method === 'loadCodeAssist'
        ? { status: 200, body: { currentTier: { id: 'g1-pro-tier' }, paidTier: { id: 'g1-pro-tier', name: plan }, cloudaicompanionProject: 'proj' } }
        : method === 'retrieveUserQuotaSummary'
          ? { status: 200, body: SUMMARY(0.9) }
          : { status: 200, body: { buckets: [] } };
    const offered: string[] = [];
    let failedSignals = 0;
    const reg = make({
      ttlMs: 3 * MIN,
      refreshMinMs: MIN,
      onAgyModels: (out) => offered.push(out),
      onAgyPlanModelsFailed: () => {
        failedSignals++;
      },
    });

    await reg.connect('antigravity');
    // Wait for initial force readLimits triggered by connect so check.plan is populated as 'Google AI Pro'
    expect(await waitFor(() => reg.list().find((h) => h.id === 'antigravity')?.plan === 'Google AI Pro')).toBe(true);
    expect(count(runs, 'antigravity models')).toBe(1);
    expect(offered).toHaveLength(1);
    expect(reg.list().find((h) => h.id === 'antigravity')?.models).toEqual(['gemini-4-helium-high', 'gemini-4-helium-low', 'gemini-4-hydrogen-high']);

    // Subscription renews to Ultra: limits read detects plan change and refreshes agy models automatically!
    plan = 'Google AI Ultra';
    process.env.FAKE_AGY_MODELS = 'gemini-4-neon-xhigh,gemini-4-neon-high,gemini-4-helium-high,gemini-4-hydrogen-high';
    now += 4 * MIN;
    await Promise.all([reg.limits(), reg.limits()]);
    expect(await waitFor(() => reg.list().find((h) => h.id === 'antigravity')?.models?.includes('gemini-4-neon-xhigh') === true)).toBe(true);
    expect(reg.list().find((h) => h.id === 'antigravity')?.plan).toBe('Google AI Ultra');
    expect(count(runs, 'antigravity models')).toBe(2);
    expect(offered).toHaveLength(2);
    expect(offered[1]).toContain('gemini-4-neon-xhigh');
    expect(messages.filter((m) => m.type === 'helpers').at(-1)).toMatchObject({
      helpers: expect.arrayContaining([expect.objectContaining({ id: 'antigravity', plan: 'Google AI Ultra', models: expect.arrayContaining(['gemini-4-neon-xhigh']) })]),
    });

    // Same plan again after TTL: NO redundant agy models refresh
    now += 4 * MIN;
    await reg.limits();
    expect(count(runs, 'antigravity models')).toBe(2);

    // Plan changes again while agy models fails: keeps old list, notifies failure so cache invalidates, never loops
    plan = 'free-tier';
    process.env.FAKE_AGY_FAIL = '1';
    now += 4 * MIN;
    await reg.limits();
    expect(await waitFor(() => failedSignals === 1)).toBe(true);
    expect(count(runs, 'antigravity models')).toBe(3);
    expect(reg.list().find((h) => h.id === 'antigravity')?.models).toContain('gemini-4-neon-xhigh');
    delete process.env.FAKE_AGY_FAIL;

    // External AgyModelsService refresh syncs into HelperRegistry via noteAgyModels without triggering onAgyModels loop
    const beforeOffered = offered.length;
    reg.noteAgyModels(['gemini-4-helium-high', 'gemini-4-helium-low'], [{ id: 'gemini-4-helium', name: 'Gemini 4 Helium', efforts: ['low', 'high'], default_effort: 'high', group: 'Gemini' }]);
    expect(reg.list().find((h) => h.id === 'antigravity')?.models).toEqual(['gemini-4-helium-high', 'gemini-4-helium-low']);
    expect(offered).toHaveLength(beforeOffered);
  });
});

describe('T-241: Claude and the main agent', () => {
  const claudeNumbers = (): LimitsResponse => ({
    windows: [
      { kind: 'five_hour', used: 34, resets_at: new Date(now + 3600_000).toISOString() },
      { kind: 'seven_day', used: 12, resets_at: new Date(now + 4 * 86400_000).toISOString() },
      { kind: 'seven_day_model', model: 'Fable', used: 100, resets_at: new Date(now + 2 * 86400_000).toISOString() },
    ],
    fetched_at: new Date(now).toISOString(),
  });

  it('Claude: its row, its login from the file with the plan, no process for the check; its limits are LimitsService\'s', async () => {
    const reg = make();
    expect(reg.list().map((h) => h.id)).toEqual(['codex', 'antigravity', 'claude']);
    claudeAnswer = claudeNumbers();
    const info = await reg.connect('claude');
    expect(info).toMatchObject({ id: 'claude', state: 'ready', enabled: true, plan: 'max', version: '2.1.306', model: null });
    expect(runs.filter((r) => r.startsWith('claude')).sort()).toEqual(['claude --version']);
    const lim = await reg.limits();
    expect(lim.helpers.map((h) => h.id)).toEqual(['claude']);
    expect(lim.helpers[0].windows).toEqual([
      { kind: 'five_hour', group: '', used: 34, resets_at: claudeNumbers().windows[0].resets_at },
      { kind: 'seven_day', group: '', used: 12, resets_at: claudeNumbers().windows[1].resets_at },
      { kind: 'seven_day', group: 'Fable', used: 100, resets_at: claudeNumbers().windows[2].resets_at },
    ]);
    // the week of one family does not stop the review: 5 hours and the week are open
    expect(await reg.reviewCheck('claude')).toEqual({ id: 'claude', ok: true, version: '2.1.306' });
    // every read of Anthropic is told here as well, no request of its own
    const gets = claudeGets;
    // LimitsService's cache is its last read: a later get answers the same numbers
    claudeAnswer = { ...claudeNumbers(), windows: [{ kind: 'five_hour', used: 100, resets_at: new Date(now + 1800_000).toISOString() }] };
    for (const fn of claudeReaders) fn(claudeAnswer);
    expect(claudeGets).toBe(gets);
    expect((await reg.limits()).helpers[0].windows).toEqual([{ kind: 'five_hour', group: '', used: 100, resets_at: claudeAnswer.windows[0].resets_at }]);
    const pre = await reg.reviewCheck('claude');
    expect(pre).toMatchObject({ id: 'claude', ok: false });
    // `clock` adds «dd.mm» when the reset falls on another day: a run half an hour before midnight crosses it
    expect(pre.reason).toMatch(/^Claude: лимит до (\d{2}\.\d{2} )?\d{2}:\d{2}$/);
  });

  it('Claude: no login → no-login with the hint; the model and the level are its own choice (T-243)', async () => {
    claudeLogin = null;
    const reg = make();
    const info = await reg.connect('claude');
    expect(info.state).toBe('no-login');
    expect(info.problem).toMatch(/^не выполнен вход → .*claude.*\/login/);
    claudeLogin = { token: 'c', expiresAt: null, scopes: null };
    await reg.connect('claude');
    expect((await reg.patch('claude', { model: 'opus' })).model).toBe('opus');
    expect(settings().helpers.claude).toEqual({ enabled: true, model: 'opus' });
    expect((await reg.patch('claude', { model: null })).model).toBeNull();
    await expect(reg.patch('claude', { model: 'два слова' })).rejects.toBeInstanceOf(HelperRefusal);
    // T-243: its level — one of Claude Code's; Codex's — one of Codex's; null — the model's own
    expect((await reg.patch('claude', { effort: 'high' })).effort).toBe('high');
    expect(settings().helpers.claude).toEqual({ enabled: true, effort: 'high' });
    await expect(reg.patch('claude', { effort: 'ultra' })).rejects.toThrow(/глубина/);
    expect((await reg.patch('codex', { effort: 'ultra' })).effort).toBe('ultra');
    expect((await reg.patch('codex', { effort: null })).effort).toBeNull();
    expect((await reg.patch('claude', { effort: null })).effort).toBeNull();
    expect(settings().helpers.claude).toEqual({ enabled: true });
  });

  it('a main Codex: its limits and Claude\'s are listed though neither is connected; a main Claude — none', async () => {
    claudeAnswer = claudeNumbers();
    const reg = make();
    expect((await reg.limits()).helpers).toEqual([]);
    main = 'codex';
    const lim = await reg.limits();
    expect(lim.helpers.map((h) => h.id)).toEqual(['codex', 'claude']);
    expect(lim.helpers[0]).toMatchObject({ id: 'codex', windows: [{ kind: 'five_hour', used: 55 }, { kind: 'seven_day', used: 9 }] });
    // not connected for the second opinion: the rows stay «не подключён», the preflight runs nothing
    expect(reg.list().map((h) => [h.id, h.state])).toEqual([
      ['codex', 'off'],
      ['antigravity', 'off'],
      ['claude', 'off'],
    ]);
    expect(reg.defaultReviewAgents()).toEqual([]);
    // the main agent back to Claude: the list follows at once
    main = 'claude';
    reg.mainAgentChanged();
    expect(messages.filter((m) => m.type === 'helper-limits').at(-1)).toMatchObject({ limits: { helpers: [] } });
  });

  it('a main Antigravity (T-252, T-261): its limits and Claude\'s are listed though neither is connected', async () => {
    claudeAnswer = claudeNumbers();
    main = 'antigravity';
    const reg = make();
    const lim = await reg.limits();
    expect(lim.helpers.map((h) => h.id)).toEqual(['antigravity', 'claude']);
    expect(lim.helpers[0].windows.filter((w) => w.group === 'Gemini').map((w) => [w.kind, w.used])).toEqual([
      ['five_hour', 3],
      ['seven_day', 1],
    ]);
    expect(reg.list().map((h) => [h.id, h.state])).toEqual([
      ['codex', 'off'],
      ['antigravity', 'off'],
      ['claude', 'off'],
    ]);
    expect(reg.defaultReviewAgents()).toEqual([]);
    // back to a main Codex: Antigravity goes from the list, as before T-252
    main = 'codex';
    reg.mainAgentChanged();
    expect((await reg.limits()).helpers.map((h) => h.id)).toEqual(['codex', 'claude']);
  });

  it("Antigravity's numbers for its sleep: one read shared with the board's, every read told, `force` now", async () => {
    const reg = make();
    const told: Array<[number, string | null]> = [];
    const off = reg.onAgyLimits((l) => told.push([l.windows.find((w) => w.group === 'Gemini' && w.kind === 'five_hour')?.used ?? -1, l.fetched_at]));
    // not connected, not the main agent: still read — its sessions spend the quota
    const first = await reg.agyLimitsFor('ttl');
    expect(first).toMatchObject({ id: 'antigravity' });
    expect(first?.windows.find((w) => w.group === 'Gemini' && w.kind === 'five_hour')?.used).toBe(3);
    const reads = count(google.calls, 'retrieveUserQuotaSummary');
    expect(reads).toBe(1);
    expect(told).toHaveLength(1);
    // within the TTL: the kept numbers, no request
    await reg.agyLimitsFor('ttl');
    expect(count(google.calls, 'retrieveUserQuotaSummary')).toBe(1);
    // a turn failed on the quota: a read now
    google.answer = (method) =>
      method === 'loadCodeAssist'
        ? { status: 200, body: { currentTier: { id: 'standard-tier' }, cloudaicompanionProject: 'proj' } }
        : method === 'retrieveUserQuotaSummary'
          ? { status: 200, body: SUMMARY(0) }
          : { status: 200, body: { buckets: [] } };
    now += 1_000;
    const hit = await reg.agyLimitsFor('force');
    expect(hit?.windows.find((w) => w.group === 'Gemini' && w.kind === 'five_hour')?.used).toBe(100);
    expect(told.at(-1)?.[0]).toBe(100);
    off();
    await reg.agyLimitsFor('force');
    expect(told).toHaveLength(2);
  });

  it('no agy installed: nothing to read for the sleep', async () => {
    const reg = make({ missing: ['antigravity'] });
    expect(await reg.agyLimitsFor('force')).toBeNull();
    expect(google.calls).toEqual([]);
  });

  it('a main Codex without a login of Claude: no Claude beside it; Codex with no login still shows why', async () => {
    main = 'codex';
    claudeLogin = null;
    process.env.FAKE_CODEX_ACCOUNT = 'none';
    const reg = make();
    const lim = await reg.limits();
    expect(lim.helpers.map((h) => [h.id, h.problem])).toEqual([['codex', 'no-login']]);
  });

  it("the numbers of a Codex session's own app-server go to the main gauge when they are newer", async () => {
    main = 'codex';
    const reg = make();
    await reg.limits();
    const later = new Date(now + 60_000).toISOString();
    reg.noteCodexLimits({ windows: [{ kind: 'five_hour', used: 77, resets_at: later }], fetched_at: later });
    expect((await reg.limits()).helpers[0]).toMatchObject({ id: 'codex', windows: [{ kind: 'five_hour', used: 77 }], fetched_at: later });
    // an older read or a failed one changes nothing
    reg.noteCodexLimits({ windows: [{ kind: 'five_hour', used: 1, resets_at: later }], fetched_at: new Date(now - 60_000).toISOString() });
    reg.noteCodexLimits({ windows: [], fetched_at: null, problem: 'failed' });
    expect((await reg.limits()).helpers[0].windows[0].used).toBe(77);
  });

  it('T-261: wantedAgents lists Antigravity and Codex with Claude alongside them without connecting to review', async () => {
    claudeAnswer = claudeNumbers();
    let active: AgentKind[] = ['claude'];
    const reg = make({ wantedAgents: () => active });
    expect((await reg.limits()).helpers).toEqual([]);
    // Antigravity becomes active (launch rule, fixed header, or live session)
    active = ['claude', 'antigravity'];
    const ag = await reg.limits();
    expect(ag.helpers.map((h) => h.id)).toEqual(['antigravity', 'claude']);
    expect(ag.helpers[0].windows.some((w) => w.group === 'Gemini')).toBe(true);
    // Codex joins too: all three are reported
    active = ['claude', 'antigravity', 'codex'];
    const all = await reg.limits();
    expect(all.helpers.map((h) => h.id)).toEqual(['codex', 'antigravity', 'claude']);
    // onlyIfChanged skips unchanged sets, broadcasts when set shrinks back to Claude alone
    const before = messages.length;
    reg.mainAgentChanged(true);
    expect(messages.length).toBeGreaterThanOrEqual(before);
    const same = messages.length;
    reg.mainAgentChanged(true);
    expect(messages.length).toBe(same);
    active = ['claude'];
    reg.mainAgentChanged(true);
    expect(messages.filter((m) => m.type === 'helper-limits').at(-1)).toMatchObject({ limits: { helpers: [] } });
  });
});

describe('boards watching', () => {
  it('the poll reads the limits only while a board is open and a model connected', async () => {
    const reg = new HelperRegistry({
      log: () => undefined,
      broadcast: (m) => messages.push(m),
      settingsFile,
      autoStart: false,
      locate: async (id) => (id === 'codex' ? FAKE_CODEX : FAKE_AGY),
      ttlMs: 150,
    });
    registries.push(reg);
    reg.boardOpened();
    await new Promise((r) => setTimeout(r, 400));
    expect(calls()).toEqual([]); // nothing connected
    await reg.connect('codex');
    await waitFor(() => count(calls(), 'account/rateLimits/read') >= 1);
    const n = count(calls(), 'account/rateLimits/read');
    expect(await waitFor(() => count(calls(), 'account/rateLimits/read') > n, 3000)).toBe(true);
    reg.boardClosed();
    await new Promise((r) => setTimeout(r, 100));
    const m = count(calls(), 'account/rateLimits/read');
    await new Promise((r) => setTimeout(r, 500));
    expect(count(calls(), 'account/rateLimits/read')).toBe(m);
  });
});

describe('settings and routes', () => {
  it('writeHelperSettings keeps every other key', () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ link_model: 'opus', helpers: { codex: { enabled: true, extra: 'x' }, future: { a: 1 } } }));
    const s = writeHelperSettings('antigravity', { enabled: true, model: 'gemini-3.8-flash-high' }, settingsFile);
    expect(s).toEqual({ codex: { enabled: true, model: null, effort: null }, antigravity: { enabled: true, model: 'gemini-3.8-flash-high', effort: null }, claude: { enabled: false, model: null, effort: null } });
    expect(settings()).toEqual({ link_model: 'opus', helpers: { codex: { enabled: true, extra: 'x' }, future: { a: 1 }, antigravity: { enabled: true, model: 'gemini-3.8-flash-high' } } });
    writeHelperSettings('antigravity', { model: null }, settingsFile);
    expect(settings().helpers.antigravity).toEqual({ enabled: true });
    fs.writeFileSync(settingsFile, '{"helpers": [1, 2]}');
    writeHelperSettings('codex', { enabled: false }, settingsFile);
    expect(settings()).toEqual({ helpers: { codex: { enabled: false } } });
  });

  it('routes: unknown model id, wrong method, a login of Antigravity', async () => {
    const reg = make();
    const call = (method: string, p: string, body?: unknown) => helpersRoute(reg, { method, path: p, refresh: false, body, device: false });
    await expect(call('GET', '/api/helpers/gpt')).rejects.toMatchObject({ status: 404 });
    await expect(call('POST', '/api/helpers')).rejects.toMatchObject({ status: 405 });
    await expect(call('POST', '/api/helpers/antigravity/login')).rejects.toMatchObject({ status: 400 });
    await expect(call('PATCH', '/api/helpers/codex', [1])).rejects.toMatchObject({ status: 400 });
    await expect(call('PATCH', '/api/helpers/antigravity', { model: 'x y' })).rejects.toMatchObject({ status: 400 });
    expect((await call('GET', '/api/helpers')).body).toMatchObject({ helpers: [{ id: 'codex' }, { id: 'antigravity' }, { id: 'claude' }] });
    expect((await call('GET', '/api/helpers/limits')).body).toEqual({ helpers: [] });
  });

  it('clock: today as ЧЧ:ММ, another day with the date', () => {
    const t = new Date(2026, 9, 26, 14, 30).getTime();
    expect(clock(new Date(2026, 9, 26, 19, 5).toISOString(), t)).toBe('19:05');
    expect(clock(new Date(2026, 9, 28, 9, 0).toISOString(), t)).toBe('28.10 09:00');
  });
});
