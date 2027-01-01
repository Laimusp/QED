import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '../shared/api.js';
import { newTask, writeActiveMerge, writeSession, writeTask } from '../shared/store.js';
import { App } from './app.js';
import type { PtyBackend, PtySpawnOptions } from './pty.js';
import type { RepoStateService } from './repo-state.js';
import { readRecent } from './repos.js';
import type { Runner } from './runner.js';
import type { WatchEvent, Watcher, startWatcher } from './watcher.js';

interface FakeWatcherRecord {
  root: string;
  onEvent: (e: WatchEvent) => void;
  onReady?: () => void;
  closed: boolean;
  closeCalls: number;
  closeError: Error | null;
  onBeforeClose?: () => void;
  watcher: Watcher;
}

class StubPty extends EventEmitter implements PtyBackend {
  spawn(_o: PtySpawnOptions): { pid: number } {
    return { pid: 1234 };
  }
  has(): boolean {
    return false;
  }
  isLive(): boolean {
    return false;
  }
  pid(): number | undefined {
    return undefined;
  }
  wasKilled(): boolean {
    return false;
  }
  liveIds(): string[] {
    return [];
  }
  write(): boolean {
    return false;
  }
  resize(): boolean {
    return false;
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
  kill(): boolean {
    return false;
  }
  release(): void {}
  killAll(): void {}
}

const dirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeProject(parent: string, name: string): string {
  const root = path.join(parent, name);
  fs.mkdirSync(path.join(root, '.qed', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(root, '.qed', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'version: 1\n');
  return root;
}

function makeApp(dir: string, opts: { runner?: Runner } = {}) {
  const watchers: FakeWatcherRecord[] = [];
  const app = new App({
    port: 0,
    pty: new StubPty(),
    watch: true,
    mergeRetryMs: 0,
    recentFile: path.join(dir, 'recent.json'),
    settingsFile: path.join(dir, 'settings.json'),
    log: () => undefined,
    ...opts,
  });
  const repoSvc = (app as unknown as { repoState: RepoStateService }).repoState;
  (repoSvc as unknown as { createWatcher: typeof startWatcher }).createWatcher = (root, onEvent, _log, onReady) => {
    let cachedClose: Promise<void> | null = null;
    const rec: FakeWatcherRecord = {
      root,
      onEvent,
      onReady,
      closed: false,
      closeCalls: 0,
      closeError: null,
      watcher: {
        addCheckout: () => undefined,
        dropCheckout: () => undefined,
        close: () => {
          rec.closeCalls++;
          // Mimics real Watcher.close() / chokidar: once close() starts, the instance is permanently marked closed
          // and caches its rejection so calling close() again on the same dead instance can never succeed.
          if (cachedClose) return cachedClose;
          rec.closed = true;
          rec.onBeforeClose?.();
          cachedClose = rec.closeError ? Promise.reject(rec.closeError) : Promise.resolve();
          // Avoid unhandled rejection noise if the cached promise is inspected only on explicit await
          cachedClose.catch(() => undefined);
          return cachedClose;
        },
      },
    };
    watchers.push(rec);
    return rec.watcher;
  };
  apps.push(app);
  return { app, watchers, repoSvc };
}

describe('RepoStateService watcher serialization, stale-event isolation & closeWatcher errors (T-427)', () => {
  it('closes the first watcher on concurrent setRepo(A) calls and drops late session events from A after switching to B', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');
    const { app, watchers } = makeApp(dir);

    // Two concurrent initial opens of A must serialize and never orphan the first watcher
    await Promise.all([app.setRepo(repoA), app.setRepo(repoA)]);
    expect(watchers).toHaveLength(2);
    expect(watchers[0].root).toBe(repoA);
    expect(watchers[1].root).toBe(repoA);
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].closed).toBe(false);

    // Switching to B closes the second watcher of A and activates B's watcher
    await app.setRepo(repoB);
    expect(watchers).toHaveLength(3);
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].closed).toBe(true);
    expect(watchers[2].root).toBe(repoB);
    expect(watchers[2].closed).toBe(false);

    // Late session file event and ready callback from stale watchers of A must NOT register A's session in B
    const now = new Date().toISOString();
    const sessAId = '11111111-1111-4111-8111-111111111111';
    writeSession(repoA, {
      session_id: sessAId,
      task: null,
      state: 'waiting',
      started: now,
      updated: now,
      cwd: repoA,
      pid: process.pid,
    });
    const fileA = path.join(repoA, '.qed', 'sessions', `${sessAId}.json`);
    watchers[0].onEvent({ kind: 'session', event: 'add', path: fileA, checkout: repoA });
    watchers[1].onEvent({ kind: 'session', event: 'change', path: fileA, checkout: repoA });
    watchers[0].onReady?.();
    watchers[1].onReady?.();

    expect(app.sessions.get(sessAId)).toBeUndefined();
    expect(app.sessions.list().some((s) => s.session_id === sessAId)).toBe(false);

    // Active watcher of B still delivers B's own session events normally
    const sessBId = '22222222-2222-4222-8222-222222222222';
    writeSession(repoB, {
      session_id: sessBId,
      task: null,
      state: 'waiting',
      started: now,
      updated: now,
      cwd: repoB,
      pid: process.pid,
    });
    const fileB = path.join(repoB, '.qed', 'sessions', `${sessBId}.json`);
    watchers[2].onEvent({ kind: 'session', event: 'add', path: fileB, checkout: repoB });

    expect(app.sessions.get(sessBId)?.session_id).toBe(sessBId);
    expect(app.sessions.rootOf(sessBId)).toBe(repoB);
  });

  it('re-validates isProject(root) after trustGit() before closing the active watcher and after closeWatcher() restoring prevRoot watcher', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-rm-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');
    const repoC = makeProject(dir, 'repo-c');
    const cardA = newTask(repoA, { title: 'Старая карточка A' });
    const { app, watchers, repoSvc } = makeApp(dir);

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);

    // 1) config.yaml disappears while waiting on trustGit(repoB): active watcher of repoA is never closed
    let enteredTrust!: () => void;
    const trustEntered = new Promise<void>((r) => {
      enteredTrust = r;
    });
    let releaseTrust!: () => void;
    const trustHold = new Promise<void>((r) => {
      releaseTrust = r;
    });
    const trustSpy = vi.spyOn(repoSvc, 'trustGit').mockImplementation(async () => {
      enteredTrust();
      await trustHold;
    });

    const switchB = app.setRepo(repoB);
    await trustEntered;
    fs.rmSync(path.join(repoB, '.qed', 'config.yaml'));
    releaseTrust();

    await expect(switchB).rejects.toMatchObject({ status: 400, body: { code: 'no-qed' } });
    expect(app.root).toBe(repoA);
    expect(watchers).toHaveLength(1);
    expect(watchers[0].closed).toBe(false);
    trustSpy.mockRestore();

    // 2) config.yaml of repoC disappears during closeWatcher(): switch fails 400 and a fresh watcher is restored for repoA
    // Disk cache already holds old config and old card from setRepo(repoA)
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Старая карточка A']);
    expect(app.config.ai.link_timeout_sec).toBe(240);

    const broadcasts: ServerMessage[] = [];
    const onBroadcast = (msg: ServerMessage) => broadcasts.push(msg);
    app.on('message', onBroadcast);

    watchers[0].onBeforeClose = () => {
      fs.rmSync(path.join(repoC, '.qed', 'config.yaml'));
      // Mutate repoA config and card during the unwatched closeWatcher() gap
      fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 333\n');
      writeTask(repoA, { ...cardA, title: 'Обновлённая карточка A' });
    };
    await expect(app.setRepo(repoC)).rejects.toMatchObject({ status: 400, body: { code: 'no-qed' } });
    expect(app.root).toBe(repoA);
    expect(watchers[0].closed).toBe(true);
    expect(watchers).toHaveLength(2);
    expect(watchers[1].root).toBe(repoA);
    expect(watchers[1].closed).toBe(false);
    // Restoring repoA must reload config.yaml, drop disk cache and broadcast updated state
    expect(app.config.ai.link_timeout_sec).toBe(333);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Обновлённая карточка A']);
    const restoredState = [...broadcasts].reverse().find((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state');
    expect(restoredState?.state.repo?.config.ai.link_timeout_sec).toBe(333);
    expect(restoredState?.state.tasks.map((t) => t.title)).toEqual(['Обновлённая карточка A']);

    // Changes happening during ignoreInitial scan before restored watcher's ready must also refresh on ready
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 444\n');
    writeTask(repoA, { ...cardA, title: 'После ready карточка A' });
    broadcasts.length = 0;
    watchers[1].onReady?.();
    expect(app.config.ai.link_timeout_sec).toBe(444);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['После ready карточка A']);
    const readyState = [...broadcasts].reverse().find((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state');
    expect(readyState?.state.repo?.config.ai.link_timeout_sec).toBe(444);
    expect(readyState?.state.tasks.map((t) => t.title)).toEqual(['После ready карточка A']);
    app.off('message', onBroadcast);
  });

  it('rejects setRepo() on an already-connected project with HttpError(409) when shutdown() interrupts a delayed trustGit()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-stop-set-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');
    const { app, watchers, repoSvc } = makeApp(dir);

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);

    let enteredTrust!: () => void;
    const trustEntered = new Promise<void>((r) => {
      enteredTrust = r;
    });
    let releaseTrust!: () => void;
    const trustHold = new Promise<void>((r) => {
      releaseTrust = r;
    });
    vi.spyOn(repoSvc, 'trustGit').mockImplementation(async () => {
      enteredTrust();
      await trustHold;
    });

    const switchingB = app.setRepo(repoB);
    await trustEntered;

    const stopping = app.shutdown();
    apps.pop();
    releaseTrust();

    await expect(switchingB).rejects.toMatchObject({ status: 409 });
    await stopping;
    expect(app.root).toBe(repoA);
    expect(watchers).toHaveLength(1);
    expect(watchers[0].closed).toBe(true);
  });

  it('rejects setRepo/openRepo with HttpError(409) when shutdown() interrupts a delayed trustGit() — including init: true without running qed init', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-stop-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const unconnected = path.join(dir, 'fresh-dir');
    fs.mkdirSync(unconnected, { recursive: true });
    let initCalls = 0;
    const spyRunner: Runner = {
      run: async (args) => {
        if (args[0] === 'init') initCalls++;
        return { code: 0, stdout: '{"git":true}', stderr: '' };
      },
    };
    const { app, watchers, repoSvc } = makeApp(dir, { runner: spyRunner });

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);

    let enteredTrust!: () => void;
    const trustEntered = new Promise<void>((r) => {
      enteredTrust = r;
    });
    let releaseTrust!: () => void;
    const trustHold = new Promise<void>((r) => {
      releaseTrust = r;
    });
    vi.spyOn(repoSvc, 'trustGit').mockImplementation(async () => {
      enteredTrust();
      await trustHold;
    });

    const openingFresh = app.openRepo(unconnected, { init: true });
    await trustEntered;

    const stopping = app.shutdown();
    apps.pop();
    releaseTrust();

    await expect(openingFresh).rejects.toMatchObject({ status: 409 });
    await stopping;
    expect(initCalls).toBe(0);
    expect(app.root).toBe(repoA);
    expect(watchers).toHaveLength(1);
    expect(watchers[0].closed).toBe(true);
  });

  it('replaces a permanently failed watcher with a fresh one for prevRoot on close error so prevRoot stays watched and retry succeeds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-err-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');
    const cardA = newTask(repoA, { title: 'Исходная задача A' });
    const { app, watchers } = makeApp(dir);

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);
    // Disk cache already holds old card from setRepo(repoA)
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Исходная задача A']);
    // Permanent close rejection on watchers[0] (cannot succeed on a later close() call)
    watchers[0].closeError = new Error('close boom');
    watchers[0].onBeforeClose = () => {
      fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 321\n');
      writeTask(repoA, { ...cardA, title: 'Изменена при ошибке закрытия' });
    };

    const broadcasts: ServerMessage[] = [];
    const onBroadcast = (msg: ServerMessage) => broadcasts.push(msg);
    app.on('message', onBroadcast);

    await expect(app.setRepo(repoB)).rejects.toThrow('close boom');
    expect(app.root).toBe(repoA);
    expect(watchers[0].closed).toBe(true);
    expect(watchers[0].closeCalls).toBe(1);
    // A brand-new replacement watcher must now watch repoA, with fresh config, cache and state broadcast
    expect(watchers).toHaveLength(2);
    expect(watchers[1].root).toBe(repoA);
    expect(watchers[1].closed).toBe(false);
    expect(app.config.ai.link_timeout_sec).toBe(321);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Изменена при ошибке закрытия']);
    const restored = [...broadcasts].reverse().find((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state');
    expect(restored?.state.repo?.config.ai.link_timeout_sec).toBe(321);
    expect(restored?.state.tasks.map((t) => t.title)).toEqual(['Изменена при ошибке закрытия']);
    app.off('message', onBroadcast);

    // Events from the dead watcher[0] are dropped, while the fresh watcher[1] delivers repoA events
    const now = new Date().toISOString();
    const deadSessId = '33333333-3333-4333-8333-333333333330';
    const liveSessId = '33333333-3333-4333-8333-333333333333';
    writeSession(repoA, { session_id: deadSessId, task: null, state: 'waiting', started: now, updated: now, cwd: repoA, pid: process.pid });
    writeSession(repoA, { session_id: liveSessId, task: null, state: 'waiting', started: now, updated: now, cwd: repoA, pid: process.pid });
    watchers[0].onEvent({ kind: 'session', event: 'add', path: path.join(repoA, '.qed', 'sessions', `${deadSessId}.json`), checkout: repoA });
    expect(app.sessions.get(deadSessId)).toBeUndefined();

    watchers[1].onEvent({ kind: 'session', event: 'add', path: path.join(repoA, '.qed', 'sessions', `${liveSessId}.json`), checkout: repoA });
    expect(app.sessions.get(liveSessId)?.session_id).toBe(liveSessId);
    expect(app.sessions.rootOf(liveSessId)).toBe(repoA);

    // Retrying setRepo(repoB) closes the fresh watcher[1] (never touches dead watcher[0] again) and switches to repoB
    await app.setRepo(repoB);
    expect(watchers).toHaveLength(3);
    expect(watchers[0].closeCalls).toBe(1);
    expect(watchers[1].closeCalls).toBe(1);
    expect(watchers[1].closed).toBe(true);
    expect(watchers[2].root).toBe(repoB);
    expect(app.root).toBe(repoB);

    // Shutdown suppresses close() errors cleanly
    watchers[2].closeError = new Error('shutdown close boom');
    await expect(app.shutdown()).resolves.toBeUndefined();
    apps.pop();
    expect(watchers[2].closeCalls).toBe(1);
  });

  it('rolls back active repo, config, session registry, cache and watcher cleanly when switching to B fails during staging, watcher startup or state broadcast', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-rollback-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 111\n');
    const now = new Date().toISOString();
    const sessAId = '44444444-4444-4444-8444-444444444441';
    writeSession(repoA, { session_id: sessAId, task: null, state: 'ended', started: now, updated: now, cwd: repoA, ended: now, end_reason: 'exit' });
    newTask(repoA, { title: 'Задача проекта A' });

    // 1) Initial setRepo on broken repo (when prevRoot is null): .qed/wt is a file -> stays null with no dangling watcher
    const repoBrokenInitial = makeProject(dir, 'repo-broken-init');
    fs.writeFileSync(path.join(repoBrokenInitial, '.qed', 'wt'), 'not-a-directory');
    const { app, watchers, repoSvc } = makeApp(dir);
    await expect(app.setRepo(repoBrokenInitial)).rejects.toThrow();
    expect(app.root).toBeNull();
    expect(watchers).toHaveLength(0);

    // Open healthy repoA
    await app.setRepo(repoA);
    expect(app.root).toBe(repoA);
    expect(app.config.ai.link_timeout_sec).toBe(111);
    expect(app.sessions.list().map((s) => s.session_id)).toContain(sessAId);
    expect(watchers).toHaveLength(1);

    // 2) Switching A -> B where B has .qed/wt as a regular file (readSessionFiles throws ENOTDIR before mutation)
    const repoBadWt = makeProject(dir, 'repo-bad-wt');
    fs.writeFileSync(path.join(repoBadWt, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 999\n');
    fs.writeFileSync(path.join(repoBadWt, '.qed', 'wt'), 'not-a-directory');
    await expect(app.setRepo(repoBadWt)).rejects.toThrow();
    expect(app.root).toBe(repoA);
    expect(app.config.ai.link_timeout_sec).toBe(111);
    expect(app.sessions.list().map((s) => s.session_id)).toContain(sessAId);
    expect(watchers).toHaveLength(2);
    expect(watchers[1].root).toBe(repoA);
    expect(watchers[1].closed).toBe(false);

    // 3) Switching A -> B where starting B's watcher throws synchronously
    const repoWatchFail = makeProject(dir, 'repo-watch-fail');
    fs.writeFileSync(path.join(repoWatchFail, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 888\n');
    const origCreate = (repoSvc as unknown as { createWatcher: typeof startWatcher }).createWatcher;
    (repoSvc as unknown as { createWatcher: typeof startWatcher }).createWatcher = (root, onEvent, log, onReady) => {
      if (root === repoWatchFail) throw new Error('watcher init failed');
      return origCreate(root, onEvent, log, onReady);
    };
    await expect(app.setRepo(repoWatchFail)).rejects.toThrow('watcher init failed');
    (repoSvc as unknown as { createWatcher: typeof startWatcher }).createWatcher = origCreate;
    expect(app.root).toBe(repoA);
    expect(app.config.ai.link_timeout_sec).toBe(111);
    expect(app.sessions.list().map((s) => s.session_id)).toContain(sessAId);
    expect(watchers.at(-1)?.root).toBe(repoA);
    expect(watchers.at(-1)?.closed).toBe(false);

    // 4) Switching A -> B where .qed/tasks is a file (readDiskState fails BEFORE mutating active state, recent.json or session-order.json)
    const repoBadTasks = makeProject(dir, 'repo-bad-tasks');
    fs.writeFileSync(path.join(repoBadTasks, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 777\n');
    const sessBId = '55555555-5555-4555-8555-555555555555';
    writeSession(repoBadTasks, { session_id: sessBId, task: null, state: 'ended', started: now, updated: now, cwd: repoBadTasks, ended: now, end_reason: 'exit' });
    const badTasksOrderKey = app.sessionOrderGroupKey(repoBadTasks);
    app.sessionOrder.update(badTasksOrderKey, ['ghost-session-id']);
    fs.rmSync(path.join(repoBadTasks, '.qed', 'tasks'), { recursive: true, force: true });
    fs.writeFileSync(path.join(repoBadTasks, '.qed', 'tasks'), 'not-a-directory');

    await expect(app.setRepo(repoBadTasks)).rejects.toThrow();
    expect(app.root).toBe(repoA);
    expect(app.config.ai.link_timeout_sec).toBe(111);
    expect(app.sessions.get(sessBId)).toBeUndefined();
    expect(app.sessions.list().map((s) => s.session_id)).toContain(sessAId);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Задача проекта A']);
    // Failed B must not leak into recent.json, knownProjects() or have its session_order pruned
    expect(readRecent(app.recentFile)).toEqual([repoA]);
    expect(app.knownProjects()).toEqual([repoA]);
    expect(app.sessionOrder.get()[badTasksOrderKey]).toEqual(['ghost-session-id']);
    expect(watchers.find((w) => w.root === repoBadTasks)).toBeUndefined();
    expect(watchers.at(-1)?.root).toBe(repoA);
    expect(watchers.at(-1)?.closed).toBe(false);

    // 5) Switching A -> B where broadcastState() throws AFTER active state mutated: rolls back root, config, sessions, recent.json, session_order and watcher
    const repoBroadcastFail = makeProject(dir, 'repo-broadcast-fail');
    fs.writeFileSync(path.join(repoBroadcastFail, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 666\n');
    const sessB2Id = '55555555-5555-4555-8555-555555555556';
    writeSession(repoBroadcastFail, { session_id: sessB2Id, task: null, state: 'ended', started: now, updated: now, cwd: repoBroadcastFail, ended: now, end_reason: 'exit' });
    const broadcastFailOrderKey = app.sessionOrderGroupKey(repoBroadcastFail);
    app.sessionOrder.update(broadcastFailOrderKey, ['keep-before-rollback']);
    let throwOnce = true;
    const failBroadcast = (msg: ServerMessage) => {
      if (throwOnce && msg.type === 'state' && msg.state.repo?.root === repoBroadcastFail) {
        throwOnce = false;
        throw new Error('broadcast boom');
      }
    };
    app.on('message', failBroadcast);
    await expect(app.setRepo(repoBroadcastFail)).rejects.toThrow('broadcast boom');
    app.off('message', failBroadcast);

    expect(app.root).toBe(repoA);
    expect(app.config.ai.link_timeout_sec).toBe(111);
    expect(app.sessions.get(sessB2Id)).toBeUndefined();
    expect(app.sessions.list().map((s) => s.session_id)).toContain(sessAId);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Задача проекта A']);
    expect(readRecent(app.recentFile)).toEqual([repoA]);
    expect(app.knownProjects()).toEqual([repoA]);
    expect(app.sessionOrder.get()[broadcastFailOrderKey]).toEqual(['keep-before-rollback']);
    // B's created watcher must have been closed and a fresh watcher restored for repoA
    const failedBWatcher = watchers.find((w) => w.root === repoBroadcastFail);
    expect(failedBWatcher?.closed).toBe(true);
    const activeWatcher = watchers.at(-1)!;
    expect(activeWatcher.root).toBe(repoA);
    expect(activeWatcher.closed).toBe(false);

    // Fresh repoA watcher still delivers live session events for repoA
    const sessA2Id = '44444444-4444-4444-8444-444444444442';
    writeSession(repoA, { session_id: sessA2Id, task: null, state: 'waiting', started: now, updated: now, cwd: repoA, pid: process.pid });
    activeWatcher.onEvent({ kind: 'session', event: 'add', path: path.join(repoA, '.qed', 'sessions', `${sessA2Id}.json`), checkout: repoA });
    expect(app.sessions.get(sessA2Id)?.session_id).toBe(sessA2Id);
  });

  it('on watcher ready after normal setRepo emits no redundant state when unchanged (T-208), but broadcasts when disk/config changed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-ready-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 120\n');
    const cardA = newTask(repoA, { title: 'Исходная карточка' });
    const { app, watchers } = makeApp(dir);

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);

    const stateMsgs: Extract<ServerMessage, { type: 'state' }>[] = [];
    const onMsg = (m: ServerMessage) => {
      if (m.type === 'state') stateMsgs.push(m);
    };
    app.on('message', onMsg);

    // 1) Nothing changed on disk during chokidar startup -> ready must NOT emit a redundant full state (T-208)
    watchers[0].onReady?.();
    expect(stateMsgs).toHaveLength(0);

    // 2) Card and config changed on disk during chokidar startup (no watch event) -> ready must reconcile & broadcast once
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 222\n');
    writeTask(repoA, { ...cardA, title: 'Изменена во время старта наблюдателя' });
    watchers[0].onReady?.();
    expect(stateMsgs).toHaveLength(1);
    expect(app.config.ai.link_timeout_sec).toBe(222);
    expect(stateMsgs[0].state.repo?.config.ai.link_timeout_sec).toBe(222);
    expect(stateMsgs[0].state.tasks.map((t) => t.title)).toEqual(['Изменена во время старта наблюдателя']);
    expect(app.buildState(false, { useCache: true }).tasks.map((t) => t.title)).toEqual(['Изменена во время старта наблюдателя']);

    // 3) Subsequent ready with no further changes emits nothing again
    watchers[0].onReady?.();
    expect(stateMsgs).toHaveLength(1);

    // 4) Active merging.json created before ready: buildState() must NOT suppress broadcastMerging() on ready
    const mergingMsgs: Extract<ServerMessage, { type: 'merging' }>[] = [];
    const onMerging = (m: ServerMessage) => {
      if (m.type === 'merging') mergingMsgs.push(m);
    };
    app.on('message', onMerging);
    writeActiveMerge(repoA, [cardA.id], '2026-12-31T23:00:00Z');
    // HTTP buildState() sees the active merge without mutating lastMergingJson
    expect(app.buildState().merging?.map((e) => e.task)).toEqual([cardA.id]);
    watchers[0].onReady?.();
    expect(mergingMsgs).toHaveLength(1);
    expect(mergingMsgs[0].tasks.map((e) => e.task)).toEqual([cardA.id]);
    // Second ready with unchanged merging.json emits no duplicate merging event
    watchers[0].onReady?.();
    expect(mergingMsgs).toHaveLength(1);
    app.off('message', onMerging);
    app.off('message', onMsg);
  });

  it('opens a project cleanly when recent.json is unreadable (e.g. EISDIR/EACCES) without failing setRepo', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-recent-err-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    // Create a directory at recentFile path so existsSync is true and readFileSync throws EISDIR
    const unreadableRecent = path.join(dir, 'recent.json');
    fs.mkdirSync(unreadableRecent, { recursive: true });
    const app = new App({
      port: 0,
      pty: new StubPty(),
      watch: false,
      mergeRetryMs: 0,
      recentFile: unreadableRecent,
      settingsFile: path.join(dir, 'settings.json'),
      log: () => undefined,
    });
    apps.push(app);

    await expect(app.setRepo(repoA)).resolves.toBeUndefined();
    expect(app.root).toBe(repoA);
    expect(app.buildState().repo?.root).toBe(repoA);
    expect(fs.statSync(unreadableRecent).isDirectory()).toBe(true);
  });

  it('runs task transition side-effects (reviews.dropTask, peerChat.onTaskClosed, merges.kick) when a task enters done + merge: waiting before watcher ready', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-repostate-ready-side-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const card1 = writeTask(repoA, { ...newTask(repoA, { title: 'Первая задача' }), status: 'doing' });
    const card2 = writeTask(repoA, { ...newTask(repoA, { title: 'Вторая задача' }), status: 'doing' });
    const card3 = writeTask(repoA, { ...newTask(repoA, { title: 'Третья задача' }), status: 'doing' });
    const { app, watchers } = makeApp(dir);

    await app.setRepo(repoA);
    expect(watchers).toHaveLength(1);

    const dropSpy = vi.spyOn(app.reviews, 'dropTask');
    const closedSpy = vi.spyOn(app.peerChat, 'onTaskClosed');
    const kickSpy = vi.spyOn(app.merges, 'kick');

    // 1) Task-only transition before watcher ready (broadcastTask branch)
    writeTask(repoA, { ...card1, status: 'done', merge: 'waiting' });
    watchers[0].onReady?.();
    expect(dropSpy).toHaveBeenCalledWith(repoA, card1.id, 'done');
    expect(closedSpy).toHaveBeenCalledWith(repoA, card1.id);
    expect(kickSpy).toHaveBeenCalledTimes(1);

    // 2) Task transition combined with config.yaml change before watcher ready (broadcastState branch)
    dropSpy.mockClear();
    closedSpy.mockClear();
    kickSpy.mockClear();
    fs.writeFileSync(path.join(repoA, '.qed', 'config.yaml'), 'version: 1\nai:\n  link_timeout_sec: 199\n');
    writeTask(repoA, { ...card2, status: 'done', merge: 'waiting' });
    watchers[0].onReady?.();
    expect(dropSpy).toHaveBeenCalledWith(repoA, card2.id, 'done');
    expect(closedSpy).toHaveBeenCalledWith(repoA, card2.id);
    expect(kickSpy).toHaveBeenCalledTimes(1);

    // 3) Intermediate broadcastState() before watcher ready updates toldTaskJson,
    //    but processedTaskJson stays behind so onReady still runs transition side-effects once.
    dropSpy.mockClear();
    closedSpy.mockClear();
    kickSpy.mockClear();
    writeTask(repoA, { ...card3, status: 'done', merge: 'waiting' });
    app.broadcastState();
    expect(dropSpy).not.toHaveBeenCalled();
    expect(closedSpy).not.toHaveBeenCalled();
    expect(kickSpy).not.toHaveBeenCalled();

    watchers[0].onReady?.();
    expect(dropSpy).toHaveBeenCalledWith(repoA, card3.id, 'done');
    expect(closedSpy).toHaveBeenCalledWith(repoA, card3.id);
    expect(kickSpy).toHaveBeenCalledTimes(1);

    // Subsequent onReady does not re-trigger already processed transition
    watchers[0].onReady?.();
    expect(kickSpy).toHaveBeenCalledTimes(1);

    // 4) A -> B (via broadcastState) -> A (via broadcastTask) must NOT be suppressed by stale lastTaskJson
    const msgs: unknown[] = [];
    app.on('message', (m) => msgs.push(m));
    const cardA = writeTask(repoA, { ...card1, title: 'Версия A' });
    app.broadcastTask(cardA);
    writeTask(repoA, { ...card1, title: 'Версия B' });
    app.broadcastState();
    msgs.length = 0;
    const cardBackToA = writeTask(repoA, { ...card1, title: 'Версия A' });
    app.broadcastTask(cardBackToA);
    expect(msgs).toContainEqual({ type: 'task', task: expect.objectContaining({ id: card1.id, title: 'Версия A' }) });
  });
});
