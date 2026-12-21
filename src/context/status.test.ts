/**
 * `qed hook status` — the command of `statusLine` in the settings of the board's sessions (T-273): parses Claude Code's
 * `rate_limits` JSON on stdin, throttles redundant POSTs per session, posts to `POST /hook/limits`, prints nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { selfCommand } from '../shared/self.js';
import { STATUS_THROTTLE_MS, runStatus, statusIngest } from './status.js';

const SID = 'dddddddd-0000-4000-8000-000000500072';
const PTY = '9e9e9e9e-0000-4000-8000-000000000273';
const RESET_5H_SEC = Math.floor(Date.parse('2026-11-23T21:10:00Z') / 1000);
const RESET_7D_SEC = Math.floor(Date.parse('2026-11-28T10:00:00Z') / 1000);
const RESET_5H_ISO = '2026-11-23T21:10:00.000Z';
const RESET_7D_ISO = '2026-11-28T10:00:00.000Z';

const sample = (five: number, week = 41.2, reset5h: number | string | null = RESET_5H_SEC) =>
  JSON.stringify({
    session_id: SID,
    rate_limits: {
      five_hour: { used_percentage: five, resets_at: reset5h },
      seven_day: { used_percentage: week, resets_at: RESET_7D_SEC },
    },
  });

for (const k of Object.keys(process.env)) if (k.startsWith('QED_')) delete process.env[k];

async function withServer(fn: (port: number) => Promise<void>): Promise<Array<{ url: string; body: unknown }>> {
  const got: Array<{ url: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ url: req.url ?? '', body: JSON.parse(b) });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn((server.address() as net.AddressInfo).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  return got;
}

describe('statusIngest: Claude Code statusLine JSON → LiveLimitsIngest', () => {
  it('parses five_hour and seven_day (unix seconds, ms, ISO strings, minute rounding, BOM)', () => {
    expect(statusIngest(sample(64.3), { QED_SESSION: PTY })).toEqual({
      session_id: SID,
      qed_session: PTY,
      windows: [
        { kind: 'five_hour', used: 64.3, resets_at: RESET_5H_ISO },
        { kind: 'seven_day', used: 41.2, resets_at: RESET_7D_ISO },
      ],
    });
    // unix seconds 20 s past the minute round to the minute (matches LimitsService)
    expect(statusIngest('\u{FEFF}' + sample(70, 20, RESET_5H_SEC + 20), {})?.windows[0].resets_at).toBe(RESET_5H_ISO);
    // unix milliseconds & ISO strings work too
    expect(statusIngest(sample(70, 20, Date.parse(RESET_5H_ISO) + 12_000), {})?.windows[0].resets_at).toBe(RESET_5H_ISO);
    expect(statusIngest(sample(70, 20, '2026-11-23T21:09:59.6Z'), {})?.windows[0].resets_at).toBe(RESET_5H_ISO);
  });

  it('returns null when rate_limits is absent, empty, malformed, or QED_HOOK_SKIP=1', () => {
    for (const s of ['', 'bad', '[]', '{}', JSON.stringify({ session_id: SID }), JSON.stringify({ rate_limits: {} })]) {
      expect(statusIngest(s, { QED_SESSION: PTY }), s).toBeNull();
    }
    expect(statusIngest(sample(50), { QED_HOOK_SKIP: '1', QED_SESSION: PTY })).toBeNull();
  });
});

describe('runStatus: throttle redundant POSTs', () => {
  let cacheDir: string;
  beforeAll(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-status-test-'));
  });
  afterAll(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  it('skips <0.5 % changes within 5 s below 90 %, sends >=0.5 %, >=5 s, reset change, or any change at >=90 %', async () => {
    let now = Date.parse('2026-11-23T19:00:00Z');
    const got = await withServer(async (port) => {
      const env = { QED_PORT: String(port), QED_SESSION: PTY, QED_STATUS_CACHE_DIR: cacheDir };
      // 1st call posts
      expect(await runStatus(sample(50.0, 20.0), env, now)).toBe(true);
      // +1 s, +0.2 % below 90 % → skipped
      now += 1_000;
      expect(await runStatus(sample(50.2, 20.0), env, now)).toBe(false);
      // +1 s, +0.5 % below 90 % → sent
      now += 1_000;
      expect(await runStatus(sample(50.5, 20.0), env, now)).toBe(true);
      // +5 s, same numbers → sent (throttle expired)
      now += STATUS_THROTTLE_MS;
      expect(await runStatus(sample(50.5, 20.0), env, now)).toBe(true);
      // jump to 91.0 % → sent immediately
      now += 500;
      expect(await runStatus(sample(91.0, 20.0), env, now)).toBe(true);
      // +500 ms, identical at 91.0 % → skipped
      now += 500;
      expect(await runStatus(sample(91.0, 20.0), env, now)).toBe(false);
      // +500 ms, +0.1 % at >= 90 % → sent immediately (no 0.5 % threshold near cap!)
      now += 500;
      expect(await runStatus(sample(91.1, 20.0), env, now)).toBe(true);
      // +500 ms, window reset changed → sent immediately
      now += 500;
      expect(await runStatus(sample(0.1, 20.0, RESET_5H_SEC + 5 * 3600), env, now)).toBe(true);
    });
    expect(got.map((g) => g.url)).toEqual(Array(6).fill('/hook/limits'));
    expect(got.map((g) => (g.body as { windows: Array<{ used: number }> }).windows[0].used)).toEqual([50, 50.5, 50.5, 91, 91.1, 0.1]);
  });

  it('no QED_PORT or dead port: silent, returns false without throwing', async () => {
    await expect(runStatus(sample(50), { QED_STATUS_CACHE_DIR: cacheDir })).resolves.toBe(false);
    const dead = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    await expect(runStatus(sample(50), { QED_PORT: String(dead), QED_SESSION: 'dead-sess', QED_STATUS_CACHE_DIR: cacheDir })).resolves.toBe(false);
  });
});

describe('qed hook status via the real CLI', () => {
  it('prints nothing, posts to /hook/limits, and exits promptly', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-status-cli-'));
    try {
      let out = '';
      let err = '';
      let code: number | null = null;
      let ms = 0;
      const got = await withServer(async (port) => {
        const [cmd, ...pre] = selfCommand();
        const t0 = Date.now();
        const child = spawn(cmd, [...pre, 'hook', 'status'], {
          env: { ...process.env, QED_PORT: String(port), QED_SESSION: PTY, QED_STATUS_CACHE_DIR: cacheDir },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
        child.stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
        child.stdin.end(sample(94.6, 42.1));
        code = await new Promise<number | null>((r) => child.on('close', r));
        ms = Date.now() - t0;
      });
      console.log(`[timing] qed hook status via the CLI: ${ms} ms`);
      expect({ code, out, err }).toEqual({ code: 0, out: '', err: '' });
      expect(got).toEqual([
        {
          url: '/hook/limits',
          body: {
            session_id: SID,
            qed_session: PTY,
            windows: [
              { kind: 'five_hour', used: 94.6, resets_at: RESET_5H_ISO },
              { kind: 'seven_day', used: 42.1, resets_at: RESET_7D_ISO },
            ],
          },
        },
      ]);
      expect(ms).toBeLessThan(5000);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
