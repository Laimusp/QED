/**
 * Shared multi-account metadata and path resolution (T-418).
 *
 * Lives in `src/shared/` so `src/server/`, `src/context/` and `src/skills/` can resolve account directories,
 * macOS Keychain service names, and isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME` paths without cross-importing modules.
 *
 * Security invariant: `~/.qed/accounts.json` stores ONLY non-secret metadata (labels, emails, plans, storage kind,
 * auth method, key hints). OAuth tokens and API keys live exclusively in isolated harness folders or the OS Keyring.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACCOUNT_ID_RE,
  AGENT_KINDS,
  isAccountAuthMethod,
  isAgentKind,
  type AccountAuthKind,
  type AccountAuthMethod,
  type AccountStorage,
  type AgentKind,
} from './api.js';
import { claudeHome, codexHome } from './journal.js';
import { qedHome } from './settings.js';

export const ACCOUNTS_FILE = 'accounts.json';
export const ACCOUNT_SECRETS_FILE = 'account-secrets.json';
export const ACCOUNTS_DIR = 'accounts';

export const SYSTEM_ACCOUNT_IDS: Record<AgentKind, string> = {
  claude: 'claude-system',
  codex: 'codex-system',
  antigravity: 'agy-system',
};

export interface StoredAccount {
  id: string;
  agent: AgentKind;
  label: string;
  storage: AccountStorage;
  auth_method: AccountAuthMethod;
  auth_kind: AccountAuthKind;
  email?: string;
  org?: string;
  workspace?: string;
  subject_id?: string;
  plan?: string;
  key_hint?: string;
  project_id?: string;
  auto_eligible: boolean;
  priority: number;
  created_at: string;
  last_used_at?: string;
}

export interface AccountPolicy {
  auto_switch: boolean;
}

export interface AccountsFile {
  version: 1;
  active: Record<AgentKind, string | null>;
  policy: Record<AgentKind, AccountPolicy>;
  accounts: StoredAccount[];
}

export function emptyAccountsFile(): AccountsFile {
  return {
    version: 1,
    active: { claude: null, codex: null, antigravity: null },
    policy: {
      claude: { auto_switch: false },
      codex: { auto_switch: false },
      antigravity: { auto_switch: false },
    },
    accounts: [],
  };
}

/** `<QED_HOME>/accounts.json` — metadata registry for saved harness accounts (no secrets). */
export function accountsPath(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): string {
  return path.join(qedHomeDir ?? qedHome(env), ACCOUNTS_FILE);
}

/** `<QED_HOME>/account-secrets.json` — file-backed keyring fallback (non-Windows / `QED_KEYSTORE=file` tests). */
export function accountSecretsPath(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): string {
  return path.join(qedHomeDir ?? qedHome(env), ACCOUNT_SECRETS_FILE);
}

/** `<QED_HOME>/accounts/` — root for isolated Claude Code (`CLAUDE_CONFIG_DIR`) and Codex (`CODEX_HOME`) folders. */
export function accountsDir(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): string {
  return path.join(qedHomeDir ?? qedHome(env), ACCOUNTS_DIR);
}

/** `<QED_HOME>/accounts/claude/<id>` — isolated `CLAUDE_CONFIG_DIR`. */
export function claudeAccountDir(id: string, env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): string {
  if (!ACCOUNT_ID_RE.test(id)) throw new Error(`недопустимый идентификатор аккаунта Claude: ${JSON.stringify(id)}`);
  return path.join(accountsDir(env, qedHomeDir), 'claude', id);
}

/** `<QED_HOME>/accounts/codex/<id>` — isolated `CODEX_HOME`. */
export function codexAccountDir(id: string, env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string): string {
  if (!ACCOUNT_ID_RE.test(id)) throw new Error(`недопустимый идентификатор аккаунта Codex: ${JSON.stringify(id)}`);
  return path.join(accountsDir(env, qedHomeDir), 'codex', id);
}

/**
 * macOS Keychain service name used by Claude Code:
 * default (`~/.claude`) → `'Claude Code-credentials'`;
 * custom `CLAUDE_CONFIG_DIR` → `'Claude Code-credentials-<sha256(resolvedPath)[:8]>'`.
 */
