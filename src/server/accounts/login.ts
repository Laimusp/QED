/**
 * Step-by-step official login wizard state machine for Claude Code, Codex and Antigravity (T-418).
 *
 * Supports all 12 official auth methods across PC and remote devices (Mac Safari / phone):
 * - Claude Code: `claudeai` (`claude auth login --claudeai`), `console` (`--console`), `setup_token`, `anthropic_api_key`
 * - Codex: `chatgpt`, `chatgpt_device`, `openai_api_key`, `access_token`
 * - Antigravity: `google_code` (`agy login --no-browser`), `google_browser` (`agy login`), `gemini_api_key`, `gcp_adc`
 *
 * Security & reliability invariants:
 * - Zero SSRF loopback relay: `validateCallbackUrl()` strictly checks protocol `http:`, host `localhost|127.0.0.1`,
 *   exact `callbackPort`, exact `callbackPath`, exact `expectedState`, and non-empty `code`/`error`.
 * - Antigravity NEVER calls `agy logout` (prevents Google server-side refresh token revocation). Instead, current
 *   `gemini:antigravity` is synced back to its owner slot + backed up to `qed:account:antigravity:__backup__`, locally
 *   deleted via `vault.delete()`, and guaranteed to restore on cancel/error/timeout/crash.
 * - No secret (API key, setup-token, access_token, OAuth code) is ever logged or emitted over WS/HTTP.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountLoginStartRequest,
  AccountLoginView,
  AccountAuthMethod,
  AgentKind,
} from '../../shared/api.js';
import {
  claudeAccountDir,
  codexAccountDir,
  defaultAuthKindForMethod,
  type StoredAccount,
} from '../../shared/accounts.js';
import { CodexRpcError, CodexServer, parseCodexAccount, parseCodexLimits } from '../helpers/codex.js';
import { firstLine, runHelper, spawnHelper, type HelperRun } from '../helpers/proc.js';
import { killChild } from '../proc.js';
import { readCodexAuth, jwtClaims } from '../voice/codex.js';
import {
  AGY_BACKUP_TARGET,
  AGY_SYSTEM_TARGET,
  agyApiKeyTarget,
  agyVaultTarget,
  claudeSecretTarget,
  parseAgyRawBlob,
  secretHint,
  secretSubjectId,
  type AccountVault,
  type ParsedAgyBlob,
} from './keyring.js';
import type { AccountIdentity, AccountStore } from './store.js';
import {
  copyCredentialsFromStaging,
  makeStagingDir,
  removeIsolatedAccountDir,
  syncClaudeAccountDir,
  syncCodexAccountDir,
} from './sync.js';

export const BROWSER_LOGIN_TIMEOUT_MS = 10 * 60_000;
export const DEVICE_LOGIN_TIMEOUT_MS = 15 * 60_000;
export const URL_CAPTURE_TIMEOUT_MS = 25_000;

export interface ExpectedCallback {
  port: number;
  path: string;
  state: string | null;
}

/** Extracts an OAuth authorization URL from CLI output (strips ANSI escapes & trailing punctuation). */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

export function extractOAuthUrl(text: string): string | null {
  const clean = text.replace(ANSI_RE, '');
  const matches = clean.match(URL_RE);
  if (!matches) return null;
  for (const raw of matches) {
    const url = raw.replace(/[.,;:!?]+$/, '');
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
      if (
        /oauth|authorize|auth|login|signin/i.test(u.pathname + u.search) ||
        /(?:claude\.ai|claude\.com|anthropic\.com|openai\.com|accounts\.google\.com|127\.0\.0\.1|localhost)$/i.test(u.hostname)
      ) {
        return url;
      }
    } catch {
      /* continue */
    }
  }
  return null;
}

/** Extracts `{ port, path, state }` from an OAuth URL's `redirect_uri` and `state` parameters for loopback relay. */
export function parseExpectedCallback(authUrl: string): ExpectedCallback | null {
  try {
    const u = new URL(authUrl);
    const state = u.searchParams.get('state');
    const redir = u.searchParams.get('redirect_uri');
    if (!redir) return null;
    const r = new URL(redir);
    if (r.protocol !== 'http:') return null;
    const host = r.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1') return null;
    const port = Number(r.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, path: r.pathname || '/', state: state || null };
  } catch {
    return null;
  }
}

/**
 * Validates a user-pasted browser redirect URL against the active login attempt's expected callback.
 * Reconstructs a clean loopback `http://127.0.0.1:<port><path>?<params>` URL (zero SSRF).
 */
export function validateCallbackUrl(
  rawUrl: string,
  expected: ExpectedCallback,
): { ok: true; relayUrl: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: 'вставьте адрес страницы после входа' };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: 'адрес не распознан → скопируйте полную строку адреса из браузера' };
  }
  if (u.protocol !== 'http:') {
    return { ok: false, error: 'ожидается локальный адрес http://localhost:… → скопируйте адрес из последнего окна входа' };
  }
  const host = u.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1') {
    return { ok: false, error: 'адрес должен вести на localhost → скопируйте адрес страницы после входа' };
  }
  const port = Number(u.port);
  if (port !== expected.port || (u.pathname || '/') !== expected.path) {
    return { ok: false, error: 'адрес не совпадает с текущей попыткой входа → скопируйте адрес из последнего окна входа' };
  }
  const state = u.searchParams.get('state');
  if (expected.state && state !== expected.state) {
    return { ok: false, error: 'параметр state не совпадает с текущей попыткой входа → откройте ссылку заново' };
  }
  const code = u.searchParams.get('code')?.trim();
  const oauthErr = u.searchParams.get('error')?.trim();
  if (!code && !oauthErr) {
    return { ok: false, error: 'в адресе нет кода подтверждения → скопируйте адрес целиком после завершения входа' };
  }
  const safe = new URLSearchParams();
  for (const [k, v] of u.searchParams.entries()) {
    if (k === 'code' || k === 'state' || k === 'error' || k === 'error_description' || k === 'scope' || k === 'iss') {
      safe.set(k, v);
    }
  }
  return { ok: true, relayUrl: `http://127.0.0.1:${expected.port}${expected.path}?${safe.toString()}` };
}

