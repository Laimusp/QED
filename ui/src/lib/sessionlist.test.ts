/**
 * The list of «Сессии» (sessionlist.ts, T-180) and what a row shows (sessionstate.ts): the three orders, the project's
 * name always over its rows, the groups by state without empty ones, Ctrl+N by the tabs, «ждёт второе мнение» and its
 * words, the time in a state, the width as dragged.
 */
import { describe, expect, it } from 'vitest';
import type { AwaySession, SessionInfo, SessionState } from '@shared/api';
import {
  SESS_PANEL_W_DEFAULT,
  SESS_PANEL_W_MAX,
  SESS_PANEL_W_MIN,
  SESS_W_DEFAULT,
  SESS_W_MAX,
  SESS_W_MIN,
  clampSessListWidth,
  clampSessPanelWidth,
  groupOf,
  movableRow,
  moveWaitText,
  parseSessionsOrder,
  sessionBlocks,
  startSessListWidth,
  startSessPanelWidth,
  type SessionListInput,
} from './sessionlist';
import { ageText, callsPerson, shownLabel, shownSince, shownState, taskHoldOf } from './sessionstate';

const LIVE: readonly SessionState[] = ['starting', 'running', 'waiting', 'background', 'limit', 'needs_input'];
const s = (id: string, state: SessionState, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: `T-${id.slice(1).padStart(3, '0')}`,
  state,
  started: '2026-11-03T20:00:00.000Z',
  updated: '2026-11-03T20:00:00.000Z',
  cwd: 'C:\\qed',
  cols: 120,
  rows: 30,
  worktree: false,
  ...extra,
});
const away = (id: string, state: SessionState, repo: string, extra: Partial<AwaySession> = {}): AwaySession => ({
  ...s(id, state),
  repo,
  repo_name: repo.split('\\').pop()!,
  title: `Задача ${id}`,
  ...extra,
});
function input(o: Partial<SessionListInput> & { list?: SessionInfo[] } = {}): SessionListInput {
  const list = o.list ?? [s('s1', 'running'), s('s2', 'waiting'), s('s3', 'ended'), s('s4', 'background')];
  return {
    order: 'project',
    all: false,
    tabs: list.map((x) => x.session_id),
    sessions: new Map(list.map((x) => [x.session_id, x])),
    tasks: new Map([
      ['T-001', { title: 'Первая', kind: 'analysis' as const }],
      ['T-002', { title: 'Вторая' }],
    ]),
    away: [],
    projects: [],
    repo: { root: 'C:\\qed', name: 'qed' },
    isLive: (x) => LIVE.includes(x.state),
    ...o,
  };
}

