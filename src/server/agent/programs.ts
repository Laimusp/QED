/** Interactive launchers can differ from those of the second opinion (in particular agy acp on Windows).
 * Inspect the same executable and script the session will run, without starting it or checking a login. */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind } from '../../shared/api.js';
import { findInPath, pathExts } from '../../shared/exe.js';
import { claudeCommand } from '../../shared/self.js';
import { agyCommand } from '../agy/bin.js';
import { codexCommand } from '../codex/bin.js';

const programs: Record<AgentKind, () => { file: string; pre: string[] }> = {
  claude: () => {
    if (process.env.QED_PTY_CMD) return { file: process.env.QED_PTY_CMD, pre: [] };
    const { cmd, pre } = claudeCommand();
    return { file: cmd, pre };
  },
  codex: codexCommand,
  antigravity: agyCommand,
};

export function sessionProgramInstalled(agent: AgentKind): boolean {
  const { file, pre } = programs[agent]();
  const executable = path.isAbsolute(file) ? file : findInPath(file, { exts: pathExts() });
  if (!executable) return false;
  try {
    fs.accessSync(executable, fs.constants.X_OK);
    return fs.statSync(executable).isFile() && (!pre.length || fs.statSync(pre[0]).isFile());
  } catch {
    return false;
  }
}
