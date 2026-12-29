import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentKind, HelperId, HelperLimits, LimitWindow, LimitsResponse } from '@shared/api';
import { HelperLimitsSections, HelperLimitsView } from '../components/HelperLimits';
import { LimitsCard, LimitsMiniView, LimitsView, limitsProblemText, limitsStale } from '../components/Limits';
import { LimitsCustomizeView } from '../components/LimitsCustomize';
import { claimsDone } from '@shared/schema';
import {
  NOT_STARTED_TEXT,
  blockTimeText,
  RESET_PASSED_TEXT,
  buildLimitsCatalog,
  canonicalWindowKey,
  clockLong,
  clockShort,
  compactWindows,
  displayWindowLabel,
  durationText,
  elapsedShare,
  exhaustAt,
  exhaustedText,
  filterVisibleWindows,
  hasLimitsCustomizations,
  headerCompactWindows,
  limitsSummary,
  limitHitText,
  limitLevel,
  nextReset,
  paceText,
  pct,
  pctText,
  resetPassed,
  resetText,
  shownUsed,
  untilText,
  updatedText,
  windowKey,
  windowKeyLabel,
  worstLevel,
  type LimitsVisibility,
} from './limits';
import { filterVisibleHelperLimits } from './helpers';
import { effectiveHeaderLimitAgent, type HeaderLimitsContext } from './agent';

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
// local wall clock, so the weekday/«завтра» texts do not depend on the machine's time zone
const NOW = new Date(2026, 9, 22, 12, 0, 0).getTime(); // Thu 22.10.2026 12:00
const iso = (t: number) => new Date(t).toISOString();
const win = (kind: LimitWindow['kind'], used: number, resetsIn: number | null): LimitWindow => ({
  kind,
  used,
  resets_at: resetsIn == null ? null : iso(NOW + resetsIn),
});
/** the week of one model family */
const mwin = (model: string, used: number, resetsIn: number | null): LimitWindow => ({ ...win('seven_day_model', used, resetsIn), model });

describe('limits: levels and numbers', () => {
  it('colours by share: < 70 ok, 70–89 warn, ≥ 90 err', () => {
    expect(limitLevel(0)).toBe('ok');
    expect(limitLevel(69.9)).toBe('ok');
    expect(limitLevel(70)).toBe('warn');
    expect(limitLevel(89.4)).toBe('warn');
    expect(limitLevel(90)).toBe('err');
    expect(limitLevel(104)).toBe('err');
  });
  it('rounds the percent down like Claude Code, clamps it; garbage reads as 0; the sign after a narrow no-break space', () => {
    expect(pct(34.4)).toBe(34);
    expect(pct(34.9)).toBe(34);
    expect(pct(99.99)).toBe(99);
    expect(pct(103)).toBe(100);
    expect(pct(-2)).toBe(0);
    expect(pct(Number.NaN)).toBe(0);
    expect(pctText(34.4)).toBe('34 %');
  });
  it('compact block: 5 hours and the week always, a per-model week only when it runs low', () => {
    // the windows reset NOW + D: the clock is NOW too, else after that moment a low week reads as reset
    const ok = [mwin('Sonnet', 6, D), win('seven_day', 12, D), win('five_hour', 34, H)];
    expect(compactWindows(ok, NOW).map((w) => w.kind)).toEqual(['five_hour', 'seven_day']);
    const low = [win('seven_day', 41, D), win('five_hour', 22, H), mwin('Sonnet', 78, D)];
    expect(compactWindows(low, NOW).map((w) => w.model ?? w.kind)).toEqual(['five_hour', 'seven_day', 'Sonnet']);
    // several model weeks: each low one joins, the quiet ones stay in the card
    const two = [win('five_hour', 5, H), win('seven_day', 5, D), mwin('Fable', 91, D), mwin('Opus', 10, D), mwin('Sonnet', 72, D)];
    expect(compactWindows(two, NOW).map((w) => windowKey(w))).toEqual(['five_hour', 'seven_day', 'seven_day_model:Fable', 'seven_day_model:Sonnet']);
    expect(compactWindows([win('seven_day', 1, D)], NOW).map((w) => w.kind)).toEqual(['seven_day']);
    expect(compactWindows([])).toEqual([]);
  });
  it('reset passed: after the numbers were read — not when Anthropic itself reported a past reset', () => {
    expect(resetPassed(win('five_hour', 95, -MIN), NOW)).toBe(true);
    expect(resetPassed(win('five_hour', 95, -MIN), NOW, iso(NOW - 2 * MIN))).toBe(true);
    expect(resetPassed(win('five_hour', 3, -2 * MIN), NOW, iso(NOW - MIN))).toBe(false);
    expect(resetPassed(win('five_hour', 95, MIN), NOW)).toBe(false);
    expect(resetPassed(win('five_hour', 0, null), NOW)).toBe(false);
    expect(resetText(win('five_hour', 95, -MIN), NOW, iso(NOW - 2 * MIN))).toBe(RESET_PASSED_TEXT);
    expect(resetText(win('five_hour', 3, -2 * MIN), NOW, iso(NOW - MIN))).toBe(NOT_STARTED_TEXT);
  });
  it('shown share: as read while running; unknown after a reset since the read; 0 when the read already saw the reset', () => {
    expect(shownUsed(win('five_hour', 40, H), NOW, iso(NOW - MIN))).toBe(40);
    expect(shownUsed(win('five_hour', 95, -MIN), NOW, iso(NOW - 2 * MIN))).toBeNull();
    expect(shownUsed(win('five_hour', 40, -10 * MIN), NOW, iso(NOW - MIN))).toBe(0);
    expect(shownUsed(win('five_hour', 0, null), NOW, iso(NOW - MIN))).toBe(0);
    // a per-model week that the read saw already reset does not push itself into the block
    expect(compactWindows([win('five_hour', 1, H), win('seven_day', 1, D), mwin('Sonnet', 90, -10 * MIN)], NOW, iso(NOW - MIN)).map((w) => w.kind)).toEqual([
      'five_hour',
      'seven_day',
    ]);
  });
  it('worst level for the phone button: any window counts, a window reset since the read counts as nothing', () => {
    expect(worstLevel([win('five_hour', 34, H), win('seven_day', 12, D)], NOW)).toBe('ok');
    expect(worstLevel([win('five_hour', 82, H), win('seven_day', 64, D)], NOW)).toBe('warn');
    expect(worstLevel([win('five_hour', 72, H), win('seven_day', 93, D)], NOW)).toBe('err');
    // the week of one model is in the card only, yet it runs out like the others
    expect(worstLevel([win('five_hour', 22, H), win('seven_day', 41, D), mwin('Fable', 78, D)], NOW)).toBe('warn');
    expect(worstLevel([win('five_hour', 95, -MIN), win('seven_day', 47, D)], NOW, iso(NOW - 2 * MIN))).toBe('ok');
    expect(worstLevel([], NOW)).toBe('ok');
  });
  it('the nearest reset ahead', () => {
    expect(nextReset([win('seven_day', 1, 3 * D), win('five_hour', 5, 2 * H), mwin('Sonnet', 1, -H)], NOW)).toBe(NOW + 2 * H);
    expect(nextReset([win('five_hour', 0, null)], NOW)).toBeNull();
  });
});