describe('sessionBlocks', () => {
  it('по проектам: имя открытого проекта над его вкладками и без «все проекты»; вкладки в своём порядке, Ctrl+N по ним', () => {
    const l = sessionBlocks(input());
    expect(l.blocks.map((b) => b.head)).toEqual(['qed']);
    expect(l.blocks[0].rows.map((r) => [r.id, r.tab])).toEqual([
      ['s1', 0],
      ['s2', 1],
      ['s3', 2],
      ['s4', 3],
    ]);
    expect(l.blocks[0].rows[0]).toMatchObject({ title: 'Первая', analysis: true, shown: 'running' });
    expect(l.blocks[0].rows[1]).toMatchObject({ title: 'Вторая', analysis: false, shown: 'waiting' });
    expect(l.blocks[0].rows[2].shown).toBe('ended');
    expect(l.blocks[0].rows[3]).toMatchObject({ shown: 'background' });
    expect(l.named).toBe(false);
  });

  it('по проектам с «все проекты»: проекты в порядке «Открытых», открытый на своём месте', () => {
    const l = sessionBlocks(input({ all: true, projects: ['c:\\a', 'c:\\qed', 'c:\\b'], away: [away('s7', 'running', 'C:\\b'), away('s8', 'waiting', 'C:\\a')] }));
    expect(l.blocks.map((b) => b.head)).toEqual(['a', 'qed', 'b']);
    expect(l.blocks[0].rows[0]).toMatchObject({ id: 's8', tab: null, project: 'a' });
  });

  it('по состоянию: «Ждут тебя», «Работают», «Стоят» — пустых нет, у каждой число', () => {
    const l = sessionBlocks(input({ order: 'state' }));
    expect(l.blocks.map((b) => [b.head, b.count, b.rows.map((r) => r.id)])).toEqual([
      ['Ждут тебя', 1, ['s2']],
      ['Работают', 2, ['s1', 's4']],
      ['Стоят', 1, ['s3']],
    ]);
    const quiet = sessionBlocks(input({ order: 'state', list: [s('s1', 'running'), s('s2', 'background')] }));
    expect(quiet.blocks.map((b) => b.head)).toEqual(['Работают']);
  });

  it('по состоянию и без групп с другими проектами: строка называет проект; без групп — одна череда без заголовка', () => {
    const o = { all: true, projects: ['c:\\qed', 'c:\\b'], away: [away('s7', 'needs_input', 'C:\\b')] };
    const st = sessionBlocks(input({ ...o, order: 'state' }));
    expect(st.named).toBe(true);
    expect(st.blocks[0].rows.map((r) => r.id)).toEqual(['s2', 's7']);
    const flat = sessionBlocks(input({ ...o, order: 'flat' }));
    expect(flat.blocks.map((b) => b.head)).toEqual([null]);
    expect(flat.blocks[0].rows.map((r) => r.id)).toEqual(['s1', 's2', 's3', 's4', 's7']);
  });

  it('пусто: по проектам остаётся цель переноса, по состоянию и без групп — ни одного блока', () => {
    expect(sessionBlocks(input({ list: [] })).blocks).toEqual([expect.objectContaining({ home: true, head: 'qed', rows: [] })]);
    expect(sessionBlocks(input({ list: [], order: 'state' })).blocks).toEqual([]);
    expect(sessionBlocks(input({ all: true, list: [], order: 'flat' })).blocks).toEqual([]);
    expect(sessionBlocks(input({ all: true, list: [] })).blocks).toEqual([expect.objectContaining({ home: true, drop: expect.any(String), rows: [] })]);
  });

  it('сессия другого проекта: вид задачи — свой, из сессии', () => {
    const l = sessionBlocks(input({ all: true, away: [away('s9', 'background', 'C:\\b', { kind: 'analysis' })] }));
    const r = l.blocks.flatMap((b) => b.rows).find((x) => x.id === 's9');
    expect(r).toMatchObject({ analysis: true, shown: 'background' });
  });

  it('группа по показанному состоянию: спит у лимита и кончился лимит — «Стоят»; слияние и выкладка — «Работают»', () => {
    expect(groupOf('limit')).toBe('still');
    expect(groupOf('starting')).toBe('work');
    expect(groupOf('merge')).toBe('work');
    expect(groupOf('release')).toBe('work');
    expect(groupOf('needs_input')).toBe('calls');
    expect(groupOf(null)).toBe('still');
  });

  it('T-365: ожидание слияния и выкладка идут в «Работают» (и для чужих проектов), препятствия и вопросы — в «Ждут тебя»', () => {
    const list = [
      s('s1', 'waiting'),
      s('s2', 'waiting'),
      s('s3', 'waiting', { last_ask: 'Тебе: оставить флаг?' }),
      s('s4', 'waiting'),
    ];
    const awayMerge = away('s9', 'waiting', 'C:\\b', { task_status: 'done', merge: 'waiting' });
    const awayRel = away('s8', 'waiting', 'C:\\b', { task_status: 'done', release: { task: 'T-008', status: 'running', started: '2026-12-23T14:05:00Z', base: 'a', head: 'b' } });
    const l = sessionBlocks(
      input({
        order: 'state',
        all: true,
        list,
        tasks: new Map([
          ['T-001', { title: 'Очередь слияния', status: 'done', merge: 'waiting' }],
          ['T-002', { title: 'Выкладка', status: 'done', merge: 'none' }],
          ['T-003', { title: 'Вопрос в очереди', status: 'done', merge: 'waiting' }],
          ['T-004', { title: 'Грязное дерево', status: 'done', merge: 'waiting' }],
        ]),
        mergeWaits: new Map([['T-004', { task: 'T-004', reason: 'dirty', message: 'незакоммиченные изменения' }]]),
        releases: new Map([['T-002', { task: 'T-002', status: 'running', started: '2026-12-23T14:04:00Z', base: 'a', head: 'b' }]]),
        away: [awayMerge, awayRel],
        projects: ['c:\\qed', 'c:\\b'],
      }),
    );
    expect(l.blocks.map((b) => [b.head, b.rows.map((r) => [r.id, r.shown])])).toEqual([
      [
        'Ждут тебя',
        [
          ['s3', 'waiting'],
          ['s4', 'waiting'],
        ],
      ],
      [
        'Работают',
        [
          ['s1', 'merge'],
          ['s2', 'release'],
          ['s9', 'merge'],
          ['s8', 'release'],
        ],
      ],
    ]);
  });
});

