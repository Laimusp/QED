#!/usr/bin/env node
/**
 * In the public checkout on main:
 *   node scripts/version.mjs notes [--since vX.Y.Z|YYYY-MM-DD]
 *   node scripts/version.mjs bump X.Y.Z
 *   node scripts/version.mjs publish X.Y.Z --notes <file> [--dry-run]
 * Only the last command without --dry-run can contact origin or GitHub.
 */
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Refusal, checkRevision, git, publicIdentity, publicOrigin, readMarkers, requireSafeIdentity, requireSafeText } from './publish.mjs';

export { Refusal };

export function parse(v) {
  return typeof v === 'string' && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/.test(v) ? v.split('.').map(Number) : null;
}

export function newer(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function readText(file) {
  const bytes = fs.readFileSync(file);
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Refusal('Нужен текст UTF-8 без нулевых байтов');
  return bytes.toString().replace(/^\uFEFF/, '');
}

function localTags(root, merged = false) {
  const result = git(root, ['tag', ...(merged ? ['--merged', 'HEAD'] : []), '--list', 'v*']);
  return result.trim().split(/\r?\n/).filter((t) => parse(t.slice(1)));
}

function latest(tags) {
  return tags.reduce((best, tag) => !best || newer(tag.slice(1), best.slice(1)) ? tag : best, '');
}

function changelog(text, prev) {
  for (const section of text.replace(/\r\n/g, '\n').split(/^##\s+/m).slice(1)) {
    const [heading, ...lines] = section.trim().split('\n');
    const v = /^\[?v?(\d+\.\d+\.\d+)\b/.exec(heading)?.[1];
    if (!/^\[?(?:unreleased|в разработке|не выпущено|без версии)\]?\s*$/i.test(heading) &&
        !(parse(v) && (!prev || newer(v, prev.slice(1))))) continue;
    const body = lines.join('\n').trim();
    if (body) return body;
  }
  return '';
}

export function notes(root, since) {
  const prev = latest(localTags(root, true));
  const file = path.join(root, 'CHANGELOG.md');
  let text = !since && fs.existsSync(file) ? changelog(readText(file), prev) : '';
  if (!text) {
    const range = [];
    if (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) {
      if (!Number.isFinite(Date.parse(since)) || new Date(since).toISOString().slice(0, 10) !== since) throw new Refusal('Проверь дату (--since YYYY-MM-DD)');
      range.push(`--since=${since}T00:00:00Z`, 'HEAD');
    } else {
      const tag = since ?? prev;
      if (tag && since && !localTags(root, true).includes(tag)) throw new Refusal('Укажи прошлую метку этой ветки (--since vX.Y.Z)');
      range.push(tag ? `refs/tags/${tag}..HEAD` : 'HEAD');
    }
    const log = git(root, ['log', '--no-merges', '--format=%s', ...range, '--', '.', ':(exclude).qed', ':(exclude).claude', ':(exclude)ui/screenshots']);
    const subjects = log.trim().split(/\r?\n/).filter((s) => s && !/^Версия \d+\.\d+\.\d+$/.test(s));
    text = [...new Set(subjects)].map((s) => '- ' + s).join('\n');
  }
  requireSafeText(text, readMarkers(root), 'Черновик заметок');
  return text;
}

function cleanHead(root, version) {
  if (!parse(version)) throw new Refusal('Нужна версия вида X.Y.Z');
  if (git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }).trim() !== 'refs/heads/main') throw new Refusal('Перейди на ветку main');
  if (git(root, ['--no-optional-locks', 'status', '--porcelain'])) throw new Refusal('В репозитории есть несохранённые в git правки → сначала проверь их');
  return git(root, ['rev-parse', '--verify', 'HEAD']).trim();
}

function json(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`Не удалось прочитать ${name} → проверь JSON`);
  }
}

function createTag(root, version, head, identity = publicIdentity(root)) {
  git(root, ['tag', '-a', '--no-sign', `v${version}`, '-m', `QED ${version}`, head], { env: identity });
}

