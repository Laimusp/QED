import { describe, expect, it } from 'vitest';
import type { AwaySession, SessionInfo, SessionState } from '@shared/api';
import { PINNED_MAX } from '@shared/api';
import {
  applyPrefs,
  awayGroups,
  cleanProjectName,
  folderName,
  homeAt,
  moveItem,
  NO_PREFS,
  openProjects,
  orderProjects,
  prefsOf,
  projectKey,
  projectMenu,
  projectName,
  sameRoot,
  togglePin,
  waitsElsewhere,
  withPins,
} from './projects';
import { waitingCount, waitingRows } from './text';

const session = (id: string, state: SessionState, started = '2026-10-24T10:00:00+03:00', extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: 'T-002',
  state,
  started,
  updated: started,
  cwd: 'C:\\qed',
  cols: 120,
  rows: 30,
  worktree: false,
  ...extra,
});
const away = (id: string, repo: string, state: SessionState, started = '2026-10-24T10:00:00+03:00', extra: Partial<AwaySession> = {}): AwaySession => ({
  ...session(id, state, started),
  repo,
  repo_name: repo.split(/[\\/]/).pop()!,
  title: 'Импорт статей',
  task: 'T-004',
  ...extra,
});
const QED = { root: 'C:\\Users\\dev\\qed', name: 'qed' };
const SCI = 'C:\\Users\\dev\\shop-api';
const FB2 = 'C:\\Users\\dev\\photo-sorter';

describe('projectKey / sameRoot: one project, however the path is spelled', () => {
  it('a Windows path compares without case, slash kind and trailing slash; a POSIX one — as it is', () => {
    expect(sameRoot('C:\\Users\\dev\\qed', 'c:/users/dev/QED/')).toBe(true);
    expect(sameRoot('C:\\Users\\dev\\qed', 'C:\\Users\\dev\\qed-copy')).toBe(false);
    expect(sameRoot('/home/dev/qed', '/home/dev/qed/')).toBe(true);
    expect(sameRoot('/home/dev/qed', '/home/dev/QED')).toBe(false);
    expect(sameRoot(null, undefined)).toBe(true);
    expect(sameRoot('C:\\qed', null)).toBe(false);
    expect(projectKey('')).toBe('');
  });
});

