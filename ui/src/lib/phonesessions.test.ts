import { describe, expect, it } from 'vitest';
import type { AwaySession, SessionInfo, SessionState } from '@shared/api';
import { backEntries, dotTone, nextTabAfterClose, nextWaiting, pickGroups, rowEnd, rowWho, sessionDots, sessionsText, stopNote, stopQuestion, swipeTabs, waitingBesides, waitingText } from './phonesessions';
import { projectKey as key } from './projects';

const session = (id: string, state: SessionState, updated = '2026-10-31T10:00:00+03:00', extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: 'T-002',
  state,
  started: '2026-10-31T09:00:00+03:00',
  updated,
  cwd: 'C:\\qed',
  cols: 120,
  rows: 30,
  worktree: false,
  ...extra,
});
const away = (id: string, repo: string, state: SessionState, updated = '2026-10-31T10:00:00+03:00', extra: Partial<AwaySession> = {}): AwaySession => ({
  ...session(id, state, updated),
  repo,
  repo_name: repo.split(/[\\/]/).pop()!,
  title: 'Импорт статей',
  task: 'T-004',
  ...extra,
});
const QED = 'C:\\Users\\dev\\qed';
const SCI = 'C:\\Users\\dev\\shop-api';
const WB = 'C:\\Users\\dev\\chat-bot';

