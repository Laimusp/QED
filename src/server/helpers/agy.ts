/**
 * Antigravity directly (T-072, D-2026-10-26-T070): uses the installed CLI.
 *
 * Login — the record `gemini:antigravity` of the Windows Credential Manager that agy keeps for itself:
 * `{auth_method, token: {access_token, refresh_token, expiry, expires_in, token_type}}` plus the e-mail as
 * `id_token_email` (agy 1.4.7 after it renewed the login) or inside `id_token` (the record of the first login); the
 * token lives ~1 h. It is read by a PowerShell child (CredReadW through Add-Type, ~0.4 s) that prints only what QED
 * needs — the access token, its expiry, the way of login and the e-mail: the refresh token and the id token never reach
 * this process. QED never renews the token itself (that would rotate agy's own login, as with the limits of Claude,
 * D-2026-10-22-T009): agy renews a lapsed one when it starts — `agy models` does (checked 26.10, agy 1.4.7: expiry
 * 00:28, 401 → `agy models` 6.3 s → a new token, 200; a fresh token it leaves as it is). The token never leaves this
 * module and the registry: the board gets percentages and reset times only, the journal no token.
 *
 * agy runs with a profile folder of QED's own (`~/.qed/agy-profile` as USERPROFILE and HOME): its lock files then never
 * collide with an interactive agy of the person; the login lives in the Credential Manager of the Windows user and is
 * seen from there.
 *
 * Limits — what `agy /usage` shows, from Google's Cloud Code endpoint (`CLOUD_CODE_URL`, default the direct address):
 * `loadCodeAssist` (the project and the plan; `ineligibleTiers` with `UNSUPPORTED_LOCATION` — Google refuses the
 * country), then `retrieveUserQuotaSummary` (groups of models: windows `weekly` / `5h`) and `retrieveUserQuota`
 * (buckets per model). used = round((1 − remainingFraction) × 100).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { HelperLimitWindow, HelperLimitsProblem } from '../../shared/api.js';
import { isModelValue } from '../../shared/api.js';
import { netRequest, savedAgentNetwork } from '../providers/net.js';
import { qedHome, settingsPath } from '../../shared/settings.js';
import { throttleWaitMs, userAgent } from '../limits.js';
import { killChild } from '../proc.js';
import { agyRunEnv, cloudCodeUrl as configuredCloudCodeUrl } from '../agy/env.js';
import { psArgs } from '../psfile.js';

/** The profile folder agy runs with for QED (`~/.qed/agy-profile`; env QED_HOME moves it with the rest). */
export function agyProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'agy-profile');
}

/**
 * env of an agy run of QED: its own profile folder as the home (created when missing) and agy's own variables (T-250,
 * agy/env.ts): no self-update — `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy 1.5.14; it replaced the mark of the update
 * check of T-114: no `--bg-updater`, no window of it) — and the way to Google as the user has it (`CLOUD_CODE_URL`).
 */
export function agyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = agyProfileDir(env);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* agy then says what is wrong */
  }
  return { ...agyRunEnv(env), USERPROFILE: dir, HOME: dir };
}

/** The record agy keeps its login in (Windows Credential Manager, generic). */
export const AGY_CRED_TARGET = 'gemini:antigravity';
export const CLOUD_CODE_DEFAULT = 'https://cloudcode-pa.googleapis.com';
/** One request to Google. */
export const AGY_HTTP_TIMEOUT_MS = 15_000;
/** The PowerShell read of the record: compiles a small type first (~0.4 s), a cold start of PowerShell is slower. */
export const AGY_CRED_TIMEOUT_MS = 20_000;
/** `agy models`. */
export const AGY_MODELS_TIMEOUT_MS = 45_000;

export interface AgyCredential {
  /** OAuth access token — stays inside src/server/helpers */
  token: string;
  /** ms since epoch; null — not told */
  expiresAt: number | null;
  /** `consumer` (a Google account), … as agy writes it */
  auth: string;
  /** from the id token; '' — not told */
  email: string;
}

