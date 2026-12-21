/** Calendar of deferred tasks. Shared with the browser, so settings are supplied by the caller. */
type TimeZoneReader = () => string | null | undefined;
let readZone: TimeZoneReader = () => undefined;

export function setStartAtTimeZoneReader(reader: TimeZoneReader): void {
  readZone = reader;
}

let lastValidZone: string | undefined;
export function validTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_+/-]{0,99}$/.test(value)) return false;
  if (value === lastValidZone) return true;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    lastValidZone = value;
    return true;
  } catch { return false; }
}

export function startAtTimeZone(): string {
  const zone = readZone();
  return validTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
}

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;

/** A start further than this is a slip of the year, not a plan. */
export const START_AT_MAX_AHEAD_MS = 2 * 366 * DAY_MS;
/**
 * «ДД.ММ» without a year that is already behind: further back than this — the same day of the next year («02.01» said
 * on the 30th of December); nearer — a slip, refused as a past time.
 */
const YEARLESS_BACK_MS = 183 * DAY_MS;

const pad = (n: number) => String(n).padStart(2, '0');

export interface ZonedParts {
  y: number;
  /** 1–12 */
  mo: number;
  d: number;
  h: number;
  mi: number;
}

let formatter: Intl.DateTimeFormat | undefined;
let formatterZone: string | undefined;

export function zonedParts(ms: number, zone = startAtTimeZone()): ZonedParts {
  if (!formatter || formatterZone !== zone) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    });
    formatterZone = zone;
  }
  const parts: Record<string, number> = {};
  for (const { type, value } of formatter.formatToParts(ms)) if (type !== 'literal') parts[type] = Number(value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour, mi: parts.minute };
}

function calendarDay({ y, mo, d }: ZonedParts): number {
  return Date.UTC(y, mo - 1, d);
}

function offsetMs(ms: number, zone: string): number {
  const p = zonedParts(ms, zone);
  return calendarDay(p) + (p.h * 60 + p.mi - Math.floor(ms / MIN_MS)) * MIN_MS;
}

/** At a clock change, a wall minute can occur twice or never. Verify both offsets by formatting back. */
function moments(y: number, mo: number, d: number, h: number, mi: number, zone: string): number[] {
  if (![y, mo, d, h, mi].every(Number.isInteger) || y < 100 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59) return [];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  if (new Date(wall).getUTCDate() !== d) return [];
  const offsets = new Set([offsetMs(wall - DAY_MS, zone), offsetMs(wall + DAY_MS, zone)]);
  return [...offsets].map((o) => wall - o).filter((ms) => ms + offsetMs(ms, zone) === wall).sort((a, b) => a - b);
}

export function zonedMoment(y: number, mo: number, d: number, h: number, mi: number, zone = startAtTimeZone()): number | null {
  return moments(y, mo, d, h, mi, zone)[0] ?? null;
}

/** The UTC offset belongs to the scheduled instant, including any seasonal change before it. */
export function startAtIso(ms: number, zone = startAtTimeZone()): string {
  const delta = offsetMs(ms, zone);
  const minutes = Math.abs(delta / MIN_MS);
  return new Date(ms + delta).toISOString().replace(/(?:\.000)?Z$/, '') + (delta < 0 ? '-' : '+') + pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60);
}

// Compatibility for callers of the old calendar API, including existing deferred task confirmations.
export { zonedParts as mskParts, zonedMoment as mskMoment, startAtIso as mskIso };
export type MskParts = ZonedParts;

/** No offset-free card times: their interpretation would change with the machine. */
export function startAtMs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.exec(s);
  if (!m || new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDate() !== +m[3]) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

export function startAtFull(at: number | string, zone = startAtTimeZone()): string {
  const ms = typeof at === 'number' ? at : startAtMs(at);
  if (ms === null || !Number.isFinite(ms)) return String(at);
  const p = zonedParts(ms, zone);
  return `${pad(p.d)}.${pad(p.mo)}.${p.y} в ${pad(p.h)}:${pad(p.mi)} ${zone}`;
}

/** Calendar dates, even across a 23-hour or 25-hour day. */
export function startAtShort(at: number | string, now: number, zone = startAtTimeZone()): string {
  const ms = typeof at === 'number' ? at : startAtMs(at);
  if (ms === null || !Number.isFinite(ms)) return String(at);
  const p = zonedParts(ms, zone);
  const today = zonedParts(now, zone);
  const time = `${pad(p.h)}:${pad(p.mi)}`;
  const days = (calendarDay(p) - calendarDay(today)) / DAY_MS;
  if (days === 0) return `сегодня в ${time}`;
  if (days === 1) return `завтра в ${time}`;
  if (days === -1) return `вчера в ${time}`;
  return `${pad(p.d)}.${pad(p.mo)}${p.y === today.y ? '' : `.${p.y}`} в ${time}`;
}

/** «3 мин», «2 ч 10 мин», «1 д 4 ч» — how late a start is, how long till it. */
export function spanText(ms: number): string {
  const min = Math.max(1, Math.round(Math.abs(ms) / MIN_MS));
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} ч ${min % 60} мин` : `${h} ч`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} д ${h % 24} ч` : `${d} д`;
}

export type StartAtParse = { ok: true; at: number } | { ok: false; why: string };

/** The forms `parseStartAt` takes — the end of every refusal: Claude reads it and says the time again. */
export const START_AT_FORMS = '«завтра 10:00», «сегодня 18:30», «10.11 10:00», «10.11.2026 10:00», «2026-11-10 10:00», «через 2 часа», «через 3 дня»';