export function bump(root, version) {
  const head = cleanHead(root, version);
  const tag = `v${version}`;
  if (localTags(root).includes(tag)) throw new Refusal('Такая метка уже есть → выбери следующую версию');
  const markers = readMarkers(root);
  const identity = publicIdentity(root);
  requireSafeIdentity(identity, markers);
  const seen = new Set();
  const files = checkRevision(root, head, markers, seen);
  if (!files.some((f) => f.p === 'package.json')) throw new Refusal('В коммите нет package.json');
  const message = `Версия ${version}`;
  requireSafeText(message, markers, 'Сообщение коммита');
  const changes = [];
  for (const name of ['package.json', 'package-lock.json']) {
    if (name === 'package-lock.json' && !files.some((f) => f.p === name)) continue;
    const file = path.join(root, name);
    const text = readText(file);
    const data = json(text, name);
    if (name === 'package.json' && !newer(version, data.version)) throw new Refusal('Версия должна быть выше нынешней');
    data.version = version;
    if (name === 'package-lock.json' && data.packages?.['']) data.packages[''].version = version;
    const next = (JSON.stringify(data, null, 2) + '\n').replace(/\n/g, text.includes('\r\n') ? '\r\n' : '\n');
    requireSafeText(next, markers, name);
    changes.push({ name, file, next });
  }
  for (const { file, next } of changes) fs.writeFileSync(file, next);
  git(root, ['commit', '--quiet', '--no-gpg-sign', '-m', message, '--', ...changes.map((c) => c.name)], { env: identity });
  const commit = cleanHead(root, version);
  checkRevision(root, commit, markers, seen);
  createTag(root, version, commit, identity);
  console.log(`Версия ${version} и метка ${tag} созданы локально`);
}

// Only reuse our own exact annotated tag on a retry. A lightweight tag, another tagger,
// signature, different message, or different target could disclose private data.
function existingTag(root, version, head, identity = publicIdentity(root)) {
  const tag = `v${version}`;
  const ref = `refs/tags/${tag}`;
  const id = git(root, ['rev-parse', '--verify', '--quiet', ref], { allowFail: true }).trim();
  if (!id) return '';
  const raw = git(root, ['cat-file', '-p', id]);
  const expected = `object ${head}\ntype commit\ntag ${tag}\ntagger ${identity.GIT_COMMITTER_NAME} <${identity.GIT_COMMITTER_EMAIL}> @date\n\nQED ${version}\n`;
  if (raw.replace(/ \d+ \+0000\n/, ' @date\n') !== expected) throw new Refusal('Существующая метка отличается от ожидаемой → проверь её автора, сообщение и коммит');
  return id;
}

function ancestor(root, base, head, name) {
  if (git(root, ['merge-base', base, head], { allowFail: true }).trim() !== base) {
    throw new Refusal(`${name} не входит в историю выпуска → получи обновления с origin без переписывания истории`);
  }
}

function remoteRefs(root, remoteGit) {
  const data = remoteGit(root, ['ls-remote', '--refs', 'origin', 'refs/heads/main', 'refs/tags/v*']);
  const refs = new Map();
  for (const line of data.trim().split(/\r?\n/).filter(Boolean)) {
    const [id, ref] = line.split('\t');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) || !ref) throw new Refusal('Не удалось проверить ветки и метки origin');
    refs.set(ref, id);
  }
  return refs;
}

