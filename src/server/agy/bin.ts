/** Session launches use the same Antigravity installation as the helper checks and background jobs. */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { agyBinary } from '../../shared/exe-agy.js';

export interface AgyCommand {
  file: string;
  /** arguments before agy's own (the script of a `.mjs` fake) */
  pre: string[];
  /** Script used by tests instead of a native installation. */
  fake: boolean;
}

/** Before 1.6 a conversation has to be handed off. Never probe by starting a second daemon. */
const versions = new Map<string, { stamp: number; result: Promise<boolean> }>();
export async function supportsSharedServer(cmd: AgyCommand, log?: (line: string) => void): Promise<boolean> {
  if (cmd.fake) return false;
  const key = JSON.stringify([cmd.file, ...cmd.pre]);
  try {
    if (!path.isAbsolute(cmd.file)) return await probeVersion(cmd);
    const stamp = fs.statSync(cmd.file).mtimeMs;
    const cached = versions.get(key);
    if (cached?.stamp === stamp) return await cached.result;
    const result = probeVersion(cmd);
    versions.set(key, { stamp, result });
    return await result;
  } catch (e) {
    versions.delete(key);
    log?.(`Не узнал версию Antigravity → запускаю прежним способом: ${(e as Error).message}`);
    return false;
  }
}

async function probeVersion(cmd: AgyCommand): Promise<boolean> {
  const { stdout } = await promisify(execFile)(cmd.file, [...cmd.pre, '--version'], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  const m = /\b[vV]?(\d+)\.(\d+)\./.exec(stdout);
  return !!m && (+m[1] > 1 || (+m[1] === 1 && +m[2] >= 6));
}

export function agyCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgyCommand {
  const { cmd, pre, shell } = agyBinary(env, platform);
  // An unsupported wrapper must not break discovery of the other agents on the board.
  return { file: shell ? '' : cmd, pre, fake: pre.length > 0 };
}
