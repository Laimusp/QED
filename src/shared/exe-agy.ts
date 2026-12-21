/** All Antigravity launches (sessions, background jobs and reviews) use the same installation. */
import fs from 'node:fs';
import path from 'node:path';
import { envValue, findInPath, nodeForShim, shimTarget } from './exe.js';

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Prefer the current variable over the older ACP one. If both are set, use the first existing file.
 * A broken explicit configuration must never silently start a different installation from PATH.
 * Windows: never auto-select a batch wrapper. ACP needs the process itself, including on Ctrl+C.
 * An empty cmd means unavailable. A bare fallback name would let spawn search relative PATH entries.
 */
export function agyBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
  const win = platform === 'win32';
  const candidates = ['QED_AGY_BIN', 'QED_AGY_ACP_BIN']
    .map((key) => envValue(env, key)?.trim().replace(/^"(.*)"$/, '$1'))
    .filter((file): file is string => !!file);
  if (candidates.length) {
    const file = candidates.find((candidate) => path.isAbsolute(candidate) && isFile(candidate)) ?? candidates[0];
    if (!path.isAbsolute(file)) return { cmd: '', pre: [], shell: false };
    if (/\.[cm]?js$/i.test(file)) return { cmd: process.execPath, pre: [file], shell: false };
    if (win && /\.(bat|cmd)$/i.test(file)) {
      const target = shimTarget(file);
      if (!target) return { cmd: file, pre: [], shell: true };
      return 'exe' in target ? { cmd: target.exe, pre: [], shell: false } : { cmd: nodeForShim(file, env), pre: [target.script], shell: false };
    }
    return { cmd: file, pre: [], shell: false };
  }
  const dir = envValue(env, 'LOCALAPPDATA');
  if (win && dir && path.isAbsolute(dir)) {
    const local = path.join(dir, 'agy', 'bin', 'agy.exe');
    if (isFile(local)) return { cmd: local, pre: [], shell: false };
  }
  const found = findInPath('agy', { env, ...(win ? { exts: ['.exe'] } : {}) });
  return { cmd: found ?? '', pre: [], shell: false };
}
