import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInPath, pathExts, shimTarget } from './exe.js';
import { git } from './git.js';
import { mergeConfig } from './schema.js';
import { claudeCommand, claudeSpawn, cmdSafeArgs, helperCommand } from './self.js';

const win = process.platform === 'win32';
const GUARD = 'NoDefaultCurrentDirectoryInExePath';

/**
 * T-185, N1: a program of the project folder never runs instead of the real one. Claude Code sets the guard variable
 * for its own Bash, and a test run from there inherits it — the tests take it away to see QED's own locks.
 */
describe('programs from PATH only (T-185)', () => {
  let dir: string;
  const saved = process.env[GUARD];
  const dropGuard = () => {
    delete process.env[GUARD];
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-planted-'));
    if (win) {
      // a real program under another name: it answers `--version` with no «git version»
      fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe'), path.join(dir, 'git.exe'));
      fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe'), path.join(dir, 'claude.exe'));
      fs.writeFileSync(path.join(dir, 'codex.cmd'), '@echo PLANTED\r\n');
    }
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[GUARD];
    else process.env[GUARD] = saved;
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.runIf(win)('a git.exe planted in the project folder does not run: git() takes git from PATH', () => {
    dropGuard();
    // the hole itself, so the check below means something: a bare name in that folder runs the planted file
    const bare = spawnSync('git', ['--version'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    expect(bare.stdout).not.toMatch(/^git version/);
    const r = git(['--version'], dir);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^git version/);
  });

  it.runIf(win)('the module sets the guard as it loads: a bare spawn and cmd.exe skip the working folder', async () => {
    dropGuard();
    vi.resetModules();
    await import('./exe.js');
    expect(process.env[GUARD]).toBe('1');
    expect(spawnSync('git', ['--version'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout).toMatch(/^git version/);
    const viaShell = spawnSync('codex --version', { cwd: dir, encoding: 'utf8', windowsHide: true, shell: true });
    expect(viaShell.stdout).not.toContain('PLANTED');
  });

  it('PATH entries that are the working folder (empty, «.», relative) are never searched', () => {
    const name = win ? 'git' : 'planted-tool';
    if (!win) {
      fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho PLANTED\n');
      fs.chmodSync(path.join(dir, name), 0o755);
    }
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const env = { PATH: ['', '.', 'sub', `.${path.sep}`].join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(findInPath(name, { env })).toBeNull();
      expect(findInPath(win ? 'codex' : name, { env, exts: pathExts(env) })).toBeNull();
      // the same folder given absolutely is a folder of PATH like any other
      expect(findInPath(name, { env: { ...env, PATH: dir } })).toBe(path.join(dir, win ? 'git.exe' : name));
      // a path is no name to look for
      expect(findInPath(`.${path.sep}${name}`, { env })).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });

  it.runIf(win)('claude, codex and agy come by full path from PATH, never the planted ones of the working folder', () => {
    const cwd = process.cwd();
    process.chdir(dir);
    const bins = { c: process.env.QED_CLAUDE_BIN, x: process.env.QED_CODEX_BIN, a: process.env.QED_AGY_BIN };
    delete process.env.QED_CLAUDE_BIN;
    delete process.env.QED_CODEX_BIN;
    delete process.env.QED_AGY_BIN;
    try {
      const env = { ...process.env, PATH: `.${path.delimiter}${path.dirname(process.execPath)}` };
      const c = claudeCommand(env);
      expect(c.cmd.startsWith(dir)).toBe(false);
      const h = helperCommand('codex', env);
      expect(h.cmd.startsWith(dir)).toBe(false);
    } finally {
      process.chdir(cwd);
      if (bins.c !== undefined) process.env.QED_CLAUDE_BIN = bins.c;
      if (bins.x !== undefined) process.env.QED_CODEX_BIN = bins.x;
      if (bins.a !== undefined) process.env.QED_AGY_BIN = bins.a;
    }
  });
});

describe('claude.cmd of npm runs without cmd.exe (T-185, N3)', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-shim-'));
    fs.mkdirSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))\n');
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'claude.exe'), '');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const NPM_SHIM = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
  ].join('\r\n');

  it('the script of an npm shim, the program of a shim that wraps one; another kind — null', () => {
    const npm = path.join(dir, 'claude.cmd');
    fs.writeFileSync(npm, NPM_SHIM);
    expect(shimTarget(npm)).toEqual({ script: path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js') });
    const pnpm = path.join(dir, 'pnpm.cmd');
    fs.writeFileSync(pnpm, '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n) ELSE (\r\n  node "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)\r\n');
    expect(shimTarget(pnpm)).toEqual({ script: path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js') });
    const exe = path.join(dir, 'exe.cmd');
    fs.writeFileSync(exe, '@"%dp0%\\bin\\claude.exe"   %*\r\n');
    expect(shimTarget(exe)).toEqual({ exe: path.join(dir, 'bin', 'claude.exe') });
    const own = path.join(dir, 'own.bat');
    fs.writeFileSync(own, '@echo off\r\nset HTTPS_PROXY=http://127.0.0.1:1\r\nclaude.exe %*\r\n');
    expect(shimTarget(own)).toBeNull();
    // the target must be there
    fs.writeFileSync(path.join(dir, 'gone.cmd'), '"%dp0%\\node_modules\\nothing\\cli.js" %*\r\n');
    expect(shimTarget(path.join(dir, 'gone.cmd'))).toBeNull();
  });

  it.runIf(win)('a title with «&» reaches Claude Code as one argument, not as a command', () => {
    const npm = path.join(dir, 'claude.cmd');
    fs.writeFileSync(npm, NPM_SHIM);
    const saved = process.env.QED_CLAUDE_BIN;
    process.env.QED_CLAUDE_BIN = npm;
    const marker = path.join(dir, 'pwned.txt');
    try {
      const c = claudeCommand();
      expect(c.viaCmd).toBe(false);
      expect(c.pre).toEqual([path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')]);
      const title = `T-001 a" & echo x > "${marker}" & "`;
      const spec = claudeSpawn(['-n', title]);
      expect(spec.shell).toBe(false);
      const r = spawnSync(spec.file, spec.args, { encoding: 'utf8', windowsHide: true });
      expect(JSON.parse(r.stdout)).toEqual(['-n', title]);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.QED_CLAUDE_BIN;
      else process.env.QED_CLAUDE_BIN = saved;
    }
  });

  it('through cmd.exe (a shim of an unknown kind): the session name loses the characters, anything else with them is refused', () => {
    expect(cmdSafeArgs(['--session-id', 'x', '-n', 'T-001 Кэш & «API» | <b> 100%'])).toEqual(['--session-id', 'x', '-n', 'T-001 Кэш «API» b 100']);
    expect(() => cmdSafeArgs(['-p', 'ok', 'привет & del *'])).toThrow(/cmd\.exe/);
    expect(cmdSafeArgs(['--settings', '{"a":"b"}'])).toEqual(['--settings', '{"a":"b"}']);
  });
});

describe('ai of config.yaml (T-185, N10)', () => {
  it('a model name and a level only; anything else — the default, empty — inherit', () => {
    const ai = mergeConfig({ ai: { model: 'opus" & calc & "', effort: 'max & calc', link_model: 'claude-opus-4-8[1m]', link_effort: '' } }).ai;
    expect(ai.model).toBe('');
    expect(ai.effort).toBe('max');
    expect(ai.link_model).toBe('claude-opus-4-8[1m]');
    expect(ai.link_effort).toBe('');
    expect(mergeConfig({ ai: { model: 'sonnet', link_model: 'a b' } }).ai).toMatchObject({ model: 'sonnet', link_model: 'opus' });
  });
});
