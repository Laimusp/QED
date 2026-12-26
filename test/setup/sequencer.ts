/**
 * Balanced Vitest sequencer for local runs and sharded CI (`--shard=i/N`):
 * - `sort()`: schedules heavy integration/git files first (using Vitest cached durations when present, else static
 *   measured weights) so fresh runs and CI shards never suffer a long tail of slow files launched at the end.
 * - `shard()`: distributes files across shards using deterministic LPT (Longest Processing Time) bin-packing rather
 *   than equal-count slicing, keeping CI shard wall times balanced while covering every file in exactly one shard.
 */
import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const FILE_WEIGHTS: Readonly<Record<string, number>> = {
  'src/core/done-checks.test.ts': 40,
  'src/core/done.test.ts': 38,
  'src/core/resolution.test.ts': 35,
  'src/core/done-branch.test.ts': 28,
  'src/context/coord.test.ts': 28,
  'src/server/update/run.test.ts': 26,
  'src/core/done-main.test.ts': 24,
  'src/core/release-done.test.ts': 24,
  'src/core/release-manual.test.ts': 22,
  'src/core/done-worktree.test.ts': 22,
  'src/core/done-worktree-extra.test.ts': 22,
  'src/core/batch.test.ts': 22,
  'src/core/done-main-busy.test.ts': 20,
  'src/server/remote/agent.test.ts': 24,
  'src/server/update/service.test.ts': 20,
  'src/core/close-request.test.ts': 20,
  'src/skills/tunnel.test.ts': 20,
  'src/skills/remote.test.ts': 18,
  'src/server/agy/session.test.ts': 18,
  'src/server/codex/session.test.ts': 18,
  'src/server/server-events.test.ts': 18,
  'src/server/server-routes.test.ts': 18,
  'src/server/server.test.ts': 18,
  'src/server/chat-lifecycle.test.ts': 18,
  'test/version-script.test.ts': 18,
  'test/public-sync.test.ts': 18,
  'test/publish.test.ts': 16,
  'src/core/leftovers.test.ts': 16,
  'src/server/server-multi.test.ts': 14,
  'src/server/state.test.ts': 14,
  'src/core/close-request-release.test.ts': 14,
  'src/core/release.test.ts': 14,
  'src/server/chat.test.ts': 14,
  'src/core/batch-edges.test.ts': 12,
  'src/core/batch-join.test.ts': 12,
  'src/server/deferred-live.test.ts': 10,
  'src/context/hook.test.ts': 10,
  'src/context/use.test.ts': 10,
  'src/context/edit.test.ts': 10,
  'src/server/helpers/registry.test.ts': 10,
  'src/server/ptyhost.test.ts': 10,
  'test/e2e/flow.test.ts': 10,
  'test/e2e/claude-hook.test.ts': 8,
};

export function normalizeTestRelPath(root: string, moduleId: string): string {
  const rel = path.isAbsolute(moduleId) ? path.relative(root, moduleId) : moduleId;
  return rel.replace(/\\/g, '/');
}

export function testFileWeight(relPath: string): number {
  const norm = relPath.replace(/\\/g, '/');
  const exact = FILE_WEIGHTS[norm];
  if (exact !== undefined) return exact;
  if (norm.startsWith('src/core/done')) return 18;
  if (norm.startsWith('src/core/batch')) return 12;
  if (norm.startsWith('src/core/release')) return 14;
  if (norm.startsWith('src/server/update/')) return 12;
  if (norm.startsWith('test/e2e/')) return 8;
  return 1;
}

/**
 * Deterministic Longest-Processing-Time-first (LPT) partitioning into `count` buckets.
 * Every item lands in exactly one bucket regardless of input order.
 */
export function assignShards<T>(
  items: readonly T[],
  count: number,
  weightOf: (item: T) => number,
  keyOf: (item: T) => string,
): T[][] {
  const sorted = [...items].sort((a, b) => {
    const dw = weightOf(b) - weightOf(a);
    if (dw !== 0) return dw;
    const ka = keyOf(a);
    const kb = keyOf(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  if (count <= 1) return [sorted];
  const bins: T[][] = Array.from({ length: count }, () => []);
  const loads = new Array<number>(count).fill(0);
  for (const item of sorted) {
    let best = 0;
    for (let i = 1; i < count; i++) {
      if (loads[i] < loads[best] || (loads[i] === loads[best] && bins[i].length < bins[best].length)) {
        best = i;
      }
    }
    bins[best].push(item);
    loads[best] += weightOf(item);
  }
  return bins;
}

export class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard || shard.count <= 1) return files;
    const root = this.ctx.config.root;
    const bins = assignShards(
      files,
      shard.count,
      (spec) => testFileWeight(normalizeTestRelPath(root, spec.moduleId)),
      (spec) => `${spec.project.name}:${normalizeTestRelPath(root, spec.moduleId)}`,
    );
    return bins[shard.index - 1] ?? [];
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const root = this.ctx.config.root;
    const cache = this.ctx.cache;
    const score = (spec: TestSpecification): number => {
      const floor = testFileWeight(normalizeTestRelPath(root, spec.moduleId)) * 1000;
      const cached = cache.getTestSpecificationResult(spec);
      if (cached && typeof cached.duration === 'number' && cached.duration > 0) return Math.max(cached.duration, floor);
      return floor;
    };
    return [...files].sort((a, b) => {
      const groupDiff = a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder;
      if (groupDiff !== 0) return groupDiff;
      if (a.project.name !== b.project.name) return a.project.name < b.project.name ? -1 : 1;
      if (a.project.config.isolate && !b.project.config.isolate) return -1;
      if (!a.project.config.isolate && b.project.config.isolate) return 1;
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      const ka = normalizeTestRelPath(root, a.moduleId);
      const kb = normalizeTestRelPath(root, b.moduleId);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }
}
