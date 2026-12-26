import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { githubSlug, main, readMarkers, scanText } from '../scripts/publish.mjs';
import { publicType } from '../scripts/public-files.mjs';
import { copyCachedRepo, initCachedTestRepo } from './helpers/repo.js';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-publish-'));
  made.push(dir);
  return dir;
}
function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(root: string, rel: string, text: string | Buffer) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const marker = 'private-word';
const ip = ['93', '184', '216', '34'].join('.');
const home = (login: string) => ['C:', 'Users', login].join('\\');
const what = (s: string) => scanText(s, [marker]).map((h: { what: string }) => h.what);

describe('checking text without disclosing matches', () => {
  it('detects homes regardless of user, platform, case, path separators and quoting', () => {
    const unix = '/home';
    const mac = '/Users';
    for (const p of [home('Иван Петров'), home('dev.name'), home('dev2'), home('me'), JSON.stringify(home('Unknown')),
      `d:/users/${'another'}/dir`, `${mac}/логин`, `/c${mac}/Somebody`, `${unix}/dev-old`, `file://${mac}/person`,
      `file:///c${mac}/name`, `${unix}/name`.replaceAll('/', '\\/'),
      ['D', 'Users', 'guest'].join('--').replace('--guest', '-guest')]) {
      expect(what(`cwd="${p}"`), p).toEqual(['домашняя папка']);
    }
    expect(what(`cd ${mac}/one && ls ${unix}/two`)).toHaveLength(2);
    for (const p of ['C:\\Users\\dev\\qed', '/c/Users/dev/x', '/Users/dev', '/home/dev', 'C--Users-dev-qed']) {
      expect(what(p), p).toEqual([]);
    }
    expect(what(`https://example.org${unix}/one https://api.github.com${mac}/two`)).toEqual([]);
  });

  it('only exempts the exact dev directory, not longer names with spaces or punctuation', () => {
    for (const name of ['dev local', 'dev Иванов', 'dev,team', 'dev;name', 'dev)group', 'dev]test', "dev's laptop", 'dev\x60team']) {
      for (const root of [home(name), ['D:', 'Users', name].join('/'), ['/c/Users', name].join('/'), ['/home', name].join('/')]) {
        expect(what(root), name).toEqual(['домашняя папка']);
        expect(what(JSON.stringify({ cwd: root + '/folder' })), name).toEqual(['домашняя папка']);
      }
    }
    expect(what(JSON.stringify({ cwd: home('dev') }))).toEqual([]);
    expect(what(`'${home('dev')}', "${home('dev')}"\r\n${home('dev')}\r\n`)).toEqual([]);
  });

  it('detects proxy passwords in QED settings, without printing any part of the address', () => {
    for (const scheme of ['http', 'HTTPS', 'socks', 'socks4', 'socks4a', 'socks5', 'SOCKS5H', 'proxy']) {
      const start = scheme + '://';
      expect(what(start + 'us er:p@ss:w@relay.example.org:1080')).toEqual(['пароль в адресе прокси']);
      expect(what(`'${start}example.org', '${start}reader@relay.example.org'`)).toEqual([]);
      expect(what(`${start}example.org ${start}reader@relay.example.org`)).toEqual([]);
      for (const pass of ['short', 'p%40ss%3A%2F', 'pa/ss', 'p@ss:w']) {
        const proxy = start + 'a%40b:' + pass + '@relay.example.org:3128';
        const json = JSON.stringify({ network: { proxy } });
        for (const value of [json, json.replaceAll('/', '\\/')]) {
          expect(scanText('first\n' + value)).toEqual([{ line: 2, what: 'пароль в адресе прокси' }]);
        }
      }
      for (const address of ['relay.example.org:3128', 'reader@relay.example.org:80', 'relay.example.org:80/path@mail', '[::1]:8080']) {
        expect(what(start + address)).toEqual([]);
      }
    }
  });

  it('redacts the dictionary, IP addresses, mail, closed links and credentials and keeps line numbers', () => {
    const mail = 'sample@' + ['gmail', 'com'].join('.');
    const samples = [
      marker.toUpperCase(), mail, ip, ['2a01', '4f8', '1c17', '1234', '', '1'].join(':'),
      'https://' + ['claude', 'ai'].join('.') + '/code/session_123', ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      ['sk', 'ant', 'api03', 'A'.repeat(24)].join('-'), ['sk', 'or', 'v1', 'a'.repeat(32)].join('-'),
      ['ghp', 'A'.repeat(36)].join('_'), ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
      ['postgresql://', 'login:password', '@example.org/db'].join(''),
    ];
    for (const sample of samples) {
      const hits = scanText(`a\nb\n${sample}`, [marker]);
      expect(hits, sample).toMatchObject([{ line: 3 }]);
      expect(JSON.stringify(hits).toLowerCase()).not.toContain(sample.toLowerCase());
    }
    expect(what('me@example.com 1+bot@users.noreply.github.com noreply@qed.invalid git@github.com')).toEqual([]);
    expect(what('203.0.113.10 192.0.2.17 10.0.0.1 127.0.0.1 8.8.8.8 Chrome/130.0.0.0 999.1.1.1 1.2.3.4.5')).toEqual([]);
    expect(what('2001:db8::1 2001:0db8:85a3::8a2e:370:7334 ::1 fe80::1 fd00::1 20:26:11 sk-test-key-1234567890')).toEqual([]);
  });
});

