/**
 * Unified `AccountManager` for Claude Code, Codex and Antigravity official accounts (T-418).
 *
 * Hybrid isolation strategy:
 * - Claude Code: isolated `CLAUDE_CONFIG_DIR` (`<QED_HOME>/accounts/claude/<id>/`); `~/.claude` stays system account.
 * - Codex: isolated `CODEX_HOME` (`<QED_HOME>/accounts/codex/<id>/`) + forced `cli_auth_credentials_store="file"`;
 *   `~/.codex` stays system account.
 * - Antigravity: OS Keyring vault (`qed:account:antigravity:<id>`) + serialized swap of `gemini:antigravity` under
 *   `agyAuthLock` with strict email/sub sync-back, crash-recovery `__backup__`, and strict prohibition on `agy logout`.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_KINDS,
  type AccountImportLocalRequest,
  type AccountLocalDetected,
  type AccountLoginCommitRequest,
  type AccountLoginResolveRequest,
  type AccountLoginStartRequest,
  type AccountLoginSubmitRequest,
  type AccountLoginView,
  type AccountPatchRequest,
  type AccountQuotaSummary,
  type AccountQuotaWindow,
  type AccountStatus,
  type AccountSwitchResponse,
  type AccountView,
  type AccountsResponse,
  type AgentAccountsGroup,
  type AgentKind,
  type HelperLimits,
  type LimitsResponse,
  type LiveLimitWindow,
  type ServerMessage,
} from '../../shared/api.js';
import {
  SYSTEM_ACCOUNT_IDS,
  accountIsolatedDir,
  accountsPath,
  allClaudeHomes,
  allCodexHomes,
  claudeAccountDir,
  codexAccountDir,
  methodSupportsQuota,
  type StoredAccount,
} from '../../shared/accounts.js';
import { claudeHome, codexHome } from '../../shared/journal.js';
import { qedHome } from '../../shared/settings.js';
import { CodexLimits, type LimitsRequest } from '../codex/limits.js';
import { fetchAgyQuota, GEMINI_GROUP } from '../helpers/agy.js';
import { CodexServer, parseCodexAccount, parseCodexLimits } from '../helpers/codex.js';
import { locateHelper, type HelperRun } from '../helpers/proc.js';
import { LimitsService, readClaudeLogin } from '../limits.js';
import { agentNetworkEnv } from '../providers/agent-network.js';
import {
  AGY_BACKUP_TARGET,
  AGY_SYSTEM_TARGET,
  AsyncMutex,
  agyApiKeyTarget,
  agyVaultTarget,
  claudeSecretTarget,
  defaultAccountVault,
  isAgyBlobFresher,
  parseAgyRawBlob,
  type AccountVault,
  type ParsedAgyBlob,
} from './keyring.js';
import {
  AccountLoginController,
  detectLocalGcpAdc,
  readClaudeDirIdentity,
  readCodexDirIdentity,
} from './login.js';
import { AccountStore } from './store.js';
import {
  claudeAccountKeyHelper,
  removeIsolatedAccountDir,
  sweepStagingDirs,
  syncClaudeAccountDir,
  syncCodexAccountDir,
} from './sync.js';

export class AccountRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AccountRefusal';
  }
}

export interface LaunchAccountResolution {
  accountId: string | null;
  account: StoredAccount | null;
  /** Env overlay (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CLAUDE_CODE_OAUTH_TOKEN`, `GEMINI_API_KEY`, `AGY_ADC_AUTH`). */
  env: Record<string, string>;
  /** For Claude Code `anthropic_api_key` accounts (`--settings.apiKeyHelper`). */
  keyHelper?: string;
  /** Set when opt-in auto-switch moved new launches from an exhausted account to a free one. */
  switchedFrom?: StoredAccount;
}

export interface AccountManagerOptions {
  qedHomeDir?: string;
  settingsFile?: string;
  env?: NodeJS.ProcessEnv;
  vault?: AccountVault;
  now?: () => number;
  log?: (line: string) => void;
  broadcast?: (msg: ServerMessage) => void;
  /** Counts live sessions bound to `(agent, accountId)` (or system default when `account_id` absent). */
  liveSessionsCount?: (agent: AgentKind, accountId: string) => number;
  /** True when `(agent, accountId)` is currently asleep at its limit gate. */
  isAccountAsleep?: (agent: AgentKind, accountId: string) => boolean;
  /** Called when active account switches or accounts change (invalidates model caches, refreshes stats paths, etc.). */
  onAccountChanged?: (agent: AgentKind, activeId: string | null, reason: 'switch' | 'commit' | 'remove' | 'auto-switch') => void;
  /** Called when opt-in auto-switch selects a spare account for a new launch. */
  onAutoSwitched?: (agent: AgentKind, from: StoredAccount, to: StoredAccount) => void;
  /** Injectable test hooks */
  fetch?: typeof fetch;
  locate?: (id: AgentKind) => Promise<string | null>;
  spawn?: (id: AgentKind, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string }) => ChildProcess;
  run?: (id: AgentKind, args: readonly string[], opts: { timeoutMs: number; input?: string; env?: NodeJS.ProcessEnv }) => Promise<HelperRun>;
  createCodexServer?: (opts: { env: NodeJS.ProcessEnv; extraArgs: readonly string[]; log: (l: string) => void }) => CodexServer;
  detectAdc?: () => ReturnType<typeof detectLocalGcpAdc>;
  /** Codex live session RPC request hook keyed by accountId (optional). */
  codexSessionLimitsRequest?: (accountId: string) => LimitsRequest | null;
}

interface RuntimeAccountState {
  status: AccountStatus;
  problem?: string;
  quota: AccountQuotaSummary;
}

const emptyQuota = (): AccountQuotaSummary => ({
  primary_used: null,
  primary_label: '',
  windows: [],
  fetched_at: null,
});

