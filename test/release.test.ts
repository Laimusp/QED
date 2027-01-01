import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate, dropSources, installLocked, lockDependenciesChanged, preservePrevUiAssets, sourceCopy, swap } from '../scripts/release.mjs';
import { initCachedTestRepo } from './helpers/repo.js';

const dirs: string[] = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-build-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
function write(root: string, file: string, contents: string) {
  fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), contents);
}
function repo() {
  const root = tmp();
  initCachedTestRepo(root);
  write(root, 'package.json', '{"name":"example"}');
  write(root, 'package-lock.json', '{"lockfileVersion":3}');
  for (const args of [['add', 'package.json', 'package-lock.json'], ['commit', '-qm', 'init']]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  write(root, 'node_modules/example/version', 'old');
  return root;
}

describe('isolated local builds', () => {
  it('checks a disposable build using the committed package.json and leaves the installed build alone', () => {
    const root = repo();
    write(root, 'fixtures/repo/README.md', 'test');
    const add = spawnSync('git', ['add', 'fixtures/repo/README.md'], { cwd: root, encoding: 'utf8', windowsHide: true });
    expect(add.status).toBe(0);
    const save = spawnSync('git', ['commit', '-qm', 'fixture'], { cwd: root, encoding: 'utf8', windowsHide: true });
    expect(save.status).toBe(0);
    write(root, 'package.json', '{"name":"changed"}');
    write(root, 'dist/cli.js', 'installed');
    write(root, 'dist.tmp-build-update/sentinel', 'other');
    const fakeServer = `
      if (require('../package.json').name !== 'example') throw Error('wrong manifest');
      const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
      require('node:http').createServer((req, res) => res.end('ok')).listen(port, '127.0.0.1');
    `;
    write(root, 'node_modules/typescript/bin/tsc', `
      const fs = require('node:fs');
      const dir = process.argv[process.argv.indexOf('--outDir') + 1];
      fs.mkdirSync(dir);
      fs.writeFileSync(dir + '/cli.js', ${JSON.stringify(fakeServer)});
    `);
    write(root, 'node_modules/vite/bin/vite.js', `
      const fs = require('node:fs');
      const dir = process.argv[process.argv.indexOf('--outDir') + 1];
      fs.mkdirSync(dir);
      fs.writeFileSync(dir + '/index.html', '<script src="/app.js"></script>');
      fs.writeFileSync(dir + '/app.js', '');
    `);
    const script = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [script, '--check'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 55_000,
      env: { ...process.env, QED_RELEASE_ROOT: root, QED_RELEASE_HEAD: '', QED_RELEASE_BASE: '', QED_TASK: 'update', GIT_ALLOW_PROTOCOL: 'file' },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'dist/cli.js'), 'utf8')).toBe('installed');
    expect(fs.readdirSync(root).filter((d) => d.startsWith('dist.tmp-'))).toEqual(['dist.tmp-build-update']);
    expect(fs.readFileSync(path.join(root, 'dist.tmp-build-update/sentinel'), 'utf8')).toBe('other');
  }, 60_000);

  it('concurrent attempts with the same task never share or delete each other’s sources or packages', () => {
    const root = repo(), other = repo();
    const a = sourceCopy('HEAD', root, 'update');
    const b = sourceCopy('HEAD', root, 'update');
    const c = sourceCopy('HEAD', other, 'update');
    try {
      expect(new Set([a, b, c]).size).toBe(3);
      expect(dropSources(root, root)).toBe(false);
      expect(dropSources(c, root)).toBe(false);
      expect(dropSources(a, root)).toBe(true);
      for (const dir of [root, b, c, other]) expect(fs.readFileSync(path.join(dir, 'node_modules/example/version'), 'utf8')).toBe('old');
    } finally {
      dropSources(a, root);
      dropSources(b, root);
      dropSources(c, other);
    }
    for (const dir of [a, b, c]) expect(fs.existsSync(dir)).toBe(false);
  });

  it('uses the committed manifests and npm ci in staging, keeping the installation intact on failure', () => {
    const root = repo(), stage = tmp();
    write(root, 'package-lock.json', 'uncommitted');
    const src = sourceCopy('HEAD', root, 'manual', false);
    try {
      const exec = vi.fn(() => { throw new Error('offline'); });
      expect(() => installLocked(src, stage, exec)).toThrow('offline');
      expect(exec).toHaveBeenCalledWith('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], expect.objectContaining({ cwd: stage }));
      expect(fs.readFileSync(path.join(stage, 'package-lock.json'), 'utf8')).toBe('{"lockfileVersion":3}');
      expect(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).toBe('uncommitted');
      expect(fs.readFileSync(path.join(root, 'node_modules/example/version'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(src, 'node_modules'))).toBe(false);
      expect(() => installLocked(src, stage, exec)).toThrow();
      expect(exec).toHaveBeenCalledTimes(1);
    } finally {
      dropSources(src, root);
    }
  });

  it('refuses missing lockfiles before calling npm', () => {
    const src = tmp(), stage = tmp(), exec = vi.fn();
    write(src, 'package.json', '{}');
    expect(() => installLocked(src, stage, exec)).toThrow('package-lock.json');
    expect(exec).not.toHaveBeenCalled();
  });

  it('does not erase a concurrently created backup', () => {
    const root = tmp();
    write(root, 'dist/cli.js', 'current');
    write(root, 'build/cli.js', 'new');
    write(root, 'backup/cli.js', 'other');
    expect(() => swap(path.join(root, 'dist'), path.join(root, 'build'), path.join(root, 'backup'))).toThrow('уже занята');
    expect(fs.readFileSync(path.join(root, 'dist/cli.js'), 'utf8')).toBe('current');
    expect(fs.readFileSync(path.join(root, 'backup/cli.js'), 'utf8')).toBe('other');
  });

  it('restores previous packages when the build cannot replace dist and keeps the update backup contract', () => {
    const root = tmp();
    const stage = fs.mkdtempSync(path.join(root, 'dist.tmp-build-'));
    const live = path.join(root, 'dist'), backup = path.join(root, 'dist.tmp-old-update');
    write(root, 'dist/cli.js', 'old');
    write(root, 'node_modules/version', 'old');
    write(stage, 'node_modules/version', 'new');
    const packages = 'dist.tmp-packages-' + 'a'.repeat(32);
    expect(() => activate(root, stage, live, backup, true, '../other')).toThrow('имя');
    expect(() => activate(root, stage, live, backup, true, packages)).toThrow();
    expect(fs.existsSync(path.join(root, packages))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'node_modules/version'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(live, 'cli.js'), 'utf8')).toBe('old');
    write(stage, 'dist/cli.js', 'new');
    activate(root, stage, live, backup, true, packages);
    fs.rmSync(stage, { recursive: true, force: true });
    expect(fs.readFileSync(path.join(root, packages, 'version'), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(live, 'cli.js'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(root, 'node_modules/version'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(backup, 'cli.js'), 'utf8')).toBe('old');
  });
});

function lockfile(version: string, pkgVersion = '1.0.0', extra: Record<string, { version: string }> = {}) {
  return JSON.stringify({
    name: 'example',
    version,
    lockfileVersion: 3,
    packages: {
      '': { name: 'example', version },
      'node_modules/example': { version: pkgVersion },
      ...extra,
    },
  }, null, 2);
}

function envWithBin(binDir: string, extra: Record<string, string>) {
  const env: Record<string, string> = {};
  let pathVal = '';
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.toUpperCase() === 'PATH') pathVal = v;
    else env[k] = v;
  }
  env.PATH = pathVal ? `${binDir}${path.delimiter}${pathVal}` : binDir;
  return { ...env, ...extra };
}

