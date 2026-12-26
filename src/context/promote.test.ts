import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { worktreeAdd } from '../shared/git.js';
import { readRecord, writeRecord } from '../shared/store.js';
import { memoryRepoRoot, promoteTask, renderPromote } from './promote.js';
import { fixtureRepo, makeRecord, tmpDir } from './helpers-testkit.js';

const TITLE = 'Markdown-файл на сущность с YAML frontmatter вместо SQLite';
const WHY = 'Markdown-файл на сущность с YAML frontmatter: человек читает, git мержит построчно, параллельные worktree пишут разные файлы.';

function homes(): NodeJS.ProcessEnv {
  return { QED_HOME: tmpDir('qed-home-'), QED_CLAUDE_HOME: tmpDir('qed-claude-home-') };
}

describe('promote', () => {
  it('writes the journal line idempotently; Claude Code\'s memory of the project gets nothing (T-059)', () => {
    const root = fixtureRepo();
    const env = homes();
    const res = promoteTask(root, 'T-001', env);
    expect(res.promoted).toEqual([{ id: 'D-2026-10-15-T001', title: TITLE, log: 'added' }]);
    expect(res.skipped).toEqual([]);

    const logFile = path.join(env.QED_HOME!, 'log.md');
    expect(res.logFile).toBe(logFile);
    expect(fs.readFileSync(logFile, 'utf8')).toBe(`15.10.2026 · repo · T-001 «Хранилище задач и решений в репо» · ${TITLE} · потому что ${WHY} · D-2026-10-15-T001\n`);
    // no decision_*.md, no MEMORY.md line: the table of contents of the project is .qed/INDEX.md
    expect(fs.readdirSync(env.QED_CLAUDE_HOME!)).toEqual([]);

    const again = promoteTask(root, 'T-001', env);
    expect(again.promoted[0]).toMatchObject({ log: 'exists' });
    expect(fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
    const ref = 'D-2026-10-15-T001 «Markdown-файл на сущность с YAML frontmatter…»';
    expect(renderPromote(again)).toEqual([`${ref}: уже есть в общем журнале (${logFile})`]);
    expect(renderPromote(res)).toEqual([`${ref}: добавлена в общий журнал (${logFile})`]);
  });

  it('skips records that are not reusable or not accepted/provisional', () => {
    const root = fixtureRepo();
    const env = homes();
    const draft = readRecord(root, 'D-2026-10-18-T002');
    writeRecord(root, { ...draft, reusable: true });
    makeRecord(root, { id: 'D-2026-10-20-T002', task: 'T-002', status: 'provisional', reusable: true, title: 'Пробное решение', tags: ['x'] });
    makeRecord(root, { id: 'D-2026-10-20-T002-2', task: 'T-002', status: 'accepted', reusable: false });
    const res = promoteTask(root, 'T-002', env);
    expect(res.promoted.map((p) => p.id)).toEqual(['D-2026-10-20-T002']);
    expect(res.skipped).toEqual([
      { id: 'D-2026-10-18-T002', reason: 'статус «черновик», а нужен «действует» или «временная»' },
      { id: 'D-2026-10-20-T002-2', reason: 'не отмечена «для других проектов»' },
    ]);
    const titleOf = (id: string) => ({ 'D-2026-10-18-T002': 'Map с TTL внутри процесса вместо Redis', 'T-003': 'Инвалидация кэша по вебхуку' })[id];
    expect(renderPromote(res, titleOf).slice(-2)).toEqual([
      'D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis»: пропущена — статус «черновик», а нужен «действует» или «временная»',
      'D-2026-10-20-T002-2: пропущена — не отмечена «для других проектов»',
    ]);
    expect(renderPromote(promoteTask(root, 'T-003', env), titleOf)).toEqual([
      'T-003 «Инвалидация кэша по вебхуку»: нет записей «для других проектов» среди действующих и временных — в журнал ничего не ушло',
    ]);
    expect(() => promoteTask(root, 'T-999', env)).toThrow(/T-999/);
  });

  it('a broken card does not stop promote: the journal line carries the number alone', () => {
    const root = fixtureRepo();
    const env = homes();
    fs.writeFileSync(path.join(root, '.qed', 'tasks', 'T-001.md'), 'no frontmatter', 'utf8');
    const res = promoteTask(root, 'T-001', env);
    expect(res.promoted.map((p) => p.id)).toEqual(['D-2026-10-15-T001']);
    expect(fs.readFileSync(path.join(env.QED_HOME!, 'log.md'), 'utf8')).toMatch(/^15\.10\.2026 · repo · T-001 · /);
  });

  it('appends to an existing journal without a trailing newline and dedups by id', () => {
    const root = fixtureRepo();
    const env = homes();
    fs.mkdirSync(env.QED_HOME!, { recursive: true });
    fs.writeFileSync(path.join(env.QED_HOME!, 'log.md'), '01.01.2026 · other · T-009 · x · потому что y · D-2026-01-01-T009', 'utf8');
    promoteTask(root, 'T-001', env);
    const log = fs.readFileSync(path.join(env.QED_HOME!, 'log.md'), 'utf8').split('\n');
    expect(log).toHaveLength(3);
    expect(log[1]).toMatch(/^15\.10\.2026 · repo · T-001 /);
  });

  it('a record of the same id from another project gets its own line; the same project’s is not repeated', () => {
    const root = fixtureRepo();
    const env = homes();
    fs.mkdirSync(env.QED_HOME!, { recursive: true });
    const logFile = path.join(env.QED_HOME!, 'log.md');
    // another project closed its T-001 on the same day: the same record id
    fs.writeFileSync(logFile, '15.10.2026 · shop-api · T-001 «Импорт статей» · PDF целиком · потому что аннотаций мало · D-2026-10-15-T001\n', 'utf8');
    expect(promoteTask(root, 'T-001', env).promoted[0].log).toBe('added');
    expect(promoteTask(root, 'T-001', env).promoted[0].log).toBe('exists');
    const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^15\.10\.2026 · repo · T-001 «Хранилище задач и решений в репо» · .* · D-2026-10-15-T001$/);
  });

  it('memoryRepoRoot of a linked worktree is the main checkout; non-git folders map to themselves', () => {
    const root = fixtureRepo();
    const wt = path.join(root, '.qed', 'wt', 'T-002');
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    worktreeAdd(root, wt, 'qed/T-002');
    expect(memoryRepoRoot(wt).toLowerCase()).toBe(path.resolve(root).toLowerCase());
    expect(memoryRepoRoot(root).toLowerCase()).toBe(path.resolve(root).toLowerCase());
    const plain = fixtureRepo({ git: false });
    expect(memoryRepoRoot(plain)).toBe(path.resolve(plain));
  });
});
