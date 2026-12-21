/**
 * core: what a task's merge is checked by before the main branch moves to it (SPEC §«Параллельная работа», T-117).
 *
 * - `mergeTree` — git's merge of two commits in its object store (`git merge-tree --write-tree`): the tree of the result
 *   and the files in conflict; no checkout is touched.
 * - `runMergeChecks` — the project's checks (`merge.checks` of config.yaml) in a temporary copy of the merge result
 *   (`git worktree add --detach` in the system's temp folder), the folders of `merge.link` linked into it from the main
 *   checkout. Each command runs under a small node wrapper that kills its whole process tree on the time limit: a
 *   synchronous spawn kills only the shell on Windows, and the test runner would live on.
 * - `checkEnv` — the checks' environment, the same whoever calls `qed done` (T-238): one language (`CHECK_LOCALE`)
 *   and, on Windows, Git Bash first on PATH (`gitBash`).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envValue, findInPath } from '../shared/exe.js';
import { git, unlinkWorktreeLinks } from '../shared/git.js';
import { oneLine, shorten } from '../shared/labels.js';
import type { MergeConfig } from '../shared/schema.js';

export interface MergeTree {
  /** the result's tree; with conflicts its files carry conflict markers */
  tree: string;
  /** files in conflict, relative to the top of the work tree */
  conflicts: string[];
  /** git refused (unrelated histories, a bad commit): its words */
  error?: string;
}

/** `git merge-tree --write-tree` of `a` and `b`, run in `top` (the top of the work tree). */
export function mergeTree(top: string, a: string, b: string): MergeTree {
  const r = git(['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', a, b], top);
  if (r.code !== 0 && r.code !== 1) {
    const text = (r.stderr || r.stdout).trim();
    // git before 2.38 has no `--write-tree`: it prints the usage of the old merge-tree
    if (/usage: git merge-tree|unknown option/i.test(text)) return { tree: '', conflicts: [], error: 'git слишком старый: QED вливает ветки через git merge-tree --write-tree — нужен git 2.38 или новее' };
    return { tree: '', conflicts: [], error: text || `git merge-tree: код выхода ${r.code}` };
  }
  // «<tree> NUL <file> NUL <file> NUL …»
  const [tree, ...rest] = r.stdout.split('\0');
  return { tree: tree.trim(), conflicts: [...new Set(rest.filter(Boolean))] };
}

// ---------- the project's checks in a copy of the result ----------------------------------------------------------

export interface MergeCheckRun {
  ok: boolean;
  /** the commands that passed */
  ran: string[];
  exitCode?: number;
  /** failed: one line — which check and how */
  reason: string;
  /** failed: the last lines of its output */
  tail: string[];
  /** the whole output */
  log: string;
}

/** The two immutable commits of a move, including every branch in a batch. */
interface MergeRange {
  base: string;
  head: string;
}

const TAIL_LINES = 20;
const TIMEOUT_EXIT = 124;
const TIMEOUT_MARK = '[QED] остановлена: не уложилась во время на проверки';

/** `%TEMP%\qed-merge\<16 hex of the project path>` — the copies and logs of the project's merge checks. */
export function mergeCheckDir(mainRoot: string): string {
  const key = createHash('sha1').update(path.resolve(mainRoot).toLowerCase()).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'qed-merge', key);
}

/** Runs one command with its output appended to `log`; the whole process tree is killed after `ms`. */
const WRAPPER = `
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const [cmd, ms, log, mark] = process.argv.slice(1);
const fd = fs.openSync(log, 'a');
let timedOut = false;
const child = spawn(cmd, { shell: true, stdio: ['ignore', fd, fd], windowsHide: true, detached: process.platform !== 'win32' });
const kill = () => {
  // an exited child's pid may name another process by now (T-198)
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
};
const timer = setTimeout(() => { timedOut = true; kill(); }, Number(ms));
child.on('error', (e) => { fs.writeSync(fd, 'команда не запустилась: ' + e.message + '\\n'); process.exit(127); });
child.on('close', (code) => { clearTimeout(timer); if (timedOut) fs.writeSync(fd, '\\n' + mark + '\\n'); process.exit(timedOut ? ${TIMEOUT_EXIT} : code === null ? 1 : code); });
`;