/** A minimal QED-shaped repo with fake tsc/vite/cli and a spy `npm` that records calls and fails loudly. */
function releaseFixture(pkgVersion = '1.0.0', installedVersion = '1.0.0') {
  const root = tmp();
  initCachedTestRepo(root);
  write(root, 'package.json', JSON.stringify({ name: 'example', version: '0.1.0' }));
  write(root, 'package-lock.json', lockfile('0.1.0', pkgVersion));
  write(root, 'fixtures/repo/README.md', 'test');
  for (const args of [['add', '-A'], ['commit', '-qm', 'init']]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  write(root, 'dist/cli.js', 'installed');
  write(root, 'node_modules/example/package.json', JSON.stringify({ name: 'example', version: installedVersion }));
  write(root, 'node_modules/sentinel', 'keep-me');
  const fakeCli = `
    if (process.argv[2] === 'install') process.exit(0);
    const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
    require('node:http').createServer((req, res) => res.end('ok')).listen(port, '127.0.0.1');
  `;
  write(root, 'node_modules/typescript/bin/tsc', `
    const fs = require('node:fs');
    const dir = process.argv[process.argv.indexOf('--outDir') + 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/cli.js', ${JSON.stringify(fakeCli)});
  `);
  write(root, 'node_modules/vite/bin/vite.js', `
    const fs = require('node:fs');
    const dir = process.argv[process.argv.indexOf('--outDir') + 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/index.html', '<script src="/app.js"></script>');
    fs.writeFileSync(dir + '/app.js', '');
  `);
  const binDir = tmp();
  const npmLog = path.join(binDir, 'npm.log');
  if (process.platform === 'win32') {
    write(binDir, 'npm.cmd', '@echo off\r\necho %*>>"%QED_TEST_NPM_LOG%"\r\nexit /b 42\r\n');
  } else {
    const p = path.join(binDir, 'npm');
    fs.writeFileSync(p, '#!/bin/sh\necho "$@" >> "$QED_TEST_NPM_LOG"\nexit 42\n');
    fs.chmodSync(p, 0o755);
  }
  return { root, binDir, npmLog };
}

describe('T-383: release.mjs skips npm ci when node_modules matches package-lock.json', () => {
  const script = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));

  it('lockDependenciesChanged ignores only root version fields', () => {
    expect(lockDependenciesChanged(lockfile('0.1.0', '1.0.0'), lockfile('1.0.0', '1.0.0'))).toBe(false);
    expect(lockDependenciesChanged(lockfile('0.1.0', '1.0.0'), lockfile('1.0.0', '1.0.1'))).toBe(true);
    expect(lockDependenciesChanged(lockfile('0.1.0', '1.0.0'), lockfile('1.0.0', '1.0.0', { 'node_modules/extra': { version: '2.0.0' } }))).toBe(true);
    expect(lockDependenciesChanged(lockfile('0.1.0', '1.0.0'), '{invalid')).toBe(true);
    expect(lockDependenciesChanged(null, null)).toBe(false);
    expect(lockDependenciesChanged(null, lockfile('1.0.0', '1.0.0'))).toBe(true);
  });

  it('without dist/.release-commit and QED_RELEASE_BASE, matching node_modules skips npm ci and leaves node_modules untouched', () => {
    const { root, binDir, npmLog } = releaseFixture('1.0.0', '1.0.0');
    const packagesBackup = 'dist.tmp-packages-' + 'b'.repeat(32);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const r = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 55_000,
      env: envWithBin(binDir, {
        QED_RELEASE_ROOT: root,
        QED_RELEASE_HEAD: head,
        QED_RELEASE_BASE: '',
        QED_TASK: 'update',
        QED_RELEASE_INSTALL: '1',
        QED_RELEASE_PACKAGES_BACKUP: packagesBackup,
        QED_TEST_NPM_LOG: npmLog,
      }),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(npmLog)).toBe(false);
    expect(r.stdout).not.toContain('npm ci');
    expect(fs.readFileSync(path.join(root, 'node_modules/sentinel'), 'utf8')).toBe('keep-me');
    expect(fs.existsSync(path.join(root, packagesBackup))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'dist/.release-commit'), 'utf8').trim()).toBe(head);
  }, 60_000);

  it('without base, mismatched node_modules still triggers npm ci', () => {
    const { root, binDir, npmLog } = releaseFixture('1.0.0', '0.9.0');
    const r = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 55_000,
      env: envWithBin(binDir, {
        QED_RELEASE_ROOT: root,
        QED_RELEASE_HEAD: '',
        QED_RELEASE_BASE: '',
        QED_TASK: 'update',
        QED_TEST_NPM_LOG: npmLog,
      }),
    });
    expect(r.status).not.toBe(0);
    expect(fs.existsSync(npmLog)).toBe(true);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('ci --include=dev');
  }, 60_000);

  it('--ci still forces npm ci even when node_modules matches', () => {
    const { root, binDir, npmLog } = releaseFixture('1.0.0', '1.0.0');
    const r = spawnSync(process.execPath, [script, '--ci'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 55_000,
      env: envWithBin(binDir, {
        QED_RELEASE_ROOT: root,
        QED_RELEASE_HEAD: '',
        QED_RELEASE_BASE: '',
        QED_TASK: 'update',
        QED_TEST_NPM_LOG: npmLog,
      }),
    });
    expect(r.status).not.toBe(0);
    expect(fs.existsSync(npmLog)).toBe(true);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('ci --include=dev');
  }, 60_000);

  it('with QED_RELEASE_BASE, version-only bump skips npm ci while dependency graph change triggers npm ci', () => {
    const { root, binDir, npmLog } = releaseFixture('1.0.0', '1.0.0');
    const prev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout.trim();
    write(root, 'package.json', JSON.stringify({ name: 'example', version: '1.0.0' }));
    write(root, 'package-lock.json', lockfile('1.0.0', '1.0.0'));
    for (const args of [['add', 'package.json', 'package-lock.json'], ['commit', '-qm', 'bump']]) {
      const c = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
      if (c.status !== 0) throw new Error(c.stderr);
    }
    const bumped = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const ok = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 55_000,
      env: envWithBin(binDir, {
        QED_RELEASE_ROOT: root,
        QED_RELEASE_BASE: prev,
        QED_RELEASE_HEAD: bumped,
        QED_TASK: 'update',
        QED_RELEASE_INSTALL: '1',
        QED_TEST_NPM_LOG: npmLog,
      }),
    });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(fs.existsSync(npmLog)).toBe(false);
    expect(fs.readFileSync(path.join(root, 'node_modules/sentinel'), 'utf8')).toBe('keep-me');

    // Now change a dependency in package-lock.json (without changing dist/.release-commit): npm ci must run.
    write(root, 'package-lock.json', lockfile('1.0.1', '1.0.0', { 'node_modules/extra': { version: '2.0.0' } }));
    for (const args of [['add', 'package-lock.json'], ['commit', '-qm', 'dep']]) {
      const c = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
      if (c.status !== 0) throw new Error(c.stderr);
    }
    const next = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout.trim();
    const needCi = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 55_000,
      env: envWithBin(binDir, {
        QED_RELEASE_ROOT: root,
        QED_RELEASE_BASE: bumped,
        QED_RELEASE_HEAD: next,
        QED_TASK: 'update',
        QED_TEST_NPM_LOG: npmLog,
      }),
    });
    expect(needCi.status).not.toBe(0);
    expect(fs.existsSync(npmLog)).toBe(true);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('ci --include=dev');
  }, 60_000);
});