function summarizeClaudeLimits(r: LimitsResponse): { status: AccountStatus; problem?: string; quota: AccountQuotaSummary } {
  const windows: AccountQuotaWindow[] = r.windows.map((w) => ({
    kind: w.kind,
    ...(w.model ? { model: w.model } : {}),
    used: Math.round(w.used),
    resets_at: w.resets_at,
  }));
  const primary = windows.find((w) => w.kind === 'five_hour') ?? windows.find((w) => w.kind === 'seven_day') ?? windows[0];
  let primaryUsed: number | null = null;
  let primaryLabel = '';
  if (primary) {
    const worst = windows.reduce((best, w) => (w.used > best.used ? w : best), primary);
    primaryUsed = worst.used;
    primaryLabel = worst.kind === 'five_hour' ? '5 ч' : worst.kind === 'seven_day_model' && worst.model ? worst.model : 'Неделя';
  }
  const status: AccountStatus =
    r.problem === 'no-login' ? 'no-login' : r.problem === 'expired' ? 'expired' : 'ready';
  return {
    status,
    ...(r.problem ? { problem: r.problem } : {}),
    quota: {
      primary_used: primaryUsed,
      primary_label: primaryLabel,
      windows,
      fetched_at: r.fetched_at,
      ...(r.problem ? { problem: r.problem } : {}),
    },
  };
}

function summarizeHelperLimits(agent: AgentKind, l: HelperLimits): { status: AccountStatus; problem?: string; quota: AccountQuotaSummary } {
  const windows: AccountQuotaWindow[] = l.windows.map((w) => ({
    kind: w.kind,
    ...(w.group ? { group: w.group } : {}),
    used: Math.round(w.used),
    resets_at: w.resets_at,
  }));
  let primaryUsed: number | null = null;
  let primaryLabel = '';
  if (windows.length) {
    const preferred =
      agent === 'antigravity'
        ? windows.filter((w) => !w.group || w.group === GEMINI_GROUP)
        : windows;
    const pool = preferred.length ? preferred : windows;
    const worst = pool.reduce((best, w) => (w.used > best.used ? w : best), pool[0]!);
    primaryUsed = worst.used;
    primaryLabel =
      agent === 'antigravity'
        ? worst.group || GEMINI_GROUP
        : worst.kind === 'five_hour'
          ? '5 ч'
          : 'Неделя';
  }
  const status: AccountStatus =
    l.problem === 'no-login'
      ? 'no-login'
      : l.problem === 'stale-login'
        ? 'stale'
        : l.problem === 'expired'
          ? 'expired'
          : l.problem === 'blocked'
            ? 'blocked'
            : l.problem === 'api-key'
              ? 'api-key'
              : 'ready';
  return {
    status,
    ...(l.problem ? { problem: l.problem } : {}),
    quota: {
      primary_used: primaryUsed,
      primary_label: primaryLabel,
      windows,
      fetched_at: l.fetched_at,
      ...(l.problem ? { problem: l.problem } : {}),
    },
  };
}

export class AccountManager {
  readonly qedHomeDir: string;
  readonly store: AccountStore;
  readonly vault: AccountVault;
  readonly agyAuthLock = new AsyncMutex();
  readonly login: AccountLoginController;

  private readonly env: NodeJS.ProcessEnv;
  private readonly settingsFile?: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly broadcastFn: (msg: ServerMessage) => void;
  private readonly liveSessionsCount: (agent: AgentKind, accountId: string) => number;
  private readonly isAccountAsleepFn: (agent: AgentKind, accountId: string) => boolean;
  private readonly onAccountChangedFn?: AccountManagerOptions['onAccountChanged'];
  private readonly onAutoSwitchedFn?: AccountManagerOptions['onAutoSwitched'];
  private readonly fetchImpl?: typeof fetch;
  private readonly locateFn: (id: AgentKind) => Promise<string | null>;
  private readonly codexSessionLimitsRequest?: (accountId: string) => LimitsRequest | null;
  private readonly createCodexServerFn?: AccountManagerOptions['createCodexServer'];

  private readonly runtime = new Map<string, RuntimeAccountState>();
  private readonly claudeLimitsPool = new Map<string, LimitsService>();
  private readonly codexLimitsPool = new Map<string, CodexLimits>();
  private readonly codexServers = new Map<string, CodexServer>();
  private readonly installed: Record<AgentKind, boolean | null> = { claude: null, codex: null, antigravity: null };
  private readonly localDetected: Record<AgentKind, AccountLocalDetected | null> = { claude: null, codex: null, antigravity: null };
  private agyLoginBusy = false;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(opts: AccountManagerOptions = {}) {
    this.env = opts.env ?? process.env;
    this.qedHomeDir = opts.qedHomeDir ?? (opts.settingsFile ? path.dirname(opts.settingsFile) : qedHome(this.env));
    this.settingsFile = opts.settingsFile;
    this.store = new AccountStore(accountsPath(this.env, this.qedHomeDir));
    this.vault = opts.vault ?? defaultAccountVault(this.env, this.qedHomeDir);
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
    this.broadcastFn = opts.broadcast ?? (() => undefined);
    this.liveSessionsCount = opts.liveSessionsCount ?? (() => 0);
    this.isAccountAsleepFn = opts.isAccountAsleep ?? (() => false);
    this.onAccountChangedFn = opts.onAccountChanged;
    this.onAutoSwitchedFn = opts.onAutoSwitched;
    this.fetchImpl = opts.fetch;
    this.locateFn = opts.locate ?? ((id) => locateHelper(id, this.env));
    this.codexSessionLimitsRequest = opts.codexSessionLimitsRequest;
    this.createCodexServerFn = opts.createCodexServer;

    this.login = new AccountLoginController({
      qedHomeDir: this.qedHomeDir,
      store: this.store,
      vault: this.vault,
      env: this.env,
      now: this.now,
      log: this.log,
      onLoginChanged: (agent, view) => {
        this.broadcastFn({ type: 'account-login', agent, login: view });
        this.broadcastAccounts();
      },
      viewOf: (agent, id) => this.accountView(agent, id),
      onAccountCommitted: async (agent, id, activated) => {
        if (activated) {
          this.store.setActive(agent, id);
          if (agent === 'antigravity') await this.reconcileAgyKeyring(id);
        }
        await this.refreshLocalDetection(agent);
        this.onAccountChangedFn?.(agent, this.store.activeId(agent), 'commit');
        this.broadcastAccounts();
      },
      networkEnv: (agent) => this.networkEnvFor(agent),
      syncBackAgy: () => this.syncBackAgyUnlocked(),
      setAgyLoginBusy: (busy) => {
        this.agyLoginBusy = busy;
        this.broadcastAccounts();
      },
      spawn: opts.spawn,
      run: opts.run,
      createCodexServer: opts.createCodexServer,
      fetch: opts.fetch,
      detectAdc: opts.detectAdc,
    });
  }

