/**
 * The keys of model providers (T-134, T-417): never in `~/.qed/settings.json` — in the Windows Credential Manager,
 * one generic record per key (`qed:provider:<pid>` for legacy single-key entries, `qed:provider:<pid>:<kid>` for pool
 * keys; each key ≤ 500 bytes, well below Windows' 2560-byte `CRED_MAX_CREDENTIAL_BLOB_SIZE` limit).
 *
 * Batch operations (`getMany`, `setMany`, `deleteMany`, `deleteByPrefix`) execute inside a single `powershell.exe`
 * invocation so loading or saving 50+ keys takes ~0.5 s instead of 30 s. Secrets pass only through stdin/stdout as
 * base64 JSON, never on command lines or in error messages.
 *
 * Elsewhere than Windows, and with env `QED_KEYSTORE=file` (tests), the keys live in `<QED_HOME>/provider-keys.json`
 * written for the owner only.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { psArgs } from '../psfile.js';

/** Valid slot identifier: legacy `<pid>` or pool `<pid>:<kid>`. */
export const KEY_SLOT_RE = /^[a-z0-9-]{1,40}(?::[a-z0-9-]{1,20})?$/;
/** Valid prefix for `deleteByPrefix`: `<pid>:` */
export const KEY_PREFIX_RE = /^[a-z0-9-]{1,40}:$/;

/** The record of a provider's key in the Credential Manager (`qed:provider:<pid>` or `qed:provider:<pid>:<kid>`). */
export const keyTarget = (id: string): string => `qed:provider:${id}`;

export interface KeyStore {
  /** null — no key kept */
  get(id: string): Promise<string | null>;
  set(id: string, key: string): Promise<void>;
  delete(id: string): Promise<void>;
  /** Batch read: returns map of slot → secret for all found slots (missing slots omitted). */
  getMany?(ids: readonly string[]): Promise<Map<string, string>>;
  /** Batch write: writes every `[slot, secret]` entry in one operation. */
  setMany?(entries: ReadonlyMap<string, string> | ReadonlyArray<readonly [string, string]>): Promise<void>;
  /** Batch delete: removes all named slots in one operation. */
  deleteMany?(ids: readonly string[]): Promise<void>;
  /** Deletes all keys whose slot starts with `prefix` (e.g. `<pid>:`). */
  deleteByPrefix?(prefix: string): Promise<void>;
}

/** A cold PowerShell plus the compile of the small type: seconds on a busy machine. */
export const KEY_STORE_TIMEOUT_MS = 20_000;

/**
 * ASCII only (PowerShell 5.1 reads a script file without a BOM as ANSI).
 * Supports single ops (`get`, `set`, `delete`) and batch ops (`get-many`, `set-many`, `delete-many`, `delete-prefix`).
 * Secrets arrive/leave exclusively as base64 in stdin/stdout JSON, never in argv or error messages.
 */
const SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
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
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredEnumerateW(string filter, int flags, out int count, out IntPtr creds);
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
    byte[] b = Encoding.UTF8.GetBytes(key);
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

  public static string ReadManyJson(string[] targets) {
    StringBuilder sb = new StringBuilder();
    sb.Append("{\"keys\":{");
    bool first = true;
    foreach (string t in targets) {
      if (string.IsNullOrEmpty(t)) continue;
      string k = Read(t);
      if (k == null) continue;
      if (!first) sb.Append(',');
      first = false;
      sb.Append('"').Append(t).Append("\":\"").Append(k).Append('"');
    }
    sb.Append("}}");
    return sb.ToString();
  }

  public static void WriteMany(string[] targets, string[] b64Values) {
    for (int i = 0; i < targets.Length; i++) {
      byte[] raw = Convert.FromBase64String(b64Values[i]);
      Write(targets[i], Encoding.UTF8.GetString(raw));
    }
  }

  public static void DeleteMany(string[] targets) {
    foreach (string t in targets) {
      if (!string.IsNullOrEmpty(t)) Delete(t);
    }
  }

  public static int DeletePrefix(string prefix) {
    int count;
    IntPtr ptr;
    if (!CredEnumerateW(prefix + "*", 0, out count, out ptr)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) return 0;
      throw new System.ComponentModel.Win32Exception(e);
    }
    List<string> names = new List<string>(count);
    try {
      for (int i = 0; i < count; i++) {
        IntPtr itemPtr = Marshal.ReadIntPtr(ptr, i * IntPtr.Size);
        CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(itemPtr, typeof(CREDENTIAL));
        if (c.Type == 1 && !string.IsNullOrEmpty(c.TargetName) && c.TargetName.StartsWith(prefix, StringComparison.Ordinal)) {
          names.Add(c.TargetName);
        }
      }
    } finally { CredFree(ptr); }
    int deleted = 0;
    foreach (string n in names) {
      if (Delete(n)) deleted++;
    }
    return deleted;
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
} elseif ($op -eq 'delete') {
  [void][QedKeyStore]::Delete($target)
  '{"ok":true}'
} elseif ($op -eq 'get-many') {
  $raw = [Console]::In.ReadToEnd().Trim()
  $arr = @()
  if ($raw) { $parsed = ConvertFrom-Json $raw; if ($parsed -is [array]) { $arr = [string[]]$parsed } elseif ($parsed) { $arr = @([string]$parsed) } }
  [QedKeyStore]::ReadManyJson($arr)
} elseif ($op -eq 'set-many') {
  $raw = [Console]::In.ReadToEnd().Trim()
  $obj = ConvertFrom-Json $raw
  $targets = New-Object System.Collections.Generic.List[string]
  $vals = New-Object System.Collections.Generic.List[string]
  foreach ($p in $obj.PSObject.Properties) {
    $targets.Add([string]$p.Name)
    $vals.Add([string]$p.Value)
  }
  [QedKeyStore]::WriteMany($targets.ToArray(), $vals.ToArray())
  '{"ok":true}'
} elseif ($op -eq 'delete-many') {
  $raw = [Console]::In.ReadToEnd().Trim()
  $arr = @()
  if ($raw) { $parsed = ConvertFrom-Json $raw; if ($parsed -is [array]) { $arr = [string[]]$parsed } elseif ($parsed) { $arr = @([string]$parsed) } }
  [QedKeyStore]::DeleteMany($arr)
  '{"ok":true}'
} elseif ($op -eq 'delete-prefix') {
  $n = [QedKeyStore]::DeletePrefix($target)
  '{"ok":true,"deleted":' + $n + '}'
} else {
  throw "unknown op"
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

export type KeyScriptOp = 'get' | 'set' | 'delete' | 'get-many' | 'set-many' | 'delete-many' | 'delete-prefix';

function validateSlot(id: string): void {
  if (!KEY_SLOT_RE.test(id)) throw new Error(`номер ключа провайдера ${JSON.stringify(id)} не годится`);
}

function validatePrefix(prefix: string): void {
  if (!KEY_PREFIX_RE.test(prefix)) throw new Error(`префикс ключей провайдера ${JSON.stringify(prefix)} не годится`);
}

async function execScript(op: KeyScriptOp, target: string, input?: string, dir?: string): Promise<Record<string, unknown>> {
  const head = `$op = '${op}'\n$target = '${target}'\n`;
  // by its file (T-208): an encoded command held the event loop 0.2–2 s inside spawn()
  const args = await psArgs('provider-key', KEY_PARAMS + SCRIPT, ['-op', op, '-target', target], () => head + SCRIPT, dir);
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

/** One single-slot call of the script. The words of a failure never quote stdout (it may hold the key). */
export async function runScript(op: 'get' | 'set' | 'delete', id: string, input?: string, dir?: string): Promise<Record<string, unknown>> {
  validateSlot(id);
  return execScript(op, keyTarget(id), input, dir);
}

/** One batch call of the script (1 PowerShell process for 10–100+ keys). */
export async function runBatchScript(op: 'get-many' | 'set-many' | 'delete-many' | 'delete-prefix', target: string, input?: string, dir?: string): Promise<Record<string, unknown>> {
  return execScript(op, target, input, dir);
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
  async getMany(ids) {
    const out = new Map<string, string>();
    const unique = [...new Set(ids)];
    if (!unique.length) return out;
    for (const id of unique) validateSlot(id);
    const targetToSlot = new Map<string, string>();
    const targets: string[] = [];
    for (const id of unique) {
      const t = keyTarget(id);
      targetToSlot.set(t, id);
      targets.push(t);
    }
    const r = await runBatchScript('get-many', 'qed:provider:', JSON.stringify(targets));
    const keys = r.keys && typeof r.keys === 'object' && !Array.isArray(r.keys) ? (r.keys as Record<string, unknown>) : {};
    for (const [t, b64] of Object.entries(keys)) {
      const slot = targetToSlot.get(t);
      if (!slot || typeof b64 !== 'string') continue;
      const val = Buffer.from(b64, 'base64').toString('utf8');
      if (val) out.set(slot, val);
    }
    return out;
  },
  async setMany(entries) {
    const pairs = entries instanceof Map ? [...entries.entries()] : [...entries];
    if (!pairs.length) return;
    const payload: Record<string, string> = {};
    for (const [id, secret] of pairs) {
      validateSlot(id);
      payload[keyTarget(id)] = Buffer.from(secret, 'utf8').toString('base64');
    }
    await runBatchScript('set-many', 'qed:provider:', JSON.stringify(payload));
  },
  async deleteMany(ids) {
    const unique = [...new Set(ids)];
    if (!unique.length) return;
    for (const id of unique) validateSlot(id);
    await runBatchScript('delete-many', 'qed:provider:', JSON.stringify(unique.map(keyTarget)));
  },
  async deleteByPrefix(prefix) {
    validatePrefix(prefix);
    await runBatchScript('delete-prefix', keyTarget(prefix));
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
    async getMany(ids) {
      const o = read();
      const out = new Map<string, string>();
      for (const id of ids) {
        const k = o[id];
        if (typeof k === 'string' && k) out.set(id, k);
      }
      return out;
    },
    async setMany(entries) {
      const pairs = entries instanceof Map ? [...entries.entries()] : [...entries];
      if (!pairs.length) return;
      const o = read();
      for (const [id, secret] of pairs) o[id] = secret;
      write(o);
    },
    async deleteMany(ids) {
      if (!ids.length) return;
      const o = read();
      let changed = false;
      for (const id of ids) {
        if (id in o) {
          delete o[id];
          changed = true;
        }
      }
      if (changed) write(o);
    },
    async deleteByPrefix(prefix) {
      const o = read();
      let changed = false;
      for (const k of Object.keys(o)) {
        if (k.startsWith(prefix)) {
          delete o[k];
          changed = true;
        }
      }
      if (changed) write(o);
    },
  };
}

/** Batch helpers that gracefully fall back to per-key methods for minimal custom `KeyStore` stubs in tests. */
export async function getKeysMany(ks: KeyStore, ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  if (ks.getMany) return ks.getMany(ids);
  const out = new Map<string, string>();
  for (const id of new Set(ids)) {
    const v = await ks.get(id);
    if (v) out.set(id, v);
  }
  return out;
}

export async function setKeysMany(ks: KeyStore, entries: ReadonlyMap<string, string> | ReadonlyArray<readonly [string, string]>): Promise<void> {
  const pairs = entries instanceof Map ? [...entries.entries()] : [...entries];
  if (!pairs.length) return;
  if (ks.setMany) return ks.setMany(pairs);
  for (const [id, secret] of pairs) await ks.set(id, secret);
}

export async function deleteKeysMany(ks: KeyStore, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  if (ks.deleteMany) return ks.deleteMany(ids);
  for (const id of new Set(ids)) await ks.delete(id);
}

export async function deleteKeysByPrefix(ks: KeyStore, prefix: string, knownSlots: readonly string[] = []): Promise<void> {
  if (ks.deleteByPrefix) return ks.deleteByPrefix(prefix);
  const matching = knownSlots.filter((s) => s.startsWith(prefix));
  for (const id of new Set(matching)) await ks.delete(id);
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
