/**
 * The QED folder as git sees it, for the update (T-184): can it go fast-forward to the release's tag, does the release
 * ask a newer Node.js, does it bring another node-pty or terminal holder (the sessions of Claude would close then).
 * Used by the server (the hint under the button, the check of the click) and by the update's own process (once more
 * right before the fast-forward). git is looked for on PATH only, never in the QED folder (T-128: a `git.exe` lying in
 * the folder a program starts in runs instead of the real one), and never asks for a login.
 * Imports nothing that loads node-pty: the update's own process must hold no file of it (npm replaces it).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validUpdateSource } from '../../shared/settings.js';
import fs from 'node:fs';
import path from 'node:path';
import { nodeFits, nodeNeeded, tagVersion } from './version.js';

export interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}
export type Git = (args: string[], o?: { timeoutMs?: number }) => Promise<GitRun>;

export const GIT_TIMEOUT_MS = 60_000;
/** `git fetch` of a tag: a slow connection gets its time */
export const FETCH_TIMEOUT_MS = 180_000;

/**
 * The full path of a program on PATH (`git` → `C:\Program Files\Git\cmd\git.exe`): only absolute folders of PATH, by
 * PATHEXT on Windows — the current folder never counts. null — none.
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathVar = env.PATH ?? env.Path ?? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const win = process.platform === 'win32';
  const exts = win ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const own = win && /\.[a-z0-9]+$/i.test(name) ? [''] : exts;
  for (const raw of pathVar.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of own) {
      const file = path.join(dir, `${name}${ext.toLowerCase()}`);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/** git of `root`: by its full path, no login windows, plain English-free output of porcelain commands. */
export function gitIn(root: string, gitPath: string | null = findOnPath('git')): Git {
  return (args, o = {}) =>
    new Promise((resolve) => {
      if (!gitPath) {
        resolve({ code: -1, stdout: '', stderr: 'git не найден' });
        return;
      }
      let child;
      try {
        child = spawn(gitPath, args, {
          cwd: root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', LC_ALL: 'C', NoDefaultCurrentDirectoryInExePath: '1' },
        });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: (e as Error).message });
        return;
      }
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let done = false;
      const finish = (code: number, why = '') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: `${Buffer.concat(err).toString('utf8')}${why}` });
      };
      const ms = o.timeoutMs ?? GIT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        child.kill();
        finish(-1, `git ${args[0]}: нет ответа за ${Math.round(ms / 1000)} с`);
      }, ms);
      child.stdout.on('data', (b: Buffer) => out.push(b));
      child.stderr.on('data', (b: Buffer) => err.push(b));
      child.on('error', (e) => finish(-1, e.message));
      child.on('close', (code) => finish(code ?? -1));
    });
}

