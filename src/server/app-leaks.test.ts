import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_TASK_CLOSED, type SessionInfo } from '../shared/api.js';
import type { StoredAccount } from '../shared/accounts.js';
import { App, type PtyMeta } from './app.js';
import { GEMINI_GROUP } from './helpers/agy.js';
import type { LimitSleepCoordinator } from './limit-sleep.js';
import type { AdoptedPty, PtyBackend, PtySpawnOptions } from './pty.js';
import type { LimitSleepGate } from './sleep.js';
import { SessionRegistry, TOMBSTONES_MAX } from './state.js';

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

function makeApp(pty: FakePty, opts: { endedPtyReleaseMs?: number; moveSettleMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-app-leaks-'));
  dirs.push(dir);
  const app = new App({
    port: 0,
    pty,
    watch: false,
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

    const internals = app as unknown as {
      moveTimers: Map<string, NodeJS.Timeout>;
      endedPtyTimers: Map<string, NodeJS.Timeout>;
      closedExitTimers: Map<string, NodeJS.Timeout>;
      profileDropTimers: Map<string, NodeJS.Timeout>;
    };
    expect(internals.moveTimers.size).toBe(1);
    expect(internals.endedPtyTimers.size).toBe(1);
    expect(internals.profileDropTimers.size).toBe(1);

    await app.shutdown();
    apps.pop();

    expect(internals.moveTimers.size).toBe(0);
    expect(internals.endedPtyTimers.size).toBe(0);
    expect(internals.closedExitTimers.size).toBe(0);
    expect(internals.profileDropTimers.size).toBe(0);
    expect(pty.has('ended-1')).toBe(false);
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
});
