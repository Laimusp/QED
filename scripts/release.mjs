#!/usr/bin/env node
/**
 * QED's own release: what «Готово» does after the merge (`qed done` → `release` in .qed/config.yaml, skill qed-release).
 * Runs in the main folder: `node scripts/release.mjs [--check] [--ci]`. `--check` builds into a temporary folder
 * and starts it on a free port, never replacing the installed build or packages. `--ci` always builds from scratch.
 *
 * The global `qed` is a junction to this folder, so `dist/` serves the hooks of every Claude Code session on the
 * machine and the board server: it is never rebuilt in place. Steps (each after a `::step` line):
 *   1. what changed — since the commit `dist/.release-commit` names (the last release), else since QED_RELEASE_BASE,
 *      else everything;
 *   2. fresh packages when required, via npm ci in a unique staging directory, using the commit's two manifests;
 *   3. sources — the released commit (QED_RELEASE_HEAD, else HEAD) in a folder of its own (`git worktree add --detach`
 *      in the system's temp folder, `node_modules` linked from the main or staging folder): what lies uncommitted in the main
 *      folder — chats without a task work there — never gets into the build (T-162);
 *   4. packages — node_modules against the commit's package-lock.json: missing or other versions
 *      stop the release with «npm ci», not with a puzzling build error (T-162);
 *   5. build into a unique staging directory (tsc + vite), just the interface if only that changed;
 *   6. smoke — the new server on a free port with its own QED_HOME (GET / and /api/state answer 200); an interface
 *      build — its index.html and the files it names;
 *   7. swap — `dist` → `dist.tmp-old-<task>` (only the interface: `dist/ui` → `dist.tmp-ui-old-<task>`), the build in
 *      its place: the two renames go back to back, every wait is done while the old one still stands (T-162); the 5
 *      newest backups of each kind stay;
 *   8. `qed install` — skills or the installer changed (hooks, skills, QED.exe); env QED_RELEASE_INSTALL=1 — always (the
 *      update of QED, T-184: QED.exe carries the version).
 * Never done here: restarting the server (the owner does it from the tray — since T-173 the sessions of Claude Code run
 * on through it in the terminal holder; a `::note` says when it is needed) and `git push` (only when the owner asks, not
 * even a reminder).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = process.argv.includes('--check');
const CI = process.argv.includes('--ci');
const ROOT = path.resolve(process.env.QED_RELEASE_ROOT || process.cwd());
const TAG = (process.env.QED_TASK || 'manual').replace(/[^\w]/g, '');
const DIST = path.join(ROOT, 'dist');
const MARK = path.join(DIST, '.release-commit');
const KEEP_BACKUPS = 5;
const PREV_ASSETS_DIR = '.prev-assets';
const PREV_ASSETS_MANIFEST = 'manifest.json';
/** Content-hashed files Vite emits in `dist/ui/assets`: safe to keep across swaps without mixing `index.html`. */
const HASHED_ASSET_FILE_RE = /^[^/\\]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;
/** `qed install` whatever changed: the update of QED to a release (T-184) — QED.exe is built with its version */
const FORCE_INSTALL = process.env.QED_RELEASE_INSTALL === '1';

const step = (name) => console.log(`::step ${name}`);
const note = (text) => console.log(`::note ${text}`);
const say = (text) => console.log(text);

export class Failure extends Error {}

/** A child process; its output is kept and shown (the tail) only when it fails. */
function run(cmd, args, { cwd = ROOT, env = process.env, timeout = 300_000, shell = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, timeout, shell, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/).slice(-20).join('\n');
    if (out) console.error(out);
    const why = r.error ? r.error.message : r.signal ? `остановлена по сигналу ${r.signal}` : `код выхода ${r.status}`;
    throw new Failure(`${path.basename(cmd)} ${args.slice(0, 2).join(' ')}: ${why}`);
  }
  return r.stdout ?? '';
}

