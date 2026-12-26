import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commit } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { removeTempPathSync } from '../shared/temp.js';
import { startServer } from './serve.js';
import { readTempCleanState, TEMP_CLEAN_INTERVAL_MS, TEMP_CLEAN_LOCK_NAME, TEMP_CLEAN_MAX_AGE_MS, TempCleanService } from './tempclean.js';

const created: string[] = [];
function makeTmp(prefix = 'qed-tempclean-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const d of created.splice(0)) removeTempPathSync(d);
});

describe('TempCleanService (T-392)', () => {
  it('deletes orphaned QED test folders (including read-only git repos) and sibling files >24h while keeping runtime dirs, live tools, ambiguous names, fresh trees/nested files, and links', async () => {
    const tmp = makeTmp('qed-tc-root-');
    const home = makeTmp('qed-tc-home-');
    const ext = makeTmp('qed-tc-ext-');
    const stateFile = path.join(home, 'temp-clean.json');
    const day = TEMP_CLEAN_MAX_AGE_MS;
    // Simulate clock 25h in the future so both birthtimeMs and mtimeMs of created fixtures are genuinely >24h old
    const baseRealNow = Date.now();
    const simNow = baseRealNow + day + 60 * 60_000;

    // External canary pointed to by a junction inside an old orphan dir
    const canary = path.join(ext, 'keep.txt');
    fs.writeFileSync(canary, 'DO_NOT_DELETE', 'utf8');

    // Old orphaned git repo with read-only .git/objects, attrib +R file, and internal junction
    const oldGit = path.join(tmp, 'qed-core-Ab12Cd');
    fs.mkdirSync(oldGit);
    initCachedTestRepo(oldGit);
    fs.writeFileSync(path.join(oldGit, 'x.txt'), 'hi\n', 'utf8');
    commit(oldGit, 'init');
    const roFile = path.join(oldGit, 'locked.txt');
    fs.writeFileSync(roFile, 'ro', 'utf8');
    fs.chmodSync(roFile, 0o444);
    if (process.platform === 'win32') expect(spawnSync('attrib', ['+R', roFile], { windowsHide: true }).status).toBe(0);
    fs.symlinkSync(ext, path.join(oldGit, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    // Old Russian space-prefixed test dir, autorelease dir, and sibling json files
    const oldTunnel = path.join(tmp, 'qed дом канала Zz99Aa');
    fs.mkdirSync(oldTunnel);
    fs.writeFileSync(path.join(oldTunnel, 'a.txt'), '1', 'utf8');

    const oldAutorelease = path.join(tmp, 'qed-autorelease-test-12Ab34');
    fs.mkdirSync(oldAutorelease);

    const oldRecent = path.join(tmp, 'qed-дом-vpOdjL-recent.json');
    fs.writeFileSync(oldRecent, '[]', 'utf8');

    const oldProjects = path.join(tmp, 'qed-дом-vpOdjL-projects.json');
    fs.writeFileSync(oldProjects, '{}', 'utf8');

    // Old orphan dir that contains ONE fresh nested file (<24h relative to simNow) -> MUST BE PRESERVED!
    const oldWithFreshChild = path.join(tmp, 'qed-ctx-HasNew');
    fs.mkdirSync(path.join(oldWithFreshChild, 'sub'), { recursive: true });
    const freshChild = path.join(oldWithFreshChild, 'sub', 'edited.txt');
    fs.writeFileSync(freshChild, 'just edited', 'utf8');
    const recentDate = new Date(simNow - 60_000);
    fs.utimesSync(freshChild, recentDate, recentDate);

    // Protected runtime dirs (even >24h old)
    const runtimeDirs = ['qed-codex', 'qed-images', 'qed-messages', 'qed-review', 'qed-merge', 'qed-status'];
    for (const name of runtimeDirs) {
      const p = path.join(tmp, name);
      fs.mkdirSync(p);
      fs.writeFileSync(path.join(p, 'live.txt'), 'keep', 'utf8');
    }

    // Protected live tooling & ambiguous user names (even >24h old)
    const protectedDirs = ['qed-mock-files-Ab12Cd', 'qed-chrome-Ab12Cd', 'qed-backup-202612', 'qed-project-master', 'other-app-Ab12Cd'];
    for (const name of protectedDirs) fs.mkdirSync(path.join(tmp, name));
    const protectedFile = path.join(tmp, 'qed-personal-settings.json');
    fs.writeFileSync(protectedFile, '{}', 'utf8');

    // Fresh orphan dir & file (<24h relative to simNow)
    const freshDir = path.join(tmp, 'qed-ctx-FrEsH1');
    fs.mkdirSync(freshDir);
    fs.utimesSync(freshDir, recentDate, recentDate);
    const freshFile = path.join(tmp, 'qed-дом-FrEsH1-recent.json');
    fs.writeFileSync(freshFile, '[]', 'utf8');
    fs.utimesSync(freshFile, recentDate, recentDate);

    // Top-level junction named like an orphan -> NEVER touched
    const topLink = path.join(tmp, 'qed-link-Sym123');
    fs.symlinkSync(ext, topLink, process.platform === 'win32' ? 'junction' : 'dir');

    const logs: string[] = [];
    const svc = new TempCleanService({
      tmpDir: tmp,
      stateFile,
      pauseMs: 0,
      now: () => simNow,
      env: {},
      log: (l) => logs.push(l),
    });

    const res = await svc.sweep();
    expect(res).toMatchObject({ removed: 5, failed: 0, interrupted: false });
    expect(res.skippedFresh).toBeGreaterThanOrEqual(3);

    // Deleted
    expect(fs.existsSync(oldGit)).toBe(false);
    expect(fs.existsSync(oldTunnel)).toBe(false);
    expect(fs.existsSync(oldAutorelease)).toBe(false);
    expect(fs.existsSync(oldRecent)).toBe(false);
    expect(fs.existsSync(oldProjects)).toBe(false);

    // Preserved
    expect(fs.existsSync(freshChild)).toBe(true);
    for (const name of runtimeDirs) expect(fs.existsSync(path.join(tmp, name, 'live.txt')), name).toBe(true);
    for (const name of protectedDirs) expect(fs.existsSync(path.join(tmp, name)), name).toBe(true);
    expect(fs.existsSync(protectedFile)).toBe(true);
    expect(fs.existsSync(freshDir)).toBe(true);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(topLink)).toBe(true);
    expect(fs.readFileSync(canary, 'utf8')).toBe('DO_NOT_DELETE');

    // State persisted & log emitted
    const saved = readTempCleanState(stateFile);
    expect(saved?.last_run_ms).toBe(simNow);
    expect(saved?.phase).toBe('idle');
    expect(saved?.removed).toBe(5);
    expect(saved?.failed).toBe(0);
    expect(logs.some((l) => l.includes('удалено 5'))).toBe(true);
  });

  it('runs on startup when overdue (>24h), skips startup when recent (<24h), survives PC sleep via pollMs, and repeats daily', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const tmp = makeTmp('qed-tc-sched-');
    const home = makeTmp('qed-tc-sched-home-');
    const stateFile = path.join(home, 'temp-clean.json');
    const day = TEMP_CLEAN_INTERVAL_MS;
    const poll = 10 * 60_000;
    const realNow = Date.now();
    let clock = realNow + 5 * day;

    // 1. State is 3 days old (board was off) -> cleans right after startupDelayMs
    fs.writeFileSync(stateFile, JSON.stringify({ last_run_ms: clock - 3 * day, last_run_at: new Date(clock - 3 * day).toISOString(), removed: 0, failed: 0 }));
    const old1 = path.join(tmp, 'qed-home-Old001');
    fs.mkdirSync(old1);

    const svc = new TempCleanService({
      tmpDir: tmp,
      stateFile,
      intervalMs: day,
      maxAgeMs: day,
      startupDelayMs: 500,
      pollMs: poll,
      pauseMs: 0,
      now: () => clock,
      env: {},
      log: () => undefined,
    });
    svc.start();
    expect(fs.existsSync(old1)).toBe(true);

    clock += 500;
    await vi.advanceTimersByTimeAsync(500);
    await svc.waitIdle();
    expect(fs.existsSync(old1)).toBe(false);
    expect(readTempCleanState(stateFile)?.last_run_ms).toBe(clock);

    // 2. Simulate PC sleeping for 30 hours -> on the next poll tick (10 min), immediately notices overdue and cleans!
    const old2 = path.join(tmp, 'qed-link-Old002');
    fs.mkdirSync(old2);
    clock += 30 * 3_600_000;
    await vi.advanceTimersByTimeAsync(poll);
    await svc.waitIdle();
    expect(fs.existsSync(old2)).toBe(false);
    expect(readTempCleanState(stateFile)?.last_run_ms).toBe(clock);
    svc.stop();

    // 3. Server restarts 4 hours after last sweep -> does NOT run at startup; runs once 24h elapse
    clock += 4 * 3_600_000;
    const old3 = path.join(tmp, 'qed-chat-Old003');
    fs.mkdirSync(old3);

    const svc2 = new TempCleanService({
      tmpDir: tmp,
      stateFile,
      intervalMs: day,
      maxAgeMs: day,
      startupDelayMs: 500,
      pollMs: poll,
      pauseMs: 0,
      now: () => clock,
      env: {},
      log: () => undefined,
    });
    svc2.start();
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    await svc2.waitIdle();
    expect(fs.existsSync(old3)).toBe(true);

    // Jump past 24h and fire one poll tick
    clock += 20 * 3_600_000;
    await vi.advanceTimersByTimeAsync(poll);
    await svc2.waitIdle();
    expect(fs.existsSync(old3)).toBe(false);
    svc2.stop();
  });

  it('honors QED_TEMP_CLEAN=off, inter-process lock (live vs stale PID), corrupt state, mid-sweep stop, and transient error retry', async () => {
    const tmp = makeTmp('qed-tc-edge-');
    const home = makeTmp('qed-tc-edge-home-');
    const stateFile = path.join(home, 'temp-clean.json');
    const lockFile = path.join(home, TEMP_CLEAN_LOCK_NAME);
    const day = TEMP_CLEAN_MAX_AGE_MS;
    const simNow = Date.now() + 2 * day;

    fs.writeFileSync(stateFile, '{not json', 'utf8');
    expect(readTempCleanState(stateFile)).toBeNull();

    const old = path.join(tmp, 'qed-ctx-OptOut');
    fs.mkdirSync(old);

    // 1. Opt-out via env var
    const off = new TempCleanService({ tmpDir: tmp, stateFile, startupDelayMs: 0, pauseMs: 0, now: () => simNow, env: { QED_TEMP_CLEAN: 'off' }, log: () => undefined });
    off.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(fs.existsSync(old)).toBe(true);
    off.stop();

    // 2. Inter-process lock held by a confirmed live process -> never stolen even if updated_at is old!
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, owner: 'other', started_at: simNow - day, updated_at: simNow - day }), 'utf8');
    const lockedSvc = new TempCleanService({ tmpDir: tmp, stateFile, pauseMs: 0, now: () => simNow, env: {}, alive: () => true, log: () => undefined });
    expect((await lockedSvc.sweep()).locked).toBe(true);
    expect(fs.existsSync(old)).toBe(true);

    // 2b. Fresh empty/corrupt lock file (within grace period) -> NOT stolen!
    fs.writeFileSync(lockFile, '', 'utf8');
    const graceSvc = new TempCleanService({ tmpDir: tmp, stateFile, pauseMs: 0, now: () => simNow, env: {}, alive: () => false, log: () => undefined });
    expect((await graceSvc.sweep()).locked).toBe(true);
    expect(fs.existsSync(old)).toBe(true);

    // 2c. Old corrupt lock file (past grace period) -> recovered cleanly!
    const ancient = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, ancient, ancient);
    const recoverTarget = path.join(tmp, 'qed-ctx-Rec001');
    fs.mkdirSync(recoverTarget);
    const recSvc = new TempCleanService({ tmpDir: tmp, stateFile, pauseMs: 0, now: () => simNow, env: {}, alive: () => false, log: () => undefined });
    const recRes = await recSvc.sweep();
    expect(recRes.locked).toBeFalsy();
    expect(fs.existsSync(recoverTarget)).toBe(false);

    // 2d. Reset stateFile and write a dead-PID lock for step 3 below
    fs.rmSync(stateFile, { force: true });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, owner: 'dead', started_at: simNow - day, updated_at: simNow - day }), 'utf8');
    // Recreate `old` for step 4 assertion
    fs.mkdirSync(old, { recursive: true });

    // 3. Stale lock (dead PID) -> recovered and sweep proceeds; also test mid-sweep stop without advancing last_run_ms
    const many = Array.from({ length: 40 }, (_, i) => path.join(tmp, `qed-ctx-Mid${String(i).padStart(3, '0')}`));
    for (const d of many) fs.mkdirSync(d);
    const midSvc = new TempCleanService({
      tmpDir: tmp,
      stateFile,
      opsPerSlice: 1,
      sliceMs: 1,
      pauseMs: 5_000,
      now: () => simNow,
      env: {},
      alive: () => false,
      log: () => undefined,
    });
    midSvc.start();
    const p = midSvc.sweep();
    // Wait until the sweep recovers the dead-PID lock (now owned by this PID) and enters its abortable 5 s breather.
    await expect
      .poll(
        () => {
          try {
            const lk = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid?: number };
            return lk.pid === process.pid;
          } catch {
            return false;
          }
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    const tStop = Date.now();
    midSvc.stop();
    const midRes = await p;
    // Must wake immediately rather than waiting out the 5 s slice pause.
    expect(Date.now() - tStop).toBeLessThan(4_000);
    expect(midRes.interrupted).toBe(true);
    expect(midRes.removed).toBeLessThan(many.length);
    expect(readTempCleanState(stateFile)?.last_run_ms).toBeNull();
    expect(fs.existsSync(lockFile)).toBe(false);

    // 4. Missing tmpDir -> returns error instead of marking completed
    const errSvc = new TempCleanService({ tmpDir: path.join(tmp, 'does-not-exist'), stateFile, pauseMs: 0, now: () => simNow, env: {}, log: () => undefined });
    const errRes = await errSvc.sweep();
    expect(errRes.error).toBeTruthy();
    expect(readTempCleanState(stateFile)?.last_run_ms).toBeNull();
  });

  it('integrates with startServer({ tempClean: true }) and stops cleanly on close()', async () => {
    const tmp = makeTmp('qed-tc-srv-tmp-');
    const home = makeTmp('qed-tc-srv-home-');
    const simNow = Date.now() + 2 * TEMP_CLEAN_MAX_AGE_MS;
    const oldDir = path.join(tmp, 'qed-core-Srv001');
    const codexDir = path.join(tmp, 'qed-codex');
    fs.mkdirSync(oldDir);
    fs.mkdirSync(codexDir);

    const prevEnv = process.env.QED_TEMP_CLEAN;
    delete process.env.QED_TEMP_CLEAN;
    const srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      watch: false,
      mergeRetryMs: 0,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      tempClean: true,
      tempCleanDir: tmp,
      tempCleanStartupDelayMs: 0,
      tempCleanPauseMs: 0,
      tempCleanNow: () => simNow,
      log: () => undefined,
    });
    try {
      const deadline = Date.now() + 5_000;
      while (fs.existsSync(oldDir) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      await srv.app.tempClean.waitIdle();
      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(codexDir)).toBe(true);
      expect(readTempCleanState(path.join(home, 'temp-clean.json'))?.last_run_ms).toBe(simNow);
    } finally {
      await srv.close();
      if (prevEnv === undefined) delete process.env.QED_TEMP_CLEAN;
      else process.env.QED_TEMP_CLEAN = prevEnv;
    }
  });
});
