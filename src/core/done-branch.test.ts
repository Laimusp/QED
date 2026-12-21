import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, commit, git, gitOk, headHash } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readTask, writeSession } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { done } from './done.js';
import { drop, start } from './fsm.js';
import { sweepMergedWorktrees } from './merge.js';
import { addTask, isolateHome, makeRepo, putRecord, read, writeFile } from './testkit.js';
import { addWorktree, lines, SLOW } from './done-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('T-115: closing in the main checkout while the code is on the task branch', SLOW, () => {
  /** T-115: `.qed/` not in git, somebody's work uncommitted in main, a worktree made by hand without `.qed/` */
  function handScenario() {
    const main = makeRepo({ commit: false });
    writeFile(main, 'c.txt', 'base\n');
    commit(main, 'history', ['c.txt']);
    addTask(main, 'Новая платёжная система');
    start(main, 'T-001');
    writeFile(main, 'c.txt', 'чужая правка\n');
    writeFile(main, 'stats/report.py', 'print(1)\n');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    gitOk(['worktree', 'add', '-b', 'qed/T-001', wt, 'HEAD'], main);
    writeFile(wt, 'src/pay.ts', 'pay\n');
    commit(wt, 'pay');
    writeFile(wt, 'src/more.ts', 'more\n'); // not committed
    putRecord(main, { id: 'D-2026-10-29-T001', task: 'T-001' });
    return { main, wt };
  }

  it('the class and files are the branch\'s, the main commit is the task\'s QED files alone, the branch merges, the worktree goes', () => {
    const { main, wt } = handScenario();
    const before = headHash(main)!;
    const r = done(main, 'T-001');
    expect(r.task.files).toEqual(['src/more.ts', 'src/pay.ts']);
    expect(gitOk(['show', '--name-only', '--format=', r.commit!.hash], main).split('\n').every((f) => f.startsWith('.qed/'))).toBe(true);
    expect(r.merge).toEqual({ mode: 'no-ff', branch: 'qed/T-001', mainRoot: main, worktreeRemoved: true, branchDeleted: true });
    expect(r.lines).toContain('слияние: ветка qed/T-001 влита в main, рабочая копия и ветка удалены');
    expect(r.releaseFrom).toEqual({ root: main, base: before });
    expect(read(path.join(main, 'src', 'pay.ts'))).toBe('pay\n');
    expect(read(path.join(main, 'src', 'more.ts'))).toBe('more\n');
    expect(fs.existsSync(wt)).toBe(false);
    expect(branchExists(main, 'qed/T-001')).toBe(false);
    // somebody's work in main is not the task's: left uncommitted as it was
    const status = git(['status', '--porcelain', '--untracked-files=all'], main).stdout;
    expect(status).toContain(' M c.txt');
    expect(status).toContain('?? stats/report.py');
    expect(git(['diff', '--name-only', before, 'HEAD'], main).stdout).not.toMatch(/stats|c\.txt/);
  });

  it('a conflict: «конфликт с основной веткой» on the main card, main merged into the worktree; resolved there, a repeated qed done merges it', () => {
    const { main, wt } = handScenario();
    writeFile(main, 'src/pay.ts', 'main\n');
    commit(main, 'main pay', ['src/pay.ts']);
    const r = done(main, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict', files: ['src/pay.ts'], conflicts: ['src/pay.ts'], dir: wt });
    expect(readTask(main, 'T-001')).toMatchObject({ status: 'done', merge: 'conflict' });
    expect(r.warnings.join('\n')).toContain(`основная ветка уже влита в рабочую копию ${wt}`);
    expect(fs.existsSync(wt)).toBe(true);
    expect(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt).code).toBe(0);
    // the qed-done skill's way: resolve in the worktree, commit
    writeFile(wt, 'src/pay.ts', 'pay\nmain\n');
    gitOk(['add', '-A'], wt);
    gitOk(['commit', '-q', '--no-edit'], wt);
    const again = done(main, 'T-001'); // «Влить ветку» on the board: `qed done` of the closed task in the main checkout
    expect(again.lines[0]).toBe('задача закрыта раньше: T-001 «Новая платёжная система»');
    expect(again.merge).toMatchObject({ branch: 'qed/T-001', worktreeRemoved: true, branchDeleted: true });
    expect(read(path.join(main, 'src', 'pay.ts'))).toBe('pay\nmain\n');
    expect(readTask(main, 'T-001').merge).toBe('none');
  });

  it('a branch without a worktree merges too and is deleted', () => {
    const { main, wt } = handScenario();
    commit(wt, 'more');
    gitOk(['worktree', 'remove', '--force', wt], main);
    const r = done(main, 'T-001');
    expect(r.task.files).toEqual(['src/more.ts', 'src/pay.ts']);
    expect(r.merge).toMatchObject({ mode: 'no-ff', worktreeRemoved: false, branchDeleted: true });
    expect(branchExists(main, 'qed/T-001')).toBe(false);
  });

  it('the worktree not on a branch → refused before any write', () => {
    const { main, wt } = handScenario();
    gitOk(['checkout', '-q', '--detach'], wt);
    expect(lines(() => done(main, 'T-001'))[0]).toBe(`T-001 «Новая платёжная система» не закрыта: рабочая копия задачи (${path.resolve(wt)}) не на ветке — переключи её на ветку qed/T-001 (повторить — qed done T-001)`);
    expect(readTask(main, 'T-001').status).toBe('doing');
  });
});

