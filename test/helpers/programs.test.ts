/**
 * A program the tests need (T-238): not there — skipped in an ordinary run, but never in the merge check: there the
 * tests run and fail with the reason, a check that drops tests unseen is green for what it never ran.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { findBash, pathOf, program, testBash } from './programs.js';

const need = { name: 'bash', tests: 'тесты vps.sh', fix: 'поставьте Git for Windows вместе с Git Bash' };

describe('test programs: skipped outside the merge check only', () => {
  it('not there: an ordinary run skips, the merge check runs the tests and they fail with the reason', () => {
    const plain = program({ ...need, found: null, env: {} });
    expect(plain).toMatchObject({ path: null, skip: true });
    const check = program({ ...need, found: null, env: { QED_MERGE_CHECK: '1' } });
    expect(check).toMatchObject({ path: null, skip: false });
    expect(check.reason).toBe('bash не найден: его нет на этом компьютере — тесты vps.sh не могут выполниться в проверке слияния; поставьте Git for Windows вместе с Git Bash');
    expect(() => pathOf(check)).toThrow(check.reason);
  });

  it('there but silent (WSL\'s bash.exe with no Linux exits 1): the same as not there', () => {
    const silent = { ...need, found: process.execPath, probe: ['-e', 'process.exit(3)'] };
    expect(program({ ...silent, env: {} })).toMatchObject({ path: null, skip: true });
    const check = program({ ...silent, env: { QED_MERGE_CHECK: '1' } });
    expect(check.skip).toBe(false);
    expect(check.reason).toContain(`${process.execPath} не отвечает (код выхода 3)`);
  });

  it('there and answering: its full path, run in any mode; probe null — the file is enough', () => {
    for (const env of [{}, { QED_MERGE_CHECK: '1' }]) {
      const p = program({ ...need, found: process.execPath, probe: ['--version'], env });
      expect(p).toEqual({ path: process.execPath, skip: false, reason: '' });
      expect(pathOf(p)).toBe(process.execPath);
    }
    expect(program({ ...need, found: process.execPath, probe: null, env: {} }).path).toBe(process.execPath);
  });

  it('a merge check whose PATH has no git and no bash: the vps.sh tests do not skip', () => {
    const bare: NodeJS.ProcessEnv = { ...process.env, QED_MERGE_CHECK: '1' };
    for (const k of Object.keys(bare)) if (k.toUpperCase() === 'PATH') delete bare[k];
    const b = testBash(bare);
    expect(b.skip).toBe(false);
    expect(b.path).toBeNull();
    expect(b.reason).toMatch(/^bash не найден: .* — тесты vps\.sh не могут выполниться в проверке слияния; /);
  });

  const BASH = testBash();
  it.skipIf(BASH.skip)('this PC: bash by full path, and it answers', () => {
    const bash = pathOf(BASH);
    expect(path.isAbsolute(bash)).toBe(true);
    expect(findBash()).toBe(bash);
  });
});
