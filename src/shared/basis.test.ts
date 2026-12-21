import { describe, expect, it } from 'vitest';
import { basisRank, parseBasisLine, settledBy, settledConflicts, strongest, type RecordRelations } from './basis.js';
import { basisIn, builtOnIn, normalizeTask, recordRelations, taskFrontmatter } from './schema.js';
import { CONFLICT_BASIS_LABEL, conflictMark, standingLine } from './labels.js';

describe('«На чём стоит»: a line read as a point (T-177)', () => {
  it('the kind word before «:», any case, with a list mark or without; the brackets at the end are the source', () => {
    expect(parseBasisLine('- факт: два Esc за 800 мс открывают откат (проверено вживую 26.10)')).toEqual({
      kind: 'fact',
      text: 'два Esc за 800 мс открывают откат',
      source: 'проверено вживую 26.10',
    });
    expect(parseBasisLine('* Вкус: лимиты справа в полосе терминалов')).toEqual({ kind: 'taste', text: 'лимиты справа в полосе терминалов', source: '' });
    expect(parseBasisLine('допущение: свой чат — недели работы.')).toEqual({ kind: 'assumption', text: 'свой чат — недели работы', source: '' });
    // the other words of a kind
    expect(parseBasisLine('- выбор: место справа')?.kind).toBe('taste');
    expect(parseBasisLine('- догадка: хватит часа')?.kind).toBe('assumption');
    expect(parseBasisLine('- оценка: 3 ч')?.kind).toBe('assumption');
    // a period after the brackets; brackets inside the text stay in it
    expect(parseBasisLine('- факт: предел (Windows) 32 767 символов (документ Microsoft).')).toEqual({ kind: 'fact', text: 'предел (Windows) 32 767 символов', source: 'документ Microsoft' });
    // a line that is only brackets keeps them as its text
    expect(parseBasisLine('- факт: (замер)')).toEqual({ kind: 'fact', text: '(замер)', source: '' });
  });

  it('not a point: no kind word, an unknown word, nothing after «:»', () => {
    for (const line of ['- кэш в памяти', '- причина: так быстрее', '- факт:', '- факт:   ', 'факт два процесса', '']) expect(parseBasisLine(line)).toBeNull();
  });

  it('basisIn reads the section of a record, hints and other lines skipped; builtOnIn — the records «Опирался на» names', () => {
    const body = [
      '## Решение',
      'Кэш в памяти.',
      '',
      '## На чём стоит',
      '<!-- на чём стоит выбор: - факт: <что проверено> -->',
      '- вкус: кэш в процессе',
      'просто строка',
      '- факт: один процесс (код)',
      '',
      '## Опирался на',
      '<!-- «- D-… «выбор»» -->',
      '- D-2026-10-25-T031 «Оглавление»',
      '- D-2026-10-25-T059 «Старт без git»; и снова D-2026-10-25-T031',
      '',
    ].join('\n');
    expect(basisIn(body)).toEqual([
      { kind: 'taste', text: 'кэш в процессе', source: '' },
      { kind: 'fact', text: 'один процесс', source: 'код' },
    ]);
    expect(builtOnIn(body)).toEqual(['D-2026-10-25-T031', 'D-2026-10-25-T059']);
    expect(basisIn('## Решение\nx\n')).toEqual([]);
    expect(builtOnIn('## Решение\nx\n')).toEqual([]);
  });
});

describe('the rank of a conflict: the most serious basis first (T-177)', () => {
  it('a fact, then a record without its basis written, a guess, a taste', () => {
    expect(['fact', undefined, 'assumption', 'taste'].map((b) => basisRank(b as never))).toEqual([0, 1, 2, 3]);
    expect(strongest([{ id: 1, basis: 'taste' as const }, { id: 2, basis: 'assumption' as const }, { id: 3, basis: 'assumption' as const }])?.id).toBe(2);
    expect(strongest([{ id: 1, basis: 'taste' as const }, { id: 2 }])?.id).toBe(2);
    expect(strongest([{ id: 1, basis: 'assumption' as const }, { id: 2, basis: 'fact' as const }])?.id).toBe(2);
    expect(strongest([])).toBeUndefined();
  });
});

