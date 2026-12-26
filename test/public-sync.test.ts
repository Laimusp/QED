import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { git, main as exportRoot, publicIdentity } from '../scripts/publish.mjs';
import { candidate, sync } from '../scripts/public-sync.mjs';
import { copyCachedRepo, initCachedTestRepo } from './helpers/repo.js';

const made: string[] = [];
const slug = 'sample-owner/qed';
const quiet = () => {};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const POLICY_PLACEHOLDER = '__QED_SYNC_POLICY_DIR__';

function setup(withTarget = false) {
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sync-'));
  made.push(base);
  const work = path.join(base, 'work');
  const policy = path.join(base, 'policy');
  const home = path.join(base, 'home');
  const target = path.join(base, 'target');
  const env = { QED_HOME: home };
  copyCachedRepo(
    'public-sync-work-v1',
    (d) => {
      initCachedTestRepo(d);
      git(d, ['config', '--local', 'qed.public.slug', slug]);
      git(d, ['config', '--local', 'qed.public.policy', POLICY_PLACEHOLDER]);
      git(d, ['config', '--local', 'qed.public.id', '123']);
      fs.mkdirSync(path.join(d, '.qed'));
      fs.writeFileSync(path.join(d, '.qed', 'INDEX.md'), 'hidden-word');
      const url = 'https://github.com/' + 'OWNER/qed';
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({
        version: '0.1.0', homepage: url + '#readme', repository: { url: 'git+' + url + '.git' }, bugs: { url: url + '/issues' },
      }));
      fs.writeFileSync(path.join(d, 'README.md'), 'QED');
      git(d, ['add', '--', 'package.json', 'README.md', '.qed/INDEX.md']);
      git(d, ['commit', '-qm', 'hidden-word']);
    },
    work,
  );
  const cfgPath = path.join(work, '.git', 'config');
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replaceAll(POLICY_PLACEHOLDER, policy.replace(/\\/g, '/')), 'utf8');
  if (withTarget) initCachedTestRepo(target);
  const config = (key: string, value: string) => git(work, ['config', '--local', 'qed.public.' + key, value]);
  for (const [dir, marker] of [[home, 'hidden-word'], [policy, 'hidden-project']]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'publish.json'), JSON.stringify({ markers: [marker] }));
  }
  function commit(text: string) {
    fs.writeFileSync(path.join(work, 'README.md'), text);
    git(work, ['add', '--', 'package.json', 'README.md', '.qed/INDEX.md']);
    git(work, ['commit', '-qm', 'hidden-word']);
    return git(work, ['rev-parse', 'HEAD']).trim();
  }
  const head = fs.readFileSync(path.join(work, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
  const check = (rev: string) => sync(work, env, { check: true, head: rev }, quiet);
  return { work, home, policy, env, target, head, config, check, commit };
}

// Each sync check runs ~40 git spawns; the first case runs three full checks (~140 git spawns), which exceeds 30 s under parallel Windows load.
describe('local publication safeguards', { timeout: 120_000 }, () => {
  it('exports only the pinned commit, without linking the source repository or recording a push', () => {
    const s = setup();
    expect(s.check(s.head)).toMatch(/^[a-f0-9]{40}$/);
    expect(git(s.work, ['remote'])).toBe('');
    expect(git(s.work, ['config', '--get', 'qed.public.head'], { allowFail: true })).toBe('');
    const next = s.commit('hidden-project');
    expect(() => s.check(s.head)).toThrow('текущей версии');
    let message = '';
    try { s.check(next); } catch (e) { message = String(e); }
    expect(message).toContain('README.md:1');
    expect(message).not.toContain('hidden-project');
    const leaked = s.commit('sample-OWNER-private');
    expect(() => s.check(leaked)).toThrow('имя владельца');
  });

  it('requires both external dictionaries, including on the first export', () => {
    const s = setup();
    fs.writeFileSync(path.join(s.policy, 'publish.json'), '{"markers":[]}');
    expect(() => s.check(s.head)).toThrow('словарь');
    fs.writeFileSync(path.join(s.policy, 'publish.json'), '{"markers":["extra-word"]}');
    fs.unlinkSync(path.join(s.home, 'publish.json'));
    expect(() => s.check(s.head)).toThrow('словарь');
    s.config('policy', s.work);
    fs.writeFileSync(path.join(s.home, 'publish.json'), '{"markers":["hidden-word"]}');
    fs.writeFileSync(path.join(s.work, 'publish.json'), '{"markers":["extra-word"]}');
    expect(() => s.check(s.head)).toThrow('вне исходного');
  });

  it('refuses missing history, a repeated first push and a task branch before contacting GitHub', () => {
    const s = setup();
    const run = (first = false) => sync(s.work, s.env, { first, head: s.head }, quiet);
    expect(() => run()).toThrow('предыдущая версия');
    s.config('head', 'a'.repeat(40));
    expect(() => run(true)).toThrow('предыдущая версия');
    git(s.work, ['branch', '-m', 'feature']);
    expect(() => run()).toThrow('основной ветки');
  });

  it('keeps only the public parent and neutral metadata, skipping identical snapshots', () => {
    const s = setup(true);
    git(s.target, ['remote', 'add', 'origin', 'https://github.com/' + slug + '.git']);
    const { commit: first } = exportRoot(['--target', s.target], s.env, quiet, s.work, s.head);
    const markers = ['hidden-word', 'hidden-project'];
    const current = (seed: string, parent: string) => candidate(s.target, seed, parent, markers, slug);
    expect(current(first, '')).toBe(first);
    expect(git(s.target, ['ls-tree', '-r', '--name-only', first]).trim().split('\n')).toEqual(['README.md', 'package.json']);
    expect(git(s.target, ['rev-list', '--parents', first]).trim()).toBe(first);
    fs.writeFileSync(path.join(s.target, 'README.md'), 'Updated');
    git(s.target, ['add', '--', 'README.md']);
    const tree = git(s.target, ['write-tree']).trim();
    const seed = git(s.target, ['commit-tree', tree, '-m', 'hidden-word'], { env: publicIdentity() }).trim();
    const next = current(seed, first);
    expect(git(s.target, ['rev-list', '--parents', '-1', next]).trim()).toBe(next + ' ' + first);
    expect(git(s.target, ['show', '-s', '--format=%an <%ae>|%cn <%ce>|%s', next]).trim()).toBe('QED <noreply@qed.invalid>|QED <noreply@qed.invalid>|QED — Справка');
    expect(current(seed, next)).toBe(next);
    expect(() => candidate(s.target, seed, next, ['updated'], slug)).toThrow('README.md:1');
    expect(() => current(next, '')).toThrow('История');
  });

  it('signs synced snapshots with local qed.public author and email while blocking personal mail and markers', () => {
    const s = setup(true);
    const noreply = '12345+sample-owner@users.noreply.github.com';
    s.config('author', 'sample-owner');
    s.config('email', noreply);
    expect(s.check(s.head)).toMatch(/^[a-f0-9]{40}$/);

    git(s.target, ['remote', 'add', 'origin', 'https://github.com/' + slug + '.git']);
    const { commit: first } = exportRoot(['--target', s.target], s.env, quiet, s.work, s.head);
    expect(git(s.target, ['show', '-s', '--format=%an <%ae>|%cn <%ce>', first]).trim()).toBe(`sample-owner <${noreply}>|sample-owner <${noreply}>`);

    fs.writeFileSync(path.join(s.target, 'README.md'), 'Updated');
    git(s.target, ['add', '--', 'README.md']);
    const tree = git(s.target, ['write-tree']).trim();
    const identity = publicIdentity(s.work);
    const seed = git(s.target, ['commit-tree', tree, '-m', 'hidden-word'], { env: identity }).trim();
    const next = candidate(s.target, seed, first, ['hidden-word', 'hidden-project'], slug, identity);
    expect(git(s.target, ['show', '-s', '--format=%an <%ae>|%cn <%ce>|%s', next]).trim()).toBe(`sample-owner <${noreply}>|sample-owner <${noreply}>|QED — Справка`);

    s.config('author', 'hidden-project');
    let err = '';
    try { s.check(s.head); } catch (e) { err = String(e); }
    expect(err).toContain('Данные автора коммита');
    expect(err).not.toContain('hidden-project');

    s.config('author', 'sample-owner');
    s.config('email', 'owner@' + ['gmail', 'com'].join('.'));
    expect(() => s.check(s.head)).toThrow('личная почта');
  });

  it('strips private/ during sync export and rejects private/ in public candidates', () => {
    const s = setup(true);
    fs.mkdirSync(path.join(s.work, 'private'), { recursive: true });
    fs.writeFileSync(path.join(s.work, 'private', 'owner-tool.mjs'), '// hidden-word sample-owner\n');
    git(s.work, ['add', '--', 'private/owner-tool.mjs']);
    git(s.work, ['commit', '-qm', 'add private tool']);
    const headWithPrivate = git(s.work, ['rev-parse', 'HEAD']).trim();
    expect(s.check(headWithPrivate)).toMatch(/^[a-f0-9]{40}$/);

    git(s.target, ['remote', 'add', 'origin', 'https://github.com/' + slug + '.git']);
    const { commit: first } = exportRoot(['--target', s.target], s.env, quiet, s.work, headWithPrivate);
    const exportedFiles = git(s.target, ['ls-tree', '-r', '--name-only', first]).trim().split('\n');
    expect(exportedFiles.some((p) => p === 'private' || p.startsWith('private/'))).toBe(false);

    fs.mkdirSync(path.join(s.target, 'private'), { recursive: true });
    fs.writeFileSync(path.join(s.target, 'private', 'tool.mjs'), 'export const ok = true;\n');
    git(s.target, ['add', '-f', '--', 'private/tool.mjs']);
    const badTree = git(s.target, ['write-tree']).trim();
    const badCommit = git(s.target, ['commit-tree', badTree, '-m', 'add private'], { env: publicIdentity() }).trim();
    expect(() => candidate(s.target, badCommit, first, ['hidden-word', 'hidden-project'], slug)).toThrow('Личная папка');
  });
});