export function claudeKeychainService(configDir?: string | null): string {
  const trimmed = configDir?.trim();
  if (!trimmed) return 'Claude Code-credentials';
  const hash = createHash('sha256').update(path.resolve(trimmed)).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

export function defaultAuthKindForMethod(method: AccountAuthMethod): AccountAuthKind {
  switch (method) {
    case 'claudeai':
    case 'chatgpt':
    case 'chatgpt_device':
    case 'google_code':
    case 'google_browser':
      return 'subscription';
    case 'console':
      return 'console';
    case 'setup_token':
      return 'setup_token';
    case 'anthropic_api_key':
    case 'openai_api_key':
    case 'gemini_api_key':
      return 'api_key';
    case 'access_token':
      return 'access_token';
    case 'gcp_adc':
      return 'adc';
  }
}

export function methodSupportsQuota(method: AccountAuthMethod): boolean {
  return defaultAuthKindForMethod(method) === 'subscription';
}

const VALID_STORAGE = new Set<AccountStorage>(['system', 'isolated', 'keyring']);
const VALID_AUTH_KIND = new Set<AccountAuthKind>(['subscription', 'console', 'setup_token', 'api_key', 'access_token', 'adc']);

const optStr = (v: unknown, max = 200): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/[\r\n\t]+/g, ' ');
  return s ? s.slice(0, max) : undefined;
};

