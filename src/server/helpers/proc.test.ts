import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { AGENT_KINDS } from '../../shared/api.js';
import { locateHelper, runHelper, shellLine } from './proc.js';

describe('agent program discovery', () => {
  it.each(AGENT_KINDS)('%s uses the supplied environment for both discovery and launch', async (id) => {
    const env = { ...process.env, QED_AGY_BIN: process.execPath, QED_CLAUDE_BIN: process.execPath, QED_CODEX_BIN: process.execPath };
    expect(await locateHelper(id, env)).toBe(process.execPath);
    const result = await runHelper(id, ['--version'], { env, timeoutMs: 10_000 });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(process.version);
    expect(await locateHelper(id, { PATH: ['.', 'project', ''].join(path.delimiter) })).toBeNull();
  });
});

describe('server/helpers/proc shellLine (T-279 H4)', () => {
  it('builds a quoted command line for safe arguments and rejects cmd.exe metacharacters', () => {
    expect(shellLine('codex', ['app-server', '--version'])).toBe('codex app-server --version');
    expect(shellLine('C:\\Program Files\\codex.cmd', ['--flag', 'hello world'])).toBe('"C:\\Program Files\\codex.cmd" --flag "hello world"');
    for (const bad of ['&calc', '%PATH%', 'a|b', 'a>x', 'a<x', 'a^b', '!VAR!', '(cmd)', 'a\nb']) {
      expect(() => shellLine('codex', [bad]), bad).toThrow(/cmd\.exe/);
      expect(() => shellLine(`codex${bad}`, []), bad).toThrow(/cmd\.exe/);
    }
  });
});