  /** Crash recovery (orphan staging dirs + Antigravity `__backup__`) and lazy first-run migration of system logins. */
  init(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.runInit().finally(() => {
      this.initialized = true;
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async runInit(): Promise<void> {
    sweepStagingDirs(this.qedHomeDir, this.log);

    // Crash recovery for Antigravity `__backup__`
    try {
      const backup = await this.vault.get(AGY_BACKUP_TARGET);
      if (backup) {
        const current = await this.vault.get(AGY_SYSTEM_TARGET);
        if (!current) {
          await this.vault.set(AGY_SYSTEM_TARGET, backup);
          this.log('аккаунты (antigravity): восстановлен прежний вход из аварийной резервной копии');
        }
        await this.vault.delete(AGY_BACKUP_TARGET);
      }
    } catch (e) {
      this.log(`аккаунты (antigravity): проверка резервной копии: ${(e as Error).message}`);
    }

    // First-run seamless migration: register already-logged-in system accounts without overwriting or network calls
    if (!this.store.existsOnDisk()) {
      await this.migrateExistingSystemLogins();
    }
    await Promise.all(AGENT_KINDS.map((a) => this.refreshLocalDetection(a)));
  }

  private async migrateExistingSystemLogins(): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    // 1. Claude Code system ~/.claude
    const claudeSysDir = claudeHome({ ...this.env, CLAUDE_CONFIG_DIR: undefined });
    const claudeIdent = await readClaudeDirIdentity(claudeSysDir, { isSystem: true, env: this.env });
    if (claudeIdent.loggedIn) {
      this.store.upsert(
        {
          id: SYSTEM_ACCOUNT_IDS.claude,
          agent: 'claude',
          label: 'Основной',
          storage: 'system',
          auth_method: claudeIdent.auth_kind === 'console' ? 'console' : 'claudeai',
          auth_kind: claudeIdent.auth_kind ?? 'subscription',
          ...(claudeIdent.email ? { email: claudeIdent.email } : {}),
          ...(claudeIdent.org ? { org: claudeIdent.org } : {}),
          ...(claudeIdent.subject_id ? { subject_id: claudeIdent.subject_id } : {}),
          ...(claudeIdent.plan ? { plan: claudeIdent.plan } : {}),
          auto_eligible: claudeIdent.auth_kind !== 'console' && claudeIdent.auth_kind !== 'api_key',
          priority: 0,
          created_at: nowIso,
        },
        { activate: true },
      );
    }

    // 2. Codex system ~/.codex
    const codexSysDir = codexHome({ ...this.env, CODEX_HOME: undefined });
    const codexIdent = readCodexDirIdentity(codexSysDir);
    if (codexIdent.loggedIn) {
      this.store.upsert(
        {
          id: SYSTEM_ACCOUNT_IDS.codex,
          agent: 'codex',
          label: 'Основной',
          storage: 'system',
          auth_method: codexIdent.auth_kind === 'api_key' ? 'openai_api_key' : 'chatgpt',
          auth_kind: codexIdent.auth_kind ?? 'subscription',
          ...(codexIdent.email ? { email: codexIdent.email } : {}),
          ...(codexIdent.subject_id ? { subject_id: codexIdent.subject_id } : {}),
          ...(codexIdent.plan ? { plan: codexIdent.plan } : {}),
          auto_eligible: codexIdent.auth_kind === 'subscription',
          priority: 0,
          created_at: nowIso,
        },
        { activate: true },
      );
    }

    // 3. Antigravity OS keyring (`gemini:antigravity`)
    try {
      const raw = await this.vault.get(AGY_SYSTEM_TARGET);
      const blob = parseAgyRawBlob(raw);
      if (blob) {
        const id = SYSTEM_ACCOUNT_IDS.antigravity;
        await this.vault.set(agyVaultTarget(id), blob.raw);
        this.store.upsert(
          {
            id,
            agent: 'antigravity',
            label: 'Основной',
            storage: 'keyring',
            auth_method: 'google_code',
            auth_kind: 'subscription',
            ...(blob.email ? { email: blob.email } : {}),
            ...(blob.sub ? { subject_id: blob.sub } : {}),
            auto_eligible: true,
            priority: 0,
            created_at: nowIso,
          },
          { activate: true },
        );
      }
    } catch {
      /* ignore missing keyring on fresh machines */
    }
  }

  /** Detects an unsaved OS/CLI login on this PC for the «Подхватить текущий вход с компьютера» action. */
  async refreshLocalDetection(agent: AgentKind): Promise<AccountLocalDetected | null> {
    let detected: AccountLocalDetected | null = null;
    try {
      if (agent === 'claude') {
        const sysDir = claudeHome({ ...this.env, CLAUDE_CONFIG_DIR: undefined });
        const ident = await readClaudeDirIdentity(sysDir, { isSystem: true, env: this.env });
        if (ident.loggedIn) {
          const dup = this.store.findDuplicate('claude', {
            auth_method: ident.auth_kind === 'console' ? 'console' : 'claudeai',
            auth_kind: ident.auth_kind ?? 'subscription',
            email: ident.email,
            org: ident.org,
            subject_id: ident.subject_id,
          });
          const hasSys = this.store.list('claude').some((a) => a.storage === 'system');
          if (!dup && !hasSys) {
            detected = {
              auth_method: ident.auth_kind === 'console' ? 'console' : 'claudeai',
              auth_kind: ident.auth_kind ?? 'subscription',
              label: ident.email || 'На компьютере',
              email: ident.email,
              org: ident.org,
              plan: ident.plan,
              subject_id: ident.subject_id,
            };
          }
        }
      } else if (agent === 'codex') {
        const sysDir = codexHome({ ...this.env, CODEX_HOME: undefined });
        const ident = readCodexDirIdentity(sysDir);
        if (ident.loggedIn) {
          const authMethod = ident.auth_kind === 'api_key' ? 'openai_api_key' : 'chatgpt';
          const dup = this.store.findDuplicate('codex', {
            auth_method: authMethod,
            auth_kind: ident.auth_kind ?? 'subscription',
            email: ident.email,
            subject_id: ident.subject_id,
          });
          const hasSys = this.store.list('codex').some((a) => a.storage === 'system');
          if (!dup && !hasSys) {
            detected = {
              auth_method: authMethod,
              auth_kind: ident.auth_kind ?? 'subscription',
              label: ident.email || 'На компьютере',
              email: ident.email,
              plan: ident.plan,
              subject_id: ident.subject_id,
            };
          }
        }
      } else {
        const raw = await this.vault.get(AGY_SYSTEM_TARGET);
        const blob = parseAgyRawBlob(raw);
        if (blob) {
          const dup = this.store.findDuplicate('antigravity', {
            auth_method: 'google_code',
            auth_kind: 'subscription',
            email: blob.email || undefined,
            subject_id: blob.sub || undefined,
          });
          if (!dup) {
            detected = {
              auth_method: 'google_code',
              auth_kind: 'subscription',
              label: blob.email || 'На компьютере',
              email: blob.email || undefined,
              subject_id: blob.sub || undefined,
            };
          }
        }
      }
    } catch {
      detected = null;
    }
    this.localDetected[agent] = detected;
    return detected;
  }

  /** Imports the current local OS/CLI login on this PC into QED without re-running OAuth. */
  async importLocal(agent: AgentKind, req: AccountImportLocalRequest = {}): Promise<{ account: AccountView; group: AgentAccountsGroup }> {
    await this.init();
    if (agent === 'antigravity' && this.agyLoginBusy) {
      throw new AccountRefusal(409, 'сейчас идёт вход в другой аккаунт Antigravity → завершите или отмените его');
    }
    const nowIso = new Date(this.now()).toISOString();
    const activate = req.activate ?? !this.store.activeId(agent);

    let stored: StoredAccount;
    if (agent === 'claude') {
      const sysDir = claudeHome({ ...this.env, CLAUDE_CONFIG_DIR: undefined });
      const ident = await readClaudeDirIdentity(sysDir, { isSystem: true, env: this.env });
      if (!ident.loggedIn) throw new AccountRefusal(404, 'системный вход Claude Code не найден → войдите через «Добавить аккаунт»');
      const existing =
        this.store.findDuplicate('claude', {
          auth_method: ident.auth_kind === 'console' ? 'console' : 'claudeai',
          auth_kind: ident.auth_kind ?? 'subscription',
          email: ident.email,
          org: ident.org,
          subject_id: ident.subject_id,
        }) ?? this.store.list('claude').find((a) => a.storage === 'system') ?? null;
      const id = existing?.id ?? (this.store.get('claude', SYSTEM_ACCOUNT_IDS.claude) ? this.store.newId('claude') : SYSTEM_ACCOUNT_IDS.claude);
      const label = existing?.label ?? this.store.uniqueLabel('claude', req.label?.trim() || ident.email || 'На компьютере');
      stored = this.store.upsert(
        {
          id,
          agent: 'claude',
          label,
          storage: 'system',
          auth_method: ident.auth_kind === 'console' ? 'console' : 'claudeai',
          auth_kind: ident.auth_kind ?? 'subscription',
          ...(ident.email ? { email: ident.email } : {}),
          ...(ident.org ? { org: ident.org } : {}),
          ...(ident.subject_id ? { subject_id: ident.subject_id } : {}),
          ...(ident.plan ? { plan: ident.plan } : {}),
          auto_eligible: existing?.auto_eligible ?? (ident.auth_kind !== 'console' && ident.auth_kind !== 'api_key'),
          priority: existing?.priority ?? this.store.list('claude').length,
          created_at: existing?.created_at ?? nowIso,
          ...(activate ? { last_used_at: nowIso } : {}),
        },
        { activate },
      );
    } else if (agent === 'codex') {
      const sysDir = codexHome({ ...this.env, CODEX_HOME: undefined });
      const ident = readCodexDirIdentity(sysDir);
      if (!ident.loggedIn) throw new AccountRefusal(404, 'системный вход Codex не найден → войдите через «Добавить аккаунт»');
      const authMethod = ident.auth_kind === 'api_key' ? 'openai_api_key' : 'chatgpt';
      const existing =
        this.store.findDuplicate('codex', {
          auth_method: authMethod,
          auth_kind: ident.auth_kind ?? 'subscription',
          email: ident.email,
          subject_id: ident.subject_id,
        }) ?? this.store.list('codex').find((a) => a.storage === 'system') ?? null;
      const id = existing?.id ?? (this.store.get('codex', SYSTEM_ACCOUNT_IDS.codex) ? this.store.newId('codex') : SYSTEM_ACCOUNT_IDS.codex);
      const label = existing?.label ?? this.store.uniqueLabel('codex', req.label?.trim() || ident.email || 'На компьютере');
      stored = this.store.upsert(
        {
          id,
          agent: 'codex',
          label,
          storage: 'system',
          auth_method: authMethod,
          auth_kind: ident.auth_kind ?? 'subscription',
          ...(ident.email ? { email: ident.email } : {}),
          ...(ident.subject_id ? { subject_id: ident.subject_id } : {}),
          ...(ident.plan ? { plan: ident.plan } : {}),
          auto_eligible: existing?.auto_eligible ?? ident.auth_kind === 'subscription',
          priority: existing?.priority ?? this.store.list('codex').length,
          created_at: existing?.created_at ?? nowIso,
          ...(activate ? { last_used_at: nowIso } : {}),
        },
        { activate },
      );
    } else {
      const raw = await this.vault.get(AGY_SYSTEM_TARGET);
      const blob = parseAgyRawBlob(raw);
      if (!blob) throw new AccountRefusal(404, 'системный вход Antigravity не найден → войдите через «Добавить аккаунт»');
      const existing = this.store.findDuplicate('antigravity', {
        auth_method: 'google_code',
        auth_kind: 'subscription',
        email: blob.email || undefined,
        subject_id: blob.sub || undefined,
      });
      const id = existing?.id ?? (this.store.get('antigravity', SYSTEM_ACCOUNT_IDS.antigravity) ? this.store.newId('antigravity') : SYSTEM_ACCOUNT_IDS.antigravity);
      await this.vault.set(agyVaultTarget(id), blob.raw);
      const label = existing?.label ?? this.store.uniqueLabel('antigravity', req.label?.trim() || blob.email || 'На компьютере');
      stored = this.store.upsert(
        {
          id,
          agent: 'antigravity',
          label,
          storage: 'keyring',
          auth_method: 'google_code',
          auth_kind: 'subscription',
          ...(blob.email ? { email: blob.email } : {}),
          ...(blob.sub ? { subject_id: blob.sub } : {}),
          auto_eligible: existing?.auto_eligible ?? true,
          priority: existing?.priority ?? this.store.list('antigravity').length,
          created_at: existing?.created_at ?? nowIso,
          ...(activate ? { last_used_at: nowIso } : {}),
        },
        { activate },
      );
    }

    await this.refreshLocalDetection(agent);
    this.onAccountChangedFn?.(agent, this.store.activeId(agent), 'commit');
    this.broadcastAccounts();
    return { account: this.accountView(agent, stored.id)!, group: this.groupView(agent) };
  }

  // ---------- Antigravity Keyring Sync-Back & Reconcile ----------------------------------------

  /**
   * Reads `gemini:antigravity`, identifies its owner strictly by `sub`/`email` (never blindly trusting `active_id`),
   * and writes it back into `qed:account:antigravity:<ownerId>` whenever fresher. Must be called inside `agyAuthLock`
   * or during login setup.
   */
  private async syncBackAgyUnlocked(): Promise<ParsedAgyBlob | null> {
    const raw = await this.vault.get(AGY_SYSTEM_TARGET);
    const current = parseAgyRawBlob(raw);
    if (!current) return null;
    const owner = this.store.findDuplicate('antigravity', {
      auth_method: 'google_code',
      auth_kind: 'subscription',
      email: current.email || undefined,
      subject_id: current.sub || undefined,
    });
    if (!owner) return current;
    const existingRaw = await this.vault.get(agyVaultTarget(owner.id));
    const existing = parseAgyRawBlob(existingRaw);
    if (isAgyBlobFresher(current, existing)) {
      await this.vault.set(agyVaultTarget(owner.id), current.raw);
      if ((current.email && current.email !== owner.email) || (current.sub && current.sub !== owner.subject_id)) {
        this.store.upsert({
          ...owner,
          ...(current.email ? { email: current.email } : {}),
          ...(current.sub ? { subject_id: current.sub } : {}),
        });
      }
    }
    return current;
  }

  /**
   * Serialized Antigravity keyring reconciliation: syncs back any token refreshed by an older running `agy` process
   * into its owner slot, then ensures `gemini:antigravity` holds `targetId` (default: active Google OAuth account).
   */
  async reconcileAgyKeyring(targetId?: string | null): Promise<void> {
    if (this.agyLoginBusy) {
      throw new AccountRefusal(409, 'идёт вход в аккаунт Antigravity → завершите или отмените вход в настройках');
    }
    await this.agyAuthLock.run(async () => {
      const current = await this.syncBackAgyUnlocked();
      const id = targetId ?? this.store.activeId('antigravity');
      if (!id) return;
      const target = this.store.get('antigravity', id);
      if (!target || target.auth_kind !== 'subscription') return;
      const targetRaw = await this.vault.get(agyVaultTarget(target.id));
      const targetBlob = parseAgyRawBlob(targetRaw);
      if (!targetBlob) return;
      // Already holding the right account with same or fresher token?
      const sameOwner =
        current &&
        ((current.sub && target.subject_id && current.sub.toLowerCase() === target.subject_id.toLowerCase()) ||
          (current.email && target.email && current.email.toLowerCase() === target.email.toLowerCase()));
      if (sameOwner && current && !isAgyBlobFresher(targetBlob, current)) return;
      await this.vault.set(AGY_SYSTEM_TARGET, targetBlob.raw);
    });
  }

  // ---------- Switching & CRUD -----------------------------------------------------------------

  async switchActive(agent: AgentKind, id: string): Promise<AccountSwitchResponse> {
    await this.init();
    const target = this.store.get(agent, id);
    if (!target) throw new AccountRefusal(404, `аккаунт ${id} не найден`);
    if (agent === 'antigravity' && this.agyLoginBusy) {
      throw new AccountRefusal(409, 'сейчас идёт вход в аккаунт Antigravity → сначала завершите или отмените его');
    }
    const prevId = this.store.activeId(agent);
    if (agent === 'antigravity' && target.auth_kind === 'subscription') {
      await this.reconcileAgyKeyring(target.id);
    }
    this.store.setActive(agent, target.id);
    const liveOther = prevId && prevId !== target.id ? this.liveSessionsCount(agent, prevId) : 0;
    this.onAccountChangedFn?.(agent, target.id, 'switch');
    this.broadcastAccounts();
    return { group: this.groupView(agent), live_other_sessions: liveOther };
  }

  patchAccount(agent: AgentKind, id: string, patch: AccountPatchRequest): AccountView {
    const existing = this.store.get(agent, id);
    if (!existing) throw new AccountRefusal(404, `аккаунт ${id} не найден`);
    if (typeof patch.label === 'string') {
      const clean = patch.label.trim();
      if (!clean) throw new AccountRefusal(400, 'введите метку аккаунта');
      const conflict = this.store
        .list(agent)
        .some((a) => a.id !== id && a.label.toLowerCase() === clean.toLowerCase());
      if (conflict) throw new AccountRefusal(409, 'аккаунт с такой меткой уже есть');
    }
    const updated = this.store.patch(agent, id, patch);
    if (!updated) throw new AccountRefusal(404, `аккаунт ${id} не найден`);
    this.broadcastAccounts();
    return this.accountView(agent, id)!;
  }

  setPolicy(agent: AgentKind, autoSwitch: boolean): AgentAccountsGroup {
    this.store.setPolicy(agent, autoSwitch);
    this.broadcastAccounts();
    return this.groupView(agent);
  }

  async removeAccount(agent: AgentKind, id: string, opts: { keepHistory?: boolean } = {}): Promise<AgentAccountsGroup> {
    await this.init();
    const target = this.store.get(agent, id);
    if (!target) throw new AccountRefusal(404, `аккаунт ${id} не найден`);
    if (agent === 'antigravity' && this.agyLoginBusy) {
      throw new AccountRefusal(409, 'сейчас идёт вход в аккаунт Antigravity → сначала завершите или отмените его');
    }
    const wasActive = this.store.activeId(agent) === id;
    this.store.remove(agent, id);

    // Clean runtime pools
    this.runtime.delete(this.rtKey(agent, id));
    if (agent === 'claude') {
      this.claudeLimitsPool.delete(id);
    } else if (agent === 'codex') {
      this.codexLimitsPool.delete(id);
      const srv = this.codexServers.get(id);
      if (srv) {
        srv.close(true);
        this.codexServers.delete(id);
      }
    }

    // Clean storage safely (NEVER delete `~/.claude`/`~/.codex` for `system`; NEVER call `agy logout`!)
    if (target.storage === 'isolated') {
      const dir = accountIsolatedDir(target, this.env, this.qedHomeDir);
      if (dir) removeIsolatedAccountDir(dir, { keepHistory: opts.keepHistory, agent });
    }
    if (agent === 'claude') {
      if (target.auth_kind === 'setup_token') await this.vault.delete(claudeSecretTarget(id, 'oauth_token')).catch(() => undefined);
      if (target.auth_kind === 'api_key') await this.vault.delete(claudeSecretTarget(id, 'api_key')).catch(() => undefined);
    } else if (agent === 'antigravity') {
      if (target.auth_kind === 'subscription') await this.vault.delete(agyVaultTarget(id)).catch(() => undefined);
      if (target.auth_kind === 'api_key') await this.vault.delete(agyApiKeyTarget(id)).catch(() => undefined);
      if (wasActive) {
        const nextActive = this.store.activeId('antigravity');
        if (nextActive) await this.reconcileAgyKeyring(nextActive).catch(() => undefined);
      }
    }

    await this.refreshLocalDetection(agent);
    this.onAccountChangedFn?.(agent, this.store.activeId(agent), 'remove');
    this.broadcastAccounts();
    return this.groupView(agent);
  }

  // ---------- Launch Resolution & Opt-in Auto-Switch -------------------------------------------

  /**
   * Resolves the account and env overlay for launching or resuming a session.
   * - Explicit `opts.accountId` ALWAYS wins (resumes/wakes/child inheritance never switch mid-conversation).
   * - Otherwise uses active account; if `policy[agent].auto_switch` is ON and active account is exhausted/asleep,
   *   transparently picks the next eligible spare account for new launches!
   */
  async resolveForLaunch(
    agent: AgentKind,
    opts: { accountId?: string | null; purpose?: 'chat' | 'task' | 'subagent' | 'review' | 'background' } = {},
  ): Promise<LaunchAccountResolution> {
    await this.init();
    let acc: StoredAccount | null = opts.accountId ? this.store.get(agent, opts.accountId) : this.store.active(agent);
    let switchedFrom: StoredAccount | undefined;

    // Opt-in auto-switch ONLY for new launches when no explicit accountId was requested
    if (!opts.accountId && acc && this.store.autoSwitch(agent) && this.isAccountExhausted(agent, acc.id)) {
      const spare = this.pickAutoSwitchTarget(agent, acc.id);
      if (spare) {
        switchedFrom = acc;
        if (agent === 'antigravity' && spare.auth_kind === 'subscription') {
          await this.reconcileAgyKeyring(spare.id);
        }
        this.store.setActive(agent, spare.id);
        acc = spare;
        this.log(`аккаунты (${agent}): «${switchedFrom.label}» упёрся в лимит → новые запуски переведены на «${spare.label}»`);
        this.onAutoSwitchedFn?.(agent, switchedFrom, spare);
        this.onAccountChangedFn?.(agent, spare.id, 'auto-switch');
        this.broadcastAccounts();
      }
    }

    if (!acc) {
      return { accountId: null, account: null, env: {} };
    }

    this.store.touchLastUsed(agent, acc.id);
    const env: Record<string, string> = {};
    let keyHelper: string | undefined;

    if (agent === 'claude') {
      if (acc.storage === 'isolated') {
        const dir = claudeAccountDir(acc.id, this.env, this.qedHomeDir);
        syncClaudeAccountDir(dir, { env: this.env, log: this.log });
        env.CLAUDE_CONFIG_DIR = dir;
      }
      if (acc.auth_kind === 'setup_token') {
        const tok = await this.vault.get(claudeSecretTarget(acc.id, 'oauth_token'));
        if (tok) env.CLAUDE_CODE_OAUTH_TOKEN = tok;
      } else if (acc.auth_kind === 'api_key') {
        keyHelper = claudeAccountKeyHelper(acc.id);
      }
    } else if (agent === 'codex') {
      if (acc.storage === 'isolated') {
        const dir = codexAccountDir(acc.id, this.env, this.qedHomeDir);
        syncCodexAccountDir(dir, { env: this.env });
        env.CODEX_HOME = dir;
      }
    } else if (agent === 'antigravity') {
      if (acc.auth_kind === 'subscription') {
        await this.reconcileAgyKeyring(acc.id);
      } else if (acc.auth_kind === 'api_key') {
        const key = await this.vault.get(agyApiKeyTarget(acc.id));
        if (key) env.GEMINI_API_KEY = key;
      } else if (acc.auth_kind === 'adc') {
        env.AGY_ADC_AUTH = 'true';
      }
    }

    return { accountId: acc.id, account: acc, env, ...(keyHelper ? { keyHelper } : {}), ...(switchedFrom ? { switchedFrom } : {}) };
  }

  /** Sync env lookup (without I/O) for a known `accountId` (e.g. reading journals, rollouts, background CLI env). */
  envForSync(agent: AgentKind, accountId?: string | null): Record<string, string> {
    if (agent === 'antigravity') return {};
    const acc = accountId ? this.store.get(agent, accountId) : this.store.active(agent);
    if (!acc || acc.storage !== 'isolated') return {};
    const dir = accountIsolatedDir(acc, this.env, this.qedHomeDir);
    if (!dir) return {};
    return agent === 'claude' ? { CLAUDE_CONFIG_DIR: dir } : { CODEX_HOME: dir };
  }

  /** All Claude & Codex homes for `StatsService` indexing (`stats.sqlite`). */
  statsHomes(): { claudeHomes: string[]; codexHomes: string[] } {
    return {
      claudeHomes: allClaudeHomes(this.env, this.qedHomeDir, this.store.file),
      codexHomes: allCodexHomes(this.env, this.qedHomeDir, this.store.file),
    };
  }

  private isAccountExhausted(agent: AgentKind, id: string): boolean {
    if (this.isAccountAsleepFn(agent, id)) return true;
    const rt = this.runtime.get(this.rtKey(agent, id));
    if (rt?.quota.primary_used != null && rt.quota.primary_used >= 100) return true;
    return false;
  }

  private pickAutoSwitchTarget(agent: AgentKind, excludeId: string): StoredAccount | null {
    const candidates = this.store.list(agent).filter((a) => {
      if (a.id === excludeId) return false;
      if (!a.auto_eligible) return false;
      const rt = this.runtime.get(this.rtKey(agent, a.id));
      if (rt && (rt.status === 'expired' || rt.status === 'blocked' || rt.status === 'no-login')) return false;
      if (this.isAccountExhausted(agent, a.id)) return false;
      return true;
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const ua = this.runtime.get(this.rtKey(agent, a.id))?.quota.primary_used ?? 0;
      const ub = this.runtime.get(this.rtKey(agent, b.id))?.quota.primary_used ?? 0;
      return ua - ub || a.priority - b.priority;
    });
    return candidates[0] ?? null;
  }

  // ---------- Per-Account Limits & Quotas ------------------------------------------------------

  /** Returns (or creates) the dedicated `LimitsService` for a Claude account id. */
  claudeLimitsFor(accountId: string): LimitsService {
    let svc = this.claudeLimitsPool.get(accountId);
    if (!svc) {
      svc = new LimitsService({
        log: this.log,
        now: this.now,
        fetch: this.fetchImpl,
        readLogin: () => {
          const acc = this.store.get('claude', accountId);
          if (acc && acc.auth_kind !== 'subscription') return null;
          const overlay = this.envForSync('claude', accountId);
          return readClaudeLogin({ ...this.env, ...overlay });
        },
      });
      svc.onRead((r) => this.noteClaudeLimits(accountId, r));
      this.claudeLimitsPool.set(accountId, svc);
    }
    return svc;
  }

  /** Returns (or creates) the dedicated `CodexLimits` for a Codex account id. */
  codexLimitsFor(accountId: string): CodexLimits {
    let lim = this.codexLimitsPool.get(accountId);
    if (!lim) {
      lim = new CodexLimits({
        log: this.log,
        now: this.now,
        request: () => this.codexSessionLimitsRequest?.(accountId) ?? null,
      });
      lim.onRead((r) => this.noteCodexLimits(accountId, r));
      this.codexLimitsPool.set(accountId, lim);
    }
    return lim;
  }

  /** Returns (or creates) a lazy pooled `CodexServer` bound to `accountId`'s `CODEX_HOME`. */
  codexServerFor(accountId: string): CodexServer {
    let srv = this.codexServers.get(accountId);
    if (!srv) {
      const overlay = this.envForSync('codex', accountId);
      const env = { ...this.env, ...overlay };
      const extraArgs = overlay.CODEX_HOME ? ['-c', 'cli_auth_credentials_store="file"'] : [];
      srv = this.createCodexServerFn
        ? this.createCodexServerFn({ env, extraArgs, log: this.log })
        : new CodexServer({ env, extraArgs, log: this.log });
      this.codexServers.set(accountId, srv);
    }
    return srv;
  }

  /** Routes live `statusLine` rate limits strictly to the owning Claude account. */
  ingestClaudeLiveLimits(accountId: string | null | undefined, windows: readonly LiveLimitWindow[]): boolean {
    const id = accountId ?? this.store.activeId('claude');
    if (!id) return false;
    const acc = this.store.get('claude', id);
    if (!acc || acc.auth_kind !== 'subscription') return false;
    return this.claudeLimitsFor(id).ingestLive(windows);
  }

  /** Routes live Codex `account/rateLimits/updated` strictly to the owning Codex account. */
  ingestCodexLiveLimits(accountId: string | null | undefined, params: unknown): void {
    const id = accountId ?? this.store.activeId('codex');
    if (!id) return;
    const acc = this.store.get('codex', id);
    if (!acc || acc.auth_kind !== 'subscription') return;
    this.codexLimitsFor(id).update(params);
  }

  /** Updates cached quota summary from external `LimitsService` (for active or specific Claude account). */
  noteClaudeLimits(accountId: string | null | undefined, r: LimitsResponse): void {
    const id = accountId ?? this.store.activeId('claude');
    if (!id) return;
    const acc = this.store.get('claude', id);
    if (!acc || acc.auth_kind !== 'subscription') return;
    const next = summarizeClaudeLimits(r);
    this.setRuntime('claude', id, next);
  }

  /** Updates cached quota summary from `CodexLimits` or `HelperRegistry`. */
  noteCodexLimits(accountId: string | null | undefined, r: LimitsResponse | HelperLimits): void {
    const id = accountId ?? this.store.activeId('codex');
    if (!id) return;
    const acc = this.store.get('codex', id);
    if (!acc || acc.auth_kind !== 'subscription') return;
    if ('id' in r) {
      this.setRuntime('codex', id, summarizeHelperLimits('codex', r));
    } else {
      const hl: HelperLimits = {
        id: 'codex',
        windows: r.windows.map((w) => ({ kind: w.kind === 'five_hour' ? 'five_hour' : 'seven_day', group: '', used: w.used, resets_at: w.resets_at })),
        fetched_at: r.fetched_at,
        ...(r.problem ? { problem: r.problem } : {}),
      };
      this.setRuntime('codex', id, summarizeHelperLimits('codex', hl));
    }
  }

  /** Updates cached quota summary for Antigravity active (or specified) account. */
  noteAgyLimits(accountId: string | null | undefined, l: HelperLimits, plan?: string): void {
    const id = accountId ?? this.store.activeId('antigravity');
    if (!id) return;
    const acc = this.store.get('antigravity', id);
    if (!acc || acc.auth_kind !== 'subscription') return;
    if (plan && plan !== acc.plan) {
      this.store.upsert({ ...acc, plan });
    }
    this.setRuntime('antigravity', id, summarizeHelperLimits('antigravity', l));
  }

  /** Refreshes status & quota for a single account (without swapping `gemini:antigravity` when token is fresh). */
  async refreshAccount(agent: AgentKind, id: string): Promise<AccountView> {
    await this.init();
    const acc = this.store.get(agent, id);
    if (!acc) throw new AccountRefusal(404, `аккаунт ${id} не найден`);
    if (!methodSupportsQuota(acc.auth_method)) {
      this.setRuntime(agent, id, {
        status: acc.auth_kind === 'api_key' ? 'api-key' : 'ready',
        quota: emptyQuota(),
      });
      this.broadcastAccounts();
      return this.accountView(agent, id)!;
    }

    if (agent === 'claude') {
      const r = await this.claudeLimitsFor(id).get(true);
      this.noteClaudeLimits(id, r);
    } else if (agent === 'codex') {
      try {
        const srv = this.codexServerFor(id);
        const rpcAcc = parseCodexAccount(await srv.request('account/read', { refreshToken: false }));
        if (rpcAcc?.kind === 'none') {
          this.setRuntime('codex', id, { status: 'no-login', problem: 'вход не выполнен', quota: emptyQuota() });
        } else {
          const lim = parseCodexLimits(await srv.request('account/rateLimits/read', { excludeResetCreditDetails: true }));
          if (lim) {
            if (lim.plan && lim.plan !== acc.plan) this.store.upsert({ ...acc, plan: lim.plan });
            this.noteCodexLimits(id, {
              id: 'codex',
              windows: lim.windows,
              fetched_at: new Date(this.now()).toISOString(),
            });
          }
        }
      } catch (e) {
        this.setRuntime('codex', id, { status: 'stale', problem: (e as Error).message, quota: this.runtime.get(this.rtKey('codex', id))?.quota ?? emptyQuota() });
      }
    } else {
      // Antigravity: read directly from vault slot `qed:account:antigravity:<id>` without touching `gemini:antigravity`
      const raw = await this.vault.get(agyVaultTarget(id));
      const blob = parseAgyRawBlob(raw);
      if (!blob) {
        this.setRuntime('antigravity', id, { status: 'no-login', problem: 'запись входа отсутствует', quota: emptyQuota() });
      } else if (blob.expiresAt != null && blob.expiresAt <= this.now()) {
        this.setRuntime('antigravity', id, {
          status: 'stale',
          problem: 'токен устарел — обновится при переключении',
          quota: this.runtime.get(this.rtKey('antigravity', id))?.quota ?? emptyQuota(),
        });
      } else {
        const q = await fetchAgyQuota(
          blob.accessToken,
          { fetch: this.fetchImpl, now: this.now, ...(this.settingsFile ? { settingsFile: this.settingsFile } : {}) },
        );
        if ('windows' in q) {
          this.noteAgyLimits(
            id,
            { id: 'antigravity', windows: q.windows, fetched_at: new Date(this.now()).toISOString() },
            q.plan || undefined,
          );
        } else {
          this.setRuntime('antigravity', id, {
            status: q.blockedCountry ? 'blocked' : q.problem === 'stale-login' ? 'stale' : 'ready',
            problem: q.detail || q.problem,
            quota: this.runtime.get(this.rtKey('antigravity', id))?.quota ?? emptyQuota(),
          });
        }
      }
    }
    this.broadcastAccounts();
    return this.accountView(agent, id)!;
  }

  // ---------- Login Wizard Facade --------------------------------------------------------------

  async startLogin(agent: AgentKind, req: AccountLoginStartRequest): Promise<AccountLoginView> {
    await this.init();
    return this.login.start(agent, req);
  }

  async submitLogin(agent: AgentKind, req: AccountLoginSubmitRequest): Promise<AccountLoginView> {
    await this.init();
    return this.login.submit(agent, req);
  }

  async resolveLogin(agent: AgentKind, req: AccountLoginResolveRequest): Promise<AccountLoginView> {
    await this.init();
    return this.login.resolve(agent, req.action);
  }

  async commitLogin(agent: AgentKind, req: AccountLoginCommitRequest): Promise<AccountLoginView | null> {
    await this.init();
    return this.login.commit(agent, req);
  }

  async cancelLogin(agent: AgentKind): Promise<AgentAccountsGroup> {
    await this.init();
    await this.login.cancel(agent);
    return this.groupView(agent);
  }

  // ---------- Views & Broadcast ----------------------------------------------------------------

  async snapshot(remote = false): Promise<AccountsResponse> {
    await this.init();
    await Promise.all(
      AGENT_KINDS.map(async (agent) => {
        if (this.installed[agent] === null) {
          try {
            this.installed[agent] = (await this.locateFn(agent)) !== null;
          } catch {
            this.installed[agent] = null;
          }
        }
        await this.refreshLocalDetection(agent);
      }),
    );
    return this.snapshotSync(remote);
  }

  snapshotSync(remote = false): AccountsResponse {
    return {
      agents: {
        claude: this.groupView('claude'),
        codex: this.groupView('codex'),
        antigravity: this.groupView('antigravity'),
      },
      remote,
    };
  }

  groupView(agent: AgentKind): AgentAccountsGroup {
    const accounts = this.store.list(agent).map((a) => this.buildAccountView(a));
    return {
      agent,
      active_id: this.store.activeId(agent),
      auto_switch: this.store.autoSwitch(agent),
      accounts,
      local_detected: this.localDetected[agent],
      login: this.login.view(agent),
      installed: this.installed[agent],
      ...(agent === 'antigravity' && (this.agyLoginBusy || this.agyAuthLock.isLocked()) ? { busy_agy_auth: true } : {}),
    };
  }

  accountView(agent: AgentKind, id: string): AccountView | null {
    const acc = this.store.get(agent, id);
    return acc ? this.buildAccountView(acc) : null;
  }

  private buildAccountView(acc: StoredAccount): AccountView {
    const rt = this.runtime.get(this.rtKey(acc.agent, acc.id));
    const defaultStatus: AccountStatus = acc.auth_kind === 'api_key' ? 'api-key' : 'ready';
    return {
      id: acc.id,
      agent: acc.agent,
      label: acc.label,
      storage: acc.storage,
      auth_method: acc.auth_method,
      auth_kind: acc.auth_kind,
      ...(acc.email ? { email: acc.email } : {}),
      ...(acc.org ? { org: acc.org } : {}),
      ...(acc.plan ? { plan: acc.plan } : {}),
      ...(acc.key_hint ? { key_hint: acc.key_hint } : {}),
      ...(acc.project_id ? { project_id: acc.project_id } : {}),
      status: rt?.status ?? defaultStatus,
      ...(rt?.problem ? { problem: rt.problem } : {}),
      quota: rt?.quota ?? emptyQuota(),
      auto_eligible: acc.auto_eligible,
      priority: acc.priority,
      live_sessions: this.liveSessionsCount(acc.agent, acc.id),
      created_at: acc.created_at,
      ...(acc.last_used_at ? { last_used_at: acc.last_used_at } : {}),
    };
  }

  private rtKey(agent: AgentKind, id: string): string {
    return `${agent}:${id}`;
  }

  private setRuntime(agent: AgentKind, id: string, state: RuntimeAccountState): void {
    const key = this.rtKey(agent, id);
    const prev = this.runtime.get(key);
    this.runtime.set(key, state);
    if (JSON.stringify(prev) !== JSON.stringify(state)) {
      this.broadcastAccounts();
    }
  }

  private broadcastAccounts(): void {
    if (this.disposed) return;
    this.broadcastFn({ type: 'accounts', accounts: this.snapshotSync(false) });
  }

  private async networkEnvFor(agent: AgentKind): Promise<Record<string, string>> {
    if (!this.settingsFile) return {};
    try {
      const merged = agentNetworkEnv({}, agent, this.settingsFile);
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.login.disposeAll();
    for (const srv of this.codexServers.values()) srv.close(true);
    this.codexServers.clear();
  }
}
