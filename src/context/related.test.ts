import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure, buildProgram } from '../cli.js';
import { LIMITS, type Task } from '../shared/schema.js';
import { newTask, readRecord, readTask, writeRecord, writeTask } from '../shared/store.js';
import { listRecordsWithMain } from './common.js';
import { footings, keywordsOf, recordFileRef, rejectedVariants, relatedRecords, renderCandidate, renderConflict, renderFooting, renderItem, renderRelated, searchWords, standingOn, startCandidates, textWords } from './related.js';
import { commitAt, fixtureRepo, makeRecord, taskWorktree } from './helpers-testkit.js';

async function cli(args: string[]): Promise<{ code: number; out: string; lines: string[] }> {
  const chunks: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((c: string | Uint8Array) => {
    chunks.push(String(c));
    return true;
  }) as typeof process.stdout.write;
  try {
    await buildProgram().parseAsync(['node', 'qed', ...args]);
    return { code: 0, out: chunks.join(''), lines: [] };
  } catch (e) {
    if (e instanceof ValidationFailure) return { code: 1, out: chunks.join(''), lines: e.lines };
    throw e;
  } finally {
    process.stdout.write = orig;
  }
}

describe('related weights (SPEC §«Подборка прошлых решений»)', () => {
  it('ranks records of the parent/depends_on tasks; «связана с» and shared tags pick nothing (T-059)', () => {
    const root = fixtureRepo();
    const items = relatedRecords(root, { task: 'T-003' });
    // T-003 is part of T-002 and depends on it, and «связана с» T-001 — that one no longer counts
    expect(items.map((x) => x.id)).toEqual(['D-2026-10-18-T002']);
    expect(items[0].weight).toBe(3);
    expect(items[0].reasons).toEqual(['эта задача входит в неё']);
    expect(items[0].decision).toEqual(['Кэш в Map с TTL 60 с внутри процесса: один процесс, перезапуск сбрасывает кэш, это приемлемо.']);
  });

  it('includes the records of the task itself', () => {
    const root = fixtureRepo();
    const own = relatedRecords(root, { task: 'T-002' }).find((x) => x.id === 'D-2026-10-18-T002');
    expect(own?.reasons).toContain('своя задача');
  });

  it('shared files pick nothing: neither the card files nor the working-tree diff (no git at all)', () => {
    const root = fixtureRepo();
    writeTask(root, { ...readTask(root, 'T-002'), files: ['src/shared/store.ts'] });
    fs.mkdirSync(path.join(root, 'src', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'shared', 'store.ts'), 'x\n');
    const rec = relatedRecords(root, { task: 'T-002' }).find((x) => x.id === 'D-2026-10-15-T001')!;
    expect(rec.weight).toBe(3);
    expect(rec.reasons).toEqual(['эта задача входит в неё']);
  });

  it('matches --text words (≥4 letters, case-insensitive, inflection-tolerant) against title, tags, task title, first line of «Решение»', () => {
    const root = fixtureRepo();
    expect(textWords('Кэш и Markdown, FRONTMATTER; из')).toEqual(['markdown', 'frontmatter']);
    expect(searchWords('Кэш и Markdown, где FRONTMATTER; из')).toEqual(['кэш', 'markdown', 'frontmatter']);
    const items = relatedRecords(root, { text: 'Markdown frontmatter хранилище' });
    expect(items.map((x) => x.id)).toEqual(['D-2026-10-15-T001']);
    expect(items[0].weight).toBe(3);
    // «хранилище» — from the title of its task T-001 «Хранилище задач и решений в репо»
    expect(items[0].reasons).toEqual(['слово markdown', 'слово frontmatter', 'слово хранилище']);
    const infl = relatedRecords(root, { text: 'процессы' });
    expect(infl.map((x) => x.id)).toEqual(['D-2026-10-18-T002']);
    expect(relatedRecords(root, { text: 'ничего такого' })).toEqual([]);
  });

  it('drops rejected records and sorts by weight then date', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-19-T001', task: 'T-001', status: 'rejected', tags: ['cache'] });
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', status: 'accepted' });
    const ids = relatedRecords(root, { task: 'T-002' }).map((x) => x.id);
    expect(ids).not.toContain('D-2026-10-19-T001');
    // all weigh 3 (its own and its parent's records): the newest first
    expect(ids).toEqual(['D-2026-10-20-T001', 'D-2026-10-18-T002', 'D-2026-10-15-T001']);
  });

  it('applies the record limit (config or option)', () => {
    const root = fixtureRepo();
    expect(relatedRecords(root, { task: 'T-003', limit: 1 })).toHaveLength(1);
    fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'limits:\n  related_records: 1\n', 'utf8');
    expect(relatedRecords(root, { task: 'T-003' })).toHaveLength(1);
  });

  it('returns nothing for a task without links, files and tags', () => {
    const root = fixtureRepo();
    const t = newTask(root, { title: 'Пустая задача' });
    expect(relatedRecords(root, { task: t.id })).toEqual([]);
    expect(renderRelated([])).toBe('нет связанных записей');
  });

  it('throws for an unknown task', () => {
    expect(() => relatedRecords(fixtureRepo(), { task: 'T-999' })).toThrow(/T-999/);
  });
});

