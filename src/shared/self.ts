/**
 * How to invoke the `qed` CLI itself from inside the tool (subprocess), in dev (tsx) and prod (dist).
 * Used by: core `new` → `qed link`, core `done` → `qed promote`, server → `qed start/done/…`,
 * skills `install` → absolute hook command for settings.json.
 */
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyBinary } from './exe-agy.js';
import { CMD_UNSAFE_RE, envValue, findInPath, nodeForShim, pathExts, shimTarget } from './exe.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** package root (…/qed), both from src/shared and dist/shared */
export const PACKAGE_ROOT = path.resolve(here, '..', '..');

/** [node, ...args] that runs the CLI; dist if built, else tsx on src. */
export function selfCommand(): string[] {
  const dist = path.join(PACKAGE_ROOT, 'dist', 'cli.js');
  if (fs.existsSync(dist)) return [process.execPath, dist];
  const tsx = path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return [process.execPath, tsx, path.join(PACKAGE_ROOT, 'src', 'cli.ts')];
}

/**
 * Claude Code runs command hooks through bash (Git Bash on Windows), where an unquoted `\`
 * is an escape character: on win32 use forward slashes (node accepts them) and double-quote
 * anything outside the safe set, escaping `"` `\` `$` and backticks.
 */
const SAFE_TOKEN_RE = /^[A-Za-z0-9_./:+=@%,-]+$/;
export function shellToken(s: string): string {
  const t = process.platform === 'win32' ? s.replace(/\\/g, '/') : s;
  return SAFE_TOKEN_RE.test(t) ? t : `"${t.replace(/(["\\$`])/g, '\\$1')}"`;
}

/** bash-safe command line for hooks in settings.json (absolute, PATH-independent). */
export function selfCommandLine(args: string[]): string {
  return [...selfCommand(), ...args].map(shellToken).join(' ');
}