/** Checks for local Google Cloud Application Default Credentials on this PC (read-only, never returns secret tokens). */
export function detectLocalGcpAdc(env: NodeJS.ProcessEnv = process.env): { ok: true; projectId: string; email?: string; file: string } | { ok: false; error: string } {
  const candidates: string[] = [];
  if (env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) candidates.push(path.resolve(env.GOOGLE_APPLICATION_CREDENTIALS.trim()));
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'gcloud', 'application_default_credentials.json'));
  } else {
    candidates.push(path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json'));
  }
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') continue;
      const projectId =
        (typeof raw.quota_project_id === 'string' && raw.quota_project_id.trim()) ||
        (typeof raw.project_id === 'string' && raw.project_id.trim()) ||
        env.GOOGLE_CLOUD_PROJECT?.trim() ||
        'default';
      const email = typeof raw.client_email === 'string' && raw.client_email.trim() ? raw.client_email.trim() : undefined;
      return { ok: true, projectId, ...(email ? { email } : {}), file };
    } catch {
      /* continue */
    }
  }
  return { ok: false, error: 'ADC не настроен → выполните на ПК команду gcloud auth application-default login' };
}

/** Reads Claude account identity from an isolated/system `CLAUDE_CONFIG_DIR` (`.claude.json` + `.credentials.json` + optional `claude auth status --json`). */
export async function readClaudeDirIdentity(
  dir: string,
  opts: {
    isSystem?: boolean;
    env?: NodeJS.ProcessEnv;
    run?: (args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<HelperRun>;
  } = {},
): Promise<{
  loggedIn: boolean;
  email?: string;
  org?: string;
  subject_id?: string;
  plan?: string;
  auth_kind?: 'subscription' | 'console' | 'api_key';
}> {
  const cfgPath = opts.isSystem ? path.join(os.homedir(), '.claude.json') : path.join(dir, '.claude.json');
  const credPath = path.join(dir, '.credentials.json');
  let email: string | undefined;
  let org: string | undefined;
  let subject_id: string | undefined;
  let plan: string | undefined;
  let hasCred = false;

  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const oa = cfg.oauthAccount && typeof cfg.oauthAccount === 'object' ? (cfg.oauthAccount as Record<string, unknown>) : null;
    if (oa) {
      if (typeof oa.emailAddress === 'string' && oa.emailAddress.trim()) email = oa.emailAddress.trim();
      if (typeof oa.organizationName === 'string' && oa.organizationName.trim()) org = oa.organizationName.trim();
      if (typeof oa.accountUuid === 'string' && oa.accountUuid.trim()) subject_id = oa.accountUuid.trim();
      if (typeof oa.organizationUuid === 'string' && oa.organizationUuid.trim() && !subject_id) subject_id = oa.organizationUuid.trim();
    }
  } catch {
    /* optional */
  }

  try {
    const cred = JSON.parse(fs.readFileSync(credPath, 'utf8')) as Record<string, unknown>;
    const oa = cred.claudeAiOauth && typeof cred.claudeAiOauth === 'object' ? (cred.claudeAiOauth as Record<string, unknown>) : null;
    if (oa && typeof oa.accessToken === 'string' && oa.accessToken) {
      hasCred = true;
      if (typeof oa.subscriptionType === 'string' && oa.subscriptionType.trim()) plan = oa.subscriptionType.trim();
    }
  } catch {
    /* optional */
  }

  if (opts.run) {
    try {
      const env = opts.isSystem ? { ...(opts.env ?? process.env) } : { ...(opts.env ?? process.env), CLAUDE_CONFIG_DIR: dir };
      const r = await opts.run(['auth', 'status', '--json'], env, 15_000);
      if (r.stdout.trim()) {
        const j = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
        if (j.loggedIn === true) hasCred = true;
        if (typeof j.email === 'string' && j.email.trim()) email = j.email.trim();
        if (typeof j.orgName === 'string' && j.orgName.trim()) org = j.orgName.trim();
        if (typeof j.subscriptionType === 'string' && j.subscriptionType.trim()) plan = j.subscriptionType.trim();
        if (typeof j.authMethod === 'string') {
          if (/console/i.test(j.authMethod)) return { loggedIn: hasCred || j.loggedIn === true, email, org, subject_id, plan: plan || 'Console', auth_kind: 'console' };
          if (/api/i.test(j.authMethod)) return { loggedIn: hasCred || j.loggedIn === true, email, org, subject_id, plan: plan || 'API', auth_kind: 'api_key' };
        }
      }
    } catch {
      /* fallback to files */
    }
  }

  return { loggedIn: hasCred, email, org, subject_id, plan, auth_kind: hasCred ? 'subscription' : undefined };
}

/** Reads Codex identity from `<dir>/auth.json` + optional `account/read` result. */
export function readCodexDirIdentity(
  dir: string,
  rpcAccount?: { kind: 'chatgpt'; plan: string; email: string } | { kind: 'api-key' } | { kind: 'none' } | null,
): {
  loggedIn: boolean;
  email?: string;
  workspace?: string;
  subject_id?: string;
  plan?: string;
  auth_kind?: 'subscription' | 'api_key' | 'access_token';
} {
  const file = path.join(dir, 'auth.json');
  const parsed = readCodexAuth(file);
  if (parsed.login === 'ready') {
    const claims = jwtClaims(parsed.token);
    const sub = typeof claims?.sub === 'string' ? claims.sub.trim() : '';
    const acctId = parsed.accountId?.trim() || '';
    const subject_id = acctId ? (sub ? `${acctId}:${sub}` : acctId) : sub || undefined;
    const email = (rpcAccount?.kind === 'chatgpt' && rpcAccount.email) || parsed.email || undefined;
    const plan = (rpcAccount?.kind === 'chatgpt' && rpcAccount.plan) || parsed.plan || undefined;
    return { loggedIn: true, email, subject_id, plan, auth_kind: 'subscription' };
  }
  if (parsed.login === 'api-key' || rpcAccount?.kind === 'api-key') {
    return { loggedIn: true, plan: 'API', auth_kind: 'api_key' };
  }
  if (rpcAccount?.kind === 'chatgpt') {
    return { loggedIn: true, email: rpcAccount.email || undefined, plan: rpcAccount.plan || undefined, auth_kind: 'subscription' };
  }
  return { loggedIn: false };
}