/**
 * Reads the record `target` for the PowerShell of Windows 5.1: ASCII only (PowerShell 5.1 reads a script file without a
 * BOM as ANSI). Prints one JSON line: `{"none":true}` without the record, else `{auth, access_token, expiry, email}`.
 */
export function credScript(target: string): string {
  if (!/^[\w:.-]{1,100}$/.test(target)) throw new Error(`имя записи ${JSON.stringify(target)} не годится`);
  return `${CRED_SCRIPT_HEAD}$raw = [QedAgyCred]::Read('${target}')\n${CRED_SCRIPT_TAIL}`;
}

const CRED_SCRIPT_HEAD = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$src = @'
using System;
using System.Runtime.InteropServices;
public static class QedAgyCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return System.Text.Encoding.UTF8.GetString(b);
    } finally { CredFree(p); }
  }
}
'@
Add-Type -TypeDefinition $src
`;
const CRED_SCRIPT_TAIL = String.raw`if (-not $raw) { '{"none":true}'; exit 0 }
$j = $raw | ConvertFrom-Json
$email = [string]$j.id_token_email
if (-not $email -and $j.id_token) {
  try {
    $p = ([string]$j.id_token).Split('.')[1].Replace('-', '+').Replace('_', '/')
    while ($p.Length % 4) { $p += '=' }
    $email = [string](([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p)) | ConvertFrom-Json).email)
  } catch { $email = '' }
}
$o = New-Object PSObject -Property ([ordered]@{ auth = [string]$j.auth_method; access_token = [string]$j.token.access_token; expiry = [string]$j.token.expiry; email = $email })
$o | ConvertTo-Json -Compress
`;

/** The script of the record agy keeps its login in. */
export const CRED_SCRIPT = credScript(AGY_CRED_TARGET);

/** ISO with any number of fraction digits (Go writes nine) → ms; null when unreadable. */
export function parseExpiry(v: unknown): number | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const s = v.trim().replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** The script's line → the login; `none` — no record; null — the line is not the script's answer. */
export function parseCredOutput(out: string): AgyCredential | 'none' | null {
  const line = out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith('{'))
    .pop();
  if (!line) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (o.none === true) return 'none';
  if (typeof o.access_token !== 'string' || !o.access_token) return 'none'; // a record without a token: as no login
  return { token: o.access_token, expiresAt: parseExpiry(o.expiry), auth: typeof o.auth === 'string' ? o.auth : '', email: typeof o.email === 'string' ? o.email : '' };
}

/** Reads the record (Windows only; elsewhere there is none QED can read). Throws when PowerShell itself fails. */
export function readAgyCredential(): Promise<AgyCredential | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return readCredentialRecord(AGY_CRED_TARGET);
}

/**
 * The record `target` by the script file (`psfile.ts`, T-208: an encoded command held the event loop up to 2 s inside
 * spawn() at each hourly check); `dir` — where the script file goes (tests). Windows only.
 */
export async function readCredentialRecord(target: string, dir?: string): Promise<AgyCredential | null> {
  const script = credScript(target);
  const args = await psArgs('agy-cred', script, [], () => script, dir);
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.on('data', (d: string) => (err += d));
    const timer = setTimeout(() => {
      killChild(child);
      reject(new Error('диспетчер учётных данных не ответил'));
    }, AGY_CRED_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`PowerShell не запустился: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const r = parseCredOutput(out);
      // the error text of PowerShell may quote the record: only its first line, and never the output
      if (code !== 0 || r === null) reject(new Error(`запись входа Antigravity не прочитана (код ${code})${err.trim() ? `: ${err.trim().split(/\r?\n/)[0].slice(0, 160)}` : ''}`));
      else resolve(r === 'none' ? null : r);
    });
  });
}

// ---------- agy models ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/**
 * The output of `agy models` → the model names, in its order: the first word of each line once markers (`*`, `-`, `•`,
 * `>`, `1.`) are gone, when it looks like a model name — letters and digits in parts joined by `-` or `.`
 * (`gemini-3.1-pro-high`); headers («Available models:») and empty lines are skipped, repeats dropped.
 */
