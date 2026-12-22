#!/usr/bin/env node
/** Optional post-merge export for a project with a separate private board. Never pushes from the source checkout. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Refusal, checkRevision, git, main as exportRoot, publicIdentity, publicOrigin, readMarkers, requireSafeIdentity } from './publish.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const branch = 'refs/heads/main';
const oid = /^[0-9a-f]{40}$/;
const refuse = (why) => { throw new Refusal(why); };
const revision = (dir, rev) => git(dir, ['rev-parse', '--verify', rev]).trim();
const readLocal = (root, key) => git(root, ['config', '--local', '--get-all', 'qed.public.' + key], { allowFail: true }).trim();

function remoteIdentity(slug, id) {
  const r = spawnSync('gh', ['api', '--hostname', 'github.com', 'repos/' + slug], {
    windowsHide: true, encoding: 'utf8', timeout: 30000, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  const repo = r.status === 0 && JSON.parse(r.stdout);
  if (!repo || repo.full_name !== slug || String(repo.id) !== id || repo.private !== false ||
      repo.visibility !== 'public' || repo.archived || !repo.permissions?.push) {
    refuse('Адрес, права или видимость публичного проекта не подтверждены → проверь настройки GitHub');
  }
}

function remoteHead(dir, slug) {
  if (publicOrigin(dir) !== slug) refuse('Изменился адрес GitHub → проверь настройки');
  const refs = git(dir, ['ls-remote', '--refs', 'origin']).trim();
  if (!refs) return '';
  const row = refs.split('\n').find((l) => l.endsWith('\t' + branch));
  if (!row || !oid.test(row.split('\t')[0])) refuse('В непустом проекте нет ветки main → проверь историю');
  return row.split('\t')[0];
}

// The public account is needed only in the three canonical repository links in package.json.
// It is not a blanket exception for personal links in the code, comments or test data.
function checkOwner(files, slug) {
  const owner = slug.split('/')[0].normalize().toLowerCase();
  // A dash can join a login to a private repo, project folder or filename.
  const token = new RegExp('(^|[^a-z0-9])' + owner + '(?=$|[^a-z0-9])');
  for (const f of files) {
    const name = f.p.normalize().toLowerCase();
    let body = f.bytes.toString('utf8');
    if (f.p === 'package.json') {
      const pkg = JSON.parse(body);
      const base = 'https://github.com/' + slug;
      if (pkg.repository?.url === 'git+' + base + '.git') delete pkg.repository.url;
      if (pkg.homepage === base + '#readme') delete pkg.homepage;
      if (pkg.bugs?.url === base + '/issues') delete pkg.bugs.url;
      body = JSON.stringify(pkg);
    }
    if (token.test(name) || token.test(body.normalize().toLowerCase())) {
      refuse('В содержимом обнаружено имя владельца → убери личные данные и повтори проверку');
    }
  }
}

function subject(files) {
  const groups = [
    ['Интерфейс', /^ui\//], ['Сервер', /^src\/server\//], ['Задачи', /^src\/(core|context)\//],
    ['Установка', /^(src\/skills\/|package)/], ['Справка', /^(docs\/|examples\/|skills\/|.*\.md$)/],
    ['Проверки', /^(test\/|fixtures\/|\.github\/|.*\.test\.ts$)/],
  ];
  const labels = groups.filter(([, re]) => files.some((p) => re.test(p))).map(([label]) => label);
  return labels.length ? 'QED — ' + labels.join(', ') : 'Обновление QED';
}

/** The candidate's only possible parent is the last verified public commit. */
export function candidate(dir, first, previous, markers, slug, identity = publicIdentity(dir)) {
  const tree = revision(dir, first + '^{tree}');
  let next = first;
  if (previous) {
    if (!oid.test(previous)) refuse('Неизвестная версия публичной ветки');
    if (revision(dir, previous + '^{tree}') === tree) {
      next = previous;
    } else {
      const names = git(dir, ['diff', '--name-only', '-z', previous, first]).split('\0');
      next = git(dir, ['commit-tree', '--no-gpg-sign', tree, '-p', previous], {
        input: subject(names) + '\n', env: identity,
      }).trim();
    }
  }
  if (next !== previous) {
    const lineage = git(dir, ['rev-list', '--parents', '-1', next]).trim();
    if (lineage !== [next, previous].filter(Boolean).join(' ')) refuse('История публичного коммита не совпадает с проверенной');
  }
  if (revision(dir, next + '^{tree}') !== tree) refuse('Состав публичного коммита изменился');
  const files = checkRevision(dir, next, markers);
  checkOwner(files, slug);
  return next;
}

