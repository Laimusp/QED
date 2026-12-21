/**
 * Second opinion (T-072): the queue of the models across QED processes on this PC — one agy at a time (its own profile
 * folder has one lock, and its account's quota is one), Codex and Claude two at most. A place is a file `~/.qed/review-slots/
 * <model>-<n>.lock` made without replacing (`createFileExclusive`) with the pid and unique token of the `qed review`
 * process that holds it; a place whose process is gone (or whose pid was recycled) or older than SLOT_MAX_AGE_MS is
 * reclaimed under a per-slot atomic directory guard so a live holder can never lose its lock to a racing reclaimer.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HelperId } from '../../shared/api.js';
import { qedHome } from '../../shared/settings.js';
import { createFileExclusive } from '../../shared/store.js';
import { ownerAliveAsync, takeSessionLockAsync } from '../session-lock.js';

export const SLOT_COUNT: Record<HelperId, number> = { codex: 2, antigravity: 1, claude: 2 };
/** longer than any run (25 min) with its waiting: a lock this old is a leftover of a pid reused by another program */
export const SLOT_MAX_AGE_MS = 3 * 3600_000;
export const SLOT_POLL_MS = 2_000;
/** maximum time waiting in the queue before giving up (unless overridden via `timeoutMs`) */
export const SLOT_WAIT_TIMEOUT_MS = 60 * 60_000;

export function slotsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'review-slots');
}

interface SlotFile {
  pid: number;
  task: string;
  at: number;
  token?: string;
}

function readSlot(file: string): SlotFile | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SlotFile>;
    if (typeof v.pid !== 'number' || typeof v.at !== 'number') return null;
    const out: SlotFile = { pid: v.pid, task: String(v.task ?? ''), at: v.at };
    if (typeof v.token === 'string' && v.token) out.token = v.token;
    return out;
  } catch {
    return null;
  }
}

/** A place nobody holds: unreadable file, age past SLOT_MAX_AGE_MS, dead pid, or pid reused after `at`. */
async function stale(s: SlotFile | null, now: number): Promise<boolean> {
  if (!s || now - s.at > SLOT_MAX_AGE_MS) return true;
  return !(await ownerAliveAsync(s.pid, s.at));
}

function abortReason(signal?: AbortSignal): Error {
  const r = signal?.reason;
  if (r instanceof Error && !(r instanceof DOMException && r.name === 'AbortError')) return r;
  const err = new Error(typeof r === 'string' && r ? r : 'ожидание места в очереди отменено');
  err.name = 'AbortError';
  return err;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SlotOptions {
  task: string;
  /** called once when every place is taken: the model waits in the queue */
  onWait?: () => void;
  pollMs?: number;
  /** cancels waiting in the queue */
  signal?: AbortSignal;
  /** maximum ms to wait for a free slot (default SLOT_WAIT_TIMEOUT_MS) */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Waits for a place of `id` and takes it; resolves to its release (removes the file only if it is still ours).
 * Rejects on `signal` abort or after `timeoutMs` waiting.
 */
export async function acquireSlot(id: HelperId, o: SlotOptions): Promise<() => void> {
  const dir = slotsDir(o.env);
  fs.mkdirSync(dir, { recursive: true });
  const timeoutMs = o.timeoutMs ?? SLOT_WAIT_TIMEOUT_MS;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  let told = false;
  for (;;) {
    if (o.signal?.aborted) throw abortReason(o.signal);
    for (let i = 0; i < SLOT_COUNT[id]; i++) {
      if (o.signal?.aborted) throw abortReason(o.signal);
      const file = path.join(dir, `${id}-${i}.lock`);
      const unlock = await takeSessionLockAsync(`${file}.guard`);
      if (!unlock) continue;
      try {
        const token = randomUUID();
        const mine: SlotFile = { pid: process.pid, task: o.task, at: Date.now(), token };
        if (createFileExclusive(file, JSON.stringify(mine))) return () => release(file, token);
        if (await stale(readSlot(file), Date.now())) {
          fs.rmSync(file, { force: true });
          if (createFileExclusive(file, JSON.stringify(mine))) return () => release(file, token);
        }
      } finally {
        unlock();
      }
    }
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('не дождался свободного места в очереди второго мнения');
    if (!told) {
      told = true;
      o.onWait?.();
    }
    await waitAbortable(Math.min(o.pollMs ?? SLOT_POLL_MS, left), o.signal);
  }
}

function release(file: string, token: string): void {
  const s = readSlot(file);
  if (s && s.pid === process.pid && (!s.token || s.token === token)) fs.rmSync(file, { force: true });
}
