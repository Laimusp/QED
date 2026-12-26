/**
 * The server as a program on the PC (T-032): GET /api/health, POST /api/shutdown, localhost → 127.0.0.1, what answers on
 * a port (`probeServer`), `qed stop`, and `qed serve` itself — its journal, a second launch that only opens the window,
 * a stop by request. No window ever opens here: QED_OPEN_DRY=1. Ports are the OS's free ones, never 4242.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HealthResponse, ShutdownResponse } from '../shared/api.js';
import { commit } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { DONE_MARKER_RE } from '../shared/schema.js';
import { packageVersion } from './app.js';
import { probeServer, stopServer } from './client.js';
import { canonicalLocation } from './http.js';
import { runServe, startServer, type RunningServer } from './serve.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '../../fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-запуск-'));
const savedEnv = { ...process.env };
const ENV_KEYS = ['QED_HOME', 'QED_OPEN_DRY', 'APPDATA', 'QED_PORT'];

function makeRepo(): string {
  const root = fs.mkdtempSync(path.join(tmp, 'repo-'));
  fs.cpSync(path.join(FIXTURES, 'repo'), root, { recursive: true });
  initCachedTestRepo(root);
  fs.writeFileSync(path.join(root, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
  commit(root, 'init');
  return root;
}

/** A port nobody listens on (the OS's pick, released at once). */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** Another program on a port: answers `handler`. */
async function stub(handler: http.RequestListener): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function waitFor(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('не дождался');
}

beforeAll(() => {
  // the journal of stalls, recent projects and settings of in-process servers go to a temp home; no window opens
  process.env.QED_HOME = path.join(tmp, 'home');
  process.env.QED_OPEN_DRY = '1';
  process.env.APPDATA = path.join(tmp, 'appdata');
  delete process.env.QED_PORT;
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('health, shutdown and one address', () => {
  let srv: RunningServer;
  beforeAll(async () => {
    srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile: path.join(tmp, 'settings.json'), log: () => {}, watch: false });
  });
  afterAll(async () => {
    await srv.close();
  });

  it('GET /api/health: QED, its version and process, no live sessions; a foreign page is refused', async () => {
    const r = await fetch(`${srv.url}/api/health`);
    expect(r.status).toBe(200);
    // terminals in the server's own process (no holder, T-173): a stop closes them
    expect((await r.json()) as HealthResponse).toEqual({ app: 'qed', version: packageVersion(), pid: process.pid, live: 0, waiting: 0, keeps: false });
    expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
    const foreign = await fetch(`${srv.url}/api/health`, { headers: { Origin: 'https://evil.example' } });
    expect(foreign.status).toBe(403);
  });

  it('POST /api/shutdown: only POST, only from the board or without Origin', async () => {
    expect((await fetch(`${srv.url}/api/shutdown`)).status).toBe(405);
    const foreign = await fetch(`${srv.url}/api/shutdown`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
    expect(foreign.status).toBe(403);
    expect(srv.app.onShutdownRequest).not.toBeNull(); // nothing was stopped
  });

  it('localhost and [::1] lead to 127.0.0.1 — pages only; the API answers by any local name', async () => {
    const get = (p: string, host: string) =>
      new Promise<{ status: number; location?: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, headers: { Host: host } }, (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, location: res.headers.location });
        });
        req.on('error', reject);
        req.end();
      });
    expect(await get('/', `localhost:${srv.port}`)).toEqual({ status: 307, location: `http://127.0.0.1:${srv.port}/` });
    expect(await get('/manifest.webmanifest?x=1', `[::1]:${srv.port}`)).toEqual({ status: 307, location: `http://127.0.0.1:${srv.port}/manifest.webmanifest?x=1` });
    expect((await get('/', `127.0.0.1:${srv.port}`)).status).toBe(200);
    expect((await get('/api/health', `localhost:${srv.port}`)).status).toBe(200);
    expect(canonicalLocation('LOCALHOST', '/a', 4242)).toBe('http://127.0.0.1:4242/a');
    expect(canonicalLocation('qed.example.com', '/', 4242)).toBeNull();
    expect(canonicalLocation('127.0.0.1:4242', '/', 4242)).toBeNull();
    expect(canonicalLocation(undefined, '/', 4242)).toBeNull();
  });

  it('probeServer tells QED, an old QED, another program, a silent one and nothing apart', async () => {
    const found = await probeServer(srv.port);
    expect(found.kind).toBe('qed');
    expect(found.kind === 'qed' && found.health.pid).toBe(process.pid);
    const old = await stub((req, res) => {
      if (req.url === '/api/state') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ tasks: [], sessions: [] }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'маршрут не найден' }));
      }
    });
    const other = await stub((_req, res) => res.end('hello'));
    const silent = await stub(() => undefined);
    try {
      expect((await probeServer(old.port)).kind).toBe('old-qed');
      expect((await probeServer(other.port)).kind).toBe('other');
      expect((await probeServer(silent.port, 300)).kind).toBe('busy');
      expect((await probeServer(await freePort())).kind).toBe('none');
      // qed stop: neither of them is stopped by the command
      await expect(stopServer({ port: old.port })).rejects.toThrow(/старой версии и командой не выключается → закрой его окно/);
      await expect(stopServer({ port: other.port })).rejects.toThrow(/отвечает не QED/);
    } finally {
      await Promise.all([old.close(), other.close(), silent.close()]);
    }
  });
});

