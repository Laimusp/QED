import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_TASK_CLOSED, type AgentKind, type SessionInfo } from '../shared/api.js';
import { commit, gitOk, worktreeAdd } from '../shared/git.js';
import { readTask, readSession, sessionsDir, writeRelease, writeSession, writeTask, worktreePath } from '../shared/store.js';
import { PtyManager } from './pty.js';
import { cliRunner, type Runner } from './runner.js';
import { startServer, type RunningServer } from './serve.js';
import { fakeRunner, makeRepo } from './server-testkit.js';
import { loadTask, loadTasks } from './state.js';

const servers: RunningServer[] = [];
async function board(root: string, pty: PtyManager, runner: Runner, watch = false) {
  const dir = path.join(sessionsDir(root), 'test-board-' + randomUUID());
  const server = await startServer({ root, pty, port: 0, runner, staticDir: null, mergeRetryMs: 0, watch,
    settingsFile: path.join(dir, 'settings.json'), recentFile: path.join(dir, 'recent.json'), log: () => {} });
  servers.push(server);
  return server.app;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('task sessions across checkouts and boards', () => {
  it('close requests wait through startup, an active turn and queued input', async () => {
    const root = makeRepo('qed-busy-turn-');
    const pty = new PtyManager();
    const fake = fakeRunner();
    const app = await board(root, pty, fake);
    const stamp = new Date().toISOString();
    const task = 'T-002';
    const sid = randomUUID();
    const s = app.sessions.register({ session_id: sid, task, state: 'starting', agent: 'codex', started: stamp, updated: stamp,
      cwd: root, worktree: false, cols: 80, rows: 24 }, root);
    vi.spyOn(pty, 'isLive').mockReturnValue(true);
    const driver = app.agents.of(s)!;
    vi.spyOn(driver, 'ready').mockReturnValue(true);
    const working = vi.spyOn(driver, 'busy').mockReturnValue(false);
    const queued = vi.spyOn(app.input, 'busy').mockReturnValue(false);
    const poll = async () => {
      await app.merges.requestClose(root, task);
      return fake.calls.at(-1)!;
    };
    expect(await poll()).toContain('--busy-session');
    s.state = 'running';
    expect(await poll()).toContain('--busy-session');
    s.state = 'waiting';
    working.mockReturnValue(true);
    expect(await poll()).toContain('--busy-session');
    working.mockReturnValue(false);
    queued.mockReturnValue(true);
    expect(await poll()).toContain('--busy-session');
    queued.mockReturnValue(false);
    expect(await poll()).toEqual(expect.arrayContaining(['--session', sid]));
  });

  it('two boards share one opening until the holder publishes a live PID', async () => {
    const root = makeRepo('qed-two-boards-');
    const pty = new PtyManager();
    const backend = fakeRunner();
    const a = await board(root, pty, backend);
    const b = await board(root, new PtyManager(), backend);
    const spawn = vi.spyOn(pty, 'spawn').mockReturnValue({ pid: 0 });
    vi.spyOn(pty, 'isLive').mockReturnValue(true);
    const req = { task: 'T-002', background: true };
    let resume!: () => void;
    backend.gates.start = new Promise<void>((resolve) => { resume = resolve; });
    const first = await a.openSession(req);
    try {
      await expect(b.openSession(req)).rejects.toMatchObject({ status: 409 });
    } finally { resume(); }
    await first.ready;
    await expect(b.openSession(req)).rejects.toMatchObject({ status: 409 });
    pty.emit('pid', first.session.session_id, process.pid);
    expect(await b.openSession(req)).toMatchObject({ status: 200, session: { session_id: first.session.session_id } });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(backend.calls.filter(([cmd]) => cmd === 'start')).toHaveLength(1);
  });

  it.each<AgentKind>(['claude', 'codex', 'antigravity'])('%s waits for the real merge, the release and withdrawal before closing and cleaning up', { timeout: 120_000 }, async (agent) => {
    vi.stubEnv('QED_EXIT_DELAY_MS', '0');
    const root = makeRepo('qed-close-turn-');
    const task = 'T-002';
    const wt = worktreePath(root, task);
    const sid = randomUUID();
    writeTask(root, { ...readTask(root, task), status: 'doing' });
    commit(root, 'в работе');
    worktreeAdd(root, wt, 'qed/' + task, 'HEAD');
    const pty = new PtyManager();
    const fake = fakeRunner();
    const cli = cliRunner();
    const checked: boolean[] = [];
    const runner: Runner = { async run(args, opts) {
      if (args[0] !== 'session-finish') return fake.run(args, opts);
      const out = await cli.run(args, opts);
      if (out.code === 0) checked.push(JSON.parse(out.stdout).settled);
      return out;
    }, shutdown: () => cli.shutdown?.() };
    const app = await board(root, pty, runner, true);
    const stamp = new Date().toISOString();
    const info: SessionInfo = { agent, session_id: sid, task, started: stamp, updated: stamp, state: 'running', cwd: wt, cols: 80, rows: 24, worktree: true, pid: process.pid };
    app.sessions.register(info, root);
    app.persistSession(info);
    const order: string[] = [];
    const driver = app.agents.of(info);
    if (driver) vi.spyOn(driver, 'prepareClose').mockImplementation(() => { order.push('disconnect'); });
    let live = true;
    vi.spyOn(pty, 'isLive').mockImplementation((id) => id === sid && live);
    vi.spyOn(pty, 'write').mockImplementation((_id, text) => { order.push(text); return true; });
    vi.spyOn(pty, 'kill').mockImplementation(() => { order.push('kill'); return true; });
    const hook = (event: 'user-prompt-submit' | 'stop') => app.ingestHook({ session_id: sid, task, cwd: wt, event, payload: { background_tasks: [] } });
    hook('user-prompt-submit');
    writeTask(wt, { ...readTask(wt, task), status: 'done' });
    commit(wt, 'закрытие в рабочей копии');
    expect(loadTask(root, task)?.merge).toBe('pending');
    expect(loadTasks(root).tasks.find((t) => t.id === task)?.merge).toBe('pending');
    // Both copies now say done and none. Git still has the work on a separate branch.
    fs.copyFileSync(path.join(wt, '.qed', 'tasks', task + '.md'), path.join(root, '.qed', 'tasks', task + '.md'));
    commit(root, 'карточка в основной папке');
    fs.writeFileSync(path.join(wt, 'task.txt'), 'код задачи');
    commit(wt, 'код в ветке');
    hook('stop');
    await vi.waitFor(() => expect(checked).toContain(false), { timeout: 30_000 });
    expect(order).toEqual([]);
    expect(loadTask(root, task)?.merge).toBe('pending');
    const receipt = path.join(sessionsDir(root), 'close', task + '.json');
    fs.writeFileSync(receipt, JSON.stringify({ kind: 'session', generation: 'test', task }));
    gitOk(['merge', '--no-edit', 'qed/' + task], root);
    const run = { task, started: stamp, base: '', head: '' };
    writeRelease(root, { ...run, status: 'failed', ended: stamp });
    await vi.waitFor(() => expect(loadTasks(root).tasks.find((t) => t.id === task)?.merge).toBe('none'));
    expect(fs.existsSync(wt)).toBe(true);
    expect(order).toEqual([]);
    writeRelease(root, { ...run, status: 'ok', ended: stamp });
    // Observe success before withdrawal. Release alone cannot close the session.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(order).toEqual([]);
    fs.unlinkSync(receipt);
    await vi.waitFor(() => expect(order).toEqual(driver ? ['disconnect', 'kill'] : ['/exit\r']), { timeout: 30_000 });
    expect(fs.existsSync(wt)).toBe(true);
    live = false;
    pty.emit('exit', sid, 0);
    await vi.waitFor(() => expect(fs.existsSync(wt)).toBe(false), { timeout: 30_000 });
    expect(app.sessions.get(sid)?.end_reason).toBe(END_REASON_TASK_CLOSED);
  });

  it('checks external session files on arrival and notices a process dying without another write', async () => {
    const root = makeRepo('qed-external-pid-');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const app = await board(root, new PtyManager(), fakeRunner(), true);
    const timer = intervals.mock.calls.find(([, delay]) => delay === 20_000)![0] as () => void;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { windowsHide: true, stdio: 'ignore' });
    const exit = once(child, 'exit');
    const stamp = new Date().toISOString();
    const dead = randomUUID();
    const alive = randomUUID();
    const session = { task: 'T-002', cwd: root, state: 'running' as const, updated: stamp, started: stamp };
    try {
      writeSession(root, { ...session, session_id: dead, pid: 999_999_999 });
      writeSession(root, { ...session, session_id: alive, pid: child.pid });
      await vi.waitFor(() => {
        expect(readSession(root, dead)?.state).toBe('ended');
        expect(app.sessions.get(alive)?.state).toBe('running');
      }, { timeout: 5_000 });
      child.kill();
      await exit;
      timer();
      expect(readSession(root, alive)).toMatchObject({ state: 'ended', pid: child.pid });
      expect(app.sessions.liveForIn(root, 'T-002')).toBeUndefined();
    } finally {
      if (!child.killed) child.kill();
      await exit;
    }
  });
});
