/**
 * `qed hook status` — the command of `statusLine` in the settings of the sessions the board starts (T-273, api.ts
 * `sessionSettings`). Claude Code runs it ~0.3 s after every assistant message with JSON on stdin containing
 * `rate_limits.five_hour` and `rate_limits.seven_day` from Anthropic API response headers.
 *
 * The command forwards live percentages to `POST /hook/limits` (skipping redundant POSTs within STATUS_THROTTLE_MS
 * when below LIMIT_SLEEP_NEAR and changed by less than STATUS_MIN_DELTA) and prints nothing — keeping the terminal
 * clean. Imports next to nothing; never fails and never speaks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMIT_SLEEP_NEAR, ROUTES, type LiveLimitWindow, type LiveLimitsIngest } from '../shared/api.js';

/** A stdin that never closes is cut off here: Claude Code waits for its command. */
const STDIN_WAIT_MS = 1500;
/** As `qed hook agents`: the server answers at once or not at all. */
const POST_TIMEOUT_MS = 300;
/** Skip redundant POSTs of the same session within this interval when usage is below LIMIT_SLEEP_NEAR and barely moved. */
export const STATUS_THROTTLE_MS = 5_000;
/** Minimum percentage change that bypasses the throttle below LIMIT_SLEEP_NEAR. */
export const STATUS_MIN_DELTA = 0.5;

const WATCHED_KINDS = ['five_hour', 'seven_day'] as const;

/** Normalize `resets_at` (unix seconds, unix ms, or ISO string) to minute-rounded ISO, matching LimitsService. */
function normalizeReset(v: unknown): string | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    const ms = v > 1e12 ? v : v * 1000;
    return new Date(Math.round(ms / 60_000) * 60_000).toISOString();
  }
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (/^\d+(?:\.\d+)?$/.test(s)) return normalizeReset(Number(s));
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? new Date(Math.round(ms / 60_000) * 60_000).toISOString() : null;
  }
  return null;
}

function parseWindow(kind: 'five_hour' | 'seven_day', raw: unknown): LiveLimitWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const pctRaw = o.used_percentage ?? o.utilization;
  const used = typeof pctRaw === 'number' ? pctRaw : typeof pctRaw === 'string' && pctRaw.trim() ? Number(pctRaw) : NaN;
  if (!Number.isFinite(used)) return null;
  return { kind, used: Math.max(0, Math.round(used * 10) / 10), resets_at: normalizeReset(o.resets_at) };
}

/** Claude Code's `statusLine` JSON + env → body for `POST /hook/limits`; null — nothing to send. */
export function statusIngest(stdinText: string, env: NodeJS.ProcessEnv): LiveLimitsIngest | null {
  if (env.QED_HOOK_SKIP === '1') return null;
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const rl = p.rate_limits;
  if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return null;
  const rlo = rl as Record<string, unknown>;
  const windows: LiveLimitWindow[] = [];
  for (const kind of WATCHED_KINDS) {
    const w = parseWindow(kind, rlo[kind]);
    if (w) windows.push(w);
  }
  if (!windows.length) return null;
  const sid = typeof p.session_id === 'string' ? p.session_id.trim() : '';
  const own = typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
  const out: LiveLimitsIngest = { windows };
  if (sid) out.session_id = sid;
  if (own) out.qed_session = own;
  return out;
}

interface StatusCache {
  at: number;
  windows: Record<string, { used: number; resets_at: string | null }>;
}

function cachePathFor(body: LiveLimitsIngest, env: NodeJS.ProcessEnv): string {
  const dir = env.QED_STATUS_CACHE_DIR || path.join(os.tmpdir(), 'qed-status');
  const raw = body.qed_session || body.session_id || 'default';
  const key = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
  return path.join(dir, `${key}.json`);
}

function readCache(file: string): StatusCache | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const o = parsed as Partial<StatusCache>;
    if (typeof o.at !== 'number' || !o.windows || typeof o.windows !== 'object') return null;
    return { at: o.at, windows: o.windows };
  } catch {
    return null;
  }
}

function writeCache(file: string, body: LiveLimitsIngest, now: number): void {
  const windows: StatusCache['windows'] = {};
  for (const w of body.windows) windows[w.kind] = { used: w.used, resets_at: w.resets_at };
  const json = JSON.stringify({ at: now, windows });
  try {
    fs.writeFileSync(file, json, 'utf8');
  } catch {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, json, 'utf8');
    } catch {
      /* cache is best-effort */
    }
  }
}

/** True when this session posted very recently and the numbers did not move enough to warrant another POST. */
export function shouldSkipStatusPost(body: LiveLimitsIngest, env: NodeJS.ProcessEnv, now = Date.now()): boolean {
  const prev = readCache(cachePathFor(body, env));
  if (!prev || now - prev.at >= STATUS_THROTTLE_MS || now < prev.at) return false;
  const maxUsed = Math.max(...body.windows.map((w) => w.used));
  const near = maxUsed >= LIMIT_SLEEP_NEAR;
  for (const w of body.windows) {
    const old = prev.windows[w.kind];
    if (!old) return false;
    if (old.resets_at !== w.resets_at) return false;
    const diff = Math.abs(w.used - old.used);
    if (near ? diff > 0 : diff >= STATUS_MIN_DELTA) return false;
  }
  return true;
}

export async function runStatus(stdinText: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<boolean> {
  const port = Number(env.QED_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  const body = statusIngest(stdinText, env);
  if (!body) return false;
  if (shouldSkipStatusPost(body, env, now)) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${ROUTES.hookLimits}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => undefined);
    if (res.ok) {
      writeCache(cachePathFor(body, env), body, now);
      return true;
    }
  } catch {
    /* the server is optional */
  }
  return false;
}

/** Stdin as text: all of it at its end, what came by `ms` otherwise; '' for a terminal or a read error. */
function readStdin(ms: number): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, ms);
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
  });
}

export async function statusCommand(): Promise<void> {
  await runStatus(await readStdin(STDIN_WAIT_MS), process.env);
}