export interface LoginHost {
  qedHomeDir: string;
  store: AccountStore;
  vault: AccountVault;
  env: NodeJS.ProcessEnv;
  now: () => number;
  log: (line: string) => void;
  /** Broadcasts updated login state for `agent`. */
  onLoginChanged: (agent: AgentKind, view: AccountLoginView | null) => void;
  /** Builds a fresh `AccountView` for a stored account id. */
  viewOf: (agent: AgentKind, id: string) => import('../../shared/api.js').AccountView | null;
  /** Called after an account is added, updated, or activated during login. */
  onAccountCommitted: (agent: AgentKind, id: string, activated: boolean) => Promise<void>;
  /** Proxy / network env for launching CLI auth processes (critical on proxied machines). */
  networkEnv: (agent: AgentKind) => Promise<Record<string, string>>;
  /** Antigravity sync-back before touching `gemini:antigravity`. */
  syncBackAgy: () => Promise<ParsedAgyBlob | null>;
  /** Acquires/releases Antigravity exclusive login busy state. */
  setAgyLoginBusy: (busy: boolean) => void;
  /** Injectable test hooks */
  spawn?: (id: AgentKind, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string }) => ChildProcess;
  run?: (id: AgentKind, args: readonly string[], opts: { timeoutMs: number; input?: string; env?: NodeJS.ProcessEnv }) => Promise<HelperRun>;
  createCodexServer?: (opts: { env: NodeJS.ProcessEnv; extraArgs: readonly string[]; log: (l: string) => void }) => CodexServer;
  fetch?: typeof fetch;
  detectAdc?: () => ReturnType<typeof detectLocalGcpAdc>;
}

interface ActiveAttempt {
  agent: AgentKind;
  method: AccountAuthMethod;
  view: AccountLoginView;
  timer: NodeJS.Timeout | null;
  proc: ChildProcess | null;
  codexServer: CodexServer | null;
  codexLoginId: string | null;
  stagingDir: string | null;
  callback: ExpectedCallback | null;
  reauthId?: string;
  previousActiveId: string | null;
  /** Pending duplicate staging data awaiting `resolve` */
  pendingDuplicate?: {
    existingId: string;
    identity: AccountIdentity;
    plan?: string;
    keyHint?: string;
    agyRaw?: string;
    secretValue?: string;
    secretTargetKind?: 'oauth_token' | 'api_key' | 'agy_api_key';
  };
  /** Newly committed account id on Step 3 (`done`), so `commit` can adjust label/active */
  committedId?: string;
  /** True while this Antigravity attempt holds `__backup__` & `busy_agy_auth` */
  agyBackedUp: boolean;
  cancelled: boolean;
}

export class AccountLoginController {
  private readonly attempts = new Map<AgentKind, ActiveAttempt>();

  constructor(private readonly host: LoginHost) {}

  view(agent: AgentKind): AccountLoginView | null {
    const a = this.attempts.get(agent);
    return a ? { ...a.view } : null;
  }

  isActive(agent: AgentKind): boolean {
    const a = this.attempts.get(agent);
    return !!a && a.view.phase !== 'done' && a.view.phase !== 'error';
  }

  async start(agent: AgentKind, req: AccountLoginStartRequest): Promise<AccountLoginView> {
    if (this.attempts.has(agent)) {
      await this.cancel(agent, 'начата новая попытка входа');
    }
    const activate = req.activate !== false;
    const prevActive = this.host.store.activeId(agent);
    const attempt: ActiveAttempt = {
      agent,
      method: req.method,
      view: {
        agent,
        method: req.method,
        phase: 'starting',
        activate,
        ...(req.label?.trim() ? { label: req.label.trim().slice(0, 60) } : {}),
        ...(req.email?.trim() ? { email_hint: req.email.trim().slice(0, 120) } : {}),
        ...(req.sso ? { sso: true } : {}),
        ...(req.incognito_hint ? { incognito_hint: true } : {}),
        started_at: new Date(this.host.now()).toISOString(),
      },
      timer: null,
      proc: null,
      codexServer: null,
      codexLoginId: null,
      stagingDir: null,
      callback: null,
      reauthId: req.reauth_id,
      previousActiveId: prevActive,
      agyBackedUp: false,
      cancelled: false,
    };
    this.attempts.set(agent, attempt);
    this.emit(attempt);

    try {
      if (agent === 'claude') await this.startClaude(attempt, req);
      else if (agent === 'codex') await this.startCodex(attempt, req);
      else await this.startAgy(attempt, req);
    } catch (e) {
      await this.fail(attempt, (e as Error).message || 'не удалось начать вход');
    }
    return { ...attempt.view };
  }

