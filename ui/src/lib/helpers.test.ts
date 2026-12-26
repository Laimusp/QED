import { describe, expect, it } from 'vitest';
import type { HelperInfo, HelperLimits } from '@shared/api';
import {
  REVIEW_AGENT_LABEL,
  canQuickReview,
  effectiveHelperAuth,
  helperAsMainLimits,
  helperGauge,
  helperResetText,
  helperTitle,
  helperWindowLabel,
  otherModelLimits,
  planLabel,
  reviewAgentIssue,
  reviewAgentSummary,
  reviewDefaultAgents,
  shortLimit,
  shownHelperLimits,
  usableHelpers,
} from './helpers';

const NOW = new Date(2026, 9, 26, 12, 0).getTime();
const iso = (minFromNow: number) => new Date(NOW + minFromNow * 60_000).toISOString();

const helper = (id: HelperInfo['id'], state: HelperInfo['state'], extra: Partial<HelperInfo> = {}): HelperInfo => ({
  id,
  state,
  enabled: !['missing', 'off'].includes(state),
  version: state === 'missing' ? '' : '1.0.0',
  plan: '',
  account: '',
  checked_at: null,
  ...extra,
});

const codexLimits = (used5: number, usedWeek: number, extra: Partial<HelperLimits> = {}): HelperLimits => ({
  id: 'codex',
  windows: [
    { kind: 'five_hour', group: '', used: used5, resets_at: iso(130) },
    { kind: 'seven_day', group: '', used: usedWeek, resets_at: iso(5000) },
  ],
  fetched_at: iso(-1),
  ...extra,
});