/** The first line git said, for a person: its `fatal: ` / `error: ` prefix gone. */
export function gitWhy(r: GitRun): string {
  const line = `${r.stderr}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return (line ?? `код ${r.code}`).replace(/^(?:fatal|error):\s*/i, '');
}

/** A separate ref per source: a local tag or a tag of another fork must never stand in for the release. */
function releaseRef(tag: string, source?: string): string {
  const key = createHash('sha256').update(source ?? 'origin').digest('hex');
  return `refs/qed/updates/${key}/${tag}`;
}

export async function fetchTag(git: Git, tag: string, source?: string): Promise<string | null> {
  if (!tagVersion(tag) || (source !== undefined && !validUpdateSource(source))) return 'Неверный источник или номер выпуска';
  const remote = source ? `https://github.com/${source}.git` : 'origin';
  const ref = `refs/tags/${tag}:${releaseRef(tag, source)}`;
  const r = await git(['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote, ref], { timeoutMs: FETCH_TIMEOUT_MS });
  return r.code === 0 ? null : gitWhy(r);
}

export async function tagCommit(git: Git, tag: string, source?: string): Promise<string> {
  const r = await git(['rev-parse', '--verify', '--quiet', releaseRef(tag, source) + '^{commit}']);
  return r.code === 0 ? r.stdout.trim() : '';
}

/** Paths of changed files (tracked and untracked): what a fast-forward would refuse or erase. */
export function parseStatus(z: string): string[] {
  const out: string[] = [];
  const parts = z.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    out.push(e.slice(3));
    // a rename or a copy: its old path comes as the next entry
    if (e[0] === 'R' || e[0] === 'C') i++;
  }
  return out;
}

export interface Inspection {
  /** why the update cannot go — a line each, «what is wrong → what to do»; [] — it can */
  blocked: string[];
  /** HEAD of the QED folder now; '' — git did not say */
  head: string;
  /** the commit of the release's tag; '' — the tag is not in the folder yet (`fetchTag` first) */
  target: string;
  /** the release brings another node-pty: its file is held by the running server and the holder — a full stop first */
  nodePty: boolean;
  /** the release changes package-lock.json outside root version fields */
  deps: boolean;
  /** the release requires a full stop before building: another node-pty, or on Windows any dependency change */
  fullStop: boolean;
  /** the release's terminal holder speaks another protocol: the new server replaces the holder with its sessions */
  protocol: boolean;
}

/** At most this many changed files are named in the refusal. */
const NAMED_FILES = 3;

/** Treat even a lone modified lockfile as a local edit. Git cannot tell who changed it. */
export async function localChanges(git: Git): Promise<string | null> {
  const st = await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']);
  if (st.code !== 0) return `git не читает папку QED: ${gitWhy(st)} → открой журнал сервера`;
  const changed = parseStatus(st.stdout);
  if (!changed.length) return null;
  const named = changed.slice(0, NAMED_FILES).join(', ');
  const more = changed.length > NAMED_FILES ? ` и ещё ${changed.length - NAMED_FILES}` : '';
  return `В папке QED изменены файлы: ${named}${more} → сохрани правки отдельно или обнови вручную`;
}

/** What `inspect` compares the release with: the running Node.js, holder protocol, and platform. */
export interface Running {
  /** `process.versions.node` */
  node: string;
  /** PTY_HOST_PROTOCOL of the running server (ptyhost.ts) */
  protocol: number;
  /** `process.platform` (default — this process's platform) */
  platform?: NodeJS.Platform;
}

/**
 * Can the QED folder `root` go to the release `version` (tag `tag`)? Reads only: git status, the tag's package.json,
 * package-lock.json and src/server/ptyhost.ts.
 */
export async function inspect(root: string, git: Git, release: { tag: string; version: string }, running: Running, source?: string): Promise<Inspection> {
  const node = running.node;
  const platform = running.platform ?? process.platform;
  const out: Inspection = { blocked: [], head: '', target: '', nodePty: false, deps: false, fullStop: false, protocol: false };
  if (!fs.existsSync(path.join(root, '.git'))) {
    out.blocked.push('Папка QED — не копия git → поставь QED заново по README: кнопка обновляет только копию git');
    return out;
  }
  const head = await git(['rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0) {
    out.blocked.push(head.stderr.includes('git не найден') ? 'git не найден → поставь git с git-scm.com и нажми ещё раз' : `git не читает папку QED: ${gitWhy(head)} → открой журнал сервера`);
    return out;
  }
  out.head = head.stdout.trim();

  const why = await localChanges(git);
  if (why) out.blocked.push(why);

  out.target = await tagCommit(git, release.tag, source);
  if (!out.target) return out;
  if (out.target !== out.head) {
    const anc = await git(['merge-base', '--is-ancestor', 'HEAD', out.target]);
    if (anc.code === 1) out.blocked.push(`В папке QED есть свои коммиты, которых нет в версии ${release.version} → обнови её вручную: кнопка ставит только чистую копию`);
    else if (anc.code !== 0) out.blocked.push(`git не сравнил папку QED с версией ${release.version}: ${gitWhy(anc)} → открой журнал сервера`);
  }

  const pkg = json(await show(git, out.target, 'package.json'));
  const engines = pkg?.engines && typeof pkg.engines === 'object' ? (pkg.engines as Record<string, unknown>).node : undefined;
  const range = typeof engines === 'string' ? engines : undefined;
  if (!nodeFits(range, node)) {
    const need = nodeNeeded(range);
    out.blocked.push(`Версии ${release.version} нужен Node.js ${need ? `${need} или новее` : range}, у тебя ${node} → поставь новый Node.js с nodejs.org и перезапусти QED`);
  }

  const targetLockText = await show(git, out.target, 'package-lock.json');
  const baseCommit = await releaseBase(root, git, out.head);
  const baseLockText = baseCommit === out.target ? targetLockText : await show(git, baseCommit, 'package-lock.json');
  out.nodePty = ptyChanged(root, pkg, json(targetLockText));
  out.deps = baseCommit !== out.target && lockDepsChanged(baseLockText, targetLockText);
  out.fullStop = out.nodePty || (platform === 'win32' && out.deps);
  const host = await show(git, out.target, 'src/server/ptyhost.ts');
  const proto = host === null ? null : /PTY_HOST_PROTOCOL\s*=\s*(\d+)/.exec(host);
  out.protocol = !!proto && Number(proto[1]) !== running.protocol;
  return out;
}

/** Base commit `scripts/release.mjs` compares dependencies against: `dist/.release-commit` when valid, else HEAD. */
async function releaseBase(root: string, git: Git, head: string): Promise<string> {
  let mark = '';
  try {
    mark = fs.readFileSync(path.join(root, 'dist', '.release-commit'), 'utf8').trim();
  } catch {
    return head;
  }
  if (!/^[0-9a-f]{4,64}$/i.test(mark) || mark === head) return head;
  const ok = await git(['cat-file', '-e', `${mark}^{commit}`]);
  return ok.code === 0 ? mark : head;
}

/**
 * Whether two package-lock.json snapshots differ outside root version fields — consistent with `dependenciesChanged`
 * in `scripts/release.mjs`. On Windows any dependency change causes `release.mjs` to swap `node_modules` as a whole.
 */
export function lockDepsChanged(fromText: string | null, toText: string | null): boolean {
  if (fromText === null && toText === null) return false;
  if (fromText === null || toText === null) return true;
  const graph = (text: string): string => {
    const lock = JSON.parse(text) as Record<string, unknown>;
    if (!lock || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('invalid lockfile');
    delete lock.version;
    const packages = lock.packages;
    if (packages && typeof packages === 'object' && !Array.isArray(packages)) {
      const rootPkg = (packages as Record<string, unknown>)[''];
      if (rootPkg && typeof rootPkg === 'object' && !Array.isArray(rootPkg)) delete (rootPkg as Record<string, unknown>).version;
    }
    return JSON.stringify(lock);
  };
  try {
    return graph(fromText) !== graph(toText);
  } catch {
    return true;
  }
}

/** A file of a commit; null — none there. */
async function show(git: Git, commit: string, file: string): Promise<string | null> {
  const r = await git(['show', `${commit}:${file}`]);
  return r.code === 0 ? r.stdout : null;
}

function json(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Does the release bring a node-pty of another version than the one installed in the QED folder? Its native file is
 * loaded by the running server and the terminal holder: npm cannot replace it while they live. Packages named
 * `*node-pty*` in the release's dependencies, their versions in its package-lock.json, against node_modules.
 */
export function ptyChanged(root: string, pkg: Record<string, unknown> | null, lock: Record<string, unknown> | null): boolean {
  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies as object) : [];
  const packages = lock?.packages && typeof lock.packages === 'object' ? (lock.packages as Record<string, { version?: unknown }>) : {};
  for (const name of deps.filter((d) => /(^|\/)node-pty$/.test(d))) {
    const want = packages[`node_modules/${name}`]?.version;
    if (typeof want !== 'string') continue;
    let have: unknown = null;
    try {
      have = (JSON.parse(fs.readFileSync(path.join(root, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')) as { version?: unknown }).version;
    } catch {
      continue; // not installed: npm puts it in, nothing holds it
    }
    if (have !== want) return true;
  }
  return false;
}
