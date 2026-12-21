import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fullscreenEnv } from './sessionenv.js';

describe('fullscreenEnv: the board’s sessions keep Claude Code’s fullscreen renderer (T-208)', () => {
  let dir: string;
  let home: string;
  let cwd: string;
  const write = (file: string, body: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-fullscreen-'));
    home = path.join(dir, 'claude-home');
    cwd = path.join(dir, 'project');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('on by default and with "tui": "fullscreen": Claude Code’s start check after killed young sessions cannot turn it off', () => {
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({ CLAUDE_CODE_NO_FLICKER: '1' });
    write(path.join(home, 'settings.json'), { tui: 'fullscreen', env: { CLAUDE_CODE_SCROLL_SPEED: '5' } });
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({ CLAUDE_CODE_NO_FLICKER: '1' });
  });

  it('off when the person chose the classic renderer: "tui": "default" in the user’s settings', () => {
    write(path.join(home, 'settings.json'), { tui: 'default' });
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({});
  });

  it('the project’s settings win over the user’s, the local ones over both', () => {
    write(path.join(home, 'settings.json'), { tui: 'fullscreen' });
    write(path.join(cwd, '.claude', 'settings.json'), { tui: 'default' });
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({});
    write(path.join(cwd, '.claude', 'settings.local.json'), { tui: 'fullscreen' });
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({ CLAUDE_CODE_NO_FLICKER: '1' });
  });

  it('a variable already in the server’s environment stays the person’s', () => {
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home, CLAUDE_CODE_NO_FLICKER: '0' }, cwd)).toEqual({});
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home, CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1' }, cwd)).toEqual({});
  });

  it('a broken settings file or a missing project folder: as if not there', () => {
    write(path.join(cwd, '.claude', 'settings.json'), '{ not json');
    write(path.join(home, 'settings.json'), { tui: 'default' });
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, cwd)).toEqual({});
    expect(fullscreenEnv({ QED_CLAUDE_HOME: home }, path.join(dir, 'gone'))).toEqual({});
  });
});