describe('dotTone / sessionDots: a dot per tab in the colour of its glyph', () => {
  it('running and background — green, waiting — yellow, the limit and a crash — red, the rest — grey', () => {
    expect(dotTone(session('a', 'running'))).toBe('ok');
    expect(dotTone(session('a', 'background'))).toBe('ok');
    expect(dotTone(session('a', 'waiting'))).toBe('warn');
    expect(dotTone(session('a', 'needs_input'))).toBe('warn');
    expect(dotTone(session('a', 'limit'))).toBe('err');
    expect(dotTone(session('a', 'crashed'))).toBe('err');
    expect(dotTone(session('a', 'starting'))).toBe('dim');
    expect(dotTone(session('a', 'ended'))).toBe('dim');
    expect(dotTone(undefined)).toBe('dim');
    // T-365 / T-378: merge queue / active merge → lilac ('merge'), active release → turquoise ('release'), pre-close done → ok, obstacle/question → warn
    expect(dotTone(session('a', 'waiting'), undefined, { task: { status: 'done', merge: 'waiting' } })).toBe('merge');
    expect(dotTone(session('a', 'background', undefined, { closing: 'bg' }), undefined, { task: { status: 'doing', merge: 'none' }, merging: true })).toBe('merge');
    expect(dotTone(session('a', 'waiting'), undefined, { task: { status: 'done', merge: 'none' }, release: { task: 'T-002', status: 'running', started: '', base: 'a', head: 'b' } })).toBe('release');
    expect(dotTone(session('a', 'background', undefined, { closing: 'bg' }), undefined, { task: { status: 'done', merge: 'none' }, release: { task: 'T-002', status: 'running', started: '', base: 'a', head: 'b' } })).toBe('release');
    expect(dotTone(session('a', 'waiting', undefined, { closing: 'turn' }), undefined, { task: { status: 'done', merge: 'none' }, release: { task: 'T-002', status: 'ok', started: '', base: 'a', head: 'b' } })).toBe('ok');
    expect(dotTone(session('a', 'waiting', undefined, { closing: 'turn' }), undefined, { task: { status: 'done', merge: 'none' }, release: { task: 'T-002', status: 'skipped', started: '', base: 'a', head: 'b' } })).toBe('ok');
    expect(
      dotTone(session('a', 'waiting'), undefined, {
        task: { status: 'done', merge: 'waiting' },
        mergeWait: { task: 'T-002', reason: 'trust', message: 'подтверди' },
      }),
    ).toBe('warn');
  });

  it('the order of the tabs (the swipe follows it), the one on screen marked; a tab the board does not know yet — grey', () => {
    const byId = new Map([
      ['a', session('a', 'running')],
      ['b', session('b', 'needs_input')],
    ]);
    expect(sessionDots(['b', 'x', 'a'], byId, 'a')).toEqual([
      { session: 'b', tone: 'warn', on: false },
      { session: 'x', tone: 'dim', on: false },
      { session: 'a', tone: 'ok', on: true },
    ]);
  });

  it('T-286: project sessions and chats without a project form separate swipe sections and dot strips', () => {
    const byId = new Map([
      ['p1', session('p1', 'running')],
      ['l1', session('l1', 'waiting', undefined, { task: null, chat: true, loose: true })],
      ['p2', session('p2', 'needs_input', undefined, { task: null, chat: true })],
      ['l2', session('l2', 'running', undefined, { task: null, chat: true, loose: true })],
      ['p3', session('p3', 'crashed')],
    ]);
    const tabs = ['p1', 'l1', 'p2', 'l2', 'p3'];

    // in a project session (task or project chat): only project sessions, no loose chats
    expect(swipeTabs(tabs, byId, 'p1')).toEqual(['p1', 'p2', 'p3']);
    expect(swipeTabs(tabs, byId, 'p2')).toEqual(['p1', 'p2', 'p3']);
    expect(sessionDots(tabs, byId, 'p2')).toEqual([
      { session: 'p1', tone: 'ok', on: false },
      { session: 'p2', tone: 'warn', on: true },
      { session: 'p3', tone: 'err', on: false },
    ]);

    // in a loose chat: only loose chats, no project sessions
    expect(swipeTabs(tabs, byId, 'l1')).toEqual(['l1', 'l2']);
    expect(sessionDots(tabs, byId, 'l1')).toEqual([
      { session: 'l1', tone: 'warn', on: true },
      { session: 'l2', tone: 'ok', on: false },
    ]);

    // a lone session in its section has one dot (strip hides it) and cannot swipe into the other section
    expect(swipeTabs(['p1', 'l1', 'l2'], byId, 'p1')).toEqual(['p1']);
    expect(sessionDots(['p1', 'l1', 'l2'], byId, 'p1')).toEqual([{ session: 'p1', tone: 'ok', on: true }]);
    expect(swipeTabs(['p1', 'p2', 'l1'], byId, 'l1')).toEqual(['l1']);
    expect(sessionDots(['p1', 'p2', 'l1'], byId, 'l1')).toEqual([{ session: 'l1', tone: 'warn', on: true }]);

    // no active session or active outside tabs → empty
    expect(swipeTabs(tabs, byId, null)).toEqual([]);
    expect(swipeTabs(tabs, byId, 'missing')).toEqual([]);
    expect(sessionDots(tabs, byId, null)).toEqual([]);
  });

  it('T-286: nextTabAfterClose stays in the same section on phone before falling back to the other', () => {
    const byId = new Map([
      ['p1', session('p1', 'running')],
      ['l1', session('l1', 'waiting', undefined, { task: null, chat: true, loose: true })],
      ['p2', session('p2', 'waiting')],
      ['l2', session('l2', 'running', undefined, { task: null, chat: true, loose: true })],
    ]);
    const tabs = ['p1', 'l1', 'p2', 'l2'];

    expect(nextTabAfterClose(tabs, byId, 'p1', true)).toBe('p2');
    expect(nextTabAfterClose(tabs, byId, 'p2', true)).toBe('p1');
    expect(nextTabAfterClose(tabs, byId, 'l1', true)).toBe('l2');
    expect(nextTabAfterClose(tabs, byId, 'l2', true)).toBe('l1');
    // closing the last loose chat falls back to the remaining project tabs
    expect(nextTabAfterClose(['p1', 'l1', 'p2'], byId, 'l1', true)).toBe('p2');
    // closing the only tab returns null
    expect(nextTabAfterClose(['l1'], byId, 'l1', true)).toBeNull();
    // PC (preferSection = false) keeps plain tab-order neighbour
    expect(nextTabAfterClose(tabs, byId, 'p1', false)).toBe('l1');
    expect(nextTabAfterClose(tabs, byId, 'l1', false)).toBe('p2');
  });
});