describe('orderProjects: «Открытые» never jump', () => {
  it('kept projects keep their places, a new one goes last, one without live sessions leaves; nothing changed — the same array', () => {
    let order = orderProjects([], QED, [session('a', 'running', '2026-10-24T10:05:00+03:00')], [away('b', SCI, 'waiting', '2026-10-24T10:00:00+03:00')]);
    // both new at once — by their earliest session
    expect(order).toEqual([projectKey(SCI), projectKey(QED.root)]);
    // activity reorders nothing: a newer session in shop-api, a new state in qed
    const same = orderProjects(order, QED, [session('a', 'waiting', '2026-10-24T10:05:00+03:00')], [away('b', SCI, 'running'), away('c', SCI, 'running', '2026-10-24T11:00:00+03:00')]);
    expect(same).toBe(order);
    // fb2 opens: last; qed has no live session any more: gone
    order = orderProjects(order, QED, [session('a', 'ended')], [away('b', SCI, 'running'), away('d', FB2, 'starting', '2026-10-24T09:00:00+03:00')]);
    expect(order).toEqual([projectKey(SCI), projectKey(FB2)]);
  });

  it('rows: the open project from its own sessions (chats count), the others from `away`; counts of live and waiting', () => {
    const sessions = [session('a', 'waiting'), session('c', 'running', undefined, { task: null, chat: true }), session('e', 'ended')];
    const list = [away('b', SCI, 'needs_input'), away('f', SCI, 'background'), away('d', FB2, 'running')];
    const order = orderProjects([], QED, sessions, list);
    expect(openProjects(order, QED, sessions, list)).toEqual([
      { root: QED.root, name: 'qed', live: 2, waiting: 1, current: true },
      { root: SCI, name: 'shop-api', live: 2, waiting: 1, current: false },
      { root: FB2, name: 'photo-sorter', live: 1, waiting: 0, current: false },
    ]);
    // the open project without live sessions is not «Открытый» (it stays in «Недавние»)
    expect(openProjects(orderProjects([], QED, [], list), QED, [], list).map((p) => p.name)).toEqual(['shop-api', 'photo-sorter']);
  });

  it('the dot: Claude waits in another project — `waiting` or `needs_input`, not «ждёт субагентов», merge queue or active release', () => {
    expect(waitsElsewhere([away('b', SCI, 'background'), away('d', FB2, 'running')])).toBe(false);
    expect(waitsElsewhere([away('b', SCI, 'waiting', undefined, { task_status: 'done', merge: 'waiting' })])).toBe(false);
    expect(waitsElsewhere([away('b', SCI, 'waiting', undefined, { task_status: 'done', release: { task: 'T-004', status: 'running', started: '', base: 'a', head: 'b' } })])).toBe(false);
    expect(
      waitsElsewhere([
        away('b', SCI, 'waiting', undefined, {
          task_status: 'done',
          merge: 'waiting',
          merge_wait: { task: 'T-004', reason: 'dirty', message: 'незакоммиченные правки' },
        }),
      ]),
    ).toBe(true);
    expect(waitsElsewhere([away('b', SCI, 'waiting', undefined, { task_status: 'done', merge: 'waiting', last_ask: 'Тебе: проверить?' })])).toBe(true);
    expect(waitsElsewhere([away('b', SCI, 'waiting')])).toBe(true);
    expect(waitsElsewhere([away('b', SCI, 'needs_input', undefined, { task: null, chat: true })])).toBe(true);
    expect(waitsElsewhere([])).toBe(false);
  });

  it('T-365: openProjects и projectMenu не считают ожиданием слияние и выкладку ни в открытом, ни в другом проекте', () => {
    const sessions = [session('a', 'waiting'), session('b', 'waiting', undefined, { task: 'T-003' })];
    const holds = {
      tasks: new Map([
        ['T-002', { status: 'done' as const, merge: 'waiting' as const }],
        ['T-003', { status: 'done' as const, merge: 'none' as const }],
      ]),
      releases: new Map([['T-003', { task: 'T-003', status: 'running' as const, started: '', base: 'a', head: 'b' }]]),
    };
    const list = [away('c', SCI, 'waiting', undefined, { task_status: 'done', merge: 'waiting' })];
    const order = orderProjects([], QED, sessions, list);
    expect(openProjects(order, QED, sessions, list, undefined, holds)).toEqual([
      { root: QED.root, name: 'qed', live: 2, waiting: 0, current: true },
      { root: SCI, name: 'shop-api', live: 1, waiting: 0, current: false },
    ]);
    const menu = projectMenu(NO_PREFS, order, QED, sessions, list, [], undefined, holds);
    expect(menu.opened.map((p) => [p.name, p.live, p.waiting])).toEqual([
      ['qed', 2, 0],
      ['shop-api', 1, 0],
    ]);
  });
});

describe('«Ждут тебя» over every project', () => {
  it('another project’s rows name it first and carry its root; «нужен твой ответ» first, then the longest waiting', () => {
    const sessions = [session('a', 'waiting', '2026-10-24T10:00:00+03:00', { updated: '2026-10-24T10:10:00+03:00', last_ask: 'Тебе: берём кэш?' })];
    const list = [
      away('b', SCI, 'waiting', undefined, { updated: '2026-10-24T10:01:00+03:00', last_ask: 'Брать PDF или только аннотации?' }),
      away('c', FB2, 'needs_input', undefined, { task: null, chat: true, title: '', started: new Date(2026, 9, 24, 9, 30).toISOString(), updated: '2026-10-24T10:20:00+03:00' }),
      away('d', FB2, 'background'),
    ];
    const rows = waitingRows(sessions, (id) => (id === 'T-002' ? 'Кэш ответов API' : undefined), new Date(2026, 9, 24, 12, 0).getTime(), list);
    expect(rows.map((r) => [r.session, r.ref, r.ask, r.repo ?? null])).toEqual([
      ['c', 'photo-sorter · Чат 09:30', 'нужен твой ответ', FB2],
      ['b', 'shop-api · T-004 «Импорт статей»', 'Брать PDF или только аннотации?', SCI],
      ['a', 'T-002 «Кэш ответов API»', 'берём кэш?', null],
    ]);
    expect(waitingCount(sessions, list)).toBe(3);
    expect(waitingCount(sessions)).toBe(1);
  });
});

