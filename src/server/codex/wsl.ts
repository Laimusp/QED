/**
 * Cached Windows WSL availability check for Codex sessions (T-410).
 * On Windows without any installed WSL distributions, Codex sessions receive a concise developer instruction
 * to run commands via PowerShell and avoid `shell="bash"` / `wsl`, preventing repeated shell launch failures.
 * Runs asynchronously once at server startup (cached for the server lifetime, skipped automatically in VITEST
 * unless invoked explicitly in unit tests).
 */
import { execFile } from 'node:child_process';

const WSL_CHECK_TIMEOUT_MS = 3_000;

export interface WslExecResult {
  code: number | null;
  stdout: Buffer | string;
}

export type WslRunner = () => Promise<WslExecResult>;

/**
 * Parses `wsl.exe --list --quiet` output (Windows commonly emits UTF-16LE with NUL bytes and BOM).
 * Returns `true` iff exit code is 0 and at least one non-empty distribution name line is present.
 */
export function parseWslListOutput(raw: Buffer | string, exitCode: number | null): boolean {
  if (exitCode !== 0) return false;
  let text: string;
  if (Buffer.isBuffer(raw)) {
    const hasNul = raw.includes(0);
    text = hasNul ? raw.toString('utf16le') : raw.toString('utf8');
  } else {
    text = raw.includes('\0') ? raw.replace(/\0/g, '') : raw;
  }
  const cleaned = text.replace(/^\uFEFF/, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, '').trim())
    .filter(Boolean);
  if (!lines.length) return false;
  // Guard against localized Windows status notices (1-line or multi-line) when no distro is installed
  if (
    lines.some((line) =>
      /windows subsystem for linux has no installed distributions|подсистема windows для linux не имеет установленных дистрибутивов/i.test(line),
    )
  ) {
    return false;
  }
  return true;
}

function defaultWslRunner(): Promise<WslExecResult> {
  return new Promise<WslExecResult>((resolve) => {
    try {
      execFile(
        'wsl.exe',
        ['--list', '--quiet'],
        { encoding: 'buffer', windowsHide: true, timeout: WSL_CHECK_TIMEOUT_MS, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (err) {
            const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? ((err as unknown as { code: number }).code)
              : null;
            resolve({ code: code ?? 1, stdout: stdout ?? Buffer.alloc(0) });
            return;
          }
          resolve({ code: 0, stdout: stdout ?? Buffer.alloc(0) });
        },
      );
    } catch {
      resolve({ code: 1, stdout: Buffer.alloc(0) });
    }
  });
}

/** Detects whether at least one WSL distribution is installed (always returns `true` on non-Windows platforms). */
export async function detectWslInstalled(opts: { platform?: NodeJS.Platform; run?: WslRunner } = {}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return true;
  const run = opts.run ?? defaultWslRunner;
  try {
    const res = await run();
    return parseWslListOutput(res.stdout, res.code);
  } catch {
    return false;
  }
}

let cachedHasWsl: boolean | null = null;
let pendingCheck: Promise<boolean> | null = null;

/** Starts the one-time async WSL availability probe at server startup (non-blocking, no-op outside win32 or in VITEST). */
export function warmupWslCheck(): void {
  if (process.platform !== 'win32' || process.env.VITEST) return;
  if (cachedHasWsl !== null || pendingCheck) return;
  pendingCheck = detectWslInstalled()
    .then((has) => {
      cachedHasWsl = has;
      return has;
    })
    .catch(() => {
      cachedHasWsl = false;
      return false;
    });
}

/** Ensures the cached WSL check has completed (reuses the startup probe or runs once on demand). */
export async function ensureWslChecked(opts: { platform?: NodeJS.Platform; run?: WslRunner } = {}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return true;
  if (!opts.run && process.env.VITEST && cachedHasWsl === null) return true;
  if (cachedHasWsl !== null && !opts.run) return cachedHasWsl;
  if (!pendingCheck || opts.run) {
    const p = detectWslInstalled({ platform, run: opts.run }).then((has) => {
      if (!opts.run) cachedHasWsl = has;
      return has;
    });
    if (!opts.run) pendingCheck = p;
    return p;
  }
  return pendingCheck;
}

/** Synchronous cached result: `true` only on Windows after the probe confirmed zero installed WSL distros. */
export function isWindowsWithoutWsl(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && cachedHasWsl === false;
}

/** Resets or primes the process-wide WSL cache (unit tests only). */
export function setWslCacheForTests(value: boolean | null): void {
  cachedHasWsl = value;
  pendingCheck = null;
}
