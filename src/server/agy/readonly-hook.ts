/**
 * Standalone agy PreToolUse command (T-336, T-380). agy treats a nonzero exit, an empty reply or invalid JSON
 * as permission to proceed. Keep even the policy import inside the guard and write exactly one verdict.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DENY_REASON =
  'Разрешено только чтение. Используй read_file, grep_search или простую команду чтения без блоков { } и перенаправлений.';

export interface AgyReadOnlyHookOutput {
  decision: 'allow' | 'deny';
  reason?: string;
}

function payloadCwd(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const raw = (payload as Record<string, unknown>).cwd;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Resolves the workspace root for read-only scope checks (T-380):
 * trusted QED environment (`QED_CWD`, then `QED_REPO`) takes precedence over `payload.cwd`
 * (reported by `agy.exe` when the hook process's own `process.cwd()` differs from the workspace),
 * falling back to `process.cwd()` only when neither env nor payload specifies a folder.
 */
export function resolveReadOnlyHookCwd(
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
  processCwd: string = process.cwd(),
): string {
  return env.QED_CWD?.trim() || env.QED_REPO?.trim() || payloadCwd(payload) || processCwd;
}

/** Evaluates one Antigravity PreToolUse JSON payload in fail-closed read-only mode. */
export async function evaluateAgyReadOnlyHook(
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
  processCwd: string = process.cwd(),
): Promise<AgyReadOnlyHookOutput> {
  let allow = false;
  try {
    const { isReadOnlyAgyTool } = await import('../readonly-policy.js');
    const payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, '')) as unknown;
    const cwd = resolveReadOnlyHookCwd(payload, env, processCwd);
    const allowShell = env.QED_READ_AUTO_EXEC !== '0';
    allow = isReadOnlyAgyTool(payload, cwd, { allowShell });
  } catch {
    // Invalid input, a broken pipe or an unavailable policy must never grant access.
  }
  return allow ? { decision: 'allow' } : { decision: 'deny', reason: DENY_REASON };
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
  let out: AgyReadOnlyHookOutput = { decision: 'deny', reason: DENY_REASON };
  try {
    out = await evaluateAgyReadOnlyHook(fs.readFileSync(0, 'utf8'), process.env, process.cwd());
  } catch {
    // Fail closed even if reading stdin throws.
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