const UNIT_MS: Array<[RegExp, number]> = [
  [/^(?:м|мин|минут[уы]?|m|min)$/u, MIN_MS],
  [/^(?:ч|час|часа|часов|h)$/u, 60 * MIN_MS],
  [/^(?:д|дн|день|дня|дней|сутки|суток|d)$/u, DAY_MS],
  [/^(?:нед|неделю|недели|недель|w)$/u, 7 * DAY_MS],
];

const DAY_WORDS: Record<string, number> = { сегодня: 0, завтра: 1, послезавтра: 2 };

/** «10:00», «9:05», a bare hour «10» → hour and minute; null — not a time of day. */
function clock(s: string): { h: number; mi: number } | null {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = m[2] === undefined ? 0 : Number(m[2]);
  return h <= 23 && mi <= 59 ? { h, mi } : null;
}

/**
 * The start time a person or Claude named: a day («сегодня», «завтра», «послезавтра», «10.11», «10.11.2026»,
 * «2026-11-10») and a time of day («10:00», a bare hour «10»; «в» and «T» between them are skipped), a time of day
 * alone (the nearest such moment ahead), or a span from now («через 2 часа», «через день», «+90m»). A time that has
 * passed, one further than two years, a day without a time — refusals that name the forms.
 */
export function parseStartAt(text: string, now: number, timeZone = startAtTimeZone()): StartAtParse {
  const raw = String(text ?? '').trim().toLowerCase().replace(/ё/g, 'е');
  const zone = /(?:^|\s)мск(?:\s|$)/u.test(raw) ? 'Europe/Moscow' : timeZone;
  const refusal = (why: string): StartAtParse => ({ ok: false, why: `${why} → назови время (${zone}): ${START_AT_FORMS}` });
  if (!raw) return refusal('время запуска не названо');
  const ahead = (at: number): StartAtParse => {
    if (at <= now) return refusal(`время уже прошло: ${startAtFull(at, zone)}`);
    if (at - now > START_AT_MAX_AHEAD_MS) return refusal(`до ${startAtFull(at, zone)} больше двух лет — похоже на ошибку в годе`);
    return { ok: true, at };
  };

  const absolute = startAtMs(text);
  if (absolute !== null) return ahead(absolute);

  // a span from now: «через 2 часа», «через день», «через полчаса», «+90m»
  const rel = /^(?:через\s+|\+\s*)(полчаса|(\d{1,4})\s*(\p{L}+)|(\p{L}+))$/u.exec(raw);
  if (rel) {
    if (rel[1] === 'полчаса') return ahead(now + 30 * MIN_MS);
    const n = rel[2] === undefined ? 1 : Number(rel[2]);
    const word = rel[3] ?? rel[4] ?? '';
    const unit = UNIT_MS.find(([re]) => re.test(word));
    if (!unit || n < 1) return refusal(`«${text.trim()}» — не понял, через сколько`);
    // to the minute: a card's time has no seconds to wait for
    return ahead(Math.ceil((now + n * unit[1]) / MIN_MS) * MIN_MS);
  }

  const words = raw.replace(/(\d)t(\d)/, '$1 $2').replace(/,/g, ' ').split(/\s+/).filter((w) => w && w !== 'в' && w !== 'мск');
  const today = zonedParts(now, zone);
  const onDate = (y: number, mo: number, d: number, h: number, mi: number): StartAtParse => {
    const times = moments(y, mo, d, h, mi, zone);
    if (!times.length) {
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCDate() !== d || dt.getUTCMonth() !== mo - 1 || dt.getUTCFullYear() !== y) return refusal(`«${words[0]}» — такого дня нет`);
      return refusal(`в ${zone} в этот день нет времени ${pad(h)}:${pad(mi)} из-за перевода часов`);
    }
    return ahead(times.find((ms) => ms > now) ?? times[0]);
  };
  const inDays = (days: number, c: { h: number; mi: number }) => {
    const dt = new Date(calendarDay(today) + days * DAY_MS);
    return onDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), c.h, c.mi);
  };
  if (words.length === 1) {
    const c = clock(words[0]);
    if (c && words[0].includes(':')) {
      const next = moments(today.y, today.mo, today.d, c.h, c.mi, zone).find((ms) => ms > now);
      if (next !== undefined) return ahead(next);
      return inDays(c.h * 60 + c.mi > today.h * 60 + today.mi ? 0 : 1, c);
    }
    return refusal(`«${text.trim()}» — нужны день и время`);
  }
  if (words.length !== 2) return refusal(`«${text.trim()}» — не понял время`);
  if (!clock(words[1]) && words[0].includes(':') && clock(words[0])) words.reverse();
  const c = clock(words[1]);
  if (!c) return refusal(`«${words[1]}» — не время суток`);
  const day = words[0];
  if (Object.hasOwn(DAY_WORDS, day)) return inDays(DAY_WORDS[day], c);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(day);
  if (iso) return onDate(+iso[1], +iso[2], +iso[3], c.h, c.mi);
  const ru = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/.exec(day);
  if (ru) {
    const [d, mo] = [+ru[1], +ru[2]];
    let year = ru[3] ? +ru[3] : today.y;
    if (!ru[3]) {
      const at = zonedMoment(year, mo, d, c.h, c.mi, zone);
      const missingLeapDay = mo === 2 && d === 29 && new Date(Date.UTC(year, 1, 29)).getUTCMonth() !== 1;
      if (missingLeapDay || (at !== null && now - at > YEARLESS_BACK_MS)) year++;
    }
    return onDate(year, mo, d, c.h, c.mi);
  }
  return refusal(`«${day}» — не понял день`);
}
