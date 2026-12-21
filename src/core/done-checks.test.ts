import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit, git, gitOk, headHash, isDirty } from '../shared/git.js';
import { claimsDone } from '../shared/schema.js';
import { readRecord, readTask } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { done } from './done.js';
import { addTask, isolateHome, makeRepo, putRecord, read, runCli, writeFile } from './testkit.js';
import { validateTargets } from './validate.js';
import { addWorktree, SLOW, worktreeScenario } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('done in a linked worktree: resolution checks and merge checks (SPEC §«Параллельная работа»)', SLOW, () => {
  it('a resolution that dropped the line of the other side is refused; the line put back — merged; --dropped-ok — merged as it is', () => {
    const { main, wt } = worktreeScenario();
    writeFile(main, 'c.txt', 'const limit = 30;\n');
    commit(main, 'main edits c.txt');
    const head = headHash(main);
    writeFile(wt, 'c.txt', 'const timeout = 60;\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt, 'T-001').merge).toMatchObject({ reason: 'conflict' });
    // the session keeps only its own line
    writeFile(wt, 'c.txt', 'const timeout = 60;\n');
    gitOk(['add', '-A'], wt);
    gitOk(['commit', '--no-edit', '-q'], wt);
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'dropped', state: 'failed', files: ['c.txt'] });
    expect(readTask(wt, 'T-001').merge).toBe('failed');
    expect(r.lines).toContain('слияние: нужно проверить спорную замену — ветка qed/T-001 не влита');
    expect(r.warnings.join('\n')).toContain('const limit = 30;');
    expect(r.warnings.join('\n')).toContain('результат: const timeout = 60;');
    expect(headHash(main)).toBe(head);
    expect(isDirty(main)).toBe(false);
    // the line put back by a commit after the merge: the result keeps both sides
    writeFile(wt, 'c.txt', 'const limit = 30;\nconst timeout = 60;\n');
    gitOk(['commit', '-qam', 'c: limit back'], wt);
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(read(path.join(main, 'c.txt'))).toBe('const limit = 30;\nconst timeout = 60;\n');
    expect(readTask(main, 'T-001').merge).toBe('none');
  });

  it('a resolution joining two edits of one line keeps both sides: not taken for a dropped line', () => {
    const main = makeRepo();
    writeFile(main, 'c.txt', 'call(a)\n');
    addTask(main, 'Задача в worktree');
    commit(main, 'base');
    const wt2 = addWorktree(main, 'T-001');
    writeFile(main, 'c.txt', 'callNew(a)\n');
    commit(main, 'main renames call');
    writeFile(wt2, 'c.txt', 'call(a, b)\n');
    putRecord(wt2, { id: 'D-2026-10-21-T001', task: 'T-001' });
    expect(done(wt2, 'T-001').merge).toMatchObject({ reason: 'conflict' });
    writeFile(wt2, 'c.txt', 'callNew(a, b)\n');
    gitOk(['add', '-A'], wt2);
    gitOk(['commit', '--no-edit', '-q'], wt2);
    expect(done(wt2, 'T-001').merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(read(path.join(main, 'c.txt'))).toBe('callNew(a, b)\n');
  });

  it('--dropped-ok: the person said the line went on purpose — merged as resolved', () => {
    const { main, wt } = worktreeScenario();
    writeFile(main, 'c.txt', 'const limit = 30;\n');
    commit(main, 'main edits c.txt');
    writeFile(wt, 'c.txt', 'const timeout = 60;\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    done(wt, 'T-001');
    writeFile(wt, 'c.txt', 'const timeout = 60;\n');
    gitOk(['add', '-A'], wt);
    gitOk(['commit', '--no-edit', '-q'], wt);
    expect(done(wt, 'T-001').merge).toMatchObject({ reason: 'dropped' });
    expect(done(wt, 'T-001', { droppedOk: true }).merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(read(path.join(main, 'c.txt'))).toBe('const timeout = 60;\n');
  });

  it('a branch that breaks the project checks after a clean merge is not merged; main merged into its worktree to fix it there', () => {
    const main = makeRepo();
    writeFile(main, 'lib.txt', 'export foo\n');
    // the project's «typecheck»: every `import X` of use*.txt has its `export X` in lib.txt
    writeFile(
      main,
      'check.mjs',
      [
        "import fs from 'node:fs';",
        "const lib = fs.readFileSync('lib.txt', 'utf8');",
        "const names = fs.readdirSync('.').filter((f) => f.startsWith('use')).flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/import (\\w+)/g)].map((m) => m[1]));",
        'const bad = names.filter((n) => !lib.includes(`export ${n}`));',
        "if (bad.length) { console.error('нет экспорта: ' + bad.join(', ')); process.exit(1); }",
        '',
      ].join('\n'),
    );
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node check.mjs\n  timeout_sec: 60\n', 'utf8');
    // the checks of the test are allowed on this PC, as «Разрешить» on the board does (T-185)
    trustCommands(main, [{ kind: 'merge', command: 'node check.mjs' }]);
    addTask(main, 'Задача в worktree');
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    writeFile(main, 'lib.txt', 'export bar\n'); // main renames foo
    commit(main, 'main renames foo');
    const head = headHash(main);
    writeFile(wt, 'use.txt', 'import foo\n'); // the branch uses the old name: a clean merge, a broken result
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'checks', state: 'failed' });
    expect(headHash(main)).toBe(head);
    expect(isDirty(main)).toBe(false);
    expect(fs.existsSync(path.join(main, 'use.txt'))).toBe(false);
    expect(readTask(wt, 'T-001').merge).toBe('failed');
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: проверка не прошла — ветка qed/T-001 не влита');
    expect(r.warnings[0]).toBe(
      `ветка qed/T-001 не влита в main: на результате слияния проверка «node check.mjs» не прошла (код выхода 1) — основная ветка влита в рабочую копию ${wt}: повтори там проверку, почини, закоммить и снова qed done T-001`,
    );
    expect(r.warnings).toContain('  нет экспорта: foo');
    // the worktree holds main now: the session sees the same failure there and fixes it
    expect(read(path.join(wt, 'lib.txt'))).toBe('export bar\n');
    expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt).code).not.toBe(0);
    writeFile(wt, 'use.txt', 'import bar\n');
    gitOk(['commit', '-qam', 'use: bar'], wt);
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: true });
    expect(again.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены; проверки прошли: node check.mjs');
    expect(read(path.join(main, 'use.txt'))).toBe('import bar\n');
    expect(isDirty(main)).toBe(false);
  });

  it('an analysis (only .qed/ on its branch) merges without the project checks; a branch with code runs them (T-138)', () => {
    const main = makeRepo();
    // a check that always fails: it running at all keeps the branch out
    writeFile(main, 'check.mjs', "console.error('проверка запущена'); process.exit(1);\n");
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node check.mjs\n  timeout_sec: 60\n', 'utf8');
    // the checks of the test are allowed on this PC, as «Разрешить» on the board does (T-185)
    trustCommands(main, [{ kind: 'merge', command: 'node check.mjs' }]);
    addTask(main, 'Выбрать подход');
    addTask(main, 'Сделать подход');
    commit(main, 'base');
    const analysis = addWorktree(main, 'T-001');
    writeFile(analysis, '.qed/analysis/T-001.md', '# T-001 «Выбрать подход» — разбор\n');
    putRecord(analysis, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(analysis, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true });
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toBe('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены; без проверок проекта — изменились только файлы .qed/');
    expect(fs.existsSync(path.join(main, '.qed', 'analysis', 'T-001.md'))).toBe(true);
    const code = addWorktree(main, 'T-002');
    writeFile(code, 'src/a.ts', 'a\n');
    putRecord(code, { id: 'D-2026-10-21-T002', task: 'T-002' });
    expect(done(code, 'T-002').merge).toMatchObject({ mode: 'pending', reason: 'checks', state: 'failed' });
    expect(fs.existsSync(path.join(main, 'src', 'a.ts'))).toBe(false);
  });

  it('two branches edit one line: the first merges, the second gets the conflict in its worktree, main stays the first one\'s', () => {
    const main = makeRepo();
    writeFile(main, 'c.txt', 'value = 1\n');
    addTask(main, 'Первая');
    addTask(main, 'Вторая');
    commit(main, 'base');
    const wt1 = addWorktree(main, 'T-001');
    const wt2 = addWorktree(main, 'T-002');
    writeFile(wt1, 'c.txt', 'value = 2\n');
    putRecord(wt1, { id: 'D-2026-10-21-T001', task: 'T-001' });
    writeFile(wt2, 'c.txt', 'value = 3\n');
    putRecord(wt2, { id: 'D-2026-10-21-T002', task: 'T-002' });
    expect(done(wt1, 'T-001').merge).toMatchObject({ mode: 'ff', worktreeRemoved: true });
    const head = headHash(main);
    const r = done(wt2, 'T-002');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict', conflicts: ['c.txt'] });
    expect(headHash(main)).toBe(head);
    expect(read(path.join(main, 'c.txt'))).toBe('value = 2\n');
    expect(isDirty(main)).toBe(false);
    expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(read(path.join(wt2, 'c.txt'))).toMatch(/<<<<<<< [^\n]*\nvalue = 3\n=======\nvalue = 2\n>>>>>>> /);
    expect(readTask(wt2, 'T-002').merge).toBe('conflict');
  });

  it('T-288: --resolved signs multiple shown sites in one command, updates decision record, prints one-line summary, refuses changed site', async () => {
    const main = makeRepo();
    writeFile(main, 'a.txt', 'alpha = 1\n');
    writeFile(main, 'b.txt', 'beta = 1\n');
    addTask(main, 'Первая правка'); // T-001
    addTask(main, 'Вторая правка'); // T-002
    commit(main, 'base');

    const wt1 = addWorktree(main, 'T-001');
    const wt2 = addWorktree(main, 'T-002');
    writeFile(wt1, 'a.txt', 'alpha = 10\n');
    writeFile(wt1, 'b.txt', 'beta = 10\n');
    putRecord(wt1, { id: 'D-2026-11-26-T001', task: 'T-001' });
    expect(done(wt1, 'T-001').merge).toMatchObject({ mode: 'ff', worktreeRemoved: true });

    writeFile(wt2, 'a.txt', 'alpha = 20\n');
    writeFile(wt2, 'b.txt', 'beta = 20\n');
    putRecord(wt2, { id: 'D-2026-11-26-T002', task: 'T-002' });
    expect(done(wt2, 'T-002').merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict' });

    // Session combines both sides on both files
    writeFile(wt2, 'a.txt', 'alpha = 10 + 20\n');
    writeFile(wt2, 'b.txt', 'beta = 10 + 20\n');
    gitOk(['add', '-A'], wt2);
    gitOk(['commit', '--no-edit', '-q'], wt2);

    const drop = done(wt2, 'T-002');
    expect(drop.merge).toMatchObject({ mode: 'pending', reason: 'dropped', state: 'failed', files: ['a.txt', 'b.txt'] });
    expect(drop.warnings[0]).toContain('qed done T-002 --resolved');
    expect(drop.warnings[0]).toContain('требования двух задач несовместимы');
    expect(claimsDone(drop.warnings[0])).toBe(false);

    // Empty reason and conflicting flags are refused
    const empty = await runCli(['done', 'T-002', '--resolved', '   ', '--repo', wt2]);
    expect(empty.error).toBeInstanceOf(ValidationFailure);
    const conflictFlags = await runCli(['done', 'T-002', '--resolved', 'обе целы', '--dropped-ok', '--repo', wt2]);
    expect(conflictFlags.error).toBeInstanceOf(ValidationFailure);

    // Editing one site after showing causes --resolved to refuse immediately without signing stale keys
    writeFile(wt2, 'b.txt', 'beta = 999\n');
    gitOk(['commit', '-qam', 'change b after show'], wt2);
    const changed = await runCli(['done', 'T-002', '--resolved', 'обе стороны целы', '--repo', wt2]);
    expect(changed.error).toBeInstanceOf(ValidationFailure);
    expect((changed.error as ValidationFailure).lines[0]).toContain('замена изменилась');

    // Restore combined version, refresh shown sites, then sign ALL shown sites in one CLI command
    writeFile(wt2, 'b.txt', 'beta = 10 + 20\n');
    gitOk(['commit', '-qam', 'restore combined b'], wt2);
    expect(done(wt2, 'T-002').merge).toMatchObject({ mode: 'pending', reason: 'dropped', state: 'failed', files: ['a.txt', 'b.txt'] });

    const cliSign = await runCli(['done', 'T-002', '--resolved', 'обе правки объединены в сумме', '--repo', wt2]);
    expect(cliSign.error).toBeNull();
    expect(cliSign.stdout).toContain('сведение: свела 2 места с T-001 «Первая правка», обе правки целы');
    for (const l of cliSign.stdout.split('\n')) expect(claimsDone(l)).toBe(false);

    const rec = readRecord(main, 'D-2026-11-26-T002');
    expect(rec.body).toContain('## Сведённые участки');
    expect(rec.body).toContain('a.txt:1');
    expect(rec.body).toContain('b.txt:1');
    expect(rec.body).toContain('обе правки объединены в сумме');
    expect(validateTargets(main, 'D-2026-11-26-T002', false)[0].violations).toEqual([]);
    expect(isDirty(main)).toBe(false);
  });
});
