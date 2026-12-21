import { expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, worktreeAdd } from '../shared/git.js';
import { taskPath } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { done } from './done.js';
import { start } from './fsm.js';
import { addTask, makeRepo, putRecord, tmpDir, writeFile } from './testkit.js';

// a project with three worktrees, tasks closed in it, the merge check run in a temporary copy: 10–17 s per test alone on
// Windows, twice that under the full run's load (36 s at a merge check, 05.11) — the 30 s default had no margin
export const SLOW = { timeout: 120_000 };

export function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export function addWorktree(main: string, id: string): string {
  const wt = path.join(main, '.qed', 'wt', id);
  worktreeAdd(main, wt, `qed/${id}`);
  fs.mkdirSync(path.dirname(taskPath(wt, id)), { recursive: true });
  fs.copyFileSync(taskPath(main, id), taskPath(wt, id));
  start(wt, id);
  return wt;
}

/**
 * A project whose check counts its runs (a file outside the repo) and fails when the result has `bad.txt`; three tasks in
 * worktrees, each closed while another QED command held the merge lock — their branches wait for the board's queue.
 */
export function waitingProject(o: { files?: Record<string, Record<string, string>> } = {}) {
  const main = makeRepo();
  const counter = path.join(tmpDir('qed-batch-count-'), 'runs.txt');
  writeFile(
    main,
    'check.mjs',
    [
      "import fs from 'node:fs';",
      `fs.appendFileSync(${JSON.stringify(counter)}, JSON.stringify([process.env.QED_MERGE_BASE, process.env.QED_MERGE_HEAD]) + '\\n');`,
      "if (fs.existsSync('bad.txt')) { console.error('bad.txt ломает проект'); process.exit(1); }",
      '',
    ].join('\n'),
  );
  writeFile(main, 'c.txt', 'value = 1\n');
  fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node check.mjs\n  timeout_sec: 60\n', 'utf8');
  // the checks of the test are allowed on this PC, as «Разрешить» on the board does (T-185)
  trustCommands(main, [{ kind: 'merge', command: 'node check.mjs' }]);
  addTask(main, 'Первая');
  addTask(main, 'Вторая');
  addTask(main, 'Третья');
  commit(main, 'base');
  const ids = ['T-001', 'T-002', 'T-003'];
  const files = o.files ?? { 'T-001': { 'a.txt': 'a\n' }, 'T-002': { 'b.txt': 'b\n' }, 'T-003': { 'd.txt': 'd\n' } };
  const wts: Record<string, string> = {};
  const lockFile = path.join(main, '.git', 'qed-merge.lock');
  fs.writeFileSync(lockFile, `${process.pid} ${Date.now()} other`);
  try {
    withEnv({ QED_MERGE_LOCK_WAIT_MS: '0' }, () => {
      for (const [i, id] of ids.entries()) {
        const wt = addWorktree(main, id);
        wts[id] = wt;
        for (const [f, text] of Object.entries(files[id] ?? {})) writeFile(wt, f, text);
        putRecord(wt, { id: `D-2026-10-21-T00${i + 1}`, task: id });
        expect(done(wt, id).merge).toMatchObject({ mode: 'pending', reason: 'busy', state: 'waiting' });
      }
    });
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  const ranges = (): [string, string][] => fs.existsSync(counter)
    ? fs.readFileSync(counter, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
    : [];
  return { main, wts, ids, ranges, runs: () => ranges().length };
}
