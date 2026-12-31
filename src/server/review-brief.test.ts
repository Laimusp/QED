import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addTask, isolateHome, makeRepo, writeFile } from '../core/testkit.js';
import { commit, currentTree, git, headHash, worktreeAdd } from '../shared/git.js';
import { readTask, setTaskStatus, writeRecord, writeTask, writeTaskStart } from '../shared/store.js';
import {
  DIFF_INLINE_MAX,
  REVIEW_REPLY_MAX,
  buildReviewBrief,
  buildReviewDelivery,
  classifyReviewVerdict,
  collectReviewDiff,
  isReviewStale,
} from './review-brief.js';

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

describe('classifyReviewVerdict & isReviewStale (T-429)', () => {
  const task = { id: 'T-429', kind: 'task' as const };

  it('detects bold/ATX blocking headings even when followed by prose, and rejects missing/conflicting/non-trailing VERDICT: CLEAN', () => {
    // Review finding #3: bold **Серьёзные** heading + "Других замечаний нет" must NEVER be classified as clean!
    const boldFinding = classifyReviewVerdict(task, [
      {
        agent: 'codex',
        status: 'done',
        result: '**Блокирующие**\nнет\n\n**Серьёзные**\n1. Гонка в src/server/app.ts:42.\n\nДругих замечаний нет.\nVERDICT: CLEAN',
      },
    ]);
    expect(boldFinding.verdict).toBe('findings');

    const inlineBold = classifyReviewVerdict(task, [
      { agent: 'codex', status: 'done', result: '**Блокирующие**: утечка таймера в src/a.ts:10\nVERDICT: CLEAN' },
    ]);
    expect(inlineBold.verdict).toBe('findings');

    const atxFinding = classifyReviewVerdict(task, [
      { agent: 'codex', status: 'done', result: '## Серьёзные\n- Сломанный парсер\n\n## Мелкие\n- Нет' },
    ]);
    expect(atxFinding.verdict).toBe('findings');

    // Prose without explicit final VERDICT: CLEAN must yield incomplete, NOT clean
    const proseOnly = classifyReviewVerdict(task, [
      { agent: 'codex', status: 'done', result: 'Проверил diff и тесты. Проблем не найдено.' },
    ]);
    expect(proseOnly.verdict).toBe('incomplete');

    // Conflicting verdicts must yield incomplete, NOT clean
    const conflict = classifyReviewVerdict(task, [
      { agent: 'codex', status: 'done', result: 'VERDICT: FINDINGS\nVERDICT: CLEAN' },
    ]);
    expect(conflict.verdict).toBe('incomplete');

    // Non-trailing VERDICT: CLEAN followed by extra lines must yield incomplete
    const nonTrailing = classifyReviewVerdict(task, [
      { agent: 'codex', status: 'done', result: 'VERDICT: CLEAN\nКстати, тесты не запускал и есть сомнения по парсеру.' },
    ]);
    expect(nonTrailing.verdict).toBe('incomplete');

    // Explicit unambiguous trailing VERDICT: CLEAN with empty blocking sections yields clean
    const clean = classifyReviewVerdict(task, [
      {
        agent: 'codex',
        status: 'done',
        result: '**Блокирующие**\nнет\n\n**Серьёзные**\n—\n\nПроверил diff, callers и тесты.\nVERDICT: CLEAN',
      },
    ]);
    expect(clean.verdict).toBe('clean');
  });

  it('tracks exact diff treeHash and detects staleness in both worktree and branch-only tasks (review finding #16)', () => {
    const main = makeRepo();
    writeFile(main, 'src/a.ts', 'export const a = 1;\n');
    commit(main, 'base');
    const id = addTask(main, 'Проверка treeHash').id;
    commit(main, 'card');
    setTaskStatus(main, id, 'doing');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);
    writeFile(wt, 'src/a.ts', 'export const a = 2;\n');
    commit(wt, 'task edit');

    const brief1 = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(brief1.empty).toBe(false);
    expect(brief1.treeHash).toBeTruthy();
    expect(isReviewStale({ mainRoot: main, task: { id, kind: 'task' }, treeHash: brief1.treeHash })).toBe(false);

    // Editing a `.qed/` file does NOT invalidate code review
    writeFile(wt, '.qed/notes.md', 'internal note\n');
    expect(isReviewStale({ mainRoot: main, task: { id, kind: 'task' }, treeHash: brief1.treeHash })).toBe(false);

    // Editing real code invalidates review immediately
    writeFile(wt, 'src/a.ts', 'export const a = 3;\n');
    expect(isReviewStale({ mainRoot: main, task: { id, kind: 'task' }, treeHash: brief1.treeHash })).toBe(true);

    // Remove worktree while keeping branch `qed/<id>` (branch-only review target)
    commit(wt, 'task edit 2');
    git(['worktree', 'remove', '--force', wt], main);
    const branchBrief = buildReviewBrief({ mainRoot: main, task: readTask(main, id) });
    expect(branchBrief.empty).toBe(false);
    expect(branchBrief.treeHash).toBeTruthy();
    expect(isReviewStale({ mainRoot: main, task: { id, kind: 'task' }, treeHash: branchBrief.treeHash })).toBe(false);

    // Moving the branch head makes the branch-only review stale
    git(['checkout', `qed/${id}`], main);
    writeFile(main, 'src/a.ts', 'export const a = 4;\n');
    commit(main, 'branch edit 3');
    git(['checkout', '-'], main);
    expect(isReviewStale({ mainRoot: main, task: { id, kind: 'task' }, treeHash: branchBrief.treeHash })).toBe(true);
  });
});
