/**
 * T-238: the `.gitignore` lines `qed init` adds go into git at once — left uncommitted, a merge took them for somebody's
 * work in the main checkout and the branch waited for a clean checkout. A `.gitignore` somebody changed and did not
 * commit is not QED's to commit: the lines are added, the file stays as it is in git.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitOk } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { GITIGNORE_COMMIT_MESSAGE, init } from './init.js';
import { isolateHome, read, tmpDir, writeFile } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

const status = (root: string, rel: string) => git(['status', '--porcelain', '--untracked-files=all', '--', rel], root).stdout.trimEnd();

function repo(gitignore: string | null): string {
  const root = tmpDir('qed-init-');
  initCachedTestRepo(root);
  writeFile(root, 'README.md', 'проект\n');
  if (gitignore !== null) writeFile(root, '.gitignore', gitignore);
  commit(root, 'base');
  return root;
}

describe('qed init commits its own .gitignore lines (T-238)', () => {
  it('a project without .gitignore: the file with QED lines is committed alone', () => {
    const root = repo(null);
    const r = init(root);
    expect(r.gitignore).toBe(true);
    expect(status(root, '.gitignore')).toBe('');
    expect(gitOk(['log', '-1', '--format=%s'], root)).toBe(GITIGNORE_COMMIT_MESSAGE);
    expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], root)).toBe('.gitignore');
    // the rest of the layout is not committed by it: config.yaml is the person's
    expect(status(root, '.qed')).not.toBe('');
  });

  it('a committed .gitignore of the project: the lines added and committed, the project\'s lines kept', () => {
    const root = repo('node_modules/\n');
    init(root);
    expect(status(root, '.gitignore')).toBe('');
    expect(read(path.join(root, '.gitignore'))).toMatch(/^node_modules\/\n# QED: .*\n\.qed\/sessions\/\n\.qed\/wt\/\n$/);
  });

  it('.gitignore changed by somebody and not committed: the lines are added, nothing is committed', () => {
    const root = repo('node_modules/\n');
    fs.appendFileSync(path.join(root, '.gitignore'), 'dist/\n');
    const head = gitOk(['rev-parse', 'HEAD'], root);
    init(root);
    expect(gitOk(['rev-parse', 'HEAD'], root)).toBe(head);
    expect(status(root, '.gitignore')).toBe(' M .gitignore');
    expect(read(path.join(root, '.gitignore'))).toContain('.qed/wt/');
  });

  it('a repeated init changes nothing and commits nothing', () => {
    const root = repo(null);
    init(root);
    const head = gitOk(['rev-parse', 'HEAD'], root);
    expect(init(root).gitignore).toBe(false);
    expect(gitOk(['rev-parse', 'HEAD'], root)).toBe(head);
  });
});
