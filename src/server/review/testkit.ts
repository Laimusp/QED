/**
 * Second opinion: helpers for its *.test.ts (temporary projects with a task in the work, the fake programs).
 * Not imported by runtime code.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commit, gitOk, initTestRepo } from '../../shared/git.js';
import type { BuildsOn } from '../../shared/schema.js';
import { ensureGitignore, ensureLayout, newTask, readTask, worktreePath, writeTask } from '../../shared/store.js';
import { copyCachedRepo } from '../../../test/helpers/repo.js';
import { makeTempDir, trackTemp } from '../../../test/helpers/temp.js';
import { snapshotsDir } from './snapshot.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_CODEX = path.join(here, 'fixtures', 'fake-review-codex.mjs');
export const FAKE_AGY = path.join(here, 'fixtures', 'fake-review-agy.mjs');
export const FAKE_CLAUDE = path.join(here, 'fixtures', 'fake-review-claude.mjs');

export function tmp(prefix: string): string {
  return makeTempDir(prefix);
}

export function write(root: string, rel: string, text: string): string {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, 'utf8');
  return f;
}

export interface Project {
  /** the main checkout */
  root: string;
  /** the task's checkout: its worktree (`worktree`), else the main one */
  task: string;
  id: string;
}

/**
 * A project in git with one task in the work: `src/app.ts` committed on the main branch, then (in the task's worktree
 * when `worktree`) a committed change, an uncommitted one and a new file — the snapshot must carry all three.
 */
export function makeProject(o: { worktree?: boolean; kind?: 'analysis'; prefix?: string; builds_on?: BuildsOn[]; status?: 'doing' | 'backlog' } = {}): Project {
  const root = tmp(o.prefix ?? 'qed-review-');
  trackTemp(snapshotsDir(root));
  const status = o.status ?? 'doing';
  if (!o.worktree && !o.kind && !o.builds_on && status === 'doing') {
    copyCachedRepo(
      'review-project-default',
      (dir) => {
        initTestRepo(dir);
        ensureLayout(dir);
        ensureGitignore(dir);
        write(dir, 'src/app.ts', 'export const a = 1;\nexport const b = a + 1;\nexport const c = 3;\n');
        write(dir, 'package-lock.json', '{"lockfileVersion":3}\n');
        write(dir, '.qed/INDEX.md', '# QED\n');
        const t = newTask(dir, { title: 'Сделать сложение', text: 'Сделать сложение\nФункция b должна вычитать.' });
        const card = readTask(dir, t.id);
        card.body = card.body.replace(/## Критерии готовности\n/, '## Критерии готовности\n- [ ] b = a - 1\n');
        writeTask(dir, card);
        commit(dir, 'init');
        const doing = readTask(dir, t.id);
        doing.status = 'doing';
        writeTask(dir, doing);
        write(dir, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 3;\n');
        commit(dir, 'task: b');
        write(dir, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 4;\n');
        write(dir, 'src/new.ts', 'export const fresh = true;\n');
        write(dir, 'package-lock.json', '{"lockfileVersion":3,"changed":true}\n');
      },
      root,
    );
    return { root, task: root, id: 'T-001' };
  }
  const baseKey = `review-project-base:${o.kind ?? ''}:${o.builds_on ? JSON.stringify(o.builds_on) : ''}`;
  copyCachedRepo(
    baseKey,
    (dir) => {
      initTestRepo(dir);
      ensureLayout(dir);
      ensureGitignore(dir);
      write(dir, 'src/app.ts', 'export const a = 1;\nexport const b = a + 1;\nexport const c = 3;\n');
      write(dir, 'package-lock.json', '{"lockfileVersion":3}\n');
      write(dir, '.qed/INDEX.md', '# QED\n');
      const t = newTask(dir, { title: 'Сделать сложение', text: 'Сделать сложение\nФункция b должна вычитать.' });
      const card = readTask(dir, t.id);
      card.body = card.body.replace(/## Критерии готовности\n/, '## Критерии готовности\n- [ ] b = a - 1\n');
      if (o.kind) card.kind = o.kind;
      if (o.builds_on) card.builds_on = o.builds_on;
      writeTask(dir, card);
      commit(dir, 'init');
    },
    root,
  );
  const id = 'T-001';
  let taskRoot = root;
  if (o.worktree) {
    taskRoot = worktreePath(root, id);
    gitOk(['worktree', 'add', '-b', `qed/${id}`, taskRoot, 'HEAD'], root);
    gitOk(['config', 'user.name', 'qed-test'], taskRoot);
    gitOk(['config', 'user.email', 'qed-test@example.invalid'], taskRoot);
  }
  const doing = readTask(taskRoot, id);
  doing.status = status;
  writeTask(taskRoot, doing);
  write(taskRoot, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 3;\n');
  commit(taskRoot, 'task: b');
  write(taskRoot, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 4;\n');
  write(taskRoot, 'src/new.ts', 'export const fresh = true;\n');
  write(taskRoot, 'package-lock.json', '{"lockfileVersion":3,"changed":true}\n');
  return { root, task: taskRoot, id };
}

/**
 * T-115: a project whose `.qed/` is not in git, the task in the work on the main card, somebody's
 * uncommitted work in the main checkout (`stats/report.py` new, `.gitignore` changed) and a worktree Claude made by
 * hand on `qed/T-001` from HEAD — no `.qed/` in it — with a committed change, an uncommitted one and a new file.
 */
export function makeHandProject(): Project {
  const root = tmp('qed-review-hand-');
  trackTemp(snapshotsDir(root));
  copyCachedRepo(
    'review-hand-base',
    (dir) => {
      initTestRepo(dir);
      write(dir, '.gitignore', 'node_modules/\n');
      write(dir, 'src/app.ts', 'export const a = 1;\nexport const b = a + 1;\nexport const c = 3;\n');
      commit(dir, 'init', ['.gitignore', 'src/app.ts']);
      ensureLayout(dir);
      ensureGitignore(dir); // QED's lines: an uncommitted change of .gitignore
      const t = newTask(dir, { title: 'Сделать сложение', text: 'Сделать сложение\nФункция b должна вычитать.' });
      writeTask(dir, { ...readTask(dir, t.id), status: 'doing' });
      write(dir, 'stats/report.py', 'print("чужая работа")\n');
    },
    root,
  );
  const id = 'T-001';
  const wt = worktreePath(root, id);
  gitOk(['worktree', 'add', '-b', `qed/${id}`, wt, 'HEAD'], root);
  gitOk(['config', 'user.name', 'qed-test'], wt);
  gitOk(['config', 'user.email', 'qed-test@example.invalid'], wt);
  write(wt, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 3;\n');
  commit(wt, 'task: b');
  write(wt, 'src/app.ts', 'export const a = 1;\nexport const b = a - 1;\nexport const c = 4;\n');
  write(wt, 'src/new.ts', 'export const fresh = true;\n');
  return { root, task: wt, id };
}

/** git's view of a checkout that a snapshot must leave as it was. */
export function gitView(cwd: string): { head: string; status: string; index: string; stash: string; branches: string } {
  return {
    head: gitOk(['rev-parse', 'HEAD'], cwd),
    status: gitOk(['status', '--porcelain', '--untracked-files=all'], cwd),
    index: gitOk(['ls-files', '--stage'], cwd),
    stash: gitOk(['stash', 'list'], cwd),
    branches: gitOk(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], cwd),
  };
}

export function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'EPERM';
  }
}
