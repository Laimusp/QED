/**
 * Shared helpers for context tests (named *.test.ts so tsc excludes it from dist; one smoke test inside).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DecisionRecord } from '../shared/schema.js';
import { commit, git, gitOk, initTestRepo, isDirty, worktreeAdd } from '../shared/git.js';
import { ensureGitignore, ensureLayout, writeRecord } from '../shared/store.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { makeTempDir } from '../../test/helpers/temp.js';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(HERE, '../../fixtures');
export const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');
export const SID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
export const SID2 = '2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6e';

export function tmpDir(prefix = 'qed-ctx-'): string {
  return makeTempDir(prefix);
}

/** fixtures/hooks/<name>.json with fields patched (cwd is always patched by callers). */
export function hookPayload(name: string, patch: Record<string, unknown> = {}): string {
  const base = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'hooks', `${name}.json`), 'utf8')) as Record<string, unknown>;
  return JSON.stringify({ ...base, ...patch });
}

export interface FixtureRepoOptions {
  /** false → plain folder with .qed/, no git */
  git?: boolean;
  /** false → git repo without commits */
  commit?: boolean;
  /** folder name (Cyrillic allowed) */
  name?: string;
}

/** Copy of fixtures/repo in a fresh temp git repo with one commit (isDirty/diffNames work). */
export function fixtureRepo(o: FixtureRepoOptions = {}): string {
  const useGit = o.git !== false;
  const useCommit = useGit && o.commit !== false;
  const key = `ctx-fixture:${useGit ? 'g' : 'n'}:${useCommit ? 'c' : 'u'}`;
  const root = path.join(tmpDir(), o.name ?? 'repo');
  return copyCachedRepo(
    key,
    (dir) => {
      fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
      ensureLayout(dir); // fixtures/repo ships without .qed/sessions/
      if (useGit) {
        initTestRepo(dir);
        ensureGitignore(dir);
        if (useCommit) commit(dir, 'init: fixtures');
      }
    },
    root,
  );
}

/**
 * A task worktree `<main>/.qed/wt/<id>` on branch `qed/<id>` from HEAD, as the server makes it (SPEC §«Параллельная работа»): it has the
 * committed `.qed/` (config, cards, records) — whatever the main checkout gets afterwards, it does not.
 */
export function taskWorktree(main: string, id: string): string {
  const wt = path.join(main, '.qed', 'wt', id);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  worktreeAdd(main, wt, `qed/${id}`);
  ensureLayout(wt); // .qed/sessions/ is not committed
  return wt;
}

/** `git add -A && git commit` with a fixed author/committer time (stale checks compare %ct). */
export function commitAt(root: string, message: string, isoDate: string): string {
  gitOk(['add', '-A'], root);
  const r = git(['commit', '--quiet', '--no-verify', '-m', message], root, { env: { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate } });
  // a full run once got here with an empty stderr in 2 s (05.11): the code and stdout tell a refusal of git («nothing to
  // commit» goes to stdout) from a git killed from outside (-1: no exit code — a taskkill of a reused pid, say)
  if (r.code !== 0) throw new Error(`commit failed (код ${r.code}${r.code === -1 ? ' — git убит или не запустился' : ''}): ${r.stderr.trim() || r.stdout.trim() || 'git ничего не сказал'}`);
  return gitOk(['rev-parse', 'HEAD'], root);
}

/** Writes a minimal valid record; defaults: class 0, accepted. */
export function makeRecord(root: string, over: Partial<DecisionRecord> & { id: string; task: string }): DecisionRecord {
  const r: DecisionRecord = {
    date: over.id.slice(2, 12),
    title: `Запись ${over.id}`,
    class: 0,
    status: 'accepted',
    supersedes: [],
    files: [],
    tags: [],
    keywords: [],
    reusable: false,
    revisit_when: '',
    model: 'test',
    confidence: 'medium',
    human_reviewed: false,
    body: `## Решение\nРешение для ${over.task}\n\n## Доказательства\ntest: npm test → exit 0\n`,
    path: '',
    ...over,
  };
  return writeRecord(root, r);
}

// The suite below must register only when this file runs as its own test file, not in every importer.
const SELF = path.resolve(fileURLToPath(import.meta.url));
const isSelf = path.resolve(String(expect.getState().testPath ?? '')) === SELF;

describe.runIf(isSelf)('context test helpers', () => {
  it('copies the fixture repo into a clean committed git repo', () => {
    const root = fixtureRepo();
    expect(fs.existsSync(path.join(root, '.qed', 'tasks', 'T-002.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.qed', 'sessions'))).toBe(true);
    expect(isDirty(root)).toBe(false);
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    const h = commitAt(root, 'x [D-2026-10-15-T001]', '2026-10-15T12:00:00+03:00');
    expect(h).toMatch(/^[0-9a-f]{40}$/);
    expect(gitOk(['show', '-s', '--format=%ct', h], root)).toBe(String(Date.parse('2026-10-15T12:00:00+03:00') / 1000));
  });
});
