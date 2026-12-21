/**
 * T-198: a kill by pid reaches only the process meant — a child Node has not seen exit, or a process that started no
 * later than its mark. The «stranger» stands for whoever Windows gave a freed pid to.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { etimeMs, fileTimeOf, isoCeilMs, killChild, killProcess, killProcesses } from './kill.js';

const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) if (k.exitCode === null && k.signalCode === null) k.kill();
});

const WAIT = 'setInterval(() => {}, 1000)';
function start(code = WAIT): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  kids.push(c);
  return new Promise((resolve, reject) => {
    c.once('spawn', () => resolve(c));
    c.once('error', reject);
  });
}
const exited = (c: ChildProcess): Promise<void> => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => c.once('exit', () => r())));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const gone = async (pid: number, ms = 10_000): Promise<boolean> => {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
};

describe('killChild', () => {
  it('kills a child that runs', async () => {
    const c = await start();
    killChild(c);
    await exited(c);
    expect(alive(c.pid!)).toBe(false);
  });

  it('an exited child whose pid now names another process: that process stays', async () => {
    const old = await start('process.exit(0)');
    await exited(old);
    const stranger = await start();
    // what Windows does after the exit: the same number for a new process
    (old as { pid?: number }).pid = stranger.pid;
    killChild(old);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(stranger.pid!)).toBe(true);
  });

  it('nothing to kill: no child, never started', () => {
    expect(() => killChild(null)).not.toThrow();
    expect(() => killChild(undefined)).not.toThrow();
  });
});

describe('killProcesses', () => {
  it('a process that started after the mark is another one under the same pid: it stays', async () => {
    const at = Date.now(); // the moment the process meant surely ran — before the stranger existed
    await new Promise((r) => setTimeout(r, 50));
    const stranger = await start();
    expect(await killProcesses([{ pid: stranger.pid!, at }])).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(stranger.pid!)).toBe(true);
  }, 30_000);

  it('the process meant — started before its mark — goes, with its children', async () => {
    const parent = await start(
      `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(WAIT)}], { stdio: 'ignore', windowsHide: true }); console.log(c.pid); ${WAIT}`,
    );
    const grandchild = await new Promise<number>((resolve) => parent.stdout!.once('data', (b: Buffer) => resolve(Number(String(b).trim()))));
    expect(alive(grandchild)).toBe(true);
    expect(await killProcess(parent.pid, Date.now())).toBe(true);
    await exited(parent);
    expect(await gone(grandchild)).toBe(true);
  }, 30_000);

  it('several marks in one go: each by its own moment; a gone pid and an unknown moment kill nothing', async () => {
    const meant = await start();
    const at = Date.now();
    await new Promise((r) => setTimeout(r, 50));
    const stranger = await start();
    const done = await start('process.exit(0)');
    await exited(done);
    const killed = await killProcesses([
      { pid: meant.pid!, at },
      { pid: stranger.pid!, at },
      { pid: done.pid!, at: Date.now() },
      { pid: stranger.pid!, at: 0 },
    ]);
    expect(killed).toEqual([meant.pid]);
    await exited(meant);
    expect(alive(stranger.pid!)).toBe(true);
  }, 30_000);

  it('never this process itself', async () => {
    expect(await killProcesses([{ pid: process.pid, at: Date.now() }])).toEqual([]);
    expect(await killProcess(0, Date.now())).toBe(false);
  });
});

describe('the moments', () => {
  it('FILETIME of a mark covers its whole ms', () => {
    // 2026-11-06T18:15:42.126Z — a start at .126793 (as Windows wrote one) is no later than a mark taken at .126
    const at = Date.parse('2026-11-06T18:15:42.126Z');
    expect(fileTimeOf(at) >= 134384625421267939n).toBe(true);
    expect(fileTimeOf(at - 1) < 134384625421267939n).toBe(true);
  });

  it('ps etime and an ISO time of whole seconds', () => {
    expect(etimeMs('05:07')).toBe(307_000);
    expect(etimeMs('1:02:03')).toBe(3_723_000);
    expect(etimeMs(' 2-01:00:00\n')).toBe(176_400_000);
    expect(etimeMs('')).toBeNull();
    expect(isoCeilMs('2026-11-06T21:00:00+03:00')).toBe(Date.parse('2026-11-06T18:00:00.999Z'));
    expect(isoCeilMs('')).toBe(0);
  });
});
