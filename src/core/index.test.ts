import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../shared/git.js';
import { revisionsIn } from '../shared/schema.js';
import { readRecord } from '../shared/store.js';
import { INDEX_ABOUT, buildIndex, formatIndexLine, readLog, renderIndex, revisedLines, syncRevisions, withRevisedSection, writeIndex } from './index.js';
import { addLog, addLogBatch } from './log.js';
import { addTask, bodyFor, makeRepo, putRecord, read, writeFile } from './testkit.js';

/** A record body that revises `ids` in part («Пересматривает»). */
function revising(lines: string[]): string {
  return `${bodyFor(0)}\n## Пересматривает\n${lines.join('\n')}\n`;
}

describe('index — the table of contents of decisions', () => {
  it('a line per record, newest first: date · task «title» · record «choice» — the first line of «Решение»', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API');
    addTask(root, 'Сброс кэша');
    putRecord(root, { id: 'D-2026-10-10-T001', task: 'T-001', files: ['a.txt'], title: 'Старое "решение"' });
    putRecord(root, { id: 'D-2026-10-12-T002', task: 'T-002', cls: 1 });
    putRecord(root, { id: 'D-2026-10-12-T002-2', task: 'T-002', cls: 2, status: 'provisional' });

    const entries = buildIndex(root);
    expect(entries.map((e) => e.id)).toEqual(['D-2026-10-12-T002-2', 'D-2026-10-12-T002', 'D-2026-10-10-T001']);
    expect(formatIndexLine(entries[2])).toBe('2026-10-10 · T-001 «Кэш ответов API» · D-2026-10-10-T001 «Старое "решение"» — Map с TTL 60 с внутри процесса.');
    expect(formatIndexLine(entries[1])).toBe('2026-10-12 · T-002 «Сброс кэша» · D-2026-10-12-T002 «Map с TTL внутри процесса вместо Redis» — Map с TTL 60 с.');
    expect(formatIndexLine(entries[0])).toBe('2026-10-12 · T-002 «Сброс кэша» · D-2026-10-12-T002-2 «Map с TTL внутри процесса вместо Redis» — Map с TTL 60 с. · временная');
    // a multi-line YAML title stays on one line; a card that is gone leaves the number alone
    expect(formatIndexLine({ ...entries[1], title: 'Первая\nвторая', task_title: '' })).toBe('2026-10-12 · T-002 · D-2026-10-12-T002 «Первая вторая» — Map с TTL 60 с.');

    const r = writeIndex(root);
    expect(r.path).toBe(path.join(root, '.qed', 'INDEX.md'));
    const text = read(r.path);
    expect(text.startsWith(`# QED — записи решений\n\n${INDEX_ABOUT}\n\n2026-10-12 · T-002 «Сброс кэша» · D-2026-10-12-T002-2`)).toBe(true);
    // contract with `qed link` (src/context/link.ts readIndexLines): record lines are found by the D-id, the first one is the record's
    const withId = text.split('\n').filter((l) => /\bD-\d{4}-\d{2}-\d{2}-T\d{3,}/.test(l));
    expect(withId.map((l) => /\bD-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?/.exec(l)?.[0])).toEqual(['D-2026-10-12-T002-2', 'D-2026-10-12-T002', 'D-2026-10-10-T001']);
    expect(INDEX_ABOUT).not.toMatch(/\bD-\d{4}/);
    expect(renderIndex([])).toBe('# QED — записи решений\n');
  });

  it('marks: «заменена → …» from supersedes, «пункт пересмотрен в …» from «Пересматривает»; drafts and rejected ones act on nothing', () => {
    const root = makeRepo();
    addTask(root, 'A');
    addTask(root, 'B');
    addTask(root, 'C');
    putRecord(root, { id: 'D-2026-10-10-T001', task: 'T-001', status: 'superseded' });
    putRecord(root, { id: 'D-2026-10-11-T001', task: 'T-001' });
    putRecord(root, { id: 'D-2026-10-12-T002', task: 'T-002', supersedes: ['D-2026-10-10-T001'], body: revising(['- D-2026-10-11-T001: ключ кэша теперь с Authorization']) });
    putRecord(root, { id: 'D-2026-10-13-T003', task: 'T-003', status: 'rejected', supersedes: ['D-2026-10-11-T001'], body: revising(['- D-2026-10-11-T001: не так']) });
    const line = (id: string) => formatIndexLine(buildIndex(root).find((e) => e.id === id)!);
    expect(line('D-2026-10-10-T001')).toMatch(/ · заменена → D-2026-10-12-T002$/);
    expect(line('D-2026-10-11-T001')).toMatch(/ — Map с TTL 60 с внутри процесса\. · пункт пересмотрен в D-2026-10-12-T002$/);
    expect(line('D-2026-10-13-T003')).toMatch(/ · отклонена$/);
    // the status alone, without a known replacement
    putRecord(root, { id: 'D-2026-10-09-T003', task: 'T-003', status: 'superseded' });
    expect(line('D-2026-10-09-T003')).toMatch(/ · заменена$/);
  });

  it('writes «Пересмотрено» into the revised record: the body only, the frontmatter byte for byte, idempotent', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'A');
    addTask(root, 'B');
    const oldPath = putRecord(root, { id: 'D-2026-10-11-T001', task: 'T-001', tags: ['кэш'] });
    const before = read(oldPath);
    putRecord(root, { id: 'D-2026-10-12-T002', task: 'T-002', title: 'Ключ кэша с Authorization', body: revising(['- D-2026-10-11-T001: ключ кэша теперь с Authorization']) });
    const r = writeIndex(root);
    expect(r.revised).toEqual(['.qed/decisions/D-2026-10-11-T001.md']);
    const after = read(oldPath);
    const fm = (s: string) => s.slice(0, s.indexOf('\n---', 4) + 4);
    expect(fm(after)).toBe(fm(before));
    expect(after.endsWith('## Пересмотрено\n- 12.10.2026 D-2026-10-12-T002 «Ключ кэша с Authorization»: ключ кэша теперь с Authorization\n')).toBe(true);
    expect(after.startsWith(before.trimEnd())).toBe(true);
    // again: nothing to write
    expect(writeIndex(root).revised).toEqual([]);
    expect(read(oldPath)).toBe(after);
    // a second revision joins the section, oldest first; a line naming the record alone takes the reviser's first line
    putRecord(root, { id: 'D-2026-10-14-T002', task: 'T-002', title: 'Ещё раз', body: revising(['- D-2026-10-11-T001']) });
    expect(writeIndex(root).revised).toEqual(['.qed/decisions/D-2026-10-11-T001.md']);
    expect(read(oldPath).match(/## Пересмотрено\n([\s\S]*)$/)![1]).toBe(
      '- 12.10.2026 D-2026-10-12-T002 «Ключ кэша с Authorization»: ключ кэша теперь с Authorization\n- 14.10.2026 D-2026-10-14-T002 «Ещё раз»: Map с TTL 60 с внутри процесса.\n',
    );
    expect(readRecord(root, 'D-2026-10-11-T001').tags).toEqual(['кэш']);
    // T-244: two lines of one record about it — both points reach the mark
    putRecord(root, {
      id: 'D-2026-10-12-T002',
      task: 'T-002',
      title: 'Ключ кэша с Authorization',
      body: revising(['- D-2026-10-11-T001: ключ кэша теперь с Authorization', '- D-2026-10-11-T001: TTL — 30 с, а не 60']),
    });
    writeIndex(root);
    expect(read(oldPath)).toContain('- 12.10.2026 D-2026-10-12-T002 «Ключ кэша с Authorization»: ключ кэша теперь с Authorization; TTL — 30 с, а не 60\n');
  });

  it('«Пересматривает»: ids with what holds now; one entry per id, its lines joined (T-244); the section replaced in place, other sections kept', () => {
    expect(revisionsIn('## Пересматривает\n- D-2026-10-11-T001: пункт про ключ — теперь с Authorization\n- D-2026-10-12-T002 и D-2026-10-13-T003 — без кэша\n- D-2026-10-11-T001: ещё раз\n- D-2026-10-11-T001\n')).toEqual([
      { id: 'D-2026-10-11-T001', text: 'пункт про ключ — теперь с Authorization; ещё раз' },
      { id: 'D-2026-10-12-T002', text: 'и — без кэша' },
      { id: 'D-2026-10-13-T003', text: 'и — без кэша' },
    ]);
    expect(revisionsIn('## Решение\nD-2026-10-11-T001\n')).toEqual([]);
    expect(withRevisedSection('## Решение\nx\n\n## Пересмотрено\n- старое\n\n## Хвост\ny\n', ['- новое'])).toBe('## Решение\nx\n\n## Пересмотрено\n- новое\n\n## Хвост\ny\n');
    expect(withRevisedSection('## Решение\nx\n', ['- новое'])).toBe('## Решение\nx\n\n## Пересмотрено\n- новое\n');
    expect(revisedLines({ ...readlessRecord('D-2026-10-11-T001') }, [])).toEqual([]);
  });

  it('lines of work outside tasks (`qed log`) go into the index by date, records first on one day', () => {
    const root = makeRepo();
    addTask(root, 'A');
    putRecord(root, { id: 'D-2026-10-12-T001', task: 'T-001' });
    writeFile(root, '.qed/log.md', '# QED — работа вне задач\n\n2026-10-11 · починили сброс кэша при выходе · файлы: src/cache.ts\n2026-10-12 · правило: тесты без сети\nстрока, которую писал человек\n');
    expect(readLog(root)).toEqual([
      { date: '2026-10-11', text: 'починили сброс кэша при выходе', files: ['src/cache.ts'] },
      { date: '2026-10-12', text: 'правило: тесты без сети', files: [] },
    ]);
    const lines = read(writeIndex(root).path).split('\n').filter((l) => /^\d{4}-/.test(l));
    expect(lines).toEqual([
      '2026-10-12 · T-001 «A» · D-2026-10-12-T001 «Map с TTL внутри процесса вместо Redis» — Map с TTL 60 с внутри процесса.',
      '2026-10-12 · вне задач — правило: тесты без сети',
      '2026-10-11 · вне задач — починили сброс кэша при выходе · файлы: src/cache.ts',
    ]);
  });

  it('qed log: the line, the index, one commit of these files only — whatever else is staged stays staged', () => {
    const root = makeRepo();
    writeFile(root, 'other.txt', 'x\n');
    git(['add', 'other.txt'], root);
    const r = addLog(root, '  починили   сброс кэша  ', ['src\\cache.ts']);
    expect(r.entry).toMatchObject({ text: 'починили сброс кэша', files: ['src/cache.ts'] });
    expect(r.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(['show', '--name-only', '--format=%s', 'HEAD'], root).stdout.split('\n').filter(Boolean)).toEqual(['qed log: починили сброс кэша', '.qed/INDEX.md', '.qed/log.md']);
    expect(git(['diff', '--cached', '--name-only'], root).stdout.trim()).toBe('other.txt');
    expect(read(r.index)).toMatch(/\n\d{4}-\d{2}-\d{2} · вне задач — починили сброс кэша · файлы: src\/cache\.ts\n$/);
    expect(() => addLog(root, '   ')).toThrow(/текст пуст/);
    expect(() => addLog(root, 'x'.repeat(301))).toThrow(/длиннее 300/);
    // outside git: the files only
    const plain = makeRepo({ git: false });
    expect(addLog(plain, 'вне git').commit).toBeNull();
    expect(fs.readFileSync(path.join(plain, '.qed', 'log.md'), 'utf8')).toMatch(/· вне git\n$/);
  });

  it('qed log --batch: several lines, one commit; a line already there is left out; nothing new — no commit', () => {
    const root = makeRepo();
    addLog(root, 'из чата «Товар»: факт: старое');
    const r = addLogBatch(root, [{ text: 'из чата «Товар»: факт: старое' }, { text: ' из чата «Товар»:  факт: новое ', files: ['src\\a.ts'] }, { text: 'второе' }], { message: 'qed chat-notes: 2 из чата «Товар»' });
    expect(r.written.map((e) => e.text)).toEqual(['из чата «Товар»: факт: новое', 'второе']);
    expect(r.repeats.map((e) => e.text)).toEqual(['из чата «Товар»: факт: старое']);
    expect(git(['show', '--name-only', '--format=%s', 'HEAD'], root).stdout.split('\n').filter(Boolean)).toEqual(['qed chat-notes: 2 из чата «Товар»', '.qed/INDEX.md', '.qed/log.md']);
    expect(readLog(root).map((e) => e.text)).toEqual(['из чата «Товар»: факт: старое', 'из чата «Товар»: факт: новое', 'второе']);
    expect(read(r.index!)).toContain('· вне задач — из чата «Товар»: факт: новое · файлы: src/a.ts');
    const head = git(['rev-parse', 'HEAD'], root).stdout.trim();
    const again = addLogBatch(root, [{ text: 'второе' }]);
    expect(again).toMatchObject({ written: [], commit: null, index: null });
    expect(git(['rev-parse', 'HEAD'], root).stdout.trim()).toBe(head);
    // refused as a whole: a broken line writes nothing
    expect(() => addLogBatch(root, [{ text: 'ок' }, { text: 'x'.repeat(301) }])).toThrow(/строка 2: текст длиннее 300/);
    expect(() => addLogBatch(root, [{ text: '  ' }])).toThrow(/строка 1: текст пуст/);
    expect(() => addLogBatch(root, { text: 'не список' })).toThrow(/не список/);
    expect(() => addLogBatch(root, [])).toThrow(/пуст/);
    expect(readLog(root)).toHaveLength(3);
  });

  it('no git needed: a plain folder gets its index', () => {
    const plain = makeRepo({ git: false });
    addTask(plain, 'A');
    putRecord(plain, { id: 'D-2026-10-10-T001', task: 'T-001', files: ['a.txt'] });
    expect(fs.existsSync(writeIndex(plain).path)).toBe(true);
    expect(syncRevisions(plain, [])).toEqual([]);
  });
});

/** A record that exists in memory only (`revisedLines` reads nothing). */
function readlessRecord(id: string) {
  return { id, task: 'T-001', date: '2026-10-11', title: 'x', class: 0 as const, status: 'accepted' as const, supersedes: [], files: [], tags: [], keywords: [], reusable: false, revisit_when: '', model: '', confidence: 'medium' as const, human_reviewed: false, body: '', path: '' };
}
