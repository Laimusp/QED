import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pidAlive } from '../proc.js';
import { CodexRpcError, CodexServer, parseCodexAccount, parseCodexLimits } from './codex.js';

const FAKE = path.resolve('fixtures/helpers/fake-codex.mjs');

/** `account/rateLimits/read` of Codex 0.154, 26.10 (live, plan plus). */
const LIVE_LIMITS = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 57, windowDurationMins: 300, resetsAt: 1792969233 },
    secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1793556033 },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType: 'plus',
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      primary: { usedPercent: 57, windowDurationMins: 300, resetsAt: 1792969233 },
      secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1793556033 },
      planType: 'plus',
      rateLimitReachedType: null,
    },
  },
  rateLimitResetCredits: { availableCount: 2, credits: null },
};

describe('answers of Codex', () => {
  it('account/read', () => {
    expect(parseCodexAccount({ account: null, requiresOpenaiAuth: true })).toEqual({ kind: 'none' });
    expect(parseCodexAccount({ account: { type: 'chatgpt', email: 'a@b.c', planType: 'plus' } })).toEqual({ kind: 'chatgpt', plan: 'plus', email: 'a@b.c' });
    expect(parseCodexAccount({ account: { type: 'chatgpt', email: null, planType: 'unknown' } })).toEqual({ kind: 'chatgpt', plan: '', email: '' });
    expect(parseCodexAccount({ account: { type: 'apiKey' } })).toEqual({ kind: 'api-key' });
    expect(parseCodexAccount({ account: { type: 'amazonBedrock' } })).toEqual({ kind: 'api-key' });
    expect(parseCodexAccount({ account: { type: 'something-new' } })).toBeNull();
    expect(parseCodexAccount({})).toBeNull();
    expect(parseCodexAccount(null)).toBeNull();
  });

  it('account/rateLimits/read of 26.10', () => {
    expect(parseCodexLimits(LIVE_LIMITS)).toEqual({
      windows: [
        { kind: 'five_hour', group: '', used: 57, resets_at: new Date(Math.round(1792969233 / 60) * 60_000).toISOString() },
        { kind: 'seven_day', group: '', used: 9, resets_at: new Date(Math.round(1793556033 / 60) * 60_000).toISOString() },
      ],
      plan: 'plus',
      reached: false,
    });
  });

  it('windows by length, by position without it; used up; empty', () => {
    const r = parseCodexLimits({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 120, windowDurationMins: null, resetsAt: null }, secondary: null, rateLimitReachedType: null } });
    expect(r).toEqual({ windows: [{ kind: 'five_hour', group: '', used: 100, resets_at: null }], plan: '', reached: true });
    expect(parseCodexLimits({ rateLimits: { primary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1 } } })?.windows[0].kind).toBe('seven_day');
    expect(parseCodexLimits({ rateLimits: { primary: null, secondary: null } })).toBeNull();
    expect(parseCodexLimits('x')).toBeNull();
  });
});

describe('CodexServer over the fake app-server', () => {
  let dir: string;
  let server: CodexServer | null = null;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-'));
    process.env.QED_CODEX_BIN = FAKE;
    process.env.FAKE_CODEX_DIR = dir;
  });
  afterEach(() => {
    server?.close(true);
    server = null;
    delete process.env.QED_CODEX_BIN;
    delete process.env.FAKE_CODEX_DIR;
    delete process.env.FAKE_CODEX_ASK;
  });
  const pids = () => fs.readdirSync(dir).filter((f) => f.startsWith('pid-'));
  const calls = () => (fs.existsSync(path.join(dir, 'calls.log')) ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n') : []);
  const until = async (ok: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    return ok();
  };

  it('initialize, initialized, then the requests over one process', async () => {
    server = new CodexServer({ version: '1.2.3' });
    const a = await server.request('account/read', { refreshToken: false });
    expect(parseCodexAccount(a)).toMatchObject({ kind: 'chatgpt', plan: 'plus' });
    await server.request('account/rateLimits/read', {});
    expect(calls()).toEqual(['initialize', 'notification initialized', 'account/read', 'account/rateLimits/read']);
    expect(pids()).toHaveLength(1);
  });

  it('an error answer rejects with its text; a request of the server is answered', async () => {
    process.env.FAKE_CODEX_ASK = '1';
    server = new CodexServer();
    await expect(server.request('no/such')).rejects.toBeInstanceOf(CodexRpcError);
    await expect(server.request('no/such')).rejects.toThrow(/unknown variant/);
    expect(server.running()).toBe(true);
  });

  it('closes after the idle time, starts again on the next request', async () => {
    server = new CodexServer({ idleMs: 100 });
    await server.request('account/read', {});
    const pid = server.pid();
    expect(await until(() => !server!.running())).toBe(true);
    expect(await until(() => !pidAlive(pid))).toBe(true);
    await server.request('account/read', {});
    expect(server.pid()).not.toBe(pid);
  });

  it('a hold keeps it open past the idle time', async () => {
    server = new CodexServer({ idleMs: 50 });
    await server.request('account/read', {});
    server.hold(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(server.running()).toBe(true);
    server.hold(false);
    expect(await until(() => !server!.running())).toBe(true);
  });

  it('close(final): the process exits, no restart, a request is refused', async () => {
    server = new CodexServer();
    await server.request('account/read', {});
    const pid = server.pid();
    server.close(true);
    expect(server.running()).toBe(false);
    expect(await until(() => !pidAlive(pid) && pids().length === 0)).toBe(true);
    await expect(server.request('account/read', {})).rejects.toThrow(/останавливается/);
  });

  it('a program that does not start: the request fails, nothing hangs', async () => {
    process.env.QED_CODEX_BIN = path.join(dir, 'missing.mjs');
    server = new CodexServer({ startTimeoutMs: 3000 });
    await expect(server.request('account/read', {})).rejects.toThrow();
    expect(server.running()).toBe(false);
  });
});
