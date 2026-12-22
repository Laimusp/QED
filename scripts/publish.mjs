#!/usr/bin/env node
/**
 * Local only. --check previews the exact first export, --check --worktree includes edits.
 * --check --public-tree rejects any private paths in an already public HEAD (CI).
 * --target <empty git repo on main> creates a single root commit. No push or history import.
 * External dictionary in QED_HOME/publish.json, see CONTRIBUTING.md.
 */
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvedBinary, privateTree, publicType } from './public-files.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Mail services of people (an address there is somebody's). */
const MAIL_PERSONAL = /^(gmail|googlemail|yandex|ya|mail|inbox|list|bk|rambler|outlook|hotmail|live|msn|icloud|me|mac|proton|protonmail|pm|yahoo|gmx|aol|zoho|tutanota)\.[a-z.]{2,}$/i;
/** IPv4 that are not anyone's server: loopback, private, link-local, documentation, test values, versions and OIDs. */
const IP_OK = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\./, /^255\./, /^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./,
  /^(1\.1\.1\.1|8\.8\.8\.8|8\.8\.4\.4|1\.2\.3\.4|5\.6\.7\.8|9\.9\.9\.9|4\.3\.2\.1)$/, /\.0\.0\.0$/, /^2\.5\./];
/** PEM private keys and common API/service secret tokens (T-279 H7). */
const PEM_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const SECRET_PATTERNS = [
  { label: 'ключ API (Anthropic)', re: /\bsk-ant-(?:api\d+-|oat\d+-)?[A-Za-z0-9_-]{20,}\b/g },
  { label: 'ключ API (OpenRouter)', re: /\bsk-or-v1-[A-Za-z0-9]{20,}\b/g },
  { label: 'ключ API (OpenAI)', re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'ключ API (sk-…)', re: /\bsk-[A-Za-z0-9]{32,}\b/g },
  { label: 'токен GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { label: 'ключ Google API', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'ключ AWS', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: 'токен Slack', re: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g },
  { label: 'токен Telegram', re: /\b\d{8,11}:AA[A-Za-z0-9_-]{33}\b/g },
  { label: 'пароль в строке подключения', re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqps?):\/\/[^/\s:@]*:[^/\s@]+@/gi },
];
/** Global unicast IPv6 candidates (first hextet 2000-3fff); validated with `net.isIPv6` and filtered against RFC 3849 `2001:db8::/32`. */
const IPV6_CANDIDATE_RE = /(?<![A-Za-z0-9:_.-])([23][0-9a-f]{3}:(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4})(?![A-Za-z0-9:_.-])/gi;

export class Refusal extends Error {}