describe('review helpers readiness & defaults (T-395)', () => {
  it('connected and logged in only — an API key counts, a missing login or refusal by country does not', () => {
    const list = [helper('codex', 'api-key'), helper('antigravity', 'no-login')];
    expect(usableHelpers(list).map((h) => h.id)).toEqual(['codex']);
    expect(usableHelpers([helper('codex', 'ready', { enabled: false })])).toEqual([]);
    expect(usableHelpers(null)).toEqual([]);
  });

  it('the plan reads as a name', () => {
    expect(planLabel('plus')).toBe('Plus');
    expect(planLabel('standard-tier')).toBe('Standard');
    expect(planLabel('')).toBe('');
    expect(helperTitle('codex', 'pro')).toBe('Codex · Pro');
    expect(helperTitle('antigravity', '')).toBe('Antigravity');
    expect(REVIEW_AGENT_LABEL).toEqual({ codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code' });
  });

  it('effectiveHelperAuth prefers auth_state when present and reviewAgentIssue reports actionable problems', () => {
    expect(effectiveHelperAuth(helper('codex', 'off', { enabled: false, auth_state: 'no-login' }))).toBe('no-login');
    expect(effectiveHelperAuth(helper('codex', 'ready'))).toBe('ready');
    expect(reviewAgentIssue(helper('codex', 'missing'), undefined, null, NOW)).toBe('Не установлен');
    expect(reviewAgentIssue(helper('codex', 'off', { enabled: false, auth_state: 'no-login' }), undefined, null, NOW)).toBe('Нужен вход');
    expect(reviewAgentIssue(helper('antigravity', 'blocked'), undefined, null, NOW)).toBe('Недоступен в регионе');
    expect(reviewAgentIssue(helper('codex', 'failed', { problem: 'нет связи' }), undefined, null, NOW)).toBe('Вход не проверен');
    expect(reviewAgentIssue(helper('codex', 'ready'), codexLimits(100, 10), null, NOW)).toMatch(/^Лимит до /);
    expect(reviewAgentIssue(helper('codex', 'ready'), codexLimits(50, 10), null, NOW)).toBeNull();
    expect(reviewAgentIssue(helper('codex', 'off', { enabled: false, auth_state: 'ready' }), undefined, null, NOW)).toBeNull();
  });

  it('canQuickReview allows direct launch when enabled defaults are ready, otherwise opens popover', () => {
    const ready = [
      helper('codex', 'ready', { enabled: true }),
      helper('antigravity', 'off', { enabled: false, auth_state: 'ready' }),
      helper('claude', 'off', { enabled: false, auth_state: 'no-login' }),
    ];
    expect(reviewDefaultAgents(ready)).toEqual(['codex']);
    expect(canQuickReview(ready, null, null, NOW)).toEqual({ ok: true, defaults: ['codex'] });

    // All disabled -> open popover
    const allOff = ready.map((h) => ({ ...h, enabled: false, state: 'off' as const }));
    expect(canQuickReview(allOff, null, null, NOW)).toEqual({ ok: false, defaults: [] });

    // Enabled model has issue -> open popover
    const broken = [helper('codex', 'no-login', { enabled: true })];
    expect(canQuickReview(broken, null, null, NOW)).toEqual({ ok: false, defaults: ['codex'] });
  });

  it('reviewAgentSummary shows configured model + effort strings', () => {
    expect(
      reviewAgentSummary(helper('codex', 'ready', { model: 'gpt-5.4', effort: 'high' }), {
        codexModels: [{ value: 'gpt-5.4', name: 'GPT-5.4', description: '', efforts: ['low', 'medium', 'high'], default_effort: 'medium', is_default: false }],
      }),
    ).toEqual({ model: 'GPT-5.4', effort: 'Высокая' });
    expect(reviewAgentSummary(helper('antigravity', 'ready', { model: null, effort: null }), {})).toEqual({ model: 'Самая сильная', effort: '' });
    expect(reviewAgentSummary(helper('claude', 'ready', { model: null, effort: 'low' }), {})).toEqual({ model: 'По умолчанию', effort: 'Низкая' });
  });
});

describe('T-241: the limits by the main agent', () => {
  const claudeLimits = (): HelperLimits => ({ id: 'claude', windows: [{ kind: 'five_hour', group: '', used: 34, resets_at: iso(60) }], fetched_at: iso(-1) });

  it('a main Codex: Codex and Claude are shown though not connected; the other models are all but the main agent', () => {
    const limits = { helpers: [codexLimits(55, 9), claudeLimits()] };
    const none = [helper('codex', 'off'), helper('antigravity', 'off'), helper('claude', 'off')];
    expect(shownHelperLimits(limits, none, 'codex').map((l) => l.id)).toEqual(['codex', 'claude']);
    // a main Claude: a model not connected leaves (the server lists it no more a moment later)
    expect(shownHelperLimits(limits, none, 'claude')).toEqual([]);
    expect(otherModelLimits(shownHelperLimits(limits, none, 'codex'), 'codex').map((l) => l.id)).toEqual(['claude']);
    expect(otherModelLimits([codexLimits(1, 1), claudeLimits()], 'claude').map((l) => l.id)).toEqual(['codex']);
  });

  it("Codex's numbers in the main gauge's shape: its windows, its problem in its own words, none yet — empty", () => {
    const v = helperAsMainLimits(codexLimits(55, 9), false, NOW);
    expect(v.limits.windows.map((w) => [w.kind, w.used])).toEqual([
      ['five_hour', 55],
      ['seven_day', 9],
    ]);
    expect(v.limits.problem).toBeUndefined();
    expect(v.problem).toBe('');
    const no = helperAsMainLimits(codexLimits(0, 0, { problem: 'no-login', windows: [] }), false, NOW);
    expect(no.limits.problem).toBe('no-login');
    expect(no.problem).toMatch(/^не выполнен вход → /);
    const throttled = helperAsMainLimits(codexLimits(55, 9, { problem: 'rate-limited' }), false, NOW);
    expect(throttled.limits.problem).toBe('failed');
    expect(throttled.problem).toMatch(/^просят спрашивать реже/);
    expect(helperAsMainLimits(undefined, false, NOW)).toEqual({ limits: { windows: [], fetched_at: null }, problem: '' });
  });

  it('T-261: active agent set includes Antigravity and Claude alongside it; helperAsMainLimits preserves Antigravity groups', () => {
    const ag: HelperLimits = {
      id: 'antigravity',
      windows: [
        { kind: 'five_hour', group: 'Gemini', used: 12, resets_at: iso(130) },
        { kind: 'seven_day', group: 'Claude и GPT', used: 25, resets_at: iso(5000) },
      ],
      fetched_at: iso(-1),
    };
    const limits = { helpers: [codexLimits(55, 9), ag, claudeLimits()] };
    const none = [helper('codex', 'off'), helper('antigravity', 'off'), helper('claude', 'off')];
    const shown = shownHelperLimits(limits, none, new Set(['codex', 'antigravity']));
    expect(shown.map((l) => l.id)).toEqual(['codex', 'antigravity', 'claude']);
    expect(otherModelLimits(shown, 'antigravity').map((l) => l.id)).toEqual(['codex', 'claude']);
    expect(otherModelLimits(shown, 'claude').map((l) => l.id)).toEqual(['codex', 'antigravity']);
    const main = helperAsMainLimits(ag, false, NOW, 'antigravity');
    expect(main.limits.windows).toEqual([
      { kind: 'five_hour', model: 'Gemini', used: 12, resets_at: iso(130) },
      { kind: 'seven_day', model: 'Claude и GPT', used: 25, resets_at: iso(5000) },
    ]);
    expect(main.problem).toBe('');
  });
});

describe('limits of the connected models', () => {
  it('a model disconnected a moment ago leaves the gauge before the next answer', () => {
    const limits = { helpers: [codexLimits(10, 5), { id: 'antigravity' as const, windows: [], fetched_at: null }] };
    expect(shownHelperLimits(limits, [helper('codex', 'ready'), helper('antigravity', 'off')]).map((l) => l.id)).toEqual(['codex']);
    expect(shownHelperLimits(limits, null).map((l) => l.id)).toEqual(['codex', 'antigravity']);
    expect(shownHelperLimits(null, [helper('codex', 'ready')])).toEqual([]);
  });

  it('the gauge takes the fullest fresh window; old numbers stay grey', () => {
    expect(helperGauge([codexLimits(55, 9)], false, NOW)).toEqual({ level: 'ok', stale: false });
    expect(helperGauge([codexLimits(82, 9)], false, NOW)).toEqual({ level: 'warn', stale: false });
    expect(helperGauge([codexLimits(20, 93)], false, NOW)).toEqual({ level: 'err', stale: false });
    // one model old, the other fresh: the fresh one decides
    const old = { ...codexLimits(95, 95), id: 'antigravity' as const, problem: 'stale-login' as const };
    expect(helperGauge([old, codexLimits(30, 10)], false, NOW)).toEqual({ level: 'ok', stale: false });
    expect(helperGauge([old], false, NOW)).toEqual({ level: 'ok', stale: true });
    // no server: everything is old
    expect(helperGauge([codexLimits(95, 9)], true, NOW).stale).toBe(true);
  });

  it('windows of a group carry its name; a window not started counts from the model, not Claude', () => {
    expect(helperWindowLabel({ kind: 'seven_day', group: 'Claude и GPT', used: 1, resets_at: null })).toBe('Claude и GPT · неделя');
    expect(helperWindowLabel({ kind: 'five_hour', group: '', used: 1, resets_at: null })).toBe('5 часов');
    expect(helperResetText({ kind: 'five_hour', group: '', used: 0, resets_at: null }, NOW, iso(-1))).toBe('отсчёт начнётся с первого запроса к модели');
    expect(shortLimit(codexLimits(12, 40), NOW)).toBe('неделя 40 %');
  });
});
