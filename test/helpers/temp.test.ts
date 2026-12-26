import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { commit } from '../../src/shared/git.js';
import { initCachedTestRepo } from './repo.js';
import { isAllowedTeardownTempPath, makeTempDir } from './temp.js';

let suiteDir = '';
let lastTestDir = '';
let directDir = '';

describe('test/helpers/temp + test/setup/temp lifecycle (T-392)', () => {
  beforeAll(() => {
    suiteDir = makeTempDir('qed-helper-suite-');
    fs.writeFileSync(path.join(suiteDir, 'suite.txt'), 'ok', 'utf8');
  });

  beforeEach(() => {
    lastTestDir = makeTempDir('qed-helper-each-');
  });

  afterEach(() => {
    // Test file's own afterEach runs BEFORE setup/temp.ts removes the directory.
    expect(fs.existsSync(lastTestDir)).toBe(true);
  });

  afterAll(() => {
    // Suite dir stays alive until the test file's own afterAll finishes.
    expect(fs.existsSync(suiteDir)).toBe(true);
  });

  it('cleans git repos with read-only objects created via makeTempDir and direct fs.mkdtempSync after the test', () => {
    initCachedTestRepo(lastTestDir);
    fs.writeFileSync(path.join(lastTestDir, 'a.txt'), '1\n', 'utf8');
    commit(lastTestDir, 'init');

    directDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-helper-direct-'));
    initCachedTestRepo(directDir);
    fs.writeFileSync(path.join(directDir, 'b.txt'), '2\n', 'utf8');
    commit(directDir, 'init');

    expect(fs.existsSync(suiteDir)).toBe(true);
    expect(fs.existsSync(lastTestDir)).toBe(true);
    expect(fs.existsSync(directDir)).toBe(true);
  });

  it('previous test dirs are already gone while suiteDir from beforeAll still exists', () => {
    expect(fs.existsSync(directDir)).toBe(false);
    expect(fs.existsSync(suiteDir)).toBe(true);
  });

  it('validates teardown manifest paths strictly inside os.tmpdir() and refuses arbitrary or protected paths', () => {
    const tmp = os.tmpdir();
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-core-Ab12Cd'), tmp)).toBe(true);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-test-home-Ab12Cd'), tmp)).toBe(true);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-дом-vpOdjL-recent.json'), tmp)).toBe(true);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-merge', '0123456789abcdef'), tmp)).toBe(true);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-review', 'abcdef0123456789'), tmp)).toBe(true);

    // Must refuse os.tmpdir() itself, runtime roots, arbitrary dirs, live tooling, and traversal outside tmp
    expect(isAllowedTeardownTempPath(tmp, tmp)).toBe(false);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-codex'), tmp)).toBe(false);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-merge'), tmp)).toBe(false);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-mock-files-Ab12Cd'), tmp)).toBe(false);
    expect(isAllowedTeardownTempPath(path.join(tmp, 'qed-backup-202612'), tmp)).toBe(false);
    expect(isAllowedTeardownTempPath(path.resolve(tmp, '..', 'outside'), tmp)).toBe(false);
  });
});
