/**
 * T-259 end-to-end through the HTTP and WebSocket server:
 * - POST /api/sessions/:id/chat during Antigravity startup (text, images, series, Esc cancel, startup failure → 409);
 * - WS attach opens Antigravity TUI automatically without Enter;
 * - POST /api/sessions/:id/chat while TUI is open delivers seamlessly without 409 «закрой его (/exit)»;
 * - WS detach returns the conversation back to chat automatically.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { ROUTES, type SessionInfo } from '../../shared/api.js';
import { AgyDriver } from './driver.js';
import { AgyHost, hostTokenHash, type AgyHostSpec } from './host.js';
import { statusFile } from './launch.js';
import { startServer, type RunningServer } from '../serve.js';

const FAKE = path.resolve(__dirname, '../../../fixtures/helpers/fake-agy-acp.mjs');
const TINY_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('T-259: Antigravity message queue & seamless terminal through the server', () => {
  const dirs: string[] = [];
  const servers: RunningServer[] = [];
  const hosts: AgyHost[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const ws of sockets.splice(0)) {
      try {
        ws.close();
      } catch {
        /* closing */
      }
    }
    for (const s of servers.splice(0)) await s.close();
    const gone = hosts.splice(0).map((h) => {
      h.stop(0);
      return h.exited();
    });
    await Promise.all(gone);
    for (const d of dirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        /* a short-lived hook child on Windows may still release cwd */
      }
    }
  });

  async function boot(opts: { tuiMs?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t259-'));
    dirs.push(dir);
    process.env.FAKE_AGY_STATE = path.join(dir, 'state');
    const logFile = path.join(dir, 'fake.log');
    process.env.FAKE_AGY_LOG = logFile;
    const srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(dir, 'recent.json'),
      settingsFile: path.join(dir, 'settings.json'),
      imageDir: path.join(dir, 'images'),
      watch: false,
      log: () => undefined,
    });
    servers.push(srv);
    const spec: AgyHostSpec = {
      port: 0,
      token: 'd'.repeat(64),
      journal: path.join(dir, 'j.jsonl'),
      log: path.join(dir, 'agy.log'),
      cwd: dir,
      acp: { file: process.execPath, args: [FAKE, 'acp'] },
      tui: { file: process.execPath, args: [FAKE], env: { FAKE_AGY_TUI_MS: opts.tuiMs ?? '60000' } },
    };
    const host = new AgyHost(spec, { isTuiBusy: async () => false, tuiPollMs: 20 });
    hosts.push(host);
    void host.run();
    await until(() => host.port > 0);
    const agyPort = host.port;
    spec.port = agyPort;
    const id = 'agy-t259-1';
    const now = new Date().toISOString();
    const info: SessionInfo = {
      session_id: id,
      task: null,
      chat: true,
      state: 'starting',
      started: now,
      updated: now,
      cwd: dir,
      cols: 120,
      rows: 30,
      worktree: false,
      agent: 'antigravity',
    };
    srv.app.sessions.register(info, dir);
    // pretend pty is live so HTTP/WS handlers treat the session as live without spawning a real ConPTY
    const pty = srv.app.pty as unknown as { isLive: (s: string) => boolean; has: (s: string) => boolean; snapshot: (s: string) => Promise<null>; scrollback: (s: string) => Buffer };
    let live = true;
    pty.isLive = (s) => live && s === id;
    pty.has = (s) => live && s === id;
    pty.snapshot = async () => null;
    pty.scrollback = () => Buffer.alloc(0);
    const driver = srv.app.agents.get('antigravity') as AgyDriver;
    const session = driver.sessions.create(id, agyPort, { token: spec.token });
    const post = async (body: unknown) => {
      const r = await fetch(`${srv.url}${ROUTES.sessions}/${id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      return { status: r.status, body: text ? (JSON.parse(text) as { error?: string }) : null };
    };
    const received = () =>
      fs.existsSync(logFile)
        ? fs
            .readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];
    const prompts = () => received().filter((m) => m.method === 'session/prompt').map((m) => (m.params as { prompt: Array<{ type: string; text?: string }> }).prompt);
    const connectWs = async (): Promise<WebSocket> => {
      const ws = new WebSocket(`${srv.url.replace(/^http/, 'ws')}/ws`, { headers: { Origin: srv.url } });
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return ws;
    };
    return {
      srv,
      host,
      driver,
      session,
      id,
      dir,
      post,
      prompts,
      connectWs,
      killPty: () => {
        live = false;
        driver.ended(id);
      },
    };
  }

  it('queues text + image messages during startup and delivers them in order without 409', async () => {
    const t = await boot();
    // send 2 messages concurrently while Antigravity is still starting (first has an image, second is plain text)
    const r1 = t.post({ text: 'первое с картинкой', images: [TINY_PNG_B64] });
    const r2 = t.post({ text: 'второе по порядку' });
    // finish startup after requests have already queued
    await new Promise((r) => setTimeout(r, 80));
    await t.driver.sessions.start(t.id, { cwd: t.dir }, {});
    expect((await r1).status).toBe(204);
    expect((await r2).status).toBe(204);
    await until(() => t.prompts().length === 2);
    const [first, second] = t.prompts();
    expect(first).toEqual(expect.arrayContaining([{ type: 'text', text: 'первое с картинкой' }, expect.objectContaining({ type: 'image', mimeType: 'image/png' })]));
    expect(second).toEqual([{ type: 'text', text: 'второе по порядку' }]);
  });

  it('fails queued startup messages with 409 when the process exits before ready', async () => {
    const t = await boot();
    const r1 = t.post({ text: 'не успеет' });
    await until(() => t.session.hasPendingInput());
    t.killPty();
    const res = await r1;
    expect(res.status).toBe(409);
    expect(res.body?.error).toBeTruthy();
  });

  it('only stops the failed launch if it still owns the empty holder', async () => {
    const { srv, driver, dir, id } = await boot();
    const app = srv.app;
    vi.stubEnv('QED_AGY_ACP_BIN', FAKE);
    vi.stubEnv('USERPROFILE', dir);
    vi.stubEnv('HOME', dir);
    vi.spyOn(app.pty, 'spawn').mockReturnValue({ pid: 0 });
    const kill = vi.spyOn(app.pty, 'kill').mockReturnValue(true);
    const start = vi.spyOn(driver.sessions, 'start');
    let fail!: (e: Error) => void;
    start.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    const launch = () => driver.spawn(app, dir, { ...app.sessions.get(id)! }, { conversation: 'saved' }, 'чат');
    await launch();
    driver.sessions.create(id, 0, { token: 'e'.repeat(64) });
    fail(new Error('old'));
    await Promise.resolve();
    expect(kill).not.toHaveBeenCalled();
    start.mockRejectedValueOnce(new Error('offline'));
    await launch();
    expect(kill).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('cancels queued startup messages on Esc without delivering them', async () => {
    const t = await boot();
    const r1 = t.post({ text: 'отменить по Esc' });
    await until(() => t.session.hasPendingInput());
    const esc = await t.post({ key: 'esc' });
    expect(esc.status).toBe(204);
    const res = await r1;
    expect(res.status).toBe(409);
    expect(res.body?.error).toMatch(/отменена/);
    await t.driver.sessions.start(t.id, { cwd: t.dir }, {});
    await new Promise((r) => setTimeout(r, 120));
    expect(t.prompts()).toEqual([]);
  });

  it('WS attach opens TUI without Enter, chat POST delivers without /exit error, WS detach returns to chat', async () => {
    const t = await boot();
    await t.driver.sessions.start(t.id, { cwd: t.dir }, {});
    const ws = await t.connectWs();
    // switching to «Терминал» sends WS attach → TUI opens automatically
    ws.send(JSON.stringify({ type: 'attach', session: t.id }));
    await until(() => t.host.tuiOpen && t.session.terminalOpen());
    // sending from chat while TUI is open returns 204 without «закрой его (/exit)»
    const sent = await t.post({ text: 'сообщение при открытом терминале' });
    expect(sent.status).toBe(204);
    expect(t.host.tuiOpen).toBe(false);
    await until(() => t.prompts().some((p) => p.some((x) => x.text === 'сообщение при открытом терминале')));
    // re-opening terminal via detach + attach opens TUI again, and detach closes it back to chat
    ws.send(JSON.stringify({ type: 'detach', session: t.id }));
    ws.send(JSON.stringify({ type: 'attach', session: t.id }));
    await until(() => t.host.tuiOpen && t.session.terminalOpen());
    ws.send(JSON.stringify({ type: 'detach', session: t.id }));
    await until(() => !t.host.tuiOpen && !t.session.terminalOpen());
  });

  it('T-415: ended() reads statusFile before cleanup so queued sends get the real auth diagnostic instead of generic exit error', async () => {
    const t = await boot();
    const qedHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t415-qhome-'));
    dirs.push(qedHomeDir);
    vi.stubEnv('QED_HOME', qedHomeDir);
    const token = 'f'.repeat(64);
    const stPath = statusFile(t.id);
    fs.mkdirSync(path.dirname(stPath), { recursive: true });
    fs.writeFileSync(
      stPath,
      JSON.stringify({
        state: 'failed',
        code: 'auth',
        message: 'Antigravity требует вход в аккаунт → запусти agy login в терминале и начни сессию снова',
        retryable: false,
        tokenHash: hostTokenHash(token),
        updatedAt: Date.now(),
      }),
    );
    const s = t.driver.sessions.create(t.id, 0, {
      token,
      readStatus: () => {
        try {
          return JSON.parse(fs.readFileSync(stPath, 'utf8'));
        } catch {
          return null;
        }
      },
    });
    const r1 = t.post({ text: 'раннее сообщение' });
    await until(() => s.hasPendingInput());
    t.killPty();
    const res = await r1;
    expect(res.status).toBe(409);
    expect(res.body?.error).toContain('Antigravity требует вход в аккаунт');
    expect(fs.existsSync(stPath)).toBe(false);
  });
});
