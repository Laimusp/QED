import { fakeProxy } from '../voice/_fakes.test.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CRED_SCRIPT,
  agyEnv,
  agyUserAgent,
  fallbackModel,
  fetchAgyQuota,
  groupName,
  modelGroups,
  modelLine,
  modelVersion,
  parseAgyModels,
  parseAgyQuota,
  parseCredOutput,
  parseExpiry,
  planOf,
  rankModels,
  strongestModel,
  unsupportedLocation,
} from './agy.js';

/** `agy models` of agy 1.4.7, 26.10 (stdout; «Fetching available models...» went to stderr). */
const MODELS_OUT = [
  'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
  'gemini-4-argon-high\tGemini 4 Argon (High)',
  'gemini-4-argon-low\tGemini 4 Argon (Low)',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  '',
].join('\r\n');

/** retrieveUserQuotaSummary of 26.10 (the descriptions cut). */
const SUMMARY = {
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-11-01T13:42:27Z', remainingFraction: 0.992133 },
        { bucketId: 'gemini-5h', window: '5h', resetTime: '2026-10-26T01:28:18Z', remainingFraction: 0.96892565 },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-01T21:37:10Z', remainingFraction: 1 },
        { bucketId: '3p-5h', window: '5h', resetTime: '2026-10-26T02:37:10Z', remainingFraction: 1 },
      ],
    },
    { displayName: 'Gemini 4 Argon', buckets: [{ bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', resetTime: '2026-11-01T21:37:30Z', remainingFraction: 1 }] },
  ],
};

describe('the record of the Credential Manager', () => {
  it('the script is ASCII (PowerShell 5.1 reads it as ANSI) and names the record', () => {
    expect(/^[\x00-\x7f]*$/.test(CRED_SCRIPT)).toBe(true);
    expect(CRED_SCRIPT).toContain("Read('gemini:antigravity')");
    expect(CRED_SCRIPT).not.toContain('refresh_token =');
  });

  it('reads the line of the script', () => {
    expect(parseCredOutput('{"none":true}\r\n')).toBe('none');
    expect(parseCredOutput('')).toBeNull();
    expect(parseCredOutput('garbage')).toBeNull();
    expect(parseCredOutput('{"auth":"consumer","access_token":"","expiry":"","email":""}')).toBe('none');
    const c = parseCredOutput('noise\r\n{"auth":"consumer","access_token":"ya29.x","expiry":"2026-10-26T01:29:51.1146215+03:00","email":"a@b.c"}\r\n');
    expect(c).toEqual({ token: 'ya29.x', auth: 'consumer', email: 'a@b.c', expiresAt: Date.parse('2026-10-26T01:29:51.114+03:00') });
  });

  it('the expiry with nine digits of a second (Go) and without', () => {
    expect(parseExpiry('2026-10-26T01:29:51.123456789+03:00')).toBe(Date.parse('2026-10-26T01:29:51.123+03:00'));
    expect(parseExpiry('2026-10-25T22:29:51Z')).toBe(Date.parse('2026-10-25T22:29:51Z'));
    expect(parseExpiry('26.10.2026 1:29:51')).toBeNull();
    expect(parseExpiry(undefined)).toBeNull();
  });
});

describe('agy updates itself only outside QED (T-114, T-250)', () => {
  it('every env of an agy run of QED says so to agy: AGY_CLI_DISABLE_AUTO_UPDATE=true, the profile its home', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-env-'));
    try {
      const env = agyEnv({ QED_HOME: home, CLOUD_CODE_URL: 'http://127.0.0.1:9999' });
      expect(env.USERPROFILE).toBe(path.join(home, 'agy-profile'));
      expect(env.HOME).toBe(env.USERPROFILE);
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
      expect(env.CLOUD_CODE_URL).toBe('http://127.0.0.1:9999');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('agy models', () => {
  it('names in the order of agy, headers and repeats dropped', () => {
    const list = parseAgyModels(`Available models:\n\x1b[1m* gemini-3.8-flash-high\x1b[0m (default)\n${MODELS_OUT}\n1. gemini-3.8-flash-high\n`);
    expect(list[0]).toBe('gemini-3.8-flash-high');
    expect(list).toContain('gpt-oss-120b-medium');
    expect(list).not.toContain('Available');
    expect(new Set(list).size).toBe(list.length);
    expect(parseAgyModels('')).toEqual([]);
    expect(parseAgyModels('Error: not logged in')).toEqual([]);
  });

  it('the strongest: Gemini, then the class, the version, the effort', () => {
    const list = parseAgyModels(MODELS_OUT);
    expect(strongestModel(list)).toBe('gemini-4-argon-high');
    expect(rankModels(list).slice(0, 4)).toEqual(['gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-4-argon-low', 'gemini-3.8-flash-high']);
    expect(strongestModel(['gemini-3.8-flash-high', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low'])).toBe('gemini-3.1-pro-high');
    expect(strongestModel(['gemini-2.5-flash-lite', 'gemini-2.5-flash'])).toBe('gemini-2.5-flash');
    expect(strongestModel(['claude-opus-5-5-high', 'gpt-oss-120b-medium'])).toBe('claude-opus-5-5-high');
    expect(strongestModel([])).toBeNull();
  });

  it('the fallback when Google has no capacity: the strongest Gemini of another line with quota left (T-218)', () => {
    // agy 1.5.5, 12.11.2026
    const ranked = rankModels(['gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'claude-opus-5-5-high']);
    expect(modelLine('gemini-3.8-flash-high')).toBe('gemini-3.8-flash');
    expect(modelLine('gemini-4-hydrogen-xhigh')).toBe('gemini-4-hydrogen');
    expect(modelLine('gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(fallbackModel('gemini-3.8-flash-high', ranked)).toBe('gemini-4-argon-high');
    // the same model at another effort is the same capacity
    expect(fallbackModel('gemini-4-argon-high', ranked)).toBe('gemini-4-hydrogen-high');
    expect(fallbackModel('gemini-4-argon-high', ranked, (m) => !m.includes('hydrogen'))).toBe('gemini-3.8-flash-high');
    // Claude and GPT through agy are never the fallback
    expect(fallbackModel('gemini-3.8-flash-high', ['gemini-3.8-flash-low', 'claude-opus-5-5-high'])).toBeNull();
  });

  it('agy 1.5.14 (22.11): Neon first in agy order, orchestrators below Flash, the level kept by the fallback (T-251)', () => {
    const list = ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium', 'claude-opus-5-5-high'];
    const ranked = rankModels(list);
    expect(ranked.slice(0, 6)).toEqual(['gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low']);
    expect(ranked.slice(6)).toEqual(['gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium']);
    expect(modelVersion('claude-opus-5-5-high')).toEqual([5, 5]);
    expect(modelVersion('gpt-oss-120b-medium')).toEqual([]);
    expect(modelVersion('gemini-3.8-flash')).toEqual([3, 8]);
    // a low level chosen for speed stays low in the other line; one the line lacks — the nearest below
    expect(fallbackModel('gemini-4-neon-low', ranked)).toBe('gemini-4-carbon-low');
    expect(fallbackModel('gemini-4-neon-xhigh', ranked)).toBe('gemini-4-carbon-high');
    expect(fallbackModel('gemini-4-neon-low', ranked, (m) => m !== 'gemini-4-carbon-low')).toBe('gemini-4-carbon-high');
    expect(fallbackModel('gemini-pro-orchestrator', ranked)).toBe('gemini-4-neon-xhigh');
  });

  it('the groups a model spends', () => {
    const groups = ['Gemini', 'Gemini 4 Argon', 'Claude и GPT'];
    expect(modelGroups('gemini-4-argon-high', groups)).toEqual(['Gemini 4 Argon']);
    expect(modelGroups('gemini-3.8-flash-high', groups)).toEqual(['Gemini']);
    expect(modelGroups('claude-opus-5-5-high', groups)).toEqual(['Claude и GPT']);
    expect(modelGroups('mystery-1', groups)).toEqual([]);
  });
});

describe('Google quota answers', () => {
  it('group names', () => {
    expect(groupName('Gemini Models')).toBe('Gemini');
    expect(groupName('Claude and GPT models')).toBe('Claude и GPT');
    expect(groupName('Gemini 4 Argon')).toBe('Gemini 4 Argon');
  });

  it('the summary of 26.10 → Gemini, Argon, Claude и GPT', () => {
    expect(parseAgyQuota(SUMMARY, null)).toEqual([
      { kind: 'five_hour', group: 'Gemini', used: 3, resets_at: '2026-10-26T01:28:00.000Z' },
      { kind: 'seven_day', group: 'Gemini', used: 1, resets_at: '2026-11-01T13:42:00.000Z' },
      { kind: 'seven_day', group: 'Gemini 4 Argon', used: 0, resets_at: '2026-11-01T21:38:00.000Z' },
      { kind: 'five_hour', group: 'Claude и GPT', used: 0, resets_at: '2026-10-26T02:37:00.000Z' },
      { kind: 'seven_day', group: 'Claude и GPT', used: 0, resets_at: '2026-11-01T21:37:00.000Z' },
    ]);
  });

  it('per model when the summary is missing: the worst of a family; no fraction — nothing left', () => {
    const perModel = {
      buckets: [
        { modelId: 'chat_20706', remainingFraction: 1 },
        { modelId: 'gemini-2.5-flash', remainingFraction: 0.9, resetTime: '2026-10-26T01:28:18Z' },
        { modelId: 'gemini-2.5-pro', resetTime: '2026-10-26T01:28:18Z' },
        { modelId: 'claude-opus-5-5-high', remainingFraction: 1, resetTime: '2026-10-26T02:37:31Z' },
      ],
    };
    const w = parseAgyQuota(null, perModel);
    expect(w).toEqual([
      { kind: 'five_hour', group: 'Gemini', used: 100, resets_at: '2026-10-26T01:28:00.000Z' },
      { kind: 'five_hour', group: 'Claude и GPT', used: 0, resets_at: '2026-10-26T02:38:00.000Z' },
    ]);
    // the summary wins where it tells the window
    expect(parseAgyQuota(SUMMARY, perModel).find((x) => x.group === 'Gemini' && x.kind === 'five_hour')?.used).toBe(3);
    expect(parseAgyQuota({ groups: 'x' }, { buckets: [null, 5] })).toEqual([]);
  });

  it('plan and the country', () => {
    expect(planOf({ currentTier: { id: 'standard-tier' } })).toBe('standard-tier');
    expect(planOf({ currentTier: { id: 'free-tier' }, paidTier: { id: 'g1-pro-tier' } })).toBe('g1-pro-tier');
    expect(planOf({ currentTier: { id: 'standard-tier', name: 'Antigravity' }, paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } })).toBe('Google AI Pro');
    expect(planOf(null)).toBe('');
    expect(unsupportedLocation({ ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_LOCATION', tierId: 'free-tier' }] })).toBe(true);
    expect(unsupportedLocation({ currentTier: { id: 'standard-tier' } })).toBe(false);
  });

  it('the User-Agent names QED first and Antigravity after it', () => {
    expect(agyUserAgent('1.4.7')).toMatch(/^qed(\/[\w.+-]+)? antigravity\/cli\/1\.4\.7$/);
    expect(agyUserAgent('')).toMatch(/^qed(\/[\w.+-]+)? antigravity\/cli$/);
    expect(agyUserAgent('1 2; x')).toMatch(/ antigravity\/cli$/);
  });
});

describe('fetchAgyQuota against a fake Google', () => {
  let server: http.Server | null = null;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = null;
  });

  type Handler = (method: string, body: Record<string, unknown>, req: http.IncomingMessage) => { status: number; body?: unknown; headers?: Record<string, string> };
  async function google(h: Handler): Promise<{ url: string; calls: string[]; uas: string[] }> {
    const calls: string[] = [];
    const uas: string[] = [];
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => {
        const method = (req.url ?? '').replace('/v1internal:', '');
        calls.push(method);
        uas.push(String(req.headers['user-agent']));
        const r = h(method, data ? JSON.parse(data) : {}, req);
        res.writeHead(r.status, { 'Content-Type': 'application/json', ...(r.headers ?? {}) });
        res.end(r.body === undefined ? '' : JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, calls, uas };
  }

  it('200: plan, project, both reads at once, the token as Bearer', async () => {
    const g = await google((method, body, req) => {
      expect(req.headers.authorization).toBe('Bearer tok');
      if (method === 'loadCodeAssist') {
        expect(body).toEqual({ metadata: { ideType: 'ANTIGRAVITY' } });
        return { status: 200, body: { currentTier: { id: 'standard-tier' }, cloudaicompanionProject: 'proj-1', ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_LOCATION' }] } };
      }
      expect(body).toEqual({ project: 'proj-1' });
      return { status: 200, body: method === 'retrieveUserQuotaSummary' ? SUMMARY : { buckets: [] } };
    });
    const out = await fetchAgyQuota('tok', { baseUrl: g.url, agyVersion: '1.4.7' });
    expect(out).toMatchObject({ plan: 'standard-tier', blockedCountry: true });
    expect('windows' in out && out.windows.length).toBe(5);
    expect(g.calls.sort()).toEqual(['loadCodeAssist', 'retrieveUserQuota', 'retrieveUserQuotaSummary']);
    expect(g.uas.every((u) => / antigravity\/cli\/1\.4\.7$/.test(u))).toBe(true);
  });

  it('401 → stale-login with the token marked; 429 → the wait of Retry-After', async () => {
    let status = 401;
    const g = await google(() => ({ status, body: { error: { code: status } }, headers: status === 429 ? { 'Retry-After': '120' } : {} }));
    expect(await fetchAgyQuota('tok', { baseUrl: g.url })).toEqual({ problem: 'stale-login', badToken: true });
    status = 429;
    const out = await fetchAgyQuota('tok', { baseUrl: g.url, now: () => 1_000_000 });
    expect(out).toEqual({ problem: 'rate-limited', retryAt: 1_000_000 + 120_000 });
  });

  it('403 of the country → blocked; 403 of a licence → failed; no project → failed', async () => {
    let mode = 'country';
    const g = await google((method) => {
      if (method === 'loadCodeAssist') return mode === 'noproject' ? { status: 200, body: { currentTier: { id: 'free-tier' } } } : { status: 200, body: { cloudaicompanionProject: 'p' } };
      if (mode === 'country') return { status: 403, body: { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'UNSUPPORTED_LOCATION' }] } } };
      return { status: 403, body: { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SUBSCRIPTION_REQUIRED' }] } } };
    });
    expect(await fetchAgyQuota('tok', { baseUrl: g.url })).toMatchObject({ problem: 'blocked', blockedCountry: true });
    mode = 'licence';
    expect(await fetchAgyQuota('tok', { baseUrl: g.url })).toMatchObject({ problem: 'failed', blockedCountry: false });
    mode = 'noproject';
    expect(await fetchAgyQuota('tok', { baseUrl: g.url })).toMatchObject({ problem: 'failed' });
  });

  it('one quota read failing is enough when the other answers', async () => {
    const g = await google((method) => {
      if (method === 'loadCodeAssist') return { status: 200, body: { cloudaicompanionProject: 'p' } };
      if (method === 'retrieveUserQuotaSummary') return { status: 500, body: {} };
      return { status: 200, body: { buckets: [{ modelId: 'gemini-3-flash', remainingFraction: 0.5, resetTime: '2026-10-26T01:28:18Z' }] } };
    });
    const out = await fetchAgyQuota('tok', { baseUrl: g.url });
    expect('windows' in out && out.windows).toEqual([{ kind: 'five_hour', group: 'Gemini', used: 50, resets_at: '2026-10-26T01:28:00.000Z' }]);
  });

  it('applies the shared route to all quota requests and stops when the mandatory proxy fails', async () => {
    const g = await google((method) => (method === 'loadCodeAssist' ? { status: 200, body: { cloudaicompanionProject: 'p' } } : { status: 200, body: method === 'retrieveUserQuotaSummary' ? SUMMARY : { buckets: [] } }));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-quota-'));
    const settingsFile = path.join(home, 'settings.json');
    const proxy = await fakeProxy('http');
    try {
      const set = (port: number) => fs.writeFileSync(settingsFile, JSON.stringify({ network: { mode: 'strict-proxy', proxy: `http://127.0.0.1:${port}` } }));
      set(proxy.port);
      const opts = { settingsFile, baseUrl: g.url };
      expect(await fetchAgyQuota('tok', opts)).toHaveProperty('windows');
      expect(proxy.tunnels).toHaveLength(3);
      set(1);
      expect(await fetchAgyQuota('tok', opts)).toEqual({ problem: 'offline' });
      expect(g.calls).toHaveLength(3);
      // Split mode: Antigravity configured direct bypasses proxy even when global mode is strict-proxy
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({
          network: {
            mode: 'strict-proxy',
            scope: 'split',
            proxy: 'http://127.0.0.1:1',
            agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
          },
        }),
      );
      expect(await fetchAgyQuota('tok', opts)).toHaveProperty('windows');
      expect(g.calls).toHaveLength(6);
      expect(proxy.tunnels).toHaveLength(3);
      // Split mode: Antigravity configured proxy uses proxy even when global services mode is direct
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({
          network: {
            mode: 'direct',
            scope: 'split',
            proxy: `http://127.0.0.1:${proxy.port}`,
            agents: { claude: 'direct', codex: 'direct', antigravity: 'proxy' },
          },
        }),
      );
      expect(await fetchAgyQuota('tok', opts)).toHaveProperty('windows');
      expect(proxy.tunnels).toHaveLength(6);
    } finally {
      await proxy.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('never retries a configured Cloud Code address directly against Google', async () => {
    const asked: string[] = [];
    const offline = (async (url: string | URL | Request) => {
      asked.push(String(url));
      throw new Error('offline');
    }) as typeof fetch;
    const old = process.env.CLOUD_CODE_URL;
    process.env.CLOUD_CODE_URL = 'https://proxy.invalid/';
    try {
      expect(await fetchAgyQuota('tok', { fetch: offline })).toEqual({ problem: 'offline' });
      expect(asked).toEqual(['https://proxy.invalid/v1internal:loadCodeAssist']);
    } finally {
      if (old === undefined) delete process.env.CLOUD_CODE_URL;
      else process.env.CLOUD_CODE_URL = old;
    }
    asked.length = 0;
    const refuse = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response('{}', { status: 401 });
    }) as typeof fetch;
    expect(await fetchAgyQuota('tok', { fetch: refuse, baseUrl: 'http://proxy.invalid' })).toEqual({ problem: 'stale-login', badToken: true });
    expect(asked).toEqual(['http://proxy.invalid/v1internal:loadCodeAssist']);
  });

  it('no answer → offline; a stalled one is cut by the time limit', async () => {
    expect(await fetchAgyQuota('tok', { baseUrl: 'http://127.0.0.1:9' })).toEqual({ problem: 'offline' });
    server = http.createServer(() => {
      /* never answers */
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await fetchAgyQuota('tok', { baseUrl: url, timeoutMs: 200 })).toEqual({ problem: 'offline' });
    server.closeAllConnections();
  });
});
