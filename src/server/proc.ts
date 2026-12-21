/**
 * Process helpers for the server: kill a process tree, probe a pid, resolve the `claude` launcher for a pty.
 * A kill by a bare pid is gone (T-198): Windows gives a freed pid to the next process within seconds — a child goes by
 * `killChild`, any other pid with the moment it surely ran (`killProcess`, src/shared/kill.ts).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { envValue } from '../shared/exe.js';
import { fileTimeOf, killChild, killProcesses as killByScript, WIN_CLOCK_SLACK_MS, type ProcessMark } from '../shared/kill.js';
import { claudeCommand, cmdSafeArgs } from '../shared/self.js';
import { psScriptFile } from './psfile.js';

export { killChild, type ProcessMark } from '../shared/kill.js';

/**
 * `killScript` of src/shared/kill.ts with the marks as its arguments (`-list "<pid>,<FILETIME>,…" -tree 1|0`): the same
 * file every time (T-208) — its encoded command held the event loop of the terminal holder, every terminal, 0.2–2 s
 * inside spawn() at each kill of a session (a tab closed, a chat moved, a profile changed). Only numbers go in.
 */
export const KILL_FILE_SCRIPT = [
  'param([string]$list, [string]$tree)',
  "$marks = @($list.Split(',') | Where-Object { $_ -ne '' })",
  "$taskkill = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\\taskkill.exe' } else { 'taskkill.exe' }",
  '$killed = @()',
  '$held = @()',
  'for ($i = 0; $i + 1 -lt $marks.Count; $i += 2) {',
  '  try {',
  '    $p = [Diagnostics.Process]::GetProcessById([int]$marks[$i])',
  '    $null = $p.Handle',
  '    $held += $p',
  '    if ($p.HasExited) { continue }',
  '    if ($p.StartTime.ToFileTime() -gt [long]$marks[$i + 1]) { continue }',
  "    if ($tree -eq '1') { & $taskkill /PID $marks[$i] /T /F | Out-Null } else { & $taskkill /PID $marks[$i] /F | Out-Null }",
  '    $killed += $marks[$i]',
  '  } catch {}',
  '}',
  "[Console]::Out.Write(($killed -join ' '))",
].join('\n');

const validMark = (m: ProcessMark): boolean => Number.isInteger(m.pid) && m.pid > 0 && m.pid !== process.pid && Number.isFinite(m.at) && m.at > 0;

/**
 * `killProcesses` of src/shared/kill.ts (T-198: only a process that started no later than its mark) through the script
 * file {@link KILL_FILE_SCRIPT}; elsewhere than Windows, or no file can be written — the shared one as it is. Resolves
 * to the pids killed; never rejects.
 */
export async function killProcesses(marks: readonly ProcessMark[], o: { tree?: boolean } = {}): Promise<number[]> {
  const list = marks.filter(validMark);
  if (!list.length) return [];
  const file = process.platform === 'win32' ? await psScriptFile('kill', KILL_FILE_SCRIPT) : null;
  if (!file) return killByScript(list, o);
  const arg = list.map((m) => `${m.pid},${fileTimeOf(m.at + WIN_CLOCK_SLACK_MS)}`).join(',');
  return new Promise((resolve) => {
    let out = '';
    let child: ChildProcess;
    try {
      // by its full path: a test may run with a PATH of its own
      const root = process.env.SystemRoot || process.env.SYSTEMROOT;
      const ps = root ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
      child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-list', arg, '-tree', o.tree === false ? '0' : '1'], {
        cwd: os.tmpdir(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => killChild(child), 60_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(
        out
          .split(/\s+/)
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    });
  });
}

/** {@link killProcesses} for one: true — killed. */
export async function killProcess(pid: number | undefined, at: number | undefined, o: { tree?: boolean } = {}): Promise<boolean> {
  if (!pid || !at) return false;
  return (await killProcesses([{ pid, at }], o)).includes(pid);
}

/** true if a process with this pid exists (EPERM counts as alive). */
export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Image name of a process (`node.exe`, `claude`, …) or null when it cannot be determined. */
export function processName(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      const line = String(r.stdout ?? '')
        .split(/\r?\n/)
        .find((l) => l.startsWith('"'));
      const m = line ? /^"([^"]*)"/.exec(line) : null;
      return m ? m[1] : null;
    }
    const r = spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
    const name = String(r.stdout ?? '').trim();
    return name || null;
  } catch {
    return null;
  }
}

/** What a session pid may look like: claude itself, node (npm install / fake), cmd.exe (`.cmd` shim), bun (native builds). */
const SESSION_PROCESS_RE = /^(claude|codex|agy|node|cmd|bun)(\.exe)?$/i;

/**
 * true if `pid` is alive and looks like a Claude session process. Guards the startup scan against pid reuse after a
 * reboot (Windows hands out low pids again): an alive pid with a foreign image name (chrome.exe, …) is not our session.
 * An unknown name (tasklist/ps failed) counts as alive.
 */
export function pidLooksLikeSession(pid: number | undefined): boolean {
  if (pid === process.pid) return true;
  if (!pidAlive(pid)) return false;
  const name = processName(pid as number);
  return name === null || SESSION_PROCESS_RE.test(name);
}

export interface PtyLauncher {
  /** executable to start inside the pty (an .exe, node, or cmd.exe for a shim of an unknown kind) */
  file: string;
  /** leading args before the claude args */
  pre: string[];
  /** cmd.exe runs a shim of an unknown kind: the claude args must pass `cmdSafeArgs` ({@link claudeLaunch}) */
  viaCmd?: boolean;
}

/**
 * How to launch `claude` inside a pty or a spawn (`claudeCommand`, T-185): the full path from PATH only — never a
 * `claude.exe` of the project folder; an npm `claude.cmd` — node with its script or the program it wraps, started
 * directly (ConPTY cannot start a `.cmd` by name, and cmd.exe would act on `&` in a task's title). A shim of an
 * unknown kind goes through `cmd.exe /c`.
 */
export function resolveClaudeForPty(env: NodeJS.ProcessEnv = process.env): PtyLauncher {
  const c = claudeCommand(env);
  if (!c.viaCmd) return { file: c.cmd, pre: c.pre };
  return { file: envValue(env, 'ComSpec') || 'cmd.exe', pre: ['/c', c.cmd], viaCmd: true };
}

/** The program and arguments that start `claude` with `args`; through cmd.exe — arguments checked (throws, `cmdSafeArgs`). */
export function claudeLaunch(args: readonly string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  const l = resolveClaudeForPty(env);
  return { file: l.file, args: [...l.pre, ...(l.viaCmd ? cmdSafeArgs(args) : args)] };
}