/** The main checkout's packages: what a junction `node_modules` of a worktree points to (T-159). */
const PACKAGES = ['pkg/index.js', 'pkg/lib/deep.js', '.bin/tool', '.package-lock.json'];

function withPackages(main: string): string {
  fs.appendFileSync(path.join(main, '.gitignore'), 'node_modules/\n', 'utf8');
  for (const f of PACKAGES) writeFile(main, `node_modules/${f}`, `${f}\n`);
  return path.join(main, 'node_modules');
}

/** A worktree linked to the main checkout's packages the way a session does it: at the top and deeper down. */
function linkPackages(wt: string, nm: string): void {
  fs.symlinkSync(nm, path.join(wt, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(wt, 'ui'), { recursive: true });
  fs.symlinkSync(nm, path.join(wt, 'ui', 'node_modules'), 'junction');
}

const packagesLeft = (nm: string) => PACKAGES.filter((f) => fs.existsSync(path.join(nm, f)));

describe('T-159: removing a worktree keeps what its links point to', SLOW, () => {
  it('closing: the worktree linked to node_modules goes, the merge check (with a link of its own) passes, the packages stay', () => {
    const main = makeRepo();
    const nm = withPackages(main);
    // the check reads the packages through the copy's link and makes one more link deeper down
    writeFile(
      main,
      'check.mjs',
      [
        "import fs from 'node:fs';",
        "fs.readFileSync('node_modules/pkg/index.js', 'utf8');",
        "fs.mkdirSync('tools', { recursive: true });",
        "fs.symlinkSync(fs.realpathSync('node_modules'), 'tools/node_modules', 'junction');",
        '',
      ].join('\n'),
    );
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node check.mjs\n  link:\n    - node_modules\n  timeout_sec: 60\n', 'utf8');
    // the checks of the test are allowed on this PC, as «Разрешить» on the board does (T-185)
    trustCommands(main, [{ kind: 'merge', command: 'node check.mjs' }]);
    addTask(main, 'Задача со ссылкой на пакеты');
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    linkPackages(wt, nm);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'ff', worktreeRemoved: true, branchDeleted: true });
    expect(r.lines.find((l) => l.startsWith('слияние:'))).toContain('проверки прошли: node check.mjs');
    expect(fs.existsSync(wt)).toBe(false);
    expect(packagesLeft(nm)).toEqual(PACKAGES);
  });

  it('a dropped task: the sweep removes its worktree linked to node_modules, the packages stay', () => {
    const main = makeRepo();
    const nm = withPackages(main);
    addTask(main, 'Отменённая задача');
    commit(main, 'card');
    const wt = addWorktree(main, 'T-001');
    linkPackages(wt, nm);
    drop(wt, 'T-001', 'передумали');
    expect(sweepMergedWorktrees(main)).toEqual(['T-001']);
    expect(fs.existsSync(wt)).toBe(false);
    expect(packagesLeft(nm)).toEqual(PACKAGES);
  });

  it('a repeated qed done of a closed task removes the worktree a live session kept; the packages stay', () => {
    const main = makeRepo();
    const nm = withPackages(main);
    addTask(main, 'Задача с живой сессией');
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    linkPackages(wt, nm);
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    const now = nowIso();
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'running', started: now, updated: now, cwd: wt, pid: process.pid });
    expect(done(wt, 'T-001').merge).toMatchObject({ mode: 'ff', worktreeRemoved: false });
    writeSession(wt, { session_id: 's-live', task: 'T-001', state: 'ended', started: now, updated: now, cwd: wt, pid: process.pid });
    const again = done(wt, 'T-001');
    expect(again.lines.some((l) => l.startsWith('рабочая копия и ветка удалены'))).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(packagesLeft(nm)).toEqual(PACKAGES);
  });
});

