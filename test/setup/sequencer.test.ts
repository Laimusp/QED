import { describe, expect, it } from 'vitest';
import { assignShards, normalizeTestRelPath, testFileWeight } from './sequencer.js';

describe('BalancedSequencer sharding', () => {
  const sample = [
    'src/core/done-checks.test.ts',
    'src/core/done.test.ts',
    'src/core/resolution.test.ts',
    'src/core/done-branch.test.ts',
    'src/context/coord.test.ts',
    'src/server/update/run.test.ts',
    'src/server/remote/agent.test.ts',
    'src/skills/tunnel.test.ts',
    'src/skills/remote.test.ts',
    'src/server/agy/session.test.ts',
    'test/version-script.test.ts',
    'test/public-sync.test.ts',
    ...Array.from({ length: 40 }, (_, i) => `src/shared/unit-${i}.test.ts`),
  ];

  it('partitions every file into exactly one shard deterministically regardless of input order', () => {
    for (const count of [1, 2, 4, 6]) {
      const forward = assignShards(sample, count, testFileWeight, (s) => s);
      const reversed = assignShards([...sample].reverse(), count, testFileWeight, (s) => s);
      expect(forward).toEqual(reversed);
      const flat = forward.flat();
      expect(flat).toHaveLength(sample.length);
      expect(new Set(flat)).toEqual(new Set(sample));
    }
  });

  it('balances heavy files evenly across 4 shards', () => {
    const bins = assignShards(sample, 4, testFileWeight, (s) => s);
    const loads = bins.map((b) => b.reduce((sum, f) => sum + testFileWeight(f), 0));
    const max = Math.max(...loads);
    const min = Math.min(...loads);
    expect(max / min).toBeLessThan(1.2);
  });

  it('normalizes Windows paths and applies prefix fallbacks', () => {
    expect(normalizeTestRelPath('C:\\repo', 'C:\\repo\\src\\core\\done.test.ts')).toBe('src/core/done.test.ts');
    expect(testFileWeight('src/core/done-extra.test.ts')).toBeGreaterThan(1);
    expect(testFileWeight('src/shared/plain.test.ts')).toBe(1);
  });
});