describe('related --text: short words, whole tags, the title of the task (T-025)', () => {
  /** The analysis «Выяснить, где хранить кэш ответов» (T-004, a card in `root`) and its record, whose own title says neither. */
  function cacheAnalysis(root: string) {
    const t = newTask(root, { title: 'Выяснить, где хранить кэш ответов' });
    writeTask(root, { ...t, kind: 'analysis', status: 'done' });
    return makeRecord(root, {
      id: 'D-2026-10-21-T004',
      task: 'T-004',
      title: 'Redis вместо памяти процесса',
      tags: ['ui', 'контекст сессии'],
      body: '## Решение\nОтветы внешнего API держим в Redis, он общий для всех процессов.\nвторая строка: подробности\n\n## Доказательства\ntest: x → exit 0\n',
    });
  }
  const find = (root: string, text: string) => relatedRecords(root, { text });

  it('«кэш» and «где хранить кэш ответов» find the analysis by the title of its task; «для» and other common words find nothing', () => {
    const root = fixtureRepo();
    cacheAnalysis(root);
    expect(find(root, 'кэш').map((x) => x.id)).toContain('D-2026-10-21-T004');
    const x = find(root, 'где хранить кэш ответов').find((r) => r.id === 'D-2026-10-21-T004')!;
    expect(x.reasons).toEqual(['слово хранить', 'слово кэш', 'слово ответов']);
    expect(x.weight).toBe(3);
    expect(find(root, 'для')).toEqual([]); // «для» is in «Решение», but says nothing
    expect(find(root, 'Для как что')).toEqual([]);
    expect(find(root, 'ещё')).toEqual([]);
    // the first line of «Решение» counts, the rest does not
    expect(find(root, 'внешнего').map((r) => r.id)).toEqual(['D-2026-10-21-T004']);
    expect(find(root, 'подробности')).toEqual([]);
  });

  it('a three-letter word stands for its endings and back: «кэша», «кэшу», «кэшем» find «кэш», «кэш» finds «кэшем»', () => {
    const root = fixtureRepo();
    const tagged = ['11', '12', '13', '14', '15', '16', '17'].map((d) => makeRecord(root, { id: `D-2026-10-${d}-T009`, task: 'T-009', tags: ['кэш'] }).id);
    makeRecord(root, { id: 'D-2026-10-20-T008', task: 'T-008', title: 'Сброс по событию вместе с кэшем' });
    const ids = (text: string) => relatedRecords(root, { text, limit: 50 }).map((x) => x.id);
    for (const word of ['кэша', 'кэшу', 'кэшем', 'Кэш']) expect(ids(word)).toEqual(expect.arrayContaining(tagged));
    expect(ids('кэш')).toContain('D-2026-10-20-T008');
    expect(relatedRecords(root, { text: 'кэшем' }).find((x) => x.id === 'D-2026-10-11-T009')?.reasons).toEqual(['слово кэшем']);
    // more than two letters longer is another word; two inflections of «кэш» are not matched to each other
    expect(ids('кэшировать')).toEqual([]);
    expect(ids('кэша')).not.toContain('D-2026-10-20-T008');
  });

  it('a two-letter word matches only written in capitals, as an abbreviation: «ИИ», «UI»; «ии», «из» are dropped', () => {
    const root = fixtureRepo();
    const t = newTask(root, { title: 'Спросить ИИ, как делить задачу на анализ и реализацию' });
    writeTask(root, { ...t, kind: 'analysis', status: 'done' });
    makeRecord(root, { id: 'D-2026-10-23-T004', task: 'T-004', title: 'Задачу заранее не делим' });
    makeRecord(root, { id: 'D-2026-10-23-T009', task: 'T-009', title: 'Тёмная тема UI доски' });
    expect(searchWords('Спросить ИИ про UI и пк из')).toEqual(['спросить', 'ии', 'ui']);
    expect(relatedRecords(root, { text: 'ИИ' }).map((x) => [x.id, x.reasons])).toEqual([['D-2026-10-23-T004', ['слово ии']]]);
    expect(relatedRecords(root, { text: 'ии' })).toEqual([]);
    expect(relatedRecords(root, { text: 'UI' }).map((x) => x.id)).toEqual(['D-2026-10-23-T009']);
  });

  it('common words find nothing: «про», «нет», «был», «быть»; «про кэш» weighs as «кэш»', () => {
    const root = fixtureRepo();
    cacheAnalysis(root);
    makeRecord(root, { id: 'D-2026-10-22-T009', task: 'T-009', title: 'Про запас', body: '## Решение\nПро кэш: его нет, он был и должен быть общим.\n\n## Доказательства\ntest: x → exit 0\n' });
    for (const word of ['про', 'нет', 'был', 'быть', 'Про нет был быть']) expect(find(root, word)).toEqual([]);
    expect(find(root, 'про кэш').find((x) => x.id === 'D-2026-10-21-T004')).toMatchObject({ weight: 1, reasons: ['слово кэш'] });
  });

  it('a keyword of the record matches whole at any length, its words count once; an old record\'s tags stand for keywords', () => {
    const root = fixtureRepo();
    cacheAnalysis(root);
    expect(find(root, 'UI').map((x) => [x.id, x.reasons])).toEqual([['D-2026-10-21-T004', ['слово ui']]]);
    expect(find(root, 'контекст сессии на старте').map((x) => [x.id, x.weight, x.reasons])).toEqual([['D-2026-10-21-T004', 1, ['слово контекст сессии']]]);
    // a part of a keyword is no keyword, but its word still matches as a word
    expect(find(root, 'сессии').map((x) => x.reasons)).toEqual([['слово сессии']]);
    // a record with keywords is found by them, its tags no longer count
    makeRecord(root, { id: 'D-2026-10-22-T009', task: 'T-009', title: 'Сброс', tags: ['вебхук'], keywords: ['инвалидация', 'сброс по событию'] });
    expect(find(root, 'инвалидация').map((x) => x.id)).toEqual(['D-2026-10-22-T009']);
    expect(find(root, 'вебхук')).toEqual([]);
    expect(keywordsOf({ keywords: [], tags: ['a'] })).toEqual(['a']);
    expect(keywordsOf({ keywords: ['b'], tags: ['a'] })).toEqual(['b']);
  });

  it('the title of a record’s task comes from its live card: through the main checkout in a task worktree', () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-003');
    cacheAnalysis(main); // T-004 and its record exist only in the main checkout
    writeTask(main, { ...readTask(main, 'T-002'), title: 'Кэш ответов на сутки' }); // the copy in the worktree keeps the old title
    const x = find(wt, 'выяснить кэш').find((r) => r.id === 'D-2026-10-21-T004')!;
    expect(x).toMatchObject({ reasons: ['слово выяснить', 'слово кэш'], from_main: true });
    expect(find(wt, 'сутки').map((r) => r.id)).toEqual(['D-2026-10-18-T002']);
  });
});

