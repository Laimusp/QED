import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Refusal, bump, notes, publish } from '../scripts/version.mjs';
import { git as releaseGit } from '../scripts/publish.mjs';
import { copyCachedRepo, initCachedTestRepo } from './helpers/repo.js';

const made: string[] = [];
function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-version-'));
  made.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
}
function put(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
function commit(dir: string, msg: string) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', msg);
}

const v1 = '0.1.0', v2 = '0.2.0';
const marker = 'private-phrase';
function buildBaseRepo(dir: string) {
  initCachedTestRepo(dir);
  // A personal user.email is automatically a marker. Ordinary test commits need a public identity.
  git(dir, 'config', 'user.email', 'test@users.noreply.github.com');
  const pkg = { name: 'qed', version: v1 };
  put(dir, 'package.json', JSON.stringify(pkg));
  put(dir, 'package-lock.json', JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }));
  commit(dir, 'Первый выпуск');
}
function repo() {
  const dir = copyCachedRepo('version-script-repo-v1', buildBaseRepo, tmp());
  const home = tmp();
  put(home, 'publish.json', JSON.stringify({ markers: [marker] }));
  vi.stubEnv('QED_HOME', home);
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  return dir;
}

describe('public release notes', () => {
  it('prefers the new changelog section and ignores private board files', () => {
    const dir = repo();
    git(dir, 'tag', 'v' + v1);
    put(dir, '.qed/INDEX.md', marker);
    put(dir, 'CHANGELOG.md', '# QED\n\n## [Unreleased]\n\n- Настройки\n- Справка\n\n## [0.1.0]\n\n- Старое\n');
    expect(notes(dir)).toBe('- Настройки\n- Справка');
    put(dir, 'CHANGELOG.md', '## В разработке\n\n## v0.2.0 — 2026-01-01\n\n- Подключение\n## 0.1.0\n- Старое');
    expect(notes(dir)).toBe('- Подключение');
    put(dir, 'CHANGELOG.md', '## В разработке\n- ' + marker);
    expect(() => notes(dir)).toThrow('Черновик');
  });

  it('falls back to checked Git subjects after the tag or date, without duplicates', () => {
    const dir = repo();
    git(dir, 'tag', 'v' + v1);
    put(dir, 'README.md', 'a');
    commit(dir, 'Обновление кнопкой');
    put(dir, 'README.md', 'b');
    commit(dir, 'Обновление кнопкой');
    put(dir, '.qed/INDEX.md', marker);
    commit(dir, marker);
    expect(notes(dir)).toBe('- Обновление кнопкой');
    expect(notes(dir, 'v0.1.0')).toBe('- Обновление кнопкой');
    expect(notes(dir, '2000-01-01')).toBe('- Обновление кнопкой\n- Первый выпуск');
    for (const since of ['--all', 'not-a-tag', '2026-02-31']) expect(() => notes(dir, since)).toThrow(Refusal);
    put(dir, 'README.md', 'c');
    commit(dir, marker);
    expect(() => notes(dir)).toThrow('личное слово');
  });
});

describe('bump', () => {
  it('updates both files and sets a neutral UTC identity on the commit and annotated tag', () => {
    const dir = repo();
    vi.stubEnv('GIT_AUTHOR_NAME', 'Private Author');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Private Committer');
    vi.stubEnv('GIT_COMMITTER_DATE', '2000-01-01T10:00:00+0530');
    bump(dir, v2);
    expect(JSON.parse(git(dir, 'show', 'HEAD:package.json')).version).toBe(v2);
    const lock = JSON.parse(git(dir, 'show', 'HEAD:package-lock.json'));
    expect([lock.version, lock.packages[''].version]).toEqual([v2, v2]);
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('Версия 0.2.0');
    expect(git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe('QED <noreply@qed.invalid>|QED <noreply@qed.invalid>');
    expect(git(dir, 'log', '-1', '--format=%ai|%ci')).toMatch(/ \+0000\|.+ \+0000$/);
    expect(git(dir, 'cat-file', '-p', 'v0.2.0')).toMatch(/tagger QED <noreply@qed.invalid> \d+ \+0000\n\nQED 0.2.0$/);
    expect(git(dir, 'rev-parse', 'v0.2.0^{commit}')).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });

  it('uses local qed.public author and email on bump and rejects unsafe configured identity before writing', () => {
    const dir = repo();
    const noreply = '12345+sample-owner@users.noreply.github.com';
    git(dir, 'config', '--local', 'qed.public.author', marker);
    git(dir, 'config', '--local', 'qed.public.email', noreply);
    expect(() => bump(dir, v2)).toThrow('Данные автора коммита');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version).toBe(v1);
    expect(git(dir, 'tag')).toBe('');

    git(dir, 'config', '--local', 'qed.public.author', 'sample-owner');
    git(dir, 'config', '--local', 'qed.public.email', 'owner@' + ['gmail', 'com'].join('.'));
    expect(() => bump(dir, v2)).toThrow('личная почта');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version).toBe(v1);

    git(dir, 'config', '--local', 'qed.public.email', noreply);
    vi.stubEnv('GIT_AUTHOR_NAME', 'Private Author');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Private Committer');
    bump(dir, v2);
    expect(git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(`sample-owner <${noreply}>|sample-owner <${noreply}>`);
    expect(git(dir, 'cat-file', '-p', 'v0.2.0')).toMatch(new RegExp(`tagger sample-owner <12345\\+sample-owner@users\\.noreply\\.github\\.com> \\d+ \\+0000\\n\\nQED ${v2}$`));
  });

  it('refuses invalid versions, existing tags and local edits before writing', () => {
    const dir = repo();
    for (const bad of [v1, '0.0.9', '0.02.0', '0.2', '--all']) expect(() => bump(dir, bad)).toThrow(Refusal);
    git(dir, 'tag', 'v0.2.0');
    expect(() => bump(dir, v2)).toThrow('уже есть');
    put(dir, 'package.json', 'edit');
    expect(() => bump(dir, '0.3.0')).toThrow('правки');
    expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe('edit');
  });
});