describe('limits: pace', () => {
  it('elapsed share of the window from its reset time', () => {
    expect(elapsedShare(win('five_hour', 10, 5 * H), NOW)).toBe(0);
    expect(elapsedShare(win('five_hour', 10, 2.5 * H), NOW)).toBeCloseTo(0.5);
    expect(elapsedShare(win('seven_day', 10, 3.5 * D), NOW)).toBeCloseTo(0.5);
    expect(elapsedShare(win('five_hour', 10, -MIN), NOW)).toBe(1);
    expect(elapsedShare(win('five_hour', 0, null), NOW)).toBeNull();
  });
  it('forecast: hits 100 % before the reset only when spending faster than time goes', () => {
    // half the window passed, 60 % spent → 100 % at 5/6 of the window: 50 min before the reset
    expect(exhaustAt(win('five_hour', 60, 2.5 * H), NOW)).toBe(NOW + 2.5 * H - 50 * MIN);
    // half passed, 40 % spent → lasts until the reset
    expect(exhaustAt(win('five_hour', 40, 2.5 * H), NOW)).toBeNull();
    // the first 10 % of the window say nothing about the rate
    expect(exhaustAt(win('five_hour', 9, 4.6 * H), NOW)).toBeNull();
    // at the cap — now; not started / passed reset — nothing to forecast
    expect(exhaustAt(win('five_hour', 100, H), NOW)).toBe(NOW);
    expect(exhaustAt(win('five_hour', 0, null), NOW)).toBeNull();
    expect(exhaustAt(win('five_hour', 80, -MIN), NOW)).toBeNull();
  });
  it('verdict line: runs out (amber, always) · lasts (quiet, only from 70 %) · nothing to say', () => {
    expect(paceText(win('five_hour', 60, 2.5 * H), NOW)).toEqual({ text: 'при таком темпе кончится в 13:40', level: 'warn' });
    expect(paceText(win('five_hour', 40, 2.5 * H), NOW)).toBeNull();
    expect(paceText(win('five_hour', 82, 47 * MIN), NOW)).toEqual({ text: 'при таком темпе хватит до сброса', level: 'quiet' });
    expect(paceText(win('five_hour', 9, 4.6 * H), NOW)).toBeNull();
    expect(paceText(win('five_hour', 100, H), NOW)).toBeNull();
    expect(paceText(win('five_hour', 0, null), NOW)).toBeNull();
    expect(paceText(win('five_hour', 50, -MIN), NOW)).toBeNull();
  });
});

