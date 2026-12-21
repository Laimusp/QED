/**
 * How the server starts Codex for a board's session (T-229): the program of `helperCommand('codex')` (env QED_CODEX_BIN,
 * else `codex` on PATH). npm's `codex.cmd` on Windows is run as `node <its codex.js>`: through `cmd /c` a Ctrl+C in
 * the terminal would ask «Terminate batch job (Y/N)?» over Codex's screen, and the arguments would pass cmd's quoting.
 */
import path from 'node:path';
import { shimScript } from '../../shared/codexbin.js';
import { helperCommand } from '../../shared/self.js';

export interface CodexCommand {
  file: string;
  /** arguments before Codex's own (the script of `node <codex.js>`) */
  pre: string[];
  /** a `.cmd`/`.bat` left as it is: spawned through the shell */
  shell: boolean;
}

/** `codex.js` of the npm package next to a `codex.cmd` shim — shared with the synchronous runs (T-243). */
export { shimScript };

export function codexCommand(env: NodeJS.ProcessEnv = process.env): CodexCommand {
  const { cmd, pre, shell } = helperCommand('codex', env);
  if (pre.length) return { file: cmd, pre, shell: false };
  if (shell || process.platform === 'win32') {
    const js = path.isAbsolute(cmd) ? shimScript(cmd) : null;
    if (js) return { file: process.execPath, pre: [js], shell: false };
  }
  return { file: cmd, pre: [], shell };
}
