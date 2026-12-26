import fs from 'node:fs';
import path from 'node:path';
import { commit, worktreeAdd } from '../shared/git.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { rmTemp, trackTemp } from '../../test/helpers/temp.js';
import { start } from './fsm.js';
import { mergeCheckDir } from './mergecheck.js';
import { setRelease } from './release.js';
import { addTask, makeRepo, putRecord, tmpDir, writeFile } from './testkit.js';

/**
 * A release script of the project: prints its steps and a note, records what it was given, fails on «fail» in
 * `release.mode` of the repo (a file the test writes) — the way a real script decides by the project's state.
 */
export const SCRIPT = `import fs from 'node:fs';
const mode = fs.existsSync('release.mode') ? fs.readFileSync('release.mode', 'utf8').trim() : 'ok';
fs.writeFileSync('release.seen', JSON.stringify({ task: process.env.QED_TASK, base: process.env.QED_RELEASE_BASE, head: process.env.QED_RELEASE_HEAD }));
console.log('::step сборка');
console.log('собираю…');
if (mode === 'fail') { console.error('ошибка сборки: нет файла x'); process.exit(3); }
if (mode === 'hang') { setTimeout(() => {}, 60_000); }
else { console.log('::step установка'); console.log('::note перезапусти сервер — он менялся'); }
`;

/** main checkout with the release script and `release.mode` ignored by git (the test flips it) */
export function repoWithScript(): string {
  const repo = copyCachedRepo(
    'release-with-script',
    (dir) => {
      const seed = makeRepo();
      try {
        fs.cpSync(seed, dir, { recursive: true });
      } finally {
        rmTemp(seed);
      }
      writeFile(dir, 'scripts/release.mjs', SCRIPT);
      fs.appendFileSync(path.join(dir, '.gitignore'), 'release.mode\nrelease.seen\n');
      commit(dir, 'release script');
    },
    tmpDir(),
  );
  trackTemp(mergeCheckDir(repo));
  return repo;
}

export function setScript(root: string, extra: { timeoutSec?: number } = {}) {
  return setRelease(root, { command: 'node scripts/release.mjs', summary: 'сборка и установка', ...extra });
}

export function seen(main: string): { task: string; base: string; head: string } {
  return JSON.parse(fs.readFileSync(path.join(main, 'release.seen'), 'utf8'));
}

export function worktreeTask(main: string) {
  addTask(main, 'Кэш ответов API');
  commit(main, 'card');
  const wt = path.join(main, '.qed', 'wt', 'T-001');
  worktreeAdd(main, wt, 'qed/T-001');
  start(wt, 'T-001');
  writeFile(wt, 'src/a.ts', 'a\n');
  putRecord(wt, { id: 'D-2026-10-21-T001', task: 'T-001' });
  return wt;
}