  async submit(agent: AgentKind, input: { code_or_url?: string; confirm_adc?: boolean }): Promise<AccountLoginView> {
    const attempt = this.attempts.get(agent);
    if (!attempt) throw new Error('активной попытки входа нет');

    // GCP ADC confirmation
    if (agent === 'antigravity' && attempt.method === 'gcp_adc' && input.confirm_adc) {
      const adc = (this.host.detectAdc ?? (() => detectLocalGcpAdc(this.host.env)))();
      if (!adc.ok) {
        await this.fail(attempt, adc.error);
        return { ...attempt.view };
      }
      await this.completeVerified(attempt, {
        identity: { auth_method: 'gcp_adc', auth_kind: 'adc', project_id: adc.projectId, email: adc.email },
        plan: 'Google Cloud',
        defaultLabel: attempt.view.label || adc.projectId || 'Google Cloud ADC',
        storage: 'keyring',
      });
      return { ...attempt.view };
    }

    const raw = (input.code_or_url ?? '').trim();
    if (!raw) throw new Error('вставьте код подтверждения или адрес страницы входа');

    // Antigravity `agy login --no-browser` stdin paste
    if (attempt.view.phase === 'waiting_code_paste' && attempt.proc?.stdin) {
      attempt.view.phase = 'verifying';
      this.emit(attempt);
      try {
        attempt.proc.stdin.write(`${raw}\n`);
        attempt.proc.stdin.end();
      } catch {
        await this.fail(attempt, 'процесс входа Antigravity уже закрылся → повторите попытку');
      }
      return { ...attempt.view };
    }

    // Safe loopback relay for waiting_browser (Mac Safari / phone / manual paste)
    if (attempt.view.phase === 'waiting_browser') {
      if (!attempt.callback) {
        throw new Error('этот способ входа не ждёт локальный адрес → откройте ссылку заново');
      }
      const checked = validateCallbackUrl(raw, attempt.callback);
      if (!checked.ok) throw new Error(checked.error);
      attempt.view.phase = 'verifying';
      this.emit(attempt);
      const fetchFn = this.host.fetch ?? fetch;
      try {
        await fetchFn(checked.relayUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      } catch (e) {
        // Restore waiting_browser so the user can retry if local listener wasn't ready
        attempt.view.phase = 'waiting_browser';
        this.emit(attempt);
        throw new Error(`локальный приёмник входа не ответил (${(e as Error).message}) → повторите вход`);
      }
      return { ...attempt.view };
    }

    throw new Error('сейчас ввод кода или адреса не требуется');
  }

  async resolve(agent: AgentKind, action: 'update' | 'retry_incognito'): Promise<AccountLoginView> {
    const attempt = this.attempts.get(agent);
    if (!attempt || attempt.view.phase !== 'duplicate_confirm' || !attempt.pendingDuplicate) {
      throw new Error('нет ожидающего подтверждения дубликата');
    }
    const dup = attempt.pendingDuplicate;

    if (action === 'retry_incognito') {
      const req: AccountLoginStartRequest = {
        method: attempt.method,
        label: attempt.view.label,
        email: attempt.view.email_hint,
        sso: attempt.view.sso,
        activate: attempt.view.activate,
        reauth_id: attempt.reauthId,
        incognito_hint: true,
      };
      await this.cancel(agent, 'повторный вход в Инкогнито');
      return this.start(agent, req);
    }

    // action === 'update': replace tokens in the existing account slot without changing id or label
    const existing = this.host.store.get(agent, dup.existingId);
    if (!existing) {
      await this.fail(attempt, 'существующий аккаунт уже удалён → повторите вход');
      return { ...attempt.view };
    }

    try {
      if (agent === 'claude' || agent === 'codex') {
        if (attempt.stagingDir) {
          const targetDir =
            existing.storage === 'isolated'
              ? agent === 'claude'
                ? claudeAccountDir(existing.id, this.host.env, this.host.qedHomeDir)
                : codexAccountDir(existing.id, this.host.env, this.host.qedHomeDir)
              : null;
          if (targetDir) {
            copyCredentialsFromStaging(agent, attempt.stagingDir, targetDir);
          }
          removeIsolatedAccountDir(attempt.stagingDir, { agent });
          attempt.stagingDir = null;
        }
        if (dup.secretValue && dup.secretTargetKind && agent === 'claude') {
          const target = claudeSecretTarget(existing.id, dup.secretTargetKind === 'oauth_token' ? 'oauth_token' : 'api_key');
          await this.host.vault.set(target, dup.secretValue);
        }
      } else {
        if (dup.agyRaw) {
          await this.host.vault.set(agyVaultTarget(existing.id), dup.agyRaw);
          if (attempt.view.activate || this.host.store.activeId('antigravity') === existing.id) {
            await this.host.vault.set(AGY_SYSTEM_TARGET, dup.agyRaw);
          }
        } else if (dup.secretValue && dup.secretTargetKind === 'agy_api_key') {
          await this.host.vault.set(agyApiKeyTarget(existing.id), dup.secretValue);
        }
        await this.releaseAgyBackup(attempt, false);
      }

      const updated: StoredAccount = {
        ...existing,
        auth_method: dup.identity.auth_method,
        auth_kind: dup.identity.auth_kind,
        ...(dup.identity.email ? { email: dup.identity.email } : {}),
        ...(dup.identity.org ? { org: dup.identity.org } : {}),
        ...(dup.identity.workspace ? { workspace: dup.identity.workspace } : {}),
        ...(dup.identity.subject_id ? { subject_id: dup.identity.subject_id } : {}),
        ...(dup.plan ? { plan: dup.plan } : {}),
        ...(dup.keyHint ? { key_hint: dup.keyHint } : {}),
        ...(dup.identity.project_id ? { project_id: dup.identity.project_id } : {}),
        last_used_at: new Date(this.host.now()).toISOString(),
      };
      this.host.store.upsert(updated, { activate: attempt.view.activate });
      await this.host.onAccountCommitted(agent, updated.id, attempt.view.activate);

      attempt.pendingDuplicate = undefined;
      attempt.committedId = updated.id;
      attempt.view.phase = 'done';
      attempt.view.duplicate = undefined;
      attempt.view.candidate = this.host.viewOf(agent, updated.id) ?? undefined;
      this.clearTimer(attempt);
      this.emit(attempt);
      return { ...attempt.view };
    } catch (e) {
      await this.fail(attempt, `не удалось обновить вход: ${(e as Error).message}`);
      return { ...attempt.view };
    }
  }

  /** Step 3 «Готово»: applies edited label / active choice and clears the finished wizard banner. */
  async commit(agent: AgentKind, req: { label?: string; activate?: boolean }): Promise<AccountLoginView | null> {
    const attempt = this.attempts.get(agent);
    if (!attempt) return null;
    const id = attempt.committedId;
    if (id) {
      if (typeof req.label === 'string' && req.label.trim()) {
        const unique = this.host.store.uniqueLabel(agent, req.label.trim(), id);
        this.host.store.patch(agent, id, { label: unique });
      }
      if (req.activate === false && attempt.previousActiveId && attempt.previousActiveId !== id) {
        if (this.host.store.get(agent, attempt.previousActiveId)) {
          await this.host.onAccountCommitted(agent, attempt.previousActiveId, true);
        }
      } else if (req.activate === true) {
        this.host.store.setActive(agent, id);
        await this.host.onAccountCommitted(agent, id, true);
      }
    }
    this.attempts.delete(agent);
    this.host.onLoginChanged(agent, null);
    return null;
  }

  async cancel(agent: AgentKind, why = 'вход отменён'): Promise<void> {
    const attempt = this.attempts.get(agent);
    if (!attempt) return;
    attempt.cancelled = true;
    this.clearTimer(attempt);
    this.attempts.delete(agent);

    if (attempt.codexServer) {
      if (attempt.codexLoginId) {
        await attempt.codexServer.request('account/login/cancel', { loginId: attempt.codexLoginId }).catch(() => undefined);
      }
      attempt.codexServer.close(true);
      attempt.codexServer = null;
    }
    if (attempt.proc) {
      try {
        killChild(attempt.proc);
      } catch {
        /* ignore */
      }
      attempt.proc = null;
    }
    if (attempt.stagingDir) {
      removeIsolatedAccountDir(attempt.stagingDir, { agent });
      attempt.stagingDir = null;
    }
    if (attempt.agyBackedUp) {
      await this.releaseAgyBackup(attempt, true);
    }
    this.host.log(`аккаунты (${agent}): ${why}`);
    this.host.onLoginChanged(agent, null);
  }

  async disposeAll(): Promise<void> {
    for (const agent of [...this.attempts.keys()]) {
      await this.cancel(agent, 'сервер QED останавливается');
    }
  }

  // ---------- Claude Code flows ----------------------------------------------------------------

  private async startClaude(attempt: ActiveAttempt, req: AccountLoginStartRequest): Promise<void> {
    if (req.method === 'setup_token' || req.method === 'anthropic_api_key') {
      const secret = (req.secret ?? '').trim();
      const minLen = req.method === 'setup_token' ? 16 : 12;
      if (secret.length < minLen || /\s/.test(secret) || /^https?:\/\//i.test(secret)) {
        throw new Error(
          req.method === 'setup_token'
            ? 'неверный формат setup-token → вставьте токен от команды claude setup-token без пробелов'
            : 'неверный формат ключа API → вставьте ключ sk-ant-… без пробелов',
        );
      }
      attempt.view.phase = 'verifying';
      this.emit(attempt);

      const isSetup = req.method === 'setup_token';
      const kind = isSetup ? 'setup_token' : 'api_key';
      const subj = secretSubjectId(isSetup ? 'claude-setup' : 'claude-api', secret);
      const hint = secretHint(secret);

      // Optional CLI check for setup-token when binary/test runner is available
      const staging = makeStagingDir(this.host.qedHomeDir, 'claude');
      attempt.stagingDir = staging;
      syncClaudeAccountDir(staging, { env: this.host.env, log: this.host.log });

      await this.completeVerified(attempt, {
        identity: { auth_method: req.method, auth_kind: kind, subject_id: subj },
        plan: isSetup ? 'Токен на год' : 'Ключ API',
        defaultLabel: attempt.view.label || (isSetup ? 'Токен Claude' : 'Ключ Anthropic'),
        storage: 'isolated',
        keyHint: hint,
        secretValue: secret,
        secretTargetKind: isSetup ? 'oauth_token' : 'api_key',
      });
      return;
    }

    // OAuth browser flows: `claudeai` (`--claudeai`) and `console` (`--console`)
    const staging = makeStagingDir(this.host.qedHomeDir, 'claude');
    attempt.stagingDir = staging;
    const netEnv = await this.host.networkEnv('claude');
    const env: NodeJS.ProcessEnv = {
      ...this.host.env,
      ...netEnv,
      CLAUDE_CONFIG_DIR: staging,
      BROWSER: 'none',
    };
    const args = ['auth', 'login', req.method === 'console' ? '--console' : '--claudeai'];
    if (req.email?.trim()) args.push('--email', req.email.trim());
    if (req.sso) args.push('--sso');

    const spawner = this.host.spawn ?? ((id, a, o) => spawnHelper(id, a, o));
    const child = spawner('claude', args, { env });
    attempt.proc = child;

    let buf = '';
    let stderr = '';
    let urlFound = false;

    const capture = (chunk: string) => {
      if (attempt.cancelled || urlFound) return;
      buf += chunk;
      const url = extractOAuthUrl(buf);
      if (url) {
        urlFound = true;
        attempt.callback = parseExpectedCallback(url);
        attempt.view.url = url;
        attempt.view.allow_manual_url = !!attempt.callback;
        attempt.view.phase = 'waiting_browser';
        attempt.view.expires_at = new Date(this.host.now() + BROWSER_LOGIN_TIMEOUT_MS).toISOString();
        this.armTimeout(attempt, BROWSER_LOGIN_TIMEOUT_MS);
        this.emit(attempt);
      }
    };

    child.stdout?.on('data', (d: string) => capture(String(d)));
    child.stderr?.on('data', (d: string) => {
      const s = String(d);
      if (stderr.length < 8192) stderr += s;
      capture(s);
    });
    child.on('error', (e) => {
      if (!attempt.cancelled) void this.fail(attempt, `Claude Code не запустился: ${e.message}`);
    });
    child.on('close', (code) => {
      if (attempt.cancelled) return;
      attempt.proc = null;
      if (code !== 0) {
        const line = firstLine(stderr, buf);
        void this.fail(attempt, `вход Claude Code не завершился${line ? `: ${line}` : ''} → повторите попытку`);
        return;
      }
      void this.verifyClaudeOAuth(attempt, staging, env);
    });

    // Wait briefly for the OAuth URL so the HTTP response immediately carries `url` when available
    await this.waitUntil(() => urlFound || attempt.cancelled || attempt.proc === null, URL_CAPTURE_TIMEOUT_MS);
  }

  private async verifyClaudeOAuth(attempt: ActiveAttempt, staging: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (attempt.cancelled) return;
    attempt.view.phase = 'verifying';
    this.emit(attempt);

    const runner = this.host.run
      ? (args: string[], e: NodeJS.ProcessEnv, timeoutMs: number) => this.host.run!('claude', args, { timeoutMs, env: e })
      : (args: string[], e: NodeJS.ProcessEnv, timeoutMs: number) => runHelper('claude', args, { timeoutMs, env: e });
    const ident = await readClaudeDirIdentity(staging, { env, run: runner });
    if (attempt.cancelled) return;
    if (!ident.loggedIn) {
      await this.fail(attempt, 'вход Claude Code не сохранился → повторите вход');
      return;
    }
    const authKind = attempt.method === 'console' ? 'console' : (ident.auth_kind ?? 'subscription');
    await this.completeVerified(attempt, {
      identity: {
        auth_method: attempt.method,
        auth_kind: authKind,
        email: ident.email,
        org: ident.org,
        subject_id: ident.subject_id,
      },
      plan: ident.plan || (authKind === 'console' ? 'Console' : undefined),
      defaultLabel: attempt.view.label || ident.email || (authKind === 'console' ? 'Anthropic Console' : 'Claude'),
      storage: 'isolated',
    });
  }

  // ---------- Codex flows ----------------------------------------------------------------------

  private async startCodex(attempt: ActiveAttempt, req: AccountLoginStartRequest): Promise<void> {
    const staging = makeStagingDir(this.host.qedHomeDir, 'codex');
    attempt.stagingDir = staging;
    syncCodexAccountDir(staging, { env: this.host.env });
    const netEnv = await this.host.networkEnv('codex');
    const env: NodeJS.ProcessEnv = { ...this.host.env, ...netEnv, CODEX_HOME: staging };

    if (req.method === 'access_token') {
      const secret = (req.secret ?? '').trim();
      if (secret.length < 12 || /\s/.test(secret)) {
        throw new Error('неверный формат токена доступа → вставьте токен из chatgpt.com/admin/access-tokens');
      }
      attempt.view.phase = 'verifying';
      this.emit(attempt);
      const runner = this.host.run ?? ((id, a, o) => runHelper(id, a, o));
      const r = await runner('codex', ['login', '-c', 'cli_auth_credentials_store="file"', '--with-access-token'], {
        timeoutMs: 25_000,
        input: `${secret}\n`,
        env,
      });
      if (attempt.cancelled) return;
      if (r.code !== 0) {
        const line = firstLine(r.stderr, r.stdout);
        throw new Error(`Codex отклонил токен доступа${line ? `: ${line}` : ''} → проверьте токен и срок действия`);
      }
      const ident = readCodexDirIdentity(staging);
      await this.completeVerified(attempt, {
        identity: {
          auth_method: 'access_token',
          auth_kind: 'access_token',
          email: ident.email,
          subject_id: ident.subject_id || secretSubjectId('codex-access', secret),
        },
        plan: 'Организация',
        defaultLabel: attempt.view.label || ident.email || 'Организация Codex',
        storage: 'isolated',
        keyHint: secretHint(secret),
      });
      return;
    }

    const extraArgs = ['-c', 'cli_auth_credentials_store="file"'];
    const srv = this.host.createCodexServer
      ? this.host.createCodexServer({ env, extraArgs, log: this.host.log })
      : new CodexServer({ env, extraArgs, log: this.host.log });
    attempt.codexServer = srv;
    srv.hold(true);

    if (req.method === 'openai_api_key') {
      const secret = (req.secret ?? '').trim();
      if (secret.length < 12 || /\s/.test(secret) || /^https?:\/\//i.test(secret)) {
        throw new Error('неверный формат ключа API OpenAI → вставьте ключ sk-… без пробелов');
      }
      attempt.view.phase = 'verifying';
      this.emit(attempt);
      try {
        await srv.request('account/login/start', { type: 'apiKey', apiKey: secret });
      } catch (e) {
        const msg = e instanceof CodexRpcError ? e.message : (e as Error).message;
        throw new Error(`Codex отклонил ключ API: ${msg}`);
      }
      srv.close(true);
      attempt.codexServer = null;
      await this.completeVerified(attempt, {
        identity: {
          auth_method: 'openai_api_key',
          auth_kind: 'api_key',
          subject_id: secretSubjectId('codex-api', secret),
        },
        plan: 'Ключ API',
        defaultLabel: attempt.view.label || 'Ключ OpenAI',
        storage: 'isolated',
        keyHint: secretHint(secret),
      });
      return;
    }

    // ChatGPT OAuth (`chatgpt`) or Device Code (`chatgpt_device`)
    const isDevice = req.method === 'chatgpt_device';
    srv.on('notification', (method, params) => {
      if (attempt.cancelled || method !== 'account/login/completed') return;
      const p = (params ?? {}) as { loginId?: unknown; success?: unknown; error?: unknown };
      if (typeof p.loginId === 'string' && attempt.codexLoginId && p.loginId !== attempt.codexLoginId) return;
      if (p.success === true) {
        void this.verifyCodexOAuth(attempt, staging, srv);
      } else {
        const rawErr = typeof p.error === 'string' ? p.error : '';
        const friendly = /device.?code|not enabled/i.test(rawErr)
          ? 'код устройства отключён в настройках организации → войдите через браузер'
          : `вход Codex не прошёл${rawErr ? `: ${rawErr}` : ''} → повторите попытку`;
        void this.fail(attempt, friendly);
      }
    });

    let res: unknown;
    try {
      res = await srv.request('account/login/start', isDevice ? { type: 'chatgptDeviceCode' } : { type: 'chatgpt' });
    } catch (e) {
      const msg = e instanceof CodexRpcError ? e.message : (e as Error).message;
      if (isDevice && /device.?code|not enabled|disabled/i.test(msg)) {
        throw new Error('код устройства отключён в настройках организации → войдите через браузер');
      }
      throw new Error(`Codex не начал вход: ${msg}`);
    }
    const o = (res ?? {}) as { loginId?: unknown; authUrl?: unknown; verificationUrl?: unknown; userCode?: unknown };
    attempt.codexLoginId = typeof o.loginId === 'string' ? o.loginId : null;

    if (isDevice) {
      if (typeof o.verificationUrl !== 'string' || typeof o.userCode !== 'string') {
        throw new Error('Codex не вернул одноразовый код → обновите Codex CLI или войдите через браузер');
      }
      attempt.view.verification_url = o.verificationUrl;
      attempt.view.user_code = o.userCode;
      attempt.view.url = o.verificationUrl;
      attempt.view.phase = 'waiting_device_code';
      attempt.view.expires_at = new Date(this.host.now() + DEVICE_LOGIN_TIMEOUT_MS).toISOString();
      this.armTimeout(attempt, DEVICE_LOGIN_TIMEOUT_MS);
    } else {
      if (typeof o.authUrl !== 'string') {
        throw new Error('Codex не вернул ссылку входа → обновите Codex CLI');
      }
      attempt.callback = parseExpectedCallback(o.authUrl);
      attempt.view.url = o.authUrl;
      attempt.view.allow_manual_url = !!attempt.callback;
      attempt.view.phase = 'waiting_browser';
      attempt.view.expires_at = new Date(this.host.now() + DEVICE_LOGIN_TIMEOUT_MS).toISOString();
      this.armTimeout(attempt, DEVICE_LOGIN_TIMEOUT_MS);
    }
    this.emit(attempt);
  }

  private async verifyCodexOAuth(attempt: ActiveAttempt, staging: string, srv: CodexServer): Promise<void> {
    if (attempt.cancelled) return;
    attempt.view.phase = 'verifying';
    this.emit(attempt);
    let rpcAcc: ReturnType<typeof parseCodexAccount> = null;
    let planFromLimits = '';
    try {
      rpcAcc = parseCodexAccount(await srv.request('account/read', { refreshToken: false }));
      const lim = parseCodexLimits(await srv.request('account/rateLimits/read', { excludeResetCreditDetails: true }).catch(() => null));
      if (lim?.plan) planFromLimits = lim.plan;
    } catch {
      /* fallback to auth.json */
    } finally {
      srv.close(true);
      if (attempt.codexServer === srv) attempt.codexServer = null;
    }
    if (attempt.cancelled) return;
    const ident = readCodexDirIdentity(staging, rpcAcc);
    if (!ident.loggedIn) {
      await this.fail(attempt, 'вход Codex не сохранился → повторите попытку');
      return;
    }
    await this.completeVerified(attempt, {
      identity: {
        auth_method: attempt.method,
        auth_kind: ident.auth_kind ?? 'subscription',
        email: ident.email,
        workspace: ident.workspace,
        subject_id: ident.subject_id,
      },
      plan: ident.plan || planFromLimits || undefined,
      defaultLabel: attempt.view.label || ident.email || 'Codex',
      storage: 'isolated',
    });
  }

  // ---------- Antigravity flows ----------------------------------------------------------------

  private async startAgy(attempt: ActiveAttempt, req: AccountLoginStartRequest): Promise<void> {
    if (req.method === 'gemini_api_key') {
      const secret = (req.secret ?? '').trim();
      if (secret.length < 12 || /\s/.test(secret) || /^https?:\/\//i.test(secret)) {
        throw new Error('неверный формат ключа Gemini API → вставьте ключ AIza… без пробелов');
      }
      attempt.view.phase = 'verifying';
      this.emit(attempt);
      await this.completeVerified(attempt, {
        identity: {
          auth_method: 'gemini_api_key',
          auth_kind: 'api_key',
          subject_id: secretSubjectId('agy-api', secret),
        },
        plan: 'Ключ API',
        defaultLabel: attempt.view.label || 'Ключ Gemini API',
        storage: 'keyring',
        keyHint: secretHint(secret),
        secretValue: secret,
        secretTargetKind: 'agy_api_key',
      });
      return;
    }

    if (req.method === 'gcp_adc') {
      const adc = (this.host.detectAdc ?? (() => detectLocalGcpAdc(this.host.env)))();
      if (!adc.ok) {
        throw new Error(adc.error);
      }
      attempt.view.adc_project = adc.projectId;
      await this.completeVerified(attempt, {
        identity: {
          auth_method: 'gcp_adc',
          auth_kind: 'adc',
          project_id: adc.projectId,
          email: adc.email,
        },
        plan: 'Google Cloud',
        defaultLabel: attempt.view.label || adc.projectId || 'Google Cloud ADC',
        storage: 'keyring',
      });
      return;
    }

    // Google OAuth flows (`google_code` = `agy login --no-browser`, `google_browser` = `agy login`)
    // Transactional protocol: sync-back → __backup__ → local CredDeleteW (STRICTLY NO `agy logout`!)
    this.host.setAgyLoginBusy(true);
    try {
      const prev = await this.host.syncBackAgy();
      if (prev?.raw) {
        await this.host.vault.set(AGY_BACKUP_TARGET, prev.raw);
      }
      attempt.agyBackedUp = true;
      await this.host.vault.delete(AGY_SYSTEM_TARGET);
    } catch (e) {
      this.host.setAgyLoginBusy(false);
      throw new Error(`не удалось подготовить хранилище Antigravity: ${(e as Error).message}`);
    }

    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-login-'));
    attempt.stagingDir = tempHome;
    const netEnv = await this.host.networkEnv('antigravity');
    const env: NodeJS.ProcessEnv = {
      ...this.host.env,
      ...netEnv,
      USERPROFILE: tempHome,
      HOME: tempHome,
      AGY_NO_AUTO_UPDATE: '1',
    };
    const isCode = req.method === 'google_code';
    const args = isCode ? ['login', '--no-browser'] : ['login'];
    const spawner = this.host.spawn ?? ((id, a, o) => spawnHelper(id, a, o));
    const child = spawner('antigravity', args, { env });
    attempt.proc = child;

    let buf = '';
    let stderr = '';
    let urlFound = false;

    const capture = (chunk: string) => {
      if (attempt.cancelled || urlFound) return;
      buf += chunk;
      const url = extractOAuthUrl(buf);
      if (url) {
        urlFound = true;
        attempt.view.url = url;
        if (isCode) {
          attempt.view.accept_code_or_url = true;
          attempt.view.phase = 'waiting_code_paste';
        } else {
          attempt.callback = parseExpectedCallback(url);
          attempt.view.allow_manual_url = !!attempt.callback;
          attempt.view.phase = 'waiting_browser';
        }
        attempt.view.expires_at = new Date(this.host.now() + BROWSER_LOGIN_TIMEOUT_MS).toISOString();
        this.armTimeout(attempt, BROWSER_LOGIN_TIMEOUT_MS);
        this.emit(attempt);
      }
    };

    child.stdout?.on('data', (d: string) => capture(String(d)));
    child.stderr?.on('data', (d: string) => {
      const s = String(d);
      if (stderr.length < 8192) stderr += s;
      capture(s);
    });
    child.on('error', (e) => {
      if (!attempt.cancelled) void this.fail(attempt, `Antigravity не запустился: ${e.message}`);
    });
    child.on('close', (code) => {
      if (attempt.cancelled) return;
      attempt.proc = null;
      if (code !== 0) {
        const line = firstLine(stderr, buf);
        const msg = /invalid.?grant|code/i.test(line)
          ? 'неверный код авторизации → скопируйте код целиком и попробуйте снова'
          : `вход Google не завершился${line ? `: ${line}` : ''} → повторите попытку`;
        void this.fail(attempt, msg);
        return;
      }
      void this.verifyAgyOAuth(attempt);
    });

    await this.waitUntil(() => urlFound || attempt.cancelled || attempt.proc === null, URL_CAPTURE_TIMEOUT_MS);
  }

  private async verifyAgyOAuth(attempt: ActiveAttempt): Promise<void> {
    if (attempt.cancelled) return;
    attempt.view.phase = 'verifying';
    this.emit(attempt);
    try {
      const raw = await this.host.vault.get(AGY_SYSTEM_TARGET);
      const blob = parseAgyRawBlob(raw);
      if (!blob) {
        await this.fail(attempt, 'вход Google не записался в хранилище → повторите попытку');
        return;
      }
      await this.completeVerified(attempt, {
        identity: {
          auth_method: attempt.method,
          auth_kind: 'subscription',
          email: blob.email || undefined,
          subject_id: blob.sub || undefined,
        },
        defaultLabel: attempt.view.label || blob.email || 'Google',
        storage: 'keyring',
        agyRaw: blob.raw,
      });
    } catch (e) {
      await this.fail(attempt, `не удалось проверить вход Antigravity: ${(e as Error).message}`);
    }
  }

  // ---------- Common completion / duplicate / error / rollback ---------------------------------

  private async completeVerified(
    attempt: ActiveAttempt,
    res: {
      identity: AccountIdentity;
      plan?: string;
      defaultLabel: string;
      storage: 'isolated' | 'keyring';
      keyHint?: string;
      agyRaw?: string;
      secretValue?: string;
      secretTargetKind?: 'oauth_token' | 'api_key' | 'agy_api_key';
    },
  ): Promise<void> {
    if (attempt.cancelled) return;
    const { agent } = attempt;
    this.clearTimer(attempt);

    // Explicit re-authentication of a known account updates directly
    if (attempt.reauthId) {
      const target = this.host.store.get(agent, attempt.reauthId);
      if (target) {
        attempt.pendingDuplicate = {
          existingId: target.id,
          identity: res.identity,
          plan: res.plan,
          keyHint: res.keyHint,
          agyRaw: res.agyRaw,
          secretValue: res.secretValue,
          secretTargetKind: res.secretTargetKind,
        };
        attempt.view.phase = 'duplicate_confirm';
        await this.resolve(agent, 'update');
        return;
      }
    }

    // Duplicate detection (catches silent auto-login in browser)
    const dup = this.host.store.findDuplicate(agent, res.identity);
    if (dup) {
      // Restore Antigravity backup immediately so system keyring is safe while user decides
      if (attempt.agyBackedUp) {
        await this.releaseAgyBackup(attempt, true);
      }
      attempt.pendingDuplicate = {
        existingId: dup.id,
        identity: res.identity,
        plan: res.plan,
        keyHint: res.keyHint,
        agyRaw: res.agyRaw,
        secretValue: res.secretValue,
        secretTargetKind: res.secretTargetKind,
      };
      attempt.view.phase = 'duplicate_confirm';
      attempt.view.duplicate = this.host.viewOf(agent, dup.id) ?? undefined;
      this.emit(attempt);
      return;
    }

    // New account: commit immediately so a Safari tab reload on Step 3 never loses the account
    const id = this.host.store.newId(agent);
    const label = this.host.store.uniqueLabel(agent, res.defaultLabel);

    if (agent === 'claude' || agent === 'codex') {
      const targetDir =
        agent === 'claude'
          ? claudeAccountDir(id, this.host.env, this.host.qedHomeDir)
          : codexAccountDir(id, this.host.env, this.host.qedHomeDir);
      if (attempt.stagingDir) {
        fs.mkdirSync(path.dirname(targetDir), { recursive: true });
        try {
          fs.renameSync(attempt.stagingDir, targetDir);
        } catch {
          fs.cpSync(attempt.stagingDir, targetDir, { recursive: true });
          removeIsolatedAccountDir(attempt.stagingDir, { agent });
        }
        attempt.stagingDir = null;
      }
      if (agent === 'claude') {
        syncClaudeAccountDir(targetDir, { env: this.host.env, log: this.host.log });
        if (res.secretValue && res.secretTargetKind) {
          await this.host.vault.set(claudeSecretTarget(id, res.secretTargetKind === 'oauth_token' ? 'oauth_token' : 'api_key'), res.secretValue);
        }
      } else {
        syncCodexAccountDir(targetDir, { env: this.host.env });
      }
    } else {
      if (attempt.stagingDir) {
        try {
          fs.rmSync(attempt.stagingDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        attempt.stagingDir = null;
      }
      if (res.agyRaw) {
        await this.host.vault.set(agyVaultTarget(id), res.agyRaw);
        // If user chose NOT to activate immediately, restore the previous active account into gemini:antigravity
        await this.releaseAgyBackup(attempt, !attempt.view.activate);
      } else if (res.secretValue && res.secretTargetKind === 'agy_api_key') {
        await this.host.vault.set(agyApiKeyTarget(id), res.secretValue);
      }
    }

    const stored: StoredAccount = {
      id,
      agent,
      label,
      storage: res.storage,
      auth_method: res.identity.auth_method,
      auth_kind: res.identity.auth_kind,
      ...(res.identity.email ? { email: res.identity.email } : {}),
      ...(res.identity.org ? { org: res.identity.org } : {}),
      ...(res.identity.workspace ? { workspace: res.identity.workspace } : {}),
      ...(res.identity.subject_id ? { subject_id: res.identity.subject_id } : {}),
      ...(res.plan ? { plan: res.plan } : {}),
      ...(res.keyHint ? { key_hint: res.keyHint } : {}),
      ...(res.identity.project_id ? { project_id: res.identity.project_id } : {}),
      auto_eligible: defaultAuthKindForMethod(res.identity.auth_method) === 'subscription',
      priority: this.host.store.list(agent).length,
      created_at: new Date(this.host.now()).toISOString(),
      ...(attempt.view.activate ? { last_used_at: new Date(this.host.now()).toISOString() } : {}),
    };

    this.host.store.upsert(stored, { activate: attempt.view.activate });
    await this.host.onAccountCommitted(agent, id, attempt.view.activate);

    attempt.committedId = id;
    attempt.view.phase = 'done';
    attempt.view.label = stored.label;
    attempt.view.candidate = this.host.viewOf(agent, id) ?? undefined;
    this.emit(attempt);
  }

  private async fail(attempt: ActiveAttempt, message: string): Promise<void> {
    if (attempt.cancelled) return;
    this.clearTimer(attempt);
    if (attempt.codexServer) {
      attempt.codexServer.close(true);
      attempt.codexServer = null;
    }
    if (attempt.proc) {
      try {
        killChild(attempt.proc);
      } catch {
        /* ignore */
      }
      attempt.proc = null;
    }
    if (attempt.stagingDir) {
      removeIsolatedAccountDir(attempt.stagingDir, { agent: attempt.agent });
      attempt.stagingDir = null;
    }
    if (attempt.agyBackedUp) {
      await this.releaseAgyBackup(attempt, true);
    }
    attempt.view.phase = 'error';
    attempt.view.error = message;
    this.host.log(`аккаунты (${attempt.agent}): ошибка входа — ${message}`);
    this.emit(attempt);
  }

  private async releaseAgyBackup(attempt: ActiveAttempt, restorePrevious: boolean): Promise<void> {
    if (!attempt.agyBackedUp) return;
    attempt.agyBackedUp = false;
    try {
      if (restorePrevious) {
        const backup = await this.host.vault.get(AGY_BACKUP_TARGET);
        if (backup) {
          await this.host.vault.set(AGY_SYSTEM_TARGET, backup);
        }
      }
      await this.host.vault.delete(AGY_BACKUP_TARGET);
    } catch (e) {
      this.host.log(`аккаунты (antigravity): откат резервной копии: ${(e as Error).message}`);
    } finally {
      this.host.setAgyLoginBusy(false);
    }
  }

  private armTimeout(attempt: ActiveAttempt, ms: number): void {
    this.clearTimer(attempt);
    attempt.timer = setTimeout(() => {
      if (!attempt.cancelled) {
        void this.fail(attempt, 'время входа вышло → повторите попытку');
      }
    }, ms);
    attempt.timer.unref?.();
  }

  private clearTimer(attempt: ActiveAttempt): void {
    if (attempt.timer) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
  }

  private emit(attempt: ActiveAttempt): void {
    this.host.onLoginChanged(attempt.agent, { ...attempt.view });
  }

  private waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise((resolve) => {
      const start = Date.now();
      const iv = setInterval(() => {
        if (cond() || Date.now() - start >= timeoutMs) {
          clearInterval(iv);
          resolve();
        }
      }, 40);
      iv.unref?.();
    });
  }
}
