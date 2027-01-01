import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_IDLE, END_REASON_KILLED, END_REASON_SHUTDOWN, END_REASON_TASK_CLOSED, type SessionInfo } from '../shared/api.js';
import type { StoredAccount } from '../shared/accounts.js';
import { newTask, readSession, writeSession, writeTask } from '../shared/store.js';
import { TRUST_STEP } from '../shared/trust.js';
import { App, type PtyMeta } from './app.js';
import { journalFile } from './chat/paths.js';
import { hostFiles as codexHostFiles } from './codex/session.js';
import { GEMINI_GROUP } from './helpers/agy.js';
import type { LimitSleepCoordinator } from './limit-sleep.js';
import type { AdoptedPty, PtyBackend, PtySpawnOptions } from './pty.js';
import type { RepoStateService } from './repo-state.js';
import type { Runner } from './runner.js';
import type { SessionHooksService } from './session-hooks.js';
import type { SessionLifecycleService } from './session-lifecycle.js';
import type { LimitSleepGate } from './sleep.js';
import { SessionRegistry, TOMBSTONES_MAX } from './state.js';
import { moveChat, spawnPty, switchStyle } from './sessions.js';
import type { TasksService } from './tasks-service.js';

class FakePty extends EventEmitter implements PtyBackend {
  readonly entries = new Map<string, { live: boolean; killed: boolean }>();
  readonly released: string[] = [];

  spawn(o: PtySpawnOptions): { pid: number } {
    this.entries.set(o.id, { live: true, killed: false });
    return { pid: 1234 };
  }
  has(id: string): boolean {
    return this.entries.has(id);
  }
  isLive(id: string): boolean {
    return this.entries.get(id)?.live === true;
  }
  pid(): number | undefined {
    return 1234;
  }
  wasKilled(id: string): boolean {
    return this.entries.get(id)?.killed === true;
  }
  liveIds(): string[] {
    return [...this.entries].filter(([, e]) => e.live).map(([id]) => id);
  }
  write(): boolean {
    return true;
  }
  resize(): boolean {
    return true;
  }
  scrollback(): Buffer {
    return Buffer.alloc(0);
  }
  async snapshot() {
    return null;
  }
  async screen() {
    return null;
  }
  kill(id: string): boolean {
    const e = this.entries.get(id);
    if (!e?.live) return false;
    e.killed = true;
    return true;
  }
  release(id: string): void {
    if (!this.entries.delete(id)) return;
    this.released.push(id);
  }
  killAll(): void {
    for (const id of this.liveIds()) this.kill(id);
  }
  triggerExit(id: string, code: number): void {
    const e = this.entries.get(id);
    if (e) e.live = false;
    this.emit('exit', id, code);
  }
  triggerSpawnError(id: string, msg: string): void {
    const e = this.entries.get(id);
    if (e) e.live = false;
    this.emit('spawn-error', id, msg);
    this.emit('exit', id, -1);
  }
}

const dirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeApp(pty: FakePty, opts: { endedPtyReleaseMs?: number; moveSettleMs?: number; runner?: Runner } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-app-leaks-'));
  dirs.push(dir);
  const app = new App({
    port: 0,
    pty,
    watch: false,
    mergeRetryMs: 0,
    recentFile: path.join(dir, 'recent.json'),
    settingsFile: path.join(dir, 'settings.json'),
    log: () => undefined,
    ...opts,
  });
  apps.push(app);
  return { app, dir };
}

function sessionInfo(id: string, cwd: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  const now = new Date().toISOString();
  return { session_id: id, task: null, state: 'waiting', started: now, updated: now, cwd, cols: 80, rows: 24, worktree: false, ...extra };
}

