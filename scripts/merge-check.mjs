// QED's own merge.checks command, run in the checkout of the candidate commit.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';

// Changed module → other modules that consume its CLI or import it in their tests.
// The server's async runner also calls core, context and skills. test/ runs for every module.
const consumers = {
  core: ['context', 'server'],
  context: ['core', 'server'],
  server: ['context'],
  skills: ['server'],
};

const docsTest = 'test/docs.test.ts';
const uiContracts = [docsTest, 'test/icons.test.ts', 'test/safari16.test.ts', 'test/styles.test.ts', 'test/terminal-widths.test.ts'];
const full = { filters: [], backendTypes: true, ui: true };

export function selectChecks(files) {
  if (!files?.length) return full;
  const modules = new Set();
  let ui = false;
  for (const file of files) {
    // Cards, records and the index accompany nearly every merge. Config and other unknown files do count.
    if (/^\.qed\/(?:(?:tasks|decisions|analysis)\/[^/]+\.md|(?:INDEX|log)\.md)$/.test(file)) continue;
    if (/^(?:docs\/.*|[^/]+)\.md$/.test(file)) continue;
    if (/(?:^|\/)(?:[^/]+\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json|package(?:-lock)?\.json)$/.test(file)) return full;
    if (file.startsWith('ui/')) {
      ui = true;
      continue;
    }
    const module = /^src\/([^/]+)\//.exec(file)?.[1];
    if (!Object.hasOwn(consumers, module)) return full;
    modules.add(module);
    for (const caller of consumers[module]) modules.add(caller);
  }
  if (!modules.size) return { filters: ui ? uiContracts : [docsTest], backendTypes: false, ui };
  return { filters: ['test/', ...[...modules].sort().map((m) => `src/${m}/`)], backendTypes: true, ui };
}

/** A missing/unreadable range (older QED, standalone run, resolution proof) always takes the full suite. */
export async function changedFiles(root, base, head) {
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!oid.test(base) || !oid.test(head)) return null;
  try {
    const { git } = await tsImport('../src/shared/git.ts', import.meta.url);
    const checkout = git(['rev-parse', '--verify', 'HEAD'], root);
    if (checkout.code !== 0 || checkout.stdout.trim() !== head) return null;
    // NUL keeps whitespace and unusual names intact. A move selects tests for both the deletion and the addition.
    const result = git(['diff', '--no-renames', '--name-only', '-z', base, head, '--'], root);
    return result.code === 0 ? result.stdout.split('\0').filter(Boolean) : null;
  } catch {
    // The candidate may itself have moved or broken the shared git helper.
    return null;
  }
}

function run(bin, args, env) {
  console.log(`$ ${path.basename(bin)} ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [bin, ...args], { env, stdio: 'inherit', encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

async function main() {
  const files = await changedFiles(process.cwd(), process.env.QED_MERGE_BASE, process.env.QED_MERGE_HEAD);
  const plan = selectChecks(files);
  const vitest = path.join('node_modules', 'vitest', 'vitest.mjs');
  if (plan.ui) {
    const types = run(path.join('node_modules', 'typescript', 'bin', 'tsc'), ['-p', 'ui/tsconfig.json', '--noEmit'], process.env);
    if (types !== 0) return types;
    const tests = run(vitest, ['run', '--config', 'ui/vitest.config.ts'], process.env);
    if (tests !== 0) return tests;
  }
  return run(vitest, ['run', ...plan.filters], { ...process.env, QED_MERGE_SUITE: plan.backendTypes ? 'backend' : 'static' });
}

// The checkout or the entry point may be reached through a junction or symlink.
const entry = process.argv[1];
if (entry && existsSync(entry) && path.relative(realpathSync(entry), realpathSync(fileURLToPath(import.meta.url))) === '') {
  process.exitCode = await main();
}
