import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSettings } from './settings.js';
import { setStartAtTimeZoneReader, startAtTimeZone, START_AT_FORMS, mskIso, mskMoment, mskParts, parseStartAt, spanText, startAtFull, startAtMs, startAtShort } from './startat.js';

const system = Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
beforeAll(() => {
  setStartAtTimeZoneReader(() => 'Asia/Riyadh');
});
afterAll(() => {
  setStartAtTimeZoneReader(() => readSettings().time_zone);
});
it('keeps the calendar usable when this runtime cannot recognize a saved zone', () => {
  setStartAtTimeZoneReader(() => 'Unknown/Zone');
  try {
    expect(startAtTimeZone()).toBe(system);
    expect(() => startAtFull('2026-03-20T12:00:00Z')).not.toThrow();
  } finally {
    setStartAtTimeZoneReader(() => 'Asia/Riyadh');
  }
});
const NOW = Date.parse('2026-11-09T22:45:00+03:00');
const at = (text: string, now = NOW): string => {
  const r = parseStartAt(text, now);
  if (!r.ok) throw new Error(r.why);
  return mskIso(r.at);
};
const why = (text: string, now = NOW): string => {
  const r = parseStartAt(text, now);
  if (r.ok) throw new Error(`read as ${mskIso(r.at)}`);
  return r.why;
};

describe('Board time of a deferred task', () => {
  it('a moment in the selected zone whatever the machine’s zone; a day the month lacks is no moment', () => {
    expect(mskParts(Date.parse('2026-11-09T21:30:00Z'))).toEqual({ y: 2026, mo: 11, d: 10, h: 0, mi: 30 });
    expect(mskIso(Date.parse('2026-11-09T21:30:00Z'))).toBe('2026-11-10T00:30:00+03:00');
    expect(mskMoment(2026, 11, 10, 10, 0)).toBe(Date.parse('2026-11-10T07:00:00Z'));
    expect(mskMoment(2026, 2, 30, 10, 0)).toBeNull();
    expect(mskMoment(2026, 11, 10, 24, 0)).toBeNull();
    // a card's time written with another offset reads as the same moment
    expect(startAtMs('2026-11-10T07:00:00Z')).toBe(startAtMs('2026-11-10T10:00:00+03:00'));
    expect(startAtMs('завтра')).toBeNull();
    expect(startAtMs(undefined)).toBeNull();
    expect(startAtMs('')).toBeNull();
  });

  it('prints the whole time and the short one of the card’s mark', () => {
    const t = '2026-11-10T10:00:00+03:00';
    expect(startAtFull(t)).toBe('10.11.2026 в 10:00 Asia/Riyadh');
    expect(startAtShort(t, NOW)).toBe('завтра в 10:00');
    expect(startAtShort('2026-11-09T23:30:00+03:00', NOW)).toBe('сегодня в 23:30');
    expect(startAtShort('2026-11-14T09:05:00+03:00', NOW)).toBe('14.11 в 09:05');
    expect(startAtShort('2027-01-02T09:05:00+03:00', NOW)).toBe('02.01.2027 в 09:05');
    expect(startAtShort('2026-11-08T09:05:00+03:00', NOW)).toBe('вчера в 09:05');
    expect(spanText(3 * 60_000)).toBe('3 мин');
    expect(spanText(130 * 60_000)).toBe('2 ч 10 мин');
    expect(spanText(2 * 3_600_000)).toBe('2 ч');
    expect(spanText(28 * 3_600_000)).toBe('1 д 4 ч');
  });
});

