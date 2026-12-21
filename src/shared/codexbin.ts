/**
 * How QED starts Codex outside a pty (T-243): the one-answer runs of `qed link` and `qed chat-notes` and the recovery of
 * a session on Codex (src/context/codex.ts), next to the server's own launches (src/server/codex/bin.ts — the pty of a
 * session). The program comes from `helperCommand('codex')` (env QED_CODEX_BIN — a .mjs fake in tests —, else `codex`
 * by its full path from PATH). npm's `codex.cmd` on Windows wraps `node <its codex.js>`, and that script starts the
 * native `codex.exe` of the platform package: a synchronous run with a time limit kills only the process it started, so
 * the native program is started itself when it is found — killed at the limit, it leaves nothing running behind.
 */
import fs from 'node:fs';
import path from 'node:path';
import { codexHome } from './journal.js';
import { helperCommand } from './self.js';

/** `codex.js` of the npm package next to a `codex.cmd` shim (`<npm>/codex.cmd` → `<npm>/node_modules/@openai/codex/bin/codex.js`). */
export function shimScript(cmd: string): string | null {
  if (!/\.(cmd|bat|ps1)$/i.test(cmd) && path.extname(cmd) !== '') return null;
  const js = path.join(path.dirname(cmd), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return isFile(js) ? js : null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** npm's link on Linux and macOS: `codex` of the prefix's bin is a symlink to the package's `bin/codex.js`. */
function linkedScript(cmd: string): string | null {
  try {
    const real = fs.realpathSync(cmd);
    return path.basename(real).toLowerCase() === 'codex.js' && isFile(real) ? real : null;
  } catch {
    return null;
  }
}

/** The Rust target of this machine as the npm package names its folders; null — one it does not ship. */
function targetTriple(): string | null {
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : null;
  if (!arch) return null;
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  if (process.platform === 'linux') return `${arch}-unknown-linux-musl`;
  return null;
}

/**
 * The native program `codex.js` starts (codex-cli 0.170, its `findCodexExecutable`): `vendor/<triple>/bin/codex[.exe]` of
 * the platform package `@openai/codex-<platform>-<arch>` under the package, else of the package itself; null — not found.
 */
export function nativeCodex(js: string): string | null {
  const triple = targetTriple();
  if (!triple) return null;
  const pkg = path.dirname(path.dirname(js));
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const plat = `codex-${process.platform}-${process.arch}`;
  for (const vendor of [path.join(pkg, 'node_modules', '@openai', plat, 'vendor'), path.join(path.dirname(pkg), plat, 'vendor'), path.join(pkg, 'vendor')]) {
    const file = path.join(vendor, triple, 'bin', exe);
    if (isFile(file)) return file;
  }
  return null;
}

export interface CodexProgram {
  file: string;
  /** arguments before Codex's own (the script of `node <codex.js>`, a fake) */
  pre: string[];
  /** a `.cmd`/`.bat` QED could not see through: spawned through the shell, arguments short ASCII */
  shell: boolean;
  /** what `codex.js` puts into the environment of the native program it starts (its update hints read it) */
  env: Record<string, string>;
}

/** The program of a synchronous Codex run: the native one behind npm's wrapper when found, else as `helperCommand` gives it. */
export function codexProgram(env: NodeJS.ProcessEnv = process.env): CodexProgram {
  const { cmd, pre, shell } = helperCommand('codex', env);
  if (pre.length) return { file: cmd, pre, shell: false, env: {} };
  const js = path.isAbsolute(cmd) ? (shimScript(cmd) ?? linkedScript(cmd)) : null;
  if (!js) return { file: cmd, pre: [], shell, env: {} };
  const native = nativeCodex(js);
  if (native) return { file: native, pre: [], shell: false, env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: path.dirname(path.dirname(js)) } };
  return { file: process.execPath, pre: [js], shell: false, env: {} };
}

const MCP_HEADER_RE = /^[ \t]*\[mcp_servers\.(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))(?:\.[^\]\r\n]*)?\][ \t]*(?:#.*)?$/gm;

/**
 * The MCP servers of Codex's `config.toml` (`[mcp_servers.<name>]` and its sub-tables): a one-answer run switches each
 * off (`-c mcp_servers.<name>.enabled=false`) — they would start with it and wait on their start. Names a `-c` key cannot
 * carry are left out; a file missing or unreadable — none.
 */
export function codexMcpNames(env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(codexHome(env), 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const m of text.matchAll(MCP_HEADER_RE)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name && /^[A-Za-z0-9_-]+$/.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}
