/**
 * T-204: a merge commits QED's leftovers it meets in its way and settles a conflict in another task's card by the main
 * branch's side.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk } from '../shared/git.js';
import { readTask, taskPath, writeTask } from '../shared/store.js';
import { done } from './done.js';
import { drop } from './fsm.js';
import { mergeBatch, mergeTaskBranch, ownedPaths } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, writeFile } from './testkit.js';
import { addWorktree, SLOW } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const status = (root: string) => git(['status', '--porcelain', '--untracked-files=all'], root).stdout.trimEnd();

/** The card of `id` in `root` with `from` replaced by `to` in its text, as a hand edit (no `updated`). */
function editCard(root: string, id: string, from: string, to: string): void {
  const p = taskPath(root, id);
  const text = read(p);
  expect(text).toContain(from);
  fs.writeFileSync(p, text.replace(from, to), 'utf8');
}

describe('a merge settles QED files the main checkout left uncommitted (T-204)', SLOW, () => {
  /**
   * T-001 — a task in its worktree; T-002 — a card committed in main (five lines of text to edit apart); then an older
   * QED drops T-002 in main without a commit — the case of 07.11.
   */
  function scenario() {
    const main = makeRepo();
    addTask(main, 'Задача в копии'); // T-001
    addTask(main, 'Отменённая задача'); // T-002
    editCard(main, 'T-002', '## Задача\nОтменённая задача', '## Задача\nстрока 1\nстрока 2\nстрока 3\nстрока 4\nстрока 5');
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    return { main, wt };
  }

  it('the case of 07.11: a card dropped in main without a commit, the branch cleaned its text — merged, both changes kept, main clean', () => {
    const { main, wt } = scenario();
    drop(main, 'T-002', 'не нужна'); // the older QED: written, not committed
    expect(status(main)).toBe(' M .qed/tasks/T-002.md');
    editCard(wt, 'T-002', 'строка 2', 'строка два'); // the branch's clean-up of a snapshot
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-11-07-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true, branchDeleted: true });
    expect(status(main)).toBe('');
    const card = readTask(main, 'T-002');
    expect(card.status).toBe('dropped');
    expect(card.body).toContain('строка два');
    expect(card.body).toMatch(/отменена: не нужна/);
    expect(gitOk(['log', '--format=%s'], main)).toMatch(/QED: незакоммиченные файлы \.qed\/ основной папки — перед слиянием qed\/T-001/);
  });

  it('both sides changed the same lines of another task\'s card: the main branch\'s side wins there, the branch\'s other changes stay', () => {
    const { main, wt } = scenario();
    editCard(main, 'T-002', 'строка 1', 'строка 1 — основная');
    editCard(wt, 'T-002', 'строка 1', 'строка 1 — ветка');
    editCard(wt, 'T-002', 'строка 5', 'строка пять');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-11-07-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'no-ff' });
    const body = readTask(main, 'T-002').body;
    expect(body).toContain('строка 1 — основная');
    expect(body).not.toContain('строка 1 — ветка');
    expect(body).toContain('строка пять');
    expect(body).not.toMatch(/^[<=>]{7}/m);
    expect(status(main)).toBe('');
  });

  it('a write-up and the log left uncommitted in main, the branch changes them too: merged without waiting', () => {
    const { main, wt } = scenario();
    const facts = '\n## Факты\nа\nб\nв\n';
    writeFile(main, '.qed/analysis/T-002.md', `# T-002 — разбор\n\n## Суть\nпервая\n${facts}`);
    commit(main, 'analysis');
    gitOk(['merge', '-q', 'main'], wt);
    writeFile(main, '.qed/analysis/T-002.md', `# T-002 — разбор\n\n## Суть\nпервая, поправлена в чате\n${facts}`);
    writeFile(wt, '.qed/analysis/T-002.md', `# T-002 — разбор\n\n## Суть\nпервая\n${facts}г из ветки\n`);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-11-07-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'no-ff' });
    const text = read(path.join(main, '.qed', 'analysis', 'T-002.md'));
    expect(text).toContain('первая, поправлена в чате');
    expect(text).toContain('г из ветки');
    expect(status(main)).toBe('');
  });

  it('a file of the project uncommitted in main still holds the branch: dirty, with when it was changed last', () => {
    const { main, wt } = scenario();
    writeFile(main, 'src/a.ts', 'правка человека\n');
    writeFile(wt, 'src/a.ts', 'a\n');
    commit(wt, 'a');
    const out = mergeTaskBranch(main, 'qed/T-001', ownedPaths('T-001', []), 'merge');
    expect(out).toMatchObject({ ok: false, reason: 'dirty', files: ['src/a.ts'] });
    expect(out.ok === false && out.edited && Date.parse(out.edited)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('T-238: .gitignore lines of `qed init` uncommitted in main do not hold the branch; a person\'s line there does', () => {
    const { main, wt } = scenario();
    const base = 'a/\nb/\nc/\n';
    // a .gitignore of the project without QED's lines (its worktrees are not ignored now): only these paths go in
    writeFile(main, '.gitignore', base);
    gitOk(['commit', '-q', '-m', 'project gitignore', '--', '.gitignore'], main);
    gitOk(['merge', '-q', 'main'], wt);
    writeFile(wt, '.gitignore', base.replace('a/', 'aa/'));
    writeFile(wt, 'src/a.ts', 'a\n');
    gitOk(['add', '--', '.gitignore', 'src/a.ts'], wt);
    gitOk(['commit', '-q', '-m', 'branch edits .gitignore'], wt);
    // the lines `qed init` appends must not keep the branch waiting
    fs.appendFileSync(path.join(main, '.gitignore'), '# QED: живое состояние сессий и рабочие копии задач\n.qed/sessions/\n.qed/wt/\n');
    const merged = mergeTaskBranch(main, 'qed/T-001', ownedPaths('T-001', []), 'merge', { checks: false });
    expect(merged).toMatchObject({ ok: true, mode: 'no-ff' });
    expect(read(path.join(main, '.gitignore'))).toBe('aa/\nb/\nc/\n# QED: живое состояние сессий и рабочие копии задач\n.qed/sessions/\n.qed/wt/\n');
    expect(status(main)).toBe('');
    expect(gitOk(['log', '--format=%s'], main)).toMatch(/QED: незакоммиченные файлы \.qed\/ основной папки — перед слиянием qed\/T-001/);
    // the next branch: a person's own line in .gitignore is somebody's work — the branch waits
    const wt2 = addWorktree(main, 'T-002');
    writeFile(wt2, '.gitignore', read(path.join(main, '.gitignore')).replace('b/', 'bb/'));
    commit(wt2, 'branch 2 edits .gitignore');
    fs.appendFileSync(path.join(main, '.gitignore'), 'build/\n');
    const out = mergeTaskBranch(main, 'qed/T-002', ownedPaths('T-002', []), 'merge', { checks: false });
    expect(out).toMatchObject({ ok: false, reason: 'dirty', files: ['.gitignore'] });
  });

  it('config.yaml changed in main is somebody\'s work: not committed by the merge', () => {
    const { main, wt } = scenario();
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), '# правка человека\n');
    fs.appendFileSync(path.join(wt, '.qed', 'config.yaml'), '# правка ветки\n');
    commit(wt, 'config');
    const out = mergeTaskBranch(main, 'qed/T-001', ownedPaths('T-001', []), 'merge');
    expect(out).toMatchObject({ ok: false, reason: 'dirty', files: ['.qed/config.yaml'] });
    expect(status(main)).toBe(' M .qed/config.yaml');
  });

  it('a batch: QED leftovers in the way of any of its branches go into git once, all branches merge', () => {
    const main = makeRepo();
    addTask(main, 'Первая'); // T-001
    addTask(main, 'Вторая'); // T-002
    addTask(main, 'Чужая карточка'); // T-003
    commit(main, 'base');
    const a = addWorktree(main, 'T-001');
    const b = addWorktree(main, 'T-002');
    writeTask(main, { ...readTask(main, 'T-003'), tags: ['из основной'] }); // uncommitted in main
    editCard(b, 'T-003', '## Задача\nЧужая карточка', '## Задача\nЧужая карточка, чистка текста');
    writeFile(a, 'src/a.ts', 'a\n');
    commit(a, 'a');
    commit(b, 'b');
    const out = mergeBatch(main, [
      { id: 'T-001', branch: 'qed/T-001', owned: ownedPaths('T-001', []), message: 'Слияние ветки qed/T-001' },
      { id: 'T-002', branch: 'qed/T-002', owned: ownedPaths('T-002', []), message: 'Слияние ветки qed/T-002' },
    ], { checks: false });
    expect(out).toMatchObject({ ok: true, ids: ['T-001', 'T-002'], left: [] });
    const card = readTask(main, 'T-003');
    expect(card.tags).toEqual(['из основной']);
    expect(card.body).toContain('чистка текста');
    expect(status(main)).toBe('');
    expect(git(['log', '--format=%s'], main).stdout).toMatch(/перед слиянием пачки/);
  });
});
