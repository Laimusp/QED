import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import { commit, gitOk, headHash, worktreeAdd } from '../shared/git.js';
import { claimsDone, mergeConfig, nowIso } from '../shared/schema.js';
import { configPath, loadConfig, readRelease, releaseDir, releaseLogPath, writeRelease, writeReleaseConfig } from '../shared/store.js';
import { checkRelease, needsRelease, runRelease, setRelease } from './release.js';
import { addTask, isolateHome, makeRepo, writeFile } from './testkit.js';
import { repoWithScript, SCRIPT, seen, setScript } from './release-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};

describe('release section of config.yaml', () => {
  it('absent → unset; merge; command; the time is kept within one Bash call', () => {
    expect(mergeConfig({}).release).toEqual({ mode: 'unset', command: '', summary: '', skip: ['.qed/**', 'docs/**', '*.md'], timeout_sec: 480 });
    expect(mergeConfig({ release: { mode: 'merge' } }).release.mode).toBe('merge');
    expect(mergeConfig({ release: { command: ' node  x.mjs ', summary: 'шаги', skip: ['a/**'], timeout_sec: 9999 } }).release).toEqual({
      mode: 'command',
      command: 'node x.mjs',
      summary: 'шаги',
      skip: ['a/**'],
      timeout_sec: 540,
    });
    // a command mode without a command is not set up at all
    expect(mergeConfig({ release: { mode: 'command' } }).release.mode).toBe('unset');
  });

  it('written by the command only: the rest of the file and its comments stay', () => {
    const root = makeRepo();
    const before = fs.readFileSync(configPath(root), 'utf8');
    writeReleaseConfig(root, { mode: 'command', command: 'node scripts/release.mjs', summary: 'сборка', skip: ['.qed/**', '*.md'], timeout_sec: 300 });
    const after = fs.readFileSync(configPath(root), 'utf8');
    expect(after.startsWith(before.trimEnd())).toBe(true);
    expect(after).toMatch(/# что делает «Готово» после слияния ветки .*\nrelease:\n {2}mode: command\n/);
    expect(loadConfig(root).release).toMatchObject({ mode: 'command', command: 'node scripts/release.mjs', skip: ['.qed/**', '*.md'], timeout_sec: 300 });
    writeReleaseConfig(root, { mode: 'merge', command: '', summary: '', skip: [], timeout_sec: 480 });
    expect(loadConfig(root).release.mode).toBe('merge');
    expect(fs.readFileSync(configPath(root), 'utf8').match(/^release:/gm)).toHaveLength(1);
    expect(loadConfig(root).classes).toEqual(mergeConfig({}).classes);
  });
});

describe('qed release set', () => {
  it('refuses what the board could not show or a closing could not run', () => {
    const root = makeRepo();
    expect(refusal(() => setRelease(root, { summary: 'шаги' }))).toEqual([
      'нет команды выкладки → укажи её (--command "node scripts/release.mjs") или выбери только слияние (--merge-only)',
    ]);
    expect(refusal(() => setRelease(root, { command: 'node x.mjs' }))).toEqual(['нет описания для доски → одной строкой, что делает выкладка (--summary "сборка, тесты, установка")']);
    expect(refusal(() => setRelease(root, { command: 'node x.mjs', summary: 'шаги', timeoutSec: 900 }))[0]).toMatch(/^время на выкладку — от 10 до 540 с/);
    expect(refusal(() => setRelease(root, { command: 'node x.mjs', summary: 'шаги', files: ['nope.mjs'] }))).toEqual(['файла nope.mjs нет в проекте → укажи путь от корня проекта']);
    expect(refusal(() => setRelease(root, { mergeOnly: true, command: 'x' }))[0]).toBe('укажи одно: только слияние (--merge-only) или команду выкладки (--command)');
    expect(loadConfig(root).release.mode).toBe('unset');
  });

  it('main checkout (a chat): config.yaml and the script go into one commit of their own', () => {
    const root = makeRepo();
    writeFile(root, 'scripts/release.mjs', SCRIPT);
    writeFile(root, 'other.txt', 'чужая правка\n');
    const r = setRelease(root, { command: 'node scripts/release.mjs', summary: 'сборка и установка', files: ['scripts/release.mjs'] });
    expect(r.where).toBe('main');
    expect(r.lines).toEqual(['выкладка: сборка и установка', 'команда: node scripts/release.mjs', `коммит: ${r.commit!.slice(0, 7)}`]);
    expect(gitOk(['show', '--name-only', '--format=%s', 'HEAD'], root).split('\n').filter(Boolean)).toEqual(['qed release: сборка и установка', '.qed/config.yaml', 'scripts/release.mjs']);
    // somebody's file is not swept into it
    expect(gitOk(['status', '--porcelain'], root)).toBe('?? other.txt');
    // the same again: nothing to commit
    expect(setRelease(root, { summary: 'сборка и установка' }).commit).toBeNull();
    // a change of one part keeps the others
    const s = setRelease(root, { summary: 'сборка, установка и push' });
    expect(s.release).toMatchObject({ command: 'node scripts/release.mjs', summary: 'сборка, установка и push' });
    expect(setRelease(root, { mergeOnly: true }).lines[0]).toBe('выкладка: только слияние');
  });

  it('a task worktree: written into the branch, goes with the task commit', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    const r = setRelease(wt, { mergeOnly: true });
    expect(r).toMatchObject({ where: 'branch', commit: null });
    expect(r.lines).toContain('уйдёт в основную папку вместе с веткой задачи');
    expect(loadConfig(main).release.mode).toBe('unset');
    expect(loadConfig(wt).release.mode).toBe('merge');
  });

  it('nothing in what people read says the task is closed', () => {
    const root = makeRepo();
    for (const l of setRelease(root, { mergeOnly: true }).lines) expect(claimsDone(l)).toBe(false);
  });
});