describe('related: what replaced a record, notes', () => {
  it('a replaced record says what replaced it; no supersedes pairs pulled in (T-059)', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Новое хранилище', supersedes: ['D-2026-10-15-T001'], tags: ['storage'] });
    const old = readRecord(root, 'D-2026-10-15-T001');
    writeRecord(root, { ...old, status: 'superseded' });

    const items = relatedRecords(root, { task: 'T-002' });
    expect(items.find((x) => x.id === 'D-2026-10-15-T001')).toMatchObject({ status: 'superseded', superseded_by: ['D-2026-10-20-T001'] });
    const md = renderRelated(items);
    expect(md).toContain('  заменяет D-2026-10-15-T001 «Markdown-файл на сущность с YAML frontmatter…»');
    expect(md).toContain('  заменена записью D-2026-10-20-T001 «Новое хранилище»');
    // only the new one matches the text: the old one does not come along
    expect(relatedRecords(root, { text: 'Новое' }).map((x) => x.id)).toEqual(['D-2026-10-20-T001']);
  });

  it('marks provisional records and renders the spec line format', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Пробное', status: 'provisional', class: 2, revisit_when: 'нагрузка выше 10 rps' });
    const md = renderRelated(relatedRecords(root, { task: 'T-002' }));
    expect(md).toContain('- D-2026-10-20-T001 · 20.10.2026 · класс 2 · временная · «Пробное»');
    expect(md).toContain('  когда пересмотреть: нагрузка выше 10 rps');
    expect(md).toContain('- D-2026-10-15-T001 · 15.10.2026 · класс 1 · действует · «Markdown-файл на сущность с YAML frontmatter вместо SQLite»');
    expect(md).not.toMatch(/provisional|accepted|revisit_when/);
    expect(md).toContain('    Markdown-файл на сущность с YAML frontmatter: человек читает');
  });

  it('stops at the character cap and says how many were cut', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-19-T002', task: 'T-002' });
    const items = relatedRecords(root, { task: 'T-003' });
    const md = renderRelated(items, { chars: 120 });
    expect(md.length).toBeLessThanOrEqual(200);
    expect(md).toMatch(/^… и ещё (?:1 запись — не влезла|\d+ запис(?:и|ей) — не влезли) в 120 символов$/m);
    expect(renderRelated(items.slice(0, 1), { chars: 10 })).toBe('… и ещё 1 запись — не влезла в 10 символов');
    expect(md.split('\n').filter((l) => l.startsWith('- D-'))).toHaveLength(0);
    const md2 = renderRelated(items, { chars: renderItem(items[0]).length + 60 });
    expect(md2.split('\n').filter((l) => l.startsWith('- D-'))).toHaveLength(1);
  });
});

describe('related: no «устарела», no git (T-059)', () => {
  it('a record whose files changed after it reads as it is: no stale mark, no git run', () => {
    const root = fixtureRepo({ commit: false });
    fs.mkdirSync(path.join(root, 'src', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'shared', 'store.ts'), 'v1\n');
    commitAt(root, 'T-001: хранилище [D-2026-10-15-T001]', '2026-10-15T12:00:00+03:00');
    fs.writeFileSync(path.join(root, 'src', 'shared', 'store.ts'), 'v2\n');
    commitAt(root, 'later change', '2026-10-20T12:00:00+03:00');
    const x = relatedRecords(root, { task: 'T-002' }).find((r) => r.id === 'D-2026-10-15-T001')!;
    expect(x).not.toHaveProperty('stale');
    expect(renderRelated([x])).toContain('· действует · «Markdown-файл на сущность с YAML frontmatter вместо SQLite»\n');
    expect(renderRelated([x])).not.toContain('устарела');
  });
});

describe('related CLI', () => {
  it('--json prints only the array; text prints markdown; refuses without arguments', async () => {
    const root = fixtureRepo();
    const j = await cli(['--repo', root, 'related', 'T-003', '--json']);
    expect(j.code).toBe(0);
    const arr = JSON.parse(j.out);
    expect(arr.map((x: { id: string }) => x.id)).toEqual(['D-2026-10-18-T002']);
    const t = await cli(['--repo', root, 'related', 'T-003']);
    expect(t.out).toContain('- D-2026-10-18-T002 · 18.10.2026 · класс 0 · черновик');
    expect(t.out).toContain('  задача T-002 «Кэш ответов API» · эта задача входит в неё\n');
    expect(t.out).not.toContain('связана с ней');
    const none = await cli(['--repo', root, 'related']);
    expect(none.code).toBe(1);
    expect(none.lines[0]).toMatch(/--text/);
    const bad = await cli(['--repo', root, 'related', 'T-999']);
    expect(bad.code).toBe(1);
  });
});