const git = (...args) => run('git', args).trim();
/** The source copy sees either staged dependencies or the installed ones. */
const tool = (script, args, cwd) => run(process.execPath, [path.join(cwd, script), ...args], { cwd });
const node = (script, args, opts) => run(process.execPath, [path.join(ROOT, script), ...args], opts);

function isCommit(rev) {
  if (!rev) return false;
  const r = spawnSync('git', ['cat-file', '-e', `${rev}^{commit}`], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
  return r.status === 0;
}

const readMark = () => {
  try {
    return fs.readFileSync(MARK, 'utf8').trim();
  } catch {
    return '';
  }
};

/** Waits without a child process and without the event loop: the swap is synchronous from end to end. */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------- what changed -----------------------------------------------------------------------------------------

const isTest = (f) => /\.test\.ts$/.test(f);
const DEPS = (f) => f === 'package.json' || f === 'package-lock.json';
const BACKEND = (f) => (f.startsWith('src/') && !isTest(f)) || f === 'tsconfig.json' || DEPS(f);
const UI = (f) =>
  (f.startsWith('ui/') && !isTest(f) && !/^ui\/(?:screenshots|mock)\//.test(f) && !/^ui\/[^/]+\.md$/.test(f) && f !== 'ui/vitest.config.ts') ||
  (f.startsWith('src/shared/') && !isTest(f)) ||
  DEPS(f);
const INSTALL = (f) => (f.startsWith('skills/') || f.startsWith('output-styles/') || f.startsWith('src/skills/')) && !isTest(f);
/** the board server loads only src/server and src/shared (the modules do not import each other) */
const SERVER = (f) => ((f.startsWith('src/server/') || f.startsWith('src/shared/')) && !isTest(f)) || f === 'src/cli.ts' || DEPS(f);

function plan() {
  const head = process.env.QED_RELEASE_HEAD || git('rev-parse', 'HEAD');
  const live = readMark();
  const envBase = process.env.QED_RELEASE_BASE || '';
  const depsBase = isCommit(live) ? live : isCommit(envBase) ? envBase : '';
  const base = fs.existsSync(DIST) ? depsBase : '';
  if (!base || CI) return { head, base, depsBase, all: true, files: [], deps: true, backend: true, ui: true, install: true, server: true };
  const files = git('diff', '--name-only', base, head).split(/\r?\n/).filter(Boolean);
  return {
    head,
    base,
    depsBase,
    all: false,
    files,
    deps: files.some(DEPS),
    backend: files.some(BACKEND),
    ui: files.some(UI),
    install: files.some(INSTALL),
    server: files.some(SERVER),
  };
}

// ---------- the sources: the released commit, not the main folder's working tree ------------------------------------

/** A junction (or symlink) at `p` taken away without entering it; false — it is still there. */
function removeLink(p) {
  try {
    fs.unlinkSync(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
  }
  try {
    fs.rmdirSync(p); // RemoveDirectoryW takes a junction away without entering it
    return true;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// Only this process may drop a checkout it allocated, and only through its own repository.
const copies = new Map();
export function dropSources(dir, root = ROOT) {
  if (copies.get(dir) !== path.resolve(root) || isLink(dir)) return false;
  const link = path.join(dir, 'node_modules');
  if (isLink(link) && !removeLink(link)) return false;
  const r = spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: root, windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0 || fs.existsSync(dir)) return false;
  copies.delete(dir);
  return true;
}

/**
 * The commit `head` in a folder of its own, `node_modules` of the main folder linked into it: the build sees exactly what
 * was merged — never a file a chat without a task (it works in the main folder) left changed there (T-162).
 */
export function sourceCopy(head, root = ROOT, tag = TAG, link = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qed-src-${tag.replace(/\W/g, '').slice(0, 24)}-`));
  const add = spawnSync('git', ['worktree', 'add', '--detach', dir, head], { cwd: root, windowsHide: true, encoding: 'utf8' });
  if (add.status !== 0) {
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    throw new Failure(`не удалось получить исходники коммита ${head.slice(0, 7)}`);
  }
  copies.set(dir, path.resolve(root));
  try {
    const nm = path.join(root, 'node_modules');
    if (link && fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, 'node_modules'), 'junction');
    return dir;
  } catch (e) {
    dropSources(dir, root);
    throw e;
  }
}

// ---------- packages ---------------------------------------------------------------------------------------------

export function installLocked(src, stage, exec = run) {
  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join(src, name);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Failure(`в коммите нет файла ${name}`);
    fs.copyFileSync(file, path.join(stage, name), fs.constants.COPYFILE_EXCL);
  }
  exec('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], { cwd: stage, shell: process.platform === 'win32', timeout: 600_000 });
}

// Changing just the release number must not reinstall a running server's native modules.
export function lockDependenciesChanged(fromText, toText) {
  if (fromText == null && toText == null) return false;
  if (fromText == null || toText == null) return true;
  const graph = (text) => {
    const lock = JSON.parse(text);
    if (!lock || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('invalid lockfile');
    delete lock.version;
    const root = lock.packages?.[''];
    if (root && typeof root === 'object' && !Array.isArray(root)) delete root.version;
    return JSON.stringify(lock);
  };
  try {
    return graph(fromText) !== graph(toText);
  } catch {
    return true;
  }
}

function dependenciesChanged(src, base) {
  if (!base) return false;
  try {
    return lockDependenciesChanged(git('show', `${base}:package-lock.json`), fs.readFileSync(path.join(src, 'package-lock.json'), 'utf8'));
  } catch {
    return true;
  }
}

/** `os`/`cpu` of a lockfile entry: [] — any; `!x` — all but x. */
function fits(list, here) {
  if (!Array.isArray(list) || !list.length) return true;
  const names = list.filter((x) => typeof x === 'string');
  if (names.some((n) => n === `!${here}`)) return false;
  const only = names.filter((n) => !n.startsWith('!'));
  return !only.length || only.includes(here);
}

/**
 * The packages of `nmRoot` (the folder holding node_modules) against the lockfile of `lockDir`: missing or of another
 * version, one line; null — they match, or there is nothing to compare with. The same rule as core's `packagesProblem`.
 */
export function packagesProblem(lockDir, nmRoot = lockDir) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(lockDir, 'package-lock.json'), 'utf8'));
  } catch {
    return null;
  }
  const packages = lock && typeof lock === 'object' ? lock.packages : null;
  if (!packages || typeof packages !== 'object') return null;
  const entries = Object.entries(packages).filter(([key, e]) => key.startsWith('node_modules/') && e && typeof e === 'object');
  if (!entries.length) return null;
  if (!fs.existsSync(path.join(nmRoot, 'node_modules'))) return 'нет папки node_modules';
  const missing = [];
  const wrong = [];
  for (const [key, e] of entries) {
    if (e.link || e.extraneous || e.inBundle || !fits(e.os, process.platform) || !fits(e.cpu, process.arch)) continue;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    let raw;
    try {
      raw = fs.readFileSync(path.join(nmRoot, ...key.split('/'), 'package.json'), 'utf8');
    } catch {
      if (!e.optional && !e.devOptional && !e.peer) missing.push(name);
      continue;
    }
    let have = null;
    try {
      const v = JSON.parse(raw).version;
      have = typeof v === 'string' ? v : null;
    } catch {
      have = null;
    }
    if (have === null) wrong.push(`${name} (package.json не читается)`);
    else if (typeof e.version === 'string' && e.version && have !== e.version) wrong.push(`${name} ${have} вместо ${e.version}`);
  }
  if (!missing.length && !wrong.length) return null;
  const named = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` и ещё ${list.length - 3}` : ''}`;
  return [...(missing.length ? [`нет ${named(missing)}`] : []), ...(wrong.length ? [`не той версии ${named(wrong)}`] : [])].join('; ');
}

// ---------- build and smoke ----------------------------------------------------------------------------------------

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

function buildUi(src, outDir) {
  tool('node_modules/vite/bin/vite.js', ['build', path.join(src, 'ui'), '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], src);
}

/** index.html of a fresh interface build and every local file it names exist. */
function checkUi(dir) {
  const index = path.join(dir, 'index.html');
  if (!fs.existsSync(index)) throw new Failure(`в сборке интерфейса нет index.html (${dir})`);
  const html = fs.readFileSync(index, 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="\/?([^"#?:]+\.(?:js|css))"/g)].map((m) => m[1]);
  if (!refs.length) throw new Failure('index.html сборки не ссылается ни на один файл .js');
  for (const r of refs) if (!fs.existsSync(path.join(dir, r))) throw new Failure(`index.html ссылается на ${r}, а файла нет`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
  });
}

/** The new server on a git copy of fixtures/repo (of the released commit), a free port, its own QED_HOME; GET / and /api/state → 200. */
async function smoke(buildDir, src) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-release-'));
  const repo = path.join(tmp, 'repo');
  fs.cpSync(path.join(src, 'fixtures', 'repo'), repo, { recursive: true });
  const g = (...a) => run('git', a, { cwd: repo });
  g('init', '-q');
  g('config', 'user.name', 'qed-release');
  g('config', 'user.email', 'release@qed.local');
  g('add', '-A');
  g('commit', '-q', '-m', 'fixture');
  // nothing of the live server leaks in: its port (QED_PORT), its home, the task of the closing session
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('QED_')));
  env.QED_HOME = path.join(tmp, 'home');
  // no terminal holder (T-173): a process of its own that would outlive this check by its idle time
  env.QED_PTY_HOST = 'off';
  // no asking GitHub for a newer release (T-184) from a server that lives seconds
  env.QED_UPDATE_CHECK = 'off';
  // no automatic stale-build restart from a disposable smoke-test server (T-437)
  env.QED_AUTO_RESTART = 'off';
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(buildDir, 'cli.js'), 'serve', repo, '--port', String(port)], {
    cwd: tmp,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let exited = false;
  child.on('exit', () => (exited = true));
  try {
    const until = Date.now() + 30_000;
    let state = 0;
    while (Date.now() < until && !exited) {
      state = await get(`http://127.0.0.1:${port}/api/state`);
      if (state === 200) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    const page = state === 200 ? await get(`http://127.0.0.1:${port}/`) : 0;
    if (state !== 200 || page !== 200) {
      const tail = out.trim().split(/\r?\n/).slice(-15).join('\n');
      if (tail) console.error(tail);
      throw new Failure(exited ? 'новый сервер упал при запуске' : `новый сервер не ответил: /api/state → ${state || 'нет ответа'}, / → ${page || 'нет ответа'}`);
    }
    say(`новый сервер запустился на проверочном порту ${port}`);
  } finally {
    child.kill();
    await new Promise((r) => (exited ? r() : child.once('exit', r)));
    rmrf(tmp);
  }
}

// ---------- swap -------------------------------------------------------------------------------------------------

/** a scanner or an indexer may hold a file of the folder for a moment: Windows refuses the rename then */
const HELD = ['EBUSY', 'EPERM', 'EACCES'];
const SWAP_TRIES = 20;
const SWAP_PAUSE_MS = 300;

/** rename with retries, for a move that leaves nothing missing meanwhile */
function rename(from, to) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= SWAP_TRIES - 1 || !HELD.includes(e.code)) throw e;
      pause(SWAP_PAUSE_MS);
    }
  }
}