describe('чаты без проекта (T-200)', () => {
  const chat = (id: string, state: SessionState, extra: Partial<SessionInfo> = {}) => s(id, state, { task: null, chat: true, ...extra });
  const list = [s('s1', 'running'), chat('s5', 'waiting', { loose: true }), chat('s6', 'waiting'), chat('s7', 'ended', { loose: true })];

  it('по проектам: ниже всех проектов под «Без проекта», вкладки держат свои номера; чат проекта — в проекте', () => {
    const l = sessionBlocks(input({ list, all: true, projects: ['c:\\qed', 'c:\\b'], away: [away('s8', 'running', 'C:\\b')] }));
    expect(l.blocks.map((b) => b.head)).toEqual(['qed', 'b', 'Без проекта']);
    expect(l.blocks[0].rows.map((r) => [r.id, r.tab])).toEqual([
      ['s1', 0],
      ['s6', 2],
    ]);
    expect(l.blocks[2].rows.map((r) => [r.id, r.tab, r.loose, r.project])).toEqual([
      ['s5', 1, true, 'без проекта'],
      ['s7', 3, true, 'без проекта'],
    ]);
  });

  it('куда бросить: блок проекта — его папка, «Без проекта» — null; по состоянию и без групп — некуда', () => {
    const l = sessionBlocks(input({ list, all: true, projects: ['c:\\qed', 'c:\\b'], away: [away('s8', 'running', 'C:\\b')] }));
    expect(l.blocks.map((b) => b.drop)).toEqual(['C:\\qed', 'C:\\b', null]);
    expect(sessionBlocks(input({ list, order: 'state' })).blocks.every((b) => b.drop === undefined)).toBe(true);
    expect(sessionBlocks(input({ list, order: 'flat' })).blocks.every((b) => b.drop === undefined)).toBe(true);
  });

  it('«Без проекта» без чатов — только пока тянут чат проекта: туда его можно бросить', () => {
    const own = [s('s1', 'running'), chat('s6', 'waiting')];
    expect(sessionBlocks(input({ list: own })).blocks.map((b) => b.head)).toEqual(['qed']);
    const l = sessionBlocks(input({ list: own, looseDrop: true }));
    expect(l.blocks.map((b) => [b.head, b.drop, b.rows.length])).toEqual([
      ['qed', 'C:\\qed', 2],
      ['Без проекта', null, 0],
    ]);
  });

  it('по состоянию: чат без проекта — в своей группе после чатов проектов, а вторая строка у всех называет проект', () => {
    const l = sessionBlocks(input({ list, order: 'state' }));
    expect(l.named).toBe(true);
    expect(l.blocks[0].rows.map((r) => [r.id, r.project])).toEqual([
      ['s6', 'qed'],
      ['s5', 'без проекта'],
    ]);
  });

  it('тянуть можно только чат: у сессии задачи — нет', () => {
    const rows = sessionBlocks(input({ list })).blocks.flatMap((b) => b.rows);
    expect(rows.filter(movableRow).map((r) => r.id)).toEqual(['s6', 's5', 's7']);
  });
});

