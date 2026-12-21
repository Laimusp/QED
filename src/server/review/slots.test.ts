import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireSlot, SLOT_MAX_AGE_MS, slotsDir } from './slots.js';

const dirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];

function makeEnv(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-slots-'));
  dirs.push(home);
  return { ...process.env, QED_HOME: home };
}

afterEach(() => {
  for (const c of children.splice(0)) {
    try {
      c.kill();
    } catch {
      /* gone */
    }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('review/slots.ts (T-281)', () => {
  it('reclaims a stale slot without losing a live holder under contention', async () => {
    const env = makeEnv();
    const dir = slotsDir(env);
    fs.mkdirSync(dir, { recursive: true });
    // dead holder in the only antigravity slot
    const lockFile = path.join(dir, 'antigravity-0.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, task: 'T-DEAD', at: Date.now() }));

    let active = 0;
    let maxActive = 0;
    const runOne = async (task: string) => {
      const release = await acquireSlot('antigravity', { task, env, pollMs: 25, timeoutMs: 10_000 });
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 60));
      active--;
      release();
    };

    await Promise.all([runOne('T-001'), runOne('T-002'), runOne('T-003')]);
    expect(maxActive).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('reclaims a slot whose living pid started after the lock stamp (PID reuse)', async () => {
    const env = makeEnv();
    const dir = slotsDir(env);
    fs.mkdirSync(dir, { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);
    // lock stamp is 60 s older than the freshly spawned process → recycled PID
    const lockFile = path.join(dir, 'antigravity-0.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, task: 'T-OLD', at: Date.now() - 60_000 }));

    const release = await acquireSlot('antigravity', { task: 'T-NEW', env, pollMs: 25, timeoutMs: 10_000 });
    try {
      const held = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid: number; task: string; token?: string };
      expect(held.pid).toBe(process.pid);
      expect(held.task).toBe('T-NEW');
      expect(held.token).toBeTruthy();
    } finally {
      release();
    }
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('delayed release of an expired lock cannot delete a successor lock of the same pid', async () => {
    const env = makeEnv();
    const dir = slotsDir(env);
    const lockFile = path.join(dir, 'antigravity-0.lock');

    const firstRelease = await acquireSlot('antigravity', { task: 'T-1', env, pollMs: 20 });
    const first = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid: number; task: string; at: number; token: string };
    // age the first lock past SLOT_MAX_AGE_MS so a successor reclaims it
    fs.writeFileSync(lockFile, JSON.stringify({ ...first, at: Date.now() - SLOT_MAX_AGE_MS - 10_000 }));

    const secondRelease = await acquireSlot('antigravity', { task: 'T-2', env, pollMs: 20 });
    // stale first release runs late: must not remove second holder's lock
    firstRelease();
    expect(fs.existsSync(lockFile)).toBe(true);
    expect((JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { task: string }).task).toBe('T-2');
    secondRelease();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('cancels waiting cleanly via AbortSignal and enforces timeoutMs', async () => {
    const env = makeEnv();
    const hold = await acquireSlot('antigravity', { task: 'T-HOLD', env, pollMs: 20 });
    try {
      const ac = new AbortController();
      let waited = false;
      const pending = acquireSlot('antigravity', {
        task: 'T-ABORT',
        env,
        pollMs: 50,
        signal: ac.signal,
        onWait: () => {
          waited = true;
          ac.abort();
        },
      });
      await expect(pending).rejects.toThrow(/отменено/);
      expect(waited).toBe(true);

      await expect(acquireSlot('antigravity', { task: 'T-TIME', env, pollMs: 25, timeoutMs: 80 })).rejects.toThrow(/не дождался/);
    } finally {
      hold();
    }
  });
});