/**
 * `fresh` takes the place of `live`, the old one goes to `backup`. Hooks of every session start `dist/cli.js` at any
 * moment, so `live` is missing only between two renames that follow each other at once (T-162): the build is first moved
 * next to its place — that proves no process holds its files —, every wait for a held file is done while the old one
 * still stands, and a second rename that fails puts the old one back at once and the pair is tried again.
 */
export function swap(live, fresh, backup, o = {}) {
  const tries = o.tries ?? SWAP_TRIES;
  const pauseMs = o.pauseMs ?? SWAP_PAUSE_MS;
  /** the two renames of the swap itself (tests make them fail) */
  const mv = o.renameSync ?? ((a, b) => fs.renameSync(a, b));
  const ready = `${fresh}-ready`;
  if ([backup, ready].some((dir) => fs.lstatSync(dir, { throwIfNoEntry: false }))) {
    throw new Failure('Папка подмены или резервной копии уже занята → проверь параллельные сборки');
  }
  rename(fresh, ready);
  if (!fs.existsSync(live)) {
    rename(ready, live);
    return;
  }
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) pause(pauseMs);
    try {
      mv(live, backup);
    } catch (e) {
      // the old build is held: it stands where it was, nothing is missing — wait and try again
      if (!HELD.includes(e.code)) throw new Failure(`прежнюю сборку не убрать с места ${path.basename(live)}: ${e.message}`);
      last = e;
      continue;
    }
    try {
      mv(ready, live);
      return;
    } catch (e) {
      last = e;
      // the old one back at once: every hook started meanwhile finds it again
      putBack(backup, live);
      if (!HELD.includes(e.code)) break;
    }
  }
  rmrf(ready);
  throw new Failure(`не удалось поставить новую сборку на место ${path.basename(live)}: ${last?.message ?? 'причина не известна'} — прежняя на месте`);
}

