/**
 * T-198: node-pty holds no handle of a session's process and reports its exit ~1 s late (its output is flushed first),
 * so `live` is still true while the pid may already be another process's. kill() then must not go by the pid.
 * A file of its own: the kill by pid is watched through a mock of proc.js (the real one underneath).
 */
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./proc.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./proc.js')>();
  return { ...real, killProcess: vi.fn(real.killProcess) };
});

const { killProcess } = await import('./proc.js');
const { PtyManager, ptyExited } = await import('./pty.js');

const WIN = process.platform === 'win32';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

async function until(what: string, probe: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (probe()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`не дождался: ${what}`);
}

describe.runIf(WIN)('PtyManager.kill after the session ended by itself', () => {
  it('the second before node-pty reports the exit: neither kill() nor its fallback goes by the pid', async () => {
    const m = new PtyManager({ killGraceMs: 300 });
    const exits: number[] = [];
    m.on('exit', (_id, code) => exits.push(code));
    try {
      m.spawn({ id: 's', file: 'cmd.exe', args: ['/c', 'exit 0'], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
      await until('номер процесса сессии', () => (m.pid('s') ?? 0) > 0);
      const pid = m.pid('s')!;
      await until('процесс сессии вышел', () => !alive(pid));
      await new Promise((r) => setTimeout(r, 100)); // node-pty takes its own word of the exit
      expect(m.isLive('s')).toBe(true); // what the server sees: still running
      expect(m.kill('s')).toBe(true);
      await new Promise((r) => setTimeout(r, 500)); // past the fallback of the grace period
      expect(killProcess).not.toHaveBeenCalled();
      await until('выход сессии', () => exits.length > 0);
    } finally {
      m.killAll();
      m.release('s');
    }
  }, 30_000);

  it('a session that runs: kill() goes by its pid with the moment it was learned', async () => {
    const m = new PtyManager({ killGraceMs: 5_000 });
    const exits: number[] = [];
    m.on('exit', (_id, code) => exits.push(code));
    try {
      m.spawn({ id: 'r', file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
      await until('номер процесса сессии', () => (m.pid('r') ?? 0) > 0);
      const before = Date.now();
      expect(m.pidAt('r')).toBeGreaterThan(0);
      expect(m.pidAt('r')).toBeLessThanOrEqual(before);
      expect(m.kill('r')).toBe(true);
      expect(killProcess).toHaveBeenCalledWith(m.pid('r'), m.pidAt('r'));
      await until('выход сессии', () => exits.length > 0, 20_000);
    } finally {
      m.killAll();
      m.release('r');
    }
  }, 40_000);

  it('ptyExited: no pty, or one without the private field — false', () => {
    expect(ptyExited(null)).toBe(false);
    expect(ptyExited({} as never)).toBe(false);
  });
});
