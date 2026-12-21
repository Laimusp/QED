/**
 * Values of a sheet as a Russian Excel shows them and takes them (T-309): a number with a decimal comma and a space
 * between thousands («1 200 000,5»), a date by its format with Russian month names («1 декабря 2026», «01.12.2026»),
 * true and false as «ИСТИНА» / «ЛОЖЬ»; what the person typed into a cell → a number, a date, a text or a formula.
 * Number formats other than dates are laid out by SheetJS's SSF (given in, so a csv never loads SheetJS), then put into
 * the Russian way; dates — here (SSF does not take «DD.MM.YYYY», the most common Russian one).
 */
import { normalizeFormula } from './sheetcalc';

/** What a cell gets from the person: nothing, a number, a text, true/false or a formula (without «=»). */
export type CellInput = { k: 'empty' } | { k: 'num'; v: number } | { k: 'str'; v: string } | { k: 'bool'; v: boolean } | { k: 'formula'; f: string };

/** The part of SheetJS's SSF the viewer uses. */
export interface Ssf {
  format(fmt: string, v: number): string;
}

const NBSP = '\u00a0';

/** The format's text with quoted words, `\x`, `_x`, `*x` and `[…]` cut out — only its placeholders stay. */
function placeholders(z: string): string {
  return z.replace(/"[^"]*"|\\.|_.|\*.|\[(?!h\]|hh\]|m\]|mm\]|s\]|ss\])[^\]]*\]/gi, '');
}

/** A format of dates or times («DD.MM.YYYY», «h:mm», «[$-419]D MMMM YYYY»), not of numbers. */
export function isDateFormat(z: string | undefined): boolean {
  if (!z || /^general$/i.test(z)) return false;
  const p = placeholders(z.split(';')[0]);
  return /[dmyhs]/i.test(p) && !/[0#?]/.test(p.replace(/[.:]0+/g, ''));
}

/** A format of percents (0%, 0.00%). */
const isPercentFormat = (z: string | undefined): boolean => !!z && /%/.test(placeholders(z.split(';')[0]));

/** A text format («@»): what is typed stays a text. */
const isTextFormat = (z: string | undefined): boolean => !!z && z.trim() === '@';

/** A number written the Russian way: a decimal comma; `group` — a space between thousands. */
export function ruNumber(s: string, group = true): string {
  return s.replace(/[,.]/g, (ch) => (ch === ',' ? (group ? NBSP : '') : ','));
}

/** A number in the General format: up to 11 significant digits, a large or a tiny one as «1,23457E+11». */
export function generalNumber(v: number): string {
  if (!Number.isFinite(v)) return '#ЧИСЛО!';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (Number.isInteger(v) && a < 1e11) return String(v);
  if (a >= 1e11 || a < 1e-9) {
    const [m, e] = v.toExponential(5).split('e');
    const mant = m.replace(/\.?0+$/, '');
    const exp = Number(e);
    return ruNumber(`${mant}E${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`, false);
  }
  // 10 significant digits fit the width of a column of Excel's General; the noise of binary fractions goes
  const s = Number(v.toPrecision(a >= 1 ? 11 : 10)).toString();
  return ruNumber(s, false);
}

/** A number as the formula bar shows it: all its digits (15 at most), a decimal comma, no spaces. */
export function numberInput(v: number): string {
  const s = Number(v.toPrecision(15)).toString();
  return ruNumber(s.includes('e') ? s.toUpperCase() : s, false);
}

// ---------- dates --------------------------------------------------------------------------------------------------

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MONTHS_OF = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const DAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const DAYS_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

interface DateParts {
  y: number;
  m: number; // 1–12
  d: number;
  wd: number; // 0 — Sunday
  hh: number;
  mi: number;
  ss: number;
  ms: number;
}

const DAY_MS = 86_400_000;
/** Excel's day 0 is 30.12.1899 (with its false 29.02.1900 — days before 61 are one off). */
const EPOCH = Date.UTC(1899, 11, 30);

/** An Excel serial (days since 1900, the time as its fraction) → its date and time. */
export function serialParts(serial: number, date1904 = false): DateParts {
  let days = Math.floor(serial);
  let ms = Math.round((serial - days) * DAY_MS);
  if (ms >= DAY_MS) {
    days++;
    ms -= DAY_MS;
  }
  if (date1904) days += 1462;
  const time = { hh: Math.floor(ms / 3_600_000), mi: Math.floor(ms / 60_000) % 60, ss: Math.floor(ms / 1000) % 60, ms: ms % 1000 };
  if (days === 60) return { y: 1900, m: 2, d: 29, wd: 3, ...time };
  if (days === 0) return { y: 1900, m: 1, d: 0, wd: 6, ...time };
  const dt = new Date(EPOCH + (days < 60 ? days + 1 : days) * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), wd: dt.getUTCDay(), ...time };
}