/** Normalizes untrusted JSON into a valid `AccountsFile` (strips unknown/secret fields, repairs bad pointers). */
export function normalizeAccountsFile(raw: unknown): AccountsFile {
  const out = emptyAccountsFile();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const o = raw as Record<string, unknown>;

  const seen = new Set<string>();
  if (Array.isArray(o.accounts)) {
    for (const item of o.accounts) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const a = item as Record<string, unknown>;
      const id = typeof a.id === 'string' ? a.id.trim() : '';
      if (!ACCOUNT_ID_RE.test(id)) continue;
      if (!isAgentKind(a.agent)) continue;
      const dedup = `${a.agent}:${id}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      const storage: AccountStorage = VALID_STORAGE.has(a.storage as AccountStorage)
        ? (a.storage as AccountStorage)
        : a.agent === 'antigravity'
          ? 'keyring'
          : 'isolated';
      const fallbackMethod: AccountAuthMethod =
        a.agent === 'claude' ? 'claudeai' : a.agent === 'codex' ? 'chatgpt' : 'google_code';
      const auth_method: AccountAuthMethod = isAccountAuthMethod(a.agent, a.auth_method) ? a.auth_method : fallbackMethod;
      const auth_kind: AccountAuthKind = VALID_AUTH_KIND.has(a.auth_kind as AccountAuthKind)
        ? (a.auth_kind as AccountAuthKind)
        : defaultAuthKindForMethod(auth_method);
      const label = optStr(a.label, 60) ?? optStr(a.email, 60) ?? 'Аккаунт';
      const created_at = typeof a.created_at === 'string' && a.created_at ? a.created_at : new Date().toISOString();
      const entry: StoredAccount = {
        id,
        agent: a.agent,
        label,
        storage,
        auth_method,
        auth_kind,
        auto_eligible: a.auto_eligible !== false,
        priority: typeof a.priority === 'number' && Number.isFinite(a.priority) ? Math.floor(a.priority) : out.accounts.length,
        created_at,
      };
      const email = optStr(a.email, 160);
      if (email) entry.email = email;
      const org = optStr(a.org, 120);
      if (org) entry.org = org;
      const workspace = optStr(a.workspace, 120);
      if (workspace) entry.workspace = workspace;
      const subject_id = optStr(a.subject_id, 160);
      if (subject_id) entry.subject_id = subject_id;
      const plan = optStr(a.plan, 80);
      if (plan) entry.plan = plan;
      const key_hint = optStr(a.key_hint, 40);
      if (key_hint) entry.key_hint = key_hint;
      const project_id = optStr(a.project_id, 120);
      if (project_id) entry.project_id = project_id;
      const last_used_at = optStr(a.last_used_at, 64);
      if (last_used_at) entry.last_used_at = last_used_at;
      out.accounts.push(entry);
    }
  }

  const activeRaw = o.active && typeof o.active === 'object' && !Array.isArray(o.active) ? (o.active as Record<string, unknown>) : {};
  const policyRaw = o.policy && typeof o.policy === 'object' && !Array.isArray(o.policy) ? (o.policy as Record<string, unknown>) : {};
  for (const agent of AGENT_KINDS) {
    const byAgent = out.accounts.filter((a) => a.agent === agent);
    const chosen = typeof activeRaw[agent] === 'string' ? activeRaw[agent].trim() : null;
    if (chosen && byAgent.some((a) => a.id === chosen)) out.active[agent] = chosen;
    else out.active[agent] = byAgent[0]?.id ?? null;

    const pol = policyRaw[agent];
    if (pol && typeof pol === 'object' && !Array.isArray(pol)) {
      out.policy[agent] = { auto_switch: (pol as { auto_switch?: unknown }).auto_switch === true };
    }
  }
  return out;
}

/** Reads and normalizes `<QED_HOME>/accounts.json`; missing or unreadable file → empty registry. */
export function readAccountsFile(file = accountsPath()): AccountsFile {
  try {
    return normalizeAccountsFile(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return emptyAccountsFile();
  }
}

/** Returns the directory path (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) for a stored Claude/Codex account, or `null` for system default. */
export function accountIsolatedDir(
  account: Pick<StoredAccount, 'id' | 'agent' | 'storage'>,
  env: NodeJS.ProcessEnv = process.env,
  qedHomeDir?: string,
): string | null {
  if (account.storage !== 'isolated') return null;
  if (account.agent === 'claude') return claudeAccountDir(account.id, env, qedHomeDir);
  if (account.agent === 'codex') return codexAccountDir(account.id, env, qedHomeDir);
  return null;
}

/**
 * Resolves `CLAUDE_CONFIG_DIR` / `CODEX_HOME` env overlay for an account id (or the active account when omitted).
 * Returns `{}` when using the default OS system folder or for Antigravity (which uses OS Keyring).
 */
export function accountEnvFor(
  agent: AgentKind,
  accountId?: string | null,
  opts: { file?: string; env?: NodeJS.ProcessEnv; qedHomeDir?: string } = {},
): Record<string, string> {
  if (agent === 'antigravity') return {};
  const env = opts.env ?? process.env;
  const qedDir = opts.qedHomeDir ?? (opts.file ? path.dirname(opts.file) : qedHome(env));
  const data = readAccountsFile(opts.file ?? accountsPath(env, qedDir));
  const id = accountId ?? data.active[agent];
  if (!id) return {};
  const acc = data.accounts.find((a) => a.agent === agent && a.id === id);
  if (!acc || acc.storage !== 'isolated') return {};
  const dir = accountIsolatedDir(acc, env, qedDir);
  if (!dir) return {};
  return agent === 'claude' ? { CLAUDE_CONFIG_DIR: dir } : { CODEX_HOME: dir };
}

/** Returns all unique Claude Code config homes (system + every isolated account dir) for stats indexing and `qed install`. */
export function allClaudeHomes(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string, file?: string): string[] {
  const qedDir = qedHomeDir ?? (file ? path.dirname(file) : qedHome(env));
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const abs = path.resolve(dir);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  add(claudeHome(env));
  const data = readAccountsFile(file ?? accountsPath(env, qedDir));
  for (const acc of data.accounts) {
    if (acc.agent === 'claude' && acc.storage === 'isolated') {
      add(claudeAccountDir(acc.id, env, qedDir));
    }
  }
  return out;
}

/** Returns all unique Codex homes (system + every isolated account dir) for stats indexing. */
export function allCodexHomes(env: NodeJS.ProcessEnv = process.env, qedHomeDir?: string, file?: string): string[] {
  const qedDir = qedHomeDir ?? (file ? path.dirname(file) : qedHome(env));
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const abs = path.resolve(dir);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  add(codexHome(env));
  const data = readAccountsFile(file ?? accountsPath(env, qedDir));
  for (const acc of data.accounts) {
    if (acc.agent === 'codex' && acc.storage === 'isolated') {
      add(codexAccountDir(acc.id, env, qedDir));
    }
  }
  return out;
}
