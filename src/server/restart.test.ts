import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitOk } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { nowIso, type ReleaseStatus } from '../shared/schema.js';
import { ensureLayout, newTask, setTaskStatus, writeRelease, writeReleaseConfig, writeTask } from '../shared/store.js';
import { PtyManager } from './pty.js';
import { checkRestartBuild } from './relaunch.js';
import { chatRestart, ServerRestart } from './restart.js';
import { restartFiles, restartProject, type RestartArgs } from './restart-files.js';
import { startServer, type RunningServer } from './serve.js';

const dirs: string[] = [];
const servers: RunningServer[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-restart-'));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function orderFixture(root = temp()) {
  let busy = false;
  let live = true;
  let locked = false;
  const starts: RestartArgs[] = [];
  const notices: string[] = [];
  const settingsFile = path.join(root, 'settings.json');
  const service = () => new ServerRestart({
    settingsFile, port: 1,
    running: () => ({ root, port: 1, serverPid: process.pid, launcherPid: 0 }),
    busy: () => busy,
    live: () => live,
    takeLocks: () => locked ? null : () => undefined,
    beforeStop: () => undefined,
    tell: (_, line) => notices.push(line),
    start: (args) => starts.push(args),
  });
  return { service, starts, notices, root, busy: (v: boolean) => { busy = v; }, live: (v: boolean) => { live = v; }, lock: () => { locked = true; } };
}

function taskIn(root: string, deploy = true) {
  ensureLayout(root);
  writeReleaseConfig(root, { mode: deploy ? 'command' : 'merge', command: deploy ? 'node release.js' : '', skip: [], summary: '', timeout_sec: 30 });
  const task = setTaskStatus(root, newTask(root, { title: 'Собрать проект' }).id, 'doing');
  const release = (status: ReleaseStatus, reason?: string) => writeRelease(root, {
    task: task.id, status, base: '', head: 'test', started: nowIso(), pid: process.pid, reason,
  });
  return { task, release };
}

