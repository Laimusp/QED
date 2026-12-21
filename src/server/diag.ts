/**
 * Journal of terminal stalls (SPEC §«HTTP/WS API» POST /api/diag): what the board saw (api.ts DiagEvent: stalls, how long the page
 * took to show the board) and the server's own event-loop stalls, one JSON line each in `~/.qed/diag.jsonl` — so a
 * freeze or a slow launch the owner noticed can be matched with facts. Past 1 MB the file becomes `diag.old.jsonl`
 * (one older generation kept).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DiagEvent, DiagKind } from '../shared/api.js';
import { qedHome } from './repos.js';

export const DIAG_MAX_BYTES = 1024 * 1024;
export const DIAG_MAX_EVENTS = 50;
/** A timer this late means the event loop was blocked — every terminal stood still meanwhile. */
export const STALL_MIN_MS = 500;
/** Longer is a sleeping computer, not a stall. */
export const STALL_MAX_MS = 60_000;

const KINDS: ReadonlySet<string> = new Set<DiagKind>(['frame-gap', 'long-task', 'webgl-lost', 'ws-reconnect', 'server-stall', 'board-load', 'wake']);

export function diagPath(): string {
  return path.join(qedHome(), 'diag.jsonl');
}

/**
 * An event as the journal keeps it: `long-task` and `frame-gap` of the board carry `what` (T-208) — what it was doing:
 * the frame's split and longest scripts, its last heavy steps, its state (ui/src/lib/diag.ts `describeStall`). The
 * field waits for its place in api.ts DiagEvent (src/shared is the arbiter's); the board sends it already.
 */
export type StoredDiag = DiagEvent & { what?: string };
/** `what` is cut to this many characters: a line of the journal stays a line. */
export const DIAG_WHAT_MAX = 600;
/** `wake` (T-227): how the board learned its connection lives after a while hidden, and how long it was hidden */
const WITH_WHAT: ReadonlySet<string> = new Set(['long-task', 'frame-gap', 'wake']);

/** The valid events of a POST body (unknown kinds and bad fields dropped, at most 50); a string when it is not `{events: [...]}`. */
export function parseDiag(body: unknown): StoredDiag[] | string {
  const list = body && typeof body === 'object' ? (body as { events?: unknown }).events : undefined;
  if (!Array.isArray(list)) return 'ожидался объект с полем events (список)';
  const out: StoredDiag[] = [];
  for (const raw of list.slice(0, DIAG_MAX_EVENTS)) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) continue;
    const ev: StoredDiag = { kind: r.kind as DiagKind, at: typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at)) ? r.at : new Date().toISOString() };
    if (typeof r.ms === 'number' && Number.isFinite(r.ms) && r.ms >= 0) ev.ms = Math.round(r.ms);
    if (typeof r.session === 'string' && r.session.length > 0 && r.session.length <= 64) ev.session = r.session;
    if (typeof r.page === 'number' && Number.isFinite(r.page) && r.page >= 0) ev.page = Math.round(r.page);
    if (typeof r.kb === 'number' && Number.isFinite(r.kb) && r.kb >= 0) ev.kb = Math.round(r.kb);
    if (WITH_WHAT.has(ev.kind) && typeof r.what === 'string' && r.what.trim()) ev.what = r.what.slice(0, DIAG_WHAT_MAX);
    out.push(ev);
  }
  return out;
}

/**
 * Appends the events with their source; `device` — the id of the device whose board sent them (devices.json), absent
 * for the board on the PC. Never throws — a journal must not get in the way of work.
 */
export function appendDiag(events: DiagEvent[], from: 'board' | 'server', file: string = diagPath(), device?: string): void {
  if (!events.length) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* read-only home: the append below fails too */
  }
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > DIAG_MAX_BYTES) fs.renameSync(file, file.replace(/\.jsonl$/, '.old.jsonl'));
  } catch {
    /* the file is held open (editor, antivirus): keep writing into it */
  }
  try {
    fs.appendFileSync(file, events.map((e) => JSON.stringify(device ? { ...e, from, device } : { ...e, from })).join('\n') + '\n', 'utf8');
  } catch {
    /* read-only home, full disk */
  }
}

/**
 * Watches the server's event loop: a 250 ms timer that comes later than {@link STALL_MIN_MS} means the loop was
 * blocked that long. Returns the stop function.
 */
export function startStallWatch(onStall: (ms: number) => void, tickMs = 250): () => void {
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - tickMs;
    last = now;
    if (late >= STALL_MIN_MS && late <= STALL_MAX_MS) onStall(Math.round(late));
  }, tickMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
