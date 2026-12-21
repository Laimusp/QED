/**
 * Programs the tests run (bash for vps.sh, openssl, csc.exe) by full path: the same files whoever runs
 * `npm test` — a session in Git Bash, PowerShell, the board's merge check (T-238). On Windows bash and openssl are those
 * of Git for Windows next to the git on PATH. Bare `bash` in the board's PATH is WSL's `System32\bash.exe`, which
 * fails with no Linux installed: 12 tests of remote.test.ts skipped in the board's merge checks on 18.11 while every
 * session ran them.
 *
 * `gitBash` of src/core/mergecheck.ts finds Git Bash for the checks the same way — a twin: a test of another module
 * cannot take it from src/core; src/core/mergecheck.test.ts holds the two equal.
 *
 * A program that is not there: the tests are skipped in an ordinary run, but in the merge check (QED_MERGE_CHECK=1)
 * they run and fail with the reason — a check that drops tests unseen is green for what it never ran.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInPath } from '../../src/shared/exe.js';

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The root of Git for Windows of the git on PATH of `env` — the folder with its MSYS bash `usr\bin\bash.exe`: three up
 * from `git --exec-path` (`<root>\mingw64\libexec\git-core`), else up from git.exe (`<root>\cmd`, `<root>\bin`,
 * `<root>\mingw64\bin`); null — none, or not Windows.
 */
export function gitForWindows(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return null;
  const exe = findInPath('git', { env });
  if (!exe) return null;
  const roots: string[] = [];
  const r = spawnSync(exe, ['--exec-path'], { cwd: os.tmpdir(), env: { ...env, LC_ALL: 'C.UTF-8' }, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  const exec = r.status === 0 ? (r.stdout ?? '').trim() : '';
  if (/[\\/]libexec[\\/]git-core[\\/]?$/i.test(exec)) roots.push(path.resolve(exec, '..', '..', '..'));
  for (let d = path.dirname(exe), i = 0; i < 3; d = path.dirname(d), i++) roots.push(d);
  return roots.find((root) => isFile(path.join(root, 'usr', 'bin', 'bash.exe'))) ?? null;
}

/**
 * bash for the tests: on Windows Git Bash's launcher `<root>\bin\bash.exe` — it puts MSYS's /usr/bin on its scripts'
 * PATH, so grep and sed are there whoever started it — else its `usr\bin\bash.exe`; elsewhere `bash` of PATH.
 */
export function findBash(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return findInPath('bash', { env });
  const root = gitForWindows(env);
  if (!root) return null;
  const launcher = path.join(root, 'bin', 'bash.exe');
  return isFile(launcher) ? launcher : path.join(root, 'usr', 'bin', 'bash.exe');
}

/** openssl: on Windows that of Git for Windows (the same file in every environment), else the one of PATH. */
export function findOpenssl(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = gitForWindows(env);
  for (const sub of ['mingw64', 'clangarm64', 'mingw32', 'usr']) {
    if (!root) break;
    const f = path.join(root, sub, 'bin', 'openssl.exe');
    if (isFile(f)) return f;
  }
  return findInPath('openssl', { env });
}

export interface Program {
  /** null — not there (or does not answer): `reason` says so */
  path: string | null;
  /** skip the tests: the program is not there and this is no merge check */
  skip: boolean;
  /** «<name> не найден: … — <tests> не могут выполниться в проверке слияния; …» */
  reason: string;
}

export interface ProgramNeed {
  /** the program's name for the reason: bash, openssl */
  name: string;
  /** what the finder found */
  found: string | null;
  /** the tests that need it, for the reason: «тесты vps.sh» */
  tests: string;
  /** what to do for it, for the reason: «поставьте Git for Windows вместе с Git Bash» */
  fix: string;
  /** a run that must end with 0 to count it there (`--version`); null — the file is enough */
  probe?: string[] | null;
  /** why it is not there, for the reason; default «его нет на этом компьютере» */
  missing?: string;
  env?: NodeJS.ProcessEnv;
}

/** A program the tests need, checked once per test file (see the head of this file). */
export function program(n: ProgramNeed): Program {
  const env = n.env ?? process.env;
  let why = '';
  if (!n.found) why = n.missing ?? 'его нет на этом компьютере';
  else if (n.probe !== null) {
    const r = spawnSync(n.found, n.probe ?? ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    if (r.status !== 0) why = `${n.found} не отвечает (${r.error ? r.error.message : `код выхода ${r.status ?? '—'}`})`;
  }
  if (!why) return { path: n.found, skip: false, reason: '' };
  return { path: null, skip: env.QED_MERGE_CHECK !== '1', reason: `${n.name} не найден: ${why} — ${n.tests} не могут выполниться в проверке слияния; ${n.fix}` };
}

/** The path of a program a test is about to run; not there — the test fails with the reason. */
export function pathOf(p: Program): string {
  if (!p.path) throw new Error(p.reason);
  return p.path;
}

/** bash for the tests of vps.sh. */
export function testBash(env: NodeJS.ProcessEnv = process.env): Program {
  const win = process.platform === 'win32';
  return program({
    name: 'bash',
    found: findBash(env),
    tests: 'тесты vps.sh',
    missing: win ? 'рядом с git из PATH нет Git Bash (usr\\bin\\bash.exe)' : 'его нет в PATH',
    fix: win ? 'поставьте Git for Windows вместе с Git Bash' : 'поставьте bash',
    env,
  });
}