/** A date and time → an Excel serial; null — no such date. */
export function partsSerial(y: number, m: number, d: number, hh = 0, mi = 0, ss = 0, date1904 = false): number | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mi > 59 || ss > 59) return null;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCDate() !== d || back.getUTCMonth() !== m - 1) return null;
  let days = Math.round((t - EPOCH) / DAY_MS);
  if (days < 61) days--;
  if (date1904) days -= 1462;
  if (days < (date1904 ? 0 : 1)) return null;
  return days + (hh * 3600 + mi * 60 + ss) / 86400;
}

type DateTok = { k: 'lit'; s: string } | { k: 'y' | 'm' | 'd' | 'h' | 's' | 'ap' | 'frac' | 'elapsed'; s: string };

/** A date format → its parts: tokens of the date and time, the rest — letters as they are. */
function dateTokens(z: string): DateTok[] {
  const out: DateTok[] = [];
  let i = 0;
  while (i < z.length) {
    const rest = z.slice(i);
    const ch = z[i];
    if (ch === '"') {
      const j = z.indexOf('"', i + 1);
      const end = j < 0 ? z.length : j;
      out.push({ k: 'lit', s: z.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (ch === '\\') {
      out.push({ k: 'lit', s: z[i + 1] ?? '' });
      i += 2;
      continue;
    }
    if (ch === '_') {
      out.push({ k: 'lit', s: ' ' });
      i += 2;
      continue;
    }
    if (ch === '*') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      const j = z.indexOf(']', i);
      const inner = z.slice(i + 1, j < 0 ? z.length : j);
      if (/^(h+|m+|s+)$/i.test(inner)) out.push({ k: 'elapsed', s: inner.toLowerCase() });
      i = j < 0 ? z.length : j + 1;
      continue;
    }
    const ap = /^(am\/pm|a\/p)/i.exec(rest);
    if (ap) {
      out.push({ k: 'ap', s: ap[0] });
      i += ap[0].length;
      continue;
    }
    const run = /^(y+|m+|d+|h+|s+|e+)/i.exec(rest);
    if (run) {
      const c = run[0][0].toLowerCase();
      out.push({ k: c === 'e' ? 'y' : (c as 'y' | 'm' | 'd' | 'h' | 's'), s: c === 'e' ? 'yyyy' : run[0].toLowerCase() });
      i += run[0].length;
      continue;
    }
    // fractional seconds: «ss.000»
    const frac = /^\.0+/.exec(rest);
    if (frac && out.some((t) => t.k === 's')) {
      out.push({ k: 'frac', s: frac[0] });
      i += frac[0].length;
      continue;
    }
    out.push({ k: 'lit', s: ch });
    i++;
  }
  return out;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** A serial in a date format; Russian names of months and days (genitive after a day: «1 декабря»). */
export function formatDate(serial: number, z: string, date1904 = false): string {
  // the system's long date and time of Windows ([$-F800], [$-F400]): a Russian Windows writes them so
  if (/\[\$-F800\]/i.test(z)) z = 'd mmmm yyyy "г."';
  else if (/\[\$-F400\]/i.test(z)) z = 'h:mm:ss';
  // Excel's own formats 14 and 22 (SheetJS names them «m/d/yy», «m/d/yy h:mm») are the system's short date: Russian
  else if (/^m\/d\/yy( h:mm)?$/i.test(z)) z = z.length > 6 ? 'dd.mm.yyyy h:mm' : 'dd.mm.yyyy';
  const sections = z.split(';');
  const sec = serial < 0 && sections[1] ? sections[1] : sections[0];
  const toks = dateTokens(sec);
  const ap = toks.some((t) => t.k === 'ap');
  const fracTok = toks.find((t) => t.k === 'frac');
  const digits = fracTok ? fracTok.s.length - 1 : 0;
  // a time is rounded to the shown digits of its seconds (as Excel does), so 59,6 s show as the next minute
  const step = 86400 * 10 ** digits;
  const p = serialParts(Math.round(Math.abs(serial) * step) / step, date1904);
  const kinds = toks.map((t) => t.k);
  // «1 декабря», but «декабрь 2026» and «среда, декабрь»: the genitive only after the day's number
  const genitive = (i: number) => toks.slice(0, i).some((t) => t.k === 'd' && t.s.length <= 2);
  let out = '';
  toks.forEach((t, i) => {
    switch (t.k) {
      case 'lit':
        out += t.s;
        break;
      case 'y':
        out += t.s.length <= 2 ? pad(p.y % 100) : String(p.y);
        break;
      case 'd':
        out += t.s.length === 1 ? String(p.d) : t.s.length === 2 ? pad(p.d) : t.s.length === 3 ? DAYS_SHORT[p.wd] : DAYS[p.wd];
        break;
      case 'h': {
        const h = ap ? p.hh % 12 || 12 : p.hh;
        out += t.s.length >= 2 ? pad(h) : String(h);
        break;
      }
      case 's':
        out += t.s.length >= 2 ? pad(p.ss) : String(p.ss);
        break;
      case 'frac':
        out += `,${pad(Math.floor(p.ms / 10 ** (3 - digits)), digits)}`;
        break;
      case 'ap':
        out += t.s.length > 3 ? (p.hh < 12 ? 'AM' : 'PM') : p.hh < 12 ? 'A' : 'P';
        break;
      case 'elapsed': {
        const total = Math.abs(serial) * 24;
        const v = t.s[0] === 'h' ? Math.floor(total) : t.s[0] === 'm' ? Math.floor(total * 60) : Math.floor(total * 3600);
        out += t.s.length >= 2 ? pad(v) : String(v);
        break;
      }
      case 'm': {
        // minutes after an hour or before seconds; a month otherwise
        const before = kinds.slice(0, i).reverse().find((k) => k !== 'lit');
        const after = kinds.slice(i + 1).find((k) => k !== 'lit');
        const minute = t.s.length <= 2 && (before === 'h' || before === 'elapsed' || after === 's');
        if (minute) out += t.s.length === 2 ? pad(p.mi) : String(p.mi);
        else if (t.s.length === 1) out += String(p.m);
        else if (t.s.length === 2) out += pad(p.m);
        else if (t.s.length === 3) out += MONTHS_SHORT[p.m - 1];
        else if (t.s.length === 5) out += MONTHS[p.m - 1][0].toUpperCase();
        else out += (genitive(i) ? MONTHS_OF : MONTHS)[p.m - 1];
        break;
      }
    }
  });
  return out;
}

// ---------- a value of a cell → its words -------------------------------------------------------------------------

/** Quotes the letters SSF does not take bare («₽», «\ ₽») so it lays the number out instead of throwing. */
function ssfSafe(z: string): string {
  let out = '';
  for (let i = 0; i < z.length; i++) {
    const ch = z[i];
    if (ch === '"') {
      const j = z.indexOf('"', i + 1);
      const end = j < 0 ? z.length : j;
      out += z.slice(i, end + 1);
      i = end;
    } else if (ch === '[') {
      const j = z.indexOf(']', i);
      const end = j < 0 ? z.length : j;
      out += z.slice(i, end + 1);
      i = end;
    } else if (ch === '\\') {
      const next = z[i + 1] ?? '';
      out += next === '"' ? '\\"' : `"${next}"`;
      i++;
    } else if (ch.charCodeAt(0) > 127) out += `"${ch}"`;
    else out += ch;
  }
  return out;
}

export interface FormatOptions {
  ssf?: Ssf | null;
  date1904?: boolean;
}

/** A number in its cell's format, the Russian way; a format the viewer cannot lay out — as General. */
export function formatNumber(v: number, z: string | undefined, o: FormatOptions = {}): string {
  if (!z || /^general$/i.test(z)) return generalNumber(v);
  try {
    if (isDateFormat(z)) return formatDate(v, z, o.date1904);
    if (!o.ssf) return generalNumber(v);
    const s = o.ssf.format(ssfSafe(z), v);
    // quoted words with a point or a comma keep them («шт.»): only the number's own signs turn Russian
    const quoted = (z.match(/"[^"]*"/g) ?? []).join('');
    return /[.,]/.test(quoted) ? s : ruNumber(s);
  } catch {
    return generalNumber(v);
  }
}

/** true / false as a Russian Excel shows them. */
export const boolWord = (b: boolean): string => (b ? 'ИСТИНА' : 'ЛОЖЬ');

// ---------- what the person typed → a value ------------------------------------------------------------------------

const NUMBER_RE = /^([-+]?)(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d*)(?:[.,](\d+))?(?:[eE]([-+]?\d+))?$/;

/** «1 234,5», «-0.5», «1e3» → the number; null — not a number. */
export function parseNumber(s: string): number | null {
  const m = NUMBER_RE.exec(s.trim());
  if (!m || (m[2] === '' && m[3] === undefined)) return null;
  const n = Number(`${m[1]}${m[2].replace(/[ \u00a0\u202f]/g, '') || '0'}${m[3] !== undefined ? `.${m[3]}` : ''}${m[4] !== undefined ? `e${m[4]}` : ''}`);
  return Number.isFinite(n) ? n : null;
}

/** «08.12.2026», «8.12.26 14:30», «2026-12-08», «14:30» → an Excel serial; null — not a date. */
export function parseDate(s: string, date1904 = false): number | null {
  const t = s.trim();
  const time = (h?: string, mi?: string, sec?: string) => (h === undefined ? 0 : (Number(h) * 3600 + Number(mi) * 60 + Number(sec ?? 0)) / 86400);
  const year = (y: string) => (y.length <= 2 ? (Number(y) < 30 ? 2000 : 1900) + Number(y) : Number(y));
  let m = /^(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  if (m) {
    const d = partsSerial(year(m[3]), Number(m[2]), Number(m[1]), 0, 0, 0, date1904);
    return d === null || (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) ? null : d + time(m[4], m[5], m[6]);
  }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  if (m) {
    const d = partsSerial(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, date1904);
    return d === null || (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) ? null : d + time(m[4], m[5], m[6]);
  }
  m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60 && Number(m[3] ?? 0) < 60) return time(m[1], m[2], m[3]);
  return null;
}

/**
 * What the person typed into a cell of a workbook → its value, as Excel takes it: «=…» — a formula (the words of a
 * Russian Excel turned into the file's); «'…» — a text as it is; a number («1 234,5», «-0.5», «15%» → 0,15); a date
 * in a cell formatted as one; «ИСТИНА» / «ЛОЖЬ»; empty — the cell is cleared; else a text. A cell of the text format
 * («@») keeps any input a text.
 */
export function parseInput(raw: string, z?: string, date1904 = false): CellInput {
  const s = raw.replace(/\r\n?/g, '\n');
  if (s === '') return { k: 'empty' };
  if (isTextFormat(z)) return { k: 'str', v: s };
  if (s.startsWith("'")) return { k: 'str', v: s.slice(1) };
  if (s.startsWith('=') && s.trim().length > 1) return { k: 'formula', f: normalizeFormula(s.slice(1).trim()) };
  const u = s.trim().toUpperCase();
  if (u === 'ИСТИНА' || u === 'TRUE') return { k: 'bool', v: true };
  if (u === 'ЛОЖЬ' || u === 'FALSE') return { k: 'bool', v: false };
  if (isDateFormat(z)) {
    const d = parseDate(s, date1904);
    if (d !== null) return { k: 'num', v: d };
  }
  const pct = /%\s*$/.test(s);
  const n = parseNumber(pct ? s.replace(/%\s*$/, '') : s);
  if (n !== null) return { k: 'num', v: pct ? n / 100 : n };
  return { k: 'str', v: s };
}

/** A number of a cell as the formula bar shows it and the editor starts from: a date by its parts, a percent with «%». */
export function numberInputText(v: number, z: string | undefined, date1904 = false): string {
  if (isDateFormat(z)) {
    const p = serialParts(v, date1904);
    const hasDate = /[dy]/i.test(placeholders(z!.split(';')[0])) || /m{3,}/i.test(z!) || Math.floor(v) !== 0;
    const hasTime = p.hh || p.mi || p.ss;
    const date = `${pad(p.d)}.${pad(p.m)}.${p.y}`;
    const time = `${pad(p.hh)}:${pad(p.mi)}${p.ss ? `:${pad(p.ss)}` : ''}`;
    if (!hasDate) return time;
    return hasTime ? `${date} ${time}` : date;
  }
  if (isPercentFormat(z)) return `${numberInput(v * 100)}%`;
  return numberInput(v);
}