/** The old build back to its place right after a failed swap: no pause first, then short ones. */
function putBack(backup, live) {
  for (let i = 0; i < 50; i++) {
    try {
      fs.renameSync(backup, live);
      return;
    } catch (e) {
      if (!HELD.includes(e.code)) throw new Failure(`прежняя сборка не вернулась на место ${path.basename(live)}: ${e.message} — она в ${backup}`);
      pause(i < 10 ? 10 : 100);
    }
  }
  throw new Failure(`прежняя сборка не вернулась на место ${path.basename(live)} — она в ${backup}`);
}

/** Keep the update rollback separate from the most recent local builds. */
function prune(prefix, keep) {
  const dirs = fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix) && d.name !== keep && /^\w*-[\w-]{6}$/.test(d.name.slice(prefix.length)))
    .map((d) => ({ p: path.join(ROOT, d.name), t: fs.statSync(path.join(ROOT, d.name)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const d of dirs.slice(KEEP_BACKUPS - 1)) rmrf(d.p);
}

function isRegularFile(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function listHashedAssets(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.isSymbolicLink() && HASHED_ASSET_FILE_RE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function readPrevGenerations(prevDir) {
  const manifestPath = path.join(prevDir, PREV_ASSETS_MANIFEST);
  if (isRegularFile(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(parsed?.generations)) {
        return parsed.generations
          .map((g) => (Array.isArray(g?.files) ? g.files.filter((f) => typeof f === 'string' && HASHED_ASSET_FILE_RE.test(f)) : []))
          .filter((files) => files.length > 0);
      }
    } catch {
      /* fall back to scanning files on disk */
    }
  }
  const loose = listHashedAssets(prevDir);
  return loose.length ? [loose] : [];
}

/**
 * Copies replaced content-hashed files from the outgoing `dist/ui/assets` (and up to `keep` prior builds from
 * `.prev-assets`) into `outUiDir/.prev-assets`. Unhashed files such as `index.html` are never copied.
 */
export function preservePrevUiAssets(liveUiDir, outUiDir, { keep = KEEP_BACKUPS } = {}) {
  if (!liveUiDir || !outUiDir || keep < 1) return 0;
  const liveAssetsDir = path.join(liveUiDir, 'assets');
  const livePrevDir = path.join(liveUiDir, PREV_ASSETS_DIR);
  const newNames = new Set(listHashedAssets(path.join(outUiDir, 'assets')));
  const sourceOf = new Map();
  const seen = new Set();
  const generations = [];

  const outgoing = [];
  for (const name of listHashedAssets(liveAssetsDir)) {
    if (newNames.has(name) || seen.has(name)) continue;
    const src = path.join(liveAssetsDir, name);
    if (!isRegularFile(src)) continue;
    seen.add(name);
    sourceOf.set(name, src);
    outgoing.push(name);
  }
  if (outgoing.length) generations.push({ files: outgoing });

  for (const prevFiles of readPrevGenerations(livePrevDir)) {
    if (generations.length >= keep) break;
    const kept = [];
    for (const name of prevFiles) {
      if (newNames.has(name) || seen.has(name)) continue;
      const src = path.join(livePrevDir, name);
      if (!isRegularFile(src)) continue;
      seen.add(name);
      sourceOf.set(name, src);
      kept.push(name);
    }
    if (kept.length) generations.push({ files: kept });
  }

  const outPrevDir = path.join(outUiDir, PREV_ASSETS_DIR);
  if (!generations.length) return 0;
  fs.mkdirSync(outPrevDir, { recursive: true });
  let copied = 0;
  const writtenGenerations = [];
  for (const gen of generations) {
    const written = [];
    for (const name of gen.files) {
      const src = sourceOf.get(name);
      if (!src) continue;
      try {
        fs.copyFileSync(src, path.join(outPrevDir, name));
        written.push(name);
        copied++;
      } catch {
        /* outgoing file vanished concurrently: skip it without failing the release */
      }
    }
    if (written.length) writtenGenerations.push({ files: written });
  }
  if (writtenGenerations.length) {
    fs.writeFileSync(path.join(outPrevDir, PREV_ASSETS_MANIFEST), JSON.stringify({ generations: writtenGenerations }));
  } else {
    rmrf(outPrevDir);
  }
  return copied;
}

/** An updater owns its unique backup until the new server answers. Manual builds keep it in staging. */
export function activate(root, stage, live, backup, freshDeps, packagesBackup) {
  const modules = path.join(root, 'node_modules');
  if (packagesBackup !== undefined && !/^dist\.tmp-packages-[a-f0-9]{32}$/.test(packagesBackup)) {
    throw new Failure('Неверное имя резервной папки пакетов');
  }
  const old = packagesBackup ? path.join(root, packagesBackup) : path.join(stage, 'previous');
  if (freshDeps) {
    if (isLink(modules)) throw new Failure('Папка node_modules ссылается на другую установку → собери в основной папке');
    swap(modules, path.join(stage, 'node_modules'), old);
  }
  try {
    swap(live, path.join(stage, 'dist'), backup);
  } catch (e) {
    if (freshDeps) {
      rename(modules, path.join(stage, 'node_modules'));
      if (fs.existsSync(old)) putBack(old, modules);
    }
    throw e;
  }
}

// ---------- main -------------------------------------------------------------------------------------------------

async function main() {
  step('Что поменялось');
  const p = plan();
  if (p.all) say(`выкладываю всё: прошлой выкладки нет (${CHECK ? 'проверка' : `коммит ${p.head.slice(0, 7)}`})`);
  else say(`изменённых файлов с прошлой выкладки (${p.base.slice(0, 7)}): ${p.files.length}`);
  if (!p.backend && !p.ui && !p.install) {
    say('выкладывать нечего: правки не задевают сборку и навыки');
    if (!CHECK && fs.existsSync(DIST)) fs.writeFileSync(MARK, `${p.head}\n`);
    if (FORCE_INSTALL && !CHECK) install();
    return;
  }

  step('Исходники');
  const full = p.all || p.backend;
  const stage = fs.mkdtempSync(path.join(ROOT, full ? 'dist.tmp-build-' : 'dist.tmp-ui-build-'));
  const out = path.join(stage, 'dist');
  let src;
  let activated = false;
  try {
    src = sourceCopy(p.head, ROOT, TAG, false);
    say(`собираю коммит ${p.head.slice(0, 7)} без местных правок`);
    step('Пакеты');
    const existingProblem = CI ? null : packagesProblem(src, ROOT);
    const freshDeps =
      CI ||
      (!CHECK &&
        p.deps &&
        (!fs.existsSync(path.join(ROOT, 'node_modules')) || (!!p.depsBase && dependenciesChanged(src, p.depsBase)) || !!existingProblem));
    if (freshDeps) {
      installLocked(src, stage);
      say('пакеты установлены во временную папку по package-lock.json (npm ci)');
    } else {
      // cli.ts reads ../package.json relative to the built dist/cli.js during the smoke test.
      fs.copyFileSync(path.join(src, 'package.json'), path.join(stage, 'package.json'), fs.constants.COPYFILE_EXCL);
    }
    const packages = freshDeps ? stage : ROOT;
    const broken = freshDeps ? packagesProblem(src, packages) : existingProblem;
    if (broken) throw new Failure(`пакеты не сходятся с package-lock.json (${broken}) → повтори сборку с --ci`);
    fs.symlinkSync(path.join(packages, 'node_modules'), path.join(src, 'node_modules'), 'junction');

    step(full ? 'Сборка' : 'Сборка интерфейса');
    if (full) {
      tool('node_modules/typescript/bin/tsc', ['-p', path.join(src, 'tsconfig.json'), '--outDir', out], src);
      buildUi(src, path.join(out, 'ui'));
      say('собраны CLI, обработчики, сервер и интерфейс');
    } else {
      buildUi(src, out);
      say('собран интерфейс');
    }

    step('Проверка сборки');
    checkUi(full ? path.join(out, 'ui') : out);
    if (full) await smoke(out, src);
    else say('интерфейс собран целиком: index.html и его файлы на месте');

    if (CHECK) {
      say(`проверка: ${full ? 'dist' : 'dist/ui'} не подменён, qed install ${p.install ? 'нужен' : 'не нужен'}, перезапуск сервера ${p.server ? 'нужен' : 'не нужен'}`);
      return;
    }

    step('Подмена сборки');
    // Carry replaced content-hashed UI chunks forward so already-open tabs keep loading lazy stages after swap.
    try {
      preservePrevUiAssets(path.join(DIST, 'ui'), full ? path.join(out, 'ui') : out);
    } catch (e) {
      say(`прежние чанки интерфейса не сохранены: ${e.message}`);
    }
    // update/run.ts looks up the two fixed names for its rollback. All other builds
    // carry the unique suffix of this attempt, even for repeated manual invocations.
    const prefix = full ? 'dist.tmp-old-' : 'dist.tmp-ui-old-';
    const backup = prefix + (TAG === 'update' ? 'update' : `${TAG}-${stage.slice(-6)}`);
    activate(ROOT, stage, full ? DIST : path.join(DIST, 'ui'), path.join(ROOT, backup), freshDeps,
      TAG === 'update' ? process.env.QED_RELEASE_PACKAGES_BACKUP : undefined);
    activated = true;
    fs.writeFileSync(MARK, `${p.head}\n`);
    prune(prefix, backup);
    say(`сборка установлена, папка прежней версии — ${backup}`);
  } finally {
    if (src && !dropSources(src)) say(`не удалось убрать копию исходников (${src})`);
    try {
      if (!activated && fs.existsSync(path.join(stage, 'previous'))) say(`прежние пакеты сохранены в ${stage}`);
      else rmrf(stage);
    } catch {
      say(`временная папка занята, удали её после перезапуска (${stage})`);
    }
  }

  if (p.install || FORCE_INSTALL) install();

  if (p.server) note('Перезапусти QED: менялся сервер — значок у часов → «Перезапустить сервер», сессии Claude работают дальше');
  else say('сервер перезапускать не нужно: обновлённое подхватится само (интерфейс — по F5)');
}

function install() {
  step('Установка');
  node('dist/cli.js', ['install'], { timeout: 180_000 });
  say('обработчики, навыки и QED.exe обновлены: qed install');
}

/** Run as a script (`node scripts/release.mjs`), not imported by a test: by real paths, any case of the drive letter. */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(path.resolve(process.argv[1]));
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMain()) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error(e instanceof Failure ? e.message : `ошибка выкладки: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