describe('a conflict settled by a later record (T-177)', () => {
  const rel = (id: string, over: Partial<RecordRelations> = {}): RecordRelations => ({ id, status: 'accepted', supersedes: [], revises: [], ...over });
  const map = (...rs: RecordRelations[]) => new Map(rs.map((r) => [r.id, r]));

  it('a record the task builds on that replaces or revises the disputed one settles it', () => {
    const old = rel('D-2026-10-09-T009');
    expect(settledBy(old.id, ['D-2026-10-31-T124'], map(old, rel('D-2026-10-31-T124', { revises: [old.id] })))).toBe('D-2026-10-31-T124');
    expect(settledBy(old.id, ['D-2026-10-23-T018'], map(old, rel('D-2026-10-23-T018', { supersedes: [old.id] })))).toBe('D-2026-10-23-T018');
    // one the task does not build on revises a point only — the conflict stays
    expect(settledBy(old.id, [], map(old, rel('D-2026-10-31-T124', { revises: [old.id] })))).toBeUndefined();
    // drafts and rejected records settle nothing
    expect(settledBy(old.id, ['D-2026-10-31-T124'], map(old, rel('D-2026-10-31-T124', { revises: [old.id], status: 'draft' })))).toBeUndefined();
    expect(settledBy(old.id, ['D-2026-10-31-T124'], map(old, rel('D-2026-10-31-T124', { supersedes: [old.id], status: 'rejected' })))).toBeUndefined();
  });

  it('a replaced record: the newest standing record that replaced it, else «replaced, by whom unknown» (an empty id)', () => {
    const old = rel('D-2026-10-09-T009', { status: 'superseded' });
    expect(settledBy(old.id, [], map(old, rel('D-2026-10-12-T012', { supersedes: [old.id] }), rel('D-2026-10-20-T020', { supersedes: [old.id] })))).toBe('D-2026-10-20-T020');
    expect(settledBy(old.id, [], map(old))).toBe('');
    // a replacement merged into the main checkout, the copy of the old record says nothing yet
    expect(settledBy('D-2026-10-09-T009', [], map(rel('D-2026-10-09-T009'), rel('D-2026-10-12-T012', { supersedes: ['D-2026-10-09-T009'] })))).toBe('D-2026-10-12-T012');
    // a record that is not known at all, or stands — live
    expect(settledBy('D-2026-10-01-T001', [], map())).toBeUndefined();
    expect(settledBy(old.id, [old.id], map(rel(old.id)))).toBeUndefined();
  });

  it('settledConflicts: one key per settled conflict of the card', () => {
    const recs = map(rel('D-1'), rel('D-2'), rel('D-3', { revises: ['D-1'] }));
    const task = { link_conflicts: [{ decision: 'D-1' }, { decision: 'D-2' }], builds_on: [{ decision: 'D-3' }] };
    expect(settledConflicts(task, recs)).toEqual({ 'D-1': 'D-3' });
    expect(settledConflicts({}, recs)).toEqual({});
  });

  it('recordRelations: status, `supersedes`, the records «Пересматривает» names', () => {
    expect(recordRelations({ id: 'D-2026-10-31-T124', status: 'accepted', supersedes: ['D-2026-10-01-T001'], body: '## Пересматривает\n- D-2026-10-24-T037: плашки — теперь список\n' })).toEqual({
      id: 'D-2026-10-31-T124',
      status: 'accepted',
      supersedes: ['D-2026-10-01-T001'],
      revises: ['D-2026-10-24-T037'],
    });
  });
});

describe('the conflict mark and the card field (T-177)', () => {
  it('conflictMark: settled — where; live — by its basis; no basis — none', () => {
    const titleOf = (id: string) => (id === 'D-3' ? 'Новый выбор' : undefined);
    expect(conflictMark({ basis: 'fact' }, 'D-3', titleOf)).toBe('уже пересмотрено в D-3 «Новый выбор»');
    expect(conflictMark({ basis: 'fact' }, '', titleOf)).toBe('уже пересмотрено');
    expect(conflictMark({ basis: 'fact' }, undefined)).toBe(CONFLICT_BASIS_LABEL.fact);
    expect(conflictMark({ basis: 'assumption' }, undefined)).toBe('проверит догадку');
    expect(conflictMark({ basis: 'taste' }, undefined)).toBe('меняет твой выбор');
    expect(conflictMark({}, undefined)).toBe('');
    expect([1, 2, 5, 11, 21].map(standingLine)).toEqual(['на нём стоит 1 задача', 'на нём стоят 2 задачи', 'на нём стоят 5 задач', 'на нём стоят 11 задач', 'на нём стоит 21 задача']);
  });

  it('link_conflicts keep the point, its basis and source; a basis without its point, or an unknown one, is dropped', () => {
    const base = { id: 'T-001', title: 'x', status: 'backlog', created: '2026-10-21T10:00:00+03:00', updated: '2026-10-21T10:00:00+03:00' };
    const t = normalizeTask(
      {
        ...base,
        link_conflicts: [
          { decision: 'D-1', reason: 'r', point: 'один процесс', basis: 'fact', source: 'код' },
          { decision: 'D-2', reason: 'r', point: 'место справа', basis: 'taste', source: '' },
          { decision: 'D-3', reason: 'r', basis: 'fact' },
          { decision: 'D-4', reason: 'r', point: 'x', basis: 'мнение' },
          { decision: 'D-5', reason: 'r' },
        ],
      },
      '',
    );
    expect(t.link_conflicts).toEqual([
      { decision: 'D-1', reason: 'r', point: 'один процесс', basis: 'fact', source: 'код' },
      { decision: 'D-2', reason: 'r', point: 'место справа', basis: 'taste' },
      { decision: 'D-3', reason: 'r' },
      { decision: 'D-4', reason: 'r' },
      { decision: 'D-5', reason: 'r' },
    ]);
    expect(taskFrontmatter(t).link_conflicts).toEqual(t.link_conflicts);
  });
});
