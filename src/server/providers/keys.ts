/**
 * The keys of model providers (T-134): never in `~/.qed/settings.json` — in the Windows Credential Manager, a generic
 * record `qed:provider:<id>` of the Windows user (D-2026-10-31-T129: QED keeps this key itself, unlike the logins of
 * Codex and Antigravity, which their programs keep). A PowerShell child does the call (CredReadW / CredWriteW /
 * CredDeleteW through Add-Type, ~0.3–1 s); the key goes to it through stdin and comes back, as base64 both ways, in one JSON line,
 * never on a command line.
 *
 * Elsewhere than Windows, and with env `QED_KEYSTORE=file` (tests), the keys live in `<QED_HOME>/provider-keys.json`
 * written for the owner only — a stand-in, not the place the task asks for.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { psArgs } from '../psfile.js';

/** The record of a provider's key in the Credential Manager. */
export const keyTarget = (id: string): string => `qed:provider:${id}`;

export interface KeyStore {
  /** null — no key kept */
  get(id: string): Promise<string | null>;
  set(id: string, key: string): Promise<void>;
  delete(id: string): Promise<void>;
}

/** A cold PowerShell plus the compile of the small type: seconds on a busy machine. */
export const KEY_STORE_TIMEOUT_MS = 20_000;

/**
 * ASCII only (PowerShell 5.1 reads a script file without a BOM as ANSI). `$op` and `$target` come as the arguments of
 * its file (`KEY_PARAMS`), or — no file — are set in front of it; for `set` the key comes on stdin as base64 (the
 * console's own code page would spoil anything but ASCII). Prints one JSON line: `{"key":"<base64>"}` / `{"none":true}` / `{"ok":true}`.
 */
const SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$src = @'
using System;
using System.Runtime.InteropServices;
public static class QedKeyStore {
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
  public static void Write(string target, string key) {
    byte[] b = System.Text.Encoding.UTF8.GetBytes(key);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.Persist = 2; c.UserName = "qed";
    c.Comment = "QED model provider key";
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
  $k = [QedKeyStore]::Read($target)
  if ($k) { '{"key":"' + $k + '"}' } else { '{"none":true}' }
} elseif ($op -eq 'set') {
  $key = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))
  [QedKeyStore]::Write($target, $key)
  '{"ok":true}'
} else {
  [void][QedKeyStore]::Delete($target)
  '{"ok":true}'
}
`;

/** The script file takes the call's values as its arguments: `-op get -target qed:provider:<id>`. */
export const KEY_PARAMS = 'param([string]$op, [string]$target)\n';

/** The script's answer: its last JSON line. */
function lastJson(out: string): Record<string, unknown> | null {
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

/** One call of the script. The words of a failure never quote stdout (it may hold the key). */
export async function runScript(op: 'get' | 'set' | 'delete', id: string, input?: string, dir?: string): Promise<Record<string, unknown>> {
  if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new Error(`номер провайдера ${JSON.stringify(id)} не годится`);
  const head = `$op = '${op}'\n$target = '${keyTarget(id)}'\n`;
  // by its file (T-208): an encoded command held the event loop 0.2–2 s inside spawn()
  const args = await psArgs('provider-key', KEY_PARAMS + SCRIPT, ['-op', op, '-target', keyTarget(id)], () => head + SCRIPT, dir);
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.on('data', (d: string) => (err += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('диспетчер учётных данных Windows не ответил вовремя'));
    }, KEY_STORE_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`PowerShell не запустился: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const r = lastJson(out);
      if (code !== 0 || !r) {
        const first = err.trim().split(/\r?\n/)[0]?.slice(0, 160) ?? '';
        reject(new Error(`диспетчер учётных данных Windows отказал (код ${code})${first ? `: ${first}` : ''}`));
      } else resolve(r);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

/** The Windows Credential Manager. */
export const credentialManager: KeyStore = {
  async get(id) {
    const r = await runScript('get', id);
    if (typeof r.key !== 'string') return null;
    const key = Buffer.from(r.key, 'base64').toString('utf8');
    return key || null;
  },
  async set(id, key) {
    await runScript('set', id, Buffer.from(key, 'utf8').toString('base64'));
  },
  async delete(id) {
    await runScript('delete', id);
  },
};

/** `<QED_HOME>/provider-keys.json`: `{ "<id>": "<key>" }`, written for the owner only. */
export function fileKeyStore(file: string): KeyStore {
  const read = (): Record<string, string> => {
    try {
      const o = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  const write = (o: Record<string, string>) => {
    writeFileAtomic(file, JSON.stringify(o, null, 2) + '\n');
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows: the file is under the user's profile anyway
    }
  };
  return {
    async get(id) {
      const k = read()[id];
      return typeof k === 'string' && k ? k : null;
    },
    async set(id, key) {
      write({ ...read(), [id]: key });
    },
    async delete(id) {
      const o = read();
      delete o[id];
      write(o);
    },
  };
}

/** The store of this machine: the Credential Manager on Windows; the file elsewhere or with `QED_KEYSTORE=file`. */
export function defaultKeyStore(env: NodeJS.ProcessEnv = process.env): KeyStore {
  if (process.platform === 'win32' && env.QED_KEYSTORE !== 'file') return credentialManager;
  return fileKeyStore(path.join(qedHome(env), 'provider-keys.json'));
}

/** `sk-or-v1-0123…cdef` → `sk-or-v1-…cdef`: enough to tell two keys apart, nothing to use. */
export function keyHint(key: string): string {
  const tail = key.slice(-4);
  const dash = key.lastIndexOf('-', key.length - 5);
  const head = dash > 0 && dash <= 12 ? key.slice(0, dash + 1) : key.slice(0, 3);
  return `${head}…${tail}`;
}
