/**
 * The merge check's environment (T-238): the board's server and a Claude Code session run `qed done` with their own
 * environments — no LANG and WSL's bash first on the board's PATH, ru_RU.UTF-8 and Git Bash in a session's — and the
 * checks must see one: one language, one bash. Else a branch the board's check passed turns main red in sessions
 * (05.11: `[a-z]` of vps.sh under ru_RU), or the board's check skips tests a session runs (18.11: 12 of remote.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commit } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { CHECK_LOCALE, checkEnv, gitBash, mergeCheckDir, runMergeChecks } from './mergecheck.js';
import { TEST_LOCALE } from '../../test/setup/locale.js';
import { findBash, gitForWindows, pathOf, testBash } from '../../test/helpers/programs.js';
import { makeTempDir, rmTemp } from '../../test/helpers/temp.js';

const WIN = process.platform === 'win32';
const same = (a: string | null, b: string | null) => (WIN ? a?.toLowerCase() === b?.toLowerCase() : a === b);

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmTemp(d);
});
function tmp(prefix: string): string {
  const d = makeTempDir(prefix);
  made.push(d);
  return d;
}

/** `env` with one PATH (a copied process.env on Windows keeps `Path`) */
function withPath(env: NodeJS.ProcessEnv, dirs: string[]): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.toUpperCase() === 'PATH') delete out[k];
  out.PATH = dirs.join(path.delimiter);
  return out;
}
function withoutLocale(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^(LANG|LANGUAGE|LC_[A-Z]+)$/i.test(k)) delete out[k];
  return out;
}
const pathKeys = (env: NodeJS.ProcessEnv) => Object.keys(env).filter((k) => (WIN ? k.toUpperCase() === 'PATH' : k === 'PATH'));
const processPath = () => (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);

/**
 * What a check's command sees: its language, the first `bash` of its PATH (what cmd.exe and a spawn by name run), what
 * that bash says on a command line, and whether its `[a-z]` takes capitals.
 */
const PROBE = String.raw`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const exts = process.platform === 'win32' ? ['.com', '.exe', '.bat', '.cmd'] : [''];
let bash = null;
for (const d of (process.env.PATH || '').split(path.delimiter)) {
  if (!d || bash) continue;
  for (const e of exts) if (!bash && fs.existsSync(path.join(d, 'bash' + e)) && fs.statSync(path.join(d, 'bash' + e)).isFile()) bash = path.join(d, 'bash' + e);
}
// cmd.exe leaves $ alone, sh would expand it in double quotes
const line = process.platform === 'win32' ? 'bash -c "echo $BASH_VERSION"' : "bash -c 'echo $BASH_VERSION'";
const says = spawnSync(line, { shell: true, encoding: 'utf8', windowsHide: true, timeout: 60000 });
// a spawn without a shell runs .exe and .com only
const direct = bash && (process.platform !== 'win32' || /\.(exe|com)$/i.test(bash));
const az = direct ? spawnSync(bash, ['-c', '[[ Q =~ ^[a-z]+$ ]] && echo capitals || echo ascii'], { encoding: 'utf8', windowsHide: true, timeout: 60000 }) : null;
const v = (k) => (process.env[k] === undefined ? null : process.env[k]);
console.log('PROBE ' + JSON.stringify({ LANG: v('LANG'), LC_ALL: v('LC_ALL'), LC_CTYPE: v('LC_CTYPE'), LANGUAGE: v('LANGUAGE'), QED_HOME: v('QED_HOME'), bash, says: (says.stdout || '').trim(), az: az ? (az.stdout || '').trim() : null }));
`;

interface Probe {
  LANG: string | null;
  LC_ALL: string | null;
  LC_CTYPE: string | null;
  LANGUAGE: string | null;
  QED_HOME: string | null;
  bash: string | null;
  says: string;
  az: string | null;
}
const probeOf = (text: string): Probe => {
  const line = text.split(/\r?\n/).find((l) => l.startsWith('PROBE '));
  if (!line) throw new Error(`no PROBE line in:\n${text}`);
  return JSON.parse(line.slice('PROBE '.length)) as Probe;
};

