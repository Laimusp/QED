/**
 * Runs `qed <args>` as a subprocess WITHOUT blocking the event loop (the shared `runSelf` is spawnSync).
 * Same command line as `runSelf` (`selfCommand()`); tests inject an in-process fake `Runner`.
 */
import { spawn } from 'node:child_process';
import { selfCommand, type RunSelfResult } from '../shared/self.js';
import { killChild } from './proc.js';

export interface RunOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
}

export interface Runner {
  run(args: string[], opts?: RunOpts): Promise<RunSelfResult>;
  /** kills in-flight subprocesses (server shutdown) */
  shutdown?(): void;
}

/**
 * Env of a `qed` subprocess. The server is no Claude Code session: a session id in its env belongs to whoever started
 * it (a task's terminal, `npm run dev:server`), and `qed start` without `--session` takes that variable — a card moved
 * to «в работе» on the board would get a foreign session, and the task would look started in the main checkout.
 */
export function cliEnv(env: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...extra };
  delete out.CLAUDE_CODE_SESSION_ID;
  return out;
}

export function cliRunner(): Runner {
  const live = new Set<ReturnType<typeof spawn>>();
  return {
    shutdown() {
      for (const c of live) killChild(c);
      live.clear();
    },
    run(args, opts = {}) {
      return new Promise<RunSelfResult>((resolve) => {
        const [cmd, ...pre] = selfCommand();
        let stdout = '';
        let stderr = '';
        let done = false;
        let timedOut = false;
        const finish = (code: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          live.delete(child);
          resolve({ code, stdout, stderr: timedOut ? `${stderr}\nостановлено: нет ответа за ${Math.round((opts.timeoutMs ?? 120_000) / 1000)} с` : stderr });
        };
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(cmd, [...pre, ...args], {
            cwd: opts.cwd,
            env: cliEnv(process.env, opts.env),
            windowsHide: true,
            stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          });
        } catch (e) {
          stderr = (e as Error).message;
          resolve({ code: -1, stdout, stderr });
          return;
        }
        live.add(child);
        if (child.stdin) {
          child.stdin.on('error', () => undefined);
          child.stdin.end(opts.stdin, 'utf8');
        }
        const timer = setTimeout(() => {
          timedOut = true;
          killChild(child);
        }, opts.timeoutMs ?? 120_000);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (d: string) => {
          stdout += d;
        });
        child.stderr?.on('data', (d: string) => {
          stderr += d;
        });
        child.on('error', (e) => {
          stderr += `\n${e.message}`;
          finish(-1);
        });
        child.on('close', (code) => finish(timedOut ? -1 : (code ?? -1)));
      });
    },
  };
}

/** Human-readable lines from a CLI result: stderr lines + stdout lines that are not JSON. */
export function outputLines(r: RunSelfResult): string[] {
  const out: string[] = [];
  for (const l of r.stderr.split(/\r?\n/)) if (l.trim()) out.push(l.trim());
  const so = r.stdout.trim();
  if (so && !/^[[{]/.test(so)) for (const l of so.split(/\r?\n/)) if (l.trim()) out.push(l.trim());
  return out;
}

/** Parses stdout as JSON when it looks like JSON; null otherwise. */
export function parseJsonOut(r: RunSelfResult): unknown {
  const so = r.stdout.trim();
  if (!/^[[{]/.test(so)) return null;
  try {
    return JSON.parse(so);
  } catch {
    return null;
  }
}

/** Serializes mutating CLI calls per repo (two `qed new` at once would allocate the same id). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => undefined);
    return p;
  }
}

/**
 * Orders actions by key (T-170): an action starts after the earlier ones of each of its keys have ended, however they
 * ended, and never waits for actions of other keys. The server keys them by card: two queues of CLI calls of one project
 * (the board's and the merges') still act on one card in the order they were asked for.
 */
export class KeyedOrder {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const before = [...new Set(keys)].map((k) => this.tails.get(k)).filter((p): p is Promise<void> => !!p);
    const p = (before.length ? Promise.all(before).then(fn) : Promise.resolve().then(fn)) as Promise<T>;
    const tail = p.then(
      () => undefined,
      () => undefined,
    );
    for (const k of keys) {
      this.tails.set(k, tail);
      void tail.then(() => {
        if (this.tails.get(k) === tail) this.tails.delete(k);
      });
    }
    return p;
  }

  /** Keys with an action asked for and not ended (tests). */
  busy(): string[] {
    return [...this.tails.keys()];
  }
}
