/** Interprocess exclusion for opening a task, and for each journal/conversation an Antigravity host owns. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { etimeMs } from '../shared/kill.js';
import { sessionsDir } from '../shared/store.js';
import { pidAlive } from './proc.js';

export const taskOpenLock = (root: string, task: string) => path.join(sessionsDir(root), 'opening', task);

/** Cached async process start times (ms since epoch) so sync callers never block on PowerShell/ps. */
const START_CACHE_MAX = 128;
const START_CACHE_TTL_MS = 5_000;
const startCache = new Map<number, { start: number | null; checkedAt: number }>();
const inflightStart = new Map<number, Promise<number | null>>();

function rememberStart(pid: number, start: number | null): void {
  startCache.delete(pid);
  startCache.set(pid, { start, checkedAt: Date.now() });
  while (startCache.size > START_CACHE_MAX) {
    const oldest = startCache.keys().next().value;
    if (oldest === undefined) break;
    startCache.delete(oldest);
  }
}

/** Reads the start time (ms since epoch) of `pid` off the event loop; null when inaccessible or exited. */
export function processStartTimeMs(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (pid === process.pid) return Promise.resolve(Date.now() - process.uptime() * 1000);
  const existing = inflightStart.get(pid);
  if (existing) return existing;
  const cmd =
    process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'ps';
  const args =
    process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', `([DateTimeOffset][Diagnostics.Process]::GetProcessById(${pid}).StartTime).ToUnixTimeMilliseconds()`]
      : ['-o', 'etime=', '-p', String(pid)];
  const p = new Promise<number | null>((resolve) => {
    try {
      const child = execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout: 3_000 }, (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        if (process.platform === 'win32') {
          const start = Number(String(stdout ?? '').trim());
          resolve(Number.isFinite(start) && start > 0 ? start : null);
          return;
        }
        const elapsed = etimeMs(String(stdout ?? '').trim());
        resolve(elapsed === null ? null : Date.now() - elapsed);
      });
      child.unref?.();
    } catch {
      resolve(null);
    }
  }).then((start) => {
    rememberStart(pid, start);
    inflightStart.delete(pid);
    return start;
  });
  inflightStart.set(pid, p);
  return p;
}

/**
 * Async owner check (never blocks the event loop): an inaccessible start time is not proof of death,
 * while a pid started strictly after the mark (+1 s clock slack) is a recycled pid and no longer the owner.
 */
export async function ownerAliveAsync(pid: number, at: number): Promise<boolean> {
  if (!pidAlive(pid)) return false;
  if (pid === process.pid) return Date.now() - process.uptime() * 1000 <= at + 1000;
  const start = await processStartTimeMs(pid);
  return start === null || start <= at + 1000;
}

/** Non-blocking sync owner check: never spawns powershell.exe synchronously; uses cached async probe for foreign pids. */
function ownerAliveSync(pid: number, at: number): boolean {
  if (!pidAlive(pid)) return false;
  if (pid === process.pid) return Date.now() - process.uptime() * 1000 <= at + 1000;
  const cached = startCache.get(pid);
  if (cached && Date.now() - cached.checkedAt <= START_CACHE_TTL_MS) {
    return cached.start === null || cached.start <= at + 1000;
  }
  void processStartTimeMs(pid);
  return true;
}

/** Only the marker actually observed can be removed. rmdir cannot remove a successor's non-empty lock. */
const WIN_TRANSIENT_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN_RENAME_RETRIES = 10;
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

function drop(dir: string, marker: string): void {
  try { fs.unlinkSync(path.join(dir, marker)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  try { fs.rmdirSync(dir); } catch (e) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  }
}

function dropStageBestEffort(stage: string, marker: string): void {
  try {
    drop(stage, marker);
  } catch (e) {
    if (process.platform !== 'win32' || !WIN_TRANSIENT_RENAME.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
  }
}

/** Publish a complete, non-empty directory in one rename. Never expire a living owner by age; never blocks on PowerShell. */
export function takeSessionLock(dir: string): (() => void) | null {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const marker = `${process.pid}-${Date.now()}-${randomUUID()}`;
  const stage = fs.mkdtempSync(dir + '.tmp-');
  fs.writeFileSync(path.join(stage, marker), '');
  let acquired = false;
  try {
    let transient = 0;
    for (let attempt = 0; attempt < 3; ) {
      let renameCode = '';
      try {
        fs.renameSync(stage, dir);
        acquired = true;
        return () => drop(dir, marker);
      } catch (e) {
        renameCode = (e as NodeJS.ErrnoException).code ?? '';
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(renameCode)) throw e;
      }
      let entries: string[];
      try { entries = fs.readdirSync(dir); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          if (process.platform === 'win32' && WIN_TRANSIENT_RENAME.has(renameCode) && transient < WIN_RENAME_RETRIES) {
            transient++;
            Atomics.wait(LOCK_WAIT, 0, 0, transient * 15);
            continue;
          }
          attempt++;
          continue;
        }
        throw e;
      }
      attempt++;
      const owner = entries[0];
      if (!owner) {
        // The previous owner has removed its marker and may still be removing the directory.
        drop(dir, marker);
        continue;
      }
      const m = /^(\d+)-(\d+)-[a-f0-9-]+$/.exec(owner);
      if (entries.length !== 1 || !m || ownerAliveSync(Number(m[1]), Number(m[2]))) return null;
      drop(dir, owner);
    }
    return null;
  } finally {
    if (!acquired) dropStageBestEffort(stage, marker);
  }
}

/**
 * Async version of {@link takeSessionLock}: acquires an uncontested lock synchronously on the caller's tick,
 * and checks a live foreign owner's start time asynchronously off the event loop (for PID-reuse reclamation).
 */
export async function takeSessionLockAsync(dir: string): Promise<(() => void) | null> {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const marker = `${process.pid}-${Date.now()}-${randomUUID()}`;
  const stage = fs.mkdtempSync(dir + '.tmp-');
  fs.writeFileSync(path.join(stage, marker), '');
  let acquired = false;
  try {
    let transient = 0;
    for (let attempt = 0; attempt < 3; ) {
      let renameCode = '';
      try {
        fs.renameSync(stage, dir);
        acquired = true;
        return () => drop(dir, marker);
      } catch (e) {
        renameCode = (e as NodeJS.ErrnoException).code ?? '';
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(renameCode)) throw e;
      }
      let entries: string[];
      try { entries = fs.readdirSync(dir); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          if (process.platform === 'win32' && WIN_TRANSIENT_RENAME.has(renameCode) && transient < WIN_RENAME_RETRIES) {
            transient++;
            await new Promise((r) => setTimeout(r, transient * 15));
            continue;
          }
          attempt++;
          continue;
        }
        throw e;
      }
      attempt++;
      const owner = entries[0];
      if (!owner) {
        drop(dir, marker);
        continue;
      }
      const m = /^(\d+)-(\d+)-[a-f0-9-]+$/.exec(owner);
      if (entries.length !== 1 || !m || (await ownerAliveAsync(Number(m[1]), Number(m[2])))) return null;
      drop(dir, owner);
    }
    return null;
  } finally {
    if (!acquired) dropStageBestEffort(stage, marker);
  }
}
