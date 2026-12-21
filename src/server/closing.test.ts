import { describe, expect, it } from 'vitest';
import { closingRunsIn } from './app.js';

const shell = (command: string) => ({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command }] });

describe('T-162: a closing left running in the background, as a Stop names it', () => {
  it('qed done / qed merge in any spelling of the command line', () => {
    for (const c of [
      'qed done T-157 --json',
      'qed.cmd done T-1',
      'cd C:/x && qed done T-001',
      'qed --repo "C:\\Users\\dev\\my qed" done T-002',
      'qed --repo C:/x/.qed/wt/T-3 done T-3',
      'qed --json merge T-1 T-2',
      'while true; do qed done T-157 --json; sleep 30; done',
    ])
      expect(closingRunsIn(shell(c)), c).toBe(true);
  });

  it('other commands, other kinds of work, no list — no closing', () => {
    for (const c of ['qed note T-1 --stdin', 'npm test', 'echo done', 'qed release run T-1', 'git merge main']) expect(closingRunsIn(shell(c)), c).toBe(false);
    expect(closingRunsIn({ background_tasks: [{ type: 'subagent', command: 'qed done T-1' }] })).toBe(false);
    expect(closingRunsIn({})).toBe(false);
    expect(closingRunsIn({ background_tasks: 'qed done' })).toBe(false);
  });
});