describe('previous hashed UI assets preservation (T-437)', () => {
  it('carries replaced hashed chunks forward across swaps, skips unhashed/unchanged files, and prunes old generations', () => {
    const root = tmp();
    const live = path.join(root, 'live');
    const next1 = path.join(root, 'next1');
    const next2 = path.join(root, 'next2');
    const next3 = path.join(root, 'next3');

    write(live, 'index.html', '<html>v1</html>');
    write(live, 'sw.js', 'sw-v1');
    write(live, 'assets/plain.js', 'unhashed');
    write(live, 'assets/TextStage-11111111.js', 'text-v1');
    write(live, 'assets/Shared-AAAAAAAA.js', 'shared-same');

    write(next1, 'index.html', '<html>v2</html>');
    write(next1, 'assets/TextStage-22222222.js', 'text-v2');
    write(next1, 'assets/Shared-AAAAAAAA.js', 'shared-same');

    expect(preservePrevUiAssets(live, next1, { keep: 2 })).toBe(1);
    expect(fs.readFileSync(path.join(next1, '.prev-assets', 'TextStage-11111111.js'), 'utf8')).toBe('text-v1');
    expect(fs.existsSync(path.join(next1, '.prev-assets', 'Shared-AAAAAAAA.js'))).toBe(false);
    expect(fs.existsSync(path.join(next1, '.prev-assets', 'index.html'))).toBe(false);
    expect(fs.existsSync(path.join(next1, '.prev-assets', 'sw.js'))).toBe(false);
    expect(fs.existsSync(path.join(next1, '.prev-assets', 'plain.js'))).toBe(false);

    // Swap 2: both gen1 (v2) and gen2 (v1) fit within keep=2
    write(next2, 'index.html', '<html>v3</html>');
    write(next2, 'assets/TextStage-33333333.js', 'text-v3');
    write(next2, 'assets/Shared-AAAAAAAA.js', 'shared-same');
    expect(preservePrevUiAssets(next1, next2, { keep: 2 })).toBe(2);
    expect(fs.readFileSync(path.join(next2, '.prev-assets', 'TextStage-22222222.js'), 'utf8')).toBe('text-v2');
    expect(fs.readFileSync(path.join(next2, '.prev-assets', 'TextStage-11111111.js'), 'utf8')).toBe('text-v1');

    // Swap 3: keep=2 prunes v1 and retains v3 + v2
    write(next3, 'index.html', '<html>v4</html>');
    write(next3, 'assets/TextStage-44444444.js', 'text-v4');
    write(next3, 'assets/Shared-AAAAAAAA.js', 'shared-same');
    expect(preservePrevUiAssets(next2, next3, { keep: 2 })).toBe(2);
    expect(fs.readFileSync(path.join(next3, '.prev-assets', 'TextStage-33333333.js'), 'utf8')).toBe('text-v3');
    expect(fs.readFileSync(path.join(next3, '.prev-assets', 'TextStage-22222222.js'), 'utf8')).toBe('text-v2');
    expect(fs.existsSync(path.join(next3, '.prev-assets', 'TextStage-11111111.js'))).toBe(false);
  });
});
