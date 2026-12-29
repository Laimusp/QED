/**
 * Cross-platform OS Keyring vault for official harness accounts (T-418).
 *
 * Independent from `src/server/providers/keys.ts` (separate parallel task T-417) so both subsystems stay cleanly
 * decoupled. Manages:
 * - Antigravity's OS keyring slot (`gemini:antigravity`) and QED's vault slots (`qed:account:antigravity:<id>`)
 *   plus the crash-recovery slot (`qed:account:antigravity:__backup__`).
 * - Direct secret accounts (`qed:account:claude:<id>:oauth_token`, `qed:account:claude:<id>:api_key`,
 *   `qed:account:antigravity:<id>:api_key`).
 *
 * Security invariants:
 * - Secrets travel to PowerShell/macOS `security` ONLY via stdin (base64 on Windows), NEVER on command lines.
 * - Error messages NEVER quote stdout or secret contents.
 * - Tests and non-Windows fallback (`QED_KEYSTORE=file`) use `<QED_HOME>/account-secrets.json` with mode `0o600`.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { accountSecretsPath } from '../../shared/accounts.js';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { parseExpiry } from '../helpers/agy.js';
import { killChild } from '../proc.js';
import { psArgs } from '../psfile.js';

export const AGY_SYSTEM_TARGET = 'gemini:antigravity';
export const AGY_BACKUP_TARGET = 'qed:account:antigravity:__backup__';
export const agyVaultTarget = (id: string): string => `qed:account:antigravity:${id}`;
export const agyApiKeyTarget = (id: string): string => `qed:account:antigravity:${id}:api_key`;
export const claudeSecretTarget = (id: string, kind: 'oauth_token' | 'api_key'): string => `qed:account:claude:${id}:${kind}`;

const VALID_TARGET_RE = /^[a-z0-9:._-]{1,120}$/i;
export const VAULT_TIMEOUT_MS = 20_000;

export interface AccountVault {
  get(target: string): Promise<string | null>;
  set(target: string, value: string): Promise<void>;
  delete(target: string): Promise<void>;
}

export function assertValidTarget(target: string): void {
  if (!VALID_TARGET_RE.test(target)) {
    throw new Error(`недопустимое имя записи хранилища: ${JSON.stringify(target)}`);
  }
}

/** Deterministic non-reversible fingerprint of a secret for duplicate detection without storing the secret. */
export function secretSubjectId(kind: string, secret: string): string {
  return `${kind}:${createHash('sha256').update(secret).digest('hex').slice(0, 16)}`;
}

/** Safe visual mask (`sk-ant-api03-abcd…9f1e` → `sk-ant-…9f1e`), enough to recognize a key without exposing it. */
export function secretHint(secret: string): string {
  const s = secret.trim();
  if (s.length <= 8) return '••••';
  const tail = s.slice(-4);
  const dash = s.lastIndexOf('-', Math.min(s.length - 5, 14));
  const head = dash > 0 && dash <= 14 ? s.slice(0, dash + 1) : s.slice(0, 4);
  return `${head}…${tail}`;
}

/** Decodes JWT payload claims without verifying signature (providers verify tokens; QED reads email/sub only). */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ParsedAgyBlob {
  raw: string;
  authMethod: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  email: string;
  sub: string;
}

/** Parses Antigravity's raw `gemini:antigravity` JSON credential blob. Returns null if empty or malformed. */
export function parseAgyRawBlob(raw: string | null | undefined): ParsedAgyBlob | null {
  if (!raw || !raw.trim()) return null;
  let obj: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    obj = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const tok = obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token) ? (obj.token as Record<string, unknown>) : null;
  const accessToken = typeof tok?.access_token === 'string' ? tok.access_token : '';
  const refreshToken = typeof tok?.refresh_token === 'string' ? tok.refresh_token : '';
  if (!accessToken && !refreshToken) return null;
  const idToken = typeof obj.id_token === 'string' ? obj.id_token : '';
  const claims = idToken ? decodeJwtPayload(idToken) : null;
  const email =
    (typeof obj.id_token_email === 'string' && obj.id_token_email.trim()) ||
    (typeof claims?.email === 'string' && claims.email.trim()) ||
    '';
  const sub = typeof claims?.sub === 'string' ? claims.sub.trim() : '';
  return {
    raw,
    authMethod: typeof obj.auth_method === 'string' ? obj.auth_method : '',
    accessToken,
    refreshToken,
    expiresAt: parseExpiry(tok?.expiry),
    email,
    sub,
  };
}

/** True when `candidate` has a newer expiry or changed refresh token compared to `existing`. */
export function isAgyBlobFresher(candidate: ParsedAgyBlob, existing: ParsedAgyBlob | null): boolean {
  if (!existing) return true;
  if (candidate.refreshToken && candidate.refreshToken !== existing.refreshToken) return true;
  if (candidate.expiresAt != null && (existing.expiresAt == null || candidate.expiresAt > existing.expiresAt)) return true;
  if (candidate.accessToken && candidate.accessToken !== existing.accessToken && candidate.expiresAt == null) return true;
  return false;
}

/** Serialized async lock (`agyAuthLock`) so Antigravity swaps/logins/spawns never race on `gemini:antigravity`. */
export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();
  private active = 0;

  isLocked(): boolean {
    return this.active > 0;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.active++;
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      this.active--;
      release();
    }
  }
}

// ---------- Windows Credential Manager -----------------------------------------------------------