export function git(cwd, args, { input, env, allowFail = false, binary = false } = {}) {
  // A command started from a git hook must not address its parent's index or refs.
  const vars = { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete vars[k];
  const r = spawnSync('git', args, { cwd, windowsHide: true, input, env: vars, encoding: binary ? undefined : 'utf8', maxBuffer: 256 * 1024 * 1024 });
  // stderr may contain credentials, paths or commit messages.
  if (r.error || r.status === null) throw new Error('Не удалось запустить git или прочитать его ответ');
  if (r.status !== 0 && !allowFail) throw new Refusal(`Не прошла команда git ${args[0]} (код ${r.status}) → проверь репозиторий и права доступа`);
  return r.stdout;
}

export const DEFAULT_PUBLIC_AUTHOR = 'QED';
export const DEFAULT_PUBLIC_EMAIL = 'noreply@qed.invalid';
const PUBLIC_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function localConfigValues(root, key) {
  if (!root) return [];
  const out = git(root, ['config', '--local', '--null', '--get-all', key], { allowFail: true });
  if (!out) return [];
  const list = out.split('\0');
  if (list[list.length - 1] === '') list.pop();
  return list;
}

function readPublicIdentityConfig(root) {
  const authors = localConfigValues(root, 'qed.public.author');
  const emails = localConfigValues(root, 'qed.public.email');
  if (!authors.length && !emails.length) return null;
  if (authors.length > 1 || emails.length > 1) {
    throw new Refusal('В локальном .git/config задано несколько значений qed.public.author или qed.public.email → оставь по одному');
  }
  if (!authors.length || !emails.length) {
    throw new Refusal('Задай обе локальные настройки: qed.public.author и qed.public.email');
  }
  if (/[\x00-\x1f\x7f<>]/.test(authors[0])) {
    throw new Refusal('Проверь локальную настройку qed.public.author → укажи корректное имя без скобок и переносов');
  }
  const name = authors[0].trim();
  if (!name || /^[.,:;"'\\]|[.,:;"'\\]$/.test(name)) {
    throw new Refusal('Проверь локальную настройку qed.public.author → укажи корректное имя без скобок и переносов');
  }
  if (/[\x00-\x1f\x7f<>]/.test(emails[0]) || !PUBLIC_EMAIL_RE.test(emails[0].trim())) {
    throw new Refusal('Проверь локальную настройку qed.public.email → укажи корректный публичный адрес почты');
  }
  return { name, email: emails[0].trim() };
}

export function publicIdentity(root = '', fallbackRoot = '') {
  const configured = readPublicIdentityConfig(root) || (fallbackRoot ? readPublicIdentityConfig(fallbackRoot) : null);
  const date = `${Math.floor(Date.now() / 1000)} +0000`;
  const name = configured ? configured.name : DEFAULT_PUBLIC_AUTHOR;
  const email = configured ? configured.email : DEFAULT_PUBLIC_EMAIL;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date };
}

export function requireSafeIdentity(identity, markers) {
  requireSafeText(`${identity.GIT_AUTHOR_NAME} <${identity.GIT_AUTHOR_EMAIL}>`, markers, 'Данные автора коммита');
  requireSafeText(`${identity.GIT_COMMITTER_NAME} <${identity.GIT_COMMITTER_EMAIL}>`, markers, 'Данные записавшего коммит');
}

function within(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export function readMarkers(root, env = process.env, required = false, target = '') {
  const file = path.resolve(env.QED_HOME || path.join(os.homedir(), '.qed'), 'publish.json');
  let words = [];
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    try {
      const actual = fs.realpathSync(file);
      if ([root, target].filter(Boolean).some((dir) => within(fs.realpathSync(dir), actual) || within(dir, file))) {
        throw new Refusal('Личный словарь должен быть вне исходного и целевого репозиториев');
      }
      const buf = fs.readFileSync(actual);
      if (!isUtf8(buf)) throw new Error();
      const { markers } = JSON.parse(buf.toString().replace(/^\uFEFF/, ''));
      if (!Array.isArray(markers) || !markers.length || markers.some((m) => typeof m !== 'string' || !m.trim() || /[\r\n\0]/.test(m))) throw new Error();
      words = markers.map((m) => m.trim());
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal('Не удалось прочитать личный словарь → проверь publish.json и непустой список строк markers');
    }
  } else if (required) throw new Refusal('Для первой выгрузки нужен личный словарь вне проекта → заполни markers в ~/.qed/publish.json');
  const mail = git(root, ['config', '--get', 'user.email'], { allowFail: true }).trim();
  if (mail && !/@users\.noreply\.github\.com$/i.test(mail)) words.push(mail);
  return [...new Set(words.map((w) => w.normalize().toLowerCase()))];
}

// A path in an http URL is not an absolute file name. Check all local logins, including
// drive paths in JSON, Git Bash, file URIs and the encoded project names of Claude Code.
// Spaces and punctuation can continue a login. Only a separator, closing quote or line end finishes dev.
const HOME = /(?:[a-z]:[\\/]+users[\\/]+|(?:(?<![\w./-])\/|file:\/+)(?:[a-z]\/users|users|home)\/+)(?!dev(?:[\\/]|["'\x60](?=[\s,;:)\]}]|$)|\r?$))(?!\$\w+|[$]\{)[^\s\\/"\x60]+|\b[a-z]--users-(?!dev(?:[-\\/"'\x60]|\r?$))[^\s"'\\/\x60]+/gi;

// proxyLine percent-encodes credentials, parseProxy also accepts raw slashes in a password.
// A numeric port followed by a path or query is not a password before an @ in the path.
const PROXY_PASSWORD = /\b(?:https?|socks(?:4a?|5h?)?|proxy):\/\/[^:/?#@\r\n"\[,;]*:(?!\/\/|\d+[/?#])[^\s@"]+@/gi;

export function scanText(text, markers = []) {
  const hits = [];
  const low = markers.map((m) => m.normalize().toLowerCase());
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const hit = (what) => hits.push({ line: i + 1, what });
    if (low.length) {
      const s = line.normalize().toLowerCase();
      if (low.some((m) => s.includes(m))) hit('личное слово');
    }
    const paths = line.includes('\\/') ? line.replaceAll('\\/', '/') : line;
    for (const _ of paths.matchAll(HOME)) hit('домашняя папка');
    for (const _ of paths.matchAll(PROXY_PASSWORD)) hit('пароль в адресе прокси');
    if (line.includes('@')) {
      for (const m of line.matchAll(/[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g)) {
        if (MAIL_PERSONAL.test(m[1])) hit('личная почта');
      }
    }
    for (const m of line.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g)) {
      if (m.slice(1).some((o) => Number(o) > 255)) continue;
      if (!IP_OK.some((re) => re.test(m[0]))) hit('адрес IPv4');
    }
    for (const m of line.matchAll(IPV6_CANDIDATE_RE)) {
      if (net.isIPv6(m[1]) && !/^2001:0?db8:/i.test(m[1])) hit('адрес IPv6');
    }
    if (PEM_RE.test(line)) hit('закрытый ключ PEM');
    for (const { label, re } of SECRET_PATTERNS) {
      for (const _ of line.matchAll(re)) hit(label);
    }
    if (/claude\.ai\/(?:code\/)?(?:artifact|session_|chat\/|share\/)/i.test(line)) hit('закрытая ссылка claude.ai');
  }
  return hits;
}

export function requireSafeText(text, markers, label) {
  if (text.includes('\0')) throw new Refusal(`${label} содержит нулевые байты`);
  const hit = scanText(text, markers)[0];
  if (hit) throw new Refusal(`${label}, строка ${hit.line} — ${hit.what} → убери личные данные`);
}

export function githubSlug(url) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z\d][a-z\d-]*)\/([\w-][\w.-]*?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

export function publicOrigin(root, optional = false) {
  const raw = git(root, ['config', '--get-all', 'remote.origin.url'], { allowFail: true }).trim();
  if (!raw && optional) return '';
  const slug = githubSlug(raw);
  if (!slug) throw new Refusal('Нужен один origin на GitHub → проверь адрес репозитория');
  for (const opt of [[], ['--push']]) {
    const url = git(root, ['remote', 'get-url', ...opt, '--all', 'origin']);
    if (githubSlug(url).toLowerCase() !== slug.toLowerCase()) throw new Refusal('Адреса чтения и отправки origin должны указывать на один проект GitHub');
  }
  return slug;
}

// Read blobs as bytes. Never let a checkout filter rewrite the data we intend to check.
function snapshot(root, rev, markers, { exporting = false, worktree = false, seen } = {}) {
  const list = worktree
    ? git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    : git(root, ['ls-tree', '-r', '-z', '--full-tree', rev]);
  const files = [];
  const realRoot = worktree && fs.realpathSync(root);
  const paths = new Set();
  for (const rec of list.split('\0')) {
    if (!rec) continue;
    const tab = worktree ? -1 : rec.indexOf('\t');
    const p = rec.slice(tab + 1);
    if (exporting && privateTree(p)) continue;
    const file = worktree && path.join(root, ...p.split('/'));
    const stat = worktree && fs.lstatSync(file, { throwIfNoEntry: false });
    if (worktree && !stat) continue; // tracked deletion
    const type = publicType(p);
    const key = p.normalize().toLowerCase();
    if (scanText('/' + p, markers).length || /[\x00-\x1f\x7f]/.test(p)) throw new Refusal('Личные данные или служебные символы в имени файла → переименуй файл');
    if (privateTree(p)) throw new Refusal('Личная папка в публичном коммите — путь или тип файла не разрешён для публикации');
    if (!type) throw new Refusal(`${p} — путь или тип файла не разрешён для публикации`);
    if (paths.has(key)) throw new Refusal(`${p} — совпадающие имена файлов или конфликт git`);
    paths.add(key);
    if (worktree) {
      if (!stat.isFile() || !within(realRoot, fs.realpathSync(file))) throw new Refusal(`${p} — требуется обычный файл`);
      files.push({ p, type, bytes: fs.readFileSync(file) });
    } else {
      const [mode, kind, oid] = rec.slice(0, tab).split(' ');
      if (!['100644', '100755'].includes(mode) || kind !== 'blob') throw new Refusal(`${p} — ссылки и вложенные репозитории запрещены`);
      if (seen?.has(`${oid}:${p}`)) continue;
      files.push({ p, type, mode, oid });
    }
  }
  if (!paths.size) throw new Refusal('Нет файлов для публикации');
  if (worktree || !files.length) return files;
  const ids = [...new Set(files.map((f) => f.oid))];
  const out = git(root, ['cat-file', '--batch'], { input: ids.join('\n') + '\n', binary: true });
  const blobs = new Map();
  let at = 0;
  for (const id of ids) {
    const nl = out.indexOf(0x0a, at);
    const [oid, kind, len] = out.subarray(at, nl).toString().split(' ');
    const end = nl + 1 + Number(len);
    if (oid !== id || kind !== 'blob' || out[end] !== 10) throw new Error('Не удалось прочитать содержимое из git');
    blobs.set(id, out.subarray(nl + 1, end));
    at = end + 1;
  }
  for (const f of files) f.bytes = blobs.get(f.oid);
  return files;
}

function checkFiles(files, markers) {
  const issues = [];
  for (const { p, type, bytes } of files) {
    if (type === 'binary') {
      if (!approvedBinary(p, bytes)) issues.push(`${p} — изменился двоичный файл, нужна проверка содержимого и метаданных`);
      else if (markers.length) {
        const raw = bytes.toString().normalize().toLowerCase();
        if (markers.some((m) => raw.includes(m))) issues.push(`${p} — личное слово`);
      }
    } else if (!isUtf8(bytes) || bytes.includes(0)) issues.push(`${p} — нужен текст UTF-8 без нулевых байтов`);
    else for (const h of scanText(bytes.toString(), markers)) issues.push(`${p}:${h.line} — ${h.what}`);
  }
  if (issues.length) throw new Refusal([`Публикация остановлена, замечаний — ${issues.length}`, ...issues.slice(0, 60)].join('\n'));
}

/** Strict check: nothing can be excluded or transformed when git will send the original commit. */
export function checkRevision(root, rev, markers, seen) {
  const files = snapshot(root, rev, markers, { seen });
  checkFiles(files, markers);
  if (seen) for (const f of files) seen.add(`${f.oid}:${f.p}`);
  // Lowercase formats return the identities stored in the commit, without .mailmap substitutions.
  // Always check these even when every blob in this revision was already verified.
  const fields = git(root, ['log', '-1', '--no-show-signature', '--format=%an <%ae>%x00%cn <%ce>%x00%B', rev]).split('\0');
  if (fields.length !== 3) throw new Refusal('Не удалось проверить данные коммита');
  const [author, committer, msg] = fields;
  requireSafeText(author, markers, 'Данные автора коммита');
  requireSafeText(committer, markers, 'Данные записавшего коммит');
  requireSafeText(msg, markers, 'Сообщение коммита');
  return files;
}

function transform(files, from, to) {
  const template = files.find((f) => f.p === 'scripts/public.gitignore');
  if (template) {
    const current = files.find((f) => f.p === '.gitignore');
    if (current) current.bytes = template.bytes;
    else files.push({ ...template, p: '.gitignore' });
  }
  if (!to) return;
  const slugs = [from, 'OWNER/qed'].filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const link = new RegExp(`github\\.com([/:])(?:${slugs.join('|')})(?=\\.git(?:[\\s/"'#?)]|$)|[^\\w.-]|$)`, 'gi');
  for (const f of files) {
    if (f.type !== 'text' || !isUtf8(f.bytes)) continue;
    const before = f.bytes.toString();
    const next = before.replace(link, (_, sep) => `github.com${sep}${to}`);
    if (before !== next) f.bytes = Buffer.from(next);
  }
}

function emptyRepo(root, target) {
  const dot = path.join(target, '.git');
  if (!fs.lstatSync(dot, { throwIfNoEntry: false })?.isDirectory() ||
    within(fs.realpathSync(root), fs.realpathSync(target)) || within(fs.realpathSync(target), fs.realpathSync(root)) ||
    git(target, ['rev-parse', '--git-common-dir']).trim() !== '.git') {
    throw new Refusal('Нужен отдельный пустой репозиторий вне рабочей папки (git init -b main)');
  }
  if (git(target, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }).trim() !== 'refs/heads/main' ||
    git(target, ['for-each-ref']) || git(target, ['ls-files']) || fs.readdirSync(target).some((n) => n !== '.git')) {
    throw new Refusal('Для первого коммита нужна пустая папка git на main без истории, меток и файлов');
  }
}

function writeRoot(target, files, message, markers, identity) {
  for (const { p, bytes, mode } of files) {
    const file = path.join(target, ...p.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
  }
  const names = (list) => list.map((f) => f.p + '\0').join('');
  git(target, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: names(files) });
  const executable = files.filter((f) => f.mode === '100755');
  if (executable.length) git(target, ['update-index', '--chmod=+x', '-z', '--stdin'], { input: names(executable) });
  git(target, ['hook', 'run', '--ignore-missing', 'pre-commit']);
  const tree = git(target, ['write-tree']).trim();
  const actual = snapshot(target, tree, markers);
  const expected = new Map(files.map((f) => [f.p, f]));
  if (actual.length !== files.length || actual.some((f) => {
    const e = expected.get(f.p);
    return !e || f.mode !== e.mode || !f.bytes.equals(e.bytes);
  })) throw new Refusal('Индекс git отличается от проверенных файлов → проверь преобразования git');
  // No -p, and compare-and-swap on an unborn branch. Even a concurrent writer cannot
  // become our parent or have their commit replaced.
  const commit = git(target, ['commit-tree', '--no-gpg-sign', tree], { input: message + '\n', env: identity }).trim();
  git(target, ['update-ref', '--no-deref', 'refs/heads/main', commit, '0'.repeat(commit.length)]);
  return commit;
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (['--check', '--public-tree', '--worktree'].includes(key)) o[key] = true;
    else if (['--message', '--target'].includes(key) && argv[i + 1]?.trim() && !argv[i + 1].startsWith('--')) o[key] = argv[++i];
    else throw new Refusal('Проверь параметры (--check, --worktree, --public-tree, --target <папка>, --message <текст>)');
  }
  if ((!o['--check'] && (!o['--target'] || o['--worktree'] || o['--public-tree'])) ||
    (o['--public-tree'] && (o['--target'] || o['--message'] || o['--worktree']))) {
    throw new Refusal('Для проверки укажи --check, для первого коммита укажи --target <папка>');
  }
  return o;
}

export function main(argv = process.argv.slice(2), env = process.env, say = console.log, root = ROOT, expectedHead = null) {
  const o = parseArgs(argv);
  const target = o['--target'] ? path.resolve(o['--target']) : '';
  const check = o['--check'];
  if (target) emptyRepo(root, target);
  const markers = readMarkers(root, env, !check, target);
  const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  if (expectedHead && head !== expectedHead) throw new Refusal('После проверки сменилась версия проекта → проверь изменения заново');
  if (o['--public-tree']) {
    const files = checkRevision(root, head, markers);
    say(`Проверены файлы публичного коммита (${files.length}), авторство и сообщение`);
    return { files: files.length };
  }
  const from = githubSlug(git(root, ['config', '--get', 'remote.origin.url'], { allowFail: true }));
  const to = target ? publicOrigin(target, true) : '';
  if (from && from.toLowerCase() === to.toLowerCase()) throw new Refusal('Исходный и целевой origin совпадают → выбери новый репозиторий');
  const files = snapshot(root, head, markers, { exporting: true, worktree: o['--worktree'] });
  transform(files, from, to);
  checkFiles(files, markers);
  const pkg = files.find((f) => f.p === 'package.json');
  let version;
  try {
    version = JSON.parse(pkg.bytes.toString()).version;
  } catch {
    throw new Refusal('Выгрузке нужен читаемый package.json');
  }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Refusal('Проверь версию в package.json');
  const message = o['--message']?.trim() || `QED ${version}`;
  requireSafeText(message, markers, 'Сообщение коммита');
  const identity = publicIdentity(root, target);
  requireSafeIdentity(identity, markers);
  say(`Проверены файлы (${files.length}), авторство и сообщение первого коммита`);
  if (check) return { files: files.length };
  emptyRepo(root, target);
  if (publicOrigin(target, true) !== to) throw new Refusal('Адрес назначения изменился во время проверки → повтори выгрузку');
  const commit = writeRoot(target, files, message, markers, identity);
  say('В целевой папке создан первый коммит без предков. Отправки не было.');
  return { files: files.length, commit };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && path.relative(fs.realpathSync(process.argv[1]), fileURLToPath(import.meta.url)) === '') {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : 'Ошибка проверки → проверь чтение файлов, доступ к git и свободное место');
    process.exitCode = e instanceof Refusal ? 1 : 2;
  }
}
