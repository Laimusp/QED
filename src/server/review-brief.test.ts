import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addTask, isolateHome, makeRepo, writeFile } from '../core/testkit.js';
import { commit, currentTree, git, headHash, worktreeAdd } from '../shared/git.js';
import { readTask, setTaskStatus, writeRecord, writeTask, writeTaskStart } from '../shared/store.js';
import { DIFF_INLINE_MAX, REVIEW_REPLY_MAX, buildReviewBrief, buildReviewDelivery, collectReviewDiff } from './review-brief.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('collectReviewDiff & buildReviewBrief (T-395)', () => {
  it('collects committed, uncommitted, and untracked edits in a worktree without mutating git index and excludes lock/build/.qed files', () => {
    const main = makeRepo();
    writeFile(main, 'src/keep.ts', 'export const x = 1;\n');
    commit(main, 'base');
    const id = addTask(main, 'Новая логика кэша').id;
    commit(main, 'card');
    setTaskStatus(main, id, 'doing');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);

    // Committed edit + uncommitted edit + untracked file + excluded files
    writeFile(wt, 'src/keep.ts', 'export const x = 2;\n');
    commit(wt, 'change x');
    writeFile(wt, 'src/uncommitted.ts', 'export const y = 3;\n');
    writeFile(wt, 'package-lock.json', '{"lock":true}\n');
    writeFile(wt, 'dist/bundle.js', 'console.log(1);\n');
    writeFile(wt, 'src/app.min.js', 'minified\n');
    writeFile(wt, '.qed/notes.md', 'internal\n');

    const beforeStatus = git(['status', '--porcelain'], wt).stdout;
    const diff = collectReviewDiff(main, id);
    const afterStatus = git(['status', '--porcelain'], wt).stdout;

    // Must not mutate the worktree index!
    expect(afterStatus).toBe(beforeStatus);
    expect(diff.empty).toBe(false);
    expect(diff.truncated).toBe(false);
    expect(diff.cwd).toBe(wt);
    expect(diff.diff).toContain('export const x = 2;');
    expect(diff.diff).toContain('export const y = 3;');
    expect(diff.diff).not.toContain('package-lock.json');
    expect(diff.diff).not.toContain('dist/bundle.js');
    expect(diff.diff).not.toContain('app.min.js');
    expect(diff.diff).not.toContain('.qed/notes.md');
  });

  it('in main checkout without worktree, diffs against taskStartPath baseline so pre-existing dirty files stay out', () => {
    const main = makeRepo();
    writeFile(main, 'src/a.ts', 'export const a = 1;\n');
    commit(main, 'base');
    // Dirty file already present before task start
    writeFile(main, 'src/preexisting.ts', 'export const old = 1;\n');
    const id = addTask(main, 'Правка в основной папке').id;
    setTaskStatus(main, id, 'doing');
    writeTaskStart(main, id, { head: headHash(main)!, tree: currentTree(main), at: new Date().toISOString() });

    // No new changes yet → empty
    expect(collectReviewDiff(main, id).empty).toBe(true);

    // Edit after task start → only the new edit appears
    writeFile(main, 'src/a.ts', 'export const a = 42;\n');
    const diff = collectReviewDiff(main, id);
    expect(diff.empty).toBe(false);
    expect(diff.diff).toContain('export const a = 42;');
    expect(diff.diff).not.toContain('preexisting.ts');
  });

  it('embeds task card, criteria, builds_on decisions and truncates oversized diffs to --stat', () => {
    const main = makeRepo();
    writeFile(main, 'src/a.ts', 'const a = 1;\n');
    commit(main, 'base');
    writeRecord(main, {
      id: 'D-2026-12-20-T001',
      title: 'Общий кэш в памяти',
      date: '2026-12-20',
      task: 'T-001',
      status: 'accepted',
      class: 1,
      files: ['src/a.ts'],
      tags: [],
      keywords: ['кэш'],
      reusable: false,
      body: '## Решение\nХраним кэш в памяти процесса с TTL 60 с.\n',
    } as never);
    const id = addTask(main, 'Обновить кэш').id;
    writeTask(main, {
      ...readTask(main, id),
      status: 'doing',
      builds_on: [{ decision: 'D-2026-12-20-T001', reason: 'базовая схема' }],
      body: '## Задача\nУскорить чтение кэша.\n\n## Критерии готовности\n- [ ] Тесты зелёные\n',
    });
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);

    // Empty diff returns emptyReason
    const emptyBrief = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(emptyBrief.empty).toBe(true);
    expect(emptyBrief.emptyReason).toContain(id);

    // Normal diff includes card, criteria, builds_on, diff
    writeFile(wt, 'src/a.ts', 'const a = 2;\n');
    const normal = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(normal.empty).toBe(false);
    expect(normal.prompt).toContain('Ускорить чтение кэша.');
    expect(normal.prompt).toContain('Тесты зелёные');
    expect(normal.prompt).toContain('D-2026-12-20-T001');
    expect(normal.prompt).toContain('Храним кэш в памяти процесса');
    expect(normal.prompt).toContain('const a = 2;');

    // Huge diff (> DIFF_INLINE_MAX) switches to --stat without inline full diff
    writeFile(wt, 'src/big.txt', 'line-data-0123456789\n'.repeat(Math.ceil((DIFF_INLINE_MAX + 5000) / 21)));
    const big = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(big.empty).toBe(false);
    expect(big.prompt).toContain('git diff --stat');
    expect(big.prompt).not.toContain('## Полный diff');
  });

  it('builds analysis brief from .qed/analysis/T-NNN.md and refuses when analysis file is missing', () => {
    const main = makeRepo();
    const id = addTask(main, 'Выбор протокола').id;
    writeTask(main, { ...readTask(main, id), status: 'doing', kind: 'analysis' });

    const missing = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(missing.empty).toBe(true);
    expect(missing.kind).toBe('analysis');
    expect(missing.emptyReason).toContain(`.qed/analysis/${id}.md`);

    writeFile(main, `.qed/analysis/${id}.md`, '# Разбор\n\n## Суть\nВыбираем HTTP Streamable.\n');
    const ready = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(ready.empty).toBe(false);
    expect(ready.kind).toBe('analysis');
    expect(ready.prompt).toContain('Выбираем HTTP Streamable.');
    expect(ready.prompt).toContain('только чтение');
  });
});

describe('buildReviewDelivery (T-395)', () => {
  it('starts with /qed-review T-NNN, includes session_id, statuses, errors, and truncates oversized replies', () => {
    const longReply = 'Z'.repeat(REVIEW_REPLY_MAX + 500);
    const out = buildReviewDelivery(
      { id: 'T-042', title: 'Переход на живых субагентов', kind: 'task' },
      [
        { agent: 'codex', sessionId: 'child-codex-1', model: 'gpt-5.4', status: 'done', result: 'Найдена 1 серьёзная ошибка в src/a.ts:10.' },
        { agent: 'antigravity', sessionId: 'child-agy-2', model: 'gemini-4-neon', status: 'done', result: longReply },
        { agent: 'claude', status: 'skipped', error: 'не выполнен вход' },
      ],
    );

    expect(out.startsWith('/qed-review T-042\n')).toBe(true);
    expect(out).toContain('session_id: child-codex-1');
    expect(out).toContain('session_id: child-agy-2');
    expect(out).toContain('send_to_agent');
    expect(out).toContain('Найдена 1 серьёзная ошибка');
    expect(out).toContain('ответ обрезан');
    expect(out).toContain('статус: пропущен');
    expect(out).toContain('Причина: не выполнен вход');
  });
});