describe('перенос ждёт ответа Claude (T-205)', () => {
  const chat = (id: string, state: SessionState, extra: Partial<SessionInfo> = {}) => s(id, state, { task: null, chat: true, ...extra });
  const rowOf = (l: ReturnType<typeof sessionBlocks>, id: string) => {
    const b = l.blocks.find((x) => x.rows.some((r) => r.id === id))!;
    return { head: b.head, row: b.rows.find((r) => r.id === id)! };
  };

  it('по проектам: строка сразу в новом месте — в проекте или под «Без проекта», даже первой там; вкладка держит номер', () => {
    const into = sessionBlocks(input({ list: [s('s1', 'running'), chat('s5', 'running', { loose: true, move: { to: 'C:\\qed', name: 'qed' } })] }));
    expect(into.blocks.map((b) => b.head)).toEqual(['qed']);
    expect(rowOf(into, 's5')).toMatchObject({ head: 'qed', row: { tab: 1, loose: true, move: { name: 'qed', loose: false, shown: true } } });
    expect(moveWaitText(rowOf(into, 's5').row.move!)).toBe('перенесётся, когда Claude ответит');
    const out = sessionBlocks(input({ list: [s('s1', 'running'), chat('s6', 'needs_input', { move: { to: null, name: 'без проекта' } })] }));
    expect(out.blocks.map((b) => b.head)).toEqual(['qed', 'Без проекта']);
    expect(rowOf(out, 's6')).toMatchObject({ head: 'Без проекта', row: { move: { loose: true, shown: true } } });
  });

  it('в другой проект: при «все проекты» — в его блоке; без них или по состоянию — на месте и называет, куда', () => {
    const list = [chat('s6', 'running', { move: { to: 'C:\\b', name: 'b' } })];
    const all = sessionBlocks(input({ list, all: true, projects: ['c:\\qed', 'c:\\b'], away: [away('s8', 'running', 'C:\\b')] }));
    expect(rowOf(all, 's6').head).toBe('b');
    const off = sessionBlocks(input({ list }));
    expect(rowOf(off, 's6')).toMatchObject({ head: 'qed', row: { move: { shown: false } } });
    expect(moveWaitText(rowOf(off, 's6').row.move!)).toBe('перенесётся в b, когда Claude ответит');
    const st = sessionBlocks(input({ list: [chat('s6', 'running', { move: { to: null, name: 'без проекта' } })], order: 'state' }));
    expect(moveWaitText(rowOf(st, 's6').row.move!)).toBe('станет чатом без проекта, когда Claude ответит');
  });

  it('закончившийся чат с отметкой — на своём месте и без неё', () => {
    const l = sessionBlocks(input({ list: [chat('s7', 'ended', { loose: true, move: { to: 'C:\\qed', name: 'qed' } })] }));
    expect(rowOf(l, 's7')).toMatchObject({ head: 'Без проекта' });
    expect(rowOf(l, 's7').row.move).toBeUndefined();
  });
});

describe('серверный порядок строк (T-324)', () => {
  const chat = (id: string, state: SessionState, extra: Partial<SessionInfo> = {}) => s(id, state, { task: null, chat: true, ...extra });

  it('действует во всех режимах («по проектам», «по состоянию», «без групп») и для чужих проектов + отложенного переноса', () => {
    const list = [
      s('s1', 'running', { started: '2026-11-03T18:00:00Z' }),
      chat('s2', 'waiting', { started: '2026-11-03T19:00:00Z' }),
      chat('l1', 'waiting', { loose: true, started: '2026-11-03T18:00:00Z' }),
      chat('l2', 'running', { loose: true, started: '2026-11-03T19:00:00Z', move: { to: 'C:\\qed', name: 'qed' } }),
      chat('l3', 'waiting', { loose: true, started: '2026-11-03T20:00:00Z' }),
    ];
    const awayList = [
      away('b1', 'running', 'C:\\b', { started: '2026-11-03T18:00:00Z' }),
      away('b2', 'waiting', 'C:\\b', { started: '2026-11-03T19:00:00Z' }),
    ];
    const sessionOrder = {
      'c:\\qed': ['s2', 'l2', 's1'],
      'c:\\b': ['b2', 'b1'],
      loose: ['l3', 'l1'],
    };

    const byProj = sessionBlocks(input({ list, all: true, projects: ['c:\\qed', 'c:\\b'], away: awayList, sessionOrder }));
    expect(byProj.blocks.map((b) => [b.head, b.rows.map((r) => r.id)])).toEqual([
      ['qed', ['s2', 'l2', 's1']],
      ['b', ['b2', 'b1']],
      ['Без проекта', ['l3', 'l1']],
    ]);

    const byState = sessionBlocks(input({ list, all: true, order: 'state', projects: ['c:\\qed', 'c:\\b'], away: awayList, sessionOrder }));
    expect(byState.blocks.find((b) => b.head === 'Ждут тебя')?.rows.map((r) => r.id)).toEqual(['s2', 'b2', 'l3', 'l1']);

    const flat = sessionBlocks(input({ list, all: true, order: 'flat', projects: ['c:\\qed', 'c:\\b'], away: awayList, sessionOrder }));
    expect(flat.blocks[0].rows.map((r) => r.id)).toEqual(['s2', 's1', 'b2', 'b1', 'l3', 'l1', 'l2']);
  });

  it('T-369: ключи блоков проектов стабильны при смене открытого проекта (home ↔ away)', () => {
    const aSess = s('a1', 'running');
    const bSess = s('b1', 'waiting', { cwd: 'C:\\b' });
    const projects = ['c:\\qed', 'c:\\b'];
    const inA = sessionBlocks(input({ all: true, list: [aSess], projects, away: [away('b1', 'waiting', 'C:\\b')] }));
    const inB = sessionBlocks(
      input({
        all: true,
        repo: { root: 'C:\\b', name: 'b' },
        list: [bSess],
        projects,
        away: [away('a1', 'running', 'C:\\qed')],
      }),
    );
    expect(inA.blocks.map((b) => b.key)).toEqual(['proj:c:\\qed', 'proj:c:\\b']);
    expect(inB.blocks.map((b) => b.key)).toEqual(inA.blocks.map((b) => b.key));
  });
});