function createRelease(root, slug, tag, body) {
  const bin = process.env.QED_GH_BIN || 'gh';
  const viaNode = /\.m?js$/.test(bin);
  const args = ['release', 'create', tag, '--repo', `github.com/${slug}`, '--title', `QED ${tag.slice(1)}`, '--notes-file', '-', '--latest', '--verify-tag'];
  // Reuse the scanned bytes. Never let gh re-open a file that could have changed since validation.
  const r = spawnSync(viaNode ? process.execPath : bin, viaNode ? [bin, ...args] : args,
    { cwd: root, input: body, encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) throw new Refusal('Ветка и метка уже отправлены. Проверь выпуск на GitHub и вход в gh. Если выпуска нет, повтори эту же команду.');
}

export function publish(root, version, notesFile, dryRun = false, remoteGit = git) {
  const head = cleanHead(root, version);
  const tag = `v${version}`;
  const tagRef = `refs/tags/${tag}`;
  if (!notesFile || !fs.statSync(notesFile, { throwIfNoEntry: false })?.isFile()) throw new Refusal('Укажи файл с заметками (--notes <файл>)');
  const body = readText(notesFile);
  if (!body.trim()) throw new Refusal('В файле нет заметок → опиши изменения выпуска');
  const markers = readMarkers(root);
  const identity = publicIdentity(root);
  requireSafeIdentity(identity, markers);
  requireSafeText(body, markers, 'Заметки выпуска');
  requireSafeText(`QED ${version}`, markers, 'Заголовок выпуска');
  const slug = publicOrigin(root);
  if (git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') throw new Refusal('Для выпуска нужна полная история git');
  const seen = new Set();
  const files = checkRevision(root, head, markers, seen);
  const pkg = files.find((f) => f.p === 'package.json');
  if (!pkg || json(pkg.bytes.toString(), 'package.json').version !== version) throw new Refusal('Запрошенная версия не совпадает с package.json в HEAD');
  const lock = files.find((f) => f.p === 'package-lock.json');
  if (lock) {
    const data = json(lock.bytes.toString(), 'package-lock.json');
    if (data.version !== version || (data.packages?.[''] && data.packages[''].version !== version)) throw new Refusal('Проверь версию в package-lock.json');
  }

  let id = existingTag(root, version, head, identity);
  const refs = dryRun ? null : remoteRefs(root, remoteGit);
  if (refs?.has(tagRef) && refs.get(tagRef) !== id) throw new Refusal('На origin уже есть другая метка этой версии → проверь метки git');
  const tags = localTags(root);
  if (refs) {
    for (const [ref, hash] of refs) {
      if (!ref.startsWith('refs/tags/v') || !parse(ref.slice(11))) continue;
      if (git(root, ['rev-parse', '--verify', '--quiet', ref], { allowFail: true }).trim() !== hash) {
        throw new Refusal('Метки расходятся с origin → проверь и получи метки git');
      }
    }
  }
  const prev = latest(tags.filter((t) => t !== tag));
  if (prev) {
    if (!newer(version, prev.slice(1))) throw new Refusal('Версия должна быть выше прошлого выпуска');
    ancestor(root, git(root, ['rev-parse', `refs/tags/${prev}^{commit}`]).trim(), head, prev);
  }
  const base = dryRun
    ? git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], { allowFail: true }).trim()
    : refs.get('refs/heads/main');
  if (base) ancestor(root, base, head, 'origin/main');
  // A leak deleted in a later commit is still part of the pushed history.
  const range = git(root, ['rev-list', head, ...(base ? [`^${base}`] : [])]).trim();
  for (const rev of range.split(/\r?\n/)) if (rev && rev !== head) checkRevision(root, rev, markers, seen);
  if (dryRun) {
    console.log(`Выпуск ${tag} проверен локально без связи с GitHub и изменения меток`);
    return;
  }
  if (!id) {
    createTag(root, version, head, identity);
    id = existingTag(root, version, head, identity);
    if (!id) throw new Refusal('Метка не найдена после создания');
  }
  // Pin both exact objects. Neither a concurrent commit nor push.followTags can add unchecked data.
  remoteGit(root, ['push', '--atomic', '--no-follow-tags', 'origin', `${head}:refs/heads/main`, `${id}:${tagRef}`]);
  createRelease(root, slug, tag, body);
  console.log(`Выпуск ${tag} опубликован`);
}

function main([cmd, ...args]) {
  const root = process.cwd();
  if (cmd === 'notes' && (!args.length || (args.length === 2 && args[0] === '--since' && args[1]))) {
    console.log(notes(root, args[1]));
  } else if (cmd === 'bump' && args.length === 1) {
    bump(root, args[0]);
  } else if (cmd === 'publish' && (args.length === 3 || (args.length === 4 && args.includes('--dry-run')))) {
    const dryRun = args.includes('--dry-run');
    const [version, flag, file] = args.filter((arg) => arg !== '--dry-run');
    if (flag !== '--notes' || !file || file.startsWith('--')) throw new Refusal('Нужны заметки выпуска (--notes <файл>)');
    publish(root, version, file, dryRun);
  } else {
    throw new Refusal('Команды — notes [--since …] | bump X.Y.Z | publish X.Y.Z --notes <файл> [--dry-run]');
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), fileURLToPath(import.meta.url)) === '') {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : 'Не удалось подготовить выпуск → проверь доступ к git и файлам проекта');
    process.exitCode = e instanceof Refusal ? 1 : 2;
  }
}
