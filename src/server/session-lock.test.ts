import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { takeSessionLock, takeSessionLockAsync } from './session-lock.js';

it('a dead or recycled owner is reclaimable; a delayed release cannot remove the next owner', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-session-lock-'));
  const dir = path.join(parent, 'task');
  try {
    for (const [pid, stamp] of [[999_999_999, Date.now()], [process.pid, 1]]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, `${pid}-${stamp}-abcd`), '');
      const release = takeSessionLock(dir)!;
      expect(release).toBeTypeOf('function');
      expect(takeSessionLock(dir)).toBeNull();
      release();
      const next = takeSessionLock(dir)!;
      release();
      expect(takeSessionLock(dir)).toBeNull();
      next();
    }
    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

it('takeSessionLockAsync reclaims a recycled foreign pid asynchronously without synchronous PowerShell', async () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-lock.ts'), 'utf8');
  expect(src).not.toContain('spawnSync');

  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-session-lock-async-'));
  const dir = path.join(parent, 'task');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    expect(child.pid).toBeGreaterThan(0);
    // stamp well before the child started → recycled pid
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${child.pid}-${Date.now() - 60_000}-abcd`), '');
    const release = await takeSessionLockAsync(dir);
    expect(release).toBeTypeOf('function');
    expect(await takeSessionLockAsync(dir)).toBeNull();
    release!();
    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    try {
      child.kill();
    } catch {
      /* gone */
    }
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

it('T-360: retries transient Windows EPERM/EBUSY on renameSync when lock dir does not exist', async () => {
  if (process.platform !== 'win32') return;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-session-lock-win-'));
  const dirSync = path.join(parent, 'sync-lock');
  const dirAsync = path.join(parent, 'async-lock');
  const origRename = fs.renameSync.bind(fs);
  let failSync = 4;
  let failAsync = 4;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
    if (String(dst) === dirSync && failSync > 0) {
      failSync--;
      throw Object.assign(new Error('transient lock'), { code: failSync % 2 === 0 ? 'EBUSY' : 'EPERM' });
    }
    if (String(dst) === dirAsync && failAsync > 0) {
      failAsync--;
      throw Object.assign(new Error('transient lock'), { code: failAsync % 2 === 0 ? 'EACCES' : 'EBUSY' });
    }
    return origRename(src, dst);
  });
  try {
    const r1 = takeSessionLock(dirSync);
    expect(r1).toBeTypeOf('function');
    expect(failSync).toBe(0);
    r1!();

    const r2 = await takeSessionLockAsync(dirAsync);
    expect(r2).toBeTypeOf('function');
    expect(failAsync).toBe(0);
    r2!();

    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    spy.mockRestore();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