describe('waitingBesides / nextWaiting: the yellow number and where it leads', () => {
  it('counts every project but the session on screen; a session out of QED (no task, no chat) is not counted', () => {
    const sessions = [session('a', 'waiting'), session('b', 'needs_input'), session('c', 'running'), session('d', 'waiting', undefined, { task: null })];
    const others = [away('w1', WB, 'waiting'), away('w2', WB, 'running')];
    expect(waitingBesides(sessions, others, null)).toBe(3);
    expect(waitingBesides(sessions, others, 'a')).toBe(2);
    expect(waitingBesides([], [], null)).toBe(0);
  });

  it('a question first; among equals the open project before another (no switch), then the longest waiting', () => {
    const sessions = [session('a', 'waiting', '2026-10-31T10:05:00+03:00'), session('b', 'waiting', '2026-10-31T10:07:00+03:00')];
    const others = [away('w1', WB, 'waiting', '2026-10-31T10:00:00+03:00')];
    // w1 waits longest, but a and b are here: the oldest of them
    expect(nextWaiting(sessions, others, null)).toBe('a');
    expect(nextWaiting(sessions, others, 'a')).toBe('b');
    // nobody here waits besides the one on screen — another project's
    expect(nextWaiting([sessions[0]], others, 'a')).toBe('w1');
    // a question beats the open project
    expect(nextWaiting(sessions, [away('w2', WB, 'needs_input')], null)).toBe('w2');
    // a question here beats a question there
    expect(nextWaiting([session('q', 'needs_input', '2026-10-31T10:09:00+03:00')], [away('w2', WB, 'needs_input')], null)).toBe('q');
  });

  it('nobody waits, or only the one on screen — nowhere to go', () => {
    expect(nextWaiting([session('a', 'running')], [], null)).toBeNull();
    expect(nextWaiting([session('a', 'waiting')], [], 'a')).toBeNull();
  });

  it('T-365: ожидание слияния и выкладка не попадают в жёлтый счётчик, nextWaiting и группу «Ждут тебя» на телефоне', () => {
    const holds = {
      tasks: new Map([
        ['T-002', { status: 'done' as const, merge: 'waiting' as const }],
        ['T-003', { status: 'done' as const, merge: 'none' as const }],
      ]),
      releases: new Map([['T-003', { task: 'T-003', status: 'running' as const, started: '', base: 'a', head: 'b' }]]),
    };
    const sessions = [session('a', 'waiting', undefined, { task: 'T-002' }), session('b', 'waiting', undefined, { task: 'T-003' })];
    const others = [
      away('m1', WB, 'waiting', undefined, { task_status: 'done', merge: 'waiting' }),
      away('r1', SCI, 'waiting', undefined, { task_status: 'done', release: { task: 'T-004', status: 'running', started: '', base: 'a', head: 'b' } }),
    ];
    expect(waitingBesides(sessions, others, null, undefined, holds)).toBe(0);
    expect(nextWaiting(sessions, others, null, undefined, holds)).toBeNull();
    expect(pickGroups(false, [], others, QED, 'qed')).toEqual([{ kind: 'here', name: null }]);
    // dot strip renders lilac for merge wait and turquoise for active release
    const byId = new Map(sessions.map((x) => [x.session_id, x]));
    expect(sessionDots(['a', 'b'], byId, 'a', undefined, holds)).toEqual([
      { session: 'a', tone: 'merge', on: true },
      { session: 'b', tone: 'release', on: false },
    ]);
    // obstacle in another project brings it back into the waiting group and nextWaiting
    const blocked = away('m2', WB, 'waiting', undefined, {
      task_status: 'done',
      merge: 'waiting',
      merge_wait: { task: 'T-004', reason: 'deps', message: 'зависит от T-001' },
    });
    expect(waitingBesides(sessions, [...others, blocked], null, undefined, holds)).toBe(1);
    expect(nextWaiting(sessions, [...others, blocked], null, undefined, holds)).toBe('m2');
    expect(pickGroups(false, [], [...others, blocked], QED, 'qed')[1]).toEqual({ kind: 'waiting', sessions: [blocked] });
  });
});

describe('pickGroups: the groups of the list of sessions', () => {
  it('«Все проекты» off: the open project, then the other projects that wait for the person — a question first', () => {
    const others = [
      away('w1', WB, 'waiting', '2026-10-31T10:00:00+03:00'),
      away('w2', WB, 'running'),
      away('c1', SCI, 'needs_input', '2026-10-31T10:05:00+03:00'),
      away('x', SCI, 'waiting', undefined, { task: null }),
    ];
    const groups = pickGroups(false, [], others, QED, 'qed');
    expect(groups.map((g) => g.kind)).toEqual(['here', 'waiting']);
    expect(groups[0]).toEqual({ kind: 'here', name: null });
    expect(groups[1].kind === 'waiting' && groups[1].sessions.map((a) => a.session_id)).toEqual(['c1', 'w1']);
  });

  it('«Все проекты» off and nobody waits elsewhere: the open project alone', () => {
    expect(pickGroups(false, [], [away('w2', WB, 'running')], QED, 'qed')).toEqual([{ kind: 'here', name: null }]);
  });

  it('«Все проекты» on: every project with live sessions in the order of «Открытые», the open one in its place with its name', () => {
    const others = [away('w1', WB, 'running'), away('c1', SCI, 'waiting'), away('e', SCI, 'ended')];
    const groups = pickGroups(true, [key(SCI), key(QED), key(WB)], others, QED, 'qed');
    expect(groups.map((g) => (g.kind === 'away' ? g.group.name : g.kind === 'here' ? `here:${g.name}` : g.kind))).toEqual(['shop-api', 'here:qed', 'chat-bot']);
    // an ended session of another project has no terminal to go to
    expect(groups[0].kind === 'away' && groups[0].group.sessions.map((a) => a.session_id)).toEqual(['c1']);
  });

  it('«Все проекты» on and no other project has live sessions: the open project alone, with its name', () => {
    expect(pickGroups(true, [], [], QED, 'qed')).toEqual([{ kind: 'here', name: 'qed' }]);
  });

  it('T-324: «Все проекты» on applies server sessionOrder inside away project groups', () => {
    const c1 = away('c1', SCI, 'waiting', '2026-10-31T10:00:00+03:00', { started: '2026-10-31T08:00:00+03:00' });
    const c2 = away('c2', SCI, 'running', '2026-10-31T10:05:00+03:00', { started: '2026-10-31T09:00:00+03:00' });
    const groups = pickGroups(true, [key(SCI), key(QED)], [c1, c2], QED, 'qed', { [key(SCI)]: ['c2', 'c1'] });
    expect(groups[0].kind === 'away' && groups[0].group.sessions.map((a) => a.session_id)).toEqual(['c2', 'c1']);
  });
});