describe('qed release show: what the closing skill asks', () => {
  it('asks only when nothing is set and the task changed more than .qed/ and documents', () => {
    const main = makeRepo();
    addTask(main, 'Задача');
    commit(main, 'card');
    const wt = path.join(main, '.qed', 'wt', 'T-001');
    worktreeAdd(main, wt, 'qed/T-001');
    writeFile(wt, 'docs/a.md', 'текст\n');
    expect(checkRelease(wt, 'T-001', main)).toMatchObject({ mode: 'unset', needed: false, ask: false });
    writeFile(wt, 'src/a.ts', 'a\n');
    commit(wt, 'work');
    expect(checkRelease(wt, 'T-001', main)).toMatchObject({ mode: 'unset', files: ['docs/a.md', 'src/a.ts'], needed: true, ask: true });
    setRelease(wt, { mergeOnly: true });
    expect(checkRelease(wt, 'T-001', main)).toMatchObject({ mode: 'merge', ask: false, line: 'выкладка: только слияние' });
  });

  it('skip patterns: dot files count, root documents and .qed/ do not', () => {
    const skip = ['.qed/**', 'docs/**', '*.md'];
    expect(needsRelease(['.qed/tasks/T-001.md', 'README.md', 'docs/x/y.md'], skip)).toBe(false);
    expect(needsRelease(['skills/qed-done/SKILL.md'], skip)).toBe(true);
    expect(needsRelease(['.github/ci.yml'], skip)).toBe(true);
    expect(needsRelease([], skip)).toBe(false);
  });
});

