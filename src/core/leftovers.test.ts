/**
 * T-204: QED's own files in the main checkout never hold a merge — card commands and release count-for-earlier.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk, headHash } from '../shared/git.js';
import { commitQedWrite } from '../shared/mainlock.js';
import { readRelease, readTask, writeTask } from '../shared/store.js';
import { runRelease, setRelease } from './release.js';
import { addTask, isolateHome, makeRepo, putRecord, read, runCli, writeFile } from './testkit.js';
import { addWorktree, SLOW } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

/** `git status --porcelain`, its leading spaces kept (` M` — changed, not staged) */
const status = (root: string) => git(['status', '--porcelain', '--untracked-files=all'], root).stdout.trimEnd();
const commits = (root: string) => Number(gitOk(['rev-list', '--count', 'HEAD'], root));

describe('the card commands commit what they write in the main checkout (T-204)', SLOW, () => {
  it('new, describe, note, kind, start, pause, use, unuse, drop: nothing of .qed/ left uncommitted, one commit each', async () => {
    const main = makeRepo();
    addTask(main, 'Старая задача'); // T-001, its record to build on
    putRecord(main, { id: 'D-2026-11-01-T001', task: 'T-001' });
    commit(main, 'base');
    const steps: Array<[string[], RegExp]> = [
      [['new', 'Кэш ответов API', '--no-ai'], /^T-002 «Кэш ответов API»: новая задача$/],
      [['describe', 'T-002', '--text', 'Ответы API держим минуту.', '--criteria', 'npm test зелёный'], /^T-002 «Кэш ответов API»: описание$/],
      [['note', 'T-002', '--text', 'Договорились о минуте.'], /^T-002 «Кэш ответов API»: заметка$/],
      [['kind', 'T-002', 'analysis'], /^T-002 «Кэш ответов API»: вид — анализ$/],
      [['start', 'T-002'], /^T-002 «Кэш ответов API»: в работе$/],
      [['pause', 'T-002'], /^T-002 «Кэш ответов API»: в очереди$/],
      [['use', 'T-002', 'D-2026-11-01-T001'], /^T-002 «Кэш ответов API»: опирается на D-2026-11-01-T001$/],
      [['unuse', 'T-002', 'D-2026-11-01-T001'], /^T-002 «Кэш ответов API»: больше не опирается на D-2026-11-01-T001$/],
      [['drop', 'T-002', '--reason', 'не нужна'], /^T-002 «Кэш ответов API»: отменена$/],
    ];
    for (const [args, message] of steps) {
      const before = commits(main);
      const r = await runCli(['--repo', main, ...args]);
      expect(r.error, `${args.join(' ')}: ${r.stderr}`).toBeNull();
      expect(status(main), args.join(' ')).toBe('');
      expect(commits(main), args.join(' ')).toBe(before + 1);
      expect(gitOk(['log', '-1', '--format=%s'], main), args.join(' ')).toMatch(message);
      expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], main), args.join(' ')).toBe('.qed/tasks/T-002.md');
    }
  });

  it('only the card goes in: what else is staged or changed in the main checkout stays as it was', async () => {
    const main = makeRepo();
    addTask(main, 'Задача'); // T-001
    writeFile(main, 'src/a.ts', 'a\n');
    commit(main, 'base');
    writeFile(main, 'src/a.ts', 'a — правка человека\n');
    writeFile(main, 'src/b.ts', 'b\n');
    gitOk(['add', 'src/b.ts'], main);
    const r = await runCli(['--repo', main, 'note', 'T-001', '--text', 'Заметка.']);
    expect(r.error).toBeNull();
    expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], main)).toBe('.qed/tasks/T-001.md');
    expect(status(main).split('\n')).toEqual([' M src/a.ts', 'A  src/b.ts']);
  });

  it('in a task worktree nothing is committed: the closing of the task commits its card', async () => {
    const main = makeRepo();
    addTask(main, 'Задача в копии'); // T-001
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    const head = headHash(wt);
    const r = await runCli(['--repo', wt, 'note', 'T-001', '--text', 'Заметка в копии.']);
    expect(r.error).toBeNull();
    expect(headHash(wt)).toBe(head);
    expect(status(wt)).toBe(' M .qed/tasks/T-001.md');
  });

  it('commitQedWrite leaves the files when the merge lock is held or main is in another git operation; outside git — nothing', () => {
    const main = makeRepo();
    addTask(main, 'Задача'); // T-001
    commit(main, 'base');
    writeTask(main, { ...readTask(main, 'T-001'), tags: ['a'] });
    const lock = path.join(main, '.git', 'qed-merge.lock');
    fs.writeFileSync(lock, `${process.ppid} ${Date.now()} other`);
    expect(commitQedWrite(main, ['.qed/tasks/T-001.md'], 'x')).toEqual({ commit: null, skipped: 'locked' });
    fs.rmSync(lock);
    fs.writeFileSync(path.join(main, '.git', 'MERGE_HEAD'), `${headHash(main)}\n`);
    expect(commitQedWrite(main, ['.qed/tasks/T-001.md'], 'x')).toEqual({ commit: null, skipped: 'busy' });
    fs.rmSync(path.join(main, '.git', 'MERGE_HEAD'));
    expect(commitQedWrite(main, ['.qed/tasks/T-001.md'], 'x').commit).toBe(headHash(main));
    expect(commitQedWrite(main, ['.qed/tasks/T-001.md'], 'x')).toEqual({ commit: null, skipped: 'unchanged' });
    const loose = makeRepo({ git: false });
    addTask(loose, 'Без git');
    expect(commitQedWrite(loose, ['.qed/tasks/T-001.md'], 'x')).toEqual({ commit: null, skipped: 'not-git' });
  });
});

