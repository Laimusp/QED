import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commit } from './git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { inspectTreeAge, isOrphanQedTempName, removeTempPath, removeTempPathSync, RUNTIME_TEMP_NAMES } from './temp.js';

const created: string[] = [];
function makeTmp(prefix = 'qed-temp-unit-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const p of created.splice(0)) removeTempPathSync(p);
});

describe('isOrphanQedTempName', () => {
  it('never matches protected runtime directories in os.tmpdir()', () => {
    for (const name of ['qed-codex', 'qed-images', 'qed-messages', 'qed-review', 'qed-merge', 'qed-status', 'QED-CODEX']) {
      expect(RUNTIME_TEMP_NAMES.has(name.toLowerCase())).toBe(true);
      expect(isOrphanQedTempName(name, true)).toBe(false);
      expect(isOrphanQedTempName(name, false)).toBe(false);
    }
  });

  it('rejects live tooling folders and ambiguous user-created qed-* folders/files', () => {
    const safeDirs = [
      'qed-mock-files-Ab12Cd',
      'qed-chrome-Ab12Cd',
      'qed-backup-202612',
      'qed-project-master',
      'qed-export-final1',
      'qed-user-config',
      'qed-archive-123456',
      'qed-архив-202612',
      'qed-документы-123456',
      'qed-codex-backup-123456',
      'qed-settings-personal-123456',
      'qed',
      'qed-backup',
      'other-ctx-Ab12Cd',
      'claude-home-Ab12Cd',
      'npm-cache',
      'qed дом Ab12Cd',
    ];
    for (const name of safeDirs) expect(isOrphanQedTempName(name, true), `dir:${name}`).toBe(false);

    const safeFiles = [
      'qed-personal-settings.json',
      'qed-my-recent.json',
      'qed-custom-projects.json',
      'qed-mock-files-Ab12Cd-recent.json',
      'qed-backup-202612-settings.json',
      'other.json',
    ];
    for (const name of safeFiles) expect(isOrphanQedTempName(name, false), `file:${name}`).toBe(false);
  });

  it('matches known orphaned test/scratch directories, space-prefixed Russian folders, and sibling/scratch files', () => {
    const dirs = [
      'qed-ctx-Ab12Cd',
      'qed-core-01aB9Z',
      'qed-core-01aB9Z-feature',
      'qed-chat-XyZ123',
      'qed-transcript-a1B2c3',
      'qed-home-99zzAA',
      'qed-link-qWeRtY',
      'qed-origin-123456',
      'qed-folder-abcdef',
      'qed-autorelease-test-Ab12Cd',
      'qed-autorelease-tpl-Ab12Cd',
      'qed-sync-check-Ab12Cd',
      'qed-test-home-Zz0011',
      'qed-tpl-run-AaBbCc',
      'qed-codex-home-Ab12Cd',
      'qed-codex-Ab12Cd',
      'qed-файлы-чата-Ab12Cd',
      'qed-снимок правок-Ab12Cd',
      'qed-сервер-Z9gyQ6',
      'qed дом канала Ab12Cd',
      'qed канал Ab12Cd',
      'qed сборка Ab12Cd',
    ];
    for (const name of dirs) expect(isOrphanQedTempName(name, true), name).toBe(true);

    const files = [
      'qed-дом-vpOdjL-recent.json',
      'qed-дом-vpOdjL-projects.json',
      'qed-keep-child-23UA0U-recent.json',
      'qed-сервер-Z9gyQ6-settings.json',
      'qed-дом-vpOdjL-session-order.json',
      'qed-дом-vpOdjL-recent.json.tmp-1234-5678',
      'qed-paths-1234-a1b2c3d4',
      'qed-blob-1234-abc123',
      'qed-merge-index-1234-abc123',
      'qed-merge-index-1234-abc123.lock',
      'qed-index-1234-a1b2c3d4',
      'qed-index-1234-a1b2c3d4.lock',
      'qed-none-1798286400000.jsonl',
    ];
    for (const name of files) expect(isOrphanQedTempName(name, false), name).toBe(true);
  });
});