describe('the release run', () => {
  it('ok: steps as they come, the note, the range and the state file out of git', async () => {
    const main = repoWithScript();
    setScript(main);
    const base = headHash(main)!;
    writeFile(main, 'src/a.ts', 'a\n');
    commit(main, 'change');
    const echoed: string[] = [];
    const r = await runRelease(main, 'T-001', { base, echo: (l) => echoed.push(l) });
    expect(r.status).toBe('ok');
    expect(echoed).toEqual(['выкладка: сборка и установка', 'выкладка, шаг: сборка', 'выкладка, шаг: установка']);
    expect(r.lines[0]).toMatch(/^выкладка: выложено за \d+ с$/);
    expect(r.lines[1]).toBe('выкладка: перезапусти сервер — он менялся');
    expect(seen(main)).toEqual({ task: 'T-001', base, head: headHash(main) });
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'ok', base, head: headHash(main), notes: ['перезапусти сервер — он менялся'], code: 0 });
    expect(fs.readFileSync(releaseLogPath(main, 'T-001'), 'utf8')).toContain('собираю…');
    // the state of this PC never shows in git
    expect(gitOk(['status', '--porcelain'], main)).toBe('');
    expect(fs.readFileSync(path.join(releaseDir(main), '.gitignore'), 'utf8')).toBe('*\n');
    for (const l of [...r.lines, ...echoed]) expect(claimsDone(l)).toBe(false);
  });

  it('failed: the step and the last line; the session gets the tail and the way to repeat', async () => {
    const main = repoWithScript();
    setScript(main);
    fs.writeFileSync(path.join(main, 'release.mode'), 'fail');
    const r = await runRelease(main, 'T-001', { base: '' });
    expect(r.status).toBe('failed');
    expect(r.run).toMatchObject({ status: 'failed', step: 'сборка', reason: 'ошибка сборки: нет файла x (код выхода 3)', code: 3 });
    expect(r.lines[0]).toBe('выкладка: не выложено — шаг «сборка»: ошибка сборки: нет файла x (код выхода 3)');
    expect(r.lines).toContain('последние строки вывода выкладки:');
    expect(r.warnings[0]).toMatch(/^ветка влита, но проект не выложен: шаг «сборка» — ошибка сборки: нет файла x \(код выхода 3\) → почини и повтори \(qed release run T-001; вывод целиком — .+T-001\.log\)$/);
    // repeated after the fix: the same range as the failed one, unless given exactly
    const base = headHash(main)!;
    fs.writeFileSync(path.join(main, 'release.mode'), 'ok');
    writeRelease(main, { ...readRelease(main, 'T-001')!, base });
    writeFile(main, 'src/fix.ts', 'fix\n');
    commit(main, 'fix');
    const again = await runRelease(main, 'T-001', { base: headHash(main)! });
    expect(again.status).toBe('ok');
    expect(seen(main).base).toBe(base);
  });

  it('a script that hangs is stopped at its time limit with its children', async () => {
    const main = repoWithScript();
    setScript(main, { timeoutSec: 10 });
    // a value below the minimum in the file reads as the minimum
    fs.writeFileSync(configPath(main), fs.readFileSync(configPath(main), 'utf8').replace('timeout_sec: 10', 'timeout_sec: 1'));
    expect(loadConfig(main).release.timeout_sec).toBe(10);
    fs.writeFileSync(path.join(main, 'release.mode'), 'hang');
    const t0 = Date.now();
    const r = await runRelease(main, 'T-001', { base: '', timeoutMs: 1500 });
    expect(r.run).toMatchObject({ status: 'failed', reason: 'не уложилась в 10 с — остановлена' });
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 30_000);

  it('only .qed/ and documents changed → no release, the card says why', async () => {
    const main = repoWithScript();
    setScript(main);
    const base = headHash(main)!;
    writeFile(main, 'docs/x.md', 'x\n');
    commit(main, 'docs');
    const r = await runRelease(main, 'T-001', { base });
    expect(r.run).toMatchObject({ status: 'skipped', step: 'изменились только docs/x.md' });
    // not the person's words: the card shows no chip for it (T-138)
    expect(r.run?.asked).toBeUndefined();
    expect(readRelease(main, 'T-001')?.asked).toBeUndefined();
    expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
  });

  it('no release section / merge only: nothing runs, no state', async () => {
    const main = repoWithScript();
    expect((await runRelease(main, 'T-001', { base: '' })).lines).toEqual(['выкладка: не настроена — первый «Готово» спросит, что делать']);
    setRelease(main, { mergeOnly: true });
    expect((await runRelease(main, 'T-001', { base: '' })).lines).toEqual(['выкладка: только слияние']);
    expect(readRelease(main, 'T-001')).toBeNull();
  });

  it('the merge lock held by another command → failed with the reason, nothing ran', async () => {
    const main = repoWithScript();
    setScript(main);
    // the lock of a live process that is not this one (within one process the lock is re-entrant)
    const lockFile = path.join(main, '.git', 'qed-merge.lock');
    fs.writeFileSync(lockFile, `${process.ppid} ${Date.now()} other`);
    try {
      const r = await runRelease(main, 'T-001', { base: '', lockWaitMs: 0 });
      expect(r.run).toMatchObject({ status: 'failed', reason: 'основную папку сейчас меняет другая команда QED' });
      expect(fs.existsSync(path.join(main, 'release.seen'))).toBe(false);
    } finally {
      fs.rmSync(lockFile, { force: true });
    }
  });

  it('a «running» state whose process is gone reads as cut off', () => {
    const main = makeRepo();
    writeRelease(main, { task: 'T-001', status: 'running', started: nowIso(), pid: 999_999_999, base: '', head: '' });
    expect(readRelease(main, 'T-001')).toMatchObject({ status: 'failed', reason: 'выкладка прервана: процесс закончился, не записав итог' });
  });
});
