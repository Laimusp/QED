/** Relative time for cards: «только что», «2 мин», «3 ч», «5 дн», else dd.mm */

import { zonedParts, startAtTimeZone } from '@shared/startat';

export const boardTimeZone = startAtTimeZone;

export function parseIso(iso: string | undefined | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export function relTime(iso: string | undefined | null, now: number = Date.now()): string {
  const t = parseIso(iso);
  if (t == null) return '';
  const s = Math.floor((now - t) / 1000);
  if (s < 60) return 'только что';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ч`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d} дн`;
  const dt = zonedParts(t, boardTimeZone());
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(dt.d)}.${pad(dt.mo)}`;
}

/** Board time of day «21:40»; a moment of another day — «21.10 21:40». */
export function clock(iso: string | undefined | null, now: number = Date.now()): string {
  const t = parseIso(iso);
  if (t == null) return '';
  const zone = boardTimeZone();
  const d = zonedParts(t, zone);
  const today = zonedParts(now, zone);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.h)}:${pad(d.mi)}`;
  const sameDay = d.y === today.y && d.mo === today.mo && d.d === today.d;
  return sameDay ? hm : `${pad(d.d)}.${pad(d.mo)} ${hm}`;
}

/** 21.10.2026 from ISO date/datetime */
export function humanDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

/** 21.10 (short, for lists) */
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}` : iso;
}