describe('«все проекты» in «Сессии» (T-112): the other projects’ sessions by project', () => {
  it('projects in the order of «Открытые», an unlisted one after them; sessions by start; ended and outside-QED ones left out', () => {
    const list = [
      away('s2', SCI, 'running', '2026-10-24T10:05:00+03:00', { task: 'T-007', title: 'Карта цитат' }),
      away('f1', FB2, 'waiting', '2026-10-24T09:00:00+03:00'),
      away('s1', 'c:/users/dev/SHOP-API', 'needs_input', '2026-10-24T10:00:00+03:00'),
      away('x1', 'C:\\Users\\dev\\notes', 'running'),
      away('s3', SCI, 'ended'),
      away('s4', SCI, 'running', undefined, { task: null }),
      away('f2', FB2, 'background', '2026-10-24T09:30:00+03:00', { task: null, chat: true, title: '' }),
    ];
    const groups = awayGroups([projectKey(FB2), projectKey(QED.root), projectKey(SCI)], list);
    expect(groups.map((g) => [g.name, g.sessions.map((s) => s.session_id)])).toEqual([
      ['photo-sorter', ['f1', 'f2']],
      ['shop-api', ['s1', 's2']],
      ['notes', ['x1']],
    ]);
    expect(awayGroups([], [])).toEqual([]);
  });
});

describe('«все проекты» in «Сессии» (T-113): the open project in its place, a switch moves no project', () => {
  const names = (order: readonly string[], root: string, list: AwaySession[]): string[] => {
    const groups = awayGroups(order, list).map((g) => g.name);
    const at = homeAt(order, root, awayGroups(order, list));
    return [...groups.slice(0, at), `[${root.split(/[\\/]/).pop()}]`, ...groups.slice(at)];
  };
  it('a session of another project opened: the same projects in the same order, only the tabs change hands', () => {
    const fb2 = away('f1', FB2, 'waiting', '2026-10-24T09:00:00+03:00');
    const sci = away('s1', SCI, 'running', '2026-10-24T11:00:00+03:00');
    const mine = session('q1', 'running', '2026-10-24T10:00:00+03:00');
    const order = orderProjects([], QED, [mine], [fb2, sci]);
    expect(names(order, QED.root, [fb2, sci])).toEqual(['photo-sorter', '[qed]', 'shop-api']);
    // the board goes to shop-api: its sessions are the board's own now, qed's are «away»
    const qedAway = away('q1', QED.root, 'running', '2026-10-24T10:00:00+03:00');
    const next = orderProjects(order, { root: SCI }, [session('s1', 'running', '2026-10-24T11:00:00+03:00')], [fb2, qedAway]);
    expect(next).toBe(order);
    expect(names(next, SCI, [fb2, qedAway])).toEqual(['photo-sorter', 'qed', '[shop-api]']);
    expect(names(next, FB2, [qedAway, sci])).toEqual(['[photo-sorter]', 'qed', 'shop-api']);
  });
  it('the open project without live sessions — last; a project not in «Открытые» yet goes after the open one', () => {
    const order = [projectKey(FB2), projectKey(SCI)];
    expect(homeAt(order, QED.root, [{ root: FB2 }, { root: SCI }])).toBe(2);
    expect(homeAt(order, 'c:/users/dev/PHOTO-SORTER', [{ root: SCI }])).toBe(0);
    expect(homeAt(order, SCI, [{ root: FB2 }, { root: 'C:\\Users\\dev\\notes' }])).toBe(1);
    expect(homeAt(order, null, [{ root: FB2 }])).toBe(1);
    expect(homeAt([], QED.root, [])).toBe(0);
  });
});

