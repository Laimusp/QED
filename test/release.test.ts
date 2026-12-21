import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activate, dropSources, installLocked, sourceCopy, swap } from '../scripts/release.mjs';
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