describe('chat requests for a restart', () => {
  it('takes the whole request, including dictation punctuation, without taking quoted or unrelated instructions', () => {
    expect(chatRestart('Пожалуйста, перезагрузи сервер QED.')).toEqual({ close: null });
    expect(chatRestart('Закрой задачу и перезагрузи сервер')).toEqual({ close: 'Закрой задачу' });
    expect(chatRestart('закрой задачу без выкладки, и перезапусти сервер QED!')).toEqual({ close: 'закрой задачу без выкладки' });
    for (const s of ['«Перезапусти сервер QED»', 'перезагрузи сервер', 'Не перезагрузи сервер QED', 'Перезапусти сервер QED\nпотом открой задачу', 'Объясни «перезапусти сервер QED»']) {
      expect(chatRestart(s), s).toBeNull();
    }
  });

  it('refuses a missing build or one that would replace a holder of live sessions', () => {
    const root = temp();
    expect(() => checkRestartBuild(root, false, 1, false)).toThrow('сборка QED не найдена');
    fs.mkdirSync(path.join(root, 'dist', 'server'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'cli.js'), '', 'utf8');
    fs.writeFileSync(path.join(root, 'dist', 'server', 'ptyhost.js'), 'export const PTY_HOST_PROTOCOL = 2;', 'utf8');
    expect(() => checkRestartBuild(root, false, 1, true)).toThrow('живые сессии могут закрыться');
    expect(() => checkRestartBuild(root, false, 1, false)).not.toThrow();
    expect(() => checkRestartBuild(root, false, 2, true)).not.toThrow();
  });

  it('coalesces requests and checks work and locks again when the detached process asks to stop', () => {
    const f = orderFixture();
    const r = f.service();
    f.busy(true);
    r.request();
    r.request();
    r.poll();
    expect(f.starts).toHaveLength(0);
    f.busy(false);
    r.poll();
    expect(f.starts).toHaveLength(1);
    f.busy(true);
    expect(r.accept(f.starts[0].id)).toBe('busy');
    f.busy(false);
    f.lock();
    expect(r.accept('someone else')).toBe('invalid');
    expect(r.accept(f.starts[0].id)).toBe('busy');
    r.request();
    r.poll();
    expect(f.starts).toHaveLength(1);
  });

  it('waits through the queue, a new server and the release, then consumes the order once', () => {
    const f = orderFixture();
    const { task, release } = taskIn(f.root);
    initCachedTestRepo(f.root);
    gitOk(['add', '.qed'], f.root);
    gitOk(['commit', '-qm', 'open task'], f.root);
    const first = f.service();
    expect(first.after(f.root, task, 'old-chat', 'Закрой задачу')).not.toBeNull();
    expect(first.after(f.root, task, 'old-chat', 'Закрой задачу')).toBeNull();
    first.heard('old-chat', 'Закрой задачу');
    writeTask(f.root, { ...task, status: 'done', merge: 'waiting' });
    first.turnEnded('old-chat');
    first.poll();
    f.live(false);
    const next = f.service();
    expect(next.projects()).toEqual([f.root]);
    next.poll();
    expect(f.starts).toEqual([]);
    f.busy(true);
    writeTask(f.root, { ...task, status: 'done', merge: 'none' });
    gitOk(['add', '.qed'], f.root);
    gitOk(['commit', '-qm', 'merge task'], f.root);
    release('running');
    next.poll();
    expect(f.starts).toEqual([]);
    release('ok');
    next.poll();
    expect(f.starts).toEqual([]);
    f.busy(false);
    next.poll();
    expect(f.starts).toHaveLength(1);
    expect(next.accept(f.starts[0].id)).toBe('accepted');
    expect(next.accept(f.starts[0].id)).toBe('invalid');
    const booting = f.service();
    booting.request();
    booting.poll();
    expect(f.notices.at(-1)).toContain('уже заказан');
    expect(f.starts).toHaveLength(1);
    next.stop();
  });

  it('reports a refusal, a merge failure or a failed release and drops each order', () => {
    const f = orderFixture();
    const { task, release } = taskIn(f.root);
    const r = f.service();
    r.after(f.root, task, 'chat', 'Закрой задачу');
    r.heard('chat', 'Закрой задачу');
    r.turnEnded('chat');
    r.poll();
    expect(f.notices.at(-1)).toContain('закрытие задачи не прошло');
    r.after(f.root, task, 'chat', 'Закрой задачу');
    writeTask(f.root, { ...task, status: 'done', merge: 'conflict' });
    r.poll();
    expect(f.notices.at(-1)).toContain('конфликт');
    r.after(f.root, task, 'chat', 'Закрой задачу');
    writeTask(f.root, { ...task, status: 'done' });
    release('failed', 'проверка выкладки вернула ошибку');
    f.busy(true);
    r.poll();
    expect(f.notices.at(-1)).toContain('проверка выкладки вернула ошибку');
    release('ok');
    f.busy(false);
    f.service().poll();
    expect(f.starts).toEqual([]);
  });

  it('rejects a main card left changed on disk after a failed commit', () => {
    const f = orderFixture();
    const { task } = taskIn(f.root, false);
    initCachedTestRepo(f.root);
    gitOk(['add', '.qed'], f.root);
    gitOk(['commit', '-qm', 'open task'], f.root);
    const r = f.service();
    r.after(f.root, task, 'chat', 'Закрой задачу');
    r.heard('chat', 'Закрой задачу');
    writeTask(f.root, { ...task, status: 'done' });
    r.turnEnded('chat');
    r.poll();
    expect(f.notices.at(-1)).toContain('не попали в основную ветку');
    expect(f.starts).toEqual([]);
  });
});

class KeptPty extends PtyManager {
  readonly keepsSessions = true;
  readonly ids = new Set(['claude', 'codex']);
  detach = vi.fn(async () => {});
  override liveIds() { return [...this.ids]; }
  override isLive(id: string) { return this.ids.has(id); }
  override kill(id: string) { return this.ids.delete(id); }
}