// Replace only the transport. The real git push is restricted to a temporary file:// repository.
// gh runs a local node script which records stdin without any external access.
function setup() {
  const dir = copyCachedRepo(
    'version-script-setup-dir-v1',
    (d) => {
      buildBaseRepo(d);
      git(d, 'remote', 'add', 'origin', 'git@github.com:demo/qed.git');
    },
    tmp(),
  );
  const remote = copyCachedRepo('version-script-bare-main', (d) => git(d, 'init', '-q', '--bare', '-b', 'main'), tmp());
  const home = tmp();
  put(home, 'publish.json', JSON.stringify({ markers: [marker] }));
  vi.stubEnv('QED_HOME', home);
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  const helper = tmp();
  const body = '- Справка\n';
  put(helper, 'notes.md', body);
  const file = path.join(helper, 'notes.md');
  const log = path.join(helper, 'log.json');
  put(helper, 'gh.mjs', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({args: process.argv.slice(2), body: fs.readFileSync(0,'utf8')}));`);
  vi.stubEnv('QED_GH_BIN', path.join(helper, 'gh.mjs'));
  const transport = vi.fn((cwd: string, args: string[]) => {
    expect(cwd).toBe(dir);
    expect(args).toContain('origin');
    return releaseGit(dir, args.map((a) => a === 'origin' ? remote : a));
  });
  const run = (version: string, dry = false) => publish(dir, version, file, dry, transport);
  return { dir, remote, file, log, helper, body, run, transport };
}

describe('release directly from main', () => {
  // Multi-repo git + publish/bump/push runs exceed Vitest's 30 s default under parallel Windows load.
  it('keeps dry-run offline and read-only, sends only pinned main and the tag, then reuses a bump tag', { timeout: 120_000 }, () => {
    const s = setup();
    s.run(v1, true);
    expect(s.transport).not.toHaveBeenCalled();
    expect(git(s.dir, 'tag')).toBe('');
    expect(fs.existsSync(s.log)).toBe(false);
    s.run(v1);
    expect(git(s.remote, 'cat-file', '-p', 'v0.1.0')).toContain('tagger QED <noreply@qed.invalid>');
    expect(s.transport.mock.calls[1][1].slice(0, 4)).toEqual(['push', '--atomic', '--no-follow-tags', 'origin']);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(git(s.dir, 'rev-parse', 'HEAD'));
    const call = JSON.parse(fs.readFileSync(s.log, 'utf8'));
    expect(call.args).toEqual(['release', 'create', 'v0.1.0', '--repo', 'github.com/demo/qed', '--title', 'QED 0.1.0', '--notes-file', '-', '--latest', '--verify-tag']);
    expect(call.body).toBe(s.body);
    bump(s.dir, v2);
    const tagId = git(s.dir, 'rev-parse', 'v0.2.0');
    s.run(v2);
    expect(git(s.remote, 'rev-parse', 'v0.2.0')).toBe(tagId);
    expect(git(s.remote, 'rev-parse', 'main')).toBe(git(s.dir, 'rev-parse', 'HEAD'));
  });

  it('uses local qed.public identity for release tags and rejects unsafe configured identity in dry-run', { timeout: 120_000 }, () => {
    const s = setup();
    const noreply = '12345+sample-owner@users.noreply.github.com';
    git(s.dir, 'config', '--local', 'qed.public.author', 'sample-owner');
    git(s.dir, 'config', '--local', 'qed.public.email', 'owner@' + ['gmail', 'com'].join('.'));
    expect(() => s.run(v1, true)).toThrow('личная почта');
    expect(s.transport).not.toHaveBeenCalled();

    git(s.dir, 'config', '--local', 'qed.public.email', noreply);
    s.run(v1);
    expect(git(s.remote, 'cat-file', '-p', 'v0.1.0')).toContain(`tagger sample-owner <${noreply}>`);

    bump(s.dir, v2);
    const tagId = git(s.dir, 'rev-parse', 'v0.2.0');
    git(s.dir, 'config', '--local', 'qed.public.author', 'other-owner');
    expect(() => s.run(v2, true)).toThrow('метка отличается');
    git(s.dir, 'config', '--local', 'qed.public.author', 'sample-owner');
    s.run(v2);
    expect(git(s.remote, 'rev-parse', 'v0.2.0')).toBe(tagId);
  });

  it('rejects unsafe release notes before transport and hides matched values', () => {
    const s = setup();
    for (const raw of [marker, ['/', 'home/', 'somebody'].join(''), ' ', '\0hidden']) {
      fs.writeFileSync(s.file, raw);
      expect(() => s.run(v1)).toThrow(Refusal);
      expect(() => s.run(v1, true)).not.toThrow(new RegExp(marker));
    }
    expect(s.transport).not.toHaveBeenCalled();
    expect(git(s.dir, 'tag')).toBe('');
    expect(fs.existsSync(s.log)).toBe(false);
  });

  it('rejects a leak in an earlier commit even after the file is removed', () => {
    const s = setup();
    put(s.dir, 'README.md', marker);
    commit(s.dir, 'bad');
    fs.unlinkSync(path.join(s.dir, 'README.md'));
    commit(s.dir, 'clean');
    expect(() => s.run(v1, true)).toThrow('README.md:1');
    expect(git(s.dir, 'tag')).toBe('');
  });

  it.each([
    ['GIT_AUTHOR_EMAIL', 'author@private.example', 'Данные автора коммита'],
    ['GIT_COMMITTER_EMAIL', 'recorder@private.example', 'Данные записавшего коммит'],
    ['GIT_AUTHOR_NAME', 'Private Author', 'Данные автора коммита'],
    ['GIT_COMMITTER_NAME', 'Private Recorder', 'Данные записавшего коммит'],
  ])('checks %s on an intermediate commit even when all files are identical', (field, value, label) => {
    const s = setup();
    put(process.env.QED_HOME!, 'publish.json', JSON.stringify({ markers: [value.toUpperCase()] }));
    releaseGit(s.dir, ['commit', '--allow-empty', '-qm', 'intermediate'], { env: { [field]: value } });
    git(s.dir, 'commit', '--allow-empty', '-qm', 'latest');
    let error = '';
    try { s.run(v1, true); } catch (e) { error = String(e); }
    expect(error).toContain(label);
    expect(error).toContain('личное слово');
    expect(error.toLowerCase()).not.toContain(value.toLowerCase());
    expect(s.transport).not.toHaveBeenCalled();
    expect(git(s.dir, 'tag')).toBe('');
  });

  it('checks HEAD messages and rejects any tracked private tree', () => {
    const s = setup();
    put(s.dir, 'README.md', 'text');
    commit(s.dir, marker);
    expect(() => s.run(v1, true)).toThrow('Сообщение коммита');
    put(s.dir, '.qed/INDEX.md', 'data');
    commit(s.dir, 'board');
    expect(() => s.run(v1, true)).toThrow('путь или тип');
  });

  it('blocks mismatched versions, conflicting tags and a divergent origin/main', { timeout: 120_000 }, () => {
    const s = setup();
    expect(() => s.run(v2, true)).toThrow('не совпадает');
    git(s.dir, 'tag', 'v0.1.0');
    expect(() => s.run(v1, true)).toThrow('метка отличается');
    const t = setup();
    const other = repo();
    put(other, 'README.md', 'remote-only');
    commit(other, 'ahead');
    git(other, 'push', '-q', t.remote, 'main');
    expect(() => t.run(v1)).toThrow('origin/main');
    expect(git(t.dir, 'tag')).toBe('');
    expect(fs.existsSync(t.log)).toBe(false);
  });

  it('on a failed gh call allows a retry with the exact same tag, without rewriting history', { timeout: 120_000 }, () => {
    const s = setup();
    vi.stubEnv('QED_GH_BIN', path.join(s.helper, 'missing.mjs'));
    expect(() => s.run(v1)).toThrow('уже отправлены');
    const refs = git(s.remote, 'show-ref');
    vi.stubEnv('QED_GH_BIN', path.join(s.helper, 'gh.mjs'));
    s.run(v1);
    expect(git(s.remote, 'show-ref')).toBe(refs);
    expect(fs.existsSync(s.log)).toBe(true);
  });
});