describe('T-076: pinned projects and own names in the project menu', () => {
  const OLD = 'C:\\Users\\dev\\old-blog';
  const repo = { root: QED.root, name: QED.name };

  it('a server older than T-076 or a broken value: nothing pinned, no names', () => {
    expect(prefsOf(undefined)).toBe(NO_PREFS);
    expect(prefsOf({ pinned: [SCI, 5, ''], names: { [SCI]: 'Карта', [FB2]: 7 } })).toEqual({ pinned: [SCI], names: { [SCI]: 'Карта' } });
  });

  it('the name: own (whatever the path’s spelling), else the folder’s', () => {
    const prefs = { pinned: [], names: { [SCI]: 'Карта статей' } };
    expect(projectName(prefs, 'c:/users/dev/SHOP-API/')).toBe('Карта статей');
    expect(projectName(prefs, FB2)).toBe('photo-sorter');
    expect(folderName('C:\\a\\b\\')).toBe('b');
    expect(folderName('/home/dev/qed')).toBe('qed');
  });

  it('three parts, a project in one only: pinned in the person’s order (live or not, counts kept), «Открытые» without them, «Недавние» without both', () => {
    const sessions = [session('s1', 'waiting')];
    const aw = [away('a1', SCI, 'running', '2026-10-24T09:00:00+03:00'), away('a2', FB2, 'waiting', '2026-10-24T09:30:00+03:00')];
    const order = orderProjects([], repo, sessions, aw);
    const prefs = { pinned: [OLD, FB2], names: { [FB2]: 'Переводчик' } };
    const m = projectMenu(prefs, order, repo, sessions, aw, [QED.root, OLD, SCI, FB2, 'C:\\Users\\dev\\notes']);
    expect(m.pinned.map((p) => [p.name, p.live, p.waiting, p.current, p.pinned, p.own])).toEqual([
      ['old-blog', 0, 0, false, true, ''],
      ['Переводчик', 1, 1, false, true, 'Переводчик'],
    ]);
    expect(m.pinned[1].folder).toBe('photo-sorter');
    expect(m.opened.map((p) => [p.name, p.current, p.pinned])).toEqual([
      ['shop-api', false, false],
      ['qed', true, false],
    ]);
    expect(m.recent.map((p) => p.name)).toEqual(['notes']);
    // the open project pinned: on top, marked as open
    const m2 = projectMenu({ pinned: [QED.root], names: {} }, order, repo, sessions, aw, []);
    expect(m2.pinned.map((p) => [p.name, p.current, p.live, p.waiting])).toEqual([['qed', true, 1, 1]]);
    expect(m2.opened.map((p) => p.name)).toEqual(['shop-api', 'photo-sorter']);
  });

  it('«Сессии» with «все проекты»: the pinned projects’ groups first in the person’s order, then «Открытые»', () => {
    const order = [projectKey(QED.root), projectKey(SCI), projectKey(FB2)];
    expect(withPins([], order)).toBe(order);
    const pinned = withPins([FB2], order);
    expect(pinned).toEqual([projectKey(FB2), projectKey(QED.root), projectKey(SCI)]);
    const groups = awayGroups(pinned, [away('a1', SCI, 'running'), away('a2', FB2, 'running')]);
    expect(groups.map((g) => g.name)).toEqual(['photo-sorter', 'shop-api']);
    expect(homeAt(pinned, QED.root, groups)).toBe(1);
  });

  it('a drag: the item put at its new place; nothing moved — the same list', () => {
    const l = ['a', 'b', 'c', 'd'];
    expect(moveItem(l, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(l, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveItem(l, 1, 9)).toEqual(['a', 'c', 'd', 'b']);
    expect(moveItem(l, 2, 2)).toBe(l);
  });

  it('a pin goes last, an unpin leaves the rest in order; past PINNED_MAX — no room', () => {
    expect(togglePin({ pinned: [SCI], names: {} }, FB2)).toEqual([SCI, FB2]);
    expect(togglePin({ pinned: [SCI, FB2, OLD], names: {} }, 'c:/users/dev/photo-sorter')).toEqual([SCI, OLD]);
    const full = { pinned: Array.from({ length: PINNED_MAX }, (_, i) => `C:\\p${i}`), names: {} };
    expect(togglePin(full, SCI)).toBeNull();
    expect(togglePin(full, 'C:\\p3')).toHaveLength(PINNED_MAX - 1);
  });

  it('what the menu shows before the server answers: the name cleaned as the server does, the folder’s name clears it', () => {
    expect(cleanProjectName('  Моя \n  доска ', SCI)).toBe('Моя доска');
    expect(cleanProjectName('shop-api', SCI)).toBe('');
    let p = applyPrefs(NO_PREFS, { pinned: [SCI, FB2, 'c:\\users\\dev\\SHOP-API'] });
    expect(p.pinned).toEqual([SCI, FB2]);
    p = applyPrefs(p, { name: { root: SCI, name: ' Карта ' } });
    expect(p.names).toEqual({ [SCI]: 'Карта' });
    expect(applyPrefs(p, { name: { root: SCI, name: null } }).names).toEqual({});
    expect(applyPrefs(p, { name: { root: SCI, name: 'shop-api' } }).names).toEqual({});
    expect(applyPrefs(p, {})).toEqual(p);
  });

  it('T-324: awayGroups orders sessions inside each away project by server sessionOrder with unmentioned last by started', () => {
    const a1 = away('a1', SCI, 'running', '2026-10-24T09:00:00Z');
    const a2 = away('a2', SCI, 'waiting', '2026-10-24T10:00:00Z');
    const a3 = away('a3', SCI, 'running', '2026-10-24T11:00:00Z');
    const groups = awayGroups([projectKey(SCI)], [a1, a2, a3], { [projectKey(SCI)]: ['a3', 'a1'] });
    expect(groups[0].sessions.map((s) => s.session_id)).toEqual(['a3', 'a1', 'a2']);
  });

  it('T-369: чаты без проекта (loose) не включают пустой проект в orderProjects и не меняют счётчики openProjects', () => {
    const loose = session('l1', 'waiting', '2026-10-24T08:00:00+03:00', { task: null, chat: true, loose: true });
    const b1 = away('b1', SCI, 'running', '2026-10-24T10:00:00+03:00');
    const q1 = session('q1', 'running', '2026-10-24T11:00:00+03:00');
    // empty open project with only a loose chat stays out of «Открытые» and stands last in «Сессии»
    const orderEmpty = orderProjects([], QED, [loose], [b1]);
    expect(orderEmpty).toEqual([projectKey(SCI)]);
    expect(homeAt(orderEmpty, QED.root, [{ root: SCI }])).toBe(1);
    // switching to SCI and back to empty QED never moves SCI or shifts order
    const orderInSci = orderProjects(orderEmpty, { root: SCI }, [session('b1', 'running', '2026-10-24T10:00:00+03:00'), loose], []);
    expect(orderInSci).toBe(orderEmpty);
    const orderBack = orderProjects(orderInSci, QED, [loose], [b1]);
    expect(orderBack).toBe(orderEmpty);
    // when QED does have an own session, loose chat neither pulls QED ahead of SCI nor inflates live/waiting counts
    const orderWithOwn = orderProjects([], QED, [loose, q1], [b1]);
    expect(orderWithOwn).toEqual([projectKey(SCI), projectKey(QED.root)]);
    expect(openProjects(orderWithOwn, QED, [loose, q1], [b1])).toEqual([
      { root: SCI, name: 'shop-api', live: 1, waiting: 0, current: false },
      { root: QED.root, name: 'qed', live: 1, waiting: 0, current: true },
    ]);
  });
});