describe('a release that passes counts for an earlier failed one it took out (T-204)', SLOW, () => {
  /** A script that fails while `release.mode` says «fail» and writes the range it got. */
  const SCRIPT = `import fs from 'node:fs';
const mode = fs.existsSync('release.mode') ? fs.readFileSync('release.mode', 'utf8').trim() : 'ok';
fs.writeFileSync('release.seen', JSON.stringify({ task: process.env.QED_TASK, base: process.env.QED_RELEASE_BASE }));
console.log('::step сверка с сервером');
if (mode === 'fail') { console.error('на сервере коммиты, которых нет в main'); process.exit(1); }
`;

  function repo(): string {
    const main = makeRepo();
    writeFile(main, 'scripts/release.mjs', SCRIPT);
    fs.appendFileSync(path.join(main, '.gitignore'), 'release.mode\nrelease.seen\n');
    addTask(main, 'Первая выкладка'); // T-001
    addTask(main, 'Ждавшая ветка'); // T-002
    commit(main, 'base');
    setRelease(main, { command: 'node scripts/release.mjs', summary: 'сверка и выкладка' });
    return main;
  }

  const mark = (main: string, mode: string) => fs.writeFileSync(path.join(main, 'release.mode'), mode);
  const seen = (main: string) => JSON.parse(read(path.join(main, 'release.seen'))) as { task: string; base: string };
  const closed = (main: string, id: string) => {
    writeTask(main, { ...readTask(main, id), status: 'done' });
    commit(main, `${id} closed`);
  };

  it('the waiting branch released later: its release takes in the failed range and the failed task reads «выложено» by it', async () => {
    const main = repo();
    const base1 = headHash(main)!;
    writeFile(main, 'src/one.ts', '1\n');
    closed(main, 'T-001');
    mark(main, 'fail');
    expect((await runRelease(main, 'T-001', { base: base1 })).status).toBe('failed');
    const base2 = headHash(main)!;
    writeFile(main, 'src/two.ts', '2\n');
    closed(main, 'T-002');
    mark(main, 'ok');
    const r = await runRelease(main, 'T-002', { base: base2 });
    expect(r.status).toBe('ok');
    // the range of the release reaches back to what the failed one did not take out
    expect(seen(main)).toEqual({ task: 'T-002', base: base1 });
    expect(r.lines).toContain('выкладка: заодно выложены T-001 «Первая выкладка» — их прежняя выкладка не прошла');
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', by: 'T-002', by_title: 'Ждавшая ветка', head: headHash(main) });
    expect(readRelease(main, 'T-002')).toMatchObject({ status: 'ok', base: base1 });
    expect(readRelease(main, 'T-002')?.by).toBeUndefined();
  });

  it('a failed release whose merge is not in main, or a release that fails again: the failed one stays failed', async () => {
    const main = repo();
    const base1 = headHash(main)!;
    writeFile(main, 'src/one.ts', '1\n');
    closed(main, 'T-001');
    mark(main, 'fail');
    await runRelease(main, 'T-001', { base: base1 });
    // fails again: nothing counted
    writeFile(main, 'src/two.ts', '2\n');
    closed(main, 'T-002');
    expect((await runRelease(main, 'T-002', { base: base1 })).status).toBe('failed');
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'failed' });
    // a failed release of a commit main does not hold
    const side = gitOk(['commit-tree', `${headHash(main)}^{tree}`, '-m', 'side'], main);
    const run = readRelease(main, 'T-001')!;
    fs.writeFileSync(path.join(main, '.qed', 'release', 'T-001.json'), JSON.stringify({ ...run, head: side }));
    mark(main, 'ok');
    writeFile(main, 'src/three.ts', '3\n');
    commit(main, 'three');
    expect((await runRelease(main, 'T-002', { base: base1 })).status).toBe('ok');
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'failed' });
  });
});
