import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { changedFiles, selectChecks } from '../scripts/merge-check.mjs';
import { register as context } from '../src/context/commands.js';
import { register as core } from '../src/core/commands.js';
import { register as server } from '../src/server/commands.js';
import { register as skills } from '../src/skills/commands.js';
import { commit, gitOk } from '../src/shared/git.js';
import { initCachedTestRepo } from './helpers/repo.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const full = { filters: [], backendTypes: true, ui: true };
const card = '.qed/tasks/T-001.md';

describe('merge check selection', () => {
  it('documents and UI, including their checks that read source files directly', () => {
    expect(selectChecks([card, 'docs/guide/start.md', 'SPEC.md'])).toEqual({
      filters: ['test/docs.test.ts'], backendTypes: false, ui: false,
    });
    expect(selectChecks(['README.md', 'ui/src/components/Board.tsx', card])).toEqual({
      filters: ['test/docs.test.ts', 'test/icons.test.ts', 'test/safari16.test.ts', 'test/styles.test.ts', 'test/terminal-widths.test.ts'],
      backendTypes: false, ui: true,
    });
  });

  it('modules and their callers, with the union of suites for mixed changes', () => {
    expect(selectChecks([card, 'src/server/app.ts'])).toEqual({
      filters: ['test/', 'src/context/', 'src/server/'], backendTypes: true, ui: false,
    });
    expect(selectChecks(['src/skills/launcher/QED.cs', 'src/core/new.ts', 'ui/index.html'])).toEqual({
      filters: ['test/', 'src/context/', 'src/core/', 'src/server/', 'src/skills/'], backendTypes: true, ui: true,
    });
  });

  it('shared code, inputs of tests and tools, configs, unknown paths and missing ranges run everything', () => {
    for (const f of ['src/shared/api.ts', 'src/cli.ts', 'fixtures/records/example.md', 'test/setup/home.ts', 'test/new.test.ts',
      'package-lock.json', 'vitest.config.ts', 'ui/tsconfig.json', '.qed/config.yaml', 'scripts/new.mjs', 'skills/example/SKILL.md',
      'src/future/file.ts', 'unknown/guide.md']) {
      expect(selectChecks(['ui/src/file.ts', f, card]), f).toEqual(full);
    }
    expect(selectChecks(null)).toEqual(full);
    expect(selectChecks([])).toEqual(full);
  });

  it('uses the entire Git range, including the old path of a rename, and fails closed on a bad range', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-check-paths-'));
    try {
      initCachedTestRepo(repo);
      fs.mkdirSync(path.join(repo, 'src/shared'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src/shared/old.ts'), 'content\n');
      const base = commit(repo, 'base');
      fs.mkdirSync(path.join(repo, 'docs'));
      gitOk(['mv', 'src/shared/old.ts', 'docs/новое имя.md'], repo);
      const first = commit(repo, 'rename');
      fs.mkdirSync(path.join(repo, 'ui'));
      fs.writeFileSync(path.join(repo, 'ui/page.ts'), 'second\n');
      const head = commit(repo, 'second change');
      const files = await changedFiles(repo, base, head);
      expect(files).toEqual(['docs/новое имя.md', 'src/shared/old.ts', 'ui/page.ts']);
      expect(selectChecks(files)).toEqual(full);
      for (const pair of [[undefined, head], [base, undefined], ['--stat', head], ['f'.repeat(40), head], [base, first]]) {
        expect(await changedFiles(repo, ...pair)).toBeNull();
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

// Take command ownership from the actual top-level CLI registrations (e.g. "serve" and "remote vps"
// belong to different modules). A new or computed runSelf command must never silently drop a dependency.
function commandOwners(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [area, register] of Object.entries({ context, core, server, skills })) {
    const program = new Command();
    register(program);
    for (const command of program.commands) {
      for (const name of [command.name(), ...command.aliases()]) owners.set(name, `src/${area}/commands.ts`);
    }
  }
  return owners;
}

it('the selection covers inter-module imports and runSelf calls in src/ and test/', () => {
  const owners = commandOwners();
  const problems: string[] = [];
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'], ['**/node_modules/**'], ['src/**/*', 'test/**/*']);
  expect(files.length).toBeGreaterThan(0);
  for (const filename of files) {
    const file = path.relative(root, filename).split(path.sep).join('/');
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
    const names = new Set(['runSelf']);
    for (const stmt of source.statements) {
      const bindings = ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const b of bindings.elements) if (b.propertyName?.text === 'runSelf') names.add(b.name.text);
      }
    }
    const report = (n: ts.Node, msg: string) => {
      const { line } = source.getLineAndCharacterOfPosition(n.getStart(source));
      problems.push(`${file}:${line + 1}: ${msg}`);
    };
    const dependency = (node: ts.Node, provider: string) => {
      const { filters } = selectChecks([provider]);
      // The CLI dispatcher itself is exercised by test/e2e. For a module, select its suite; for a test, the file.
      const caller = file === 'src/cli.ts' ? 'test/e2e/flow.test.ts' : file;
      if (filters.length && !filters.some((f: string) => caller.startsWith(f))) {
        report(node, `changing ${provider} misses ${caller}`);
      }
    };
    const imported = (n: ts.Node) => {
      if (!ts.isStringLiteralLike(n)) report(n, 'cannot determine the imported module');
      else if (n.text.startsWith('.')) dependency(n, path.posix.join(path.posix.dirname(file), n.text));
    };
    const selfCall = (ref: ts.Node) => {
      const call = ref.parent;
      if (!ts.isCallExpression(call) || call.expression !== ref) {
        report(ref, 'cannot determine the command of this indirect runSelf reference');
        return;
      }
      const argv = call.arguments[0];
      const args = argv && ts.isArrayLiteralExpression(argv) ? argv.elements : [];
      const [first] = args;
      const cmd = first && ts.isStringLiteralLike(first) && first.text === '--repo' ? args[2] : first;
      const provider = cmd && ts.isStringLiteralLike(cmd) && owners.get(cmd.text);
      if (provider) dependency(call, provider);
      else report(call, `unknown command in ${call.getText(source)}`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) imported(node.moduleSpecifier);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        imported(node.argument.literal);
      } else if (ts.isExternalModuleReference(node)) {
        imported(node.expression);
      } else if (ts.isIdentifier(node) && names.has(node.text)) {
        const p = node.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === node) selfCall(p);
        else if (!ts.isImportSpecifier(p) && !(ts.isFunctionDeclaration(p) && p.name === node)) selfCall(node);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'runSelf') {
        selfCall(node);
      } else if (ts.isCallExpression(node)) {
        const fn = node.expression;
        if (fn.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === 'require')) {
          imported(node.arguments[0]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(problems).toEqual([]);
});
