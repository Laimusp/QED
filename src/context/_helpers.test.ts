import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gitOk, isDirty } from '../shared/git.js';
import { commitAt, fixtureRepo } from './helpers-testkit.js';

describe('context test helpers', () => {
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
