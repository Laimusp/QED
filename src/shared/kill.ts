/**
 * Killing a process by its number without hitting another one (T-198).
 *
 * Windows gives a freed pid to a new process soon: 400 starts of cmd.exe in a row gave 341 distinct pids, the first
 * repeat after 68 starts (measured 06.11.2026). A pid names the process only while something holds that process open:
 * its parent until Node has seen the exit (libuv keeps the handle until then), or the process itself while it runs.
 * node-pty holds nothing: the pid of an exited pty process went to another process before node-pty reported the exit
 * (1 of 12 runs; the report comes ~1 s late). `taskkill /F` ends its victim with code 1 and no output — what git and the
 * holder's sessions showed in the full test runs of 05.11 (T-193).
 * The children `taskkill /T` walks are safe: it skips a process started before its parent (measured: an orphan whose
 * dead parent's pid went to a new process outlived `taskkill /T` of that new process).
 *
 * So: a child of this process — {@link killChild}; a pid from anywhere else (a file, a message, another process) — with
 * a moment it surely ran under that pid ({@link ProcessMark}): {@link killProcesses} kills only a process that started
 * no later than that moment.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/** A process known by its number. */
export interface ProcessMark {
  pid: number;
  /**
   * ms since the epoch: a moment the process surely ran under `pid` — taken by the process itself while it ran, or by
   * whoever held it open then (its parent before Node saw the exit). A process under this pid that started later is
   * another one: the one meant had ended before its pid could pass on. 0 — unknown: such a mark kills nothing.
   */
  at: number;
}

/**
 * Windows coarse clock slack (ms): Node `Date.now()` reads coarse `GetSystemTimeAsFileTime` (tick 1–15.625 ms), while
 * `CreateProcess` stamps `StartTime` from `KeQuerySystemTimePrecise`, so a process spawned just before `Date.now()` can
 * have `StartTime` up to `tick + 1 ms` past `Math.floor(Date.now())` (observed +0.1 ms past `fileTimeOf` at 1 ms tick).
 */
export const WIN_CLOCK_SLACK_MS = 20;

/** Windows FILETIME (100 ns since 1601) of the end of the ms `at`: a start within that ms still counts as «no later». */
export function fileTimeOf(at: number): bigint {
  return (BigInt(Math.floor(at)) + 1n) * 10_000n + 116_444_736_000_000_000n;
}

/** Kills `pid` and its children (Windows: taskkill /T; POSIX: the process group, then the pid). The pid must be the one meant. */
function killTree(pid: number | undefined, tree = true): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    return;
  }
  if (tree) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* no group of its own */
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * Kills the tree of `child`, a child of this process, unless Node has seen it exit: until then libuv keeps its handle
 * open and Windows cannot give its pid to another process. The check and the kill run in one go (spawnSync): the exit
 * cannot be taken in between.
 */
export function killChild(child: ChildProcess | null | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  killTree(child.pid);
}

const valid = (m: ProcessMark): boolean => Number.isInteger(m.pid) && m.pid > 0 && m.pid !== process.pid && Number.isFinite(m.at) && m.at > 0;

/**
 * The script that kills each mark's process (tree) only if it started no later than its moment. The process is held open
 * from the check to the kill (`$p.Handle`), so its pid cannot pass to another process in between. Only numbers go in.
 */
export function killScript(marks: readonly ProcessMark[], tree: boolean): string {
  const list = marks.map((m) => `${m.pid},${fileTimeOf(m.at + WIN_CLOCK_SLACK_MS)}`).join(',');
  // no `2>&1` on taskkill: Windows PowerShell 5.1 turns a native stderr line in the pipeline into an error record
  return [
    `$marks = @(${list})`,
    "$taskkill = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\\taskkill.exe' } else { 'taskkill.exe' }",
    '$killed = @()',
    '$held = @()',
    'for ($i = 0; $i -lt $marks.Count; $i += 2) {',
    '  try {',
    '    $p = [Diagnostics.Process]::GetProcessById([int]$marks[$i])',
    '    $null = $p.Handle',
    '    $held += $p',
    '    if ($p.HasExited) { continue }',
    '    if ($p.StartTime.ToFileTime() -gt [long]$marks[$i + 1]) { continue }',
    `    & $taskkill /PID $marks[$i]${tree ? ' /T' : ''} /F | Out-Null`,
    '    $killed += $marks[$i]',
    '  } catch {}',
    '}',
    "[Console]::Out.Write(($killed -join ' '))",
  ].join('\n');
}

/** `[[dd-]hh:]mm:ss` of `ps -o etime=` in ms; null — not that. */
export function etimeMs(s: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  const [d, h, mi, se] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0));
  return (((d * 24 + h) * 60 + mi) * 60 + se) * 1000;
}

/**
 * POSIX only (Windows — false): true if the process under `m.pid` started no later than `m.at` (ps gives whole seconds:
 * one of slack). A check before a signal of one's own (SIGTERM): POSIX hands pids out in a row, a reuse takes long.
 */
export function startedBy(m: ProcessMark): boolean {
  if (process.platform === 'win32' || !valid(m)) return false;
  const r = spawnSync('ps', ['-o', 'etime=', '-p', String(m.pid)], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
  const ms = r.status === 0 ? etimeMs(String(r.stdout ?? '')) : null;
  return ms !== null && Date.now() - ms - 1_000 <= m.at;
}

/**
 * Kills the process of each mark — with its tree unless `tree: false` — if it still runs and started no later than the
 * mark's moment; a later one under the same pid is another process and stays. This process itself is never a target.
 * Resolves to the pids killed; never rejects. Windows: one PowerShell for all (~0.2 s more than taskkill under load).
 */
export function killProcesses(marks: readonly ProcessMark[], o: { tree?: boolean } = {}): Promise<number[]> {
  const list = marks.filter(valid);
  const tree = o.tree !== false;
  if (!list.length) return Promise.resolve([]);
  if (process.platform !== 'win32') {
    const out: number[] = [];
    for (const m of list) {
      if (!startedBy(m)) continue;
      killTree(m.pid, tree);
      out.push(m.pid);
    }
    return Promise.resolve(out);
  }
  return new Promise((resolve) => {
    let out = '';
    let child: ChildProcess;
    try {
      const encoded = Buffer.from(killScript(list, tree), 'utf16le').toString('base64');
      // by its full path: a test may run with a PATH of its own
      const root = process.env.SystemRoot || process.env.SYSTEMROOT;
      const ps = root ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
      child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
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

/** ms since the epoch of an ISO time of whole seconds (nowIso), rounded up to the end of its second; 0 — no time. */
export function isoCeilMs(iso: string | undefined): number {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t + 999 : 0;
}