describe('limits: texts', () => {
  it('durations round down to minutes; days are words with the right ending', () => {
    expect(durationText(20_000)).toBe('меньше минуты');
    expect(durationText(45 * MIN + 59_000)).toBe('45 мин');
    expect(durationText(2 * H)).toBe('2 ч');
    expect(durationText(2 * H + 10 * MIN)).toBe('2 ч 10 мин');
    expect(durationText(D + 30 * MIN)).toBe('1 день');
    expect(durationText(3 * D + 4 * H + 30 * MIN)).toBe('3 дня 4 ч');
    expect(durationText(5 * D)).toBe('5 дней');
    expect(durationText(-5)).toBe('меньше минуты');
  });
  it('clock: today, tomorrow, this week, later', () => {
    expect(clockShort(NOW + 2 * H + 30 * MIN, NOW)).toBe('14:30');
    expect(clockShort(new Date(2026, 9, 23, 9, 5).getTime(), NOW)).toBe('завтра 09:05');
    expect(clockShort(new Date(2026, 9, 26, 10, 0).getTime(), NOW)).toBe('пн 10:00');
    expect(clockShort(new Date(2026, 9, 30, 10, 0).getTime(), NOW)).toBe('30.10 10:00');
    expect(clockLong(NOW + 2 * H + 30 * MIN, NOW)).toBe('в 14:30');
    expect(clockLong(new Date(2026, 9, 23, 9, 5).getTime(), NOW)).toBe('завтра в 09:05');
    expect(clockLong(new Date(2026, 9, 27, 10, 0).getTime(), NOW)).toBe('во вторник в 10:00');
    expect(clockLong(new Date(2026, 9, 25, 10, 0).getTime(), NOW)).toBe('в воскресенье в 10:00');
  });
  it('reset line: when and in how long; not started and passed say what happens next', () => {
    expect(resetText(win('five_hour', 34, 2 * H + 10 * MIN), NOW)).toBe('сброс в 14:10, через 2 ч 10 мин');
    expect(resetText(win('five_hour', 0, null), NOW)).toBe(NOT_STARTED_TEXT);
    expect(resetText(win('five_hour', 34, -MIN), NOW)).toBe(RESET_PASSED_TEXT);
    expect(untilText(win('five_hour', 82, 47 * MIN), NOW)).toBe('сброс 12:47');
    expect(untilText(win('seven_day', 92, 4 * D), NOW)).toBe('сброс пн 12:00');
    expect(untilText(win('five_hour', 0, null), NOW)).toBe('');
    expect(untilText(win('five_hour', 82, -MIN), NOW)).toBe('');
  });
  it('time in the block: «кончится» when the pace runs out before the reset (fresh numbers), else «сброс»', () => {
    // the week: 93 % with 19 h left of 7 days → at this pace the cap comes before the reset
    const week = win('seven_day', 93, 19 * H);
    const out = exhaustAt(week, NOW)!;
    expect(out).toBeLessThan(NOW + 19 * H);
    expect(blockTimeText(week, NOW, true)).toBe(`кончится ${clockShort(out, NOW)}`);
    expect(blockTimeText(week, NOW, false)).toBe('сброс завтра 07:00');
    // lasts until the reset → the reset
    expect(blockTimeText(win('five_hour', 82, 47 * MIN), NOW, true)).toBe('сброс 12:47');
    // at the cap → when work can go on
    expect(blockTimeText(win('five_hour', 100, 72 * MIN), NOW, true)).toBe('сброс 13:12');
    expect(blockTimeText(win('five_hour', 0, null), NOW, true)).toBe('');
  });
  it('at the cap the line says when work can go on', () => {
    expect(exhaustedText(win('five_hour', 100, H + 11 * MIN), NOW)).toBe('исчерпан — снова можно в 13:11, через 1 ч 11 мин');
    expect(exhaustedText(win('five_hour', 100, null), NOW)).toBe('исчерпан');
  });
  it('«updated» line', () => {
    expect(updatedText(null, NOW)).toBe('');
    expect(updatedText(iso(NOW - 20_000), NOW)).toBe('обновлено только что');
    expect(updatedText(iso(NOW - 7 * MIN), NOW)).toBe('обновлено 7 мин назад');
    expect(updatedText(iso(NOW - 2 * H - 14 * MIN), NOW)).toBe('обновлено в 09:46');
    expect(updatedText('not a date', NOW)).toBe('');
  });
});

