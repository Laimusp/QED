import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { answerOf, writeAnswer } from '../shared/answer.js';
import { branchExists, commit, git, gitOk, headHash, isDirty } from '../shared/git.js';
import { appendNote, claimsDone } from '../shared/schema.js';
import { readTask, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { isolateHome, putRecord, read, runCli, writeFile } from './testkit.js';
import { lines, scenario, SLOW, worktreeScenario } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('done in a linked worktree: answers and conflicts (SPEC §«Параллельная работа»)', SLOW, () => {
  it('Claude’s last answer to the person goes into the card before the commit and reaches main with it (T-066, T-140)', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    // the first report with the closing line, then the result the person went on to in another session: the newest wins
    const report = 'Кэш работает: TTL 60 с.\n\nТебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
    const final = 'Кэш работает: TTL 30 с.\n\n## Как пользоваться\nTTL — в `config.yaml`.\n\nТебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
    writeAnswer(wt, { session_id: 's1', task: 'T-001', turn: 'user', last: { text: report, at: '2026-10-21T10:00:00.000Z' }, closing: { text: report, at: '2026-10-21T10:00:00.000Z' } });
    writeAnswer(wt, { session_id: 's2', task: 'T-001', turn: 'other', last: { text: final, at: '2026-10-21T11:00:00.000Z' } });
    const r = done(wt, 'T-001');
    expect(r.lines[1]).toBe('последний ответ агента: сохранён в карточку');
    for (const l of r.lines) expect(claimsDone(l)).toBe(false);
    expect(answerOf(readTask(main, 'T-001').body)).toBe('Кэш работает: TTL 30 с.\n\n### Как пользоваться\nTTL — в `config.yaml`.');
    expect(isDirty(main)).toBe(false);
  });

  it('no answer files: the card stays without the section and no line is said', () => {
    const root = scenario();
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(root, 'T-001');
    expect(answerOf(r.task.body)).toBeNull();
    expect(r.lines.some((l) => l.includes('ответ Claude'))).toBe(false);
  });

  it('qed answer: a closed card is written where the command runs and keeps `updated`; an open one — in its worktree; empty refused', async () => {
    const { main, wt } = worktreeScenario();
    const before = readTask(main, 'T-001');
    // the task is in work in its worktree: the command from main writes there
    let r = await runCli(['answer', 'T-001', '--text', 'Отчёт в работе.', '--repo', main]);
    expect(r.error).toBeNull();
    expect(r.stdout).toBe('T-001 «Задача в worktree»: ответ агента записан в карточку (1 строка)\n');
    expect(answerOf(readTask(wt, 'T-001').body)).toBe('Отчёт в работе.');
    expect(answerOf(readTask(main, 'T-001').body)).toBeNull();
    // a closed card: no worktree — the checkout of the command, `updated` as it was
    writeTask(main, { ...before, status: 'done' }, { touch: false });
    r = await runCli(['answer', 'T-001', '--text', '## Итог\nСделано так.\n\nТебе: закрыть задачу — кнопка «Готово».', '--repo', main]);
    expect(r.error).toBeNull();
    const closed = readTask(main, 'T-001');
    expect(answerOf(closed.body)).toBe('### Итог\nСделано так.');
    expect(closed.updated).toBe(before.updated);
    r = await runCli(['answer', 'T-001', '--text', 'Тебе: закрыть задачу — кнопка «Готово».', '--repo', main]);
    expect(r.error).toBeInstanceOf(ValidationFailure);
    expect((r.error as ValidationFailure).lines).toEqual(['T-001 «Задача в worktree»: ответ пустой — записывать нечего']);
  });

  it('conflict → main untouched; the main branch is merged into the worktree with the conflict left for its session (T-117)', () => {
    const { main, wt } = worktreeScenario();
    writeFile(main, 'c.txt', 'main version\n');
    commit(main, 'main edits c.txt');
    const head = headHash(main);
    writeFile(wt, 'c.txt', 'branch version\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', branch: 'qed/T-001', reason: 'conflict', state: 'conflict', files: ['c.txt'], conflicts: ['c.txt'], dir: wt });
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'backlog', merge: 'none' });
    expect(readTask(wt, 'T-001')).toMatchObject({ status: 'done', merge: 'conflict' }); // the board shows this copy
    expect(branchExists(main, 'qed/T-001')).toBe(true);
    // main: not a byte, not a ref — the merge was made in git's object store
    expect(headHash(main)).toBe(head);
    expect(isDirty(main)).toBe(false);
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(read(path.join(main, 'c.txt'))).toBe('main version\n');
    // the worktree: main merged into it, the conflict open for the session
    expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt).code).toBe(0);
    expect(read(path.join(wt, 'c.txt'))).toMatch(/^<<<<<<< /m);
    expect(r.index).toBeNull();
    expect(r.warnings).toEqual([
      `ветка qed/T-001 не влита в main: конфликт в c.txt — основная ветка уже влита в рабочую копию ${wt}: объедини обе правки по смыслу, ничего не выбрасывая, проверки проекта, git add -A, git commit --no-edit, снова qed done T-001`,
    ]);
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: конфликт с основной веткой — ветка qed/T-001 не влита');
    expect(r.lines).toContain('INDEX.md не обновлён — ветка не влита');
    // a repeated `qed done` before the conflict is resolved says what to do and touches nothing
    expect(lines(() => done(wt, 'T-001'))).toEqual([
      'T-001 «Задача в worktree»: в рабочей копии не закончено слияние основной ветки — конфликт в c.txt: объедини обе правки по смыслу, ничего не выбрасывая, проверки проекта, git add -A, git commit --no-edit, затем снова qed done T-001',
    ]);
    expect(headHash(main)).toBe(head);
  });

  it('T-238: a waiting branch whose card main changed meanwhile goes to its session with the conflict, not to a silent «не влита»', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'c.txt', 'branch version\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const sessionNote = '19.11.2026 09:00 — заметка сессии';
    writeTask(wt, { ...readTask(wt, 'T-001'), body: appendNote(readTask(wt, 'T-001').body, sessionNote) });
    // the closing waits (main busy): `merge: waiting` goes into the worktree card, uncommitted
    gitOk(['checkout', '-q', '--detach'], main);
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'pending', reason: 'busy', state: 'waiting' });
    gitOk(['checkout', '-q', 'main'], main);
    expect(gitOk(['status', '--porcelain'], wt)).toBe('M .qed/tasks/T-001.md');
    // meanwhile main changes the same card (the link search's commit: tags and a note) and the same code
    const linkNote = '19.11.2026 09:16 — из памяти проекта (поиск связей): заметка доски';
    writeTask(main, { ...readTask(main, 'T-001'), tags: ['связи'], body: appendNote(readTask(main, 'T-001').body, linkNote) });
    writeFile(main, 'c.txt', 'main version\n');
    commit(main, 'main edits the card and c.txt');
    const head = headHash(main);
    // the board's next try («Влить ветку» runs the same): git refused to merge main over the card → `pending` before
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict', conflicts: ['c.txt'], dir: wt });
    expect(readTask(wt, 'T-001').merge).toBe('conflict');
    expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt).code).toBe(0);
    expect(read(path.join(wt, 'c.txt'))).toMatch(/^<<<<<<< /m);
    expect(gitOk(['log', '-1', '--format=%s', 'HEAD'], wt)).toBe('T-001: карточка задачи перед слиянием основной ветки');
    expect(headHash(main)).toBe(head);
    // the session resolves it: the branch merges, the card in main loses the flag and keeps main's tags
    writeFile(wt, 'c.txt', 'main version\nbranch version\n');
    gitOk(['add', '-A'], wt);
    gitOk(['commit', '--no-edit', '-q'], wt);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(read(path.join(main, 'c.txt'))).toBe('main version\nbranch version\n');
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
    // both notes: the session's and the link search's — the branch's card won the conflict, main's note stayed (T-238)
    expect(readTask(main, 'T-001').body).toContain(sessionNote);
    expect(readTask(main, 'T-001').body).toContain(linkNote);
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
  });

  it('T-238: the own card in conflict goes in as the branch\'s with the notes main got meanwhile', () => {
    const { main, wt } = worktreeScenario();
    const sessionNote = '19.11.2026 09:00 — заметка сессии';
    const linkNote = '19.11.2026 09:16 — из памяти проекта (поиск связей): заметка доски';
    writeTask(wt, { ...readTask(wt, 'T-001'), body: appendNote(readTask(wt, 'T-001').body, sessionNote) });
    writeTask(main, { ...readTask(main, 'T-001'), body: appendNote(readTask(main, 'T-001').body, linkNote) });
    commit(main, 'link search: a note');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    const body = readTask(main, 'T-001').body;
    expect(body).toContain(sessionNote);
    expect(body).toContain(linkNote);
    expect(body.indexOf(sessionNote)).toBeLessThan(body.indexOf(linkNote));
    expect(body).not.toMatch(/^[<=>]{7}/m);
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'none' });
  });
});
