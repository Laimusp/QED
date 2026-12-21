import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, worktreeAdd } from '../shared/git.js';
import { DEFAULT_CONFIG } from '../shared/schema.js';
import { classify, classifyFiles } from './classify.js';
import { diffBase, isInside, repoInfo } from './repo.js';
import { resolveInitRoot } from './init.js';
import { makeRepo, tmpDir, writeFile } from './testkit.js';

describe('repo helpers', () => {
  it('isInside', () => {
    const a = tmpDir();
    expect(isInside(a, a)).toBe(true);
    expect(isInside(path.join(a, 'x', 'y'), a)).toBe(true);
    expect(isInside(path.dirname(a), a)).toBe(false);
    expect(isInside(a + '-sibling', a)).toBe(false);
  });

  it('resolveInitRoot: --repo, git top-level, existing QED root (never the home dir), else cwd', () => {
    const home = tmpDir('qed-home-');
    fs.mkdirSync(path.join(home, '.qed')); // global journal dir, not a repo
    const project = path.join(home, 'proj');
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    expect(resolveInitRoot('X:/given', project, home)).toBe(path.resolve('X:/given'));
    expect(resolveInitRoot(undefined, path.join(project, 'sub'), home)).toBe(path.join(project, 'sub')); // non-git, no config: cwd
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, 'deep', 'er'), { recursive: true });
    expect(path.resolve(resolveInitRoot(undefined, path.join(repo, 'deep', 'er'), home)).toLowerCase()).toBe(path.resolve(repo).toLowerCase());
  });
});

describe('classifyFiles (pure)', () => {
  it('matches class-1 globs with dot:true, drops ignored', () => {
    const r = classifyFiles(['src/cache.ts', 'src/api/client.ts', '.env.local', '.qed/tasks/T-001.md', 'sub\\schema.sql'], DEFAULT_CONFIG);
    expect(r).toEqual({ class: 1, triggers: ['.env.local', 'src/api/client.ts', 'sub/schema.sql'], files: ['.env.local', 'src/api/client.ts', 'src/cache.ts', 'sub/schema.sql'] });
    expect(classifyFiles(['src/cache.ts'], DEFAULT_CONFIG)).toEqual({ class: 0, triggers: [], files: ['src/cache.ts'] });
    expect(classifyFiles([], DEFAULT_CONFIG).class).toBe(0);
  });
});

describe('classify (git)', () => {
  it('class 0 for plain files, class 1 for package.json; .qed ignored', () => {
    const root = makeRepo();
    expect(classify(root)).toEqual({ class: 0, triggers: [], files: [] });
    writeFile(root, 'src/x.ts', 'x');
    writeFile(root, '.qed/tasks/T-001.md', '---\nid: T-001\ntitle: x\nstatus: backlog\n---\n');
    expect(classify(root)).toEqual({ class: 0, triggers: [], files: ['src/x.ts'] });
    writeFile(root, 'package.json', '{}');
    expect(classify(root)).toEqual({ class: 1, triggers: ['package.json'], files: ['package.json', 'src/x.ts'] });
  });

  it('works in a repo without commits and outside git', () => {
    const empty = makeRepo({ commit: false });
    writeFile(empty, 'src/y.ts', 'y');
    expect(classify(empty)).toEqual({ class: 0, triggers: [], files: ['.gitignore', 'src/y.ts'] }); // .gitignore from init is untracked too
    const plain = tmpDir();
    fs.mkdirSync(path.join(plain, '.qed'));
    expect(classify(plain)).toEqual({ class: 0, triggers: [], files: [] });
  });

  it('inside a linked worktree the diff base is the merge-base with main', () => {
    const root = makeRepo();
    const wt = path.join(root, '.qed', 'wt', 'T-002');
    worktreeAdd(root, wt, 'qed/T-002');
    const infoMain = repoInfo(root);
    expect(infoMain.inWorktree).toBe(false);
    expect(diffBase(root, infoMain)).toBe('HEAD');
    const info = repoInfo(wt);
    expect(info.inWorktree).toBe(true);
    expect(info.branch).toBe('qed/T-002');
    expect(path.resolve(info.mainRoot!).toLowerCase()).toBe(path.resolve(root).toLowerCase());
    writeFile(wt, 'package.json', '{}');
    commit(wt, 'committed on branch');
    writeFile(wt, 'src/z.ts', 'z');
    expect(diffBase(wt, info)).toMatch(/^[0-9a-f]{40}$/);
    expect(classify(wt)).toEqual({ class: 1, triggers: ['package.json'], files: ['package.json', 'src/z.ts'] });
  });
});