describe('limits: a session stopped on the limit (T-100)', () => {
  const HIT = new Date(2026, 9, 22, 11, 58, 0).getTime();
  const base: LimitsResponse = { windows: [win('five_hour', 96, 2 * H), win('seven_day', 40, 3 * D)], fetched_at: iso(NOW - 4 * MIN) };
  const hit: LimitsResponse = { ...base, limit_hit: iso(HIT) };

  it('the line says the limit first, then why the numbers are old or that fresh ones are coming', () => {
    expect(limitHitText(hit, NOW, '')).toBe('кончился лимит — Claude Code остановился в 11:58 — обновляю цифры');
    expect(limitHitText(hit, NOW, 'вход Claude Code истёк')).toBe('кончился лимит — Claude Code остановился в 11:58; цифры старые: вход Claude Code истёк');
    expect(limitHitText(base, NOW, 'x')).toBe('');
    // the limit beats the reason of a failed read; a lost server beats both — the board knows nothing new then
    expect(limitsProblemText({ ...hit, problem: 'expired' }, false, NOW)).toMatch(/^кончился лимит — Claude Code остановился в 11:58; цифры старые: вход Claude Code истёк/);
    expect(limitsProblemText({ ...base, problem: 'expired' }, false, NOW)).toMatch(/^вход Claude Code истёк/);
    expect(limitsProblemText(hit, true, NOW)).toMatch(/^сервер QED не отвечает/);
    expect(limitsStale(hit, false, NOW)).toBe(true);
    expect(limitsStale(base, false, NOW)).toBe(false);
  });

  it('the card, the block of the terminal bar and the phone gauge show the stop in the colour of a spent window', () => {
    const card = renderToStaticMarkup(createElement(LimitsCard, { limits: hit, down: false, now: NOW }));
    expect(card).toContain('class="lc-problem hit"');
    expect(card).toContain('кончился лимит — Claude Code остановился в 11:58');
    expect(renderToStaticMarkup(createElement(LimitsCard, { limits: { ...base, problem: 'offline' }, down: false, now: NOW }))).toContain('class="lc-problem"');
    const block = renderToStaticMarkup(createElement(LimitsView, { limits: hit, down: false, now: NOW }));
    expect(block).toMatch(/<svg[^>]*class="ic st-err"/);
    expect(block).toContain('title="Лимиты Claude, израсходовано:');
    expect(block).not.toContain('цифры не свежие: кончился');
    const quiet = renderToStaticMarkup(createElement(LimitsView, { limits: { ...base, problem: 'offline' }, down: false, now: NOW }));
    expect(quiet).toMatch(/<svg[^>]*class="ic st-warn"/);
    expect(renderToStaticMarkup(createElement(LimitsMiniView, { limits: hit, down: false, now: NOW }))).toMatch(/<svg[^>]*class="ic st-err"/);
    // old numbers without a stop stay quiet on the phone
    expect(renderToStaticMarkup(createElement(LimitsMiniView, { limits: { ...base, problem: 'offline' }, down: false, now: NOW }))).not.toMatch(/class="ic st-(err|warn)"/);
  });

  it('T-241 / T-416: a main Codex — the block shows its brand icon, tooltip/card keep full title and problem in its words', () => {
    const block = renderToStaticMarkup(createElement(LimitsView, { limits: base, down: false, now: NOW, who: 'Codex', title: 'Лимиты Codex · Plus', open: true, problemText: 'просят спрашивать реже — повторю позже сам' }));
    expect(block).toMatch(/<span class="lim-who" data-agent="codex"><svg[^>]*class="ic ic-harness ic-harness-codex"/);
    expect(block).not.toContain('<span class="lim-who">Codex</span>');
    expect(block).toContain('title="Лимиты Codex, израсходовано:');
    expect(block).toContain('aria-label="Лимиты Codex"');
    expect(block).toMatch(/<span class="lc-title"><svg[^>]*ic-harness-codex[\s\S]*?<\/svg><span>Лимиты Codex · Plus<\/span><\/span>/);
    expect(block).toContain('просят спрашивать реже — повторю позже сам');
    expect(renderToStaticMarkup(createElement(LimitsView, { limits: base, down: false, now: NOW }))).toMatch(/<span class="lim-who" data-agent="claude"><svg[^>]*class="ic ic-harness ic-harness-claude"/);
  });

  it('T-261: Antigravity grouped windows — compact block picks lead windows plus any low ones, card shows full group labels', () => {
    const gwin = (group: string, kind: 'five_hour' | 'seven_day', used: number, resetsIn: number): LimitWindow => ({ kind, model: group, used, resets_at: iso(NOW + resetsIn) });
    const agWindows = [gwin('Gemini', 'five_hour', 12, 2 * H), gwin('Claude и GPT', 'five_hour', 40, 3 * H), gwin('Claude и GPT', 'seven_day', 15, 4 * D)];
    expect(compactWindows(agWindows, NOW).map((w) => displayWindowLabel(w, true))).toEqual(['Gemini 5 ч', 'Claude и GPT 5 ч']);
    expect(displayWindowLabel(agWindows[0], false)).toBe('Gemini · 5 часов');
    expect(displayWindowLabel(agWindows[2], false)).toBe('Claude и GPT · неделя');
    // a low weekly window joins the compact block
    const agWarn = [gwin('Gemini', 'five_hour', 12, 2 * H), gwin('Claude и GPT', 'five_hour', 40, 3 * H), gwin('Claude и GPT', 'seven_day', 82, 4 * D)];
    expect(compactWindows(agWarn, NOW).map((w) => displayWindowLabel(w, true))).toEqual(['Gemini 5 ч', 'Claude и GPT неделя']);
    // single group with both windows keeps both
    const single = [gwin('Gemini', 'five_hour', 12, 2 * H), gwin('Gemini', 'seven_day', 30, 4 * D)];
    expect(compactWindows(single, NOW).map((w) => displayWindowLabel(w, true))).toEqual(['Gemini 5 ч', 'Gemini неделя']);
    const block = renderToStaticMarkup(
      createElement(LimitsView, {
        limits: { windows: agWindows, fetched_at: iso(NOW - MIN) },
        down: false,
        now: NOW,
        who: 'Antigravity',
        title: 'Лимиты Antigravity · Google AI Pro',
        open: true,
      }),
    );
    expect(block).toMatch(/<span class="lim-who" data-agent="antigravity"><svg[^>]*class="ic ic-harness ic-harness-antigravity"/);
    expect(block).toContain('Gemini 5 ч');
    expect(block).toContain('Claude и GPT 5 ч');
    expect(block).toMatch(/<span class="lc-title"><svg[^>]*ic-harness-antigravity[\s\S]*?<\/svg><span>Лимиты Antigravity · Google AI Pro<\/span><\/span>/);
    expect(block).toContain('Claude и GPT · неделя');
  });

  it('T-277: combined limits card (phone / narrow header) puts leading agent and other models in uniform sunken sections', () => {
    const codex: HelperLimits = { id: 'codex', windows: [{ group: '', kind: 'five_hour', used: 55, resets_at: iso(NOW + 2 * H) }], fetched_at: iso(NOW - 3 * MIN) };
    const ag: HelperLimits = { id: 'antigravity', windows: [{ group: 'Gemini', kind: 'five_hour', used: 20, resets_at: iso(NOW + 3 * H) }], fetched_at: iso(NOW - 2 * MIN) };
    const plans = new Map([
      ['codex' as const, 'plus'],
      ['antigravity' as const, 'pro'],
    ]);
    const combined = renderToStaticMarkup(
      createElement(LimitsMiniView, {
        limits: base,
        down: false,
        now: NOW,
        open: true,
        who: 'Claude',
        modelTitle: 'Claude · Max',
        helpers: createElement(HelperLimitsSections, { list: [codex, ag], plans, down: false, now: NOW }),
      }),
    );
    expect(combined).toContain('class="menu limits-card grouped"');
    expect(combined).toContain('<span class="lc-title">Лимиты</span>');
    // no mixed .lc-row: all three models share the exact same .hl-model + .hl-win section markup
    expect(combined).not.toContain('class="lc-row');
    expect(combined.match(/<section class="hl-model/g)).toHaveLength(3);
    expect(combined).toMatch(/<span class="hl-model-title"><svg[^>]*ic-harness-claude[\s\S]*?<\/svg><span>Claude · Max<\/span><\/span>/);
    expect(combined).toMatch(/<span class="hl-model-title"><svg[^>]*ic-harness-codex[\s\S]*?<\/svg><span>Codex · Plus<\/span><\/span>/);
    expect(combined).toMatch(/<span class="hl-model-title"><svg[^>]*ic-harness-antigravity[\s\S]*?<\/svg><span>Antigravity · Pro<\/span><\/span>/);
    // stale leading model gets `.hl-model.stale` while fresh other models stay `.hl-model` (and sleep threshold renders inside its section)
    const staleCombined = renderToStaticMarkup(
      createElement(LimitsMiniView, {
        limits: { ...base, problem: 'offline', sleep_threshold: { at: 95, sessions: 3, subagents: 0, burn_per_min: 1.5 } },
        down: false,
        now: NOW,
        open: true,
        who: 'Claude',
        modelTitle: 'Claude',
        helpers: createElement(HelperLimitsSections, { list: [codex], plans, down: false, now: NOW }),
      }),
    );
    expect(staleCombined).toContain('<section class="hl-model stale" aria-label="Claude">');
    expect(staleCombined).toContain('<section class="hl-model" aria-label="Codex · Plus">');
    expect(staleCombined).toContain('class="lc-threshold active"');
    // single-agent card without other models stays flat (no grouped wrapper)
    const single = renderToStaticMarkup(createElement(LimitsMiniView, { limits: base, down: false, now: NOW, open: true }));
    expect(single).toMatch(/<span class="lc-title"><svg[^>]*ic-harness-claude[\s\S]*?<\/svg><span>Лимиты Claude<\/span><\/span>/);
    expect(single).toContain('class="lc-row');
    expect(single).not.toContain('hl-model');
  });
});

describe('T-364: canonical keys, visibility filtering, header pinning and agent fallback', () => {
  const gwin = (group: string, kind: 'five_hour' | 'seven_day', used: number, resetsIn: number): LimitWindow => ({
    kind,
    model: group,
    used,
    resets_at: iso(NOW + resetsIn),
  });

  it('canonicalWindowKey matches LimitWindow and HelperLimitWindow across all agents including Claude per-model weeks', () => {
    expect(canonicalWindowKey({ kind: 'five_hour' })).toBe('five_hour');
    expect(canonicalWindowKey({ kind: 'five_hour', group: '' })).toBe('five_hour');
    expect(canonicalWindowKey({ kind: 'seven_day' })).toBe('seven_day');
    expect(canonicalWindowKey({ kind: 'seven_day', group: '' })).toBe('seven_day');
    expect(canonicalWindowKey({ kind: 'seven_day_model', model: 'Opus' })).toBe('seven_day:Opus');
    expect(canonicalWindowKey({ kind: 'seven_day', group: 'Opus' })).toBe('seven_day:Opus');
    expect(canonicalWindowKey({ kind: 'five_hour', model: 'Gemini' })).toBe('five_hour:Gemini');
    expect(canonicalWindowKey({ kind: 'five_hour', group: 'Gemini' })).toBe('five_hour:Gemini');
    expect(canonicalWindowKey({ kind: 'seven_day', group: 'Claude и GPT' })).toBe('seven_day:Claude и GPT');
    expect(windowKeyLabel('five_hour')).toBe('5 часов');
    expect(windowKeyLabel('seven_day')).toBe('Неделя');
    expect(windowKeyLabel('seven_day:Opus', 'claude')).toBe('Неделя, Opus');
    expect(windowKeyLabel('five_hour:Gemini', 'antigravity')).toBe('Gemini · 5 часов');
    expect(windowKeyLabel('seven_day:Claude и GPT', 'antigravity')).toBe('Claude и GPT · неделя');
  });

  it('hides windows and agents, pins explicit header windows, and falls back to smart compactWindows on remaining visible windows', () => {
    const agWindows = [
      gwin('Gemini', 'five_hour', 15, 2 * H),
      gwin('Gemini', 'seven_day', 35, 4 * D),
      gwin('Claude и GPT', 'five_hour', 92, 2 * H),
      gwin('Claude и GPT', 'seven_day', 10, 4 * D),
    ];
    // Hiding Claude и GPT without pins automatically promotes both Gemini windows in header and drops red 92 % from worstLevel
    const hideGpt: LimitsVisibility = {
      hiddenAgents: [],
      hiddenWindows: { antigravity: ['five_hour:Claude и GPT', 'seven_day:Claude и GPT'] },
      headerWindows: {},
    };
    const visibleAg = filterVisibleWindows('antigravity', agWindows, hideGpt);
    expect(visibleAg.map(canonicalWindowKey)).toEqual(['five_hour:Gemini', 'seven_day:Gemini']);
    expect(worstLevel(visibleAg, NOW)).toBe('ok');
    expect(headerCompactWindows('antigravity', agWindows, hideGpt, NOW).map((w) => displayWindowLabel(w, true))).toEqual([
      'Gemini 5 ч',
      'Gemini неделя',
    ]);
    expect(hasLimitsCustomizations(hideGpt)).toBe(true);

    // Explicit pin shows exact pinned visible windows
    const pinWeek: LimitsVisibility = {
      hiddenAgents: [],
      hiddenWindows: {},
      headerWindows: { antigravity: ['seven_day:Gemini'] },
    };
    expect(headerCompactWindows('antigravity', agWindows, pinWeek, NOW).map(canonicalWindowKey)).toEqual(['seven_day:Gemini']);

    // If pinned window is also hidden, falls back to smart compactWindows over visible windows
    const pinHidden: LimitsVisibility = {
      hiddenAgents: [],
      hiddenWindows: { antigravity: ['seven_day:Gemini'] },
      headerWindows: { antigravity: ['seven_day:Gemini'] },
    };
    expect(headerCompactWindows('antigravity', agWindows, pinHidden, NOW).map(canonicalWindowKey)).toEqual([
      'five_hour:Gemini',
      'five_hour:Claude и GPT',
    ]);

    // Helper limits filter drops hidden agent and hidden windows of remaining agents
    const hl: HelperLimits[] = [
      { id: 'codex', windows: [{ kind: 'five_hour', group: '', used: 95, resets_at: iso(NOW + H) }, { kind: 'seven_day', group: '', used: 20, resets_at: iso(NOW + D) }], fetched_at: iso(NOW - MIN) },
      { id: 'claude', windows: [{ kind: 'five_hour', group: '', used: 10, resets_at: iso(NOW + H) }], fetched_at: iso(NOW - MIN) },
    ];
    const filtered = filterVisibleHelperLimits(hl, {
      hiddenAgents: ['claude'],
      hiddenWindows: { codex: ['five_hour'] },
      headerWindows: {},
    });
    expect(filtered.map((x) => x.id)).toEqual(['codex']);
    expect(filtered[0].windows.map(canonicalWindowKey)).toEqual(['seven_day']);
  });

  it('effectiveHeaderLimitAgent falls back via limits_agent -> chat_agent -> remaining visible and returns null when all are hidden', () => {
    const mkCtx = (s: Record<string, unknown>, activeAgent?: 'codex' | 'antigravity'): HeaderLimitsContext => ({
      settings: {
        settings: {
          chat_agent: 'codex',
          limits_dynamic: true,
          limits_agent: 'antigravity',
          limits_hidden_agents: [],
          limits_hidden_windows: {},
          limits_header_windows: {},
          ...s,
        },
        inherited_effort: null,
        link_inherited: { model: 'opus', effort: 'medium' },
      } as unknown as HeaderLimitsContext['settings'],
      sessions: activeAgent ? ([{ session_id: 's1', task: null, agent: activeAgent, state: 'waiting', started: '', updated: '', cwd: '', cols: 80, rows: 24, worktree: false }] as HeaderLimitsContext['sessions']) : [],
      tasks: [],
      selected: null,
      view: 'board',
      dock: { active: activeAgent ? 's1' : null, open: !!activeAgent, place: 'bottom' },
    });

    // Active session is codex, codex hidden → falls back to limits_agent (antigravity)
    expect(effectiveHeaderLimitAgent(mkCtx({ limits_hidden_agents: ['codex'] }, 'codex'), ['claude', 'codex', 'antigravity'])).toBe('antigravity');
    // Both antigravity and claude hidden → falls back to chat_agent (codex)
    expect(effectiveHeaderLimitAgent(mkCtx({ limits_hidden_agents: ['antigravity', 'claude'] }), ['claude', 'codex', 'antigravity'])).toBe('codex');
    // limits_agent and chat_agent both hidden → falls back to remaining visible (claude)
    expect(effectiveHeaderLimitAgent(mkCtx({ limits_hidden_agents: ['antigravity', 'codex'] }), ['claude', 'codex', 'antigravity'])).toBe('claude');
    // All available agents hidden → null
    expect(effectiveHeaderLimitAgent(mkCtx({ limits_hidden_agents: ['claude', 'codex', 'antigravity'] }), ['claude', 'codex', 'antigravity'])).toBeNull();
  });

  it('buildLimitsCatalog keeps stable agent order and preserves temporarily absent saved window keys', () => {
    const catalog = buildLimitsCatalog({
      leadAgent: 'antigravity',
      visibility: {
        hiddenAgents: ['claude'],
        hiddenWindows: { antigravity: ['seven_day:Gemini 4 Argon', 'five_hour:Claude и GPT'] },
        headerWindows: { antigravity: ['five_hour:Gemini'] },
      },
      claudeLimits: { windows: [win('five_hour', 18, H), mwin('Opus', 42, D)], fetched_at: iso(NOW - MIN) },
      helperLimits: [
        {
          id: 'antigravity',
          windows: [
            { kind: 'five_hour', group: 'Gemini', used: 25, resets_at: iso(NOW + H) },
            { kind: 'five_hour', group: 'Claude и GPT', used: 50, resets_at: iso(NOW + H) },
          ],
          fetched_at: iso(NOW - MIN),
        },
        {
          id: 'codex',
          windows: [{ kind: 'five_hour', group: '', used: 12, resets_at: iso(NOW + H) }],
          fetched_at: iso(NOW - MIN),
        },
      ],
      now: NOW,
    });
    expect(catalog.map((a) => [a.agent, a.visible])).toEqual([
      ['antigravity', true],
      ['claude', false],
      ['codex', true],
    ]);
    expect(catalog[0].windows).toEqual([
      { key: 'five_hour:Gemini', label: 'Gemini · 5 часов', used: 25, present: true, visible: true, pinned: true },
      { key: 'five_hour:Claude и GPT', label: 'Claude и GPT · 5 часов', used: 50, present: true, visible: false, pinned: false },
      { key: 'seven_day:Gemini 4 Argon', label: 'Gemini 4 Argon · неделя', used: null, present: false, visible: false, pinned: false },
    ]);
    expect(catalog[1].windows.map((w) => [w.key, w.label, w.used])).toEqual([
      ['five_hour', '5 часов', 18],
      ['seven_day:Opus', 'Неделя, Opus', 42],
    ]);
  });

  it('T-364 UI: fixed header + scrollable body, in-place customize mode, switches, pins, all-hidden restore button and sleep visibility', () => {
    const noop = () => {};
    const agWindows = [
      gwin('Gemini', 'five_hour', 25, 2 * H),
      gwin('Gemini', 'seven_day', 40, 4 * D),
      gwin('Claude и GPT', 'five_hour', 80, 2 * H),
    ];
    const vis: LimitsVisibility = {
      hiddenAgents: ['claude'],
      hiddenWindows: { antigravity: ['five_hour:Claude и GPT'] },
      headerWindows: { antigravity: ['seven_day:Gemini'] },
    };
    const visibleAg = filterVisibleWindows('antigravity', agWindows, vis);

    // Wide desktop LimitsView pins only «Gemini неделя» in header bar, keeps fixed .lc-head + .lc-body and «Настроить» button
    const blockHtml = renderToStaticMarkup(
      createElement(LimitsView, {
        limits: { windows: visibleAg, fetched_at: iso(NOW - MIN) },
        down: false,
        now: NOW,
        agent: 'antigravity',
        visibility: vis,
        allWindowsCount: agWindows.length,
        who: 'Antigravity',
        open: true,
        maxHeight: 540,
        onCustomize: noop,
      }),
    );
    expect(blockHtml).toContain('Gemini неделя');
    expect(blockHtml).not.toContain('Claude и GPT 5 ч');
    // T-416: header shows 16 px colored Antigravity icon instead of text word; full name stays in aria-label, title and card
    expect(blockHtml).toMatch(/<span class="lim-who" data-agent="antigravity"><svg[^>]*width="16"[^>]*class="ic ic-harness ic-harness-antigravity"/);
    expect(blockHtml).not.toMatch(/<span class="lim-who"[^>]*>Antigravity<\/span>/);
    expect(blockHtml).toContain('aria-label="Лимиты Antigravity"');
    expect(blockHtml).toContain('title="Лимиты Antigravity, израсходовано:');
    expect(blockHtml).toMatch(/<span class="lc-title"><svg[^>]*class="ic ic-harness ic-harness-antigravity"[^>]*>[\s\S]*?<\/svg><span>Лимиты Antigravity<\/span><\/span>/);
    expect(blockHtml).toContain('style="max-height:540px"');
    expect(blockHtml).toContain('class="lc-head"');
    expect(blockHtml).toContain('class="lc-body"');
    expect(blockHtml).toContain('aria-label="Настроить лимиты"');
    expect(claimsDone(blockHtml)).toBe(false);

    // Read-only device without settings permission: no «Настроить» button in header
    const readOnlyHtml = renderToStaticMarkup(
      createElement(LimitsCard, {
        limits: { windows: visibleAg, fetched_at: iso(NOW - MIN) },
        down: false,
        now: NOW,
        who: 'Antigravity',
      }),
    );
    expect(readOnlyHtml).not.toContain('aria-label="Настроить лимиты"');

    // In-place customize mode inside LimitsCard keeps active sleep line visible alongside customize body
    const catalog = buildLimitsCatalog({
      leadAgent: 'antigravity',
      visibility: vis,
      claudeLimits: { windows: [win('five_hour', 15, H)], fetched_at: iso(NOW - MIN) },
      helperLimits: [
        {
          id: 'antigravity',
          windows: [
            { kind: 'five_hour', group: 'Gemini', used: 25, resets_at: iso(NOW + 2 * H) },
            { kind: 'seven_day', group: 'Gemini', used: 40, resets_at: iso(NOW + 4 * D) },
            { kind: 'five_hour', group: 'Claude и GPT', used: 80, resets_at: iso(NOW + 2 * H) },
          ],
          fetched_at: iso(NOW - MIN),
        },
        {
          id: 'codex',
          windows: [{ kind: 'five_hour', group: '', used: 10, resets_at: iso(NOW + 2 * H) }],
          fetched_at: iso(NOW - MIN),
        },
      ],
      now: NOW,
    });
    const customizeEl = createElement(LimitsCustomizeView, {
      catalog,
      plans: new Map<AgentKind, string>([
        ['antigravity', 'pro'],
        ['codex', 'plus'],
      ]),
      dynamic: false,
      fixedAgent: 'antigravity',
      hasCustomizations: true,
      onToggleAgent: noop,
      onToggleWindow: noop,
      onTogglePin: noop,
      onReset: noop,
    });
    const customizingCard = renderToStaticMarkup(
      createElement(LimitsCard, {
        limits: { windows: visibleAg, fetched_at: iso(NOW - MIN) },
        down: false,
        now: NOW,
        customizing: true,
        onBack: noop,
        customizeBody: customizeEl,
        sleep: {
          agent: 'antigravity',
          since: iso(NOW - MIN),
          until: iso(NOW + H),
          windows: [{ kind: 'five_hour', used: 99, resets_at: iso(NOW + H) }],
        },
      }),
    );
    expect(customizingCard).toContain('Настройка лимитов');
    expect(customizingCard).toContain('Назад');
    expect(customizingCard).toContain('lc-sleep');
    expect(customizingCard).toContain('Разбудить');
    expect(customizingCard).toContain('Сбросить');
    expect(customizingCard).toContain('role="switch"');
    expect(customizingCard).toContain('aria-pressed="true"');
    // Hidden Claude card is collapsed (`is-off` + `скрыт`) without rendering its window switches
    expect(customizingCard).toContain('hl-model lc-cfg-agent is-off');
    expect(customizingCard).toContain('скрыт');
    expect(claimsDone(customizingCard)).toBe(false);

    // All-hidden state in LimitsMiniView keeps quiet restore gauge button and turns red on active sleep
    const allHiddenQuiet = renderToStaticMarkup(
      createElement(LimitsMiniView, {
        limits: { windows: [], fetched_at: null },
        down: false,
        now: NOW,
        allHidden: true,
        open: true,
        maxHeight: 620,
        onCustomize: noop,
      }),
    );
    expect(allHiddenQuiet).toContain('Лимиты скрыты — нажми, чтобы настроить');
    expect(allHiddenQuiet).toContain('lc-muted-ic');
    expect(allHiddenQuiet).toContain('style="max-height:620px"');
    expect(allHiddenQuiet).toContain('Настроить отображение');
    expect(claimsDone(allHiddenQuiet)).toBe(false);

    const allHiddenSleep = renderToStaticMarkup(
      createElement(LimitsMiniView, {
        limits: { windows: [], fetched_at: null },
        down: false,
        now: NOW,
        allHidden: true,
        sleep: {
          agent: 'claude',
          since: iso(NOW - MIN),
          until: iso(NOW + H),
          windows: [{ kind: 'five_hour', used: 99, resets_at: iso(NOW + H) }],
        },
      }),
    );
    expect(allHiddenSleep).toMatch(/<svg[^>]*class="ic st-err"/);

    // HelperLimitsView keeps fixed .lc-head + .lc-body, «Настроить» button, and empty-windows notice
    const helperHtml = renderToStaticMarkup(
      createElement(HelperLimitsView, {
        list: [{ id: 'codex', windows: [], fetched_at: iso(NOW - MIN) }],
        plans: new Map<HelperId, string>([['codex', 'plus']]),
        down: false,
        now: NOW,
        open: true,
        maxHeight: 500,
        onCustomize: noop,
      }),
    );
    expect(helperHtml).toContain('class="lc-head"');
    expect(helperHtml).toContain('class="lc-body"');
    expect(helperHtml).toContain('aria-label="Настроить лимиты"');
    expect(helperHtml).toContain('Все окна скрыты');
    expect(claimsDone(helperHtml)).toBe(false);
  });

  it('T-370: limitsSummary summarizes defaults, hidden agents, hidden windows and pinned windows', () => {
    expect(limitsSummary({ hiddenAgents: [], hiddenWindows: {}, headerWindows: {} })).toBe('Показаны все');
    expect(limitsSummary({ hiddenAgents: ['codex'], hiddenWindows: {}, headerWindows: {} })).toBe('Скрыт Codex');
    expect(limitsSummary({ hiddenAgents: ['codex', 'claude'], hiddenWindows: {}, headerWindows: {} })).toBe('Скрыто агентов: 2');
    expect(limitsSummary({ hiddenAgents: ['claude', 'codex', 'antigravity'], hiddenWindows: {}, headerWindows: {} })).toBe('Скрыты все');
    expect(
      limitsSummary({
        hiddenAgents: ['codex'],
        hiddenWindows: { claude: ['seven_day'], codex: ['five_hour'] },
        headerWindows: { antigravity: ['five_hour:Gemini'], claude: ['seven_day'] },
      }),
    ).toBe('Скрыт Codex · скрыто 1 окно · закреплено 1 окно');
  });
});
