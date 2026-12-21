/**
 * core: do the packages a project's merge checks take from the main checkout match its lockfile (T-162)?
 *
 * The checks run in a temporary copy with `node_modules` of the main checkout linked into it (`merge.link`). A folder
 * half-erased there — a worktree removal that went through a link (T-159), an `npm install` cut short, a session's
 * `npm install <pkg>` through its own link — made a task's merge «не прошло проверку» (`TS2307: Cannot find module`)
 * for nothing the task did. So the packages are compared with `package-lock.json` before the checks: each package the
 * lockfile installs on this machine has its folder with a `package.json` of the locked version. Broken → the branch
 * waits, and the person is told to reinstall the packages; the task is not blamed.
 */
import fs from 'node:fs';
import path from 'node:path';

/** How many broken packages a message names. */
const NAMED = 3;

interface LockEntry {
  version?: unknown;
  link?: unknown;
  optional?: unknown;
  devOptional?: unknown;
  peer?: unknown;
  extraneous?: unknown;
  inBundle?: unknown;
  os?: unknown;
  cpu?: unknown;
}

/** `os`/`cpu` of a lockfile entry: [] — any; `!x` — all but x. */
function fits(list: unknown, here: string): boolean {
  if (!Array.isArray(list) || !list.length) return true;
  const names = list.filter((x): x is string => typeof x === 'string');
  const not = names.filter((n) => n.startsWith('!')).map((n) => n.slice(1));
  const only = names.filter((n) => !n.startsWith('!'));
  if (not.includes(here)) return false;
  return !only.length || only.includes(here);
}

function installedVersion(dir: string): string | null | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
  } catch {
    return undefined; // not there
  }
  try {
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null; // there, but unreadable: broken all the same
  }
}

/**
 * The packages of the folder `dir` (holding `package-lock.json` and `node_modules`) against the lockfile: what is
 * missing or of another version, one line; null — they match, or there is nothing to compare with (no lockfile, an
 * old lockfile without `packages`).
 */
export function packagesProblem(dir: string): string | null {
  let lock: unknown;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  } catch {
    return null;
  }
  const packages = lock && typeof lock === 'object' ? (lock as { packages?: unknown }).packages : null;
  if (!packages || typeof packages !== 'object') return null;
  const entries = Object.entries(packages as Record<string, unknown>).filter(([key, e]) => key.startsWith('node_modules/') && e && typeof e === 'object');
  if (!entries.length) return null;
  if (!fs.existsSync(path.join(dir, 'node_modules'))) return 'нет папки node_modules';
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const [key, raw] of entries) {
    const e = raw as LockEntry;
    // a workspace link, a package npm itself keeps out, or one for another system: nothing to find here
    if (e.link || e.extraneous || e.inBundle || !fits(e.os, process.platform) || !fits(e.cpu, process.arch)) continue;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const have = installedVersion(path.join(dir, ...key.split('/')));
    if (have === undefined) {
      // optional ones may be left out by npm (a failed build, another system)
      if (!e.optional && !e.devOptional && !e.peer) missing.push(name);
      continue;
    }
    if (have === null) wrong.push(`${name} (package.json не читается)`);
    else if (typeof e.version === 'string' && e.version && have !== e.version) wrong.push(`${name} ${have} вместо ${e.version}`);
  }
  if (!missing.length && !wrong.length) return null;
  const named = (list: string[]) => `${list.slice(0, NAMED).join(', ')}${list.length > NAMED ? ` и ещё ${list.length - NAMED}` : ''}`;
  const parts = [...(missing.length ? [`нет ${named(missing)}`] : []), ...(wrong.length ? [`не той версии ${named(wrong)}`] : [])];
  return parts.join('; ');
}

/**
 * The packages the merge checks link from the main checkout (`merge.link` entries named `node_modules`) against their
 * lockfiles: what is wrong, as the person reads it, with what to do; null — fine, or nothing such is linked.
 */
export function linkedPackagesProblem(mainRoot: string, link: string[]): string | null {
  for (const l of link) {
    const parts = l.split('/').filter(Boolean);
    if (parts[parts.length - 1] !== 'node_modules') continue;
    const dir = path.join(mainRoot, ...parts.slice(0, -1));
    const p = packagesProblem(dir);
    if (p) return `пакеты основной папки не сходятся с package-lock.json (${p}) — это не ошибка задачи: нужен npm ci в ${dir}`;
  }
  return null;
}