describe('состояние показа (sessionstate)', () => {
  it('спит у лимита и живые состояния: callsPerson зовёт только на waiting / needs_input', () => {
    expect(shownState(s('s4', 'background'))).toBe('background');
    expect(callsPerson(s('s4', 'background'))).toBe(false);
    expect(shownState(s('s4', 'waiting', { last_ask: 'Тебе: брать А?' }))).toBe('waiting');
    expect(callsPerson(s('s4', 'waiting', { last_ask: 'Тебе: брать А?' }))).toBe(true);
    expect(callsPerson(s('s4', 'needs_input'))).toBe(true);
    // asleep at the limit — the limit's
    expect(shownState(s('s1', 'running', { asleep: '2026-11-03T22:00:00Z' }))).toBe('limit');
  });

  it('время в состоянии: с отметки сервера, иначе с последнего события', () => {
    const at = (iso: string) => Date.parse(iso);
    expect(shownSince(s('s1', 'running', { state_since: '2026-11-03T19:00:00.000Z', updated: '2026-11-03T20:00:00.000Z' }), 'running')).toBe(at('2026-11-03T19:00:00.000Z'));
    expect(shownSince(s('s1', 'running'), 'running')).toBe(at('2026-11-03T20:00:00.000Z'));
    expect(shownSince(s('s3', 'ended', { ended: '2026-11-03T21:00:00.000Z' }), 'ended')).toBe(at('2026-11-03T21:00:00.000Z'));
    expect([ageText(30_000), ageText(3 * 60_000), ageText(2 * 3600_000 + 59 * 60_000), ageText(50 * 3600_000)]).toEqual(['сейчас', '3 мин', '2 ч', '2 дн']);
  });
  it('«ждёт слияния» и «идёт выкладка» (T-365): подпись, время, приоритет выкладки и возврат зова при вопросе/препятствии', () => {
    const mergeHold = { task: { status: 'done' as const, merge: 'waiting' as const } };
    const relHold = { task: { status: 'done' as const, merge: 'none' as const }, release: { task: 'T-001', status: 'running' as const, started: '2026-11-03T20:07:00.000Z', base: 'a', head: 'b' } };
    const blockedHold = { ...mergeHold, mergeWait: { task: 'T-001', reason: 'dirty', message: 'есть правки' } };
    const w = s('s1', 'waiting', { state_since: '2026-11-03T20:02:00.000Z' });

    expect(shownState(w, mergeHold)).toBe('merge');
    expect(callsPerson(w, mergeHold)).toBe(false);
    expect(shownLabel(w, mergeHold)).toBe('ждёт слияния');

    expect(shownState(w, relHold)).toBe('release');
    expect(callsPerson(w, relHold)).toBe(false);
    expect(shownLabel(w, relHold)).toBe('идёт выкладка');
    expect(shownSince(w, 'release', relHold)).toBe(Date.parse('2026-11-03T20:07:00.000Z'));

    // release takes precedence when both arrive out of order
    expect(shownState(w, { ...mergeHold, release: relHold.release })).toBe('release');
    // obstacle or real ask restores waiting & call
    expect(shownState(w, blockedHold)).toBe('waiting');
    expect(callsPerson(w, blockedHold)).toBe(true);
    expect(shownState(s('s1', 'waiting', { last_ask: 'Тебе: откатить?' }), mergeHold)).toBe('waiting');
    expect(callsPerson(s('s1', 'needs_input'), mergeHold)).toBe(true);
    // away session constructs its own hold without open-project maps
    const a = away('s9', 'waiting', 'C:\\b', { task_status: 'done', merge: 'waiting' });
    expect(taskHoldOf(a)).toEqual({ task: { status: 'done', merge: 'waiting' }, mergeWait: undefined, release: undefined });
  });

  it('T-378: активное слияние, фоновый/синхронный qed done, зелёная галочка финала, подписи починки и таймер фазы', () => {
    const doneMerged = { status: 'done' as const, merge: 'none' as const };
    const bgClosing = s('s1', 'background', { background_kinds: ['shell'], closing: 'bg', state_since: '2026-11-03T20:01:00.000Z' });
    const runClosing = s('s1', 'running', { agent: 'antigravity', closing: 'turn', state_since: '2026-11-03T20:01:00.000Z' });
    const waitClosing = s('s1', 'waiting', { closing: 'turn', state_since: '2026-11-03T20:01:00.000Z' });

    // Background and synchronous merging → `merging` («идёт слияние») + phase age reset
    const activeMergeHold = { task: { status: 'done' as const, merge: 'waiting' as const }, merging: true, mergeStarted: '2026-11-03T20:06:00.000Z' };
    expect(shownState(bgClosing, activeMergeHold)).toBe('merging');
    expect(shownLabel(bgClosing, activeMergeHold)).toBe('идёт слияние');
    expect(shownState(runClosing, activeMergeHold)).toBe('merging');
    expect(shownLabel(runClosing, activeMergeHold)).toBe('идёт слияние');
    expect(shownSince(bgClosing, 'merging', activeMergeHold)).toBe(Date.parse('2026-11-03T20:06:00.000Z'));
    expect(callsPerson(waitClosing, activeMergeHold)).toBe(false);
    expect(groupOf('merging')).toBe('work');

    // Background qed done before merging.json arrives still shows «идёт слияние», NOT «ждёт фоновую команду»
    expect(shownState(bgClosing, { task: { status: 'doing', merge: 'none' } })).toBe('merging');
    expect(shownLabel(bgClosing, { task: { status: 'doing', merge: 'none' } })).toBe('идёт слияние');

    // Release during background / synchronous running overrides both
    const relRun = { task: doneMerged, release: { task: 'T-001', status: 'running' as const, started: '2026-11-03T20:08:00.000Z', base: 'a', head: 'b' } };
    expect(shownState(bgClosing, relRun)).toBe('release');
    expect(shownLabel(bgClosing, relRun)).toBe('идёт выкладка');
    expect(shownState(runClosing, relRun)).toBe('release');
    expect(shownLabel(runClosing, relRun)).toBe('идёт выкладка');

    // Final pre-close checkmark (`released` / `closed`), resets age to release.ended, no call, stays in `work`
    const relOk = { task: doneMerged, release: { task: 'T-001', status: 'ok' as const, started: '2026-11-03T20:08:00.000Z', ended: '2026-11-03T20:09:30.000Z', base: 'a', head: 'b' } };
    expect(shownState(waitClosing, relOk)).toBe('released');
    expect(shownLabel(waitClosing, relOk)).toBe('выкладка завершена');
    expect(callsPerson(waitClosing, relOk)).toBe(false);
    expect(shownSince(waitClosing, 'released', relOk)).toBe(Date.parse('2026-11-03T20:09:30.000Z'));
    expect(groupOf('released')).toBe('work');

    const relSkipped = { task: doneMerged, release: { task: 'T-001', status: 'skipped' as const, started: '2026-11-03T20:08:00.000Z', ended: '2026-11-03T20:08:05.000Z', base: 'a', head: 'b' } };
    expect(shownState(waitClosing, relSkipped)).toBe('closed');
    expect(shownLabel(waitClosing, relSkipped)).toBe('задача закрыта');
    expect(callsPerson(waitClosing, relSkipped)).toBe(false);
    expect(groupOf('closed')).toBe('work');

    // Manually opened session on already-closed task (no `closing`) still calls as before
    expect(shownState(s('s2', 'waiting'), relOk)).toBe('waiting');
    expect(callsPerson(s('s2', 'waiting'), relOk)).toBe(true);

    // Repair labels during active `running`
    const runAgy = s('s3', 'running', { agent: 'antigravity' });
    expect(shownState(runAgy, { task: { status: 'done', merge: 'conflict' } })).toBe('running');
    expect(shownLabel(runAgy, { task: { status: 'done', merge: 'conflict' } })).toBe('чинит конфликт');
    expect(shownLabel(runAgy, { task: { status: 'done', merge: 'failed' } })).toBe('чинит проверку слияния');
    expect(shownLabel(runAgy, { task: doneMerged, release: { task: 'T-001', status: 'failed', started: '', base: 'a', head: 'b' } })).toBe('чинит выкладку');

    // Away session carries active merge, merging_since, release_mode and failed release
    const awayMerging = away('s10', 'background', 'C:\\b', {
      closing: 'bg',
      task_status: 'done',
      merge: 'waiting',
      merging: true,
      merging_since: '2026-11-03T20:06:00.000Z',
      release_mode: 'command',
    });
    expect(taskHoldOf(awayMerging)).toEqual({
      task: { status: 'done', merge: 'waiting' },
      mergeWait: undefined,
      release: undefined,
      merging: true,
      mergeStarted: '2026-11-03T20:06:00.000Z',
      releaseMode: 'command',
    });
    expect(shownState(awayMerging, taskHoldOf(awayMerging))).toBe('merging');
  });
});