export interface RunSelfResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `qed <args>` synchronously (utf8). Never throws on non-zero exit. */
export function runSelf(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {}): RunSelfResult {
  const [cmd, ...pre] = selfCommand();
  const o: SpawnSyncOptions = {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeoutMs ?? 120_000,
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
  };
  const r = spawnSync(cmd, [...pre, ...args], o);
  return { code: r.status ?? -1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

/**
 * How to start `claude` (T-185): env QED_CLAUDE_BIN (a .mjs/.js fake in tests), else `claude` from PATH only — never a
 * file of the working folder (`exe.ts`). Windows: `claude.exe` of any folder of PATH first; an npm `claude.cmd` is read
 * and its own program started directly — node with the script, or the program it wraps: through cmd.exe a task's title
 * or a chat's text with `&` ran as a command (N3). `viaCmd` — a shim of a kind QED does not know: only through
 * cmd.exe, with arguments it would act on refused ({@link cmdSafeArgs}). Not found — the bare name: spawn says ENOENT.
 */
export interface ClaudeCommand {
  cmd: string;
  pre: string[];
  viaCmd: boolean;
}

export function claudeCommand(env: NodeJS.ProcessEnv = process.env): ClaudeCommand {
  const bin = envValue(env, 'QED_CLAUDE_BIN');
  if (bin && /\.[cm]?js$/i.test(bin)) return { cmd: process.execPath, pre: [bin], viaCmd: false };
  if (bin) return shimOrProgram(bin, env);
  if (process.platform !== 'win32') return { cmd: findInPath('claude', { env }) ?? 'claude', pre: [], viaCmd: false };
  const exe = findInPath('claude', { env });
  if (exe) return { cmd: exe, pre: [], viaCmd: false };
  const shim = findInPath('claude', { env, exts: ['.cmd', '.bat'] });
  return shim ? shimOrProgram(shim, env) : { cmd: 'claude', pre: [], viaCmd: false };
}

function shimOrProgram(file: string, env: NodeJS.ProcessEnv): ClaudeCommand {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { cmd: file, pre: [], viaCmd: false };
  const t = shimTarget(file);
  if (!t) return { cmd: file, pre: [], viaCmd: true };
  return 'exe' in t ? { cmd: t.exe, pre: [], viaCmd: false } : { cmd: nodeForShim(file, env), pre: [t.script], viaCmd: false };
}

/** `"…"` with inner quotes escaped — survives cmd.exe → .cmd shim (%*) → node's argv parser. */
export function quoteWin(s: string): string {
  return `"${s.replace(/"/g, '\\"')}"`;
}

/**
 * Validates `cmd` and every argument against cmd.exe metacharacters (`CMD_UNSAFE_RE`) and builds a single quoted
 * command line for `shell: true` (T-279 H4). Throws if any argument could trigger command injection in cmd.exe.
 */
export function cmdSafeLine(cmd: string, args: readonly string[], program = cmd): string {
  for (const s of [cmd, ...args]) {
    if (CMD_UNSAFE_RE.test(s)) {
      throw new Error(`${program}: запуск через cmd.exe отклонён — в аргументе «${s.replace(/\s+/g, ' ').slice(0, 40)}» есть знаки, которые cmd.exe выполнит как команду`);
    }
  }
  return [cmd, ...args].map(quoteWin).join(' ');
}

/**
 * The arguments of a `claude` started through cmd.exe (`viaCmd`): the session's name (`-n`, a task's title) loses the
 * characters cmd.exe acts on — it is only a name; any other argument with them is refused: cmd.exe would run what
 * follows `&` as a command of its own.
 */
export function cmdSafeArgs(args: readonly string[]): string[] {
  return args.map((a, i) => {
    if (!CMD_UNSAFE_RE.test(a)) return a;
    if (args[i - 1] === '-n' || args[i - 1] === '--name') return a.replace(new RegExp(CMD_UNSAFE_RE.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
    throw new Error(`claude.cmd не узнан, и его пришлось бы запускать через cmd.exe, а в тексте «${a.replace(/\s+/g, ' ').slice(0, 40)}» есть знаки, которые cmd.exe выполнит как команду → поставь Claude Code установщиком с claude.ai`);
  });
}

/**
 * How to spawn `claude` with `args` outside a pty: the program and its arguments; `viaCmd` — one command line for
 * `shell: true`, its arguments checked by {@link cmdSafeArgs} (throws).
 */
export function claudeSpawn(args: readonly string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; shell: boolean } {
  const c = claudeCommand(env);
  if (!c.viaCmd) return { file: c.cmd, args: [...c.pre, ...args], shell: false };
  return { file: [c.cmd, ...cmdSafeArgs(args)].map(quoteWin).join(' '), args: [], shell: true };
}

/**
 * The programs of the second opinion (T-072). Antigravity uses the shared resolver (exe-agy.ts).
 * Codex: QED_CODEX_BIN or the full path from PATH. A batch wrapper runs through the shell:
 * the arguments must then be short ASCII, the long text goes through stdin or a file.
 * Claude (T-241) — `claudeCommand()` as everywhere else (env QED_CLAUDE_BIN); a shim QED does not know goes through the shell.
 */
export function helperCommand(id: 'codex' | 'antigravity' | 'claude', env: NodeJS.ProcessEnv = process.env): { cmd: string; pre: string[]; shell: boolean } {
  if (id === 'claude') {
    const c = claudeCommand(env);
    return { cmd: c.cmd, pre: c.pre, shell: c.viaCmd };
  }
  if (id === 'antigravity') return agyBinary(env);
  const bin = envValue(env, 'QED_CODEX_BIN');
  if (bin && /\.[cm]?js$/i.test(bin)) return { cmd: process.execPath, pre: [bin], shell: false };
  if (bin) return { cmd: bin, pre: [], shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin) };
  const name = 'codex';
  // the full path from PATH, in cmd.exe's order (PATHEXT): never a `codex.cmd` of the folder the review runs in (T-185)
  const file = findInPath(name, { env, ...(process.platform === 'win32' ? { exts: pathExts(env) } : {}) });
  if (!file) return { cmd: name, pre: [], shell: process.platform === 'win32' };
  return { cmd: file, pre: [], shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(file) };
}
