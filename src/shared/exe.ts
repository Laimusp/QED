/**
 * Programs QED starts by name (git, claude, codex, agy, node) come from PATH only, never from the working folder
 * (T-185, N1). Windows looks for a bare program name in the working folder first — Node's spawn (libuv) in the folder
 * of the call, cmd.exe (`shell: true`) in its own: a `git.exe` or `codex.cmd` in a cloned project ran instead of the
 * real one as soon as the board opened that folder (checked on Node 24.21, 04.11.2026). Two locks:
 * - `NoDefaultCurrentDirectoryInExePath=1` in QED's own environment, set when this module loads: libuv and cmd.exe skip
 *   the working folder. libuv reads it from QED's own environment (the variable in a child's `env` does nothing for
 *   that spawn), cmd.exe from its own, which it inherits — so it is set here, on the process, not per call;
 * - the full path from PATH ({@link programPath}): absolute folders of PATH only — an empty or relative entry is the
 *   working folder again.
 */
import fs from 'node:fs';
import path from 'node:path';

if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

/** What Windows starts without a shell: libuv runs only these by a bare name. */
export const DIRECT_EXTS: readonly string[] = ['.com', '.exe'];

/** A variable of `env` by its name, any case on Windows (a copied `process.env` keeps `Path`). */
export function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  if (process.platform !== 'win32') return undefined;
  const k = Object.keys(env).find((x) => x.toUpperCase() === key.toUpperCase());
  return k === undefined ? undefined : env[k];
}

/** PATHEXT in its order, lower case (`.com .exe .bat .cmd` when unset): what cmd.exe tries for a bare name. */
export function pathExts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD';
  const out = raw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^\.[a-z0-9]+$/.test(e));
  return out.length ? [...new Set(out)] : ['.com', '.exe', '.bat', '.cmd'];
}

/** The absolute folders of PATH, in order; an empty or relative entry (the working folder) is left out. */
export function pathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return (envValue(env, 'PATH') ?? '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && path.isAbsolute(d));
}

function runnable(file: string): boolean {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    return process.platform === 'win32' || (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

const found = new Map<string, string>();

/**
 * The full path of the program `name` in the absolute folders of PATH, folder by folder and in each — by `exts` in
 * their order (Windows: `.com .exe` — what spawn runs without a shell; a name with an extension — only itself; POSIX —
 * the name, executable). null — not found, or `name` is a path. Remembered per name and PATH while the file is there.
 */
export function findInPath(name: string, o: { env?: NodeJS.ProcessEnv; exts?: readonly string[] } = {}): string | null {
  if (!name || /[\\/]/.test(name)) return null;
  const env = o.env ?? process.env;
  const win = process.platform === 'win32';
  const exts = !win ? [''] : path.extname(name) && pathExts(env).includes(path.extname(name).toLowerCase()) ? [''] : (o.exts ?? DIRECT_EXTS);
  const key = `${name}\0${exts.join(';')}\0${envValue(env, 'PATH') ?? ''}`;
  const known = found.get(key);
  if (known && runnable(known)) return known;
  for (const dir of pathDirs(env)) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      if (!runnable(file)) continue;
      found.set(key, file);
      return file;
    }
  }
  found.delete(key);
  return null;
}

/**
 * What to spawn for the program `name`: its full path from PATH, else the bare name — spawn then fails as before
 * (ENOENT, «программа не найдена»), and with the variable above never runs a file of the working folder.
 */
export function programPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return findInPath(name, { env }) ?? name;
}

/**
 * The program an npm-style `.cmd` shim runs (`"%dp0%\node_modules\…\cli.js" %*`, pnpm's `"%~dp0\…"`): a script for node,
 * or a program of its own; null — a shim of another kind (a person's own `.bat`), or the file is not there. Started
 * directly, the arguments never pass through cmd.exe, which acts on `& | < > ^ %` in them — even inside quotes, and
 * once more in the shim's `%*` (T-185, N3: a task's title went into the session's name on that line).
 */
export function shimTarget(shim: string): { script: string } | { exe: string } | null {
  let text: string;
  try {
    if (fs.statSync(shim).size > 64 * 1024) return null;
    text = fs.readFileSync(shim, 'utf8');
  } catch {
    return null;
  }
  const re = /"%~?dp0%?\\([^"%]+?\.(js|cjs|mjs|exe))"\s+%\*/gi;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return null;
  const file = path.resolve(path.dirname(shim), last[1]);
  if (!runnable(file)) return null;
  return last[2].toLowerCase() === 'exe' ? { exe: file } : { script: file };
}

/** node for a shim's script: the shim's own `node.exe` next to it (as the shim takes it), else node from PATH, else this one. */
export function nodeForShim(shim: string, env: NodeJS.ProcessEnv = process.env): string {
  const own = path.join(path.dirname(shim), 'node.exe');
  return runnable(own) ? own : (findInPath('node', { env }) ?? process.execPath);
}

/**
 * Characters cmd.exe acts on in a command line — and again in a `.cmd` shim's `%*`: quotes do not stop `%`, and a
 * quote inside an argument turns its quoting off. An argument with one of them never goes through cmd.exe.
 */
export const CMD_UNSAFE_RE = /[%&|<>^!()\r\n]/;