describe('merge check environment (T-238)', () => {
  it('one language for the checks and the tests: the merge check sets the value test/setup/locale.ts gives every test', () => {
    expect(CHECK_LOCALE).toBe(TEST_LOCALE);
    expect(process.env.LANG).toBe(TEST_LOCALE);
    expect(process.env.LC_ALL).toBe(TEST_LOCALE);
  });

  it('checkEnv: LANG and LC_ALL fixed, other LC_* and LANGUAGE gone, the bash folder first on one PATH, no session variables', () => {
    const key = WIN ? 'Path' : 'PATH';
    const a = path.resolve(os.tmpdir(), 'a');
    const b = path.resolve(os.tmpdir(), 'b');
    const gitBin = path.resolve(os.tmpdir(), 'Git', 'bin');
    const base: NodeJS.ProcessEnv = {
      [key]: [a, gitBin, '', b].join(path.delimiter),
      LANG: 'ru_RU.UTF-8',
      LC_CTYPE: 'ru_RU.UTF-8',
      LANGUAGE: 'ru',
      QED_TASK: 'T-001',
      QED_MERGE_BASE: 'stale base',
      QED_MERGE_HEAD: 'stale head',
      QED_HOME: path.join(os.homedir(), '.qed'),
      CLAUDE_CODE_SESSION_ID: 'sid',
      KEEP: 'yes',
    };
    const isolatedHome = path.join(os.tmpdir(), 'qed-check-home-test');
    const env = checkEnv(base, path.join(gitBin, 'bash.exe'), isolatedHome, { base: 'main before merge', head: 'candidate' });
    expect(pathKeys(env)).toEqual([key]);
    expect(env[key]).toBe([gitBin, a, b].join(path.delimiter));
    expect(env).toMatchObject({ LANG: CHECK_LOCALE, LC_ALL: CHECK_LOCALE, QED_MERGE_CHECK: '1', QED_HOME: isolatedHome, KEEP: 'yes' });
    expect(env).toMatchObject({ QED_MERGE_BASE: 'main before merge', QED_MERGE_HEAD: 'candidate' });
    for (const k of ['LC_CTYPE', 'LANGUAGE', 'QED_TASK', 'CLAUDE_CODE_SESSION_ID']) expect(env[k], k).toBeUndefined();
    // the caller's environment is left as it was
    expect(base.LANG).toBe('ru_RU.UTF-8');
    // no Git Bash: PATH as it was; default QED_HOME is isolated outside ~/.qed
    const plain = checkEnv(base, null);
    expect(plain.QED_MERGE_BASE).toBeUndefined();
    expect(plain.QED_MERGE_HEAD).toBeUndefined();
    expect(pathKeys(plain)).toEqual([key]);
    expect(plain[key]).toBe(base[key]);
    expect(plain.LC_ALL).toBe(CHECK_LOCALE);
    expect(plain.QED_HOME).toBeTruthy();
    expect(same(plain.QED_HOME!, path.join(os.homedir(), '.qed'))).toBe(false);
  });

  it.runIf(WIN)('gitBash and the tests\' findBash are twins: the same bash from the git of the board (cmd) and of a session (mingw64\\bin)', () => {
    const root = path.join(tmp('qed-gitbash-'), 'Git');
    const file = (...p: string[]) => {
      fs.mkdirSync(path.join(root, ...p.slice(0, -1)), { recursive: true });
      fs.writeFileSync(path.join(root, ...p), '');
    };
    // git.exe that does not run: the root comes from the folder of git.exe
    file('cmd', 'git.exe');
    file('mingw64', 'bin', 'git.exe');
    file('usr', 'bin', 'bash.exe');
    file('bin', 'bash.exe');
    const board = withPath(process.env, [path.join(root, 'cmd')]);
    const session = withPath(process.env, [path.join(root, 'mingw64', 'bin')]);
    for (const env of [board, session]) {
      expect(gitBash(env)).toBe(path.join(root, 'bin', 'bash.exe'));
      expect(findBash(env)).toBe(gitBash(env));
    }
    // no launcher: MSYS bash itself
    fs.rmSync(path.join(root, 'bin', 'bash.exe'));
    expect(gitBash(board)).toBe(path.join(root, 'usr', 'bin', 'bash.exe'));
    expect(findBash(board)).toBe(gitBash(board));
    // no MSYS bash (MinGit): none
    fs.rmSync(path.join(root, 'usr', 'bin', 'bash.exe'));
    expect(gitBash(board)).toBeNull();
    expect(findBash(board)).toBeNull();
    // and the real git of this PC: the same file both ways
    expect(gitBash()).toBe(findBash());
  });

  const BASH = testBash();
  it.skipIf(BASH.skip)('the board and a session: the checks\' commands get the same LANG/LC_ALL and the same bash', () => {
    const bash = pathOf(BASH);
    const repo = tmp('qed-mergeenv-');
    initCachedTestRepo(repo);
    fs.writeFileSync(path.join(repo, 'probe.cjs'), PROBE, 'utf8');
    const head = commit(repo, 'probe');
    made.push(mergeCheckDir(repo));

    // the board's server on Windows: no LANG; on PATH a false bash first, then System32 (WSL's bash.exe), git's cmd —
    // no Git Bash. Elsewhere `bash` of PATH is the one (gitBash: null), the board's PATH is the session's.
    const root = WIN ? gitForWindows() : null;
    let boardPath = processPath();
    if (WIN) {
      const fake = tmp('qed-fakebash-');
      fs.writeFileSync(path.join(fake, 'bash.cmd'), '@echo FAKE-BASH\r\n@exit /b 1\r\n');
      const sys = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      boardPath = [fake, sys, path.dirname(sys), ...(root ? [path.join(root, 'cmd')] : []), path.dirname(process.execPath)];
    }
    const board = withPath(withoutLocale(process.env), boardPath);
    // a session in Git Bash: ru_RU, MSYS's folders first
    const sessionPath = root ? [path.join(root, 'mingw64', 'bin'), path.join(root, 'usr', 'bin'), ...processPath()] : processPath();
    const session = withPath({ ...withoutLocale(process.env), LANG: 'ru_RU.UTF-8', LC_CTYPE: 'ru_RU.UTF-8', LANGUAGE: 'ru' }, sessionPath);

    // the two really differ: run bare, the probe sees two languages (and on Windows two bashes)
    const bare = (env: NodeJS.ProcessEnv) => probeOf(spawnSync(process.execPath, [path.join(repo, 'probe.cjs')], { cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 }).stdout);
    const [bareBoard, bareSession] = [bare(board), bare(session)];
    expect(bareBoard.LANG).toBeNull();
    expect(bareSession.LANG).toBe('ru_RU.UTF-8');
    if (WIN) {
      expect(bareBoard.says).toBe('FAKE-BASH');
      // Git Bash builds differ in their collation for ru_RU. Require a real Git Bash
      // here and check the normalized [a-z] behavior of both merge checks below.
      expect(bareSession.says).toMatch(/^\d+\.\d+/);
      expect(bareSession.bash).toMatch(/[\\/]bash\.exe$/i);
    }

    const cfg = { checks: [`"${process.execPath}" probe.cjs`], link: [], timeout_sec: 120 };
    const runs = [runMergeChecks(repo, head, cfg, 'board', board), runMergeChecks(repo, head, cfg, 'session', session)];
    for (const r of runs) expect(r.ok, `${r.reason}\n${r.tail.join('\n')}`).toBe(true);
    const [fromBoard, fromSession] = runs.map((r) => probeOf(fs.readFileSync(r.log, 'utf8')));
    expect(fromBoard.QED_HOME).toBe(path.join(mergeCheckDir(repo), 'board-home'));
    expect(fromSession.QED_HOME).toBe(path.join(mergeCheckDir(repo), 'session-home'));
    expect(fs.existsSync(fromBoard.QED_HOME!)).toBe(false);
    expect(fs.existsSync(fromSession.QED_HOME!)).toBe(false);
    expect({ ...fromBoard, QED_HOME: null }).toEqual({ ...fromSession, QED_HOME: null });
    expect(fromBoard).toMatchObject({ LANG: CHECK_LOCALE, LC_ALL: CHECK_LOCALE, LC_CTYPE: null, LANGUAGE: null, az: 'ascii' });
    expect(fromBoard.says).toMatch(/^\d+\.\d+/);
    // the bash of the checks is the one the tests run (by full path)
    if (WIN) expect(same(fromBoard.bash, bash), `${fromBoard.bash} / ${bash}`).toBe(true);
  }, 120_000);
});