describe('T-162: broken packages of the main checkout are no fault of the task', SLOW, () => {
  /** the main checkout: a lockfile with `pkg` 1.0.0, its folder as `present` says; the check writes a mark when it runs */
  function project(present: 'ok' | 'gone' | 'old'): { main: string; wt: string } {
    const main = makeRepo();
    fs.appendFileSync(path.join(main, '.gitignore'), 'node_modules/\nchecked.mark\n', 'utf8');
    writeFile(main, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'p' }, 'node_modules/pkg': { version: '1.0.0' }, 'node_modules/opt': { version: '2.0.0', optional: true } } }));
    if (present !== 'gone') writeFile(main, 'node_modules/pkg/package.json', JSON.stringify({ name: 'pkg', version: present === 'old' ? '0.9.0' : '1.0.0' }));
    else writeFile(main, 'node_modules/.package-lock.json', '{}'); // the folder is there, the package is not
    writeFile(main, 'check.mjs', "import fs from 'node:fs';\nfs.writeFileSync(process.env.MARK, 'ran');\n");
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node check.mjs\n  link:\n    - node_modules\n  timeout_sec: 60\n', 'utf8');
    // the checks of the test are allowed on this PC, as «Разрешить» on the board does (T-185)
    trustCommands(main, [{ kind: 'merge', command: 'node check.mjs' }]);
    addTask(main, 'Задача при битых пакетах');
    commit(main, 'base');
    const wt = addWorktree(main, 'T-001');
    writeFile(wt, 'src/a.ts', 'a\n');
    putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
    process.env.MARK = path.join(main, 'checked.mark');
    return { main, wt };
  }

  it('a package missing: the branch waits with «npm ci», the checks do not run, the card says «ждёт очереди», not «не прошло проверку»', () => {
    const { main, wt } = project('gone');
    const base = headHash(main);
    const r = done(wt, 'T-001');
    expect(r.merge).toMatchObject({ mode: 'pending', reason: 'deps', state: 'waiting' });
    expect(readTask(wt, 'T-001').merge).toBe('waiting');
    expect(r.lines).toContain('слияние: ждёт очереди — пакеты основной папки повреждены, ветка qed/T-001 пока не влита');
    expect(r.warnings[0]).toBe(
      `ветка qed/T-001 ждёт очереди на слияние в main: пакеты основной папки не сходятся с package-lock.json (нет pkg) — это не ошибка задачи: нужен npm ci в ${main}; после этого доска вольёт её сама, повторять qed done не нужно`,
    );
    expect(fs.existsSync(path.join(main, 'checked.mark'))).toBe(false);
    expect(headHash(main)).toBe(base);
    // the packages reinstalled: the queue's repeated closing merges it, with the checks
    writeFile(main, 'node_modules/pkg/package.json', JSON.stringify({ name: 'pkg', version: '1.0.0' }));
    const again = done(wt, 'T-001');
    expect(again.merge).toMatchObject({ mode: 'no-ff' });
    expect(fs.existsSync(path.join(main, 'checked.mark'))).toBe(true);
  });

  it('a package of another version waits too; an optional one missing is fine', () => {
    const old = project('old');
    expect(done(old.wt, 'T-001').merge).toMatchObject({ reason: 'deps', message: expect.stringContaining('не той версии pkg 0.9.0 вместо 1.0.0') });
    const fine = project('ok');
    expect(done(fine.wt, 'T-001').merge).toMatchObject({ mode: 'ff' });
  });
});
