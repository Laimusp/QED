import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UPDATE_NOTES_MAX, UPDATE_STEPS } from '../../shared/api.js';
import { UPDATE_STEP_LABEL } from '../../shared/labels.js';
import { latestRelease, parseRelease } from './github.js';
import { fetchTag, findOnPath, gitIn, inspect, lockDepsChanged, parseStatus } from './local.js';
import { makeFolder, makeOrigin, put, sh, tagAt, tmp } from './testkit.js';
import { githubRepo, isNewer, nodeFits, nodeNeeded, parseVersion, releaseNotes, tagVersion } from './version.js';

const running = { node: '24.21.0', protocol: 1 };
const rel = { tag: 'v0.2.0', version: '0.2.0' };

describe('T-184: versions and releases', () => {
  it('compares versions; a tag with a tail is no release', () => {
    expect(parseVersion('v1.2.3')).toEqual([1, 2, 3]);
    expect(parseVersion('1.2')).toBeNull();
    expect(isNewer('0.2.0', '0.1.0')).toBe(true);
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('0.1.0', '0.1.0')).toBe(false);
    expect(isNewer('1.0.0', '')).toBe(false);
    expect(tagVersion('v0.2.0')).toBe('0.2.0');
    expect(tagVersion('0.2.0')).toBe('0.2.0');
    expect(tagVersion('v0.2.0-rc1')).toBeNull();
    expect(tagVersion('--upload-pack=x')).toBeNull();
  });

  it('reads engines.node of the forms package.json uses, anything else never refuses', () => {
    expect(nodeFits('>=22', '24.21.0')).toBe(true);
    expect(nodeFits('>=24.22', '24.21.0')).toBe(false);
    expect(nodeFits('>=26', '24.21.0')).toBe(false);
    expect(nodeFits('>=26 || >=24.1', '24.21.0')).toBe(true);
    expect(nodeFits('^24', '22.0.0')).toBe(false);
    expect(nodeFits('>= 24', '22.0.0')).toBe(false);
    expect(nodeFits('future', '22.0.0')).toBe(true);
    expect(nodeFits(undefined, '22.0.0')).toBe(true);
    expect(nodeNeeded('>=26')).toBe('26');
    expect(nodeNeeded('^24')).toBe('');
  });

  it('respects the supported Node.js lines of the public build, including both gaps', () => {
    const range = '^22.22.0 || ^24.0.0 || >=26.0.0';
    for (const v of ['22.21.9', '23.0.0', '25.9.0']) expect(nodeFits(range, v), v).toBe(false);
    for (const v of ['22.22.0', '22.23.1', 'v24.0.0', '24.6.1', '26.0.0', '27.0.0']) expect(nodeFits(range, v), v).toBe(true);
    expect(nodeNeeded(range)).toBe('');
  });

  it('knows the GitHub remotes and nothing else', () => {
    expect(githubRepo('https://github.com/acme/qed.git')).toEqual({ owner: 'acme', repo: 'qed' });
    expect(githubRepo('https://github.com/acme/qed')).toEqual({ owner: 'acme', repo: 'qed' });
    expect(githubRepo('git@github.com:acme/qed.git')).toEqual({ owner: 'acme', repo: 'qed' });
    expect(githubRepo('ssh://git@github.com/acme/qed.git\n')).toEqual({ owner: 'acme', repo: 'qed' });
    expect(githubRepo('https://gitlab.com/acme/qed.git')).toBeNull();
    expect(githubRepo('C:/repos/qed')).toBeNull();
    expect(githubRepo('https://github.com/acme/../x')).toBeNull();
  });

  it('takes «что нового» from the list of the notes, plain, at most UPDATE_NOTES_MAX', () => {
    const body = '## Что нового\n\n- **Сессии** переживают [перезапуск](https://x)\n* `qed` быстрее\n\nТекст после\n';
    expect(releaseNotes(body)).toEqual(['Сессии переживают перезапуск', 'qed быстрее']);
    expect(releaseNotes('Одна строка\n\n## Заголовок\nвторая')).toEqual(['Одна строка', 'вторая']);
    expect(releaseNotes(Array.from({ length: 20 }, (_, i) => `- пункт ${i}`).join('\n'))).toHaveLength(UPDATE_NOTES_MAX);
    expect(releaseNotes(`- ${'а'.repeat(400)}`)[0].length).toBeLessThanOrEqual(140);
    expect(releaseNotes(null)).toEqual([]);
  });

  it('every step of the update has its words', () => {
    expect(UPDATE_STEP_LABEL).toHaveLength(UPDATE_STEPS);
  });
});