export function parseAgyModels(out: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const raw of out.replace(ANSI_RE, '').split(/\r?\n/)) {
    const line = raw.replace(/^[\s*\-•>·|]+/, '').replace(/^\d+[.)]\s+/, '');
    const word = line.split(/[\s,()[\]|]+/)[0] ?? '';
    if (!/^[A-Za-z][A-Za-z0-9]*(?:[-.][A-Za-z0-9]+)+$/.test(word) || !isModelValue(word)) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    models.push(word);
  }
  return models;
}

/** Default review ranking: family, capability tier, version, position in agy's list, effort. */
export function rankModels(models: readonly string[]): string[] {
  const words = (m: string) => m.replace(/[-_.]/g, ' ');
  const family = (m: string) => (/gemini/i.test(m) ? 1 : 0);
  const tier = (m: string) =>
    /\borchestrator\b/i.test(words(m))
      ? 0.5
      : /\b(pro|ultra|opus)\b/i.test(words(m))
        ? 3
        : /\b(lite|nano|mini|tiny)\b/i.test(words(m))
          ? 0
          : /\b(flash|haiku|fast)\b/i.test(words(m))
            ? 1
            : 2;
  const effort = (m: string) => {
    const w = words(m);
    if (/\bmax\b/i.test(w)) return 5;
    if (/\bxhigh\b/i.test(w)) return 4;
    if (/\bhigh\b/i.test(w)) return 3;
    if (/\b(medium|med)\b/i.test(w)) return 2;
    if (/\b(low|minimal)\b/i.test(w)) return 1;
    return 2;
  };
  const line = (m: string) => modelLine(m);
  const lineAt = new Map<string, number>();
  models.forEach((m, i) => {
    if (!lineAt.has(line(m))) lineAt.set(line(m), i);
  });
  const cmpVer = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (a[i] ?? 0) - (b[i] ?? 0);
      if (d) return d;
    }
    return 0;
  };
  return models
    .map((m, i) => ({ m, i }))
    .sort((a, b) => family(b.m) - family(a.m) || tier(b.m) - tier(a.m) || cmpVer(modelVersion(b.m), modelVersion(a.m)) || lineAt.get(line(a.m))! - lineAt.get(line(b.m))! || effort(b.m) - effort(a.m) || a.i - b.i)
    .map((x) => x.m);
}

/**
 * The version in a model's name: the first part of digits and the parts of digits right after it — `gemini-3.8-flash`
 * 3.8, `gemini-4-neon` 4, `claude-opus-5-5` 5.5; a size is not a version (`gpt-oss-120b` — none). [] — none.
 */
export function modelVersion(m: string): number[] {
  const parts = m.toLowerCase().split(/[-_]/);
  const at = parts.findIndex((p) => /^\d+(?:\.\d+)*$/.test(p));
  if (at < 0) return [];
  const out: number[] = [];
  for (let i = at; i < parts.length && /^\d+(?:\.\d+)*$/.test(parts[i]); i++) out.push(...parts[i].split('.').map(Number));
  return out;
}

/** The first of `rankModels`; null — no models. */
export function strongestModel(models: readonly string[]): string | null {
  return rankModels(models)[0] ?? null;
}

/** A model without its effort mark: `gemini-3.8-flash-high` → `gemini-3.8-flash` — one model on Google's side. */
export function modelLine(model: string): string {
  return model.toLowerCase().replace(/[-_.](?:minimal|low|med|medium|high|xhigh|max)$/, '');
}

/**
 * The model the second opinion turns to when Google has no capacity for `model` (503 «No capacity available», T-218):
 * the strongest Gemini of `ranked` (`rankModels`) of another line — the same model at another effort is the same
 * capacity — that `usable` allows (its quota is not used up). Claude and GPT through agy are not taken (the quota of
 * «Claude и GPT» for what Claude already does). null — none.
 */