describe('порядок и ширина списка', () => {
  it('порядок из браузера: знакомый — он, остальное — по проектам', () => {
    expect(parseSessionsOrder('state')).toBe('state');
    expect(parseSessionsOrder('flat')).toBe('flat');
    expect(parseSessionsOrder('project')).toBe('project');
    expect(parseSessionsOrder(null)).toBe('project');
    expect(parseSessionsOrder('время')).toBe('project');
  });

  it('ширина: 240…520, по умолчанию 300; узкое окно оставляет сессии и панели задачи их место', () => {
    expect(startSessListWidth(null)).toBe(SESS_W_DEFAULT);
    expect(startSessListWidth('410')).toBe(410);
    expect(startSessListWidth('9000')).toBe(SESS_W_DEFAULT);
    expect(startSessListWidth('abc')).toBe(SESS_W_DEFAULT);
    expect(clampSessListWidth(100, 2560)).toBe(SESS_W_MIN);
    expect(clampSessListWidth(900, 2560)).toBe(SESS_W_MAX);
    expect(clampSessListWidth(520, 1440)).toBe(480);
    expect(clampSessListWidth(520, 1920)).toBe(SESS_W_MAX);
    expect(clampSessListWidth(300, 1100)).toBe(SESS_W_MIN);
  });

  it('ширина правой колонки: 200…520, по умолчанию 400; узкое окно оставляет место списку и сессии', () => {
    expect(startSessPanelWidth(null)).toBe(SESS_PANEL_W_DEFAULT);
    expect(startSessPanelWidth('220')).toBe(220);
    expect(startSessPanelWidth('100')).toBe(SESS_PANEL_W_DEFAULT);
    expect(startSessPanelWidth('900')).toBe(SESS_PANEL_W_DEFAULT);
    expect(startSessPanelWidth('abc')).toBe(SESS_PANEL_W_DEFAULT);
    expect(clampSessPanelWidth(100, 1920, 300)).toBe(SESS_PANEL_W_MIN);
    expect(clampSessPanelWidth(900, 1920, 300)).toBe(SESS_PANEL_W_MAX);
    expect(clampSessPanelWidth(520, 1280, 300)).toBe(420);
    expect(clampSessPanelWidth(520, 1440, 480)).toBe(400);
    expect(clampSessPanelWidth(520, 1440, 300)).toBe(SESS_PANEL_W_MAX);
    expect(clampSessPanelWidth(400, 1100, 300)).toBe(300);
    // below 1100 px the panel floats over the session, keeping its saved width up to the window edge
    expect(clampSessPanelWidth(400, 1000, 300)).toBe(400);
    expect(clampSessPanelWidth(200, 1000, 300)).toBe(SESS_PANEL_W_MIN);
  });
});
