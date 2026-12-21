/**
 * T-263: tests never touch the owner's live ~/.qed, ~/.claude, ~/.codex or real agent binaries, and `App` fails fast
 * under VITEST when handed a live ~/.qed path or unisolated QED_HOME.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agyCommand } from './agy/bin.js';
import { App } from './app.js';
import { sessionProgramInstalled } from './agent/programs.js';
import { codexCommand } from './codex/bin.js';
import { claudeCommand, helperCommand } from '../shared/self.js';
import { qedHome } from '../shared/settings.js';
import { claudeHome, codexHome } from '../shared/journal.js';

const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const inside = (target: string, dir: string) => {
  const rel = path.relative(norm(dir), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

describe('test home and agent isolation (T-263)', () => {
  const liveQed = path.resolve(os.homedir(), '.qed');
  const liveClaude = path.resolve(os.homedir(), '.claude');
  const liveCodex = path.resolve(os.homedir(), '.codex');
  const savedHome = process.env.QED_HOME;
  const made: string[] = [];

  afterEach(() => {
    if (savedHome === undefined) delete process.env.QED_HOME;
    else process.env.QED_HOME = savedHome;
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('test/setup/home.ts isolates QED_HOME, QED_CLAUDE_HOME, CODEX_HOME and disables real agents by default', () => {
    expect(inside(qedHome(), liveQed)).toBe(false);
    expect(inside(claudeHome(), liveClaude)).toBe(false);
    expect(inside(codexHome(), liveCodex)).toBe(false);
    expect(inside(qedHome(), os.tmpdir())).toBe(true);
    expect(inside(claudeHome(), os.tmpdir())).toBe(true);
    expect(inside(codexHome(), os.tmpdir())).toBe(true);

    expect(fs.existsSync(agyCommand().file)).toBe(false);
    expect(fs.existsSync(codexCommand().file)).toBe(false);
    expect(fs.existsSync(claudeCommand().cmd)).toBe(false);
    expect(fs.existsSync(helperCommand('antigravity').cmd)).toBe(false);
    expect(fs.existsSync(helperCommand('codex').cmd)).toBe(false);
    expect(sessionProgramInstalled('antigravity')).toBe(false);
    expect(sessionProgramInstalled('codex')).toBe(false);
    expect(sessionProgramInstalled('claude')).toBe(false);
  });

  it('App fails fast under VITEST when recentFile, settingsFile or QED_HOME points into live ~/.qed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-app-guard-'));
    made.push(tmp);
    const safeRecent = path.join(tmp, 'recent.json');
    const safeSettings = path.join(tmp, 'settings.json');

    expect(() => new App({ port: 0, watch: false, mergeRetryMs: 0, recentFile: path.join(liveQed, 'recent.json'), settingsFile: safeSettings, log: () => {} })).toThrow(/~\/\.qed/);
    expect(() => new App({ port: 0, watch: false, mergeRetryMs: 0, recentFile: safeRecent, settingsFile: path.join(liveQed, 'settings.json'), log: () => {} })).toThrow(/~\/\.qed/);

    delete process.env.QED_HOME;
    expect(() => new App({ port: 0, watch: false, mergeRetryMs: 0, recentFile: safeRecent, settingsFile: safeSettings, log: () => {} })).toThrow(/QED_HOME/);

    process.env.QED_HOME = liveQed;
    expect(() => new App({ port: 0, watch: false, mergeRetryMs: 0, recentFile: safeRecent, settingsFile: safeSettings, log: () => {} })).toThrow(/QED_HOME/);
  });
});
