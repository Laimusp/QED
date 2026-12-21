import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { PROJECT_KEY_MAX, journalFile, projectKey, samePath, stringHash } from './paths.js';

const WIN = process.platform === 'win32';

describe('the journal of a session (Claude Code 2.1.310 rule)', () => {
  it.skipIf(!WIN)('the key of a folder: every character outside [A-Za-z0-9] → «-» (real folders of ~/.claude/projects)', () => {
    expect(projectKey('C:\\Users\\dev\\qed\\.qed\\wt\\T-053')).toBe('C--Users-dev-qed--qed-wt-T-053');
    expect(projectKey('C:\\Users\\dev\\qed')).toBe('C--Users-dev-qed');
    // cyrillic: one «-» per UTF-16 unit, as Claude Code's own replace does
    expect(projectKey('C:\\тест')).toBe('C------');
  });

  it.skipIf(WIN)('posix paths', () => {
    expect(projectKey('/home/dev/my.proj')).toBe('-home-dev-my-proj');
  });

  it('a key longer than 200 characters: its first 200 and the hash of the path in base 36', () => {
    const long = path.resolve(path.sep, 'a'.repeat(300));
    const key = projectKey(long);
    expect(key.slice(0, PROJECT_KEY_MAX)).toBe(long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, PROJECT_KEY_MAX));
    expect(key.slice(PROJECT_KEY_MAX)).toBe(`-${Math.abs(stringHash(long)).toString(36)}`);
    expect(projectKey(long)).toBe(key);
  });

  it('the hash is Java’s String.hashCode (32-bit)', () => {
    expect(stringHash('')).toBe(0);
    expect(stringHash('a')).toBe(97);
    expect(stringHash('ab')).toBe(3105);
    expect(stringHash('hello')).toBe(99162322);
    // overflows wrap to 32 bits
    expect(stringHash('polygenelubricants')).toBe(-2147483648);
  });

  it('the file: <Claude folder>/projects/<key>/<id>.jsonl, the folder as the limits find it', () => {
    const home = path.resolve(path.sep, 'claude-home');
    const cwd = path.resolve(path.sep, 'work', 'proj');
    expect(journalFile(cwd, 'abc', { QED_CLAUDE_HOME: home })).toBe(path.join(home, 'projects', projectKey(cwd), 'abc.jsonl'));
    expect(journalFile(cwd, 'abc', { CLAUDE_CONFIG_DIR: home })).toBe(path.join(home, 'projects', projectKey(cwd), 'abc.jsonl'));
  });

  it('samePath: resolved; on Windows without regard to case', () => {
    expect(samePath(path.join('a', 'b', '..', 'c'), path.join('a', 'c'))).toBe(true);
    expect(samePath(path.join('a', 'X'), path.join('a', 'x'))).toBe(WIN);
  });
});
