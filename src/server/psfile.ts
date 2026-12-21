/**
 * The PowerShell scripts of the server go by `-File`, not `-EncodedCommand` (T-208): with an encoded command spawn()
 * itself held the event loop — every terminal on every device — 0.2–2 s (measured 07.11.2026 on the owner's PC: a new
 * encoded command 206–2028 ms inside spawn(), the same script by `-File` 5 ms; the hourly check of the Antigravity login
 * was the server's ~2 s stall every hour in ~/.qed/diag.jsonl). The scripts are constant: each is written once per
 * content into `~/.qed/ps/<name>-<hash>.ps1` — a file of the user, as the rest of `~/.qed`; the values of a call go as
 * its arguments. A file that cannot be written (a read-only home) — the encoded command, as before.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from '../shared/settings.js';

/** What every server PowerShell starts with. */
export const PS_FLAGS: readonly string[] = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

/** `~/.qed/ps` (env QED_HOME moves it with the rest). */
export function psDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'ps');
}

/** `<dir>/<name>-<16 hex of sha256>.ps1`: another content — another file, never one a running PowerShell reads. */
export function psFilePath(name: string, script: string, dir: string = psDir()): string {
  return path.join(dir, `${name}-${crypto.createHash('sha256').update(script).digest('hex').slice(0, 16)}.ps1`);
}

/**
 * The file of `script` (ASCII), written when it is missing or not the same; null — it cannot be (then the caller goes
 * by the encoded command). Never throws; nothing in it waits for the disk synchronously.
 */
export async function psScriptFile(name: string, script: string, dir: string = psDir()): Promise<string | null> {
  const file = psFilePath(name, script, dir);
  const same = async (): Promise<boolean> => (await fs.promises.readFile(file, 'utf8').catch(() => null)) === script;
  try {
    if (await same()) return file;
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    await fs.promises.writeFile(tmp, script, 'utf8');
    try {
      await fs.promises.rename(tmp, file);
    } catch (e) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      // another server wrote the same file a moment ago (Windows refuses a rename over a file held open)
      if (!(await same())) throw e;
    }
    return file;
  } catch {
    return null;
  }
}

/**
 * The arguments of powershell.exe for `script`: `-File <file> <args…>` (the script takes them with its `param()`), or —
 * no file — `-EncodedCommand` of `encoded()`, the script with its values written into it.
 */
export async function psArgs(name: string, script: string, args: readonly string[], encoded: () => string, dir?: string, flags: readonly string[] = PS_FLAGS): Promise<string[]> {
  const file = await psScriptFile(name, script, dir);
  if (file) return [...flags, '-File', file, ...args];
  return [...flags, '-EncodedCommand', Buffer.from(encoded(), 'utf16le').toString('base64')];
}
