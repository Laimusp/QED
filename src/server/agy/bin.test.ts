import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { helperCommand } from '../../shared/self.js';
import { locateHelper } from '../helpers/proc.js';
import { agyCommand } from './bin.js';

const tmp: string[] = [];
function directory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-bin-'));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function program(...segments: string[]): string {
  const file = path.join(...segments);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', { mode: 0o700 });
  return file;
}

describe('one Antigravity installation', () => {
  it('uses the same executable for the session, helper checks and reviews with either override', async () => {
    const bin = program(directory(), 'one.exe');
    const old = program(directory(), 'other.exe');
    for (const [env, expected] of [
      [{ QED_AGY_BIN: bin, QED_AGY_ACP_BIN: old }, bin],
      [{ QED_AGY_BIN: bin }, bin],
      [{ QED_AGY_ACP_BIN: old }, old],
      [{ QED_AGY_BIN: bin + '.absent', QED_AGY_ACP_BIN: old }, old],
    ] as const) {
      expect(agyCommand(env)).toEqual({ file: expected, pre: [], fake: false });
      expect(helperCommand('antigravity', env)).toEqual({ cmd: expected, pre: [], shell: false });
      expect(await locateHelper('antigravity', env)).toBe(expected);
    }
  });

  it('recognises JS and fails closed on a broken override even if an installation exists', async () => {
    const dir = directory();
    const script = program(dir, 'tool.mjs');
    program(dir, 'agy', 'bin', 'agy.exe');
    const env = { QED_AGY_ACP_BIN: script, LOCALAPPDATA: dir };
    expect(agyCommand(env)).toEqual({ file: process.execPath, pre: [script], fake: true });
    expect(await locateHelper('antigravity', env)).toBe(script);
    fs.unlinkSync(script);
    expect(await locateHelper('antigravity', env)).toBeNull();
    expect(agyCommand(env).pre).toEqual([script]);
    expect(agyCommand({ QED_AGY_BIN: './agy.exe' }).file).toBe('');
    expect(agyCommand({ PATH: '.' }).file).toBe('');
    expect(await locateHelper('antigravity', { QED_AGY_BIN: './agy.exe' })).toBeNull();
  });

  it.runIf(process.platform === 'win32')('prefers the installer, then a real executable in an absolute PATH folder', async () => {
    const dir = directory();
    const exe = program(dir, 'tools', 'agy.exe');
    const wrapper = program(dir, 'agy.bat');
    const local = program(dir, 'agy', 'bin', 'agy.exe');
    const env = { LOCALAPPDATA: dir, Path: ['.', dir, path.dirname(exe)].join(path.delimiter) };
    expect(agyCommand(env).file).toBe(local);
    expect(await locateHelper('antigravity', env)).toBe(local);
    fs.unlinkSync(local);
    expect(agyCommand(env).file).toBe(exe);
    expect(await locateHelper('antigravity', env)).toBe(exe);
    expect(await locateHelper('antigravity', { Path: dir, LOCALAPPDATA: '.' })).toBeNull();
    expect(agyCommand({ QED_AGY_BIN: wrapper }).file).toBe('');
    expect(await locateHelper('antigravity', { QED_AGY_BIN: wrapper })).toBeNull();
  });
});
