import { describe, expect, it } from 'vitest';
import type { HelperInfo, HelperLimits, ReviewRun } from '@shared/api';
import { claimsDone } from '@shared/schema';
import {
  countsText,
  elapsedText,
  helperAsMainLimits,
  helperGauge,
  helperIssues,
  helperResetText,
  helperRunText,
  helperRowView,
  helperTitle,
  helperWindowLabel,
  planLabel,
  otherModelLimits,
  progressText,
  queuedLocal,
  queuedText,
  reviewChipText,
  reviewCounts,
  reviewInChat,
  reviewLine,
  reviewMark,
  reviewPhase,
  reviewStarting,
  shortLimit,
  startingReview,
  shownHelperLimits,
  touchedText,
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

const run = (extra: Partial<ReviewRun> = {}): ReviewRun => ({
  task: 'T-006',
  status: 'running',
  round: 1,
  kind: 'code',
  started: iso(-4),
  snapshot: 's',
  base: 'b',
  helpers: [
    { id: 'codex', status: 'running', started: iso(-3) },
    { id: 'antigravity', status: 'running', started: iso(-2) },
  ],
  ...extra,
});

describe('which models the second opinion may run', () => {
  it('connected and logged in only — an API key counts, a missing login or a refusal by country does not', () => {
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
  });
});

describe('a settings row by the state of its model', () => {
  it('not installed: a quiet row — what it gives, where the changes go, how to install; no button', () => {
    const v = helperRowView(helper('codex', 'missing'), undefined, NOW);
    expect(v).toMatchObject({ status: 'не установлен', tone: 'none', main: null, fixes: [] });
    expect(v.about).toContain('OpenAI');
    expect(v.todo).toMatch(/^Поставь Codex CLI/);
  });

  it('installed: «Подключить», and the vendor is named before it', () => {
    const v = helperRowView(helper('antigravity', 'off'), undefined, NOW);
    expect(v.main).toBe('connect');
    expect(v.about).toContain('Google');
  });

  it('connected: the plan and the fullest window, «Отключить»', () => {
    const v = helperRowView(helper('codex', 'ready', { plan: 'plus' }), codexLimits(55, 9), NOW);
    expect(v.status).toBe('подключён · Plus · 5 ч 55 %');
    expect(v.tone).toBe('ok');
    expect(v.main).toBe('disconnect');
    // old numbers are not shown as the plan's state
    expect(helperRowView(helper('codex', 'ready', { plan: 'plus' }), codexLimits(55, 9, { problem: 'offline' }), NOW).status).toBe('подключён · Plus');
  });

  it('no login: Codex offers «Войти» and «Проверить снова», Antigravity only the check (its login is in a terminal)', () => {
    expect(helperRowView(helper('codex', 'no-login'), undefined, NOW).fixes).toEqual(['login', 'recheck']);
    const ag = helperRowView(helper('antigravity', 'no-login'), undefined, NOW);
    expect(ag.fixes).toEqual(['recheck']);
    expect(ag.todo).toContain('agy');
    // a login from the board is going: wait for it, or cancel it
    const going = helperRowView(helper('codex', 'no-login', { login: { url: 'https://auth.openai.com/codex/device', code: 'K7QF-2M9D' } }), undefined, NOW);
    expect(going.fixes).toEqual(['cancel-login']);
    expect(going.tone).toBe('checking');
  });

  it('by API key, refused by country, a failed check — each says what it means and what to do', () => {
    expect(helperRowView(helper('codex', 'api-key'), undefined, NOW).todo).toContain('платишь за запросы');
    expect(helperRowView(helper('antigravity', 'blocked'), undefined, NOW).todo).toContain('Google');
    expect(helperRowView(helper('codex', 'failed', { problem: 'codex не ответил за 10 с' }), undefined, NOW).todo).toBe('Codex не ответил за 10 с');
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

  it("the review's words name the task's agent", () => {
    const answered = run({ status: 'ok', ended: iso(0), helpers: [{ id: 'claude', status: 'ok', counts: { blocker: 0, major: 1, minor: 0, nit: 0 } }], delivered: iso(0) });
    expect(reviewLine(answered, 'analysing', NOW, 'Codex')).toMatch(/— разбирает Codex$/);
    expect(reviewLine(answered, 'analysing', NOW)).toMatch(/— разбирает Claude$/);
    expect(queuedText(run({ status: 'queued', helpers: [{ id: 'claude', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] }), 'Codex')).toBe('Посмотрят Claude и Antigravity, когда Codex закончит работу');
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

describe('the second opinion in words', () => {
  it('counts sum the models that answered, by severity', () => {
    const r = run({
      status: 'ok',
      helpers: [
        { id: 'codex', status: 'ok', counts: { blocker: 0, major: 1, minor: 3, nit: 1 } },
        { id: 'antigravity', status: 'ok', counts: { blocker: 0, major: 1, minor: 2, nit: 0 } },
      ],
    });
    expect(reviewCounts(r)).toEqual({ blocker: 0, major: 2, minor: 5, nit: 1 });
    expect(countsText(reviewCounts(r)!)).toBe('2 серьёзных, 5 мелких, 1 придирка');
    expect(countsText({ blocker: 1, major: 0, minor: 0, nit: 0 })).toBe('1 блокирующее');
    expect(countsText({ blocker: 0, major: 0, minor: 0, nit: 0 })).toBe('замечаний нет');
    expect(reviewCounts(run())).toBeNull();
  });

  it('the going review: who looks and how long; one dropped out — «смотрит только»', () => {
    expect(progressText(run(), NOW)).toBe('Смотрят: Codex · 3 мин, Antigravity · 2 мин');
    const partial = run({ helpers: [{ id: 'codex', status: 'failed', reason: 'не выполнен вход' }, { id: 'antigravity', status: 'running', started: iso(-2) }] });
    expect(progressText(partial, NOW)).toBe('Смотрит только Antigravity · 2 мин');
    expect(helperIssues(partial)).toEqual(['Codex: не выполнен вход']);
    expect(helperIssues(run({ helpers: [{ id: 'codex', status: 'skipped' }] }))).toEqual(['Codex пропущен']);
    // the server's reason carries the model's name already: it is not said twice (T-218)
    const busy = { id: 'antigravity' as const, status: 'failed' as const, reason: 'Antigravity: у Google нет мощностей для gemini-3.8-flash-high (ответ 503) → повтори позже' };
    expect(helperIssues(run({ helpers: [busy] }))).toEqual(['Antigravity: у Google нет мощностей для gemini-3.8-flash-high (ответ 503) → повтори позже']);
    expect(helperRunText(busy, NOW).sub).toBe('у Google нет мощностей для gemini-3.8-flash-high (ответ 503) → повтори позже');
    const half = run({ helpers: [{ id: 'codex', status: 'ok', started: iso(-5), ended: iso(-1) }, { id: 'antigravity', status: 'running', started: iso(-2) }] });
    expect(progressText(half, NOW)).toBe('Смотрит Antigravity · 2 мин · Codex ответил');
    expect(elapsedText(45_000)).toBe('45 с');
    expect(elapsedText(65 * 60_000)).toBe('1 ч 05 мин');
  });

  it('phases after the answers: wait for «Разобрать» without a session, sorted by Claude, Claude’s verdict', () => {
    const ok = run({ status: 'ok', ended: iso(-1), helpers: [{ id: 'codex', status: 'ok', counts: { blocker: 0, major: 2, minor: 5, nit: 0 } }] });
    expect(reviewPhase(ok, false)).toBe('pending');
    expect(reviewPhase(ok, true)).toBe('handing');
    expect(reviewLine(ok, 'pending', NOW)).toBe('Замечания ждут разбора: 2 серьёзных, 5 мелких');
    const sorted = { ...ok, delivered: iso(-1) };
    expect(reviewPhase(sorted, false)).toBe('analysing');
    expect(reviewLine(sorted, 'analysing', NOW)).toMatch(/^Второе мнение \d\d:\d\d: 2 серьёзных, 5 мелких — разбирает Claude$/);
    const verdict = { ...sorted, outcome: { accepted: 3, rejected: 1, at: iso(0) } };
    expect(reviewLine(verdict, reviewPhase(verdict, true), NOW)).toMatch(/^Второе мнение \d\d:\d\d · принято 3, отклонено 1$/);
    expect(reviewLine(run({ status: 'failed', reason: 'ни одна модель не ответила', helpers: [] }), 'failed', NOW)).toMatch(/ответа нет — ни одна модель не ответила$/);
    // the models' own reasons stand under the line: the run's reason would repeat them
    expect(reviewLine(run({ status: 'failed', reason: 'ни одна модель не ответила', helpers: [{ id: 'codex', status: 'failed', reason: 'нет связи' }] }), 'failed', NOW)).toMatch(/ответа нет$/);
  });

  it('the card marks only what matters; the chat shows it until Claude’s verdict', () => {
    const ok = run({ status: 'ok', helpers: [] });
    expect(reviewMark(run(), true)).toBe('running');
    expect(reviewMark(ok, false)).toBe('pending');
    expect(reviewMark(ok, true)).toBeNull();
    expect(reviewMark(null, false)).toBeNull();
    expect(reviewInChat(ok)).toBe(true);
    expect(reviewInChat({ ...ok, outcome: { accepted: 1, rejected: 0, at: iso(0) } })).toBe(false);
    expect(reviewInChat(run({ status: 'stopped' }))).toBe(false);
    expect(reviewChipText(run(), NOW).long).toBe('Второе мнение · 3 мин');
  });

  it('from the press on the review is starting: the panel, the chip and the list say so, not «ждёт очереди» (T-114)', () => {
    const starting = startingReview('T-006', ['codex', 'antigravity'], false, NOW);
    expect(starting).toMatchObject({ task: 'T-006', status: 'running', round: 1, kind: 'code', snapshot: '', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] });
    expect(startingReview('T-006', ['codex'], true, NOW).kind).toBe('analysis');
    expect(reviewStarting(starting)).toBe(true);
    expect(reviewPhase(starting, true)).toBe('running');
    expect(reviewMark(starting, true)).toBe('running');
    expect(reviewInChat(starting)).toBe(true);
    expect(progressText(starting, NOW)).toBe('Запускаю Codex и Antigravity…');
    expect(reviewLine(starting, 'running', NOW)).toBe('Запускаю Codex и Antigravity…');
    expect(reviewChipText(starting, NOW).long).toBe('Второе мнение · запуск');
    expect(helperRunText(starting.helpers[0], NOW, true).main).toBe('запускается');
    // the server's first state: one model skipped — the other starts
    const one = { ...starting, helpers: [{ id: 'codex' as const, status: 'skipped' as const, reason: 'не выполнен вход' }, { id: 'antigravity' as const, status: 'waiting' as const }] };
    expect(progressText(one, NOW)).toBe('Запускаю Antigravity…');
    // after the snapshot a waiting model is in the queue; a model that looks — no more starting
    const queued = { ...starting, snapshot: 's' };
    expect(reviewStarting(queued)).toBe(false);
    expect(progressText(queued, NOW)).toBe('Codex ждёт очереди · Antigravity ждёт очереди');
    expect(helperRunText(queued.helpers[0], NOW, reviewStarting(queued)).main).toBe('ждёт очереди');
    expect(reviewStarting(run())).toBe(false);
    expect(reviewStarting({ ...starting, helpers: [] })).toBe(false);
    for (const l of [progressText(starting, NOW), reviewChipText(starting, NOW).long]) expect(claimsDone(l), l).toBe(false);
  });

  it('T-203: ordered for after the work — a quiet mark, its line and chip say when; the start says «Запускаю…»', () => {
    const order = queuedLocal('T-006', ['codex', 'antigravity'], false, NOW);
    expect(order).toMatchObject({ status: 'queued', round: 1, kind: 'code', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] });
    expect(reviewPhase(order, true)).toBe('queued');
    expect(reviewMark(order, true)).toBe('queued');
    expect(reviewInChat(order)).toBe(true);
    expect(reviewStarting(order)).toBe(false);
    expect(reviewLine(order, 'queued', NOW)).toBe('Посмотрят Codex и Antigravity, когда Claude закончит работу');
    expect(reviewLine(queuedLocal('T-006', ['codex'], false, NOW), 'queued', NOW)).toBe('Посмотрит Codex, когда Claude закончит работу');
    expect(reviewChipText(order, NOW)).toEqual({ long: 'Второе мнение · после работы', short: 'Второе мнение · потом' });
    // the session offered to close the task: the order starts now
    expect(progressText(order, NOW)).toBe('Запускаю Codex и Antigravity…');
    for (const l of [reviewLine(order, 'queued', NOW), reviewChipText(order, NOW).long]) expect(claimsDone(l), l).toBe(false);
  });

  it('a model that changed files is named; nothing the board says reads as a claim of closing', () => {
    const r = run({ status: 'ok', helpers: [{ id: 'codex', status: 'ok', touched: true, counts: { blocker: 0, major: 0, minor: 1, nit: 0 } }] });
    expect(touchedText(r)).toBe('Codex менял файлы — его ответ под вопросом');
    const lines = [
      progressText(run(), NOW),
      ...(['pending', 'handing', 'analysing', 'failed', 'stopped'] as const).map((p) => reviewLine(r, p, NOW)),
      reviewLine({ ...r, outcome: { accepted: 1, rejected: 0, at: iso(0) } }, 'outcome', NOW),
      touchedText(r),
      ...(['missing', 'off', 'checking', 'ready', 'no-login', 'api-key', 'blocked', 'failed'] as const).flatMap((s) => {
        const v = helperRowView(helper('codex', s), undefined, NOW);
        return [v.status, v.about, v.todo];
      }),
    ];
    for (const l of lines) expect(claimsDone(l), l).toBe(false);
  });
});
