/**
 * Standalone Antigravity PreToolUse command for home-root and OS-system write protection (T-376).
 * Intercepts file-writing tools (`write_file`, `write_to_file`, `edit_file`, `replace_file_content`,
 * `multi_replace_file_content`, `create_file`) and `run_command`, resolves the genuine user home directory
 * (even when `agy server run` isolates `USERPROFILE`/`HOME`), and blocks stray writes to `~` root,
 * new/nonexistent 1st-level folders in `~`, drive roots, and OS system folders when `protect_home_root` is enabled.
 *
 * Fail-open: any missing/invalid input or unexpected error writes `{}\n` and exits 0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHomeGuardContext,
  checkAgyToolWrite,
  isHomeGuardEnabled,
  realUserHome,
  type ResolveStorageOptions,
} from '../../shared/homeguard.js';
import { readSettings } from '../../shared/settings.js';

export interface AgyPathGuardOutput {
  decision?: 'allow' | 'deny';
  reason?: string;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Evaluates one Antigravity PreToolUse JSON payload and returns `{ decision: 'deny', reason }` or `{}`. */
export function evaluateAgyPathGuardHook(
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: ResolveStorageOptions & { checkRealpath?: boolean },
): AgyPathGuardOutput {
  if (env.QED_HOOK_SKIP === '1') return {};
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return {};
  }
  if (!isObj(payload) || !isObj(payload.toolCall)) return {};
  const name = typeof payload.toolCall.name === 'string' ? payload.toolCall.name.trim() : '';
  const args = isObj(payload.toolCall.args) ? payload.toolCall.args : null;
  if (!name || !args) return {};

  const platform = opts?.platform ?? process.platform;
  const home = opts?.home ?? realUserHome(env, platform);
  const qedHomeDir = opts?.qedHomeDir ?? (env.QED_HOME?.trim() ? path.resolve(env.QED_HOME.trim()) : path.join(home, '.qed'));
  const file = path.join(qedHomeDir, 'settings.json');
  const settings = readSettings(file);
  if (!isHomeGuardEnabled(settings, env)) return {};

  const cwd = (typeof payload.cwd === 'string' && payload.cwd.trim()) || env.QED_CWD?.trim() || env.QED_REPO?.trim() || undefined;
  const ctx = buildHomeGuardContext(settings, {
    ...opts,
    home,
    env,
    platform,
    qedHomeDir,
    ...(cwd ? { cwd } : {}),
  });
  const verdict = checkAgyToolWrite(name, args, ctx);
  if (verdict.allow) return {};
  return { decision: 'deny', reason: verdict.reason };
}

function isMainModule(metaUrl: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(metaUrl));
    const b = fs.realpathSync(path.resolve(argv1));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(fileURLToPath(metaUrl));
    const b = path.resolve(argv1);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
}

if (isMainModule(import.meta.url)) {
  let out: AgyPathGuardOutput = {};
  try {
    const input = fs.readFileSync(0, 'utf8');
    out = evaluateAgyPathGuardHook(input, process.env);
  } catch {
    out = {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
