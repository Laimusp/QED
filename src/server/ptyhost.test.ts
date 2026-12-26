/**
 * T-173: the terminal holder — Claude Code keeps running while the server restarts, the next server takes it back.
 * The pipe, the holder and the client in this process (a pipe name of the test's own); the real holder process at the end:
 * started by a «server» that is then killed with `taskkill /T` (QED.exe's last resort), and still there for the next one.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import childProcess, { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import type { AppState, CreateSessionResponse, ServerMessage, ShutdownResponse } from '../shared/api.js';
import { commit } from '../shared/git.js';
import { copyCachedRepo, initCachedTestRepo } from '../../test/helpers/repo.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { killChild, killProcess } from './proc.js';
import { PtyManager } from './pty.js';
import { PtyHostClient, connectPtyHost, hostCommand, tryConnect } from './ptyclient.js';
import { LineReader, PTY_HOST_PROTOCOL, PtyHostServer, ensureHostToken, frame, hideForkWindows, hostPipeName, hostTokenFile, readHostToken } from './ptyhost.js';
import type { Runner } from './runner.js';
import { startServer, type RunningServer } from './serve.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '../../fixtures');
const WIN = process.platform === 'win32';
/** A session's program: says READY, answers each line with ECHO:<line>, lives until killed. */
const ECHO = "process.stdout.write('READY\\r\\n');process.stdin.on('data',(d)=>process.stdout.write('ECHO:'+String(d).trim()+'\\r\\n'));setInterval(()=>{},1000);";
const noop = (): void => {};

let seq = 0;
/** A pipe of this test only (the user's holder is `qed-pty-4242-<user>`). */
const testPipe = (): string => hostPipeName(0, `test${process.pid}x${Date.now()}x${++seq}`);

async function until<T>(fn: () => T | Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`не дождался: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const text = (b: Buffer): string => b.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function echoSpawn(id: string, meta: unknown = null) {
  return { id, file: process.execPath, args: ['-e', ECHO], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24, meta };
}

const holders: PtyHostServer[] = [];
const clients: PtyHostClient[] = [];
afterAll(async () => {
  for (const c of clients) await c.detach().catch(() => undefined);
  for (const h of holders) await h.shutdown().catch(() => undefined);
});

const TEST_TOKEN = 'e'.repeat(64);

async function holder(token = TEST_TOKEN): Promise<{ host: PtyHostServer; pipe: string; token: string }> {
  const pipe = testPipe();
  const host = new PtyHostServer({ pipe, token, pty: new PtyManager({ killGraceMs: 300 }), idleMs: 600_000, build: 'test' });
  holders.push(host);
  expect(await host.listen()).toBe(true);
  return { host, pipe, token };
}

async function client(pipe: string, log: (l: string) => void = noop, token = TEST_TOKEN): Promise<PtyHostClient> {
  const c = new PtyHostClient({ port: 0, pipe, token, log, build: 'test', start: noop, startTimeoutMs: 1_000 });
  clients.push(c);
  await c.connect();
  return c;
}

describe('T-173: the pipe reader', () => {
  it('splits JSON lines, keeps a character cut between chunks, hands what follows a stop to the next handler', () => {
    const got: unknown[] = [];
    const bad: string[] = [];
    const r = new LineReader((m) => {
      got.push(m);
      if (m.t === 'hello') r.stop();
    }, (l) => bad.push(l));
    const line = Buffer.from(frame({ t: 'write', id: 'a', data: 'привет' }), 'utf8');
    const cut = line.indexOf(Buffer.from('и', 'utf8')) + 1; // inside the two bytes of «и»
    r.push(line.subarray(0, cut));
    r.push(line.subarray(cut));
    r.push('not json\n[1]\n');
    expect(got).toEqual([{ t: 'write', id: 'a', data: 'привет' }]);
    expect(bad).toEqual(['not json', '[1]']);
    r.push(`${JSON.stringify({ t: 'hello' })}\n${JSON.stringify({ t: 'data', n: 1 })}\n{"t": "da`);
    expect(got.at(-1)).toEqual({ t: 'hello' });
    const after: unknown[] = [];
    r.resume((m) => after.push(m));
    r.push('ta", "n": 2}\n');
    expect(after).toEqual([{ t: 'data', n: 1 }, { t: 'data', n: 2 }]);
  });
});