describe('related: records the task builds on (T-025)', () => {
  /** An analysis task T-004 (its card in `root`) and its accepted record with `lines` lines of «Решение». */
  function analysis(root: string, id: string, o: { lines?: number; unverified?: string[]; title?: string } = {}) {
    if (!fs.existsSync(path.join(root, '.qed', 'tasks', 'T-004.md'))) {
      const t = newTask(root, { title: 'Выбрать формат кэша' });
      writeTask(root, { ...t, kind: 'analysis', status: 'done' });
    }
    const n = o.lines ?? 4;
    const decision = ['JSON-файл на ключ.', ...Array.from({ length: n - 1 }, (_, i) => `строка решения номер ${i + 2}, в ней кое-что важное`)];
    const unverified = o.unverified ?? ['скорость на HDD', 'пять процессов сразу'];
    return makeRecord(root, {
      id,
      task: 'T-004',
      class: 1,
      title: o.title ?? 'Формат кэша — JSON',
      files: ['.qed/analysis/T-004.md'],
      body: `## Решение\n${decision.join('\n')}\n\n## Не проверено\n${unverified.join('\n')}\n\n## Доказательства\ntest: x → exit 0\n`,
    });
  }
  const titles = (id: string) => (id === 'T-004' ? 'Выбрать формат кэша' : id === 'T-002' ? 'Кэш ответов API' : undefined);

  it('go first whatever the others weigh (weight 5), carry every line of «Решение», «Не проверено», the write-up and why', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004');
    makeRecord(root, { id: 'D-2026-10-19-T002', task: 'T-002', files: ['a.ts', 'b.ts'], tags: ['cache'] });
    writeTask(root, { ...readTask(root, 'T-003'), files: ['a.ts', 'b.ts'], builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат кэша уже выбран' }] });
    const items = relatedRecords(root, { task: 'T-003' });
    expect(items.map((x) => [x.id, x.weight, x.builds_on])).toEqual([
      ['D-2026-10-20-T004', 5, true],
      ['D-2026-10-19-T002', 3, false],
      ['D-2026-10-18-T002', 3, false],
    ]);
    expect(items[0]).toMatchObject({
      reasons: ['эта задача опирается на неё'],
      builds_on_reason: 'формат кэша уже выбран',
      decision: ['JSON-файл на ключ.', 'строка решения номер 2, в ней кое-что важное', 'строка решения номер 3, в ней кое-что важное'],
      unverified: ['скорость на HDD', 'пять процессов сразу'],
      analysis: '.qed/analysis/T-004.md',
      from_main: false,
    });
    expect(items[0].decision_full).toHaveLength(4);
    expect(items[1]).toMatchObject({ builds_on_reason: '', decision_full: [], unverified: [], analysis: null, from_main: false });
    const md = renderRelated(items, { titleOf: titles });
    expect(md.startsWith(
      [
        '- D-2026-10-20-T004 · 20.10.2026 · класс 1 · действует · «Формат кэша — JSON»',
        '    JSON-файл на ключ.',
        '    строка решения номер 2, в ней кое-что важное',
        '    строка решения номер 3, в ней кое-что важное',
        '    строка решения номер 4, в ней кое-что важное',
        '  Не проверено:',
        '    скорость на HDD',
        '    пять процессов сразу',
        '  разбор: .qed/analysis/T-004.md',
        '  почему опирается: формат кэша уже выбран',
        '  задача T-004 «Выбрать формат кэша» · эта задача опирается на неё',
        '- D-2026-10-19-T002 ·',
      ].join('\n'),
    )).toBe(true);
    // the others keep the short form: no «Не проверено», no «почему опирается»
    expect(md.match(/Не проверено:/g)).toHaveLength(1);
    // without a reason — no «почему опирается» line
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: '' }] });
    expect(renderRelated(relatedRecords(root, { task: 'T-003' }))).not.toContain('почему опирается');
  });

  it('an analysis record that is not built on: the short form plus its write-up', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004', { lines: 5 });
    writeTask(root, { ...readTask(root, 'T-003'), depends_on: ['T-002', 'T-004'] });
    const x = relatedRecords(root, { task: 'T-003' }).find((r) => r.id === 'D-2026-10-20-T004')!;
    expect(x).toMatchObject({ builds_on: false, analysis: '.qed/analysis/T-004.md', weight: 3 });
    expect(renderItem(x, titles)).toBe(
      [
        '- D-2026-10-20-T004 · 20.10.2026 · класс 1 · действует · «Формат кэша — JSON»',
        '    JSON-файл на ключ.',
        '    строка решения номер 2, в ней кое-что важное',
        '    строка решения номер 3, в ней кое-что важное',
        '  разбор: .qed/analysis/T-004.md',
        '  задача T-004 «Выбрать формат кэша» · эта задача зависит от неё',
      ].join('\n'),
    );
  });

  it('a record longer than LIMITS.buildsOnChars is cut by whole lines, the pointer to the record and the tail stay', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004', { lines: 60 });
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат кэша уже выбран' }] });
    const x = relatedRecords(root, { task: 'T-003' })[0];
    const full = renderItem(x, titles);
    expect(full.length).toBeLessThanOrEqual(LIMITS.buildsOnChars);
    const lines = full.split('\n');
    expect(lines[0]).toBe('- D-2026-10-20-T004 · 20.10.2026 · класс 1 · действует · «Формат кэша — JSON»');
    expect(lines[1]).toBe('    JSON-файл на ключ.');
    expect(lines.slice(-4)).toEqual([
      '    … (запись целиком — .qed/decisions/D-2026-10-20-T004.md)',
      '  разбор: .qed/analysis/T-004.md',
      '  почему опирается: формат кэша уже выбран',
      '  задача T-004 «Выбрать формат кэша» · эта задача опирается на неё',
    ]);
    expect(full).not.toContain('номер 60');
    expect(full).not.toContain('Не проверено'); // its heading never goes without its lines
    for (const l of lines.slice(2, -4)) expect(l).toMatch(/^ {4}строка решения номер \d+, в ней кое-что важное$/);
  });

  it('over the character cap the others give way first; the full records turn short from the end only when they do not fit by themselves', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004', { lines: 25 });
    analysis(root, 'D-2026-10-21-T004', { lines: 25, title: 'Сброс кэша — по событию' });
    makeRecord(root, { id: 'D-2026-10-17-T002', task: 'T-002', title: 'Ещё одна запись кэша' });
    writeTask(root, {
      ...readTask(root, 'T-003'),
      builds_on: [
        { decision: 'D-2026-10-20-T004', reason: 'формат' },
        { decision: 'D-2026-10-21-T004', reason: 'сброс' },
      ],
    });
    const items = relatedRecords(root, { task: 'T-003' });
    expect(items.map((x) => x.id)).toEqual(['D-2026-10-21-T004', 'D-2026-10-20-T004', 'D-2026-10-18-T002', 'D-2026-10-17-T002']);
    const own = (id: string) => items.find((x) => x.id === id)?.title;
    const full = items.map((x) => renderItem(x, own));
    const short = items.map((x) => renderItem(x, own, false));
    expect(full[0].length).toBeGreaterThan(short[0].length + 500);
    const size = (parts: string[]) => parts.join('\n').length;
    expect(renderRelated(items, { chars: size(full) })).toBe(full.join('\n'));
    // one character short: the last of the others gives way, both records the task builds on stay full
    const cap0 = size(full) - 1;
    expect(renderRelated(items, { chars: cap0 })).toBe([...full.slice(0, 3), `… и ещё 1 запись — не влезла в ${cap0} символов`].join('\n'));
    // not even the two full ones fit: they turn short from the end, the others come back while they fit
    const bothShort = [short[0], short[1], full[2], full[3]];
    expect(renderRelated(items, { chars: size(bothShort) })).toBe(bothShort.join('\n'));
    // still too long: the records at the end are counted, as before
    const cap = size(bothShort.slice(0, 3));
    expect(renderRelated(items, { chars: cap })).toBe([...bothShort.slice(0, 3), `… и ещё 1 запись — не влезла в ${cap} символов`].join('\n'));
  });

  it('a record built on and replaced since: its standing replacement goes first and in full, the old one only named', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004');
    writeRecord(root, { ...readRecord(root, 'D-2026-10-20-T004'), status: 'superseded' });
    analysis(root, 'D-2026-10-22-T004', { title: 'Формат кэша — двоичный' });
    writeRecord(root, { ...readRecord(root, 'D-2026-10-22-T004'), supersedes: ['D-2026-10-20-T004'] });
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат кэша уже выбран' }] });
    const items = relatedRecords(root, { task: 'T-003' });
    expect(items.map((x) => [x.id, x.builds_on, x.status])).toEqual([
      ['D-2026-10-22-T004', true, 'accepted'],
      ['D-2026-10-18-T002', false, 'draft'],
    ]);
    expect(items[0]).toMatchObject({ reasons: ['заменила запись, на которую опирается эта задача'], builds_on_reason: 'формат кэша уже выбран' });
    const titled = (id: string) => titles(id) ?? (id === 'D-2026-10-20-T004' ? 'Формат кэша — JSON' : undefined);
    const md = renderRelated(items, { titleOf: titled });
    expect(md).toContain('  разбор: .qed/analysis/T-004.md\n  почему опирается: формат кэша уже выбран\n  заменяет D-2026-10-20-T004 «Формат кэша — JSON»\n  задача T-004 «Выбрать формат кэша» · заменила запись, на которую опирается эта задача\n');
    expect(md).not.toContain('пара по замене');
    expect(md.match(/Не проверено:/g)).toHaveLength(1);
  });

  it('turning short never makes a record longer; a first line of «Решение» over the limit is cut inside', () => {
    const root = fixtureRepo();
    const para = (n: number) => `абзац ${n}: ${'длинное решение без переносов строк '.repeat(19)}`.trim();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Длинные абзацы', body: `## Решение\n${para(1)}\n${para(2)}\n${para(3)}\n\n## Доказательства\ntest: x → exit 0\n` });
    makeRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Одна огромная строка', body: `## Решение\n${'х'.repeat(1605)}\n\n## Доказательства\ntest: x → exit 0\n` });
    writeTask(root, {
      ...readTask(root, 'T-003'),
      builds_on: [
        { decision: 'D-2026-10-20-T001', reason: 'абзацы' },
        { decision: 'D-2026-10-21-T001', reason: 'строка' },
      ],
    });
    const items = relatedRecords(root, { task: 'T-003' });
    const [huge, paras] = items;
    expect([huge.id, paras.id]).toEqual(['D-2026-10-21-T001', 'D-2026-10-20-T001']);
    const full = renderItem(huge);
    expect(full.length).toBeLessThanOrEqual(LIMITS.buildsOnChars);
    expect(full.split('\n')[1]).toMatch(/^ {4}х+ …$/);
    expect(renderItem(paras).length).toBeLessThanOrEqual(LIMITS.buildsOnChars);
    expect(renderItem(paras, undefined, false).length).toBeGreaterThan(renderItem(paras).length);
    // over the cap: the full forms stay, a short one would be longer
    const all = items.map((x) => renderItem(x));
    const md = renderRelated(items, { chars: all.join('\n').length - 1 });
    expect(md.startsWith(`${all[0]}\n${all[1]}\n`)).toBe(true);
  });

  it('over the cap any other record gives way before the full one turns short; it turns short only when it does not fit by itself', () => {
    const root = fixtureRepo();
    analysis(root, 'D-2026-10-20-T004', { lines: 20 });
    writeTask(root, { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат' }] });
    // records of the parent task: weight 3; records sharing one tag pick nothing
    for (const d of ['21', '22', '23']) makeRecord(root, { id: `D-2026-10-${d}-T002`, task: 'T-002', title: `Кэш ${d}` });
    makeRecord(root, { id: 'D-2026-10-24-T009', task: 'T-009', title: 'Вебхук', tags: ['webhook'] });
    const items = relatedRecords(root, { task: 'T-003' });
    expect(items.map((x) => [x.id, x.weight])).toEqual([
      ['D-2026-10-20-T004', 5],
      ['D-2026-10-23-T002', 3],
      ['D-2026-10-22-T002', 3],
      ['D-2026-10-21-T002', 3],
      ['D-2026-10-18-T002', 3],
    ]);
    const own = (id: string) => items.find((x) => x.id === id)?.title;
    const full = items.map((x) => renderItem(x, own));
    const short0 = renderItem(items[0], own, false);
    const size = (parts: string[]) => parts.join('\n').length;
    // the others give way from the end; the analysis stays whole
    const cap1 = size(full.slice(0, 4));
    expect(renderRelated(items, { chars: cap1 })).toBe([...full.slice(0, 4), `… и ещё 1 запись — не влезла в ${cap1} символов`].join('\n'));
    const cap2 = size(full.slice(0, 3)) - 1;
    expect(renderRelated(items, { chars: cap2 })).toBe([...full.slice(0, 2), `… и ещё 3 записи — не влезли в ${cap2} символов`].join('\n'));
    // the analysis in full does not fit even alone: it turns short, the others come back while they fit
    const cap3 = full[0].length - 1;
    const md = renderRelated(items, { chars: cap3 });
    expect(md.startsWith(`${short0}\n${full[1]}\n`)).toBe(true);
    expect(md.length).toBeLessThanOrEqual(cap3 + 60); // the last line may stick out, as before
  });

  it('in a task worktree a copy still saying «действует» reads as replaced when the main checkout has its replacement', () => {
    const main = fixtureRepo();
    analysis(main, 'D-2026-10-20-T004');
    commitAt(main, 'T-004: анализ [D-2026-10-20-T004]', '2026-10-20T12:00:00+03:00');
    const wt = taskWorktree(main, 'T-003');
    // a replacement closes in the main checkout; the copy in the worktree keeps the old status
    writeRecord(main, { ...readRecord(main, 'D-2026-10-20-T004'), status: 'superseded' });
    analysis(main, 'D-2026-10-22-T004', { title: 'Формат кэша — двоичный' });
    writeRecord(main, { ...readRecord(main, 'D-2026-10-22-T004'), supersedes: ['D-2026-10-20-T004'] });
    writeTask(wt, { ...readTask(wt, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат' }] });
    expect(readRecord(wt, 'D-2026-10-20-T004').status).toBe('accepted');
    const items = relatedRecords(wt, { task: 'T-003' });
    expect(items[0]).toMatchObject({ id: 'D-2026-10-22-T004', builds_on: true, status: 'accepted', from_main: true });
    // the copy is not shown by itself; were it picked, it would read as replaced
    expect(items.map((x) => x.id)).not.toContain('D-2026-10-20-T004');
    writeTask(wt, { ...readTask(wt, 'T-003'), depends_on: ['T-002', 'T-004'] });
    expect(relatedRecords(wt, { task: 'T-003' }).find((x) => x.id === 'D-2026-10-20-T004')).toMatchObject({ status: 'superseded', from_main: false });
  });

  it('in a task worktree: records closed in the main checkout after it was made come in, their files pointed there', async () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-003');
    // the analysis T-004 and its record exist only in the main checkout
    analysis(main, 'D-2026-10-21-T004', { lines: 60 });
    writeTask(wt, { ...readTask(wt, 'T-003'), builds_on: [{ decision: 'D-2026-10-21-T004', reason: 'формат кэша уже выбран' }] });
    const ids = (root: string) => listRecordsWithMain(root).records.map((r) => r.id).sort();
    expect(ids(wt)).toEqual(['D-2026-10-15-T001', 'D-2026-10-18-T002', 'D-2026-10-21-T004']);
    expect(ids(main)).toEqual(['D-2026-10-15-T001', 'D-2026-10-18-T002', 'D-2026-10-21-T004']);
    const items = relatedRecords(wt, { task: 'T-003' });
    expect(items.map((x) => [x.id, x.from_main])).toEqual([
      ['D-2026-10-21-T004', true],
      ['D-2026-10-18-T002', false],
    ]);
    // the CLI from the main checkout goes to the task's worktree; the analysis task's card is only in the main checkout
    const out = await cli(['--repo', main, 'related', 'T-003']);
    expect(out.code).toBe(0);
    expect(out.out).toContain('  разбор: .qed/analysis/T-004.md (в основной папке)\n');
    expect(out.out).toContain('    … (запись целиком — .qed/decisions/D-2026-10-21-T004.md в основной папке)\n');
    expect(out.out).toContain('  задача T-004 «Выбрать формат кэша» · эта задача опирается на неё\n');
    const j = await cli(['--repo', wt, 'related', 'T-003', '--json']);
    expect(JSON.parse(j.out)[0]).toMatchObject({ id: 'D-2026-10-21-T004', builds_on: true, from_main: true, analysis: '.qed/analysis/T-004.md' });
    // --text in the worktree finds the main checkout's records too
    const byText = await cli(['--repo', wt, 'related', '--text', 'формат кэша']);
    expect(byText.out).toContain('- D-2026-10-21-T004 ·');
  });
});

describe('session start: footings and candidates (T-059)', () => {
  /** An analysis T-004 «Выбрать формат кэша» with a record that turned down two variants. */
  function analysisWithVariants(root: string) {
    const t4 = newTask(root, { title: 'Выбрать формат кэша' });
    writeTask(root, { ...t4, kind: 'analysis', status: 'done' });
    return makeRecord(root, {
      id: 'D-2026-10-20-T004',
      task: 'T-004',
      class: 1,
      title: 'Формат кэша — JSON',
      files: ['.qed/analysis/T-004.md', 'src/cache/format.ts'],
      body: [
        '## Альтернативы',
        '### Двоичный формат',
        'отвергнута: не читается человеком.',
        'опровергло бы: файлы больше 10 МБ.',
        '',
        '### ЗАМЕНИ: вариант',
        'отвергнута: x',
        '',
        '## Решение',
        'JSON-файл на ключ: читается и мержится git.',
        '',
        '## Доказательства',
        'test: x → exit 0',
        '',
      ].join('\n'),
    });
  }

  it('a footing: the choice and the first line, what it turned down, why, what revised it, where to read it whole', () => {
    const root = fixtureRepo();
    analysisWithVariants(root);
    makeRecord(root, { id: 'D-2026-10-22-T002', task: 'T-002', title: 'Ключ с заголовком', body: '## Решение\nКлюч с заголовком.\n\n## Пересматривает\n- D-2026-10-20-T004: ключ — с заголовком Authorization\n' });
    const card = { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат кэша уже выбран' }] };
    const { records } = listRecordsWithMain(root);
    const feet = footings(card, records);
    expect(feet.map((f) => f.record.id)).toEqual(['D-2026-10-20-T004']);
    expect(rejectedVariants(feet[0].record)).toEqual(['Двоичный формат']);
    const titles = (id: string) => ({ 'D-2026-10-22-T002': 'Ключ с заголовком' })[id];
    expect(renderFooting(feet[0], records, root, titles)).toBe(
      [
        '- D-2026-10-20-T004 «Формат кэша — JSON» · 20.10.2026 · действует — JSON-файл на ключ: читается и мержится git.',
        '  отвергнуто: «Двоичный формат»',
        '  почему опирается: формат кэша уже выбран',
        '  пункт пересмотрен в D-2026-10-22-T002 «Ключ с заголовком»',
        '  запись: .qed/decisions/D-2026-10-20-T004.md · разбор: .qed/analysis/T-004.md',
      ].join('\n'),
    );
  });

  it('a replaced footing gives way to the record standing now; a record only in the main checkout is pointed to there', () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-003');
    analysisWithVariants(main);
    writeRecord(main, { ...readRecord(main, 'D-2026-10-20-T004'), status: 'superseded' });
    makeRecord(main, { id: 'D-2026-10-23-T004', task: 'T-004', title: 'Формат кэша — двоичный', supersedes: ['D-2026-10-20-T004'] });
    const card = { ...readTask(wt, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат' }] };
    const { records } = listRecordsWithMain(wt);
    const feet = footings(card, records);
    expect(feet.map((f) => [f.record.id, f.instead_of])).toEqual([['D-2026-10-23-T004', 'D-2026-10-20-T004']]);
    const text = renderFooting(feet[0], records, wt);
    expect(text).toContain('\n  заменила D-2026-10-20-T004, на которую опирается задача\n');
    expect(recordFileRef(wt, feet[0].record)).toBe(feet[0].record.path);
    expect(path.isAbsolute(recordFileRef(wt, feet[0].record))).toBe(true);
    expect(text).toContain(`  запись: ${feet[0].record.path}`);
  });

  it('candidates: the card\'s structure first, then what the card names, then rare shared words, then «связана с»; footings, drafts and rejected ones never', () => {
    const root = fixtureRepo();
    analysisWithVariants(root);
    // a part of T-003, a record named by id, a file named in the card, two records sharing rare words, a common-word one
    const part = newTask(root, { title: 'Ключ кэша по вебхуку' });
    writeTask(root, { ...part, parent: 'T-003' });
    makeRecord(root, { id: 'D-2026-10-21-T005', task: 'T-005', title: 'Ключ кэша — URL' });
    makeRecord(root, { id: 'D-2026-10-21-T006', task: 'T-006', title: 'Названная запись' });
    makeRecord(root, { id: 'D-2026-10-21-T007', task: 'T-007', title: 'Очередь вебхуков', files: ['src/hooks/queue.ts'] });
    makeRecord(root, { id: 'D-2026-10-21-T008', task: 'T-008', title: 'Подпись вебхука проверяется', keywords: ['вебхук', 'инвалидация', 'подпись'] });
    makeRecord(root, { id: 'D-2026-10-21-T009', task: 'T-009', title: 'Отклонённая инвалидация вебхуком', status: 'rejected' });
    for (const d of ['11', '12', '13', '14']) makeRecord(root, { id: `D-2026-10-${d}-T010`, task: 'T-010', title: `Внешний сервис ${d}` });
    const card = {
      ...readTask(root, 'T-003'),
      builds_on: [{ decision: 'D-2026-10-20-T004', reason: 'формат' }],
      body: '## Задача\nКогда внешний сервис шлёт вебхук, инвалидация кэша по ключу, подпись проверять. Смотри D-2026-10-21-T006 и src/hooks/queue.ts.\n',
    };
    const { records } = listRecordsWithMain(root);
    const tasks = [readTask(root, 'T-002'), readTask(root, 'T-003'), readTask(root, part.id)];
    const c = startCandidates(card, records, { tasks, titleOf: (id) => (id === 'T-002' ? 'Кэш ответов API' : undefined) });
    expect(c.map((x) => [x.record?.id, x.group, x.why])).toEqual([
      ['D-2026-10-21-T005', 0, ['входит в эту задачу']],
      ['D-2026-10-21-T006', 1, ['названа в карточке']],
      // T-003 is «связана с» T-001 (T-244): its record before the files and the words
      ['D-2026-10-15-T001', 2, ['эта задача связана с ней']],
      ['D-2026-10-21-T007', 3, ['файл src/hooks/queue.ts']],
      // the three rarest words shown; «проверять» finds «проверяется» by its stem
      ['D-2026-10-21-T008', 4, ['слова: инвалидация, подпись, проверять']],
    ]);
    // the draft of the parent task and the footing are not candidates; «внешний сервис» is in every T-010 record: too common
    expect(c.map((x) => x.record?.id)).not.toContain('D-2026-10-18-T002');
    expect(renderCandidate(c[1])).toBe('- 2026-10-21 · T-006 · D-2026-10-21-T006 «Названная запись» — Решение для T-006 · почему: названа в карточке');
    // INDEX.md lines stand for the made ones; lines of work outside tasks are candidates by words too
    const withIndex = startCandidates(card, records, {
      tasks,
      indexLines: new Map([['D-2026-10-21-T006', '2026-10-21 · T-006 «Запись» · D-2026-10-21-T006 «Названная запись» — строка из оглавления']]),
      outsideLines: ['2026-10-22 · вне задач — инвалидация кэша по вебхуку без подписи'],
    });
    expect(withIndex.find((x) => x.record?.id === 'D-2026-10-21-T006')?.line).toBe('2026-10-21 · T-006 «Запись» · D-2026-10-21-T006 «Названная запись» — строка из оглавления');
    expect(withIndex.find((x) => !x.record)).toMatchObject({ group: 4, line: '2026-10-22 · вне задач — инвалидация кэша по вебхуку без подписи' });
    expect(startCandidates(card, records, { tasks, max: 2 })).toHaveLength(2);
  });

  // T-190: the owner's words of speech are common in the cards, forms of one word are one word, at most 5 word lines
  const METALS = ['кобальт', 'никелевый', 'вольфрам', 'цинковый', 'оловянный', 'свинцовый', 'титановый', 'ванадий', 'марганец', 'кадмиевый', 'литиевый', 'натриевый', 'бериллий', 'галлиевый'];
  const filler = (base: Task, n: number, speech = 'меня такое бесит'): Task[] =>
    Array.from({ length: n }, (_, i) => ({ ...base, id: `T-${200 + i}`, title: `Дело номер ${i}`, related: [], body: `## Задача\nДело номер ${i}: ${speech}\n` }));

  it('candidates by words: speech words common in the cards weigh nothing, forms of one word count once, at most 5 lines', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-21-T011', task: 'T-011', title: 'Меня такое устраивает' });
    makeRecord(root, { id: 'D-2026-10-21-T012', task: 'T-012', title: 'Переключение: переключился сам' });
    makeRecord(root, { id: 'D-2026-10-21-T013', task: 'T-013', title: 'Окно настроек модели', keywords: ['окно настроек'] });
    for (let i = 0; i < 7; i++) makeRecord(root, { id: `D-2026-10-2${i}-T02${i}`, task: `T-02${i}`, title: `Сплав: ${METALS[2 * i]} и ${METALS[2 * i + 1]}` });
    const base = readTask(root, 'T-003');
    const card = { ...base, related: [], body: `## Задача\nМеня такое бесит: переключение, переключился, переключаюсь; окно настроек модели; ${METALS.join(', ')}\n` };
    const tasks = [card, ...filler(base, 30)];
    const { records } = listRecordsWithMain(root);
    const c = startCandidates(card, records, { tasks });
    const words = c.filter((x) => x.group === 4).map((x) => x.record?.id);
    // «меня», «такое» are in every other card; «переключение», «переключился», «переключаюсь» are one word
    expect(words).not.toContain('D-2026-10-21-T011');
    expect(words).not.toContain('D-2026-10-21-T012');
    expect(words).toContain('D-2026-10-21-T013');
    // eight records share two rare words each: the five newest of the weightiest ones
    expect(words).toHaveLength(5);
    // cards that do not speak so: «меня» and «такое» are rare, as they were when only the records counted
    const speech = { ...card, body: '## Задача\nМеня такое бесит\n' };
    const ids = (ts: Task[]) => startCandidates(speech, records, { tasks: [speech, ...ts] }).map((x) => x.record?.id);
    expect(ids(filler(base, 30, 'тихое дело'))).toEqual(['D-2026-10-21-T011']);
    expect(ids(filler(base, 30))).toEqual([]);
  });

  it('candidates of «связана с»: the standing records of the linked tasks, before the word lines (T-244) and within the cap', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-21-T030', task: 'T-030', title: 'Старая запись связанной', status: 'superseded' });
    makeRecord(root, { id: 'D-2026-10-22-T030', task: 'T-030', title: 'Новая запись связанной', supersedes: ['D-2026-10-21-T030'] });
    makeRecord(root, { id: 'D-2026-10-22-T031', task: 'T-031', title: `Сплав: ${METALS[0]} и ${METALS[1]}` });
    const base = readTask(root, 'T-003');
    const card = { ...base, related: ['T-030'], body: `## Задача\n${METALS[0]}, ${METALS[1]}\n` };
    const { records } = listRecordsWithMain(root);
    const c = startCandidates(card, records, { tasks: [card, ...filler(base, 30)] });
    expect(c.map((x) => [x.record?.id, x.group])).toEqual([
      ['D-2026-10-22-T030', 2],
      ['D-2026-10-22-T031', 4],
    ]);
    expect(renderCandidate(c[0])).toMatch(/ · почему: эта задача связана с ней$/);
    // the cap cuts the word line first
    expect(startCandidates(card, records, { tasks: [card, ...filler(base, 30)], max: 1 }).map((x) => x.record?.id)).toEqual(['D-2026-10-22-T030']);
  });
});

describe('session start: what a record stands on (T-177)', () => {
  const BASIS = ['## На чём стоит', '- вкус: кэш живёт в процессе', '- факт: два процесса делят ключ (замер 21.10)', '- допущение: второй процесс не появится', ''].join('\n');

  it('a footing tells its facts and assumptions, not its tastes; the short form cuts them', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Кэш в процессе', body: `## Решение\nКэш в процессе.\n\n${BASIS}` });
    const card = { ...readTask(root, 'T-003'), builds_on: [{ decision: 'D-2026-10-20-T001', reason: '' }] };
    const { records } = listRecordsWithMain(root);
    const [f] = footings(card, records);
    expect(renderFooting(f, records, root)).toBe(
      [
        '- D-2026-10-20-T001 «Кэш в процессе» · 20.10.2026 · действует — Кэш в процессе.',
        '  факт: два процесса делят ключ (замер 21.10)',
        '  допущение: второй процесс не появится',
        '  запись: .qed/decisions/D-2026-10-20-T001.md',
      ].join('\n'),
    );
    const long = { ...f, record: { ...f.record, body: `## Решение\nx\n\n## На чём стоит\n- факт: ${'очень '.repeat(40)}долго (замер)\n` } };
    const short = renderFooting(long, records, root, undefined, true).split('\n')[1];
    expect(short.length).toBeLessThanOrEqual(102);
    expect(short).toMatch(/^ {2}факт: очень .*…$/);
  });

  it('a disputed record: the point and its mark, how many tasks stand on it, where to read it; settled — one line; no basis — what to read', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Кэш в процессе', body: `## Решение\nКэш в процессе.\n\n${BASIS}` });
    makeRecord(root, { id: 'D-2026-10-22-T002', task: 'T-002', title: 'Ключ с заголовком', body: '## Решение\nx\n\n## Опирался на\n- D-2026-10-20-T001 «Кэш в процессе»\n' });
    const tasks = [readTask(root, 'T-001'), { ...readTask(root, 'T-002'), builds_on: [{ decision: 'D-2026-10-20-T001', reason: '' }] }, readTask(root, 'T-003')];
    const { records } = listRecordsWithMain(root);
    const ctx = { pool: records, tasks, task: 'T-003', root, titleOf: (id: string) => records.find((r) => r.id === id)?.title };
    const c = { decision: 'D-2026-10-20-T001', reason: 'один процесс → тут два', point: 'два процесса делят ключ', basis: 'fact' as const, source: 'замер 21.10' };
    // T-002 builds on it and its record relied on it: one task
    expect(standingOn('D-2026-10-20-T001', tasks, records, 'T-003')).toBe(1);
    expect(renderConflict(c, {}, ctx)).toBe(
      [
        '- D-2026-10-20-T001 «Кэш в процессе» · 20.10.2026 · действует — один процесс → тут два',
        '  спорит с фактом — факт: два процесса делят ключ (замер 21.10)',
        '  на нём стоит 1 задача',
        '  запись: .qed/decisions/D-2026-10-20-T001.md',
      ].join('\n'),
    );
    expect(renderConflict({ decision: 'D-2026-10-20-T001', reason: '' }, {}, { ...ctx, tasks: [] }).split('\n')[1]).toBe(
      '  основа не записана — выведи её из «Что опровергнет решение», `revisit_when` и «Не проверено» записи',
    );
    expect(renderConflict(c, { 'D-2026-10-20-T001': 'D-2026-10-22-T002' }, ctx)).toBe(
      '- D-2026-10-20-T001 «Кэш в процессе» · уже пересмотрено в D-2026-10-22-T002 «Ключ с заголовком»: тревога снята — один процесс → тут два',
    );
    expect(renderConflict(c, { 'D-2026-10-20-T001': '' }, ctx)).toBe('- D-2026-10-20-T001 «Кэш в процессе» · уже пересмотрено: тревога снята — один процесс → тут два');
    expect(renderConflict({ decision: 'D-2099-01-01-T009', reason: 'r' }, {}, ctx)).toBe('- D-2099-01-01-T009 · записи нет — r');
  });
});
