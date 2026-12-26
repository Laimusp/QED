import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { branchExists, commit, findCommitByMessage, git, gitOk, headHash, isDirty, worktreeAdd } from '../shared/git.js';
import { addTold, planPath, toldPath, writePlan } from '../shared/coord.js';
import { claimsDone, nowIso } from '../shared/schema.js';
import { findRepoRoot, guardWorktreesDir, isLeftoverWorktree, leftoverText, readRecord, readTask, removeLeftoverWorktreeDirs, requireRepoRoot, writeSession, writeTask } from '../shared/store.js';
import { commitMessage, done } from './done.js';
import { draft } from './draft.js';
import { drop, start } from './fsm.js';
import { resolveInitRoot } from './init.js';
import { droppedWorkMessage, heldBySession, mergeTaskBranch, ownedPaths, sweepMergedWorktrees } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, recordText, tmpDir, writeFile } from './testkit.js';
import { clearValidationStamp, validateTargets } from './validate.js';
import { addWorktree, lines, scenario, SLOW, worktreeScenario } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('done refusals', () => {
  // Several full checks in one repo took 38 s under the parallel Windows run (20.11).
  it('needs doing, ≥1 record, no drafts, valid records, class ≥ detected', SLOW, () => {
    const root = scenario();
    expect(lines(() => done(root, 'T-001'))).toEqual(['у задачи T-001 «Кэш ответов API» нет записи решения — сначала напиши её (qed draft T-001, затем qed validate T-001)']);

    const d = draft(root, 'T-001');
    expect(lines(() => done(root, 'T-001'))).toEqual([
      `${d.record.id}: черновик — допиши или удали; в дописанной записи поставь \`status: accepted\` (.qed/decisions/${d.record.id}.md)`,
    ]);
    fs.rmSync(d.record.path);

    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Кэш ответов API' });
    expect(lines(() => done(root, 'T-001'))).toEqual(['D-2026-10-21-T001: выбор (`title`) повторяет название задачи — напиши, что выбрали, а не тему']);

    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', status: 'rejected' });
    expect(lines(() => done(root, 'T-001'))).toEqual([
      'у задачи T-001 «Кэш ответов API» нет действующей записи (D-2026-10-21-T001 отклонена) — нужна запись со `status: accepted`',
    ]);

    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    writeFile(root, 'package.json', '{}');
    expect(lines(() => done(root, 'T-001'))).toEqual([
      'по изменениям класс 1, а у записи 0 — подними `class` до 1 и заполни, что он требует (файлы-причины: package.json)',
    ]);
    expect(readTask(root, 'T-001').status).toBe('doing');

    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', cls: 1 });
    expect(done(root, 'T-001').task.status).toBe('done');
    // repeated `qed done` on a closed task in the main checkout
    expect(lines(() => done(root, 'T-001'))).toEqual(['T-001 «Кэш ответов API» уже закрыта — повторять не нужно']);
  });

  it('a task not in work names its status', () => {
    const root = makeRepo();
    addTask(root, 'Кэш ответов API');
    expect(lines(() => done(root, 'T-001'))).toEqual(['T-001 «Кэш ответов API» в очереди — закрыть можно только задачу в работе (начать — qed start T-001)']);
  });

  it('T-280: refuses when evidence fails (--run), avoids double run after fresh validate --run, pins @HEAD, and skips re-validation on finishClosed', SLOW, () => {
    const root = scenario();
    writeFile(root, 'docs/spec.md', 'подтверждённый факт в документе\n');
    // 1. Failing test:, missing code: line, wrong local doc: quote → done refuses without closing
    putRecord(root, {
      id: 'D-2026-10-21-T001',
      task: 'T-001',
      cls: 1,
      evidence: [
        'test: node -e "process.exit(2)" → exit 0',
        'code: src/a.ts:99@HEAD',
        'doc: docs/spec.md — неверная цитата',
      ],
    });
    const errs = lines(() => done(root, 'T-001'));
    expect(errs).toEqual([
      'D-2026-10-21-T001: test: «node -e "process.exit(2)"» вышла с кодом 2, а в записи exit 0 — почини то, что проверяет команда, или исправь exit в записи',
      'D-2026-10-21-T001: code: src/a.ts:99 — в файле 1 строка, проверь номер строки',
      'D-2026-10-21-T001: doc: цитата «неверная цитата» не найдена в файле docs/spec.md — впиши точную цитату из файла',
    ]);
    expect(readTask(root, 'T-001').status).toBe('doing');

    // 2. Fresh `validate --run` stamps the record so `done` does not run `test:` twice
    const counterDir = tmpDir('qed-ev-count-');
    const makeCounter = (name: string) => {
      const log = path.join(counterDir, `${name}.txt`);
      const script = path.join(counterDir, `${name}.mjs`);
      fs.writeFileSync(script, `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)}, '1\\n');\n`, 'utf8');
      return { log, cmd: `node ${JSON.stringify(script)}` };
    };
    const c1 = makeCounter('runs1');
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'src/a.ts', 'export const a = 1;\n');
    const codeSha = commit(wt, 'core: add a.ts');
    putRecord(wt, {
      id: 'D-2026-10-21-T001',
      task: 'T-001',
      cls: 1,
      evidence: [`test: ${c1.cmd} → exit 0`, 'code: src/a.ts:1@HEAD'],
    });
    expect(validateTargets(wt, 'D-2026-10-21-T001', true)[0].violations).toEqual([]);
    expect(read(c1.log)).toBe('1\n');
    // Committed clean code: …@HEAD was pinned to commit SHA
    expect(readRecord(wt, 'D-2026-10-21-T001').body).toContain(`code: src/a.ts:1@${codeSha.slice(0, 7)}`);

    // First closing (--no-merge) uses the fresh stamp: test: is NOT run a second time
    const first = done(wt, 'T-001', { merge: false });
    expect(first.task.status).toBe('done');
    expect(read(c1.log)).toBe('1\n');

    // Repeated closing (finishClosed) does NOT re-run evidence even if the stamp is gone
    clearValidationStamp(wt, 'D-2026-10-21-T001');
    const merged = done(wt, 'T-001');
    expect(merged.merge.mode).toBe('no-ff');
    expect(read(c1.log)).toBe('1\n');
    expect(readRecord(main, 'D-2026-10-21-T001').body).toContain(`code: src/a.ts:1@${codeSha.slice(0, 7)}`);

    // 3. Editing the record after `validate --run` invalidates the stamp and triggers a re-run in `done`
    const root2 = scenario();
    const c2 = makeCounter('runs2');
    const recFile = putRecord(root2, { id: 'D-2026-10-21-T001', task: 'T-001', evidence: [`test: ${c2.cmd} → exit 0`] });
    expect(validateTargets(root2, 'D-2026-10-21-T001', true)[0].violations).toEqual([]);
    expect(read(c2.log)).toBe('1\n');
    fs.writeFileSync(recFile, read(recFile).replace('Map с TTL 60 с внутри процесса.', 'Map с TTL 120 с внутри процесса.'), 'utf8');
    expect(done(root2, 'T-001').task.status).toBe('done');
    expect(read(c2.log)).toBe('1\n1\n');

    // 4. Direct `done` without prior `validate --run` still pins committed clean `code: …@HEAD`
    const root3 = scenario();
    const sha3 = commit(root3, 'core: commit a.ts');
    putRecord(root3, {
      id: 'D-2026-10-21-T001',
      task: 'T-001',
      cls: 1,
      evidence: ['test: node -e "process.exit(0)" → exit 0', 'code: src/a.ts:1@HEAD'],
    });
    expect(done(root3, 'T-001').task.status).toBe('done');
    expect(readRecord(root3, 'D-2026-10-21-T001').body).toContain(`code: src/a.ts:1@${sha3.slice(0, 7)}`);
  });
});