describe('parseStartAt', () => {
  it('a day and a time of day', () => {
    expect(at('завтра 10:00')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('Завтра в 10:00')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('завтра в 10')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('сегодня 23:30')).toBe('2026-11-09T23:30:00+03:00');
    expect(at('послезавтра 9:05')).toBe('2026-11-11T09:05:00+03:00');
    expect(at('10.11 10:00')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('10.11.2026 в 10:00 МСК')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('2026-11-10 10:00')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('2026-11-10T10:00')).toBe('2026-11-10T10:00:00+03:00');
    expect(at('10:00 завтра')).toBe('2026-11-10T10:00:00+03:00');
  });

  it('a time of day alone — the nearest one ahead', () => {
    expect(at('23:00')).toBe('2026-11-09T23:00:00+03:00');
    expect(at('10:00')).toBe('2026-11-10T10:00:00+03:00');
  });

  it('a span from now, to the minute', () => {
    expect(at('через 2 часа')).toBe('2026-11-10T00:45:00+03:00');
    expect(at('через час')).toBe('2026-11-09T23:45:00+03:00');
    expect(at('через полчаса')).toBe('2026-11-09T23:15:00+03:00');
    expect(at('через 30 минут')).toBe('2026-11-09T23:15:00+03:00');
    expect(at('через день')).toBe('2026-11-10T22:45:00+03:00');
    expect(at('через 3 дня')).toBe('2026-11-12T22:45:00+03:00');
    expect(at('через неделю')).toBe('2026-11-16T22:45:00+03:00');
    expect(at('+90m')).toBe('2026-11-10T00:15:00+03:00');
    // seconds of «now» round up: the card's time has none
    expect(at('через 1 минуту', NOW + 20_000)).toBe('2026-11-09T22:47:00+03:00');
  });

  it('«ДД.ММ» without a year: long behind — the next year; just behind — a slip', () => {
    expect(at('02.01 10:00', Date.parse('2026-12-30T12:00:00+03:00'))).toBe('2027-01-02T10:00:00+03:00');
    expect(why('08.11 10:00')).toContain('время уже прошло: 08.11.2026 в 10:00 Asia/Riyadh');
  });

  it('refuses a past time, a far one, a day without a time and what it does not read — with the forms', () => {
    expect(why('сегодня 10:00')).toContain('время уже прошло: 09.11.2026 в 10:00 Asia/Riyadh');
    expect(why('2030-01-01 10:00')).toContain('больше двух лет');
    expect(why('завтра')).toContain('нужны день и время');
    expect(why('10')).toContain('нужны день и время');
    expect(why('30.02 10:00')).toContain('такого дня нет');
    expect(why('завтра 25:00')).toContain('не время суток');
    expect(why('в пятницу 10:00')).toContain('не понял день');
    expect(why('через 2 попугая')).toContain('не понял, через сколько');
    expect(why('')).toContain('время запуска не названо');
    for (const text of ['сегодня 10:00', 'завтра', '', 'абракадабра раз два']) expect(why(text)).toContain(START_AT_FORMS);
  });
});

describe('IANA calendar and old cards', () => {
  it('uses the system by default and represents fractional offsets', () => {
    expect(system).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const t = '2026-11-10T10:00:00+03:00';
    expect(mskIso(Date.parse(t), 'Asia/Kathmandu')).toBe('2026-11-10T12:45:00+05:45');
    expect(startAtFull(t, 'America/Los_Angeles')).toBe('09.11.2026 в 23:00 America/Los_Angeles');
    expect(parseStartAt(t, NOW, 'UTC')).toEqual({ ok: true, at: Date.parse(t) });
    expect(parseStartAt('10.11.2026 в 10:00 МСК', NOW, 'UTC')).toEqual({ ok: true, at: Date.parse(t) });
    expect(startAtMs('2026-02-31T02:30:00Z')).toBeNull();
    expect(startAtMs('2026-01-01T10:00')).toBeNull();
    expect(parseStartAt('__proto__ 12:00', NOW, 'UTC').ok).toBe(false);
  });
  it('keeps tomorrow on the calendar across a spring jump and refuses missing times', () => {
    const zone = 'America/New_York';
    const now = Date.parse('2026-03-07T23:15:00-05:00');
    const due = Date.parse('2026-03-08T10:00:00-04:00');
    expect(parseStartAt('завтра 10:00', now, zone)).toEqual({ ok: true, at: due });
    expect(parseStartAt('10:00', now, zone)).toEqual({ ok: true, at: due });
    expect(startAtShort(due, now, zone)).toBe('завтра в 10:00');
    for (const text of ['завтра 02:30', '02:30', '08.03 02:30', '2026-03-08 02:30']) {
      expect(parseStartAt(text, now, zone)).toMatchObject({ ok: false, why: expect.stringContaining('перевода часов') });
    }
  });
  it('chooses the next occurrence when a wall minute repeats', () => {
    const zone = 'America/New_York';
    const first = Date.parse('2026-11-01T01:30:00-04:00');
    expect(parseStartAt('01:30', first - 60_000, zone)).toEqual({ ok: true, at: first });
    for (const text of ['сегодня 01:30', '01:30']) {
      expect(parseStartAt(text, first + 60_000, zone)).toEqual({ ok: true, at: first + 3_600_000 });
    }
  });
});
