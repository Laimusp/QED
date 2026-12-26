/**
 * Local-timezone calendar helpers and 15-minute Active Session Time arithmetic for QED usage statistics (T-401).
 */

/** Maximum idle gap between two consecutive session events still counted as active work (15 minutes). */
export const ACTIVE_PAUSE_CAP_MS = 15 * 60_000;
/** Sanity ceiling for a single step/command interval so clock jumps cannot inflate active duration. */
export const MAX_SINGLE_INTERVAL_MS = 4 * 3600_000;

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const fullFormatterCache = new Map<string, Intl.DateTimeFormat>();

function dayHourFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function fullDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = fullFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    fullFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** Formats `tsMs` into local `YYYY-MM-DD` and local hour `0..23` (fast path when using system timezone). */
export function localDayHour(tsMs: number, timeZone?: string): { day: string; hour: number } {
  if (!timeZone) {
    const d = new Date(tsMs);
    return {
      day: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
      hour: d.getHours(),
    };
  }
  const parts = dayHourFormatter(timeZone).formatToParts(new Date(tsMs));
  let y = '';
  let m = '';
  let dd = '';
  let h = 0;
  for (const p of parts) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') dd = p.value;
    else if (p.type === 'hour') h = Number(p.value) % 24;
  }
  return { day: `${y}-${m}-${dd}`, hour: h };
}

export function localDay(tsMs: number, timeZone?: string): string {
  return localDayHour(tsMs, timeZone).day;
}

/** Shifts a `YYYY-MM-DD` calendar date by `deltaDays` using pure UTC date math. */
export function shiftDay(ymd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Inclusive count of calendar days between `startYmd` and `endYmd` (`>= 1` when `start <= end`). */
export function daysBetween(startYmd: string, endYmd: string): number {
  const a = Date.parse(`${startYmd}T00:00:00Z`);
  const b = Date.parse(`${endYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

/**
 * UTC millisecond timestamp of local midnight immediately AFTER `ymd` (i.e. `shiftDay(ymd, 1) 00:00:00` in `timeZone`).
 * Used as fallback seam for Claude Code `stats-cache.json` when `countedBefore` is absent.
 */
export function localMidnightEndMs(ymd: string, timeZone?: string): number {
  const next = shiftDay(ymd, 1);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(next);
  if (!m) return NaN;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!timeZone) {
    return new Date(y, mo - 1, d, 0, 0, 0, 0).getTime();
  }
  // Iterative offset refinement handles arbitrary IANA zones & DST transitions cleanly.
  const targetUtc = Date.UTC(y, mo - 1, d, 0, 0, 0, 0);
  let guess = targetUtc;
  const fmt = fullDateTimeFormatter(timeZone);
  for (let i = 0; i < 3; i++) {
    const parts = fmt.formatToParts(new Date(guess));
    let py = 0;
    let pm = 0;
    let pd = 0;
    let ph = 0;
    let pmin = 0;
    let ps = 0;
    for (const p of parts) {
      if (p.type === 'year') py = Number(p.value);
      else if (p.type === 'month') pm = Number(p.value);
      else if (p.type === 'day') pd = Number(p.value);
      else if (p.type === 'hour') ph = Number(p.value) % 24;
      else if (p.type === 'minute') pmin = Number(p.value);
      else if (p.type === 'second') ps = Number(p.value);
    }
    const shownUtc = Date.UTC(py, pm - 1, pd, ph, pmin, ps, 0);
    const diff = targetUtc - shownUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** Parses an ISO string or numeric epoch (seconds or milliseconds) into UTC milliseconds; null if invalid. */
export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.length >= 10) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

/**
 * Computes incremental Active Session Time (T = 15 min pause cap) over event intervals `[startMs, endMs]`.
 * Preserves real duration of long uninterrupted commands/steps (`end > start`), caps gaps between consecutive
 * intervals at `pauseCapMs`, and merges overlaps cleanly across incremental indexing batches.
 */
export function computeActiveDelta(
  intervals: ReadonlyArray<readonly [number, number]>,
  prevLastTs: number | null,
  pauseCapMs = ACTIVE_PAUSE_CAP_MS,
): { addedMs: number; lastTs: number | null } {
  if (!intervals.length) return { addedMs: 0, lastTs: prevLastTs };
  const cleaned: Array<[number, number]> = [];
  for (const [rawS, rawE] of intervals) {
    if (!Number.isFinite(rawS) || rawS <= 0) continue;
    const s = Math.round(rawS);
    const e = Number.isFinite(rawE) && rawE >= s ? Math.min(Math.round(rawE), s + MAX_SINGLE_INTERVAL_MS) : s;
    cleaned.push([s, e]);
  }
  if (!cleaned.length) return { addedMs: 0, lastTs: prevLastTs };
  cleaned.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // Merge overlapping intervals in this batch.
  const merged: Array<[number, number]> = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i++) {
    const [s, e] = cleaned[i];
    const top = merged[merged.length - 1];
    if (s <= top[1]) {
      if (e > top[1]) top[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  let addedMs = 0;
  let cur = prevLastTs;
  for (const [s, e] of merged) {
    if (cur === null) {
      addedMs += e - s;
      cur = e;
      continue;
    }
    if (e <= cur) continue;
    if (s <= cur) {
      addedMs += e - cur;
      cur = e;
      continue;
    }
    const gap = s - cur;
    if (gap <= pauseCapMs) addedMs += gap;
    addedMs += e - s;
    cur = e;
  }
  return { addedMs, lastTs: cur };
}