describe('backEntries: the list of sessions over a session has an entry of its own', () => {
  it('nothing open — none; a layer or the list alone — one; the list over a layer — two (Back closes the list alone)', () => {
    expect(backEntries(false, false)).toBe(0);
    expect(backEntries(true, false)).toBe(1);
    expect(backEntries(false, true)).toBe(1);
    expect(backEntries(true, true)).toBe(2);
  });

  it('T-325: a popup menu over the board adds one entry; over SessionPicker adds its own entry so Back closes only the menu', () => {
    expect(backEntries(false, false, true)).toBe(1);
    expect(backEntries(false, true, true)).toBe(2);
    expect(backEntries(true, true, true)).toBe(3);
    // outside SessionPicker, a layer + menu still collapses to the board in one Back (D-2026-10-30-T122)
    expect(backEntries(true, false, true)).toBe(1);
  });
});

describe('sessionsText / waitingText: the words of the summary under the board', () => {
  it('Russian forms of the numbers; no tabs — «Сессии»', () => {
    expect(sessionsText(0)).toBe('Сессии');
    expect(sessionsText(1)).toBe('1 сессия');
    expect(sessionsText(3)).toBe('3 сессии');
    expect(sessionsText(5)).toBe('5 сессий');
    expect(sessionsText(21)).toBe('21 сессия');
    expect(waitingText(1)).toBe('1 ждёт');
    expect(waitingText(2)).toBe('2 ждут');
    expect(waitingText(11)).toBe('11 ждут');
    expect(waitingText(21)).toBe('21 ждёт');
  });
});

describe('rowEnd / stopQuestion: the «×» of a row stops any session of this project, as a tab of the PC (T-149, T-197)', () => {
  const chat = { task: null };
  const task = { task: 'T-002' };
  it("a live session of the tabs — stop (asked first), a chat's as a task's; an ended one — its tab just closes", () => {
    for (const state of ['starting', 'running', 'waiting', 'background', 'limit', 'needs_input'] as const) {
      expect(rowEnd(true, true), state).toBe('stop');
    }
    expect(rowEnd(false, true)).toBe('close');
  });
  it("another project's session — no «×», as on «Сессии» of the PC", () => {
    expect(rowEnd(true, false)).toBeNull();
    expect(rowEnd(false, false)).toBeNull();
  });
  it('the question names the chat as the row does, in lower case after the verb', () => {
    expect(stopQuestion(chat, 'Чат «Кэш ответов API»')).toBe('Остановить чат «Кэш ответов API»?');
    expect(stopQuestion(chat, 'Чат 21:40')).toBe('Остановить чат 21:40?');
  });
  it("a task's session — by its number and title; a card gone — the number alone", () => {
    expect(stopQuestion(task, 'Кэш ответов API')).toBe('Остановить сессию T-002 «Кэш ответов API»?');
    expect(stopQuestion(task, '')).toBe('Остановить сессию T-002?');
    expect(rowWho(task, 'Кэш ответов API')).toBe('сессию T-002 «Кэш ответов API»');
  });
  it('under the question — how to go on: a chat from the past chats, a task from its card', () => {
    expect(stopNote(chat)).toBe('Разговор останется в «Прошлых чатах» — его можно продолжить');
    expect(stopNote(task)).toBe('Задача останется в работе — «Открыть сессию» на карточке продолжит разговор');
  });
});