it('takes requests from both kinds of chat on the normal HTTP path and stops only for the restart worker', async () => {
  const root = temp();
  ensureLayout(root);
  const settingsFile = path.join(root, 'settings.json');
  const pty = new KeptPty();
  const starts: RestartArgs[] = [];
  const s = await startServer({ root, port: 0, settingsFile, recentFile: path.join(root, 'recent.json'), pty, watch: false, log: () => {}, restart: { start: (a) => starts.push(a) } });
  servers.push(s);
  for (const id of ['claude', 'codex'] as const) {
    s.app.sessions.register({
      session_id: id, task: null, agent: id, cwd: root, cols: 80, rows: 24, worktree: false,
      state: 'waiting', started: nowIso(), updated: nowIso(),
    });
    const sent = await fetch(`${s.url}/api/sessions/${id}/chat`, { method: 'POST', body: JSON.stringify({ text: 'Перезагрузи сервер QED.' }) });
    expect(sent.status).toBe(204);
  }
  s.app.serverRestart!.poll();
  expect(starts).toHaveLength(1);
  const stop = (id: string) => fetch(`${s.url}/api/shutdown?keep=1&restart=${id}`, { method: 'POST' });
  expect((await stop('invalid')).status).toBe(403);
  const releaseRequest = s.app.trackRequest();
  expect((await stop(starts[0].id)).status).toBe(409);
  releaseRequest();
  const r = await stop(starts[0].id);
  expect(r.status).toBe(202);
  expect(await r.json()).toMatchObject({ live: 2, kept: true });
  await vi.waitFor(() => expect(pty.detach).toHaveBeenCalledOnce());
  expect(pty.liveIds()).toEqual(['claude', 'codex']);
  expect(restartProject(restartFiles(settingsFile, s.port).project)).toEqual({ root });
});