export function fallbackModel(model: string, ranked: readonly string[], usable: (m: string) => boolean = () => true): string | null {
  const line = modelLine(model);
  const first = ranked.find((m) => /gemini/i.test(m) && modelLine(m) !== line && usable(m));
  if (!first) return null;
  // T-251: the level chosen for `model` is kept in the other line when it has it, else the nearest one below it —
  // the person who chose «низкая» for speed does not get the slowest level of the fallback
  const want = levelOf(model);
  if (!want) return first;
  const same = ranked.filter((m) => modelLine(m) === modelLine(first) && usable(m));
  const rank = (m: string) => LEVELS.indexOf(levelOf(m) ?? 'medium');
  const at = rank(model);
  const below = same.filter((m) => rank(m) <= at).sort((a, b) => rank(b) - rank(a));
  return below[0] ?? first;
}

/** The effort marks of the names, shallow → deep. */
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The effort mark at the end of a model's name; null — none. */
function levelOf(model: string): (typeof LEVELS)[number] | null {
  const m = /[-_.](minimal|low|med|medium|high|xhigh|max)$/i.exec(model);
  if (!m) return null;
  const w = m[1].toLowerCase();
  return w === 'med' ? 'medium' : (w as (typeof LEVELS)[number]);
}

/**
 * The groups of the limits whose quota a run of `model` spends: a group named after its line (`Gemini 4 Argon` for
 * `gemini-4-argon-high`: «for paid Pro plans Argon quota is separate», Google 26.10), else its family — «Gemini» or
 * «Claude и GPT». [] — the model belongs to no group QED knows.
 */
export function modelGroups(model: string, groups: readonly string[]): string[] {
  const id = model.toLowerCase();
  const own = groups.filter((g) => {
    if (g === GEMINI_GROUP || g === CLAUDE_GPT_GROUP) return false;
    const w = g
      .toLowerCase()
      .split(/\s+/)
      .filter((x) => x && !['gemini', 'models', 'model', 'limit', 'limits'].includes(x));
    return w.length > 0 && w.every((x) => id.includes(x));
  });
  if (own.length) return own;
  if (/gemini/.test(id)) return [GEMINI_GROUP];
  if (/claude|gpt/.test(id)) return [CLAUDE_GPT_GROUP];
  return [];
}

// ---------- Google: plan and quota ----------------------------------------------------------------

export const GEMINI_GROUP = 'Gemini';
export const CLAUDE_GPT_GROUP = 'Claude и GPT';

/**
 * `Gemini Models` → «Gemini», `Claude and GPT models` → «Claude и GPT»; another group as Google names it (`Gemini 4
 * Argon` — a quota of its own, a week only, seen 26.10).
 */
export function groupName(displayName: string): string {
  const n = displayName.trim();
  if (/^gemini( models?)?$/i.test(n)) return GEMINI_GROUP;
  if (/^(claude (and|&) gpt|gpt (and|&) claude)( models?)?$/i.test(n)) return CLAUDE_GPT_GROUP;
  return n;
}

/** `weekly` / `5h` (also `fiveHour`, `five-hour`) → the window; null — unknown. */
function windowKind(v: unknown): HelperLimitWindow['kind'] | null {
  if (typeof v !== 'string') return null;
  const s = v.toLowerCase().replace(/[\s_-]/g, '');
  if (s === 'weekly' || s === 'week' || s === '7d' || s === 'sevenday') return 'seven_day';
  if (s === '5h' || s === 'fivehour' || s === '5hour' || s === '5hours') return 'five_hour';
  return null;
}

function resetIso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(t) ? new Date(Math.round(t / 60_000) * 60_000).toISOString() : null;
}

/**
 * `remainingFraction` → used %. A bucket without it counts as nothing left: Google's JSON of protobuf leaves out
 * fields equal to zero ([гипотеза]: an exhausted bucket comes as `{resetTime}` alone).
 */
function usedOf(rf: unknown): number | null {
  if (rf === undefined || rf === null) return 100;
  const n = typeof rf === 'number' ? rf : typeof rf === 'string' ? Number(rf) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round((1 - n) * 100)));
}

