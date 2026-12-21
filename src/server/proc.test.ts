/**
 * T-208: the server's kill by mark goes by a script file (`KILL_FILE_SCRIPT`) — the rule of T-198 kept: only the process
 * that started no later than its mark, with its tree.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KILL_FILE_SCRIPT, killProcess, killProcesses } from './proc.js';
import { psFilePath } from './psfile.js';

const WIN = process.platform === 'win32';
const WAIT = 'setInterval(() => {}, 1000)';
const kids: ChildProcess[] = [];
const saved = process.env.QED_HOME;
let home = '';
beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-kill-'));
  process.env.QED_HOME = home;
});
afterAll(() => {
  if (saved === undefined) delete process.env.QED_HOME;
  else process.env.QED_HOME = saved;
});
afterEach(() => {
  for (const k of kids.splice(0)) if (k.exitCode === null && k.signalCode === null) k.kill();
});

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

describe('killProcesses of the server (T-208)', () => {
  it('the script is ASCII and takes the marks as arguments — nothing of a call is written into it', () => {
    expect(/^[\x00-\x7f]*$/.test(KILL_FILE_SCRIPT)).toBe(true);
    expect(KILL_FILE_SCRIPT.startsWith('param([string]$list, [string]$tree)\n')).toBe(true);
    expect(KILL_FILE_SCRIPT).not.toMatch(/\d{4,}/);
  });

  it.runIf(WIN)('by the file: several marks — each by its own moment, its tree with it; a stranger under a later start, a gone pid, an unknown moment stay', async () => {
    const parent = await start(
      `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(WAIT)}], { stdio: 'ignore', windowsHide: true }); console.log(c.pid); ${WAIT}`,
    );
    const grandchild = await new Promise<number>((resolve) => parent.stdout!.once('data', (b: Buffer) => resolve(Number(String(b).trim()))));
    const at = Date.now();
    await new Promise((r) => setTimeout(r, 50));
    const stranger = await start();
    const done = await start('process.exit(0)');
    await exited(done);
    const killed = await killProcesses([
      { pid: parent.pid!, at },
      { pid: stranger.pid!, at },
      { pid: done.pid!, at: Date.now() },
      { pid: stranger.pid!, at: 0 },
      { pid: process.pid, at: Date.now() },
    ]);
    expect(killed).toEqual([parent.pid]);
    await exited(parent);
    expect(await gone(grandchild)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(stranger.pid!)).toBe(true);
    // it went by the file in QED's folder, not by an encoded command
    expect(fs.existsSync(psFilePath('kill', KILL_FILE_SCRIPT, path.join(home, 'ps')))).toBe(true);
    // one, without its tree
    const one = await start();
    expect(await killProcess(one.pid, Date.now(), { tree: false })).toBe(true);
    await exited(one);
    expect(await killProcess(0, Date.now())).toBe(false);
  }, 30_000);

  it.runIf(WIN)('marks taken right after spawn always match StartTime despite Windows coarse Date.now() tick', async () => {
    const batch: Array<{ c: ChildProcess; at: number }> = [];
    for (let i = 0; i < 12; i++) {
      const c = await start();
      batch.push({ c, at: Date.now() });
    }
    const killed = await killProcesses(
      batch.map(({ c, at }) => ({ pid: c.pid!, at })),
      { tree: false },
    );
    expect(new Set(killed)).toEqual(new Set(batch.map(({ c }) => c.pid!)));
    await Promise.all(batch.map(({ c }) => exited(c)));
  }, 30_000);
});
