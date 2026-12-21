/**
 * git for the server without blocking the event loop. The shared wrapper (`src/shared/git.ts`) is spawnSync: while the
 * server waits for such a git, every terminal on every device stands still (T-054: up to 12 s after a merge). Same env
 * and result shape as the shared wrapper; the promise never rejects — a git that could not start or answer in time is
 * code -1 with the reason in stderr.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { programPath } from '../shared/exe.js';
import type { GitResult } from '../shared/git.js';

export const GIT_TIMEOUT_MS = 60_000;
/** stdout beyond this (a runaway listing) kills the git: the caller gets code -1, not the server's memory */
export const GIT_MAX_BYTES = 64 * 1024 * 1024;

export interface GitAsyncOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** the child right after its start: a pool kills it on dispose */
  onSpawn?: (child: ChildProcess) => void;
}

export function gitAsync(args: string[], cwd: string, opts: GitAsyncOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(programPath('git'), args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C.UTF-8', ...opts.env },
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: (e as Error).message });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (code: number, why = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString('utf8');
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: why ? `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${why}` : stderr });
    };
    const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      child.kill();
      finish(-1, `git ${args[0] ?? ''}: нет ответа за ${Math.round(timeoutMs / 1000)} с`);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (b: Buffer) => {
      bytes += b.length;
      if (bytes > GIT_MAX_BYTES) {
        child.kill();
        finish(-1, `git ${args[0] ?? ''}: вывод больше ${GIT_MAX_BYTES / 1024 / 1024} МБ`);
      } else out.push(b);
    });
    child.stderr?.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e) => finish(-1, e.message));
    child.on('close', (code) => finish(code ?? -1));
    opts.onSpawn?.(child);
  });
}

const DISPOSED: GitResult = { code: -1, stdout: '', stderr: 'git не запускался: проект закрыт' };

/**
 * At most `limit` git processes at once (a pass over every record must not start hundreds of them together); the rest
 * wait in order. `dispose` kills the running ones and answers the waiting ones with code -1.
 */
export class GitPool {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly running = new Set<ChildProcess>();
  private disposed = false;
  /** git processes started (tests) */
  started = 0;

  constructor(private readonly limit = 4) {}

  run(args: string[], cwd: string, opts: Omit<GitAsyncOptions, 'onSpawn'> = {}): Promise<GitResult> {
    if (this.disposed) return Promise.resolve(DISPOSED);
    return new Promise((resolve) => {
      const start = (): void => {
        if (this.disposed) {
          resolve(DISPOSED);
          return;
        }
        this.active++;
        this.started++;
        let child: ChildProcess | null = null;
        void gitAsync(args, cwd, {
          ...opts,
          onSpawn: (c) => {
            child = c;
            this.running.add(c);
          },
        }).then((r) => {
          if (child) this.running.delete(child);
          this.active--;
          this.queue.shift()?.();
          resolve(r);
        });
      };
      if (this.active < this.limit) start();
      else this.queue.push(start);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.running) c.kill();
    this.running.clear();
    for (const start of this.queue.splice(0)) start();
  }
}