const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : []);

/**
 * The summary (`groups[].buckets[]`: window, remainingFraction, resetTime) and the per-model buckets
 * (`buckets[]`: modelId, remainingFraction, resetTime) → windows: «Gemini» 5 h (the summary's, else the worst Gemini
 * model), «Claude и GPT» 5 h and the week (the summary's; its 5 h from the models when the summary has none), then any
 * other group of the summary. A window used the most comes first within its kind; repeats are dropped.
 */
export function parseAgyQuota(summary: unknown, perModel: unknown): HelperLimitWindow[] {
  const out: HelperLimitWindow[] = [];
  const has = (group: string, kind: HelperLimitWindow['kind']) => out.some((w) => w.group === group && w.kind === kind);
  const groups = objects((summary as { groups?: unknown } | null)?.groups);
  for (const g of groups) {
    const name = groupName(typeof g.displayName === 'string' ? g.displayName : typeof g.name === 'string' ? g.name : '');
    if (!name) continue;
    for (const b of objects(g.buckets)) {
      const kind = windowKind(b.window ?? b.windowType ?? b.name);
      const used = usedOf(b.remainingFraction);
      if (!kind || used === null || has(name, kind)) continue;
      out.push({ kind, group: name, used, resets_at: resetIso(b.resetTime) });
    }
  }
  // per model: the worst one of a family stands for its group's 5 hours when the summary does not tell them
  const worst = new Map<string, HelperLimitWindow>();
  for (const b of objects((perModel as { buckets?: unknown } | null)?.buckets)) {
    const id = typeof b.modelId === 'string' ? b.modelId : '';
    const group = /gemini/i.test(id) ? GEMINI_GROUP : /claude|gpt/i.test(id) ? CLAUDE_GPT_GROUP : '';
    const used = usedOf(b.remainingFraction);
    if (!group || used === null) continue;
    const prev = worst.get(group);
    if (!prev || used > prev.used) worst.set(group, { kind: 'five_hour', group, used, resets_at: resetIso(b.resetTime) });
  }
  for (const [group, w] of worst) if (!has(group, 'five_hour')) out.push(w);
  const order = (w: HelperLimitWindow) => (w.group === GEMINI_GROUP ? 0 : w.group === CLAUDE_GPT_GROUP ? 2 : 1) * 2 + (w.kind === 'five_hour' ? 0 : 1);
  return out.sort((a, b) => order(a) - order(b));
}

/** Google refuses the country: `UNSUPPORTED_LOCATION` anywhere in `ineligibleTiers` (or in an error body). */
export function unsupportedLocation(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const tiers = (body as { ineligibleTiers?: unknown }).ineligibleTiers;
  return JSON.stringify(tiers ?? body).includes('UNSUPPORTED_LOCATION');
}

/** `currentTier.id` (`standard-tier`, `free-tier`…), else `paidTier.id`; '' — not told. */
export function planOf(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  // the paid plan by its own name («Google AI Pro» for `g1-pro-tier`, 26.10); `currentTier.name` is the product
  // («Antigravity»), not a plan — then its id
  const b = body as { currentTier?: { id?: unknown }; paidTier?: { id?: unknown; name?: unknown } };
  for (const v of [b.paidTier?.name, b.paidTier?.id, b.currentTier?.id]) if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}

export type AgyQuotaOutcome =
  | { windows: HelperLimitWindow[]; plan: string; blockedCountry: boolean }
  | { problem: HelperLimitsProblem; retryAt?: number; badToken?: boolean; blockedCountry?: boolean; detail?: string };

