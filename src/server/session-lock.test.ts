import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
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
