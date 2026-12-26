import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { AppState, HelperInfo, HelperLimitsResponse, HelpersResponse, ServerMessage } from '../../shared/api.js';
import { pidAlive } from '../proc.js';
import { startServer, type RunningServer } from '../serve.js';

const FAKE_CODEX = path.resolve('fixtures/helpers/fake-codex.mjs');
const FAKE_AGY = path.resolve('fixtures/helpers/fake-agy.mjs');

describe('/api/helpers through the real HTTP and WS layers', () => {
  let dir: string;
  let srv: RunningServer | null = null;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-helpers-http-'));
    process.env.QED_CODEX_BIN = FAKE_CODEX;
    process.env.QED_AGY_BIN = FAKE_AGY;
    // T-241 / T-395: Claude is a review model too — its fake, never the real `claude`
    process.env.QED_CLAUDE_BIN = path.resolve('fixtures/fake-claude.mjs');
    process.env.FAKE_CODEX_DIR = dir;
    process.env.QED_HOME = path.join(dir, 'home');
    srv = await startServer({ root: null, port: 0, staticDir: null, watch: false, recentFile: path.join(dir, 'recent.json'), settingsFile: path.join(dir, 'settings.json'), log: () => undefined, remote: false });
  });
  afterEach(async () => {
    await srv?.close();
    srv = null;
    for (const k of ['QED_CODEX_BIN', 'QED_AGY_BIN', 'QED_CLAUDE_BIN', 'FAKE_CODEX_DIR', 'QED_HOME']) delete process.env[k];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = async <T>(method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${srv!.url}${p}`, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };

  it('state, the rows, connect, limits, a refusal — and the messages over WS', async () => {
    const ws = new WebSocket(`${srv!.url.replace('http', 'ws')}/ws`);
    const msgs: ServerMessage[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => ws.once('open', r));

    const state = await api<AppState>('GET', '/api/state');
    expect(state.body.helpers?.map((h) => h.state)).toEqual(['off', 'off', 'off']);
    expect(fs.existsSync(path.join(dir, 'calls.log'))).toBe(false); // nothing started for the state

    const rows = await api<HelpersResponse>('GET', '/api/helpers');
    expect(rows.status).toBe(200);
    expect(rows.body.helpers.map((h) => [h.id, h.state, h.version])).toEqual([
      ['codex', 'off', '9.9.9'],
      ['antigravity', 'off', '1.4.7'],
      ['claude', 'off', '2.1.306'],
    ]);

    // T-395: ?check=1 checks installed logins without flipping `enabled`
    const checked = await api<HelpersResponse>('GET', '/api/helpers?check=1');
    expect(checked.status).toBe(200);
    expect(checked.body.helpers.every((h) => !h.enabled)).toBe(true);

    const c = await api<HelperInfo>('POST', '/api/helpers/codex/connect');
    expect(c.body).toMatchObject({ id: 'codex', state: 'ready', enabled: true, plan: 'plus' });

    const lim = await api<HelperLimitsResponse>('GET', '/api/helpers/limits?refresh=1');
    expect(lim.body.helpers.map((h) => h.id)).toEqual(['codex']);

    // T-243: Codex in the second opinion takes a model of its own list; a name of two words is refused
    const bad = await api<{ error: string }>('PATCH', '/api/helpers/codex', { model: 'gpt 5' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/одним словом/);
    const level = await api<{ error: string }>('PATCH', '/api/helpers/codex', { effort: 'deepest' });
    expect(level.status).toBe(400);
    expect(level.body.error).toMatch(/глубина/);
    const nf = await api<{ error: string }>('POST', '/api/helpers/nope/connect');
    expect(nf.status).toBe(404);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !msgs.some((m) => m.type === 'helper-limits')) await new Promise((r) => setTimeout(r, 20));
    expect(msgs.some((m) => m.type === 'helpers' && m.helpers[0].state === 'ready')).toBe(true);
    expect(msgs.some((m) => m.type === 'helper-limits' && m.limits.helpers[0]?.id === 'codex')).toBe(true);
    ws.close();

    // the server's stop closes Codex's app-server
    const pid = srv!.app.helpers.codex.pid();
    expect(pidAlive(pid)).toBe(true);
    await srv!.close();
    srv = null;
    const end = Date.now() + 5000;
    while (pidAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(pidAlive(pid)).toBe(false);
  });
});
