import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// the release script of QED keeps its own copy of the rule (it runs before any build): both must say the same
// @ts-expect-error — a plain .mjs script without types
import { packagesProblem as scriptProblem } from '../../scripts/release.mjs';
import { linkedPackagesProblem, packagesProblem } from './deps.js';
import { tmpDir, writeFile } from './testkit.js';

const other = process.platform === 'win32' ? 'linux' : 'win32';

function folder(lock: Record<string, unknown> | null, installed: Record<string, string | null>): string {
  const dir = tmpDir('qed-deps-');
  if (lock) writeFile(dir, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'p' }, ...lock } }));
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  for (const [name, version] of Object.entries(installed)) writeFile(dir, `node_modules/${name}/package.json`, version === null ? '{ broken' : JSON.stringify({ name, version }));
  return dir;
}

describe('T-162: the packages of a folder against its lockfile', () => {
  it('all there in their versions → null; nested ones too', () => {
    const dir = folder({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/b': { version: '2.0.0' } }, { a: '1.0.0', 'a/node_modules/b': '2.0.0' });
    expect(packagesProblem(dir)).toBeNull();
    expect(scriptProblem(dir)).toBeNull();
  });

  it('missing, other versions, unreadable — named, the first three and how many more', () => {
    const lock = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) => [`node_modules/${n}`, { version: '1.0.0' }]));
    const dir = folder({ ...lock, 'node_modules/@s/x': { version: '3.0.0' }, 'node_modules/y': { version: '1.0.0' } }, { '@s/x': '2.9.0', y: null });
    const want = 'нет a, b, c и ещё 2; не той версии @s/x 2.9.0 вместо 3.0.0, y (package.json не читается)';
    expect(packagesProblem(dir)).toBe(want);
    expect(scriptProblem(dir)).toBe(want);
  });

  it('optional, peer, another system, links and extraneous ones may be missing', () => {
    const dir = folder(
      {
        'node_modules/opt': { version: '1.0.0', optional: true },
        'node_modules/devopt': { version: '1.0.0', devOptional: true },
        'node_modules/peer': { version: '1.0.0', peer: true },
        'node_modules/other-os': { version: '1.0.0', os: [other] },
        'node_modules/not-here': { version: '1.0.0', os: [`!${process.platform}`] },
        'node_modules/other-cpu': { version: '1.0.0', cpu: ['nonexistent-cpu'] },
        'node_modules/ws-link': { resolved: 'packages/x', link: true },
        'node_modules/extra': { version: '1.0.0', extraneous: true },
      },
      {},
    );
    expect(packagesProblem(dir)).toBeNull();
    expect(scriptProblem(dir)).toBeNull();
  });

  it('nothing to compare with: no lockfile, a lockfile without `packages` → null; no node_modules at all → said', () => {
    expect(packagesProblem(folder(null, {}))).toBeNull();
    const old = tmpDir('qed-deps-');
    writeFile(old, 'package-lock.json', JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0' } } }));
    expect(packagesProblem(old)).toBeNull();
    const none = tmpDir('qed-deps-');
    writeFile(none, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0' } } }));
    expect(packagesProblem(none)).toBe('нет папки node_modules');
  });

  it('the merge checks: only `node_modules` entries of merge.link are looked at, in their own folder', () => {
    const root = tmpDir('qed-deps-');
    writeFile(root, 'ui/package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/react': { version: '19.0.0' } } }));
    fs.mkdirSync(path.join(root, 'ui', 'node_modules'), { recursive: true });
    expect(linkedPackagesProblem(root, ['.env', 'build'])).toBeNull();
    expect(linkedPackagesProblem(root, ['ui/node_modules'])).toBe(
      `пакеты основной папки не сходятся с package-lock.json (нет react) — это не ошибка задачи: нужен npm ci в ${path.join(root, 'ui')}`,
    );
  });
});