export function sync(root, env, { check = false, first = false, head }, say = console.log) {
  const slug = readLocal(root, 'slug');
  const id = readLocal(root, 'id');
  const previous = readLocal(root, 'head');
  const policy = readLocal(root, 'policy');
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(slug) || !path.isAbsolute(policy) ||
      (!check && !/^[1-9]\d+$/.test(id))) refuse('Не настроены адрес публикации или словарь проверки');
  if (!check && (first ? !!previous : !oid.test(previous))) refuse('Не подтверждена предыдущая версия → проверь историю публичного проекта');
  if (!oid.test(head) || revision(root, 'HEAD') !== head) refuse('Для публикации нужен проверенный коммит текущей версии');
  if (!first && !check && git(root, ['symbolic-ref', '-q', 'HEAD']).trim() !== branch) {
    refuse('Обновление разрешено только из основной ветки после слияния');
  }
  const identity = publicIdentity(root);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-public-'));
  try {
    git(temp, ['init', '-q', '-b', 'main']);
    git(temp, ['remote', 'add', 'origin', 'https://github.com/' + slug + '.git']);
    const markers = [...new Set([...readMarkers(root, env, true, temp),
      ...readMarkers(root, { ...env, QED_HOME: policy }, true, temp)])];
    requireSafeIdentity(identity, markers);
    say('::step Проверка публичного снимка и личных данных');
    const exported = exportRoot(['--target', temp], env, () => {}, root, head);
    const seed = candidate(temp, exported.commit, '', markers, slug, identity);
    if (check) {
      say('Локальная проверка пройдена. Файлов в снимке — ' + exported.files);
      return seed;
    }

    remoteIdentity(slug, id);
    if (remoteHead(temp, slug) !== previous) refuse('История на GitHub изменилась → сначала проверь чужие правки');
    if (previous) {
      git(temp, ['fetch', '--no-tags', '--quiet', 'origin', branch]);
      if (revision(temp, 'FETCH_HEAD') !== previous) refuse('Публичная ветка изменилась во время проверки');
    }
    const next = previous ? candidate(temp, seed, previous, markers, slug, identity) : seed;
    if (next === previous) {
      say('Публичные файлы не изменились');
      return next;
    }
    if (revision(root, 'HEAD') !== head || readLocal(root, 'head') !== previous) refuse('Исходная версия изменилась → повтори проверку');
    remoteIdentity(slug, id);
    if (remoteHead(temp, slug) !== previous) refuse('Публичная ветка изменилась во время проверки');
    say('::step Обновление открытого проекта на GitHub');
    git(temp, ['push', '--no-follow-tags', 'origin', next + ':' + branch]);
    if (remoteHead(temp, slug) !== next) refuse('GitHub не подтвердил новую версию → проверь ветку main');
    git(root, ['config', '--local', 'qed.public.head', next]);
    say('GitHub подтвердил публикацию проверенного снимка');
    return next;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), fileURLToPath(import.meta.url)) === '') {
  try {
    const args = process.argv.slice(2);
    const check = args.length === 1 && args[0] === '--check';
    const first = args.length === 2 && args[0] === '--first';
    if (args.length && !check && !first) refuse('Неизвестные параметры публикации');
    const head = check ? revision(rootDir, 'HEAD') : first ? args[1] : process.env.QED_RELEASE_HEAD;
    if (!first && !check && (!process.env.QED_RELEASE_ROOT || path.relative(rootDir, path.resolve(process.env.QED_RELEASE_ROOT)))) {
      refuse('Автоматическую публикацию запускает выкладка проекта');
    }
    sync(rootDir, process.env, { check, first, head });
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : 'Не удалось проверить или обновить проект → проверь доступ к git и GitHub');
    process.exitCode = 1;
  }
}
