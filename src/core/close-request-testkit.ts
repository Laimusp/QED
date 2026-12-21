import path from 'node:path';
import { expect } from 'vitest';
import { commit, worktreeAdd } from '../shared/git.js';
import { worktreesDir } from '../shared/store.js';
import { start } from './fsm.js';
import { putRecord, runCli, writeFile } from './testkit.js';

export function branch(main: string, id: string, source?: string) {
  const wt = path.join(worktreesDir(main), id);
  worktreeAdd(main, wt, 'qed/' + id, source ? 'qed/' + source : 'HEAD');
  start(wt, id, { base: source, now: true });
  writeFile(wt, id + '.txt', id + '\n');
  commit(wt, 'работа ' + id);
  putRecord(wt, { task: id, id: 'D-2026-10-29-' + id.replace('-', '') });
  return wt;
}

export async function cli(main: string, ...args: string[]) {
  const run = await runCli([...args, '--json', '--repo', main]);
  expect(run.error, run.stderr + run.stdout).toBeNull();
  return JSON.parse(run.stdout);
}
