/**
 * Test helpers of the update (T-184): a «GitHub» repository with the releases v0.1.0 and v0.2.0 and the QED folder —
 * its clone at v0.1.0. Temp folders, git with its own user; never the network.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyCachedRepo } from '../../../test/helpers/repo.js';
import { makeTempDir } from '../../../test/helpers/temp.js';

export function tmp(prefix = 'qed-update-'): string {
  return makeTempDir(prefix);
}

export function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

export function put(root: string, file: string, text: string): void {
  const p = path.join(root, ...file.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const pkg = (version: string, node = '>=22', deps: Record<string, string> = {}) =>
  `${JSON.stringify({ name: 'qed', version, engines: { node }, dependencies: deps }, null, 2)}\n`;
const lock = (version: string, pty = '1.0.0', extra: Record<string, { version: string }> = {}) =>
  `${JSON.stringify({ name: 'qed', version, lockfileVersion: 3, packages: { '': { name: 'qed', version }, 'node_modules/@lydell/node-pty': { version: pty }, ...extra } }, null, 2)}\n`;

export interface ReleaseShape {
  /** engines.node of v0.2.0 */
  node?: string;
  /** node-pty version in v0.2.0's lock */
  pty?: string;
  /** non-pty dependency version in v0.2.0's lock (v0.1.0 has '1.0.0' when set) */
  dep?: string;
  /** PTY_HOST_PROTOCOL of v0.2.0 */
  protocol?: number;
}

/** «GitHub»: v0.1.0, then v0.2.0 on top. */
export function makeOrigin(shape: ReleaseShape = {}): string {
  const key = `update-origin:${shape.node ?? '>=22'}:${shape.pty ?? '1.0.0'}:${shape.protocol ?? 1}:${shape.dep ?? ''}`;
  return copyCachedRepo(
    key,
    (dir) => {
      sh(dir, 'init', '-q', '-b', 'main');
      sh(dir, 'config', 'user.name', 'qed-test');
      sh(dir, 'config', 'user.email', 'qed@test.local');
      sh(dir, 'config', 'core.autocrlf', 'false');
      put(dir, 'package.json', pkg('0.1.0', '>=22', { '@lydell/node-pty': '^1.0.0' }));
      put(dir, 'package-lock.json', lock('0.1.0', '1.0.0', shape.dep ? { 'node_modules/ws': { version: '1.0.0' } } : {}));
      put(dir, 'src/server/ptyhost.ts', 'export const PTY_HOST_PROTOCOL = 1;\n');
      put(dir, 'README.md', 'QED\n');
      put(dir, '.gitignore', 'dist/\ndist.tmp-*/\nnode_modules/\nQED.exe\n');
      sh(dir, 'add', '-A');
      sh(dir, 'commit', '-q', '-m', 'QED 0.1.0');
      sh(dir, 'tag', 'v0.1.0');
      put(dir, 'package.json', pkg('0.2.0', shape.node ?? '>=22', { '@lydell/node-pty': '^1.0.0' }));
      put(dir, 'package-lock.json', lock('0.2.0', shape.pty ?? '1.0.0', shape.dep ? { 'node_modules/ws': { version: shape.dep } } : {}));
      put(dir, 'src/server/ptyhost.ts', `export const PTY_HOST_PROTOCOL = ${shape.protocol ?? 1};\n`);
      put(dir, 'NEW.md', 'что нового\n');
      sh(dir, 'add', '-A');
      sh(dir, 'commit', '-q', '-m', 'QED 0.2.0');
      sh(dir, 'tag', 'v0.2.0');
    },
    tmp('qed-origin-'),
  );
}

const ORIGIN_PLACEHOLDER = '__QED_TEST_ORIGIN_URL__';

function readLooseTag(repo: string, tag: string): string {
  try {
    return fs.readFileSync(path.join(repo, '.git', 'refs', 'tags', tag), 'utf8').trim();
  } catch {
    return tagAt(repo, tag);
  }
}

/**
 * The QED folder: a clone of `origin` at v0.1.0 without the tag v0.2.0 (it comes with `fetchTag`), node-pty 1.0.0
 * «installed». `github` — its origin is named as GitHub's URL and git goes to the local folder instead.
 *
 * Cached by `(v0.1.0, v0.2.0, github)` via `copyCachedRepo` and patched in-process in `.git/config` so each test
 * avoids ~11 git spawns while staying 100% isolated with real `protocol.allow=never` and `protocol.file.allow=always`.
 */
export function makeFolder(origin: string, o: { github?: boolean } = {}): string {
  const dir = path.join(tmp('qed-folder-'), 'qed');
  const v1 = readLooseTag(origin, 'v0.1.0');
  const v2 = readLooseTag(origin, 'v0.2.0');
  const gh = o.github ? 'gh' : 'local';
  const key = `update-folder:${v1}:${v2}:${gh}`;
  copyCachedRepo(
    key,
    (tpl) => {
      // Disable autocrlf DURING clone so untouched files (.gitignore, README.md) are checked out with LF instead of
      // staying CRLF across `reset --hard` whenever a 1 s stat-cache tick separates checkout from index write.
      sh(path.dirname(tpl), 'clone', '-q', '-c', 'core.autocrlf=false', origin, tpl);
      sh(tpl, 'config', 'user.name', 'qed-test');
      sh(tpl, 'config', 'user.email', 'qed@test.local');
      sh(tpl, 'config', 'core.autocrlf', 'false');
      sh(tpl, 'reset', '-q', '--hard', 'v0.1.0');
      sh(tpl, 'tag', '-d', 'v0.2.0');
      // A missing test URL rewrite must fail locally, even on a developer machine with network access.
      sh(tpl, 'config', 'protocol.allow', 'never');
      sh(tpl, 'config', 'protocol.file.allow', 'always');
      put(tpl, 'node_modules/@lydell/node-pty/package.json', JSON.stringify({ name: '@lydell/node-pty', version: '1.0.0' }));
      if (o.github) {
        const url = 'https://github.com/acme/qed.git';
        sh(tpl, 'remote', 'set-url', 'origin', url);
        sh(tpl, 'config', `url.${ORIGIN_PLACEHOLDER}.insteadOf`, url);
      } else {
        sh(tpl, 'remote', 'set-url', 'origin', ORIGIN_PLACEHOLDER);
      }
    },
    dir,
  );
  const cfgPath = path.join(dir, '.git', 'config');
  const originUrl = origin.replace(/\\/g, '/');
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replaceAll(ORIGIN_PLACEHOLDER, originUrl), 'utf8');
  return dir;
}

export const head = (dir: string): string => sh(dir, 'rev-parse', 'HEAD');
export const tagAt = (dir: string, tag: string): string => sh(dir, 'rev-parse', `${tag}^{commit}`);
