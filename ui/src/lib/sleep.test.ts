/**
 * The sleep at the limit on the board (T-101): the words of the window and the card, the mark of a sleeping session,
 * the window drawn, the store's message.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LimitSleep, LimitsResponse, SessionInfo } from '@shared/api';
import { ASLEEP_LABEL, sessionStateLabel } from '@shared/labels';
import { LimitSleepView } from '../components/LimitSleep';
import { LimitsCard } from '../components/Limits';
import { LimitSleepRow } from '../components/Settings';
import { applyServer, getState, resetStore } from '../store';
import { glyphState, sleepLine, sleepOrder, sleepThresholdCardLine, sleepThresholdDetail, sleepTitle, sleepToShow, sleepWhyText, sleepWindowsText, sleepsOf, type SleepState } from './sleep';

const NOW = new Date(2026, 9, 30, 16, 10).getTime();
const UNTIL = new Date(2026, 9, 30, 18, 20).toISOString();
const SLEEP: LimitSleep = { since: new Date(NOW).toISOString(), until: UNTIL, windows: [{ kind: 'five_hour', used: 99.6, resets_at: UNTIL }] };

describe('the sleep at the limit: words', () => {
  it('the title, what ran out, why and when they go on', () => {
    expect(sleepTitle(SLEEP, NOW)).toBe('Сессии Claude спят до 18:20');
    expect(sleepWindowsText(SLEEP)).toBe('Лимит на 5 часов — 99 %');
    expect(sleepWhyText(SLEEP, NOW)).toBe('Сессии Claude ждут сброса лимита и продолжат работу сами в 18:20, через 2 ч 10 мин.');
    expect(sleepLine(SLEEP, NOW)).toBe('Сессии Claude спят до 18:20: лимит на 5 часов — 99 %');
  });

  it('both windows; the week resets on another day; the reset already behind', () => {
    const week = new Date(2026, 10, 2, 10, 0).toISOString();
    const both: LimitSleep = { ...SLEEP, until: week, windows: [{ kind: 'five_hour', used: 100, resets_at: UNTIL }, { kind: 'seven_day', used: 99.1, resets_at: week }] };
    expect(sleepTitle(both, NOW)).toBe('Сессии Claude спят до пн 10:00');
    expect(sleepWindowsText(both)).toBe('Лимит на 5 часов — 100 %, недельный лимит — 99 %');
    expect(sleepWhyText(SLEEP, Date.parse(UNTIL) + 10_000)).toMatch(/продолжат работу сами вот-вот: сброс прошёл, проверяю цифры\.$/);
  });
});

describe('the sleep at the limit: a sleeping session', () => {
  const s = (state: SessionInfo['state'], asleep?: string) => ({ state, ...(asleep ? { asleep } : {}) });
  it('working, starting, waiting for background work or stopped on the limit — «спит до сброса лимита» and the gauge', () => {
    for (const st of ['running', 'starting', 'background', 'limit'] as const) {
      expect(sessionStateLabel(s(st, UNTIL))).toBe(ASLEEP_LABEL);
      expect(glyphState(s(st, UNTIL))).toBe('limit');
    }
  });
  it('waiting for the person keeps its own words: it calls him; not asleep — as before', () => {
    expect(sessionStateLabel(s('needs_input', UNTIL))).toBe('нужен твой ответ');
    expect(glyphState(s('waiting', UNTIL))).toBe('waiting');
    expect(sessionStateLabel(s('running'))).toBe('Claude работает');
    expect(glyphState(s('running'))).toBe('running');
  });
});

describe('the sleep at the limit: drawn', () => {
  it('the window: the title, the numbers, both buttons', () => {
    const html = renderToStaticMarkup(createElement(LimitSleepView, { sleep: SLEEP, now: NOW, onWake: () => {} }));
    expect(html).toContain('Сессии Claude спят до 18:20');
    expect(html).toContain('Лимит на 5 часов — 99 %.');
    expect(html).toContain('Разбудить сейчас');
    expect(html).toContain('Понятно');
  });
  it('the limits card: the line with «Разбудить» first, none while awake', () => {
    const limits: LimitsResponse = { windows: [{ kind: 'five_hour', used: 99.6, resets_at: UNTIL }], fetched_at: new Date(NOW).toISOString() };
    const asleep = renderToStaticMarkup(createElement(LimitsCard, { limits, down: false, now: NOW, sleep: SLEEP, onWake: async () => {} }));
    expect(asleep).toContain('class="lc-sleep"');
    expect(asleep).toContain('Сессии Claude спят до 18:20: лимит на 5 часов — 99 %');
    expect(asleep).toContain('Разбудить');
    expect(renderToStaticMarkup(createElement(LimitsCard, { limits, down: false, now: NOW }))).not.toContain('lc-sleep');
  });
  it('the setting: quiet switch, checked state marked; unknown yet — disabled unknown state', () => {
    const on = renderToStaticMarkup(createElement(LimitSleepRow, { on: true, problem: null, onChange: () => {} }));
    expect(on).toContain('Сон у лимита');
    expect(on).toMatch(/role="switch" aria-checked="true" aria-label="Сон у лимита" data-state="on"/);
    const off = renderToStaticMarkup(createElement(LimitSleepRow, { on: false, problem: null, onChange: () => {} }));
    expect(off).toMatch(/role="switch" aria-checked="false" aria-label="Сон у лимита" data-state="off"/);
    const unknown = renderToStaticMarkup(createElement(LimitSleepRow, { on: null, problem: null, onChange: () => {} }));
    expect(unknown).toMatch(/role="switch"[^>]*data-state="unknown"[^>]*disabled=""/);
  });
});

describe('the sleep at the limit: the store', () => {
  it('the message and the state carry it; a server older than it — none', () => {
    resetStore();
    applyServer({ type: 'limit-sleep', sleep: SLEEP });
    expect(getState().limitSleep).toEqual(SLEEP);
    applyServer({ type: 'limit-sleep', sleep: null });
    expect(getState().limitSleep).toBeNull();
  });
});

describe('the sleep at Codex limit (T-232)', () => {
  const CODEX: LimitSleep = { ...SLEEP, windows: [{ kind: 'five_hour', used: 100, resets_at: UNTIL }], agent: 'codex' };
  it("the words name Codex and its own limit; Claude's stay as they were", () => {
    expect(sleepTitle(CODEX, NOW)).toBe('Сессии Codex спят до 18:20');
    expect(sleepWindowsText(CODEX)).toBe('Лимит Codex на 5 часов — 100 %');
    expect(sleepWhyText(CODEX, NOW)).toBe('Сессии Codex ждут сброса лимита и продолжат работу сами в 18:20, через 2 ч 10 мин.');
    expect(sleepLine(CODEX, NOW)).toBe('Сессии Codex спят до 18:20: лимит Codex на 5 часов — 100 %');
  });
  it('the window of Codex has «Разбудить сейчас»; the limits card shows both lines, each with «Разбудить»', () => {
    const html = renderToStaticMarkup(createElement(LimitSleepView, { sleep: CODEX, now: NOW, onWake: () => {} }));
    expect(html).toContain('Сессии Codex спят до 18:20');
    expect(html).toContain('Разбудить сейчас');
    const limits: LimitsResponse = { windows: [{ kind: 'five_hour', used: 40, resets_at: UNTIL }], fetched_at: new Date(NOW).toISOString() };
    const card = renderToStaticMarkup(createElement(LimitsCard, { limits, down: false, now: NOW, sleep: SLEEP, onWake: async () => {}, otherSleeps: [{ sleep: CODEX, onWake: async () => {} }] }));
    expect(card.match(/class="lc-sleep"/g)).toHaveLength(2);
    expect(card).toContain('Сессии Codex спят до 18:20: лимит Codex на 5 часов — 100 %');
    const codexOnly = renderToStaticMarkup(createElement(LimitsCard, { limits, down: false, now: NOW, otherSleeps: [{ sleep: CODEX, onWake: async () => {} }] }));
    expect(codexOnly.match(/class="lc-sleep"/g)).toHaveLength(1);
  });
  it('the store keeps it apart from the sleep of Claude', () => {
    resetStore();
    applyServer({ type: 'codex-limit-sleep', sleep: CODEX });
    expect(getState().codexLimitSleep).toEqual(CODEX);
    expect(getState().limitSleep).toBeNull();
    applyServer({ type: 'codex-limit-sleep', sleep: null });
    expect(getState().codexLimitSleep).toBeNull();
  });

  it('T-283: Antigravity limit sleep updates store independently and renders Antigravity words', () => {
    const AGY: LimitSleep = { ...SLEEP, windows: [{ kind: 'five_hour', used: 100, resets_at: UNTIL }], agent: 'antigravity' };
    resetStore();
    applyServer({ type: 'agy-limit-sleep', sleep: AGY });
    expect(getState().agyLimitSleep).toEqual(AGY);
    expect(getState().limitSleep).toBeNull();
    expect(getState().codexLimitSleep).toBeNull();
    const html = renderToStaticMarkup(createElement(LimitSleepView, { sleep: AGY, now: NOW, onWake: () => {} }));
    expect(html).toContain('Antigravity');
    expect(html).toContain('Разбудить сейчас');
    applyServer({ type: 'agy-limit-sleep', sleep: null });
    expect(getState().agyLimitSleep).toBeNull();
  });
});

describe('adaptive threshold and emergency sleep in UI (T-273)', () => {
  const ADAPTIVE: LimitSleep = {
    since: new Date(NOW).toISOString(),
    until: UNTIL,
    windows: [{ kind: 'five_hour', used: 95.4, resets_at: UNTIL }],
    threshold: { at: 95, sessions: 6, subagents: 2, burn_per_min: 2.3 },
  };
  const EMERGENCY: LimitSleep = {
    since: new Date(NOW).toISOString(),
    until: UNTIL,
    windows: [{ kind: 'five_hour', used: 92, resets_at: UNTIL }],
    emergency: true,
  };

  it('shows threshold and reason in modal and limits card sleep line; awake card shows active threshold', () => {
    expect(sleepThresholdDetail(SLEEP)).toBe('');
    expect(sleepThresholdDetail(ADAPTIVE)).toBe('Порог сна снижен до 95 % — работают 6 сессий и 2 субагента, темп 2,3 %/мин.');
    expect(sleepThresholdDetail(EMERGENCY)).toBe('Сессия остановилась на лимите — остальные усыплены сразу.');
    expect(sleepLine(ADAPTIVE, NOW)).toBe('Сессии Claude спят до 18:20: лимит на 5 часов — 95 % (порог 95 % — работают 6 сессий и 2 субагента, темп 2,3 %/мин)');
    expect(sleepLine(EMERGENCY, NOW)).toBe('Сессии Claude спят до 18:20: сессия остановилась на лимите (лимит на 5 часов — 92 %)');
    expect(sleepThresholdCardLine({ at: 99, sessions: 1, subagents: 0, burn_per_min: 0.1 })).toBe('Сон у лимита: порог 99 %');
    expect(sleepThresholdCardLine({ at: 95, sessions: 6, subagents: 0, burn_per_min: 0.2 })).toBe('Сон у лимита: порог 95 % — работают 6 сессий');

    const modalHtml = renderToStaticMarkup(createElement(LimitSleepView, { sleep: ADAPTIVE, now: NOW, onWake: () => {} }));
    expect(modalHtml).toContain('class="sleep-reason"');
    expect(modalHtml).toContain('Порог сна снижен до 95 % — работают 6 сессий и 2 субагента, темп 2,3 %/мин.');

    const awakeLimits: LimitsResponse = {
      windows: [{ kind: 'five_hour', used: 80, resets_at: UNTIL }],
      fetched_at: new Date(NOW).toISOString(),
      sleep_threshold: { at: 95, sessions: 6, subagents: 0, burn_per_min: 0.3 },
    };
    const awakeCard = renderToStaticMarkup(createElement(LimitsCard, { limits: awakeLimits, down: false, now: NOW }));
    expect(awakeCard).toContain('class="lc-threshold active"');
    expect(awakeCard).toContain('Сон у лимита: порог 95 % — работают 6 сессий');
    // while already asleep, the sleep strip carries the threshold — no duplicate threshold row
    const asleepCard = renderToStaticMarkup(createElement(LimitsCard, { limits: awakeLimits, down: false, now: NOW, sleep: ADAPTIVE, onWake: async () => {} }));
    expect(asleepCard).not.toContain('lc-threshold');
    expect(asleepCard).toContain('порог 95 % — работают 6 сессий и 2 субагента, темп 2,3 %/мин');
  });
});

describe('the sleep at Antigravity limit (T-252)', () => {
  const AGY: LimitSleep = { ...SLEEP, windows: [{ kind: 'five_hour', used: 100, resets_at: UNTIL }], agent: 'antigravity' };
  const CODEX: LimitSleep = { ...SLEEP, agent: 'codex' };
  const none: SleepState = { limitSleep: null, limitSleepSeen: null, codexLimitSleep: null, codexLimitSleepSeen: null, agyLimitSleep: null, agyLimitSleepSeen: null };
  it('the words name Antigravity and its own limit', () => {
    expect(sleepTitle(AGY, NOW)).toBe('Сессии Antigravity спят до 18:20');
    expect(sleepWindowsText(AGY)).toBe('Лимит Antigravity на 5 часов — 100 %');
    expect(sleepLine(AGY, NOW)).toBe('Сессии Antigravity спят до 18:20: лимит Antigravity на 5 часов — 100 %');
    const html = renderToStaticMarkup(createElement(LimitSleepView, { sleep: AGY, now: NOW, onWake: () => {} }));
    expect(html).toContain('Сессии Antigravity спят до 18:20');
    expect(html).toContain('Разбудить сейчас');
  });
  it('the main agent first, then the others: the window opens the first one not closed yet', () => {
    expect(sleepOrder('antigravity')).toEqual(['antigravity', 'claude', 'codex']);
    expect(sleepOrder('claude')).toEqual(['claude', 'codex', 'antigravity']);
    const all: SleepState = { ...none, limitSleep: SLEEP, codexLimitSleep: CODEX, agyLimitSleep: AGY };
    expect(sleepsOf(all, 'antigravity').map((x) => x.agent)).toEqual(['antigravity', 'claude', 'codex']);
    expect(sleepToShow(all, 'antigravity')?.agent).toBe('antigravity');
    expect(sleepToShow({ ...all, agyLimitSleepSeen: AGY.since }, 'antigravity')?.agent).toBe('claude');
    expect(sleepToShow({ ...all, agyLimitSleepSeen: AGY.since, limitSleepSeen: SLEEP.since, codexLimitSleepSeen: CODEX.since }, 'antigravity')).toBeNull();
    expect(sleepToShow(none, 'claude')).toBeNull();
  });
  it('the card lists two other sleeps, each with «Разбудить»', () => {
    const limits: LimitsResponse = { windows: [{ kind: 'five_hour', used: 40, resets_at: UNTIL }], fetched_at: new Date(NOW).toISOString() };
    const card = renderToStaticMarkup(createElement(LimitsCard, { limits, down: false, now: NOW, sleep: AGY, onWake: async () => {}, otherSleeps: [{ sleep: SLEEP, onWake: async () => {} }, { sleep: CODEX, onWake: async () => {} }] }));
    expect(card.match(/class="lc-sleep"/g)).toHaveLength(3);
    expect(card.indexOf('Сессии Antigravity')).toBeLessThan(card.indexOf('Сессии Claude'));
  });
  it('the store keeps it apart: the state and its message', () => {
    resetStore();
    applyServer({ type: 'agy-limit-sleep', sleep: AGY });
    expect(getState().agyLimitSleep).toEqual(AGY);
    expect(getState().codexLimitSleep).toBeNull();
    applyServer({ type: 'agy-limit-sleep', sleep: null });
    expect(getState().agyLimitSleep).toBeNull();
  });
});