describe('T-184: the latest release on GitHub', () => {
  let server: http.Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  async function github(handler: http.RequestListener): Promise<string> {
    server = http.createServer(handler);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  it('a release: its version, tag, notes, date and page', async () => {
    let asked = '';
    const api = await github((req, res) => {
      asked = `${req.url} ${req.headers['user-agent']}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ tag_name: 'v0.2.0', body: '- первое\n- второе', published_at: '2026-11-04T10:00:00Z', html_url: 'https://github.com/acme/qed/releases/tag/v0.2.0' }));
    });
    const r = await latestRelease('acme', 'qed', { api });
    expect(asked).toBe('/repos/acme/qed/releases/latest qed-update-check');
    expect(r).toEqual({
      kind: 'release',
      release: { version: '0.2.0', tag: 'v0.2.0', notes: ['первое', 'второе'], published: '2026-11-04T10:00:00Z', url: 'https://github.com/acme/qed/releases/tag/v0.2.0' },
    });
  });

  it('404 (private, no releases) — nothing; 403 — ask later; no answer — ask later', async () => {
    let status = 404;
    const api = await github((_req, res) => {
      res.statusCode = status;
      res.end('{}');
    });
    expect(await latestRelease('acme', 'qed', { api })).toEqual({ kind: 'none' });
    status = 403;
    expect(await latestRelease('acme', 'qed', { api })).toMatchObject({ kind: 'error', why: expect.stringContaining('предел запросов') });
    const silent = await github(() => undefined);
    expect(await latestRelease('acme', 'qed', { api: silent, timeoutMs: 300 })).toMatchObject({ kind: 'error', why: expect.stringContaining('нет ответа') });
  });

  it('a draft, a pre-release, a tag that is no version — no release', () => {
    expect(parseRelease({ tag_name: 'v1.0.0', draft: true })).toEqual({ kind: 'none' });
    expect(parseRelease({ tag_name: 'v1.0.0', prerelease: true })).toEqual({ kind: 'none' });
    expect(parseRelease({ tag_name: 'nightly' })).toEqual({ kind: 'none' });
    expect(parseRelease({ name: 'x' })).toMatchObject({ kind: 'error' });
  });
});

describe('T-184: can the QED folder go to the release', () => {
  it('git is looked for on PATH only, not in the current folder', () => {
    const dir = tmp();
    put(dir, process.platform === 'win32' ? 'git.exe' : 'git', 'fake');
    expect(findOnPath('git', { PATH: '.', PATHEXT: '.EXE' })).toBeNull();
    const found = findOnPath('git', { PATH: dir, PATHEXT: '.EXE' });
    expect(found && path.dirname(found)).toBe(dir);
  });

  it('git status with renames: every path once', () => {
    expect(parseStatus(' M a.ts\0R  new.ts\0old.ts\0M  b.ts\0')).toEqual(['a.ts', 'new.ts', 'b.ts']);
  });

  it('a clean clone: the tag comes, nothing stands in the way', async () => {
    const origin = makeOrigin();
    const dir = makeFolder(origin);
    const git = gitIn(dir);
    const before = await inspect(dir, git, rel, running);
    expect(before.target).toBe('');
    expect(await fetchTag(git, 'v0.2.0')).toBeNull();
    const after = await inspect(dir, git, rel, running);
    expect(after).toMatchObject({ blocked: [], target: tagAt(origin, 'v0.2.0'), nodePty: false, deps: false, fullStop: false, protocol: false });
  });

  it('own changes and own commits — refused with what to do; even a lone changed package-lock is preserved', async () => {
    const dir = makeFolder(makeOrigin());
    const git = gitIn(dir);
    await fetchTag(git, 'v0.2.0');
    put(dir, 'package-lock.json', '{"rewritten":true}\n');
    expect((await inspect(dir, git, rel, running)).blocked[0]).toContain('package-lock.json');
    put(dir, 'README.md', 'моя правка\n');
    const changed = await inspect(dir, git, rel, running);
    expect(changed.blocked).toEqual(['В папке QED изменены файлы: README.md, package-lock.json → сохрани правки отдельно или обнови вручную']);
    sh(dir, 'checkout', '--', '.');
    put(dir, 'mine.txt', 'x\n');
    expect((await inspect(dir, git, rel, running)).blocked[0]).toContain('mine.txt');
    sh(dir, 'add', 'mine.txt');
    sh(dir, 'commit', '-q', '-m', 'своё');
    const own = await inspect(dir, git, rel, running);
    expect(own.blocked).toEqual(['В папке QED есть свои коммиты, которых нет в версии 0.2.0 → обнови её вручную: кнопка ставит только чистую копию']);
  });

  it('a newer Node.js asked, another node-pty, another holder', async () => {
    const dir = makeFolder(makeOrigin({ node: '>=99', pty: '2.0.0', protocol: 2 }));
    const git = gitIn(dir);
    await fetchTag(git, 'v0.2.0');
    const r = await inspect(dir, git, rel, running);
    expect(r.blocked).toEqual(['Версии 0.2.0 нужен Node.js 99 или новее, у тебя 24.21.0 → поставь новый Node.js с nodejs.org и перезапусти QED']);
    expect(r.nodePty).toBe(true);
    expect(r.deps).toBe(true);
    expect(r.fullStop).toBe(true);
    expect(r.protocol).toBe(true);
  });

  it('T-383: any dependency change in package-lock.json requires fullStop on Windows, not on Linux', async () => {
    const dir = makeFolder(makeOrigin({ dep: '2.0.0' }));
    const git = gitIn(dir);
    await fetchTag(git, 'v0.2.0');
    const win = await inspect(dir, git, rel, { ...running, platform: 'win32' });
    expect(win).toMatchObject({ blocked: [], nodePty: false, deps: true, fullStop: true, protocol: false });
    const lin = await inspect(dir, git, rel, { ...running, platform: 'linux' });
    expect(lin).toMatchObject({ blocked: [], nodePty: false, deps: true, fullStop: false, protocol: false });
  });

  it('T-383: lockDepsChanged ignores only root version fields and treats missing or invalid lockfiles as changed', () => {
    const base = JSON.stringify({ name: 'qed', version: '0.1.0', lockfileVersion: 3, packages: { '': { name: 'qed', version: '0.1.0' }, 'node_modules/ws': { version: '8.22.0' } } });
    const same = JSON.stringify({ name: 'qed', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'qed', version: '1.0.0' }, 'node_modules/ws': { version: '8.22.0' } } });
    const diff = JSON.stringify({ name: 'qed', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'qed', version: '1.0.0' }, 'node_modules/ws': { version: '8.23.0' } } });
    expect(lockDepsChanged(base, same)).toBe(false);
    expect(lockDepsChanged(base, diff)).toBe(true);
    expect(lockDepsChanged(base, '{bad')).toBe(true);
    expect(lockDepsChanged(null, same)).toBe(true);
    expect(lockDepsChanged(null, null)).toBe(false);
  });

  it('T-383: compares dependencies against dist/.release-commit when present and valid', async () => {
    const origin = makeOrigin({ dep: '2.0.0' });
    const dir = makeFolder(origin);
    const git = gitIn(dir);
    await fetchTag(git, 'v0.2.0');
    const v1 = tagAt(origin, 'v0.1.0');
    // Fast-forward HEAD to v0.2.0 while dist/.release-commit still points at v0.1.0.
    const v2 = tagAt(origin, 'v0.2.0');
    sh(dir, 'merge', '--ff-only', '--quiet', v2);
    put(dir, 'dist/.release-commit', `${v1}\n`);
    const r = await inspect(dir, git, rel, { ...running, platform: 'win32' });
    expect(r).toMatchObject({ nodePty: false, deps: true, fullStop: true });
  });

  it('a folder without .git (a zip) — refused', async () => {
    const dir = tmp();
    const r = await inspect(dir, gitIn(dir), rel, running);
    expect(r.blocked[0]).toMatch(/^Папка QED — не копия git →/);
  });

  it('refuses unsafe names and preserves a conflicting local release tag', async () => {
    const origin = makeOrigin();
    const dir = makeFolder(origin);
    const git = gitIn(dir);
    sh(dir, 'tag', rel.tag, 'HEAD');
    expect(await fetchTag(git, rel.tag, 'invalid/repo/extra')).toBeTruthy();
    expect(await fetchTag(git, '--all')).toBeTruthy();
    expect(await fetchTag(git, rel.tag)).toBeNull();
    expect(tagAt(dir, rel.tag)).toBe(tagAt(origin, 'v0.1.0'));
    expect((await inspect(dir, git, rel, running)).target).toBe(tagAt(origin, rel.tag));
  });

  it('a fetch that cannot reach origin says why', async () => {
    const dir = makeFolder(makeOrigin());
    sh(dir, 'remote', 'set-url', 'origin', path.join(tmp(), 'nowhere'));
    const why = await fetchTag(gitIn(dir), 'v0.2.0');
    expect(why).toBeTruthy();
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
  });
});