export interface AgyQuotaOptions {
  fetch?: typeof fetch;
  /** the version of agy for the User-Agent (`agy --version`); '' — none */
  agyVersion?: string;
  baseUrl?: string;
  /** A separate QED settings file when the caller uses a non-default profile. */
  settingsFile?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** Cloud Code uses the client name and version when selecting the quota groups. */
export function agyUserAgent(agyVersion = ''): string {
  return `${userAgent()} antigravity/cli${/^[\w.+-]+$/.test(agyVersion) ? `/${agyVersion}` : ''}`;
}

/** CLOUD_CODE_URL without its trailing slash, else Google's own address. */
export function cloudCodeUrl(env: NodeJS.ProcessEnv = process.env): string {
  const v = configuredCloudCodeUrl(env);
  return (v || CLOUD_CODE_DEFAULT).replace(/\/+$/, '');
}

/**
 * The three requests with `token`: plan and project, then both quota reads at once. 401 → `stale-login` with
 * `badToken` (not sent again until the record holds another token); 429 → `rate-limited` with the wait of Retry-After
 * (5 min without it, 1 h at most); 403 with `UNSUPPORTED_LOCATION` → `blocked`; no answer → `offline`.
 */
export async function fetchAgyQuota(token: string, opts: AgyQuotaOptions = {}): Promise<AgyQuotaOutcome> {
  const base = (opts.baseUrl ?? cloudCodeUrl()).replace(/\/+$/, '');
  let proxy: ReturnType<typeof savedAgentNetwork>['proxy'];
  try {
    proxy = savedAgentNetwork(opts.settingsFile ?? settingsPath(), 'antigravity').proxy;
  } catch {
    return { problem: 'offline' };
  }
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? AGY_HTTP_TIMEOUT_MS;
  type Res = { ok: true; body: unknown } | { ok: false; out: AgyQuotaOutcome };
  const post = async (method: string, body: unknown): Promise<Res> => {
    const url = `${base}/v1internal:${method}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': agyUserAgent(opts.agyVersion) };
    let status: number;
    let retryAfter: string | null;
    let json: unknown;
    try {
      if (opts.fetch && !proxy) {
        const res = await opts.fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        status = res.status;
        retryAfter = res.headers.get('retry-after');
        json = await res.json().catch(() => null);
      } else {
        const res = await netRequest({ url, method: 'POST', headers, body, proxy, timeoutMs });
        status = res.status;
        retryAfter = res.retryAfter ?? null;
        json = res.json;
      }
    } catch {
      return { ok: false, out: { problem: 'offline' } };
    }
    if (status === 401) return { ok: false, out: { problem: 'stale-login', badToken: true } };
    if (status === 429) return { ok: false, out: { problem: 'rate-limited', retryAt: now() + throttleWaitMs(retryAfter, now()) } };
    if (status === 403 && unsupportedLocation(json)) return { ok: false, out: { problem: 'blocked', blockedCountry: true } };
    if (status < 200 || status >= 300) return { ok: false, out: { problem: 'failed', detail: `${method}: HTTP ${status}` } };
    if (json == null) return { ok: false, out: { problem: 'failed', detail: `${method}: ответ не JSON` } };
    return { ok: true, body: json };
  };
  const load = await post('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } });
  if (!load.ok) return load.out;
  const lb = load.body as { cloudaicompanionProject?: unknown } | null;
  const project = typeof lb?.cloudaicompanionProject === 'string' ? lb.cloudaicompanionProject : (lb?.cloudaicompanionProject as { id?: unknown } | undefined)?.id;
  const blockedCountry = unsupportedLocation(load.body);
  const plan = planOf(load.body);
  if (typeof project !== 'string' || !project) return { problem: blockedCountry ? 'blocked' : 'failed', blockedCountry, detail: 'loadCodeAssist: нет проекта' };
  const [summary, perModel] = await Promise.all([post('retrieveUserQuotaSummary', { project }), post('retrieveUserQuota', { project })]);
  if (!summary.ok && !perModel.ok) {
    const o = summary.out;
    return 'windows' in o ? o : { ...o, blockedCountry: blockedCountry || !!o.blockedCountry };
  }
  const windows = parseAgyQuota(summary.ok ? summary.body : null, perModel.ok ? perModel.body : null);
  if (!windows.length) return { problem: 'failed', blockedCountry, detail: 'в ответе Google нет окон квоты' };
  return { windows, plan, blockedCountry };
}
