#!/usr/bin/env node
/**
 * `qed` CLI dispatcher. Modules register their own commands (SPEC §«Команды CLI»).
 * Do not add commands here — add them in <module>/commands.ts.
 */
// first: before any module can start a program, Windows stops looking for programs in the working folder (T-185)
import './shared/exe.js';
import { Command, CommanderError } from 'commander';
import { createRequire } from 'node:module';
import { register as registerCore } from './core/commands.js';
import { register as registerContext } from './context/commands.js';
import { register as registerServer } from './server/commands.js';
import { register as registerSkills } from './skills/commands.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

export function buildProgram(): Command {
  const program = new Command('qed')
    .description('QED — доска задач, сессии агентов и проверяемые решения. Для первого запуска набери qed setup')
    .version(pkg.version)
    .option('--repo <path>', 'папка проекта (по умолчанию — ближайшая папка выше, где есть .qed/)')
    .showHelpAfterError()
    // usage errors / --help / --version throw CommanderError instead of calling process.exit,
    // so the program can run in-process (e2e via buildProgram())
    .exitOverride();
  registerCore(program);
  registerContext(program);
  registerServer(program);
  registerSkills(program);
  return program;
}

/** Exit codes (SPEC §«Команды CLI»): 0 ok, 1 validation/business refusal, 2 environment error. */
export class ValidationFailure extends Error {
  constructor(public readonly lines: string[]) {
    super(lines.join('\n'));
    this.name = 'ValidationFailure';
  }
}

async function main(): Promise<void> {
  const program = buildProgram();
  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    if (e instanceof CommanderError) {
      // help/version → 0; usage errors → commander's own exit code (message already printed)
      process.exit(e.exitCode);
    }
    if (e instanceof ValidationFailure) {
      for (const l of e.lines) console.error(l);
      process.exit(1);
    }
    console.error((e as Error).message ?? String(e));
    process.exit(2);
  }
}

const isDirect = process.argv[1] && /(^|[\\/])(cli|qed)(\.[cm]?[jt]s)?$/.test(process.argv[1]);
if (isDirect) void main();
