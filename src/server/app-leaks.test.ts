import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { END_REASON_TASK_CLOSED, type SessionInfo } from '../shared/api.js';
import { App } from './app.js';
import type { PtyBackend, PtySpawnOptions } from './pty.js';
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
});