describe('done happy path (main checkout)', () => {
  it('commits card + record + files, fills files/decisions, writes index, warns about promote', () => {
    const root = scenario();
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', status: 'provisional' });
    const r = done(root, 'T-001');
    expect(r.task).toMatchObject({ status: 'done', files: ['src/a.ts'], decisions: ['D-2026-10-21-T001'] });
    expect(r.records).toEqual([{ id: 'D-2026-10-21-T001', status: 'accepted', class: 0 }]);
    expect(readRecord(root, 'D-2026-10-21-T001').status).toBe('accepted');
    expect(r.class).toEqual({ records: 0, detected: 0, triggers: [] });
    expect(r.commit?.message).toBe('T-001: Кэш ответов API [D-2026-10-21-T001]');
    expect(findCommitByMessage(root, '[D-2026-10-21-T001]')).toBe(r.commit?.hash);
    expect(isDirty(root)).toBe(false); // INDEX.md included in the commit
    expect(r.merge).toEqual({ mode: 'none', reason: 'основной checkout' });
    expect(r.index).toBe(path.join(root, '.qed', 'INDEX.md'));
    expect(read(r.index!)).toContain('\n2026-10-21 · T-001 «Кэш ответов API» · D-2026-10-21-T001 «Map с TTL внутри процесса вместо Redis» — Map с TTL 60 с внутри процесса.\n');
    expect(r.promote?.ok).toBe(true); // nothing reusable → no-op
    expect(r.warnings).toEqual([]);
    // the main fact first; nothing reusable → no journal line; main checkout → no merge line
    expect(r.lines).toEqual([
      'задача закрыта: T-001 «Кэш ответов API»',
      'запись D-2026-10-21-T001 «Map с TTL внутри процесса вместо Redis»: действует',
      'класс: у записи 0, по изменениям 0',
      `коммит: ${r.commit!.hash.slice(0, 7)} T-001: Кэш ответов API [D-2026-10-21-T001]`,
      // started without a session (no start recorded): src/a.ts may be somebody else's — the line says so
      'коммит: начало задачи не записано — в него вошли все правки основной папки, кроме карточек и записей других задач',
      'INDEX.md обновлён',
    ]);
    for (const l of r.lines) expect(claimsDone(l)).toBe(false);
  });

  it('T-165: a record whose title breaks YAML as typed closes, and goes into git as valid YAML', () => {
    const root = scenario();
    const typed = 'Пул скрытых дольше суток: card.json, привязка без priority';
    const p = putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', status: 'accepted' });
    fs.writeFileSync(p, read(p).replace(/^title: .*$/m, `title: ${typed}`));
    expect(() => YAML.parse(read(p).split('---')[1])).toThrow(/Nested mappings/);
    const r = done(root, 'T-001');
    expect(r.task.status).toBe('done');
    expect(r.lines).toContainEqual(expect.stringMatching(/^запись D-2026-10-21-T001 «Пул скрытых дольше суток: .*»: действует$/));
    // the record as committed reads as plain YAML, with the same title
    const committed = git(['show', 'HEAD:.qed/decisions/D-2026-10-21-T001.md'], root).stdout;
    expect(YAML.parse(committed.split('---')[1])).toMatchObject({ title: typed, status: 'accepted' });
    expect(isDirty(root)).toBe(false);
  });

  it('a reusable record: the journal line says it was written', () => {
    const root = scenario();
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', reusable: true });
    const r = done(root, 'T-001');
    expect(r.promote?.ok).toBe(true);
    expect(r.lines.at(-1)).toBe('журнал решений: обновлён');
  });

  it('a failed `qed promote` does not undo the closing: a line plus a warning with the retry', () => {
    const root = scenario();
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', reusable: true });
    const r = done(root, 'T-001', { promoteTimeoutMs: 1 }); // killed long before node starts
    expect(r.task.status).toBe('done');
    expect(r.promote?.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('журнал решений: не обновлён');
    expect(r.warnings).toEqual(['журнал решений не обновлён: процесс прерван (повторить — qed promote T-001)']);
  });

  it('class 2 → provisional; supersedes marks the old record; --no-commit skips git', () => {
    const root = scenario();
    putRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Старый выбор' });
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', cls: 2, supersedes: ['D-2026-10-20-T001'] });
    const head = headHash(root);
    const r = done(root, 'T-001', { commit: false });
    expect(r.records).toEqual([
      { id: 'D-2026-10-20-T001', status: 'superseded', class: 0 },
      { id: 'D-2026-10-21-T001', status: 'provisional', class: 2 },
    ]);
    expect(readRecord(root, 'D-2026-10-20-T001').status).toBe('superseded');
    expect(readRecord(root, 'D-2026-10-21-T001').status).toBe('provisional');
    expect(r.task.decisions).toEqual(['D-2026-10-20-T001', 'D-2026-10-21-T001']);
    expect(r.commit).toBeNull();
    expect(headHash(root)).toBe(head);
    expect(r.merge).toEqual({ mode: 'skipped', reason: '--no-commit' });
    expect(isDirty(root)).toBe(true);
    expect(commitMessage(r.task, r.task.decisions)).toBe('T-001: Кэш ответов API [D-2026-10-20-T001] [D-2026-10-21-T001]');
    expect(r.lines).toEqual([
      'задача закрыта: T-001 «Кэш ответов API»',
      'запись D-2026-10-20-T001 «Старый выбор»: заменена',
      'запись D-2026-10-21-T001 «Map с TTL внутри процесса вместо Redis»: временная',
      'класс: у записи 2, по изменениям 0',
      'коммит: пропущен (флаг --no-commit)',
      'INDEX.md обновлён',
    ]);
  });

  it('works in a repo without commits and outside git', () => {
    const empty = scenario({ commit: false });
    putRecord(empty, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(empty, 'T-001');
    expect(r.commit?.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(gitOk(['rev-list', '--count', 'HEAD'], empty)).toBe('1');

    const plain = scenario({ git: false });
    putRecord(plain, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const p = done(plain, 'T-001');
    expect(p.commit).toBeNull();
    expect(p.merge).toEqual({ mode: 'skipped', reason: 'не git-репо' });
    expect(p.task.status).toBe('done');
    expect(p.task.files).toEqual([]); // no git → no diff
    expect(p.warnings).toEqual(['папка не репозиторий git — коммит и слияние пропущены']);
    expect(p.lines).toContain('коммит: пропущен — папка не репозиторий git');
    expect(p.lines.some((l) => l.startsWith('слияние'))).toBe(false);
  });
});

describe('a live session holds its worktree', () => {
  it('waiting for its subagents is as live as running: the sweep must not take the folder from under it', () => {
    const wt = makeRepo({ git: false });
    const now = nowIso();
    const s = { session_id: 's-bg', task: 'T-001', state: 'background' as const, started: now, updated: now, cwd: wt, pid: process.pid };
    writeSession(wt, s);
    expect(heldBySession(wt)).toBe(true);
    writeSession(wt, { ...s, state: 'ended' });
    expect(heldBySession(wt)).toBe(false);
  });
});

describe('record text helper sanity', () => {
  it('builds parseable records', () => {
    expect(recordText({ id: 'D-2026-10-21-T001', task: 'T-001' })).toMatch(/^---\nid: D-2026-10-21-T001/);
  });
});

describe('T-116: the closing in the main checkout commits the task\'s own changes', SLOW, () => {
  const S1 = '11111111-1111-4111-8111-111111111111';

  it('with its start recorded: not what lay changed before the start, not the cards and records of other tasks', () => {
    const main = makeRepo({ commit: false });
    writeFile(main, 'c.txt', 'base\n');
    writeFile(main, 'src/old.ts', 'old\n');
    addTask(main, 'Задача в основной папке'); // T-001
    addTask(main, 'Чужая старая задача'); // T-002
    commit(main, 'history');
    writeFile(main, 'c.txt', 'чужая правка до старта\n');
    writeFile(main, 'foreign.txt', 'чужое\n');
    start(main, 'T-001', { session: S1 });
    // the task's work: new files (one with pathspec characters), a deletion
    writeFile(main, 'src/mine.ts', 'mine\n');
    writeFile(main, 'src/file [1].ts', 'glob\n');
    fs.rmSync(path.join(main, 'src', 'old.ts'));
    // the board meanwhile: a new card, an edit of another card, another task's draft record
    addTask(main, 'Новая карточка с доски'); // T-003, untracked
    writeTask(main, { ...readTask(main, 'T-002'), tags: ['другая'] });
    putRecord(main, { id: 'D-2026-10-29-T002', task: 'T-002', status: 'draft' });
    putRecord(main, { id: 'D-2026-10-29-T001', task: 'T-001', title: 'Своё отдельно от чужого' });

    const r = done(main, 'T-001');
    expect(r.task.files).toEqual(['src/file [1].ts', 'src/mine.ts', 'src/old.ts']);
    const committed = gitOk(['-c', 'core.quotePath=false', 'show', '--name-only', '--format=', r.commit!.hash], main).split('\n').sort();
    expect(committed).toEqual(['.qed/INDEX.md', '.qed/decisions/D-2026-10-29-T001.md', '.qed/tasks/T-001.md', 'src/file [1].ts', 'src/mine.ts', 'src/old.ts']);
    expect(r.lines).toContain('не вошли в коммит — чужие правки основной папки: .qed/decisions/D-2026-10-29-T002.md, .qed/tasks/T-002.md, .qed/tasks/T-003.md и ещё 2');
    const status = git(['status', '--porcelain', '--untracked-files=all'], main).stdout;
    for (const s of [' M c.txt', '?? foreign.txt', ' M .qed/tasks/T-002.md', '?? .qed/tasks/T-003.md', '?? .qed/decisions/D-2026-10-29-T002.md']) expect(status).toContain(s);
    expect(status).not.toMatch(/T-001|mine|old\.ts|\[1\]/);
  });

  it('without its start: every change but the cards and records of other tasks, and the line says so', () => {
    const root = scenario(); // started without a session: no start recorded
    addTask(root, 'Новая карточка с доски'); // T-002
    putRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(root, 'T-001');
    expect(gitOk(['show', '--name-only', '--format=', r.commit!.hash], root).split('\n')).not.toContain('.qed/tasks/T-002.md');
    expect(r.lines).toContain('коммит: начало задачи не записано — в него вошли все правки основной папки, кроме карточек и записей других задач');
    expect(r.lines).toContain('не вошли в коммит — чужие правки основной папки: .qed/tasks/T-002.md');
    expect(git(['status', '--porcelain', '--untracked-files=all'], root).stdout.trim()).toBe('?? .qed/tasks/T-002.md');
  });

  it('somebody\'s staged change of a file the task does not touch stays staged and out of the commit', () => {
    const main = makeRepo({ commit: false });
    writeFile(main, 'c.txt', 'base\n');
    addTask(main, 'Задача');
    commit(main, 'history');
    writeFile(main, 'c.txt', 'чужое в индексе\n');
    gitOk(['add', 'c.txt'], main);
    start(main, 'T-001', { session: S1 });
    writeFile(main, 'src/mine.ts', 'mine\n');
    putRecord(main, { id: 'D-2026-10-29-T001', task: 'T-001', title: 'Своё отдельно от чужого' });
    const r = done(main, 'T-001');
    expect(gitOk(['show', '--name-only', '--format=', r.commit!.hash], main).split('\n')).not.toContain('c.txt');
    expect(gitOk(['diff', '--cached', '--name-only'], main)).toBe('c.txt');
  });
});

describe('T-116: leftovers of removed worktrees', SLOW, () => {
  /** What `git worktree remove` leaves on Windows when a program holds files: no `.git`, no registration, files stay. */
  function leftoverScenario() {
    const main = makeRepo();
    addTask(main, 'Задача с сервером разработки');
    addTask(main, 'Задача рядом');
    commit(main, 'cards');
    const wt = addWorktree(main, 'T-001');
    gitOk(['worktree', 'remove', '--force', wt], main);
    writeFile(wt, 'node_modules/vite/held.js', 'x\n');
    writeFile(wt, 'src/a.ts', 'a\n');
    return { main, wt };
  }

  it('qed and git there do not reach the main checkout', () => {
    const { main, wt } = leftoverScenario();
    const inside = path.join(wt, 'src');
    expect(isLeftoverWorktree(wt)).toBe(true);
    expect(findRepoRoot(inside)).toBeNull();
    expect(leftoverText(wt)).toBe(`папка ${wt} — остаток удалённой рабочей копии задачи: QED и git в ней не работают — перейди в основную папку проекта ${main}`);
    expect(() => requireRepoRoot(inside)).toThrow(leftoverText(wt));
    expect(() => resolveInitRoot(undefined, inside)).toThrow(leftoverText(wt));
    guardWorktreesDir(main);
    const g = git(['rev-parse', '--show-toplevel'], inside);
    expect(g.code).not.toBe(0);
    // Both diagnostics mean Git stopped at the guard. New Git names the invalid gitfile.
    expect(g.stdout.trim()).toBe('');
    expect(g.stderr).toMatch(/not a git repository|gitfile does not point to a valid repository/i);
    // the main checkout and a real worktree are as they were; the stop is never listed or committed
    expect(git(['status', '--porcelain', '--untracked-files=all', '--ignored'], main).stdout).not.toMatch(/wt\/\.git/);
    const wt2 = addWorktree(main, 'T-002');
    expect(path.resolve(gitOk(['rev-parse', '--show-toplevel'], wt2))).toBe(path.resolve(wt2));
    expect(findRepoRoot(wt2)).toBe(wt2);
  });

  it('a worktree made by hand from a commit without .qed/ still sends qed to the main checkout (T-115)', () => {
    const main = makeRepo({ commit: false });
    writeFile(main, 'c.txt', 'base\n');
    commit(main, 'history', ['c.txt']);
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    gitOk(['worktree', 'add', '-b', 'qed/T-001', wt, 'HEAD'], main);
    expect(isLeftoverWorktree(wt)).toBe(false);
    expect(findRepoRoot(wt)).toBe(main);
  });

  it('the next sweep deletes a leftover with files; worktrees, other names and the stop stay', () => {
    const { main, wt } = leftoverScenario();
    const live = addWorktree(main, 'T-002');
    writeFile(main, '.qed/wt/notes/x.txt', 'x\n'); // not a task's folder name: QED never made it
    expect(sweepMergedWorktrees(main)).toEqual([]);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.existsSync(path.join(live, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(main, '.qed', 'wt', 'notes', 'x.txt'))).toBe(true);
    expect(read(path.join(main, '.qed', 'wt', '.git'))).toBe('gitdir: removed-task-worktree\n');
  });

  async function spawnHolder(script: string, cwd: string): Promise<{ kill(): Promise<void> }> {
    const holder = spawn(process.execPath, ['-e', `${script}; process.stdout.write('READY\\n'); setTimeout(() => {}, 30000)`], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise<void>((resolve) => holder.once('close', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      let out = '';
      holder.stdout!.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('READY')) resolve();
      });
      holder.once('error', reject);
      holder.once('exit', (code) => {
        if (!out.includes('READY')) reject(new Error(`holder exited early (${code})`));
      });
    });
    return {
      kill: async () => {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill();
        await exited;
      },
    };
  }

  it.runIf(process.platform === 'win32')('Windows: a leftover held by a program stays, the sweep after it lets go deletes it', async () => {
    const { main, wt } = leftoverScenario();
    const held = path.join(wt, 'node_modules', 'vite', 'held.js');
    const holder = await spawnHolder(`require('fs').openSync(${JSON.stringify(held)}, 'r')`, path.join(wt, 'src'));
    try {
      expect(removeLeftoverWorktreeDirs(main)).toEqual([]);
      expect(fs.existsSync(wt)).toBe(true);
      expect(findRepoRoot(path.join(wt, 'src'))).toBeNull();
    } finally {
      await holder.kill();
    }
    expect(removeLeftoverWorktreeDirs(main)).toEqual(['T-001']);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('Windows: qed done names the folder a program keeps, and the next closing deletes it', async () => {
    const main = makeRepo();
    writeFile(main, 'c.txt', 'base\n');
    addTask(main, 'Задача в worktree');
    commit(main, 'task card + c.txt');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    start(wt, 'T-001');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    // a dev server keeps a file open, not just its cwd: git deletes the rest and keeps the file
    const holder = await spawnHolder(`require('fs').openSync(${JSON.stringify(path.join(wt, 'src', 'a.ts'))}, 'r')`, path.join(wt, 'src'));
    try {
      const r = done(wt, 'T-001');
      expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true });
      expect(r.warnings).toContain(`папка ${wt} осталась: её файлы держит другая программа — QED удалит её при следующем закрытии задачи, git и qed в ней не работают`);
      expect(findRepoRoot(path.join(wt, 'src'))).toBeNull();
    } finally {
      await holder.kill();
    }
    sweepMergedWorktrees(main);
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('T-116: worktrees of dropped tasks', SLOW, () => {
  function droppedScenario() {
    const main = makeRepo();
    addTask(main, 'Отменённая задача');
    commit(main, 'card');
    const wt = addWorktree(main, 'T-001');
    return { main, wt };
  }

  it('its uncommitted work goes onto its branch, the card into the main checkout, the worktree goes, the branch stays', () => {
    const { main, wt } = droppedScenario();
    writeFile(wt, 'src/wip.ts', 'wip\n');
    drop(wt, 'T-001', 'передумали');
    expect(sweepMergedWorktrees(main)).toEqual(['T-001']);
    expect(fs.existsSync(wt)).toBe(false);
    expect(readTask(main, 'T-001').status).toBe('dropped');
    expect(readTask(main, 'T-001').body).toContain('отменена: передумали');
    expect(gitOk(['log', '-1', '--format=%s', 'qed/T-001'], main)).toBe(droppedWorkMessage('T-001'));
    expect(gitOk(['show', 'qed/T-001:src/wip.ts'], main)).toBe('wip');
  });

  it('nothing of its own: the branch goes with it', () => {
    const { main, wt } = droppedScenario();
    drop(wt, 'T-001', 'не нужна');
    expect(sweepMergedWorktrees(main)).toEqual(['T-001']);
    expect(branchExists(main, 'qed/T-001')).toBe(false);
    expect(readTask(main, 'T-001').status).toBe('dropped');
  });

  it('a live session keeps it', () => {
    const { main, wt } = droppedScenario();
    const now = nowIso();
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'running', started: now, updated: now, cwd: wt, pid: process.pid });
    drop(wt, 'T-001', 'не нужна');
    expect(sweepMergedWorktrees(main)).toEqual([]);
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
  });
});

describe('Git policy at task closure', SLOW, () => {
  function setHook(main: string, name: string, body: string) {
    const dir = path.join(main, '.git', 'test-hooks');
    fs.mkdirSync(dir, { recursive: true });
    gitOk(['config', 'core.hooksPath', dir], main);
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    return file;
  }

  it('respects pre-merge, pre-commit and commit-msg on the merged tree before moving the main branch', () => {
    const { main, wt } = worktreeScenario();
    writeFile(wt, 'from-task.txt', 'task\n');
    const tip = commit(wt, 'task');
    writeFile(main, 'from-main.txt', 'main\n');
    const before = commit(main, 'main');
    const merge = () => mergeTaskBranch(main, 'qed/T-001', ownedPaths('T-001', []), 'combine', { checks: false });
    for (const name of ['pre-merge-commit', 'pre-commit', 'commit-msg']) {
      const file = setHook(main, name, `test -f from-task.txt && test -f from-main.txt || exit 2\necho reject-${name} >&2\nexit 1`);
      expect(merge()).toMatchObject({ ok: false, reason: 'git', message: expect.stringContaining('reject-' + name) });
      expect(headHash(main)).toBe(before);
      expect(fs.existsSync(path.join(main, 'from-task.txt'))).toBe(false);
      expect(gitOk(['worktree', 'list', '--porcelain'], main).match(/^worktree /gm)).toHaveLength(2);
      fs.unlinkSync(file);
    }
    setHook(main, 'pre-commit', 'test -f from-task.txt && test -f from-main.txt');
    expect(merge()).toMatchObject({ ok: true, mode: 'no-ff' });
    expect(gitOk(['log', '--merges', '-1', '--format=%P'], main)).toBe(before + ' ' + tip);
  });

  it('--no-merge after rejection restores the card and leaves its plan and notices for a regular retry', () => {
    const { main, wt } = worktreeScenario();
    writePlan(main, { task: 'T-001', text: 'проверка', files: ['src/a.ts'], at: nowIso() });
    addTold(main, 'T-001', ['behind:abc:src/a.ts']);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const old = gitOk(['show', ':.qed/tasks/T-001.md'], wt);
    const file = setHook(main, 'pre-commit', 'echo blocked >&2\nexit 1');
    expect(() => done(wt, 'T-001', { merge: false })).toThrow(/blocked/);
    expect(readTask(wt, 'T-001').status).toBe('doing');
    expect(gitOk(['show', ':.qed/tasks/T-001.md'], wt)).toBe(old);
    expect(fs.existsSync(planPath(main, 'T-001'))).toBe(true);
    expect(fs.existsSync(toldPath(main, 'T-001'))).toBe(true);
    fs.unlinkSync(file);
    expect(done(wt, 'T-001', { merge: false }).task.status).toBe('done');
    expect(fs.existsSync(planPath(main, 'T-001'))).toBe(false);
    expect(fs.existsSync(toldPath(main, 'T-001'))).toBe(false);
  });
});

describe('T-292: done removes plans and told files of the closed task', () => {
  it('deletes plans/<id>.json and told/<id>.json immediately when closing the last task in work', () => {
    const { main, wt } = worktreeScenario();
    writePlan(main, { task: 'T-001', text: 'закрываемая задача', files: ['src/a.ts'], at: nowIso() });
    addTold(main, 'T-001', ['behind:abc:src/a.ts']);
    expect(fs.existsSync(planPath(main, 'T-001'))).toBe(true);
    expect(fs.existsSync(toldPath(main, 'T-001'))).toBe(true);

    putRecord(wt, { id: 'D-2026-11-27-T001', task: 'T-001', cls: 0 });
    const r = done(wt, 'T-001', { mergeChecks: false });
    expect(r.task.status).toBe('done');
    expect(fs.existsSync(planPath(main, 'T-001'))).toBe(false);
    expect(fs.existsSync(toldPath(main, 'T-001'))).toBe(false);
  });
});
