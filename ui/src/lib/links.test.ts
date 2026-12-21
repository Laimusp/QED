import { describe, expect, it } from 'vitest';
import type { RecordSummary, Task } from '@shared/api';
import { legacyLinks, linkGroups, liveConflicts, recordRelations, standingOn } from './links';

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: `Задача ${id}`,
    status: 'backlog',
    created: '2026-10-21T10:00:00+03:00',
    updated: '2026-10-21T10:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nтекст\n\n## Связи\n\n## Заметки\n',
    path: '',
    ...over,
  };
}

const kinds = (g: ReturnType<typeof linkGroups>) => g.map((x) => [x.kind, x.rows.map((r) => r.id)]);

describe('linkGroups', () => {
  it('one row per task: parent + depends_on of the same id → «зависит от», with the other kind kept', () => {
    const t = task('T-003', { parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], link_reasons: { 'T-002': 'общий кэш → сначала он', 'T-001': 'то же хранилище' } });
    const g = linkGroups(t, [task('T-001'), task('T-002'), t]);
    expect(kinds(g)).toEqual([
      ['depends_on', ['T-002']],
      ['related', ['T-001']],
    ]);
    expect(g[0].rows[0]).toMatchObject({ kinds: ['depends_on', 'parent'], reason: 'общий кэш → сначала он', closed: false });
  });

  it('conflicts first; reverse links carry the other card reason', () => {
    const t = task('T-002', { link_reasons: {}, link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти' }] });
    const blocker = task('T-005', { depends_on: ['T-002'], link_reasons: { 'T-002': 'логировать нечего без кэша' } });
    const child = task('T-006', { parent: 'T-002', link_reasons: { 'T-002': 'часть кэша' } });
    const rel = task('T-007', { related: ['T-002'], link_reasons: { 'T-002': 'те же ключи' } });
    const g = linkGroups(t, [t, blocker, child, rel]);
    expect(kinds(g)).toEqual([
      ['conflict', ['D-2026-10-18-T002']],
      ['blocks', ['T-005']],
      ['child', ['T-006']],
      ['related', ['T-007']],
    ]);
    expect(g.map((x) => x.rows[0].reason)).toEqual(['кэш в памяти', 'логировать нечего без кэша', 'часть кэша', 'те же ключи']);
  });

  it('closed dependency is marked; a done task does not count as blocked', () => {
    const t = task('T-002', { depends_on: ['T-001'] });
    const done = task('T-001', { status: 'done' });
    const finished = task('T-009', { status: 'done', depends_on: ['T-002'] });
    const g = linkGroups(t, [t, done, finished]);
    expect(kinds(g)).toEqual([['depends_on', ['T-001']]]);
    expect(g[0].rows[0].closed).toBe(true);
  });

  it('related both ways is listed once; self-links and missing tasks are kept as ids', () => {
    const t = task('T-002', { related: ['T-003', 'T-002', 'T-404'] });
    const other = task('T-003', { related: ['T-002'], link_reasons: { 'T-002': 'общий файл' } });
    const g = linkGroups(t, [t, other]);
    expect(kinds(g)).toEqual([['related', ['T-003', 'T-404']]]);
    expect(g[0].rows[0].reason).toBe('общий файл');
  });

  it('cards linked before link_reasons: reasons and conflicts from the old English lines', () => {
    const body = '## Задача\nx\n\n## Связи\n- parent T-002 — сбрасывает кэш\n- depends_on T-002 — сбрасывает кэш\n- related T-001 — то же хранилище\n- конфликт с D-2026-10-18-T002 — кэш в памяти\n\n## Заметки\n';
    expect(legacyLinks(body)).toEqual({
      reasons: { 'T-002': 'сбрасывает кэш', 'T-001': 'то же хранилище' },
      conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти' }],
    });
    const t = task('T-003', { parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], body });
    const g = linkGroups(t, [t, task('T-001'), task('T-002')]);
    expect(kinds(g)).toEqual([
      ['conflict', ['D-2026-10-18-T002']],
      ['depends_on', ['T-002']],
      ['related', ['T-001']],
    ]);
    expect(g[1].rows[0].reason).toBe('сбрасывает кэш');
  });

  it('«Опирается на» right after the conflicts, before «Зависит от»: one row per record, in card order, with its reason', () => {
    const t = task('T-007', {
      depends_on: ['T-002'],
      link_reasons: { 'T-002': 'общий кэш → сначала он' },
      link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти' }],
      builds_on: [
        { decision: 'D-2026-10-19-T004', reason: 'выбрали Map с TTL → сброс по ключу' },
        { decision: 'D-2026-10-12-T000', reason: '', manual: true },
      ],
    });
    const g = linkGroups(t, [t, task('T-002')]);
    expect(kinds(g)).toEqual([
      ['conflict', ['D-2026-10-18-T002']],
      ['builds_on', ['D-2026-10-19-T004', 'D-2026-10-12-T000']],
      ['depends_on', ['T-002']],
    ]);
    expect(g[1].rows).toEqual([
      { id: 'D-2026-10-19-T004', kinds: ['builds_on'], reason: 'выбрали Map с TTL → сброс по ключу', closed: false },
      { id: 'D-2026-10-12-T000', kinds: ['builds_on'], reason: '', closed: false },
    ]);
  });

  it('a record both contradicted and built on is listed once, under the conflict, keeping builds_on in its kinds', () => {
    const t = task('T-007', {
      link_reasons: {},
      link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: '' }],
      builds_on: [
        { decision: 'D-2026-10-18-T002', reason: 'тот же ключ кэша' },
        { decision: 'D-2026-10-19-T004', reason: 'разбор кэша' },
      ],
    });
    const g = linkGroups(t, [t]);
    expect(kinds(g)).toEqual([
      ['conflict', ['D-2026-10-18-T002']],
      ['builds_on', ['D-2026-10-19-T004']],
    ]);
    // the conflict had no reason of its own: the builds_on one fills it
    expect(g[0].rows[0]).toMatchObject({ kinds: ['conflict', 'builds_on'], reason: 'тот же ключ кэша' });
  });

  it('only «Опирается на»: a task without other links still gets the group; an empty list — none', () => {
    const t = task('T-008', { builds_on: [{ decision: 'D-2026-10-19-T004', reason: 'разбор кэша' }] });
    expect(kinds(linkGroups(t, [t]))).toEqual([['builds_on', ['D-2026-10-19-T004']]]);
    expect(linkGroups(task('T-009', { builds_on: [] }), [])).toEqual([]);
  });

  it('no links → no groups; new-format «Связи» text is not read as legacy', () => {
    const t = task('T-002', { body: '## Задача\nx\n\n## Связи\n- связей нет\n' });
    expect(linkGroups(t, [t])).toEqual([]);
    expect(legacyLinks('## Связи\n- входит в T-002 «Кэш» — общий кэш\n')).toEqual({ reasons: {}, conflicts: [] });
  });
});