function setup() {
  const work = copyCachedRepo(
    'publish-setup-work-v1',
    (d) => {
      initCachedTestRepo(d);
      write(d, 'package.json', '{"name":"qed","version":"0.3.0"}\n');
      write(d, 'src/a.ts', 'export const a = 1;\n');
      write(d, 'fixtures/repo/.qed/tasks/T-001.md', 'test\n');
      for (const name of ['.qed/INDEX.md', '.claude/notes.md', 'private/release-worker.mjs', 'ui/screenshots/board.png', 'docs/telegram/x.webm']) write(d, name, marker);
      write(d, 'scripts/public.gitignore', fs.readFileSync(new URL('../scripts/public.gitignore', import.meta.url)));
      git(d, 'add', '-A');
      git(d, 'commit', '-qm', marker);
    },
    tmp(),
  );
  const target = tmp(), home = tmp();
  initCachedTestRepo(target);
  const commit = (subject = 'update') => {
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', subject);
  };
  const dictionary = (markers: string[]) => write(home, 'publish.json', JSON.stringify({ markers }));
  dictionary([marker]);
  const env = { ...process.env, QED_HOME: home };
  const lines: string[] = [];
  const run = (...args: string[]) => main(args, env, (s: string) => lines.push(s), work);
  const exportTo = (...args: string[]) => run('--target', target, ...args);
  return { work, target, home, lines, env, dictionary, commit, run, exportTo };
}