describe('App PTY release, shutdown timers & bounded collections (T-281)', () => {
  it('releases ended and crashed PTYs after endedPtyReleaseMs and immediately on spawn-error / task closed', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty, { endedPtyReleaseMs: 60 });

    // 1. Crashed session: kept briefly, then released automatically
    pty.spawn({ id: 'crashed-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('crashed-1', dir), dir);
    pty.triggerExit('crashed-1', 1);
    expect(pty.has('crashed-1')).toBe(true);
    await expect.poll(() => pty.has('crashed-1'), { timeout: 2_000 }).toBe(false);
    expect(pty.released).toContain('crashed-1');

    // 2. Spawn-error session: released immediately
    pty.spawn({ id: 'err-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('err-1', dir), dir);
    pty.triggerSpawnError('err-1', 'not found');
    expect(pty.has('err-1')).toBe(false);

    // 3. Session closed because its task closed: released immediately
    pty.spawn({ id: 'closed-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('closed-1', dir, { task: 'T-001' }), dir);
    app.sessions.endAs('closed-1', END_REASON_TASK_CLOSED);
    pty.triggerExit('closed-1', 0);
    expect(pty.has('closed-1')).toBe(false);
  });

  it('App.shutdown clears moveTimers, endedPtyTimers, closedExitTimers, and profileDropTimers', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty, { endedPtyReleaseMs: 60_000, moveSettleMs: 60_000 });
    const repo = path.join(dir, 'repo');
    const taskFile = path.join(repo, '.qed', 'tasks', 'T-001.md');
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
    const writeCard = (status: 'doing' | 'done') =>
      fs.writeFileSync(
        taskFile,
        `---\nid: T-001\ntitle: Закрытие\nstatus: ${status}\ncreated: 2026-12-31T00:00:00Z\nupdated: 2026-12-31T00:00:00Z\nparent: null\ndepends_on: []\nrelated: []\ntags: []\nfiles: []\ndecisions: []\nsessions: []\nlinked: true\nmerge: none\n---\n## Задача\nЗакрытие\n`,
      );
    writeCard('doing');
    app.root = repo;
    app.sessions.setRoot(repo);

    // Schedule moveTimer
    pty.spawn({ id: 'move-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('move-1', dir, { move: { to: null, name: 'Без проекта' } }), dir);
    app.pokeMove('move-1');

    // Schedule endedPtyTimer
    pty.spawn({ id: 'ended-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('ended-1', dir), dir);
    pty.triggerExit('ended-1', 0);

    // Schedule profileDropTimer (child antigravity subagent killed)
    pty.spawn({ id: 'sub-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('sub-1', dir, { parent_session: 'move-1', agent: 'antigravity' }), dir);
    app.killSession('sub-1');

    // Schedule real closedExitTimer via closing-turn hooks on a completed task
    const prevDelay = process.env.QED_EXIT_DELAY_MS;
    process.env.QED_EXIT_DELAY_MS = '60000';
    try {
      pty.spawn({ id: 'close-1', file: 'x', args: [], cwd: repo, env: {}, cols: 80, rows: 24 });
      app.sessions.register(sessionInfo('close-1', repo, { task: 'T-001', state: 'waiting' }), repo);
      app.ingestHook({ event: 'user-prompt-submit', session_id: 'close-1', task: 'T-001', cwd: repo, payload: { prompt: '/qed-done T-001' } });
      writeCard('done');
      app.ingestHook({ event: 'stop', session_id: 'close-1', task: 'T-001', cwd: repo, payload: {} });

      const lifecycle = (app as unknown as { sessionLifecycle: SessionLifecycleService }).sessionLifecycle as unknown as {
        moveTimers: Map<string, NodeJS.Timeout>;
        endedPtyTimers: Map<string, NodeJS.Timeout>;
        profileDropTimers: Map<string, NodeJS.Timeout>;
      };
      const hooks = (app as unknown as { sessionHooks: SessionHooksService }).sessionHooks as unknown as {
        closedExitTimers: Map<string, NodeJS.Timeout>;
      };
      expect(lifecycle.moveTimers.size).toBe(1);
      expect(lifecycle.endedPtyTimers.size).toBe(1);
      expect(hooks.closedExitTimers.size).toBe(1);
      expect(lifecycle.profileDropTimers.size).toBe(1);

      await app.shutdown();
      apps.pop();

      expect(lifecycle.moveTimers.size).toBe(0);
      expect(lifecycle.endedPtyTimers.size).toBe(0);
      expect(hooks.closedExitTimers.size).toBe(0);
      expect(lifecycle.profileDropTimers.size).toBe(0);
      expect(pty.has('ended-1')).toBe(false);
    } finally {
      if (prevDelay === undefined) delete process.env.QED_EXIT_DELAY_MS;
      else process.env.QED_EXIT_DELAY_MS = prevDelay;
    }
  });

  it('bounds SessionRegistry tombstones to TOMBSTONES_MAX', () => {
    const reg = new SessionRegistry();
    reg.setRoot('/repo');
    const total = TOMBSTONES_MAX + 50;
    for (let i = 0; i < total; i++) {
      const id = `s-${i}`;
      reg.register(sessionInfo(id, '/repo'), '/repo');
      reg.remove(id);
    }
    const tombstones = (reg as unknown as { tombstones: Set<string> }).tombstones;
    expect(tombstones.size).toBe(TOMBSTONES_MAX);
    expect(tombstones.has('s-0')).toBe(false);
    expect(tombstones.has(`s-${total - 1}`)).toBe(true);
  });

  it('keeps active sleeping per-account LimitSleepGates holding until accounts.dispose completes, forbids spawning new gates during shutdown, and detaches ChatHub listeners', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ limit_sleep: true }));
    const now = new Date().toISOString();
    const mkAccount = (id: string, label: string, priority: number): StoredAccount => ({
      id,
      agent: 'claude',
      label,
      storage: 'isolated',
      auth_method: 'claudeai',
      auth_kind: 'subscription',
      priority,
      auto_eligible: true,
      created_at: now,
    });
    app.accounts.store.upsert(mkAccount('claude-main0001', 'Основной', 1), { activate: true });
    app.accounts.store.upsert(mkAccount('claude-sec00001', 'Второй', 2));
    app.accounts.store.upsert(mkAccount('claude-sec00002', 'Третий', 3));
    // Antigravity account switch: live session still references the previous account_id while a newer account is active.
    app.accounts.store.upsert({
      id: 'agy-old00001',
      agent: 'antigravity',
      label: 'Старый AGY',
      storage: 'isolated',
      auth_method: 'google_browser',
      auth_kind: 'subscription',
      priority: 1,
      auto_eligible: true,
      created_at: now,
    });
    app.accounts.store.upsert(
      {
        id: 'agy-new00002',
        agent: 'antigravity',
        label: 'Новый AGY',
        storage: 'isolated',
        auth_method: 'google_browser',
        auth_kind: 'subscription',
        priority: 2,
        auto_eligible: true,
        created_at: now,
      },
      { activate: true },
    );

    // Register sessions on secondary Claude accounts and an Antigravity session on the previous account_id.
    pty.spawn({ id: 'sess-sec-1', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('sess-sec-1', dir, { account_id: 'claude-sec00001' }), dir);
    pty.spawn({ id: 'sess-sec-2', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('sess-sec-2', dir, { account_id: 'claude-sec00002' }), dir);
    pty.spawn({ id: 'sess-agy-old', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('sess-agy-old', dir, { agent: 'antigravity', account_id: 'agy-old00001' }), dir);

    const existingGate = app.sleepGateFor('claude', 'claude-sec00001');
    expect(existingGate).not.toBeNull();
    // Put the secondary Claude account's gate and the shared Antigravity gate into real active sleep.
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    expect(app.ingestLiveLimits({ session_id: 'sess-sec-1', windows: [{ kind: 'five_hour', used: 100, resets_at: resetsAt }] })).toBe(true);
    expect(existingGate!.current()).not.toBeNull();
    vi.spyOn(app.helpers, 'agyLimitsFor').mockResolvedValue({
      id: 'antigravity',
      fetched_at: now,
      windows: [{ group: GEMINI_GROUP, kind: 'five_hour', used: 100, resets_at: resetsAt }],
    });
    const agyGate = app.sleepOf('antigravity');
    expect(agyGate).not.toBeNull();
    await agyGate!.tick();
    expect(agyGate!.current()).not.toBeNull();
    const stopSpy = vi.spyOn(existingGate!, 'stop');

    const limitSleep = (app as unknown as { limitSleep: LimitSleepCoordinator }).limitSleep;
    const accountSleeps = (limitSleep as unknown as { accountSleeps: Map<string, LimitSleepGate> }).accountSleeps;
    expect(accountSleeps.size).toBe(1);

    // Verify ChatInteractionService attached all 5 ChatHub listeners before shutdown.
    expect(app.chat.listenerCount('asks')).toBeGreaterThanOrEqual(1);
    expect(app.chat.listenerCount('interrupted')).toBeGreaterThanOrEqual(1);
    expect(app.chat.listenerCount('progress')).toBeGreaterThanOrEqual(1);
    expect(app.chat.listenerCount('returned')).toBeGreaterThanOrEqual(1);
    expect(app.chat.listenerCount('user')).toBeGreaterThanOrEqual(1);

    // Pause `accounts.dispose()` mid-shutdown to simulate a concurrent `/hook/gate` request in the window.
    let reachedDispose!: () => void;
    const disposeReached = new Promise<void>((r) => {
      reachedDispose = r;
    });
    let releaseDispose!: () => void;
    const disposeHold = new Promise<void>((r) => {
      releaseDispose = r;
    });
    const origDispose = app.accounts.dispose.bind(app.accounts);
    vi.spyOn(app.accounts, 'dispose').mockImplementation(async () => {
      reachedDispose();
      await disposeHold;
      await origDispose();
    });
    const limitsFactorySpy = vi.spyOn(app.accounts, 'claudeLimitsFor');
    const earlyRespond = vi.fn();
    const midShutdownRespond = vi.fn();
    const agyEarlyRespond = vi.fn();
    const agyMidRespond = vi.fn();

    const shutdownPromise = app.shutdown();
    apps.pop();

    try {
      // Immediately after shutdown() starts (before any await): limitSleep.stop() has already run;
      // existing sleeping gates (secondary Claude + shared Antigravity after account switch) still hold calls;
      // no new secondary gate can be created.
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(app.sleepHold('sess-sec-1', earlyRespond)).not.toBeNull();
      expect(earlyRespond).not.toHaveBeenCalled();
      expect(app.sleepGateFor('antigravity', 'agy-old00001')).toBe(agyGate);
      expect(limitSleep.agentSleepHold('antigravity', 'sess-agy-old', agyEarlyRespond)).not.toBeNull();
      expect(agyEarlyRespond).not.toHaveBeenCalled();
      expect(app.sleepHold('sess-sec-2', () => undefined)).toBeNull();
      expect(app.sleepGateFor('claude', 'claude-sec00002')).toBeNull();
      expect(accountSleeps.size).toBe(1);

      await disposeReached;
      // During `await accounts.dispose()`: existing gates are stopped and still retained with their active sleep;
      // sleeping sessions keep being held, and no new gate can be created.
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(accountSleeps.has('claude:claude-sec00001')).toBe(true);
      expect(existingGate!.current()).not.toBeNull();
      expect(app.sleepHold('sess-sec-1', midShutdownRespond)).not.toBeNull();
      expect(midShutdownRespond).not.toHaveBeenCalled();
      expect(app.sleepGateFor('antigravity', 'agy-old00001')).toBe(agyGate);
      expect(limitSleep.agentSleepHold('antigravity', 'sess-agy-old', agyMidRespond)).not.toBeNull();
      expect(agyMidRespond).not.toHaveBeenCalled();
      expect(app.sleepHold('sess-sec-2', () => undefined)).toBeNull();
      expect(app.sleepGateFor('claude', 'claude-sec00002')).toBeNull();
      expect(accountSleeps.size).toBe(1);
      expect(limitsFactorySpy).not.toHaveBeenCalled();
    } finally {
      releaseDispose();
      pty.triggerExit('sess-sec-1', 0);
      pty.triggerExit('sess-sec-2', 0);
      pty.triggerExit('sess-agy-old', 0);
      await shutdownPromise;
    }

    // After shutdown completes: held calls were never released, per-account gates cleared,
    // still refuses creating new ones, and ChatHub listeners are detached.
    expect(earlyRespond).not.toHaveBeenCalled();
    expect(midShutdownRespond).not.toHaveBeenCalled();
    expect(agyEarlyRespond).not.toHaveBeenCalled();
    expect(agyMidRespond).not.toHaveBeenCalled();
    expect(accountSleeps.size).toBe(0);
    expect(app.sleepGateFor('claude', 'claude-sec00002')).toBeNull();
    expect(app.chat.listenerCount('asks')).toBe(0);
    expect(app.chat.listenerCount('interrupted')).toBe(0);
    expect(app.chat.listenerCount('progress')).toBe(0);
    expect(app.chat.listenerCount('returned')).toBe(0);
    expect(app.chat.listenerCount('user')).toBe(0);
  });

  it('stops limitSleep before the first shutdown await so late limits cannot wake a sleeping session during delayed beginShutdown', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ limit_sleep: true }));
    pty.spawn({ id: 'sess-begin-shutdown', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo('sess-begin-shutdown', dir), dir);

    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    app.sleep.start();
    expect(app.ingestLiveLimits({ session_id: 'sess-begin-shutdown', windows: [{ kind: 'five_hour', used: 100, resets_at: resetsAt }] })).toBe(true);
    expect(app.sleep.current()).not.toBeNull();

    const respond = vi.fn();
    expect(app.sleepHold('sess-begin-shutdown', respond)).not.toBeNull();
    expect(app.sessions.get('sess-begin-shutdown')?.asleep).toBe(app.sleep.current()!.until);

    const stopSpy = vi.spyOn(app.sleep, 'stop');
    let reachedBegin!: () => void;
    const beginReached = new Promise<void>((r) => {
      reachedBegin = r;
    });
    let releaseBegin!: () => void;
    const beginHold = new Promise<void>((r) => {
      releaseBegin = r;
    });
    const origBegin = app.subagents.beginShutdown.bind(app.subagents);
    vi.spyOn(app.subagents, 'beginShutdown').mockImplementation(async (keep) => {
      reachedBegin();
      await beginHold;
      await origBegin(keep);
    });

    const shutdownPromise = app.shutdown();
    apps.pop();

    try {
      await beginReached;
      // limitSleep.stop() must already have executed before beginShutdown() awaited.
      expect(stopSpy).toHaveBeenCalledTimes(1);

      // A late fresh limits push during beginShutdown() must NOT wake the gate or release the held session.
      const rolledReset = new Date(Date.now() + 5 * 3_600_000).toISOString();
      app.limits.ingestLive([{ kind: 'five_hour', used: 5, resets_at: rolledReset }]);
      expect(app.sleep.current()).not.toBeNull();
      expect(respond).not.toHaveBeenCalled();
      expect(app.sessions.get('sess-begin-shutdown')?.asleep).toBe(app.sleep.current()!.until);
    } finally {
      releaseBegin();
      pty.triggerExit('sess-begin-shutdown', 0);
      await shutdownPromise;
    }

    expect(respond).not.toHaveBeenCalled();
  });

  it('omits asleep from saved PTY metadata on shutdown({keep:true}) and strips stale asleep during adoptPtys', async () => {
    class KeepFakePty extends FakePty {
      readonly keepsSessions = true;
      readonly metas = new Map<string, unknown>();
      private adoptedList: AdoptedPty[] = [];
      constructor(adoptedList: AdoptedPty[] = []) {
        super();
        this.adoptedList = adoptedList;
      }
      setMeta(id: string, meta: unknown): void {
        this.metas.set(id, meta);
      }
      adopted(): AdoptedPty[] {
        return this.adoptedList;
      }
      async detach(): Promise<void> {}
    }

    // 1) shutdown({ keep: true }) must not persist ephemeral `asleep` into PTY metadata.
    const keepPty = new KeepFakePty();
    const { app, dir } = makeApp(keepPty);
    keepPty.spawn({ id: 'sess-keep-asleep', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    const staleUntil = new Date(Date.now() + 3_600_000).toISOString();
    app.sessions.register(sessionInfo('sess-keep-asleep', dir, { asleep: staleUntil }), dir);
    expect(app.ptyMeta('sess-keep-asleep').info?.asleep).toBeUndefined();

    await app.shutdown({ keep: true });
    apps.pop();

    const saved = keepPty.metas.get('sess-keep-asleep') as PtyMeta | undefined;
    expect(saved?.info?.session_id).toBe('sess-keep-asleep');
    expect(saved?.info?.asleep).toBeUndefined();

    // 2) adoptPtys() must also strip stale `asleep` from older server snapshots that persisted it.
    const legacyPty = new KeepFakePty([
      {
        id: 'sess-legacy-asleep',
        pid: 4321,
        live: true,
        killed: false,
        cols: 80,
        rows: 24,
        meta: {
          v: 1,
          root: dir,
          info: sessionInfo('sess-legacy-asleep', dir, { asleep: staleUntil }),
        },
      },
    ]);
    legacyPty.spawn({ id: 'sess-legacy-asleep', file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    const { app: app2 } = makeApp(legacyPty);
    expect(app2.adoptPtys()).toBe(1);
    expect(app2.sessions.get('sess-legacy-asleep')?.asleep).toBeUndefined();
    await app2.shutdown({ keep: true });
    apps.pop();
  });

  it('clears live repoState stateTimer, awayCloseTimer, and real tasksService awayReleasePolls on shutdown (T-427)', async () => {
    const pty = new FakePty();
    let releaseStarted = false;
    type RunOut = Awaited<ReturnType<Runner['run']>>;
    let finishRelease!: (r: RunOut) => void;
    const releasePromise = new Promise<RunOut>((resolve) => {
      finishRelease = resolve;
    });
    const fakeRunner: Runner = {
      run: (args) => {
        if (args[0] === 'release' && args[1] === 'run') {
          releaseStarted = true;
          return releasePromise;
        }
        return Promise.resolve({ code: 0, stdout: '{}', stderr: '' });
      },
    };
    const { app, dir } = makeApp(pty, { runner: fakeRunner });
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    fs.mkdirSync(path.join(repoA, '.qed', 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.qed', 'release'), { recursive: true });
    fs.mkdirSync(path.join(repoB, '.qed', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nrelease:\n  mode: command\n  command: echo deploy\n');
    fs.writeFileSync(path.join(repoB, '.qed', 'config.yaml'), 'version: 1\n');
    // Card in repoA with `merge: waiting` causes an away session there to start `awayCloseTimer`
    fs.writeFileSync(
      path.join(repoA, '.qed', 'tasks', 'T-007.md'),
      `---\nid: T-007\ntitle: В очереди слияния\nstatus: done\ncreated: 2026-12-31T00:00:00Z\nupdated: 2026-12-31T00:00:00Z\nparent: null\ndepends_on: []\nrelated: []\ntags: []\nfiles: []\ndecisions: []\nsessions: []\nlinked: true\nmerge: waiting\n---\n## Задача\nВ очереди слияния\n`,
    );
    // Previous release stopped at TRUST_STEP so `allowCommands` launches a real `releaseInBackground` interval
    fs.writeFileSync(
      path.join(repoA, '.qed', 'release', 'T-007.json'),
      JSON.stringify({
        task: 'T-007',
        status: 'failed',
        step: TRUST_STEP,
        started: '2026-12-31T00:00:00Z',
        ended: '2026-12-31T00:00:01Z',
        base: '',
        head: '',
      }),
    );

    const tasksSvc = (app as unknown as { tasksService: TasksService }).tasksService as unknown as {
      awayReleasePolls: Set<ReturnType<typeof setInterval>>;
    };
    const repoSvc = (app as unknown as { repoState: RepoStateService }).repoState as unknown as {
      stateTimer: ReturnType<typeof setTimeout> | null;
      awayCloseTimer: ReturnType<typeof setInterval> | null;
    };

    try {
      app.root = repoA;
      const trustRes = app.allowCommands({ repo: repoA, commands: [{ kind: 'release', command: 'echo deploy' }] });
      expect(trustRes.released).toEqual(['T-007']);
      expect(releaseStarted).toBe(true);
      expect(tasksSvc.awayReleasePolls.size).toBe(1);

      app.root = repoB;
      app.sessions.setRoot(repoB);
      pty.spawn({ id: 'away-1', file: 'x', args: [], cwd: repoA, env: {}, cols: 80, rows: 24 });
      const awayInfo = sessionInfo('away-1', repoA, { task: 'T-007', state: 'waiting' });
      app.sessions.register(awayInfo, repoA);
      app.publish(awayInfo);

      app.scheduleState(60_000);
      expect(repoSvc.stateTimer).not.toBeNull();
      expect(repoSvc.awayCloseTimer).not.toBeNull();
      expect(tasksSvc.awayReleasePolls.size).toBe(1);

      // shutdown() must clear the real awayReleasePolls interval BEFORE the deferred runner resolves
      await app.shutdown();
      apps.pop();

      expect(repoSvc.stateTimer).toBeNull();
      expect(repoSvc.awayCloseTimer).toBeNull();
      expect(tasksSvc.awayReleasePolls.size).toBe(0);
    } finally {
      finishRelease({ code: 0, stdout: '{}', stderr: '' });
      await new Promise((r) => setTimeout(r, 10));
    }
  });

  it('settles pending restartPty promises and blocks deferred respawn on shutdown (T-427)', async () => {
    // 1) Restart waiting for old PTY exit when shutdown() runs: promise settles with 409 and respawn never runs
    const pty1 = new FakePty();
    const { app: app1, dir: dir1 } = makeApp(pty1);
    pty1.spawn({ id: 'r-wait', file: 'x', args: [], cwd: dir1, env: {}, cols: 80, rows: 24 });
    app1.sessions.register(sessionInfo('r-wait', dir1), dir1);
    let respawn1 = 0;
    const p1 = app1.restartPty('r-wait', () => {
      respawn1++;
    });
    expect(app1.restarting('r-wait')).toBe(true);
    const stop1 = app1.shutdown();
    apps.pop();
    await expect(p1).rejects.toMatchObject({ status: 409 });
    pty1.triggerExit('r-wait', 0);
    await stop1;
    expect(respawn1).toBe(0);
    expect(app1.restarting('r-wait')).toBe(false);

    // 2) Old PTY exits synchronously right before shutdown() (setImmediate queued): deferred respawn must not run
    const pty2 = new FakePty();
    const { app: app2, dir: dir2 } = makeApp(pty2);
    pty2.spawn({ id: 'r-imm', file: 'x', args: [], cwd: dir2, env: {}, cols: 80, rows: 24 });
    app2.sessions.register(sessionInfo('r-imm', dir2), dir2);
    let respawn2 = 0;
    const p2 = app2.restartPty('r-imm', () => {
      respawn2++;
    });
    pty2.triggerExit('r-imm', 0);
    const stop2 = app2.shutdown();
    apps.pop();
    await expect(p2).rejects.toMatchObject({ status: 409 });
    await stop2;
    await new Promise((r) => setImmediate(r));
    expect(respawn2).toBe(0);

    // 3) Async prepare() in flight when shutdown() begins: respawn must not run after prepare() settles
    const pty3 = new FakePty();
    const { app: app3, dir: dir3 } = makeApp(pty3);
    pty3.spawn({ id: 'r-prep', file: 'x', args: [], cwd: dir3, env: {}, cols: 80, rows: 24 });
    app3.sessions.register(sessionInfo('r-prep', dir3), dir3);
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((r) => {
      enteredPrepare = r;
    });
    let releasePrepare!: () => void;
    const prepareHold = new Promise<void>((r) => {
      releasePrepare = r;
    });
    let respawn3 = 0;
    const p3 = app3.restartPty(
      'r-prep',
      () => {
        respawn3++;
      },
      'смена профиля',
      async () => {
        enteredPrepare();
        await prepareHold;
      },
    );
    pty3.triggerExit('r-prep', 0);
    await prepareEntered;
    const stop3 = app3.shutdown();
    apps.pop();
    releasePrepare();
    await expect(p3).rejects.toMatchObject({ status: 409 });
    await stop3;
    expect(respawn3).toBe(0);

    // 4) restartPty() called after shutdown began rejects immediately without calling respawn
    let respawn4 = 0;
    await expect(
      app3.restartPty('r-after', () => {
        respawn4++;
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(respawn4).toBe(0);

    // 5) Shutdown occurring while async respawn() is already in flight settles the promise immediately and never emits pty-restart
    const pty5 = new FakePty();
    const { app: app5, dir: dir5 } = makeApp(pty5);
    pty5.spawn({ id: 'r-respawn', file: 'x', args: [], cwd: dir5, env: {}, cols: 80, rows: 24 });
    app5.sessions.register(sessionInfo('r-respawn', dir5), dir5);
    let enteredRespawn!: () => void;
    const respawnEntered = new Promise<void>((r) => {
      enteredRespawn = r;
    });
    let releaseRespawn!: () => void;
    const respawnHold = new Promise<void>((r) => {
      releaseRespawn = r;
    });
    const ptyRestarts5: string[] = [];
    app5.on('pty-restart', (id) => ptyRestarts5.push(id));
    const p5 = app5.restartPty('r-respawn', async () => {
      enteredRespawn();
      await respawnHold;
    });
    pty5.triggerExit('r-respawn', 0);
    await respawnEntered;
    const stop5 = app5.shutdown();
    apps.pop();
    // Must reject with 409 BEFORE respawnHold even resolves (because pendingRestartRuns keeps entry until finally)
    await expect(p5).rejects.toMatchObject({ status: 409 });
    await stop5;
    releaseRespawn();
    await new Promise((r) => setImmediate(r));
    expect(ptyRestarts5).toEqual([]);

    // 6) Real switchStyle -> spawnPty interrupted by shutdown during async resolveForLaunch never spawns a new PTY
    const pty6 = new FakePty();
    const spawnSpy = vi.spyOn(pty6, 'spawn');
    const { app: app6, dir: dir6 } = makeApp(pty6);
    const repo6 = path.join(dir6, 'repo');
    fs.mkdirSync(path.join(repo6, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo6, '.qed', 'config.yaml'), 'version: 1\n');
    app6.root = repo6;
    app6.sessions.setRoot(repo6);
    const sid6 = '66666666-6666-4666-8666-666666666666';
    pty6.spawn({ id: sid6, file: 'x', args: [], cwd: repo6, env: {}, cols: 80, rows: 24 });
    app6.sessions.register(sessionInfo(sid6, repo6, { chat: true, state: 'waiting' }), repo6);
    expect(spawnSpy).toHaveBeenCalledTimes(1);

    let enteredResolve!: () => void;
    const resolveEntered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    let releaseResolve!: () => void;
    const resolveHold = new Promise<void>((r) => {
      releaseResolve = r;
    });
    vi.spyOn(app6.accounts, 'resolveForLaunch').mockImplementation(async () => {
      enteredResolve();
      await resolveHold;
      return { account: null, accountId: null, env: {} };
    });
    const ptyRestarts6: string[] = [];
    app6.on('pty-restart', (id) => ptyRestarts6.push(id));

    const switchingStyle = switchStyle(app6, sid6, { style: 'sut' });
    pty6.triggerExit(sid6, 0);
    await resolveEntered;
    const stop6 = app6.shutdown();
    apps.pop();
    releaseResolve();
    await expect(switchingStyle).rejects.toMatchObject({ status: 409 });
    await stop6;
    await new Promise((r) => setImmediate(r));
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(ptyRestarts6).toEqual([]);

    // 7) Promise.reject(undefined) / throw undefined inside prepare() or respawn() still rejects restartPty (not resolves)
    const pty7 = new FakePty();
    const { app: app7, dir: dir7 } = makeApp(pty7);
    pty7.spawn({ id: 'r-undef-prep', file: 'x', args: [], cwd: dir7, env: {}, cols: 80, rows: 24 });
    app7.sessions.register(sessionInfo('r-undef-prep', dir7), dir7);
    const pPrepUndef = app7.restartPty(
      'r-undef-prep',
      () => undefined,
      'test',
      () => Promise.reject(undefined),
    );
    pty7.triggerExit('r-undef-prep', 0);
    await expect(pPrepUndef).rejects.toBeUndefined();

    pty7.spawn({ id: 'r-undef-resp', file: 'x', args: [], cwd: dir7, env: {}, cols: 80, rows: 24 });
    app7.sessions.register(sessionInfo('r-undef-resp', dir7), dir7);
    const pRespUndef = app7.restartPty('r-undef-resp', () => Promise.reject(undefined));
    pty7.triggerExit('r-undef-resp', 0);
    await expect(pRespUndef).rejects.toBeUndefined();
  });

  it('calls driven agent prepareClose strictly before pty.kill during restartPty (D-2026-11-23-T264, T-427)', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    const sid = '77777777-7777-4777-8777-777777777771';
    pty.spawn({ id: sid, file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo(sid, dir, { agent: 'codex', chat: true, state: 'waiting' }), dir);

    const driver = app.agents.get('codex')!;
    const order: string[] = [];
    vi.spyOn(driver, 'prepareClose').mockImplementation(() => {
      order.push('prepareClose');
    });
    const origKill = pty.kill.bind(pty);
    vi.spyOn(pty, 'kill').mockImplementation((id) => {
      order.push('kill');
      return origKill(id);
    });

    const p = app.restartPty(sid, () => undefined);
    expect(order).toEqual(['prepareClose', 'kill']);
    pty.triggerExit(sid, 0);
    await p;

    // On a dead PTY, prepareClose must NOT be invoked
    order.length = 0;
    await expect(app.restartPty(sid, () => undefined)).rejects.toMatchObject({ status: 409 });
    expect(order).toEqual(['kill']);
  });

  it('awaits driver.spawn in moveLiveDriven and aborts codex/agy driver spawn on shutdown before registering or spawning PTY (T-427)', async () => {
    // 1) moveChat on a live driven (codex) chat awaits driver.spawn, passes stopping via gone(), and emits no pty-restart on shutdown
    const pty1 = new FakePty();
    const { app: app1, dir: dir1 } = makeApp(pty1);
    const repoA = path.join(dir1, 'repo-a');
    const repoB = path.join(dir1, 'repo-b');
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(path.join(r, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(r, '.qed', 'config.yaml'), 'version: 1\n');
    }
    app1.root = repoA;
    app1.sessions.setRoot(repoA);
    const sid1 = '88888888-8888-4888-8888-888888888881';
    pty1.spawn({ id: sid1, file: 'x', args: [], cwd: repoA, env: {}, cols: 80, rows: 24 });
    app1.sessions.register(sessionInfo(sid1, repoA, { agent: 'codex', chat: true, state: 'waiting', codex_thread: 'thr-1' }), repoA);

    const codexDriver1 = app1.agents.get('codex')!;
    let enteredMoveSpawn!: () => void;
    const moveSpawnEntered = new Promise<void>((r) => {
      enteredMoveSpawn = r;
    });
    let releaseMoveSpawn!: () => void;
    const moveSpawnHold = new Promise<void>((r) => {
      releaseMoveSpawn = r;
    });
    let goneBeforeStop: boolean | undefined;
    let goneAfterStop: boolean | undefined;
    vi.spyOn(codexDriver1, 'spawn').mockImplementation(async (_app, _root, _info, opts) => {
      goneBeforeStop = opts.gone?.();
      enteredMoveSpawn();
      await moveSpawnHold;
      goneAfterStop = opts.gone?.();
      return !goneAfterStop;
    });
    const restarts1: string[] = [];
    app1.on('pty-restart', (id) => restarts1.push(id));

    await moveChat(app1, sid1, { to: repoB });
    pty1.triggerExit(sid1, 0);
    await moveSpawnEntered;
    // Because moveLiveDriven awaits driver.spawn, restarting() stays true and pty-restart has NOT fired yet
    expect(app1.restarting(sid1)).toBe(true);
    expect(goneBeforeStop).toBe(false);
    expect(restarts1).toEqual([]);

    const stop1 = app1.shutdown();
    apps.pop();
    releaseMoveSpawn();
    await stop1;
    await new Promise((r) => setImmediate(r));
    expect(goneAfterStop).toBe(true);
    expect(restarts1).toEqual([]);

    // 2) Real CodexDriver.spawn and AgyDriver.spawn abort on app.stopping before registering session or spawning PTY
    for (const agent of ['codex', 'antigravity'] as const) {
      const pty = new FakePty();
      const spawnSpy = vi.spyOn(pty, 'spawn');
      const { app, dir } = makeApp(pty);
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
      app.root = repo;
      app.sessions.setRoot(repo);

      let enteredResolve!: () => void;
      const resolveEntered = new Promise<void>((r) => {
        enteredResolve = r;
      });
      let releaseResolve!: () => void;
      const resolveHold = new Promise<void>((r) => {
        releaseResolve = r;
      });
      vi.spyOn(app.accounts, 'resolveForLaunch').mockImplementation(async () => {
        enteredResolve();
        await resolveHold;
        return { account: null, accountId: null, env: {} };
      });

      const sid = agent === 'codex' ? '88888888-8888-4888-8888-888888888882' : '88888888-8888-4888-8888-888888888883';
      const info = sessionInfo(sid, repo, { agent, chat: true, state: 'starting' });
      const driver = app.agents.get(agent)!;
      const spawning = driver.spawn(app, repo, info, {}, 'чат');
      await resolveEntered;
      const stopping = app.shutdown();
      apps.pop();
      releaseResolve();

      expect(await spawning).toBe(false);
      await stopping;
      expect(app.sessions.has(sid)).toBe(false);
      expect(spawnSpy).not.toHaveBeenCalled();
    }
  });

  it('rejects openChat, resumeChat and wakeIdleSession with 409 when driver.spawn returns false on shutdown, restoring asleep state on wake (T-427)', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
    app.root = repo;
    app.sessions.setRoot(repo);

    const codexDriver = app.agents.get('codex')!;
    vi.spyOn(app.agents, 'available').mockReturnValue(true);
    vi.spyOn(codexDriver, 'spawn').mockResolvedValue(false);

    // 1) openChat: driver.spawn returns false -> 409 (not 201)
    await expect(app.openSession({ task: null, agent: 'codex' })).rejects.toMatchObject({ status: 409 });

    // 2) resumeChat: driver.spawn returns false -> 409 (not 201)
    const resumeId = '99999999-9999-4999-8999-999999999991';
    const now = new Date().toISOString();
    writeSession(repo, {
      session_id: resumeId,
      task: null,
      chat: true,
      agent: 'codex',
      codex_thread: 'thr-resume',
      state: 'ended',
      started: now,
      updated: now,
      ended: now,
      end_reason: 'exit',
      cwd: repo,
    });
    await expect(app.openSession({ task: null, resume: resumeId })).rejects.toMatchObject({ status: 409 });

    // 3) wakeIdleSession: driver.spawn returns false -> 409 AND restores previous idle-asleep session state
    const wakeId = '99999999-9999-4999-8999-999999999992';
    const asleepInfo = sessionInfo(wakeId, repo, {
      agent: 'codex',
      chat: true,
      codex_thread: 'thr-wake',
      state: 'ended',
      ended: now,
      end_reason: END_REASON_IDLE,
      exit_code: 0,
    });
    app.sessions.register(asleepInfo, repo);
    const restarts: string[] = [];
    app.on('pty-restart', (id) => restarts.push(id));

    await expect(app.wakeIdleSession(wakeId)).rejects.toMatchObject({ status: 409 });
    expect(app.sessions.get(wakeId)).toMatchObject({
      state: 'ended',
      ended: now,
      end_reason: END_REASON_IDLE,
      exit_code: 0,
    });
    expect(restarts).toEqual([]);
  });

  it('CodexDriver.spawn cleans up host spec files on abort after writeHostSpec and on pty.spawn failure (T-427)', async () => {
    // 1) Abort during prepareOutgoing (after writeHostSpec already wrote the spec file) removes spec file and skips register/spawn
    const pty1 = new FakePty();
    const spawnSpy1 = vi.spyOn(pty1, 'spawn');
    const { app: app1, dir: dir1 } = makeApp(pty1);
    const repo1 = path.join(dir1, 'repo');
    fs.mkdirSync(path.join(repo1, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo1, '.qed', 'config.yaml'), 'version: 1\n');
    app1.root = repo1;
    app1.sessions.setRoot(repo1);
    const sid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const files1 = codexHostFiles(sid1);

    let enteredPrep!: () => void;
    const prepEntered = new Promise<void>((r) => {
      enteredPrep = r;
    });
    let releasePrep!: () => void;
    const prepHold = new Promise<void>((r) => {
      releasePrep = r;
    });
    let rolledBack = false;
    vi.spyOn(app1, 'prepareOutgoing').mockImplementation(async () => {
      enteredPrep();
      await prepHold;
      return {
        text: 'hello',
        rollback: async () => {
          rolledBack = true;
        },
      };
    });

    const codex1 = app1.agents.get('codex')!;
    const spawning1 = codex1.spawn(app1, repo1, sessionInfo(sid1, repo1, { agent: 'codex', chat: true, state: 'starting' }), { prompt: 'hello' }, 'чат');
    await prepEntered;
    // Spec file was written before prepareOutgoing
    expect(fs.existsSync(files1.spec)).toBe(true);

    const stop1 = app1.shutdown();
    apps.pop();
    releasePrep();

    expect(await spawning1).toBe(false);
    await stop1;
    expect(rolledBack).toBe(true);
    expect(fs.existsSync(files1.spec)).toBe(false);
    expect(app1.sessions.has(sid1)).toBe(false);
    expect(spawnSpy1).not.toHaveBeenCalled();

    // 2) Synchronous pty.spawn throw cleans up spec file written by writeHostSpec
    const pty2 = new FakePty();
    vi.spyOn(pty2, 'spawn').mockImplementation(() => {
      throw new Error('spawn boom');
    });
    const { app: app2, dir: dir2 } = makeApp(pty2);
    const repo2 = path.join(dir2, 'repo');
    fs.mkdirSync(path.join(repo2, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo2, '.qed', 'config.yaml'), 'version: 1\n');
    app2.root = repo2;
    app2.sessions.setRoot(repo2);
    const sid2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const files2 = codexHostFiles(sid2);

    const codex2 = app2.agents.get('codex')!;
    await expect(
      codex2.spawn(app2, repo2, sessionInfo(sid2, repo2, { agent: 'codex', chat: true, state: 'starting' }), {}, 'чат'),
    ).rejects.toMatchObject({ status: 500 });
    expect(fs.existsSync(files2.spec)).toBe(false);
  });

  it('aborts foreground & background task openSession cleanly when driver.spawn returns false on shutdown (T-427)', async () => {
    const setupTaskRepo = (dir: string) => {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, '.qed', 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\nparallel:\n  mode: off\n');
      const card = newTask(repo, { title: 'Задача для теста остановки' });
      const runner: Runner = {
        run: async (args) => {
          if (args[0] === 'start') {
            const idx = args.indexOf('--session');
            const sid = idx >= 0 ? args[idx + 1] : '';
            if (sid) {
              const now = new Date().toISOString();
              writeSession(repo, { session_id: sid, task: card.id, state: 'running', started: now, updated: now, cwd: repo });
            }
            return { code: 0, stdout: '{}', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };
      return { repo, card, runner };
    };

    // 1) Foreground task openSession: driver.spawn returns false on shutdown -> 409, ended on disk, not registered
    const pty1 = new FakePty();
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-task-stop-fg-'));
    dirs.push(dir1);
    const { repo: repo1, card: card1, runner: runner1 } = setupTaskRepo(dir1);
    const app1 = new App({
      port: 0,
      pty: pty1,
      watch: false,
      mergeRetryMs: 0,
      runner: runner1,
      recentFile: path.join(dir1, 'recent.json'),
      settingsFile: path.join(dir1, 'settings.json'),
      log: () => undefined,
    });
    apps.push(app1);
    app1.root = repo1;
    app1.sessions.setRoot(repo1);
    vi.spyOn(app1.agents, 'available').mockReturnValue(true);
    let fgSid = '';
    vi.spyOn(app1.agents.get('codex')!, 'spawn').mockImplementation(async (_app, _root, info) => {
      fgSid = info.session_id;
      return false;
    });

    await expect(app1.openSession({ task: card1.id, agent: 'codex' })).rejects.toMatchObject({ status: 409 });
    expect(fgSid).not.toBe('');
    expect(app1.sessions.has(fgSid)).toBe(false);
    expect(readSession(repo1, fgSid)).toMatchObject({ state: 'ended', end_reason: END_REASON_SHUTDOWN });

    // 2) Background task openSession: driver.spawn returns false on shutdown -> cleaned from registry, ended on disk, no pty-restart
    const pty2 = new FakePty();
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-task-stop-bg-'));
    dirs.push(dir2);
    const { repo: repo2, card: card2, runner: runner2 } = setupTaskRepo(dir2);
    const app2 = new App({
      port: 0,
      pty: pty2,
      watch: false,
      mergeRetryMs: 0,
      runner: runner2,
      recentFile: path.join(dir2, 'recent.json'),
      settingsFile: path.join(dir2, 'settings.json'),
      log: () => undefined,
    });
    apps.push(app2);
    app2.root = repo2;
    app2.sessions.setRoot(repo2);
    vi.spyOn(app2.agents, 'available').mockReturnValue(true);
    vi.spyOn(app2.agents.get('codex')!, 'spawn').mockImplementation(async () => {
      // Simulate server stopping mid-launch
      (app2 as unknown as { ctx: { stopping: boolean } }).ctx.stopping = true;
      return false;
    });
    const restarts2: string[] = [];
    app2.on('pty-restart', (id) => restarts2.push(id));

    const opened = await app2.openSession({ task: card2.id, agent: 'codex', background: true });
    expect(opened.status).toBe(201);
    await opened.ready;
    const bgSid = opened.session.session_id;
    expect(app2.sessions.has(bgSid)).toBe(false);
    expect(app2.isStarting(bgSid)).toBe(false);
    expect(readSession(repo2, bgSid)).toMatchObject({ state: 'ended', end_reason: END_REASON_SHUTDOWN });
    expect(restarts2).toEqual([]);
  });

  it('aborts prepare(signal) on killSession, holds the restart queue until prepare settles, and preserves the journal after reopening (T-427)', async () => {
    const pty = new FakePty();
    const spawnSpy = vi.spyOn(pty, 'spawn');
    const { app, dir } = makeApp(pty);
    const prevClaudeHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_HOME = path.join(dir, 'claude-home');
    try {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
      app.root = repo;
      app.sessions.setRoot(repo);

      const sid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
      const jFile = journalFile(repo, sid);
      fs.mkdirSync(path.dirname(jFile), { recursive: true });
      const originalJournal =
        `${JSON.stringify({ type: 'user', uuid: 'u-1', message: { role: 'user', content: 'привет' } })}\n` +
        `${JSON.stringify({ type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', message: { role: 'assistant', content: [{ type: 'text', text: 'ответ' }] } })}\n`;
      fs.writeFileSync(jFile, originalJournal, 'utf8');

      pty.spawn({ id: sid, file: 'x', args: [], cwd: repo, env: {}, cols: 80, rows: 24 });
      const info = sessionInfo(sid, repo, { chat: true, state: 'waiting' });
      app.sessions.register(info, repo);
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      let enteredPrepare!: () => void;
      const prepareEntered = new Promise<void>((r) => {
        enteredPrepare = r;
      });
      let releasePrepare!: () => void;
      const prepareHold = new Promise<void>((r) => {
        releasePrepare = r;
      });
      let receivedSignal: AbortSignal | null = null;
      let respawnCalls = 0;
      let restartSettled = false;
      const restarts: string[] = [];
      app.on('pty-restart', (id) => restarts.push(id));

      const restarting = app
        .restartPty(
          sid,
          async () => {
            respawnCalls++;
            await spawnPty(app, repo, info, ['--resume', sid], 'чат', null, true, { existing: true });
          },
          'откат не выполнен',
          async (signal) => {
            receivedSignal = signal;
            enteredPrepare();
            await prepareHold;
            // Mirrors ChatRewindService's assertActive() before mutating the journal
            if (signal.aborted) return;
            fs.appendFileSync(jFile, `${JSON.stringify({ type: 'qed-rewind', cut: 'a-1' })}\n`, 'utf8');
          },
        )
        .finally(() => {
          restartSettled = true;
        });
      pty.triggerExit(sid, 0);
      await prepareEntered;

      // Deleting the session while prepare() is awaiting aborts signal immediately,
      // but holds the restart lock/queue until prepare() actually finishes.
      app.killSession(sid);
      expect(receivedSignal).not.toBeNull();
      expect(receivedSignal!.aborted).toBe(true);
      await new Promise((r) => setImmediate(r));
      expect(restartSettled).toBe(false);
      expect(app.restarting(sid)).toBe(true);

      // Reopening the same chat while prepare() is still settling waits on restartWaitOf(sid) before spawning.
      const reopened = app.openSession({ task: null, resume: sid });
      await new Promise((r) => setImmediate(r));
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      // Once prepare() exits after observing signal.aborted, restartPty rejects, respawn never runs,
      // reopening proceeds cleanly, and the journal remains intact.
      releasePrepare();
      await expect(restarting).rejects.toMatchObject({ status: 409 });
      expect(respawnCalls).toBe(0);
      expect(restarts).toEqual([]);

      const opened = await reopened;
      expect(opened.status).toBe(201);
      expect(spawnSpy).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(jFile, 'utf8')).toBe(originalJournal);

      // Defense-in-depth: direct spawnPty({ existing: true }) on a deleted session refuses without re-registering or spawning
      app.killSession(sid);
      await expect(spawnPty(app, repo, info, ['--resume', sid], 'чат', null, true, { existing: true })).rejects.toMatchObject({ status: 409 });
      expect(app.sessions.has(sid)).toBe(false);
      expect(spawnSpy).toHaveBeenCalledTimes(2);

      // End-to-end ChatRewindService.rewindChat: killing session while rewind prepare() is paused aborts signal,
      // holds input.exclusive + restartWaits until prepare exits, skips writeRewindMark, and keeps journal intact on reopen.
      const sid2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
      const jFile2 = journalFile(repo, sid2);
      const originalJournal2 =
        `${JSON.stringify({ type: 'user', uuid: 'u-1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'раз' } })}\n` +
        `${JSON.stringify({ type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', timestamp: '2026-01-01T00:00:02Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ответ 1' }] } })}\n` +
        `${JSON.stringify({ type: 'user', uuid: 'u-2', parentUuid: 'a-1', timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: 'два' } })}\n` +
        `${JSON.stringify({ type: 'assistant', uuid: 'a-2', parentUuid: 'u-2', timestamp: '2026-01-01T00:00:04Z', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'ответ 2' }] } })}\n`;
      fs.writeFileSync(jFile2, originalJournal2, 'utf8');
      pty.spawn({ id: sid2, file: 'x', args: [], cwd: repo, env: {}, cols: 80, rows: 24 });
      const info2 = sessionInfo(sid2, repo, { chat: true, state: 'waiting' });
      app.sessions.register(info2, repo);
      app.startChat(info2);
      await app.chat.whenReady(sid2);
      const assistantItem = app.chat.items(sid2).find((i) => i.kind === 'text' && i.text === 'ответ 1');
      expect(assistantItem).toBeDefined();

      let enteredRewindPrep!: () => void;
      const rewindPrepEntered = new Promise<void>((r) => {
        enteredRewindPrep = r;
      });
      let releaseRewindPrep!: () => void;
      const rewindPrepHold = new Promise<void>((r) => {
        releaseRewindPrep = r;
      });
      const origRestart = app.restartPty.bind(app);
      const restartSpy = vi.spyOn(app, 'restartPty').mockImplementation((id, respawn, what, prepare) =>
        origRestart(id, respawn, what, async (signal) => {
          enteredRewindPrep();
          await rewindPrepHold;
          await prepare?.(signal);
        }),
      );
      let rewindSettled = false;
      const rewinding = app
        .rewindChat(sid2, { to: assistantItem!.id, files: false })
        .finally(() => {
          rewindSettled = true;
        });
      // Wait for restartPty to kill the old PTY, then emit exit
      await vi.waitFor(() => expect(restartSpy).toHaveBeenCalledTimes(1));
      pty.triggerExit(sid2, 0);
      await rewindPrepEntered;

      app.killSession(sid2);
      await new Promise((r) => setImmediate(r));
      expect(rewindSettled).toBe(false);
      expect(app.input.busy(sid2)).toBe(true);
      expect(app.restarting(sid2)).toBe(true);

      const spawnsBeforeReopen2 = spawnSpy.mock.calls.length;
      const reopened2 = app.openSession({ task: null, resume: sid2 });
      await new Promise((r) => setImmediate(r));
      expect(spawnSpy.mock.calls.length).toBe(spawnsBeforeReopen2);

      releaseRewindPrep();
      await expect(rewinding).rejects.toMatchObject({ status: 409 });
      expect(app.input.busy(sid2)).toBe(false);
      const opened2 = await reopened2;
      expect(opened2.status).toBe(201);
      expect(fs.readFileSync(jFile2, 'utf8')).toBe(originalJournal2);
      pty.triggerExit(sid2, 0);
    } finally {
      if (prevClaudeHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = prevClaudeHome;
    }
  });

  it('aborts foreground, background and resumed Claude launches cleanly on shutdown without leaving running disk records (T-427)', async () => {
    const setupClaudeTaskRepo = (dir: string) => {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, '.qed', 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\nparallel:\n  mode: off\n');
      const card = newTask(repo, { title: 'Задача Claude для теста остановки' });
      let startedSid = '';
      const runner: Runner = {
        run: async (args) => {
          if (args[0] === 'start') {
            const idx = args.indexOf('--session');
            const sid = idx >= 0 ? args[idx + 1] : '';
            if (sid) {
              startedSid = sid;
              const now = new Date().toISOString();
              // Mirrors `qed start --session`: writes state='running' with NO pid
              writeSession(repo, { session_id: sid, task: card.id, state: 'running', started: now, updated: now, cwd: repo });
            }
            return { code: 0, stdout: '{}', stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };
      return { repo, card, runner, getStartedSid: () => startedSid };
    };

    // 1) Foreground Claude task launch interrupted during accounts.resolveForLaunch by shutdown
    const pty1 = new FakePty();
    const spawnSpy1 = vi.spyOn(pty1, 'spawn');
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-stop-fg-'));
    dirs.push(dir1);
    const { repo: repo1, card: card1, runner: runner1, getStartedSid: getSid1 } = setupClaudeTaskRepo(dir1);
    const app1 = new App({
      port: 0,
      pty: pty1,
      watch: false,
      mergeRetryMs: 0,
      runner: runner1,
      recentFile: path.join(dir1, 'recent.json'),
      settingsFile: path.join(dir1, 'settings.json'),
      log: () => undefined,
    });
    apps.push(app1);
    app1.root = repo1;
    app1.sessions.setRoot(repo1);
    vi.spyOn(app1.agents, 'available').mockReturnValue(true);
    let entered1!: () => void;
    const resolveEntered1 = new Promise<void>((r) => {
      entered1 = r;
    });
    let release1!: () => void;
    const resolveHold1 = new Promise<void>((r) => {
      release1 = r;
    });
    vi.spyOn(app1.accounts, 'resolveForLaunch').mockImplementation(async () => {
      entered1();
      await resolveHold1;
      return { account: null, accountId: null, env: {} };
    });

    const opening1 = app1.openSession({ task: card1.id, agent: 'claude' });
    await Promise.race([resolveEntered1, opening1]);
    const stop1 = app1.shutdown();
    apps.pop();
    release1();
    await expect(opening1).rejects.toMatchObject({ status: 409 });
    await stop1;
    const sid1 = getSid1();
    expect(sid1).not.toBe('');
    expect(app1.sessions.has(sid1)).toBe(false);
    expect(spawnSpy1).not.toHaveBeenCalled();
    expect(readSession(repo1, sid1)).toMatchObject({ state: 'ended', end_reason: END_REASON_SHUTDOWN });

    // 2) Background Claude task launch interrupted during accounts.resolveForLaunch by shutdown
    const pty2 = new FakePty();
    const spawnSpy2 = vi.spyOn(pty2, 'spawn');
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-stop-bg-'));
    dirs.push(dir2);
    const { repo: repo2, card: card2, runner: runner2 } = setupClaudeTaskRepo(dir2);
    const app2 = new App({
      port: 0,
      pty: pty2,
      watch: false,
      mergeRetryMs: 0,
      runner: runner2,
      recentFile: path.join(dir2, 'recent.json'),
      settingsFile: path.join(dir2, 'settings.json'),
      log: () => undefined,
    });
    apps.push(app2);
    app2.root = repo2;
    app2.sessions.setRoot(repo2);
    vi.spyOn(app2.agents, 'available').mockReturnValue(true);
    let entered2!: () => void;
    const resolveEntered2 = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const resolveHold2 = new Promise<void>((r) => {
      release2 = r;
    });
    vi.spyOn(app2.accounts, 'resolveForLaunch').mockImplementation(async () => {
      entered2();
      await resolveHold2;
      return { account: null, accountId: null, env: {} };
    });
    const restarts2: string[] = [];
    app2.on('pty-restart', (id) => restarts2.push(id));

    const opened2 = await app2.openSession({ task: card2.id, agent: 'claude', background: true });
    expect(opened2.status).toBe(201);
    const bgSid = opened2.session.session_id;
    await Promise.race([resolveEntered2, opened2.ready]);
    const stop2 = app2.shutdown();
    apps.pop();
    release2();
    await opened2.ready;
    await stop2;
    expect(app2.sessions.has(bgSid)).toBe(false);
    expect(app2.isStarting(bgSid)).toBe(false);
    expect(spawnSpy2).not.toHaveBeenCalled();
    expect(restarts2).toEqual([]);
    expect(readSession(repo2, bgSid)).toMatchObject({ state: 'ended', end_reason: END_REASON_SHUTDOWN });

    // 3) Resumed Claude chat interrupted during accounts.resolveForLaunch preserves prior ended state in registry & on disk
    const pty3 = new FakePty();
    const spawnSpy3 = vi.spyOn(pty3, 'spawn');
    const { app: app3, dir: dir3 } = makeApp(pty3);
    const prevClaudeHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_HOME = path.join(dir3, 'claude-home');
    try {
      const repo3 = path.join(dir3, 'repo');
      fs.mkdirSync(path.join(repo3, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo3, '.qed', 'config.yaml'), 'version: 1\n');
      app3.root = repo3;
      app3.sessions.setRoot(repo3);

      const resumeId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
      const now = new Date().toISOString();
      const prevDisk = {
        session_id: resumeId,
        task: null,
        chat: true,
        state: 'ended' as const,
        started: now,
        updated: now,
        ended: now,
        end_reason: 'exit',
        cwd: repo3,
      };
      writeSession(repo3, prevDisk);
      const prevInfo = sessionInfo(resumeId, repo3, { chat: true, state: 'ended', ended: now, end_reason: 'exit' });
      app3.sessions.register(prevInfo, repo3);
      const jFile = journalFile(repo3, resumeId);
      fs.mkdirSync(path.dirname(jFile), { recursive: true });
      fs.writeFileSync(jFile, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } })}\n`);

      let entered3!: () => void;
      const resolveEntered3 = new Promise<void>((r) => {
        entered3 = r;
      });
      let release3!: () => void;
      const resolveHold3 = new Promise<void>((r) => {
        release3 = r;
      });
      vi.spyOn(app3.accounts, 'resolveForLaunch').mockImplementation(async () => {
        entered3();
        await resolveHold3;
        return { account: null, accountId: null, env: {} };
      });

      const resuming3 = app3.openSession({ task: null, resume: resumeId });
      await Promise.race([resolveEntered3, resuming3]);
      const stop3 = app3.shutdown();
      apps.pop();
      release3();
      await expect(resuming3).rejects.toMatchObject({ status: 409 });
      await stop3;
      expect(spawnSpy3).not.toHaveBeenCalled();
      expect(app3.sessions.get(resumeId)).toMatchObject({ state: 'ended', end_reason: 'exit' });
      expect(readSession(repo3, resumeId)).toMatchObject({ state: 'ended', end_reason: 'exit' });
    } finally {
      if (prevClaudeHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = prevClaudeHome;
    }
  });

  it('passes gone to driver.spawn during wakeIdleSession and does not re-register or restore a session killed mid-wake (T-427)', async () => {
    const pty = new FakePty();
    const spawnSpy = vi.spyOn(pty, 'spawn');
    const { app, dir } = makeApp(pty);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
    app.root = repo;
    app.sessions.setRoot(repo);

    const wakeId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    const now = new Date().toISOString();
    const asleep = sessionInfo(wakeId, repo, {
      agent: 'codex',
      chat: true,
      codex_thread: 'thr-wake-kill',
      state: 'ended',
      ended: now,
      end_reason: END_REASON_IDLE,
      exit_code: 0,
    });
    app.sessions.register(asleep, repo);

    let enteredResolve!: () => void;
    const resolveEntered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    let releaseResolve!: () => void;
    const resolveHold = new Promise<void>((r) => {
      releaseResolve = r;
    });
    vi.spyOn(app.accounts, 'resolveForLaunch').mockImplementation(async () => {
      enteredResolve();
      await resolveHold;
      return { account: null, accountId: null, env: {} };
    });
    const restarts: string[] = [];
    app.on('pty-restart', (id) => restarts.push(id));

    const waking = app.wakeIdleSession(wakeId);
    await resolveEntered;

    // User closes the tab while CodexDriver.spawn is awaiting async preparation
    app.killSession(wakeId);
    expect(app.sessions.has(wakeId)).toBe(false);

    releaseResolve();
    await expect(waking).rejects.toMatchObject({ status: 409 });
    expect(app.sessions.has(wakeId)).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(restarts).toEqual([]);
    expect(readSession(repo, wakeId)).toMatchObject({ state: 'ended', end_reason: END_REASON_KILLED });
  });

  it('cleans up driven agent driver registry when restartPty cancels after old PTY exit without spawning a new PTY (T-427)', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    const sid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    pty.spawn({ id: sid, file: 'x', args: [], cwd: dir, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo(sid, dir, { agent: 'codex', chat: true, state: 'waiting' }), dir);

    const codexSessions = (app.agents.get('codex') as unknown as { sessions: { create: (id: string, port: number) => unknown; has: (id: string) => boolean } }).sessions;
    codexSessions.create(sid, 41234);
    expect(codexSessions.has(sid)).toBe(true);

    let enteredRespawn!: () => void;
    const respawnEntered = new Promise<void>((r) => {
      enteredRespawn = r;
    });
    let releaseRespawn!: () => void;
    const respawnHold = new Promise<void>((r) => {
      releaseRespawn = r;
    });

    const restarting = app.restartPty(sid, async () => {
      enteredRespawn();
      await respawnHold;
    });
    // Old PTY exits through the restart branch (which bypasses onPtyExit's agentDrivers().onPtyExit)
    pty.triggerExit(sid, 0);
    await respawnEntered;
    expect(codexSessions.has(sid)).toBe(true);

    // Cancelling before a replacement PTY spawns must clean up the stale driver entry
    app.killSession(sid);
    await expect(restarting).rejects.toMatchObject({ status: 409 });
    expect(codexSessions.has(sid)).toBe(false);
    releaseRespawn();
    await new Promise((r) => setImmediate(r));
  });

  it('resumes a past task conversation in background without deadlocking on restartWaitOf(past) and releases locks (T-427)', async () => {
    const pty = new FakePty();
    const spawnSpy = vi.spyOn(pty, 'spawn');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-bg-past-'));
    dirs.push(dir);
    const prevClaudeHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_HOME = path.join(dir, 'claude-home');
    try {
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, '.qed', 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\nparallel:\n  mode: off\n');
      const pastId = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
      const card = writeTask(repo, { ...newTask(repo, { title: 'Задача с прошлым разговором' }), status: 'doing', sessions: [pastId] });
      const now = new Date().toISOString();
      writeSession(repo, {
        session_id: pastId,
        task: card.id,
        state: 'ended',
        started: now,
        updated: now,
        ended: now,
        end_reason: 'exit',
        cwd: repo,
      });
      const jFile = journalFile(repo, pastId);
      fs.mkdirSync(path.dirname(jFile), { recursive: true });
      fs.writeFileSync(jFile, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'привет' } })}\n`);

      const runner: Runner = { run: async () => ({ code: 0, stdout: '{}', stderr: '' }) };
      const app = new App({
        port: 0,
        pty,
        watch: false,
        mergeRetryMs: 0,
        runner,
        recentFile: path.join(dir, 'recent.json'),
        settingsFile: path.join(dir, 'settings.json'),
        log: () => undefined,
      });
      apps.push(app);
      app.root = repo;
      app.sessions.setRoot(repo);
      vi.spyOn(app.agents, 'available').mockReturnValue(true);
      vi.spyOn(app.accounts, 'resolveForLaunch').mockResolvedValue({ account: null, accountId: null, env: {} });

      const opened = await app.openSession({ task: card.id, agent: 'claude', background: true });
      expect(opened.status).toBe(201);
      expect(opened.session.session_id).toBe(pastId);
      expect(opened.ready).toBeDefined();

      // Must complete promptly without deadlocking on `restartWaits.get(pastId)` installed by `beginStarting`
      await opened.ready;
      await new Promise((r) => setImmediate(r));
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(spawnSpy.mock.calls[0][0].id).toBe(pastId);
      expect(app.isStarting(pastId)).toBe(false);
      expect(app.restartWaitOf(pastId)).toBeUndefined();
      expect((app as unknown as { sessionLifecycle: SessionLifecycleService }).sessionLifecycle.hasOpeningOrRestartWaits()).toBe(false);
      // Allow clean teardown without 3s FakePty wait
      pty.triggerExit(pastId, 0);
    } finally {
      if (prevClaudeHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = prevClaudeHome;
    }
  });

  it('aborts child Claude subagent spawnPty when parent session closes during async resolveForLaunch (T-427)', async () => {
    const pty = new FakePty();
    const spawnSpy = vi.spyOn(pty, 'spawn');
    const { app, dir } = makeApp(pty);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.qed', 'config.yaml'), 'version: 1\n');
    app.root = repo;
    app.sessions.setRoot(repo);

    const parentId = '11111111-1111-4111-8111-111111111101';
    const childId = '11111111-1111-4111-8111-111111111102';
    app.sessions.register(sessionInfo(parentId, repo, { chat: true, state: 'waiting' }), repo);
    const childInfo = sessionInfo(childId, repo, { parent_session: parentId, state: 'starting', subagent_depth: 1 });

    let entered!: () => void;
    const resolveEntered = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const resolveHold = new Promise<void>((r) => {
      release = r;
    });
    vi.spyOn(app.accounts, 'resolveForLaunch').mockImplementation(async () => {
      entered();
      await resolveHold;
      return { account: null, accountId: null, env: {} };
    });

    const spawning = spawnPty(app, repo, childInfo, ['--session-id', childId], 'субагент', null, true, { silent: true, readOnly: false });
    await Promise.race([resolveEntered, spawning]);
    app.killSession(parentId);
    release();

    await expect(spawning).rejects.toMatchObject({ status: 409 });
    expect(app.sessions.has(childId)).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('ignores late driver.spawn errors in moveLiveDriven after chat was closed and reopened under the same id (T-427)', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(path.join(r, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(r, '.qed', 'config.yaml'), 'version: 1\n');
    }
    app.root = repoA;
    app.sessions.setRoot(repoA);

    const sid = '22222222-2222-4222-8222-222222222201';
    pty.spawn({ id: sid, file: 'x', args: [], cwd: repoA, env: {}, cols: 80, rows: 24 });
    app.sessions.register(sessionInfo(sid, repoA, { agent: 'codex', chat: true, state: 'waiting', codex_thread: 'thr-move' }), repoA);

    let entered!: () => void;
    const spawnEntered = new Promise<void>((r) => {
      entered = r;
    });
    let rejectSpawn!: (err: Error) => void;
    const spawnHold = new Promise<boolean>((_res, rej) => {
      rejectSpawn = rej;
    });
    vi.spyOn(app.agents.get('codex')!, 'spawn').mockImplementation(async () => {
      entered();
      return spawnHold;
    });

    await moveChat(app, sid, { to: repoB });
    pty.triggerExit(sid, 0);
    await spawnEntered;

    // Close old chat and immediately reopen a fresh live instance under the same sid
    app.killSession(sid);
    const reopened = sessionInfo(sid, repoB, { agent: 'codex', chat: true, state: 'waiting', codex_thread: 'thr-move' });
    app.sessions.register(reopened, repoB);
    writeSession(repoB, {
      session_id: sid,
      task: null,
      chat: true,
      agent: 'codex',
      codex_thread: 'thr-move',
      state: 'waiting',
      started: reopened.started,
      updated: reopened.updated,
      cwd: repoB,
    });

    // Late rejection from the old move attempt must not mark the new session crashed or overwrite disk
    rejectSpawn(new Error('late codex boom'));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(app.sessions.get(sid)).toBe(reopened);
    expect(reopened.state).toBe('waiting');
    expect(readSession(repoB, sid)?.state).toBe('waiting');
  });

  it('pins ownership of an unowned disk-loaded idle session during wakeIdleSession across project switches and restores unowned on failure (T-427)', async () => {
    const pty = new FakePty();
    const { app, dir } = makeApp(pty);
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(path.join(r, '.qed', 'sessions'), { recursive: true });
      fs.writeFileSync(path.join(r, '.qed', 'config.yaml'), 'version: 1\n');
    }
    const wakeId = '33333333-3333-4333-8333-333333333301';
    const now = new Date().toISOString();
    const file = {
      session_id: wakeId,
      task: null,
      chat: true,
      agent: 'codex' as const,
      codex_thread: 'thr-unowned',
      state: 'ended' as const,
      started: now,
      updated: now,
      ended: now,
      end_reason: END_REASON_IDLE,
      cwd: repoA,
    };
    app.root = repoA;
    app.sessions.setRoot(repoA);
    app.sessions.applyFile(file, repoA);
    expect(app.sessions.isOwned(wakeId)).toBe(false);

    let entered!: () => void;
    const spawnEntered = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const spawnHold = new Promise<void>((r) => {
      release = r;
    });
    let goneAfterDrop: boolean | undefined;
    const codexDriver = app.agents.get('codex')!;
    const spawnMock = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (_app, _root, info, opts) => {
      entered();
      await spawnHold;
      goneAfterDrop = opts.gone?.();
      info.state = 'waiting';
      return true;
    });

    const waking = app.wakeIdleSession(wakeId);
    await spawnEntered;
    // Project switch triggers dropUnowned(); pinned session must NOT be evicted
    app.sessions.setRoot(repoB);
    app.sessions.dropUnowned();
    expect(app.sessions.has(wakeId)).toBe(true);
    release();

    const woke = await waking;
    expect(goneAfterDrop).toBe(false);
    expect(woke.state).toBe('waiting');
    expect(app.sessions.isOwned(wakeId)).toBe(true);

    // On failure, unowned ownership and idle-asleep metadata are cleanly restored
    const wakeId2 = '33333333-3333-4333-8333-333333333302';
    app.root = repoA;
    app.sessions.setRoot(repoA);
    app.sessions.applyFile({ ...file, session_id: wakeId2 }, repoA);
    expect(app.sessions.isOwned(wakeId2)).toBe(false);
    spawnMock.mockRejectedValueOnce(new Error('wake failed'));
    await expect(app.wakeIdleSession(wakeId2)).rejects.toThrow('wake failed');
    expect(app.sessions.isOwned(wakeId2)).toBe(false);
    expect(app.sessions.get(wakeId2)).toMatchObject({ state: 'ended', end_reason: END_REASON_IDLE });
  });
});