const WIN_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$src = @'
using System;
using System.Runtime.InteropServices;
public static class QedAccountVault {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return Convert.ToBase64String(b);
    } finally { CredFree(p); }
  }
  public static void Write(string target, string user, string value) {
    byte[] b = System.Text.Encoding.UTF8.GetBytes(value);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.Persist = 2; c.UserName = user;
    c.Comment = "QED account vault";
    c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return true;
    int e = Marshal.GetLastWin32Error();
    if (e == 1168) return false;
    throw new System.ComponentModel.Win32Exception(e);
  }
}
'@
Add-Type -TypeDefinition $src
if ($op -eq 'get') {
  $v = [QedAccountVault]::Read($target)
  if ($v) { '{"value":"' + $v + '"}' } else { '{"none":true}' }
} elseif ($op -eq 'set') {
  $raw = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))
  $user = if ($target -eq 'gemini:antigravity') { 'antigravity' } else { 'qed' }
  [QedAccountVault]::Write($target, $user, $raw)
  '{"ok":true}'
} else {
  [void][QedAccountVault]::Delete($target)
  '{"ok":true}'
}
`;

const WIN_PARAMS = 'param([string]$op, [string]$target)\n';

function lastJsonLine(out: string): Record<string, unknown> | null {
  const line = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith('{'))
    .pop();
  if (!line) return null;
  try {
    const o = JSON.parse(line) as unknown;
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function runWinVault(op: 'get' | 'set' | 'delete', target: string, input?: string, dir?: string): Promise<Record<string, unknown>> {
  assertValidTarget(target);
  const head = `$op = '${op}'\n$target = '${target}'\n`;
  const args = await psArgs('account-vault', WIN_PARAMS + WIN_SCRIPT, ['-op', op, '-target', target], () => head + WIN_SCRIPT, dir);
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.on('data', (d: string) => (err += d));
    const timer = setTimeout(() => {
      killChild(child);
      reject(new Error('диспетчер учётных данных Windows не ответил вовремя'));
    }, VAULT_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`PowerShell не запустился: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const r = lastJsonLine(out);
      if (code !== 0 || !r) {
        const first = err.trim().split(/\r?\n/)[0]?.slice(0, 160) ?? '';
        reject(new Error(`диспетчер учётных данных Windows отказал (код ${code})${first ? `: ${first}` : ''}`));
      } else {
        resolve(r);
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

export const winCredentialVault: AccountVault = {
  async get(target) {
    const r = await runWinVault('get', target);
    if (typeof r.value !== 'string') return null;
    const decoded = Buffer.from(r.value, 'base64').toString('utf8');
    return decoded || null;
  },
  async set(target, value) {
    await runWinVault('set', target, Buffer.from(value, 'utf8').toString('base64'));
  },
  async delete(target) {
    await runWinVault('delete', target);
  },
};

// ---------- macOS Keychain -----------------------------------------------------------------------

function macServiceAccount(target: string): { service: string; account: string } {
  if (target === AGY_SYSTEM_TARGET) return { service: 'gemini', account: 'antigravity' };
  return { service: target, account: 'qed' };
}

function runSecurity(args: readonly string[], input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('security', [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.stderr.on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      killChild(child);
      reject(new Error('связка ключей macOS не ответила вовремя'));
    }, VAULT_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`команда security не запустилась: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

export const macKeychainVault: AccountVault = {
  async get(target) {
    assertValidTarget(target);
    const { service, account } = macServiceAccount(target);
    const r = await runSecurity(['find-generic-password', '-s', service, '-a', account, '-w']);
    if (r.code !== 0) return null;
    const val = r.stdout.replace(/\r?\n$/, '');
    return val || null;
  },
  async set(target, value) {
    assertValidTarget(target);
    const { service, account } = macServiceAccount(target);
    // Use `security -i` so the secret goes via stdin, never argv
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const cmd = `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`;
    const r = await runSecurity(['-i'], cmd);
    if (r.code !== 0) throw new Error(`связка ключей macOS отказала (код ${r.code})`);
  },
  async delete(target) {
    assertValidTarget(target);
    const { service, account } = macServiceAccount(target);
    await runSecurity(['delete-generic-password', '-s', service, '-a', account]).catch(() => undefined);
  },
};

// ---------- File fallback (tests & Linux) --------------------------------------------------------

export function fileAccountVault(file: string): AccountVault {
  const read = (): Record<string, string> => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  const write = (map: Record<string, string>) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(map, null, 2) + '\n');
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows */
    }
  };
  return {
    async get(target) {
      assertValidTarget(target);
      const val = read()[target];
      return typeof val === 'string' && val ? val : null;
    },
    async set(target, value) {
      assertValidTarget(target);
      write({ ...read(), [target]: value });
    },
    async delete(target) {
      assertValidTarget(target);
      const map = read();
      if (!(target in map)) return;
      delete map[target];
      write(map);
    },
  };
}

/** Selects the active vault: file-backed in tests or `QED_KEYSTORE=file`, Windows Credential Manager on win32, Keychain on macOS. */
export function defaultAccountVault(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): AccountVault {
  if (env.QED_KEYSTORE === 'file' || env.VITEST) {
    return fileAccountVault(accountSecretsPath(env, qedHomeDir ?? qedHome(env)));
  }
  if (process.platform === 'win32') return winCredentialVault;
  if (process.platform === 'darwin') return macKeychainVault;
  return fileAccountVault(accountSecretsPath(env, qedHomeDir ?? qedHome(env)));
}
