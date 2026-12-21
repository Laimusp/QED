import { describe, expect, it } from 'vitest';
import { setState } from '../store';
import type { SettingsResponse } from '@shared/api';
import { clock } from './time';
import { laterAt, laterHint, laterText } from './later';

const AT = '2026-11-10T10:00:00+03:00';
const DUE = Date.parse(AT);
/** UTC+3 */
const NOW = Date.parse('2026-11-09T22:45:00+03:00');

describe('the mark of a deferred task (T-202)', () => {
  it('only a task in the queue with a time waits for it', () => {
    expect(laterAt({ status: 'backlog', start_at: AT })).toBe(DUE);
    expect(laterAt({ status: 'backlog' })).toBeNull();
    expect(laterAt({ status: 'doing', start_at: AT })).toBeNull();
    expect(laterAt({ status: 'done', start_at: AT })).toBeNull();
    expect(laterAt({ status: 'backlog', start_at: 'завтра' })).toBeNull();
  });

  it('the time while it is ahead, «запускается» once it has come; the tooltip has the whole time', () => {
    setState({ settings: { settings: { time_zone: 'Asia/Riyadh' }, system_time_zone: 'UTC' } as SettingsResponse });
    expect(laterText(DUE, NOW)).toBe('завтра в 10:00');
    expect(laterText(DUE, DUE - 60_000)).toBe('сегодня в 10:00');
    expect(laterText(DUE, DUE)).toBe('запускается');
    expect(laterText(DUE, DUE + 3_600_000)).toBe('запускается');
    expect(laterHint(DUE)).toBe('Отложенная задача: доска сама запустит её 10.11.2026 в 10:00 Asia/Riyadh, пока QED включён; агент ничего не спросит');
    expect(clock(AT, NOW)).toBe('10.11 10:00');
    setState({ settings: { settings: { time_zone: null }, system_time_zone: 'America/Los_Angeles' } as SettingsResponse });
    expect(laterText(DUE, NOW)).toBe('сегодня в 23:00');
    expect(clock(AT, NOW)).toBe('23:00');
    setState({ settings: null });
  });
});