describe('qed stop', () => {
  const out: string[] = [];
  const orig = console.log;
  beforeAll(() => {
    console.log = (...a: unknown[]) => void out.push(a.join(' '));
  });
  afterAll(() => {
    console.log = orig;
  });

  it('stops a running server (it answers 202 with the live count, the port goes quiet); a second stop has nothing to do', async () => {
    const srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile: path.join(tmp, 'settings.json'), log: () => {}, watch: false });
    const r = await stopServer({ port: srv.port });
    expect(r).toEqual({ running: true, live: 0 });
    expect((await probeServer(srv.port)).kind).toBe('none');
    expect(out).toEqual([`выключаю сервер QED http://127.0.0.1:${srv.port}`, 'сервер QED выключен']);
    out.length = 0;
    expect(await stopServer({ port: srv.port })).toEqual({ running: false, live: 0 });
    expect(out).toEqual([`сервер QED не запущен: http://127.0.0.1:${srv.port} не отвечает — выключать нечего`]);
    out.length = 0;
    expect(await stopServer({ port: srv.port, json: true })).toEqual({ running: false, live: 0 });
    expect(JSON.parse(out.join(''))).toEqual({ running: false, live: 0 });
    for (const l of out) expect(l).not.toMatch(DONE_MARKER_RE);
  });

  it('a request while the server already stops gets 409', async () => {
    const srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile: path.join(tmp, 'settings.json'), log: () => {}, watch: false });
    let stops = 0;
    srv.app.onShutdownRequest = () => void stops++; // a slow stop: the server keeps answering
    const first = await fetch(`${srv.url}/api/shutdown`, { method: 'POST' });
    expect(first.status).toBe(202);
    expect((await first.json()) as ShutdownResponse).toEqual({ ok: true, live: 0 });
    await waitFor(async () => stops === 1);
    const second = await fetch(`${srv.url}/api/shutdown`, { method: 'POST' });
    expect(second.status).toBe(409);
    expect(stops).toBe(1);
    await srv.close();
  });
});

describe('qed serve: journal, second launch, stop by request', () => {
  const errs: string[] = [];
  const outs: string[] = [];
  const origErr = console.error;
  const origLog = console.log;
  beforeAll(() => {
    console.error = (...a: unknown[]) => void errs.push(a.join(' '));
    console.log = (...a: unknown[]) => void outs.push(a.join(' '));
  });
  afterAll(() => {
    console.error = origErr;
    console.log = origLog;
  });
  afterEach(() => {
    errs.length = 0;
    outs.length = 0;
  });

  it('runs until POST /api/shutdown, writes its journal, then returns (exit 0) with every signal handler removed', async () => {
    const root = makeRepo();
    const port = await freePort();
    const log = path.join(tmp, 'run', 'server.log');
    const before = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
    const run = runServe({ path: root, port, log });
    await waitFor(async () => (await probeServer(port, 500)).kind === 'qed');
    const r = await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST' });
    expect(r.status).toBe(202);
    await run;
    expect((await probeServer(port, 500)).kind).toBe('none');
    expect(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s))).toEqual(before);
    const text = fs.readFileSync(log, 'utf8');
    for (const want of [`сервер QED ${packageVersion()}: процесс ${process.pid}, порт ${port}`, `QED: http://127.0.0.1:${port}`, `проект: ${root}`, 'остановка: Ctrl+C или qed stop', 'выключение по запросу: закрываю сессии (живых: 0)', 'останавливаю сервер, закрываю сессии…', 'сервер остановлен']) {
      expect(text).toContain(want);
    }
    expect(text).not.toMatch(DONE_MARKER_RE);
    expect(text.split('\n').filter(Boolean).every((l) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /.test(l))).toBe(true);
  });

  it('a second launch on a live QED server only opens its window and returns; the running server keeps its journal file', async () => {
    const srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(tmp, 'recent.json'), settingsFile: path.join(tmp, 'settings.json'), log: () => {}, watch: false });
    try {
      const log = path.join(tmp, 'second', 'server.log');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, `${'x'.repeat(3 * 1024 * 1024)}\n`); // over the rotation size: a second launch must not move it
      await runServe({ port: srv.port, open: true, log });
      expect(fs.existsSync(path.join(tmp, 'second', 'server.old.log'))).toBe(false);
      const tail = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).slice(1);
      expect(tail[0]).toMatch(new RegExp(` QED уже запущен: http://127\\.0\\.0\\.1:${srv.port} \\(процесс ${process.pid}\\)$`));
      expect(tail[1]).toMatch(/ открыл бы окно доски: (chrome .*--app=|tab )http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(tail).toHaveLength(2);
      // JSON for a script: the same answer on stdout
      await runServe({ port: srv.port, json: true });
      expect(JSON.parse(outs.at(-1)!)).toEqual({ url: `http://127.0.0.1:${srv.port}`, port: srv.port, running: true, pid: process.pid });
      expect(srv.app.onShutdownRequest).not.toBeNull(); // the running server was not touched
    } finally {
      await srv.close();
    }
  });

  it('another program on the port: the start fails with the reason, in the journal too', async () => {
    const other = await stub((_req, res) => res.end('hello'));
    const log = path.join(tmp, 'busy', 'server.log');
    try {
      await expect(runServe({ port: other.port, log })).rejects.toThrow(`порт ${other.port} занят другой программой (другой порт — флаг --port)`);
      expect(fs.readFileSync(log, 'utf8')).toMatch(new RegExp(`не запустился: порт ${other.port} занят другой программой`));
    } finally {
      await other.close();
    }
  });
});