/**
 * The language of every check, whoever runs it (T-238). The board's server has no LANG, a Claude Code session in Git
 * Bash has ru_RU.UTF-8 — and under ru_RU bash's `[[ x =~ ^[a-z]+$ ]]` takes capitals: on 05.11 a branch green in the
 * board's check turned main red in every session. C.UTF-8: ranges by code point, UTF-8 for Russian text, git's
 * messages untranslated — what shared/git.ts gives git already. The tests take the same value from
 * test/setup/locale.ts (src/core cannot import it; mergecheck.test.ts holds the two equal).
 */
export const CHECK_LOCALE = 'C.UTF-8';

/** LANG, LANGUAGE (gettext reads it before LC_ALL) and every LC_*. */
const LOCALE_VAR = /^(LANG|LANGUAGE|LC_[A-Z]+)$/i;

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Git Bash of the git on PATH of `env`, by full path (Windows, T-238); null — no Git for Windows with its bash
 * (MinGit), or not Windows: there `bash` of PATH is the one. The root of Git for Windows is the folder with its MSYS
 * bash `usr\bin\bash.exe`: three up from `git --exec-path` (`<root>\mingw64\libexec\git-core`), else up from git.exe
 * (`<root>\cmd`, `<root>\bin`, `<root>\mingw64\bin` — a shim of scoop has the first only). The bash is the launcher
 * `<root>\bin\bash.exe`: it puts MSYS's /usr/bin on its scripts' PATH — `usr\bin\bash.exe` alone, with no
 * `usr\bin` on PATH (the board's), finds no grep or sed. Never `bash` of the board's PATH: that is WSL's
 * `System32\bash.exe`, which fails with no Linux installed, and 12 tests of remote.test.ts skipped in the board's
 * checks on 18.11 while every session ran them. The tests find it the same way: test/helpers/programs.ts.
 */
const gitBashCache = new Map<string, { bash: string; msys: string }>();
const gitExecPathCache = new Map<string, string>();

function gitExecPath(exe: string, env: NodeJS.ProcessEnv): string {
  let key = exe.toLowerCase();
  try {
    const st = fs.statSync(exe);
    key = `${key}:${st.size}:${st.mtimeMs}`;
  } catch {
    /* fall back to path key */
  }
  const hit = gitExecPathCache.get(key);
  if (hit !== undefined) return hit;
  const r = spawnSync(exe, ['--exec-path'], { cwd: os.tmpdir(), env: { ...env, LC_ALL: CHECK_LOCALE }, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  const exec = r.status === 0 ? (r.stdout ?? '').trim() : '';
  if (gitExecPathCache.size >= 64) gitExecPathCache.clear();
  gitExecPathCache.set(key, exec);
  return exec;
}

export function gitBash(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return null;
  const pathKey = envValue(env, 'PATH') ?? '';
  const hit = gitBashCache.get(pathKey);
  if (hit) {
    if (isFile(hit.bash) && isFile(hit.msys)) return hit.bash;
    gitBashCache.delete(pathKey);
  }
  const exe = findInPath('git', { env });
  if (!exe) return null;
  const roots: string[] = [];
  const exec = gitExecPath(exe, env);
  if (/[\\/]libexec[\\/]git-core[\\/]?$/i.test(exec)) roots.push(path.resolve(exec, '..', '..', '..'));
  for (let d = path.dirname(exe), i = 0; i < 3; d = path.dirname(d), i++) roots.push(d);
  for (const root of roots) {
    const msys = path.join(root, 'usr', 'bin', 'bash.exe');
    if (!isFile(msys)) continue;
    const launcher = path.join(root, 'bin', 'bash.exe');
    const bash = isFile(launcher) ? launcher : msys;
    if (gitBashCache.size >= 64) gitBashCache.clear();
    gitBashCache.set(pathKey, { bash, msys });
    return bash;
  }
  return null;
}

/** `dir` first on PATH of `env`, once; on Windows one variable whatever its case (a copied process.env keeps `Path`). */
function firstOnPath(env: NodeJS.ProcessEnv, dir: string): void {
  const win = process.platform === 'win32';
  const keys = Object.keys(env).filter((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const key = keys.includes('PATH') ? 'PATH' : (keys[0] ?? 'PATH');
  const old = envValue(env, 'PATH') ?? '';
  for (const k of keys) delete env[k];
  const norm = (d: string) => {
    const p = path.resolve(d.trim().replace(/^"(.*)"$/, '$1'));
    return win ? p.toLowerCase() : p;
  };
  // an empty entry is the working folder (shared/exe.ts): it goes too
  const rest = old.split(path.delimiter).filter((d) => d.trim() && norm(d) !== norm(dir));
  env[key] = [dir, ...rest].join(path.delimiter);
}

/**
 * The checks' environment from the caller's `base`, the same whoever calls — the board's server or a session (T-238):
 * the language is {@link CHECK_LOCALE} (LANG and LC_ALL, no other LC_* nor LANGUAGE), the folder of `bash` (Git Bash,
 * {@link gitBash}) is first on PATH, so `bash` of a check's command line and of a test's spawn is that one. No Git Bash —
 * PATH as it was. `QED_HOME` is pinned to a disposable folder (`home`, T-263) so checks never read or touch `~/.qed`.
 */
export function checkEnv(base: NodeJS.ProcessEnv = process.env, bash: string | null = gitBash(base), home: string = path.join(os.tmpdir(), 'qed-merge', 'home'), range?: MergeRange): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, PYTHONIOENCODING: 'utf-8:backslashreplace' };
  // the checks are no part of a Claude Code session: its id and QED's session variables stay out
  delete env.CLAUDE_CODE_SESSION_ID;
  for (const k of Object.keys(env)) if (/^QED_/i.test(k) || LOCALE_VAR.test(k)) delete env[k];
  env.QED_MERGE_CHECK = '1';
  env.QED_HOME = home;
  if (range) {
    env.QED_MERGE_BASE = range.base;
    env.QED_MERGE_HEAD = range.head;
  }
  env.LANG = CHECK_LOCALE;
  env.LC_ALL = CHECK_LOCALE;
  if (bash) firstOnPath(env, path.dirname(bash));
  return env;
}

function tailOf(log: string): string[] {
  let text = '';
  try {
    text = fs.readFileSync(log, 'utf8');
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && l !== TIMEOUT_MARK)
    .slice(-TAIL_LINES)
    .map((l) => shorten(l, 200));
}

function hasStaleWorktree(mainRoot: string, dir: string): boolean {
  const wtDir = path.join(mainRoot, '.git', 'worktrees');
  let entries: string[];
  try {
    entries = fs.readdirSync(wtDir);
  } catch (e) {
    // ENOENT: no linked worktrees at all; any other error (e.g. .git is a file) → let git prune handle it
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const want = path.resolve(dir).replace(/\\/g, '/').toLowerCase();
  for (const name of entries) {
    try {
      const gitdir = fs.readFileSync(path.join(wtDir, name, 'gitdir'), 'utf8').trim();
      const target = path.resolve(path.dirname(gitdir)).replace(/\\/g, '/').toLowerCase();
      if (target === want) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Removes the copy of an earlier check: all its links first — those of `link` and any a check made (T-159), removing
 * the copy must never reach into the main checkout's folders — then the worktree. False — it is still there.
 */
function dropCopy(mainRoot: string, dir: string): boolean {
  let needPrune = false;
  if (fs.existsSync(dir)) {
    if (unlinkWorktreeLinks(dir).length) return false;
    if (git(['worktree', 'remove', '--force', dir], mainRoot).code !== 0) {
      needPrune = true;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* held by a process: the next check tries again */
      }
    }
  } else {
    needPrune = hasStaleWorktree(mainRoot, dir);
  }
  if (needPrune) git(['worktree', 'prune'], mainRoot);
  return !fs.existsSync(dir);
}

/**
 * Checks on the candidate in its own copy `<mergeCheckDir>/<tag>-check`. A single commit (a resolution proof)
 * has no comparison base and gets the full checks. Stops at the first failure. The
 * copy goes away after them, the log `<tag>-check.log` stays for people to read. `callerEnv` — the caller's
 * environment the checks' one is made from ({@link checkEnv}).
 */
export function runMergeChecks(mainRoot: string, candidate: MergeRange | string, cfg: MergeConfig, tag: string, callerEnv: NodeJS.ProcessEnv = process.env, prepare?: (checkout: string) => void): MergeCheckRun {
  const base = mergeCheckDir(mainRoot);
  const dir = path.join(base, `${tag}-check`);
  const home = path.join(base, `${tag}-home`);
  const log = `${dir}.log`;
  const fail = (reason: string, ran: string[] = []): MergeCheckRun => ({ ok: false, ran, reason, tail: tailOf(log), log });
  try {
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(log, '', 'utf8');
  } catch (e) {
    return fail(`папка для проверки не создана: ${shorten(oneLine((e as Error).message), 140)}`);
  }
  if (!dropCopy(mainRoot, dir)) return fail(`копия прошлой проверки не удалена: ${dir} — её держит другой процесс`);
  const commit = typeof candidate === 'string' ? candidate : candidate.head;
  const add = git(['worktree', 'add', '--detach', '--force', dir, commit], mainRoot);
  if (add.code !== 0) return fail(`копия для проверки не создана: ${shorten(oneLine(add.stderr || add.stdout), 140)}`);
  try {
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    prepare?.(dir);
    for (const l of cfg.link) {
      const src = path.join(mainRoot, ...l.split('/'));
      const dst = path.join(dir, ...l.split('/'));
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.symlinkSync(src, dst, 'junction');
    }
    const env = checkEnv(callerEnv, undefined, home, typeof candidate === 'string' ? undefined : candidate);
    const deadline = Date.now() + cfg.timeout_sec * 1000;
    const ran: string[] = [];
    for (const cmd of cfg.checks) {
      const left = deadline - Date.now();
      if (left <= 0) return fail(`проверки не уложились в ${cfg.timeout_sec} с — «${cmd}» не запущена`, ran);
      fs.appendFileSync(log, `$ ${cmd}\n`, 'utf8');
      const r = spawnSync(process.execPath, ['-e', WRAPPER, cmd, String(left), log, TIMEOUT_MARK], {
        cwd: dir,
        env,
        windowsHide: true,
        encoding: 'utf8',
        stdio: 'ignore',
        // the wrapper ends itself on the limit; this is only for a wrapper that hangs
        timeout: left + 60_000,
      });
      const code = r.status;
      if (code === 0) {
        ran.push(cmd);
        continue;
      }
      const timedOut = code === TIMEOUT_EXIT && fs.readFileSync(log, 'utf8').includes(TIMEOUT_MARK);
      return { ...fail(timedOut ? `проверка «${cmd}» не уложилась в ${cfg.timeout_sec} с — остановлена` : `проверка «${cmd}» не прошла (код выхода ${code ?? '—'})`, ran), exitCode: timedOut ? undefined : code ?? undefined };
    }
    return { ok: true, ran, reason: '', tail: [], log };
  } catch (e) {
    return fail(`проверка не запустилась: ${shorten(oneLine((e as Error).message), 140)}`);
  } finally {
    dropCopy(mainRoot, dir);
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      /* held by a process: the next check cleans it up */
    }
  }
}