describe('conflicts by what the disputed point stands on (T-177)', () => {
  const rec = (id: string, task: string, over: Partial<RecordSummary> = {}): RecordSummary => ({
    id,
    task,
    date: id.slice(2, 12),
    title: `Запись ${id}`,
    class: 1,
    status: 'accepted',
    reusable: false,
    human_reviewed: false,
    stale: false,
    files: [],
    tags: [],
    summary: '',
    analysis: null,
    supersedes: [],
    revises: [],
    built_on: [],
    ...over,
  });
  const fact = { decision: 'D-2026-10-26-T079', reason: 'один Esc → тут два', point: 'два Esc открывают откат', basis: 'fact' as const, source: 'проверено вживую' };
  const taste = { decision: 'D-2026-10-22-T009', reason: 'лимиты справа → в шапку', point: 'лимиты справа', basis: 'taste' as const };
  const old = { decision: 'D-2026-10-24-T037', reason: 'плашки → список' };

  it('a conflict a record the task builds on revised goes into its own group after the live ones, with what settled it', () => {
    const t = task('T-135', { link_conflicts: [taste, old], builds_on: [{ decision: 'D-2026-10-31-T124', reason: '' }] });
    const records = [rec('D-2026-10-22-T009', 'T-009'), rec('D-2026-10-24-T037', 'T-037'), rec('D-2026-10-31-T124', 'T-124', { revises: ['D-2026-10-24-T037'] })];
    const g = linkGroups(t, [t], recordRelations(records));
    expect(g.map((x) => [x.kind, x.settled ?? false, x.rows.map((r) => r.id)])).toEqual([
      ['conflict', false, ['D-2026-10-22-T009']],
      ['conflict', true, ['D-2026-10-24-T037']],
      ['builds_on', false, ['D-2026-10-31-T124']],
    ]);
    expect(g[0].rows[0]).toMatchObject({ conflict: taste });
    expect(g[0].rows[0].settledBy).toBeUndefined();
    expect(g[1].rows[0]).toMatchObject({ settledBy: 'D-2026-10-31-T124', conflict: old });
    // without the records every conflict is live
    expect(linkGroups(t, [t]).filter((x) => x.settled)).toEqual([]);
  });

  it('liveConflicts: settled ones out, a fact first, then a record without its basis, a guess, a taste', () => {
    const guess = { decision: 'D-2026-10-24-T039', reason: 'r', point: 'недели работы', basis: 'assumption' as const };
    const t = task('T-001', { link_conflicts: [taste, guess, old, fact] });
    expect(liveConflicts(t, new Map()).map((c) => c.decision)).toEqual(['D-2026-10-26-T079', 'D-2026-10-24-T037', 'D-2026-10-24-T039', 'D-2026-10-22-T009']);
    const replaced = recordRelations([rec('D-2026-10-26-T079', 'T-079', { status: 'superseded' }), rec('D-2026-10-30-T099', 'T-099', { supersedes: ['D-2026-10-26-T079'] })]);
    expect(liveConflicts(t, replaced).map((c) => c.decision)).toEqual(['D-2026-10-24-T037', 'D-2026-10-24-T039', 'D-2026-10-22-T009']);
    expect(liveConflicts(task('T-002'), new Map())).toEqual([]);
  });

  it('standingOn: cards that build on the record and tasks whose records relied on it, each once, the disputing task not counted', () => {
    const tasks = [
      task('T-101', { builds_on: [{ decision: 'D-2026-10-26-T079', reason: '' }] }),
      task('T-102', { builds_on: [{ decision: 'D-2026-10-26-T079', reason: '' }] }),
      task('T-099', { builds_on: [{ decision: 'D-2026-10-26-T079', reason: '' }] }),
    ];
    const records = [
      rec('D-2026-10-27-T101', 'T-101', { built_on: ['D-2026-10-26-T079'] }),
      rec('D-2026-10-28-T106', 'T-106', { built_on: ['D-2026-10-26-T079'] }),
      rec('D-2026-10-28-T107', 'T-107', { built_on: ['D-2026-10-26-T079'], status: 'draft' }),
      // a server from before T-177: no field
      { ...rec('D-2026-10-28-T108', 'T-108'), built_on: undefined as unknown as string[] },
    ];
    expect(standingOn('D-2026-10-26-T079', tasks, records, 'T-099')).toBe(3);
  });
});