// Multi-repo git + export/rehearsal runs exceed Vitest's 30 s default under parallel Windows load.
describe('one-time first export', { timeout: 120_000 }, () => {
  it('the exported scripts can check their own public tree and rehearse the first release offline', () => {
    const s = setup();
    for (const p of ['scripts/publish.mjs', 'scripts/public-files.mjs', 'scripts/version.mjs', '.github/workflows/ci.yml',
      'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'ui/public/icon-16.png']) {
      write(s.work, p, fs.readFileSync(new URL('../' + p, import.meta.url)));
    }
    s.commit();
    git(s.target, 'remote', 'add', 'origin', 'https://github.com/demo/qed.git');
    s.exportTo();
    const before = git(s.target, 'show-ref');
    const cli = (...args: string[]) => spawnSync(process.execPath, args, {
      cwd: s.target, encoding: 'utf8', windowsHide: true,
      env: { ...s.env, GIT_ALLOW_PROTOCOL: 'file', QED_GH_BIN: path.join(s.home, 'no-network.mjs') },
    });
    const scan = cli('scripts/publish.mjs', '--check', '--public-tree');
    expect(scan.status, scan.stderr).toBe(0);
    const result = cli('scripts/version.mjs', 'notes');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).not.toBe('');
    write(s.home, 'notes.md', result.stdout);
    const args = ['scripts/version.mjs', 'publish', '0.3.0', '--notes', path.join(s.home, 'notes.md'), '--dry-run'];
    const rehearsal = cli(...args);
    expect(rehearsal.status, rehearsal.stderr).toBe(0);
    expect(cli(...args, '--public', s.work).status).toBe(1);
    expect(git(s.target, 'show-ref')).toBe(before);
  });

  it('checks locally, reads the committed version, preserves the fixture and starts a fresh history', () => {
    const s = setup();
    write(s.work, 'package.json', 'uncommitted');
    write(s.work, 'src/b.ts', marker);
    expect(s.exportTo('--check').files).toBe(5);
    expect(fs.readdirSync(s.target)).toEqual(['.git']);
    expect(() => s.run('--check', '--worktree')).toThrow('src/b.ts:1');
    const before = git(s.work, 'rev-parse', 'HEAD');
    const first = s.exportTo();
    expect(git(s.target, 'rev-list', '--parents', 'HEAD')).toBe(first.commit);
    expect(git(s.target, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%B')).toBe('QED <noreply@qed.invalid>|QED <noreply@qed.invalid>|QED 0.3.0');
    expect(git(s.target, 'log', '-1', '--format=%ai|%ci')).toMatch(/ \+0000\|.+ \+0000$/);
    expect(git(s.target, 'ls-files').split('\n')).toEqual(['.gitignore', 'fixtures/repo/.qed/tasks/T-001.md', 'package.json', 'scripts/public.gitignore', 'src/a.ts']);
    expect(git(s.target, 'status', '--porcelain')).toBe('');
    expect(() => s.exportTo()).toThrow('без истории');
    expect(git(s.work, 'rev-parse', 'HEAD')).toBe(before);
    expect(() => s.run('--check', '--public-tree')).toThrow('не разрешён');
    const ignored = ['.qed/tasks/task.md', '.claude/notes.md', 'private/release-worker.mjs', 'ui/screenshots/a.png', '.env.local', 'src/.env', 'a.pem',
      'k.key', 'x.stackdump', 'dist.tmp-build-1/index.js', 'QED.exe.bak', 'qed-serve.cmd'];
    expect(git(s.target, 'check-ignore', '--no-index', ...ignored, 'fixtures/repo/.qed/tasks/T-002.md').split('\n')).toEqual(ignored);
  });

  it('rejects dirty, related and nonempty destinations, even with no checked-out files', () => {
    const s = setup();
    expect(() => s.run('--target', s.work)).toThrow('отдельный');
    write(s.target, 'leftover.txt', 'keep');
    expect(() => s.exportTo()).toThrow('пустая');
    expect(fs.readFileSync(path.join(s.target, 'leftover.txt'), 'utf8')).toBe('keep');
    fs.unlinkSync(path.join(s.target, 'leftover.txt'));
    git(s.target, 'commit', '--allow-empty', '-qm', 'previous');
    expect(() => s.exportTo('--check')).toThrow('без истории');
    expect(git(s.target, 'log', '-1', '--format=%s')).toBe('previous');
    expect(() => s.run('--push')).toThrow();
    expect(() => s.run('--target', s.target, '--worktree')).toThrow();
  });

  it('checks the transformed bytes, both for preview and the actual commit', () => {
    const s = setup();
    const src = 'demo/source';
    const dest = 'demo/public';
    git(s.work, 'remote', 'add', 'origin', `https://github.com/${src}.git`);
    git(s.target, 'remote', 'add', 'origin', `git@github.com:${dest}.git`);
    const placeholder = 'OWNER/qed';
    write(s.work, 'README.md', `https://github.com/${src}.git\ngithub.com/${placeholder}/issues\n`);
    s.commit();
    s.dictionary([dest]);
    for (const args of [['--check'], []]) expect(() => s.exportTo(...args)).toThrow('README.md:1');
    expect(fs.readdirSync(s.target)).toEqual(['.git']);
    s.dictionary([src]);
    expect(s.exportTo('--check').files).toBe(6);
    s.exportTo('--message', 'First version');
    expect(git(s.target, 'show', 'HEAD:README.md')).toBe(`https://github.com/${dest}.git\ngithub.com/${dest}/issues`);
    expect(git(s.target, 'log', '-1', '--format=%s')).toBe('First version');
  });

  it('refuses unreviewed paths and binary data, including after the first 8KB and at allowed names', () => {
    for (const p of ['unknown/data.md', 'src/.env.ts', '.env.local', 'test/cert.pem', 'src/key.key', 'ui/public/unknown.png',
      'fixtures/repo/.qed/sessions/private.json', 'fixtures/chat/.qed/config.json', 'src/../other.ts', 'private/release-worker.mjs', 'private/sub/tool.ps1', 'ui/screenshots/a.png']) {
      expect(publicType(p), p).toBeNull();
    }
    const s = setup();
    write(s.work, 'src/unknown.zip', 'data');
    expect(() => s.run('--check', '--worktree')).toThrow('тип файла');
    fs.unlinkSync(path.join(s.work, 'src/unknown.zip'));
    write(s.work, 'src/x.ts', 'a'.repeat(9000) + '\0');
    write(s.work, 'src/y.ts', Buffer.from([255, 254, 253]));
    write(s.work, 'ui/public/icon-16.png', Buffer.from([137, 80, 78, 71, 0]));
    s.commit();
    expect(() => s.exportTo()).toThrow(/x.ts.*UTF-8[\s\S]+y.ts.*UTF-8[\s\S]+icon-16.png.*двоичный/);
    expect(fs.readdirSync(s.target)).toEqual(['.git']);
  });

  it('masks matches inside contents, paths, errors and the proposed message', () => {
    const s = setup();
    const assertMasked = (run: () => unknown, reason: string) => {
      let msg = '';
      try { run(); } catch (e) { msg = String(e); }
      expect(msg).toContain(reason);
      expect([msg, ...s.lines].join('\n').toLowerCase()).not.toContain(marker);
    };
    assertMasked(() => s.exportTo('--check', '--message', marker), 'Сообщение коммита');
    assertMasked(() => s.exportTo('--message', marker.toUpperCase()), 'Сообщение коммита');
    write(s.work, 'src/a.ts', `\n${marker}`);
    s.commit();
    assertMasked(() => s.exportTo(), 'src/a.ts:2');
    write(s.work, `src/${marker}.ts`, 'file');
    assertMasked(() => s.run('--check', '--worktree'), 'имени файла');
    expect(fs.readdirSync(s.target)).toEqual(['.git']);
  });

  it('requires an external dictionary for writing and never silently ignores malformed settings', () => {
    const s = setup();
    write(s.home, 'publish.json', '{');
    expect(() => s.run('--check')).toThrow('словарь');
    s.dictionary([]);
    expect(() => s.run('--check')).toThrow('markers');
    fs.unlinkSync(path.join(s.home, 'publish.json'));
    expect(s.run('--check').files).toBe(5);
    expect(() => s.exportTo()).toThrow('словарь');
    s.env.QED_HOME = s.work;
    write(s.work, 'publish.json', JSON.stringify({ markers: [marker] }));
    expect(() => s.run('--check')).toThrow('вне');
  });

  it('blocks an injected file from a pre-commit hook before creating the first ref', () => {
    const s = setup();
    const script = '.git/hooks/pre-commit';
    write(s.target, script, '#!/bin/sh\necho data >src/extra.ts\ngit add src/extra.ts\n');
    fs.chmodSync(path.join(s.target, script), 0o755);
    git(s.target, 'config', 'core.hooksPath', '.git/hooks');
    expect(() => s.exportTo()).toThrow('Индекс git');
    expect(git(s.target, 'for-each-ref')).toBe('');
  });

  it('recognises only real GitHub URLs and refuses different fetch and push projects', () => {
    expect(githubSlug('git@github.com:demo/qed.git')).toBe('demo/qed');
    expect(githubSlug('https://github.com/demo/qed')).toBe('demo/qed');
    for (const url of ['https://fakegithub.com/demo/qed', 'https://other.invalid/github.com/demo/qed', 'https://token@github.com/demo/qed']) {
      expect(githubSlug(url)).toBe('');
    }
    const s = setup();
    git(s.target, 'remote', 'add', 'origin', 'git@github.com:demo/qed.git');
    git(s.target, 'remote', 'set-url', '--push', 'origin', 'git@github.com:demo/other.git');
    expect(() => s.exportTo()).toThrow('отправки');
  });

  // Four repo setups (~40 synchronous git spawns) exceeded 30 s under parallel Windows load.
  it('uses local qed.public author and email when configured and blocks unsafe or malformed values', { timeout: 120_000 }, () => {
    const s = setup();
    const noreply = '12345+sample-owner@users.noreply.github.com';
    git(s.work, 'config', '--local', 'qed.public.author', 'sample-owner');
    git(s.work, 'config', '--local', 'qed.public.email', noreply);
    expect(s.exportTo('--check').files).toBe(5);
    s.exportTo();
    expect(git(s.target, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%B')).toBe(`sample-owner <${noreply}>|sample-owner <${noreply}>|QED 0.3.0`);
    expect(git(s.target, 'log', '-1', '--format=%ai|%ci')).toMatch(/ \+0000\|.+ \+0000$/);
    expect(main(['--check', '--public-tree'], s.env, () => {}, s.target).files).toBe(5);

    const s2 = setup();
    git(s2.target, 'config', '--local', 'qed.public.author', 'target-owner');
    git(s2.target, 'config', '--local', 'qed.public.email', '67890+target-owner@users.noreply.github.com');
    s2.exportTo();
    expect(git(s2.target, 'log', '-1', '--format=%an <%ae>')).toBe('target-owner <67890+target-owner@users.noreply.github.com>');

    const s3 = setup();
    git(s3.work, 'config', '--local', 'qed.public.author', 'only-author');
    expect(() => s3.run('--check')).toThrow('обе локальные настройки');
    git(s3.work, 'config', '--local', 'qed.public.email', 'not-an-email');
    expect(() => s3.run('--check')).toThrow('qed.public.email');
    git(s3.work, 'config', '--local', 'qed.public.email', 'owner@' + ['gmail', 'com'].join('.'));
    expect(() => s3.exportTo()).toThrow('личная почта');
    expect(fs.readdirSync(s3.target)).toEqual(['.git']);
    git(s3.work, 'config', '--local', 'qed.public.email', noreply);
    git(s3.work, 'config', '--local', 'qed.public.author', marker);
    let err = '';
    try { s3.exportTo(); } catch (e) { err = String(e); }
    expect(err).toContain('Данные автора коммита');
    expect(err.toLowerCase()).not.toContain(marker);
    expect(fs.readdirSync(s3.target)).toEqual(['.git']);
    git(s3.work, 'config', '--local', 'qed.public.author', 'sample-owner');
    git(s3.work, 'config', '--local', '--add', 'qed.public.author', 'second-owner');
    expect(() => s3.run('--check')).toThrow('несколько значений');

    const s4 = setup();
    git(s4.work, 'config', '--local', 'user.email', noreply);
    expect(readMarkers(s4.work, s4.env)).toEqual([marker]);
    const privateMail = 'owner@private.example';
    git(s4.work, 'config', '--local', 'user.email', privateMail);
    expect(readMarkers(s4.work, s4.env)).toContain(privateMail);
    git(s4.work, 'config', '--local', 'qed.public.author', 'sample-owner');
    git(s4.work, 'config', '--local', 'qed.public.email', privateMail);
    expect(() => s4.run('--check')).toThrow('Данные автора коммита');
  });

  it('excludes private/ from export and worktree checks and rejects private/ in a public tree', () => {
    const s = setup();
    write(s.work, 'private/nested/tool.mjs', `// ${marker}\n`);
    expect(s.run('--check', '--worktree').files).toBe(5);
    s.commit();
    expect(s.exportTo('--check').files).toBe(5);
    s.exportTo();
    expect(git(s.target, 'ls-files').split('\n').some((p) => p === 'private' || p.startsWith('private/'))).toBe(false);
    expect(main(['--check', '--public-tree'], s.env, () => {}, s.target).files).toBe(5);
    write(s.target, 'private/leak.mjs', 'export const x = 1;\n');
    git(s.target, 'add', '-f', 'private/leak.mjs');
    git(s.target, 'commit', '-qm', 'add private file');
    expect(() => main(['--check', '--public-tree'], s.env, () => {}, s.target)).toThrow('Личная папка');
  });
});