describe('T-173: the holder and its client', () => {
  it('a session outlives its server: output, input, the screen and the meta go to the next one', async () => {
    const { host, pipe } = await holder();
    const a = await client(pipe);
    const seen: string[] = [];
    const pids: number[] = [];
    a.on('data', (_id, chunk) => seen.push(text(chunk)));
    a.on('pid', (_id, pid) => pids.push(pid));
    expect(a.spawn(echoSpawn('s1', { v: 1, who: 'первый' }))).toEqual({ pid: 0 });
    expect(a.isLive('s1')).toBe(true);
    await until(() => seen.join('').includes('READY'), 'READY от сессии');
    await until(() => pids.length > 0, 'pid сессии');
    expect(a.pid('s1')).toBe(pids[0]);
    a.write('s1', 'один\r');
    await until(() => seen.join('').includes('ECHO:один'), 'эхо кириллицы');
    const snap = await a.snapshot('s1');
    expect(text(snap!.data)).toContain('ECHO:один');
    expect(snap!.seq).toBeGreaterThan(0);
    expect((await a.screen('s1'))!.join('\n')).toContain('READY');
    a.setMeta('s1', { v: 1, who: 'второй' });

    // a restart: the server lets go, the process runs on in the holder
    await a.detach();
    expect(host.pty.isLive('s1')).toBe(true);
    expect(a.write('s1', 'x')).toBe(false); // nothing goes through a client that let go

    const b = await client(pipe);
    const adopted = b.adopted();
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ id: 's1', live: true, killed: false, pid: pids[0], cols: 80, rows: 24, meta: { v: 1, who: 'второй' } });
    expect(b.isLive('s1')).toBe(true);
    expect(b.liveIds()).toEqual(['s1']);
    // the screen of before the restart: from the holder's mirror
    expect(text((await b.snapshot('s1'))!.data)).toContain('ECHO:один');
    const seen2: string[] = [];
    b.on('data', (_id, chunk) => seen2.push(text(chunk)));
    b.write('s1', 'два\r');
    await until(() => seen2.join('').includes('ECHO:два'), 'эхо после перезапуска');
    expect(text(b.scrollback('s1'))).toContain('ECHO:два');

    // a kill from the next server ends it there
    const exits: Array<[string, number]> = [];
    b.on('exit', (id, code) => exits.push([id, code]));
    expect(b.kill('s1')).toBe(true);
    await until(() => exits.length > 0, 'выход после kill');
    expect(b.isLive('s1')).toBe(false);
    expect(b.wasKilled('s1')).toBe(true);
  });

  it('a session that exits while no server is there is told as ended to the next one', async () => {
    const { host, pipe } = await holder();
    const a = await client(pipe);
    a.spawn({ ...echoSpawn('s2'), args: ['-e', "setTimeout(()=>process.exit(3),300)"] });
    await a.detach();
    await until(() => !host.pty.isLive('s2'), 'выход без сервера');
    const b = await client(pipe);
    expect(b.adopted()).toEqual([expect.objectContaining({ id: 's2', live: false, exitCode: 3 })]);
    expect(b.isLive('s2')).toBe(false);
  });

  it('refuses at once an executable that is not there; another failure comes as spawn-error and an exit with -1', async () => {
    const { pipe } = await holder();
    const a = await client(pipe);
    const missing = path.join(os.tmpdir(), 'нет-такого-claude.exe');
    expect(() => a.spawn({ ...echoSpawn('x1'), file: missing })).toThrow(`файл не найден: ${missing}`);
    expect(a.has('x1')).toBe(false);
    const errors: Array<[string, string]> = [];
    const exits: Array<[string, number]> = [];
    a.on('spawn-error', (id, message) => errors.push([id, message]));
    a.on('exit', (id, code) => exits.push([id, code]));
    a.spawn({ ...echoSpawn('x2'), file: 'qed-no-such-program-173' });
    await until(() => exits.length > 0, 'отказ держателя');
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe('x2');
    expect(exits).toEqual([['x2', -1]]);
    expect(a.isLive('x2')).toBe(false);
  });

  it('a full stop closes the holder: its sessions are killed, the pipe goes', async () => {
    const { host, pipe } = await holder();
    const a = await client(pipe);
    a.spawn(echoSpawn('s3'));
    await until(() => host.pty.isLive('s3') && (host.pty.pid('s3') ?? 0) > 0, 'запуск');
    await a.close();
    expect(host.pty.liveIds()).toEqual([]);
    const s = await new Promise<boolean>((resolve) => {
      const c = net.connect(pipe);
      c.once('connect', () => {
        c.destroy();
        resolve(true);
      });
      c.once('error', () => resolve(false));
    });
    expect(s).toBe(false);
  });

  it('the holder lost while the server runs: its sessions end with -1 and the next spawn starts a new holder', async () => {
    const { host, pipe } = await holder();
    const logs: string[] = [];
    let started = 0;
    const c = new PtyHostClient({
      port: 0,
      pipe,
      token: TEST_TOKEN,
      log: (l) => void logs.push(l),
      build: 'test',
      startTimeoutMs: 5_000,
      start: () => {
        started++;
        const next = new PtyHostServer({ pipe, token: TEST_TOKEN, pty: new PtyManager({ killGraceMs: 300 }), idleMs: 600_000, build: 'test' });
        holders.push(next);
        void next.listen();
      },
    });
    clients.push(c);
    await c.connect();
    expect(started).toBe(0);
    c.spawn(echoSpawn('s4'));
    await until(() => (c.pid('s4') ?? 0) > 0, 'pid');
    const exits: Array<[string, number]> = [];
    c.on('exit', (id, code) => exits.push([id, code]));
    await host.close(); // as if the holder's process died: its ptys go with it
    await until(() => exits.length > 0, 'конец сессий пропавшего держателя');
    expect(exits).toEqual([['s4', -1]]);
    expect(logs.join('\n')).toContain('держатель терминалов закрылся — сессии оборваны: 1');
    const seen: string[] = [];
    c.on('data', (_id, chunk) => seen.push(text(chunk)));
    c.spawn(echoSpawn('s5'));
    await until(() => seen.join('').includes('READY'), 'сессия у нового держателя');
    expect(started).toBe(1);
  });

  it('a holder of another protocol is stopped and replaced; a holder of an older build keeps its live sessions', async () => {
    const pipe = testPipe();
    let stopped = 0;
    // a holder of a later protocol: it answers the hello with one live session and stops on `shutdown`
    const old = net.createServer();
    old.on('connection', (s) => {
      const r = new LineReader((m) => {
        if (m.t === 'hello') s.write(`${JSON.stringify({ t: 'hello', protocol: PTY_HOST_PROTOCOL + 99, build: 'b', pid: 1, sessions: [{ id: 'z', live: true }] })}\n`);
        if (m.t === 'shutdown') {
          stopped++;
          s.destroy();
          old.close();
        }
      });
      s.on('data', (b) => r.push(b));
      s.on('error', noop);
    });
    await new Promise<void>((r) => old.listen(pipe, r));
    const logs: string[] = [];
    const c = new PtyHostClient({
      port: 0,
      pipe,
      token: TEST_TOKEN,
      log: (l) => void logs.push(l),
      build: 'new',
      startTimeoutMs: 5_000,
      start: () => {
        const next = new PtyHostServer({ pipe, token: TEST_TOKEN, pty: new PtyManager({ killGraceMs: 300 }), idleMs: 600_000, build: 'new' });
        holders.push(next);
        void next.listen();
      },
    });
    clients.push(c);
    await c.connect();
    expect(stopped).toBe(1);
    expect(logs[0]).toBe(`держатель терминалов другой версии (протокол ${PTY_HOST_PROTOCOL + 99}, нужен ${PTY_HOST_PROTOCOL}) — заменяю; его сессии закроются: 1`);
    expect(c.adopted()).toEqual([]);

    // an older build with a live session: kept, said once
    const { host, pipe: p2 } = await holder(); // build 'test'
    const first = await client(p2);
    first.spawn(echoSpawn('k1'));
    await until(() => host.pty.isLive('k1'), 'запуск');
    await first.detach();
    const logs2: string[] = [];
    const newer = new PtyHostClient({ port: 0, pipe: p2, token: TEST_TOKEN, log: (l) => void logs2.push(l), build: 'newer', start: noop, startTimeoutMs: 1_000 });
    clients.push(newer);
    await newer.connect();
    expect(newer.adopted().map((s) => s.id)).toEqual(['k1']);
    expect(logs2).toEqual(['держатель терминалов прежней сборки (живых сессий: 1) — обновится, когда они закончатся']);
  });

  it('nothing reaches a connection before its hello', async () => {
    const { host, pipe } = await holder();
    const a = await client(pipe);
    const spy = await new Promise<net.Socket>((resolve) => {
      const s = net.connect(pipe, () => resolve(s));
    });
    let got = '';
    spy.on('data', (b) => (got += b.toString('utf8')));
    a.spawn(echoSpawn('q1'));
    await until(() => host.pty.scrollback('q1').toString('utf8').includes('READY'), 'вывод сессии');
    await new Promise((r) => setTimeout(r, 200));
    spy.destroy();
    expect(got).toBe('');
  });

  it('T-279 H5: rejects missing/wrong token and blocks shutdown/spawn before authenticated hello; token file stored in ~/.qed/run', async () => {
    const { host, pipe } = await holder();
    const sendAndWaitClose = (msg: Record<string, unknown>) =>
      new Promise<{ got: string; closed: boolean }>((resolve) => {
        const s = net.connect(pipe);
        let got = '';
        const t = setTimeout(() => {
          s.destroy();
          resolve({ got, closed: false });
        }, 2_000);
        s.on('data', (b) => (got += b.toString('utf8')));
        s.once('close', () => {
          clearTimeout(t);
          resolve({ got, closed: true });
        });
        s.once('connect', () => s.write(`${JSON.stringify(msg)}\n`));
      });

    // Missing token in hello → closed with no response
    expect(await sendAndWaitClose({ t: 'hello', protocol: PTY_HOST_PROTOCOL, build: 'evil' })).toEqual({ got: '', closed: true });
    // Wrong token in hello → closed with no response
    expect(await sendAndWaitClose({ t: 'hello', protocol: PTY_HOST_PROTOCOL, build: 'evil', token: '0'.repeat(64) })).toEqual({ got: '', closed: true });
    // Unauthenticated shutdown → closed AND holder stays alive
    expect(await sendAndWaitClose({ t: 'shutdown' })).toEqual({ got: '', closed: true });
    // Unauthenticated spawn → closed AND nothing spawned
    expect(await sendAndWaitClose({ t: 'spawn', ...echoSpawn('evil-1') })).toEqual({ got: '', closed: true });
    expect(host.pty.has('evil-1')).toBe(false);

    // Authenticated client still connects and works normally
    const ok = await client(pipe);
    expect(ok.hostPid).toBe(process.pid);

    // Token helper stores 64-hex token in ~/.qed/run/pty-<port>.token
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-pty-tok-'));
    try {
      const env = { QED_HOME: home };
      const t1 = ensureHostToken(4242, env);
      expect(t1).toMatch(/^[0-9a-f]{64}$/);
      expect(readHostToken(hostTokenFile(4242, env))).toBe(t1);
      expect(ensureHostToken(4242, env)).toBe(t1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---------- the server restarts, the session stays ---------------------------------------------------

function makeRepo(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return copyCachedRepo(
    'server-ptyhost-fixture',
    (dir) => {
      fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
      const cfg = path.join(dir, '.qed', 'config.yaml');
      fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: worktree', 'mode: shared'));
      initCachedTestRepo(dir);
      fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
      commit(dir, 'init');
    },
    root,
  );
}

const okRunner: Runner = { run: async () => ({ code: 0, stdout: '', stderr: '' }) };

describe('T-173: a restart of the server keeps the sessions', () => {
  const saved = { cmd: process.env.QED_PTY_CMD, args: process.env.QED_PTY_ARGS };
  const servers: RunningServer[] = [];
  afterEach(() => {
    for (const [k, v] of [['QED_PTY_CMD', saved.cmd], ['QED_PTY_ARGS', saved.args]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  afterAll(async () => {
    for (const s of servers) await s.close().catch(() => undefined);
  });

  async function serve(root: string, pty: PtyHostClient, logs: string[]): Promise<RunningServer> {
    const s = await startServer({
      root,
      port: 0,
      runner: okRunner,
      staticDir: null,
      recentFile: path.join(path.dirname(root), `${path.basename(root)}-recent.json`),
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: (l) => void logs.push(l),
      watch: false,
      pty,
    });
    servers.push(s);
    return s;
  }

  it('hands off an MCP wait through the menu shutdown route with both child and parent processes intact', async () => {
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', ECHO]);
    const root = makeRepo('qed-keep-child-');
    const { host, pipe } = await holder();
    const first = await serve(root, await client(pipe), []);
    const r = await fetch(`${first.url}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: first.url }, body: JSON.stringify({ task: null }),
    });
    const parent = ((await r.json()) as CreateSessionResponse).session.session_id;
    const child = (await first.app.subagents.start({ parent_session: parent, prompt: 'Проверь схему' })).body.session_id;
    await until(() => host.pty.scrollback(child).toString('utf8').includes('READY'), 'запуск дочернего терминала');
    const pids = [host.pty.pid(parent), host.pty.pid(child)];
    const wait = (s: RunningServer) => fetch(`${s.url}/mcp?session=${parent}`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream, application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_agent', arguments: { session_id: child } } }),
    });
    const stream = await wait(first);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const stop = await fetch(`${first.url}/api/shutdown?keep=1`, { method: 'POST', headers: { origin: first.url } });
    expect(await stop.json()).toMatchObject({ live: 2, kept: true });
    await first.close();
    const reply = await stream.text();
    expect(reply).toContain('wait_agent');
    expect(reply).toContain(child);
    expect(reply).not.toContain('не найден');
    const second = await serve(root, await client(pipe), []);
    expect([second.app.pty.pid(parent), second.app.pty.pid(child)]).toEqual(pids);
    expect(second.app.subagents.parentOf(child)).toBe(parent);
    second.app.ingestHook({
      event: 'stop', session_id: child, task: null, cwd: root, state: 'waiting',
      payload: { last_assistant_message: 'Проверено.', qed_subagent: true },
    });
    expect(await (await wait(second)).text()).toContain('Проверено.');
    await second.close();
    await until(() => host.pty.liveIds().length === 0, 'остановка обоих терминалов');
  }, 20_000);

  it('POST /api/shutdown?keep=1 lets go of the chat; the next server shows it live, its screen and its input', async () => {
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', ECHO]);
    const root = makeRepo('qed-перезапуск-');
    const { host, pipe } = await holder();
    const logs: string[] = [];
    const first = await serve(root, await client(pipe), logs);
    expect(first.app.health()).toMatchObject({ keeps: true, live: 0 });
    const r = await fetch(`${first.url}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', origin: first.url }, body: JSON.stringify({ task: null }) });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as CreateSessionResponse).session.session_id;
    await until(() => host.pty.scrollback(id).toString('utf8').includes('READY'), 'чат запущен');
    first.app.pty.write(id, 'до\r');
    await until(() => host.pty.scrollback(id).toString('utf8').includes('ECHO:до'), 'эхо до перезапуска');

    const stop = await fetch(`${first.url}/api/shutdown?keep=1`, { method: 'POST', headers: { origin: first.url } });
    expect(stop.status).toBe(202);
    expect((await stop.json()) as ShutdownResponse).toEqual({ ok: true, live: 1, kept: true });
    await first.close(); // the stop the request began
    expect(host.pty.isLive(id)).toBe(true);
    expect(logs).toContain('перезапуск по запросу: сессии остаются в держателе терминалов (живых: 1)');

    const logs2: string[] = [];
    const second = await serve(root, await client(pipe), logs2);
    expect(logs2).toContain('после перезапуска подхвачены живые сессии: 1');
    expect(second.app.sessions.isOwned(id)).toBe(true);
    const st = (await (await fetch(`${second.url}/api/state`)).json()) as AppState;
    const s = st.sessions.find((x) => x.session_id === id)!;
    expect(s).toMatchObject({ chat: true, task: null, cols: 120, rows: 30 });
    expect(['starting', 'running', 'waiting']).toContain(s.state);
    expect(s.pid).toBe(host.pty.pid(id));

    // the board's terminal attaches: the screen of before, then its keys reach the same process
    const ws = new WebSocket(`${second.url.replace('http', 'ws')}/ws`);
    const msgs: ServerMessage[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    try {
      ws.send(JSON.stringify({ type: 'attach', session: id }));
      const back = await until(() => msgs.find((m): m is Extract<ServerMessage, { type: 'term-scrollback' }> => m.type === 'term-scrollback' && m.session === id), 'снимок экрана');
      expect(text(Buffer.from(back.data, 'base64'))).toContain('ECHO:до');
      ws.send(JSON.stringify({ type: 'input', session: id, data: 'после\r' }));
      await until(() => host.pty.scrollback(id).toString('utf8').includes('ECHO:после'), 'ввод после перезапуска');
    } finally {
      ws.close();
    }

    // a full stop closes it and the holder
    await second.close();
    expect(host.pty.liveIds()).toEqual([]);
    expect(second.app.sessions.get(id)?.state).toBe('ended');
  });

  it('the next server: a session ended in the gap is ended with its code, one of /clear keeps its conversation, a stranger is closed', async () => {
    const root = makeRepo('qed-подхват-');
    const now = new Date().toISOString();
    const info = (id: string) => ({ session_id: id, task: null, chat: true, state: 'running', started: now, updated: now, cwd: root, cols: 100, rows: 40, worktree: false });
    const ENDED = '11111111-1111-4111-8111-111111111111';
    const CLEARED = '22222222-2222-4222-8222-222222222222';
    const CONV = '33333333-3333-4333-8333-333333333333';
    const released: string[] = [];
    class Kept extends PtyManager {
      readonly keepsSessions = true;
      adopted() {
        return [
          { id: ENDED, pid: 0, live: false, killed: false, exitCode: 3, cols: 100, rows: 40, meta: { v: 1, root, info: info(ENDED) } },
          { id: CLEARED, pid: 0, live: false, killed: true, exitCode: 1, cols: 90, rows: 33, meta: { v: 1, root, info: info(CLEARED), transcript: path.join(root, `${CONV}.jsonl`) } },
          { id: 'stranger', pid: 0, live: true, killed: false, cols: 80, rows: 24, meta: { what: 'not a server of this version' } },
        ];
      }
      release(id: string): void {
        released.push(id);
        super.release(id);
      }
    }
    const logs: string[] = [];
    const s = await startServer({
      root,
      port: 0,
      runner: okRunner,
      staticDir: null,
      recentFile: path.join(path.dirname(root), `${path.basename(root)}-recent.json`),
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: (l) => void logs.push(l),
      watch: false,
      pty: new Kept(),
    });
    servers.push(s);
    expect(s.app.sessions.get(ENDED)).toMatchObject({ state: 'crashed', exit_code: 3 });
    // before the project is open every session is named with its project
    expect(logs).toContain(`${path.basename(root)} · чат без задачи: процесс вышел, пока сервер перезапускался (код 3)`);
    // killed in the gap (a profile change cut short): ended, no crash; the conversation after /clear is its own
    expect(s.app.sessions.get(CLEARED)).toMatchObject({ state: 'ended', exit_code: 1, cols: 90, rows: 33 });
    expect(s.app.sessions.resolve(CONV)).toBe(CLEARED);
    expect(released).toEqual([ENDED, CLEARED, 'stranger']);
    expect(logs).toContain('сессия stranger: держатель терминалов не знает, чья она — закрываю');
    expect(logs.some((l) => l.startsWith('после перезапуска подхвачены'))).toBe(false);
  });

  it('without the holder POST /api/shutdown?keep=1 is a full stop', async () => {
    const root = makeRepo('qed-без-держателя-');
    const s = await startServer({
      root,
      port: 0,
      runner: okRunner,
      staticDir: null,
      recentFile: path.join(path.dirname(root), `${path.basename(root)}-recent.json`),
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: noop,
      watch: false,
    });
    servers.push(s);
    expect(s.app.health().keeps).toBe(false);
    const stop = await fetch(`${s.url}/api/shutdown?keep=1`, { method: 'POST', headers: { origin: s.url } });
    expect((await stop.json()) as ShutdownResponse).toEqual({ ok: true, live: 0 });
  });
});

// ---------- the real holder process ---------------------------------------------------------------------

describe('T-174: the holder opens no console window', () => {
  it("runs from the sources as one node with tsx loaded in it, not under tsx's CLI", () => {
    const cmd = hostCommand();
    // tsx's CLI runs the script in a second node without windowsHide: in the holder (no console) Windows Terminal showed it
    expect(cmd).toEqual([process.execPath, '--import', expect.stringMatching(/^file:\/\/.*\/node_modules\/tsx\/dist\/loader\.mjs$/), path.join(here, 'ptyhost-main.ts')]);
    expect(cmd.join(' ')).not.toContain('cli.mjs');
  });

  it('every fork in the holder goes without a window and without its std handles', () => {
    const calls: unknown[][] = [];
    const cp = { fork: (...a: unknown[]) => void calls.push(a) };
    hideForkWindows(cp as never);
    hideForkWindows(cp as never); // a second call wraps nothing more
    const fork = cp.fork as (...a: unknown[]) => void;
    fork('conpty_console_list_agent', ['42']); // node-pty's kill(): no options
    fork('a.js', { silent: true });
    fork('b.js', ['x'], { stdio: 'pipe', windowsHide: false, cwd: 'c' });
    fork('c.js');
    const none = ['ignore', 'ignore', 'ignore', 'ipc'];
    expect(calls).toEqual([
      ['conpty_console_list_agent', ['42'], { stdio: none, windowsHide: true }],
      ['a.js', [], { silent: true, windowsHide: true }],
      ['b.js', ['x'], { stdio: 'pipe', windowsHide: true, cwd: 'c' }],
      ['c.js', [], { stdio: none, windowsHide: true }],
    ]);
    // the holder wraps the very module node-pty reads `fork` off (require('child_process'), at each call)
    expect(createRequire(import.meta.url)('child_process')).toBe(childProcess);
  });
});

describe('T-173: the holder process', () => {
  const kids: ChildProcess[] = [];
  /** the ports whose holder this test started: stopped whatever the outcome (T-174: a failed run left one for good) */
  const ports: number[] = [];
  afterAll(async () => {
    for (const k of kids) if (k.exitCode === null) k.kill();
    for (const p of ports) await stopHolder(p);
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * A full stop of the holder of `port`, if one answers; one that does not end after it (as on 02.11: node-pty's handles
   * kept it) — its process tree is killed: a holder outlives every server by design, nothing else would stop it.
   */
  async function stopHolder(port: number): Promise<void> {
    const s = await tryConnect(hostPipeName(port));
    if (!s) return;
    // the holder's own moment with its pid: one gone by the kill may have left its pid to a process of another test
    const token = readHostToken(hostTokenFile(port)) ?? '';
    const { pid, at } = await new Promise<{ pid: number; at: number }>((resolve) => {
      const t = setTimeout(() => resolve({ pid: 0, at: 0 }), 5_000);
      const r = new LineReader((m) => {
        if (m.t !== 'hello') return;
        clearTimeout(t);
        resolve({ pid: typeof m.pid === 'number' ? m.pid : 0, at: typeof m.at === 'number' ? m.at : 0 });
      });
      s.on('data', (b) => r.push(b));
      s.on('error', () => undefined);
      s.write(frame({ t: 'hello', protocol: PTY_HOST_PROTOCOL, build: 'test', token }));
    });
    const closed = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 8_000);
      s.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
    s.write(frame({ t: 'shutdown' }));
    await closed;
    s.destroy();
    if (pid > 0) {
      const deadline = Date.now() + 3_000;
      while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (alive(pid)) await killProcess(pid, at);
    }
  }

  it('outlives a server killed with its process tree; the next server takes the session; a full stop ends the holder', async () => {
    // a port no QED of the user listens on: its holder's pipe is this test's alone
    let port = 0;
    for (let i = 0; i < 20 && !port; i++) {
      const p = 52_000 + Math.floor(Math.random() * 7_000);
      const busy = await new Promise<boolean>((resolve) => {
        const s = net.connect(hostPipeName(p));
        s.once('connect', () => {
          s.destroy();
          resolve(true);
        });
        s.once('error', () => resolve(false));
      });
      if (!busy) port = p;
    }
    expect(port).toBeGreaterThan(0);
    ports.push(port);

    // the session ends by itself once this test's process is gone (a run killed midway gets no afterAll): the holder,
    // left without sessions and servers, then exits after its idle time
    const owned = `const owner=${process.pid};setInterval(()=>{try{process.kill(owner,0)}catch{process.exit(0)}},500);${ECHO}`;
    // the «server»: starts the holder (relay → holder), a session in it, then waits to be killed
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-держатель-'));
    const script = path.join(dir, 'server.mts');
    // the holder's own journal: when the session went and why, against the server's going (a full run once found it
    // `exitCode: 1` after the kill — taskkill's code, or its own crash; the order of the lines tells)
    const hostLog = path.join(dir, 'pty-host.log');
    fs.writeFileSync(
      script,
      [
        `import { PtyHostClient } from ${JSON.stringify(pathToFileURL(path.join(here, 'ptyclient.ts')).href)};`,
        `const c = new PtyHostClient({ port: ${port}, log: (l) => console.error(l), startTimeoutMs: 30000, logFile: ${JSON.stringify(hostLog)} });`,
        'await c.connect();',
        `c.spawn({ id: 'kept', file: process.execPath, args: ['-e', ${JSON.stringify(owned)}], cwd: process.cwd(), env: process.env, cols: 80, rows: 24, meta: { v: 1, by: 'убитый сервер' } });`,
        "c.on('data', (_id, chunk) => { if (chunk.toString().includes('READY')) console.log(JSON.stringify({ host: c.hostPid })); });",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    // one node with tsx's loader, as the holder itself: tsx's CLI would add a second node
    const loader = pathToFileURL(path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const server = spawn(process.execPath, ['--import', loader, script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd: dir });
    kids.push(server);
    let out = '';
    let err = '';
    server.stdout!.on('data', (b) => (out += b.toString('utf8')));
    server.stderr!.on('data', (b) => (err += b.toString('utf8')));
    const line = await until(() => out.split('\n').find((l) => l.startsWith('{')), `сессия у держателя (stderr: ${err})`, 45_000);
    const hostPid = (JSON.parse(line) as { host: number }).host;
    expect(hostPid).toBeGreaterThan(0);

    // QED.exe's last resort: the server's whole tree
    if (WIN) killChild(server); // taskkill /T /F, while the server runs
    else server.kill('SIGKILL');
    await until(() => server.exitCode !== null || server.signalCode !== null, 'сервер убит');
    await new Promise((r) => setTimeout(r, 500));
    expect(alive(hostPid)).toBe(true);

    const logs: string[] = [];
    const next = await connectPtyHost({ port, log: (l) => void logs.push(l), startTimeoutMs: 5_000 });
    expect(next).not.toBeNull();
    clients.push(next!);
    expect(next!.hostPid).toBe(hostPid);
    const journal = (): string => {
      try {
        return fs.readFileSync(hostLog, 'utf8');
      } catch (e) {
        return `журнал держателя не прочитан: ${(e as Error).message}`;
      }
    };
    expect(next!.adopted(), `сессия у держателя после убийства сервера; журнал держателя:\n${journal()}\nstderr сервера:\n${err}`).toEqual([
      expect.objectContaining({ id: 'kept', live: true, meta: { v: 1, by: 'убитый сервер' } }),
    ]);
    const seen: string[] = [];
    next!.on('data', (_id, chunk) => seen.push(text(chunk)));
    next!.write('kept', 'снова\r');
    await until(() => seen.join('').includes('ECHO:снова'), 'эхо у держателя');

    await next!.close();
    await until(() => !alive(hostPid), 'держатель вышел', 10_000);
  }, 90_000);
});