describe('removeTempPathSync / removeTempPath / inspectTreeAge', () => {
  it('removes a git repository containing read-only .git/objects and read-only files/dirs (sync and async)', async () => {
    for (const mode of ['sync', 'async'] as const) {
      const repo = makeTmp('qed-temp-git-');
      initCachedTestRepo(repo);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n', 'utf8');
      commit(repo, 'init');
      const roDir = path.join(repo, 'ro-sub');
      fs.mkdirSync(roDir);
      const roFile = path.join(roDir, 'locked.txt');
      fs.writeFileSync(roFile, 'readonly', 'utf8');
      fs.chmodSync(roFile, 0o444);
      fs.chmodSync(roDir, 0o555);
      if (process.platform === 'win32') {
        expect(spawnSync('attrib', ['+R', roFile], { windowsHide: true }).status).toBe(0);
        expect(spawnSync('attrib', ['+R', roDir], { windowsHide: true }).status).toBe(0);
      }

      const removed = mode === 'sync' ? removeTempPathSync(repo) : await removeTempPath(repo);
      expect(removed).toBe(true);
      expect(fs.existsSync(repo)).toBe(false);
    }
  });

  it('never follows symlinks or Windows junctions and leaves external targets and their permissions untouched', async () => {
    for (const mode of ['sync', 'async'] as const) {
      const ext = makeTmp('qed-temp-ext-');
      const canary = path.join(ext, 'keep.txt');
      fs.writeFileSync(canary, 'SAFE', 'utf8');
      fs.chmodSync(canary, 0o444);
      const modeBefore = fs.lstatSync(canary).mode & 0o777;

      const target = makeTmp('qed-temp-link-');
      const nested = path.join(target, 'deep', 'nested');
      fs.mkdirSync(nested, { recursive: true });
      fs.symlinkSync(ext, path.join(nested, 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(path.join(ext, 'missing-target'), path.join(target, 'dangling-link'), process.platform === 'win32' ? 'junction' : 'dir');

      const removed = mode === 'sync' ? removeTempPathSync(target) : await removeTempPath(target);
      expect(removed).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
      expect(fs.existsSync(canary)).toBe(true);
      expect(fs.readFileSync(canary, 'utf8')).toBe('SAFE');
      expect(fs.lstatSync(canary).mode & 0o777).toBe(modeBefore);

      const topLink = path.join(makeTmp('qed-temp-toplink-'), 'junc');
      fs.symlinkSync(ext, topLink, process.platform === 'win32' ? 'junction' : 'dir');
      const topRemoved = mode === 'sync' ? removeTempPathSync(topLink) : await removeTempPath(topLink);
      expect(topRemoved).toBe(true);
      expect(fs.existsSync(topLink)).toBe(false);
      expect(fs.existsSync(canary)).toBe(true);
    }
  });

  it('uses owner-only chmod (0o600/0o700) on EPERM/EACCES, never chmods symlinks or target parent, and skips unknown reparse points', async () => {
    // Sync: EPERM on first unlink/rmdir -> chmod 0o600 / 0o700
    const dir1 = makeTmp('qed-temp-perm-sync-');
    const f1 = path.join(dir1, 'ro.txt');
    fs.writeFileSync(f1, 'x', 'utf8');
    const chmodCalls: Array<[string, number]> = [];
    let failedUnlink = false;
    let failedRmdir = false;
    const ok1 = removeTempPathSync(dir1, {
      retries: 2,
      retryDelayMs: 0,
      ops: {
        chmodSync: ((p: fs.PathLike, m: fs.Mode) => {
          chmodCalls.push([String(p), Number(m)]);
          fs.chmodSync(p, m);
        }) as typeof fs.chmodSync,
        unlinkSync: ((p: fs.PathLike) => {
          if (!failedUnlink && String(p) === f1) {
            failedUnlink = true;
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          }
          fs.unlinkSync(p);
        }) as typeof fs.unlinkSync,
        rmdirSync: ((p: fs.PathLike) => {
          if (!failedRmdir && String(p) === dir1) {
            failedRmdir = true;
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          fs.rmdirSync(p);
        }) as typeof fs.rmdirSync,
      },
    });
    expect(ok1).toBe(true);
    expect(fs.existsSync(dir1)).toBe(false);
    expect(chmodCalls).toContainEqual([f1, 0o600]);
    expect(chmodCalls).toContainEqual([dir1, 0o700]);
    expect(chmodCalls.some(([p]) => path.resolve(p) === path.resolve(os.tmpdir()))).toBe(false);

    // Async: EPERM on first unlink -> chmod 0o600
    const dir2 = makeTmp('qed-temp-perm-async-');
    const f2 = path.join(dir2, 'ro.txt');
    fs.writeFileSync(f2, 'x', 'utf8');
    const asyncChmods: Array<[string, number]> = [];
    let failedAsyncUnlink = false;
    const ok2 = await removeTempPath(dir2, {
      retries: 2,
      retryDelayMs: 0,
      ops: {
        chmod: (async (p: fs.PathLike, m: fs.Mode) => {
          asyncChmods.push([String(p), Number(m)]);
          await fsp.chmod(p, m);
        }) as typeof fsp.chmod,
        unlink: (async (p: fs.PathLike) => {
          if (!failedAsyncUnlink && String(p) === f2) {
            failedAsyncUnlink = true;
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          }
          await fsp.unlink(p);
        }) as typeof fsp.unlink,
      },
    });
    expect(ok2).toBe(true);
    expect(fs.existsSync(dir2)).toBe(false);
    expect(asyncChmods).toContainEqual([f2, 0o600]);
    expect(asyncChmods.some(([p]) => path.resolve(p) === path.resolve(os.tmpdir()))).toBe(false);

    // Unknown non-symlink reparse point (Dirent reports symlink, lstat reports directory): never traverse!
    const dir3 = makeTmp('qed-temp-reparse-');
    const sub = path.join(dir3, 'mountpoint');
    fs.mkdirSync(sub);
    const inside = path.join(sub, 'precious.txt');
    fs.writeFileSync(inside, 'KEEP', 'utf8');
    const fakeDirent = { name: 'mountpoint', isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false } as fs.Dirent;
    const ok3 = removeTempPathSync(dir3, {
      retries: 0,
      ops: {
        readdirSync: ((p: fs.PathLike) => {
          if (String(p) === dir3) return [fakeDirent] as never;
          throw new Error('should never enter unknown reparse point');
        }) as typeof fs.readdirSync,
      },
    });
    expect(ok3).toBe(false);
    expect(fs.readFileSync(inside, 'utf8')).toBe('KEEP');
  });

  it('skips futile ENOTEMPTY rmdir retries on ancestors when a child already failed, and respects AbortSignal', async () => {
    const dir = makeTmp('qed-temp-cascade-');
    const nested = path.join(dir, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const locked = path.join(nested, 'busy.txt');
    fs.writeFileSync(locked, '1', 'utf8');
    let rmdirCalls = 0;
    const ok = await removeTempPath(dir, {
      retries: 2,
      retryDelayMs: 0,
      ops: {
        unlink: async () => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        },
        rmdir: async () => {
          rmdirCalls++;
          throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' });
        },
      },
    });
    expect(ok).toBe(false);
    expect(rmdirCalls).toBe(0);

    // AbortSignal stops immediately
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await removeTempPath(dir, { signal: ctrl.signal })).toBe(false);
    expect(fs.existsSync(locked)).toBe(true);

    // Subdir handle.read() throwing marks tree failed instead of throwing out of removeTempPath
    const badDir = makeTmp('qed-temp-unit-');
    fs.writeFileSync(path.join(badDir, 'stay.txt'), '1', 'utf8');
    const readFailOk = await removeTempPath(badDir, {
      retries: 0,
      ops: {
        opendir: (async () => ({
          read: async () => {
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          },
          close: async () => undefined,
        })) as unknown as typeof fsp.opendir,
      },
    });
    expect(readFailOk).toBe(false);
    expect(fs.existsSync(path.join(badDir, 'stay.txt'))).toBe(true);
  });

  it('inspectTreeAge detects fresh nested files and ignores targets behind junctions', async () => {
    const dir = makeTmp('qed-temp-age-');
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'file.txt');
    fs.writeFileSync(file, 'old', 'utf8');

    const freshExt = makeTmp('qed-temp-age-ext-');
    fs.writeFileSync(path.join(freshExt, 'new.txt'), 'fresh', 'utf8');
    fs.symlinkSync(freshExt, path.join(dir, 'ext-junc'), process.platform === 'win32' ? 'junction' : 'dir');

    const realNow = Date.now();
    // 25 hours in the future -> whole tree (including birthtime!) is old; fresh file behind junction does NOT count
    const futureCutoff = realNow + 25 * 3_600_000 - 24 * 3_600_000;
    // Touch freshExt to be newer than futureCutoff
    const veryNew = new Date(futureCutoff + 60_000);
    fs.utimesSync(path.join(freshExt, 'new.txt'), veryNew, veryNew);
    expect(await inspectTreeAge(dir, futureCutoff)).toBe('old');

    // Now make ONE nested file newer than cutoff while dir stays old -> MUST report 'fresh'
    fs.utimesSync(file, veryNew, veryNew);
    expect(await inspectTreeAge(dir, futureCutoff)).toBe('fresh');
  });
});