describe('automatic stale-build server restart (T-437)', () => {
  it('waits for continuous idle window, retries after deferred busy, and never loops on a failed build hash', () => {
    const f = orderFixture();
    let now = 10_000;
    let allowed = true;
    const logs: string[] = [];
    const r = new ServerRestart({
      settingsFile: path.join(f.root, 'settings.json'),
      port: 2,
      running: () => ({ root: f.root, port: 2, serverPid: process.pid, launcherPid: 0 }),
      busy: () => busy,
      live: () => true,
      takeLocks: () => () => undefined,
      beforeStop: () => undefined,
      tell: (_, line) => f.notices.push(line),
      log: (line) => logs.push(line),
      canAutoRestart: () => allowed,
      autoIdleMs: 3_000,
      now: () => now,
      start: (args) => f.starts.push(args),
    });
    let busy = true;

    r.scheduleAuto('hash-1');
    expect(logs.at(-1)).toContain('автоперезапуск');
    r.poll();
    expect(f.starts).toHaveLength(0);

    // Idle starts at t=10_000, busy spike resets settle timer
    busy = false;
    r.poll();
    expect(f.starts).toHaveLength(0);
    now += 2_000;
    r.poll();
    expect(f.starts).toHaveLength(0);
    busy = true;
    r.poll();
    busy = false;
    now += 2_000;
    r.poll();
    expect(f.starts).toHaveLength(0);
    now += 3_000;
    r.poll();
    expect(f.starts).toHaveLength(1);

    // Worker deferred (409 busy during handoff) → autoHash stays pending and retries on next idle window
    const resFile = restartFiles(path.join(f.root, 'settings.json'), 2).result;
    fs.writeFileSync(resFile, JSON.stringify({ id: f.starts[0].id, at: now, status: 'deferred' }));
    r.poll();
    expect(f.starts).toHaveLength(1);
    now += 3_000;
    r.poll();
    expect(f.starts).toHaveLength(2);

    // Worker failed for hash-1 → never retries hash-1 again
    fs.writeFileSync(resFile, JSON.stringify({ id: f.starts[1].id, at: now, status: 'failed', message: 'ошибка' }));
    r.poll();
    r.scheduleAuto('hash-1');
    now += 10_000;
    r.poll();
    expect(f.starts).toHaveLength(2);

    // Newer build hash-2 IS scheduled once; disabling auto-restart blocks it until re-enabled
    allowed = false;
    r.scheduleAuto('hash-2');
    now += 10_000;
    r.poll();
    expect(f.starts).toHaveLength(2);

    allowed = true;
    r.poll();
    now += 3_000;
    r.poll();
    expect(f.starts).toHaveLength(3);
    expect(r.accept(f.starts[2].id)).toBe('accepted');
    r.stop();
  });

  it('auto-restarts on build.stale only in safe idle windows with terminal holder kept, and respects auto_restart setting', async () => {
    const root = temp();
    const buildDir = temp();
    ensureLayout(root);
    fs.mkdirSync(path.join(buildDir, 'dist', 'server'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, 'dist', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'dist', 'server', 'app.js'), 'export const v = 1;');
    fs.writeFileSync(path.join(buildDir, 'dist', 'shared', 'api.js'), 'export const r = 1;');
    fs.writeFileSync(path.join(buildDir, 'dist', 'cli.js'), 'cli');
    const pkgLock = path.join(buildDir, '.package-lock.json');
    fs.writeFileSync(pkgLock, '{}');

    const settingsFile = path.join(root, 'settings.json');
    const pty = new KeptPty();
    const starts: RestartArgs[] = [];
    const s = await startServer({
      root,
      port: 0,
      settingsFile,
      recentFile: path.join(root, 'recent.json'),
      pty,
      watch: false,
      log: () => {},
      buildCheck: true,
      buildCodeRoot: path.join(buildDir, 'dist'),
      buildPackages: pkgLock,
      buildEveryMs: 3_600_000,
      restart: { start: (a) => starts.push(a), autoIdleMs: 0 },
    });
    servers.push(s);

    // One running session + one limit-sleeping session: running must block auto-restart
    s.app.sessions.register({
      session_id: 'claude', task: null, agent: 'claude', cwd: root, cols: 80, rows: 24, worktree: false,
      state: 'running', started: nowIso(), updated: nowIso(),
    });
    s.app.sessions.register({
      session_id: 'codex', task: null, agent: 'codex', cwd: root, cols: 80, rows: 24, worktree: false,
      state: 'limit', started: nowIso(), updated: nowIso(),
    });

    // Simulate QED server release updating dist/server/app.js
    const appFile = path.join(buildDir, 'dist', 'server', 'app.js');
    fs.writeFileSync(appFile, 'export const v = 2;');
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(appFile, future, future);
    s.app.build.check();
    expect(s.app.build.state().stale).toBe(true);
    expect(s.app.serverRestart!.autoScheduled()).toBeTruthy();

    // Still busy while claude is running
    s.app.serverRestart!.poll();
    expect(starts).toHaveLength(0);

    // Turning auto_restart off cancels pending auto-restart even when idle
    const off = await fetch(`${s.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_restart: false }),
    });
    expect(off.status).toBe(200);
    s.app.sessions.register({
      session_id: 'claude', task: null, agent: 'claude', cwd: root, cols: 80, rows: 24, worktree: false,
      state: 'waiting', started: nowIso(), updated: nowIso(),
    });
    s.app.serverRestart!.poll();
    expect(starts).toHaveLength(0);

    // Re-enabling auto_restart while stale immediately schedules and runs in idle window (waiting + limit)
    const on = await fetch(`${s.url}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_restart: true }),
    });
    expect(on.status).toBe(200);
    s.app.serverRestart!.poll();
    expect(starts).toHaveLength(1);

    const r = await fetch(`${s.url}/api/shutdown?keep=1&restart=${starts[0].id}`, { method: 'POST' });
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ live: 2, kept: true });
    await vi.waitFor(() => expect(pty.detach).toHaveBeenCalledOnce());
    expect(pty.liveIds()).toEqual(['claude', 'codex']);
  });
});
