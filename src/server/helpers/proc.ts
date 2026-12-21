/** Locate and start the exact program selected by the shared resolver, without a second PATH search. */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HelperId } from '../../shared/api.js';
import { CMD_UNSAFE_RE } from '../../shared/exe.js';
import { helperCommand, quoteWin } from '../../shared/self.js';
import { killChild } from '../proc.js';

export interface HelperRun {
  /** exit code; null — killed or not started */
  code: number | null;
  stdout: string;
  stderr: string;
  /** the time limit ran out: the process tree was killed */
  timedOut: boolean;
  /** the program could not start (spawn error) */
  failed?: string;
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** A bare fallback name signals a missing program. Never look for it relative to the project. */
export async function locateHelper(id: HelperId, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const { cmd, pre, shell } = helperCommand(id, env);
  if (id === 'antigravity' && shell) return null; // ACP cannot run through a batch wrapper
  if (!path.isAbsolute(cmd) || !(await isFile(cmd))) return null;
  if (!pre.length) return cmd;
  return path.isAbsolute(pre[0]) && (await isFile(pre[0])) ? pre[0] : null;
}

/** A shell command line checked against cmd.exe metacharacters (`CMD_UNSAFE_RE`, T-279 H4). */
export function shellLine(cmd: string, args: readonly string[]): string {
  for (const s of [cmd, ...args]) {
    if (CMD_UNSAFE_RE.test(s)) {
      throw new Error(`запуск через cmd.exe отклонён — в аргументе «${s.replace(/\s+/g, ' ').slice(0, 40)}» есть знаки, которые cmd.exe выполнит как команду`);
    }
  }
  const q = (s: string) => (/^[\w.:\\/=@+-]+$/.test(s) ? s : quoteWin(s));
  return [q(cmd), ...args.map(q)].join(' ');
}

/** Spawns the program of `id` with `args` (stdio pipes, hidden window, utf8 text). */
export function spawnHelper(id: HelperId, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): ChildProcess {
  const { cmd, pre, shell } = helperCommand(id, opts.env);
  const o: SpawnOptions = { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  const child = shell ? spawn(shellLine(cmd, [...pre, ...args]), { ...o, shell: true }) : spawn(cmd, [...pre, ...args], o);
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  return child;
}

/** Runs the program to its end (or `timeoutMs`, then its tree is killed); stdin gets `input` or EOF at once. */
export function runHelper(id: HelperId, args: readonly string[], opts: { timeoutMs: number; input?: string; env?: NodeJS.ProcessEnv; cwd?: string }): Promise<HelperRun> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnHelper(id, args, opts);
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, failed: (e as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const finish = (r: HelperRun) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
      // a killed shell may keep its pipes open a moment longer: the answer does not wait for them
      setTimeout(() => finish({ code: null, stdout, stderr, timedOut: true }), 500).unref?.();
    }, opts.timeoutMs);
    child.stdout?.on('data', (d: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d;
    });
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < 256 * 1024) stderr += d;
    });
    child.on('error', (e) => finish({ code: null, stdout, stderr, timedOut, failed: e.message }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
    child.stdin?.on('error', () => undefined); // the program exited before reading its input
    child.stdin?.end(opts.input ?? '');
  });
}

/** `codex-cli 0.154.0` → `0.154.0`, `agy 1.4.7` → `1.4.7`; '' when the output has no version. */
export function parseVersion(out: string): string {
  const m = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)\b/.exec(out);
  return m ? m[1] : '';
}

/** The first meaningful line of a program's output, for a person (trimmed, at most 200 characters). */
export function firstLine(...texts: string[]): string {
  for (const t of texts) {
    const line = t
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (line) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }
  return '';
}
