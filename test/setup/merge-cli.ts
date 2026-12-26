import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeCheckDir } from '../../src/core/mergecheck.js';
import { worktreeList } from '../../src/shared/git.js';
import { removeTempPathSync } from '../../src/shared/temp.js';
import { LEFTOVERS_FILENAME, isAllowedTeardownTempPath } from '../helpers/temp.js';

/**
 * Global Vitest setup:
 * 1. Creates one per-run temp folder (`QED_TEST_TPL_DIR`) so all workers share cached template git repos (`test/helpers/repo.ts`).
 * 2. For backend merge checks, typechecks and builds the candidate CLI in one pass. The standalone merge-check
 *    command also checks backend types, without writing to the user's build. Static checks need neither.
 */
export default function setup(): () => void {
  const tplDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tpl-run-'));
  process.env.QED_TEST_TPL_DIR = tplDir;
  const teardown = () => {
    const manifest = path.join(tplDir, LEFTOVERS_FILENAME);
    const failed: string[] = [];
    try {
      if (fs.existsSync(manifest)) {
        const paths = new Set(fs.readFileSync(manifest, 'utf8').split(/\r?\n/).filter(Boolean));
        for (const p of paths) {
          if (!isAllowedTeardownTempPath(p)) continue;
          if (!removeTempPathSync(p)) failed.push(p);
        }
      }
    } catch {
      /* best effort cleanup of worker leftovers */
    }
    if (!removeTempPathSync(tplDir)) failed.push(tplDir);
    if (failed.length) {
      console.warn(`[qed-test-cleanup] не удалось удалить временных путей после прогона: ${failed.length} (${failed.slice(0, 3).join(', ')})`);
    }
  };
  try {
    const suite = process.env.QED_MERGE_SUITE;
    const merge = process.env.QED_MERGE_CHECK === '1';
    // Documentation and the UI contracts do not start the CLI.
    if (suite === 'static' || (!merge && suite !== 'backend')) return teardown;
    const root = process.cwd();
    const main = merge && worktreeList(root)[0]?.path;
    // Only create a new build in QED's disposable check worktree. A linked or existing build belongs to its owner.
    const dist = path.join(root, 'dist');
    const build = main && path.relative(mergeCheckDir(main), path.dirname(root)) === '' && !fs.lstatSync(dist, { throwIfNoEntry: false });
    if (!build && suite !== 'backend') return teardown;
    if (build) fs.mkdirSync(dist);
    const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json', ...(build ? ['--outDir', dist] : ['--noEmit'])], {
      cwd: root, encoding: 'utf8', stdio: 'inherit', windowsHide: true,
    });
    return teardown;
  } catch (e) {
    teardown();
    throw e;
  }
}
