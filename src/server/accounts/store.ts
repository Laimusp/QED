/**
 * Persistent metadata store for `~/.qed/accounts.json` (T-418).
 *
 * Stores ONLY non-secret metadata (`StoredAccount`, active pointers, per-agent opt-in auto-switch policy).
 * Every mutation normalizes and writes atomically so corrupted writes or stray secret fields are impossible.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACCOUNT_ID_RE,
  type AccountAuthKind,
  type AccountAuthMethod,
  type AccountPatchRequest,
  type AgentKind,
} from '../../shared/api.js';
import {
  accountsPath,
  emptyAccountsFile,
  normalizeAccountsFile,
  readAccountsFile,
  type AccountsFile,
  type StoredAccount,
} from '../../shared/accounts.js';
import { writeFileAtomic } from '../../shared/store.js';

export interface AccountIdentity {
  auth_method: AccountAuthMethod;
  auth_kind: AccountAuthKind;
  subject_id?: string;
  email?: string;
  org?: string;
  workspace?: string;
  project_id?: string;
}

const normLower = (v?: string | null): string => (v ?? '').trim().toLowerCase();

export class AccountStore {
  readonly file: string;
  private data: AccountsFile;

  constructor(file = accountsPath()) {
    this.file = file;
    this.data = fs.existsSync(file) ? readAccountsFile(file) : emptyAccountsFile();
  }

  /** Reloads from disk (useful when external changes occurred or in tests). */
  reload(): AccountsFile {
    this.data = fs.existsSync(this.file) ? readAccountsFile(this.file) : emptyAccountsFile();
    return this.data;
  }

  /** Returns a shallow clone of the current registry state. */
  snapshot(): AccountsFile {
    return {
      version: 1,
      active: { ...this.data.active },
      policy: {
        claude: { ...this.data.policy.claude },
        codex: { ...this.data.policy.codex },
        antigravity: { ...this.data.policy.antigravity },
      },
      accounts: this.data.accounts.map((a) => ({ ...a })),
    };
  }

  existsOnDisk(): boolean {
    return fs.existsSync(this.file);
  }

  list(agent?: AgentKind): StoredAccount[] {
    const items = agent ? this.data.accounts.filter((a) => a.agent === agent) : this.data.accounts;
    return items.map((a) => ({ ...a })).sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
  }

  get(agent: AgentKind, id: string): StoredAccount | null {
    const found = this.data.accounts.find((a) => a.agent === agent && a.id === id);
    return found ? { ...found } : null;
  }

  activeId(agent: AgentKind): string | null {
    const id = this.data.active[agent];
    if (id && this.data.accounts.some((a) => a.agent === agent && a.id === id)) return id;
    return this.list(agent)[0]?.id ?? null;
  }

  active(agent: AgentKind): StoredAccount | null {
    const id = this.activeId(agent);
    return id ? this.get(agent, id) : null;
  }

  autoSwitch(agent: AgentKind): boolean {
    return this.data.policy[agent]?.auto_switch === true;
  }

  /** Generates a unique URL-safe account id (`claude-a1b2c3d4`). */
  newId(agent: AgentKind): string {
    const prefix = agent === 'antigravity' ? 'agy' : agent;
    for (;;) {
      const id = `${prefix}-${randomBytes(4).toString('hex')}`;
      if (ACCOUNT_ID_RE.test(id) && !this.data.accounts.some((a) => a.id === id)) return id;
    }
  }

  /** Picks a unique human label within `agent` («Рабочий», «Рабочий 2», …). */
  uniqueLabel(agent: AgentKind, base: string, skipId?: string): string {
    const clean = (base || 'Аккаунт').trim().replace(/[\r\n\t]+/g, ' ').slice(0, 56) || 'Аккаунт';
    const taken = new Set(
      this.data.accounts
        .filter((a) => a.agent === agent && a.id !== skipId)
        .map((a) => a.label.toLowerCase()),
    );
    if (!taken.has(clean.toLowerCase())) return clean;
    let n = 2;
    while (taken.has(`${clean} ${n}`.toLowerCase())) n++;
    return `${clean} ${n}`.slice(0, 60);
  }

  /**
   * Duplicate detection rules across all 3 harnesses:
   * - Claude Code: `accountUuid` (`subject_id`) OR `(email, org || auth_kind)`
   * - Codex: `(chatgptAccountId, userId)` (`subject_id`) so personal & Business workspaces on one email stay distinct;
   *   falls back to `(email, workspace || org)` when no `subject_id` is available
   * - Antigravity: Google `sub` (`subject_id`) OR `email`; for `gcp_adc` by `project_id`
   * - Secret/key accounts: hashed secret `subject_id`
   */
  findDuplicate(agent: AgentKind, ident: AccountIdentity, skipId?: string): StoredAccount | null {
    const list = this.data.accounts.filter((a) => a.agent === agent && a.id !== skipId);
    const subj = normLower(ident.subject_id);
    const email = normLower(ident.email);
    const org = normLower(ident.org);
    const ws = normLower(ident.workspace);
    const proj = normLower(ident.project_id);

    for (const acc of list) {
      const aSubj = normLower(acc.subject_id);
      const aEmail = normLower(acc.email);
      const aOrg = normLower(acc.org);
      const aWs = normLower(acc.workspace);
      const aProj = normLower(acc.project_id);

      if (subj && aSubj && subj === aSubj && acc.auth_kind === ident.auth_kind) {
        return { ...acc };
      }

      if (ident.auth_kind === 'adc') {
        if (acc.auth_kind === 'adc' && (!proj || !aProj || proj === aProj)) return { ...acc };
        continue;
      }

      if (ident.auth_kind === 'api_key' || ident.auth_kind === 'setup_token' || ident.auth_kind === 'access_token') {
        // Key/token duplicates only match by secret hash (`subject_id`) above
        continue;
      }

      if (agent === 'claude') {
        if (email && aEmail && email === aEmail && acc.auth_kind === ident.auth_kind) {
          if (!org || !aOrg || org === aOrg) return { ...acc };
        }
      } else if (agent === 'codex') {
        // Only match by email if neither has conflicting chatgptAccountId (`subject_id`)
        if (email && aEmail && email === aEmail && acc.auth_kind === ident.auth_kind) {
          if (subj && aSubj && subj !== aSubj) continue;
          if (ws && aWs && ws !== aWs) continue;
          return { ...acc };
        }
      } else if (agent === 'antigravity') {
        if (email && aEmail && email === aEmail && acc.auth_kind === ident.auth_kind) {
          return { ...acc };
        }
      }
    }
    return null;
  }

  upsert(account: StoredAccount, opts: { activate?: boolean } = {}): StoredAccount {
    const idx = this.data.accounts.findIndex((a) => a.agent === account.agent && a.id === account.id);
    if (idx >= 0) {
      this.data.accounts[idx] = { ...account };
    } else {
      this.data.accounts.push({ ...account });
    }
    if (opts.activate || !this.data.active[account.agent]) {
      this.data.active[account.agent] = account.id;
    }
    this.save();
    return this.get(account.agent, account.id)!;
  }

  patch(agent: AgentKind, id: string, patch: AccountPatchRequest): StoredAccount | null {
    const idx = this.data.accounts.findIndex((a) => a.agent === agent && a.id === id);
    if (idx < 0) return null;
    const cur = { ...this.data.accounts[idx]! };
    if (typeof patch.label === 'string') {
      const clean = patch.label.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 60);
      if (!clean) throw new Error('метка аккаунта не может быть пустой');
      cur.label = clean;
    }
    if (typeof patch.auto_eligible === 'boolean') cur.auto_eligible = patch.auto_eligible;
    if (typeof patch.priority === 'number' && Number.isFinite(patch.priority)) cur.priority = Math.floor(patch.priority);
    this.data.accounts[idx] = cur;
    this.save();
    return { ...cur };
  }

  setActive(agent: AgentKind, id: string): StoredAccount | null {
    const found = this.data.accounts.find((a) => a.agent === agent && a.id === id);
    if (!found) return null;
    this.data.active[agent] = id;
    found.last_used_at = new Date().toISOString();
    this.save();
    return { ...found };
  }

  setPolicy(agent: AgentKind, autoSwitch: boolean): boolean {
    this.data.policy[agent] = { auto_switch: autoSwitch };
    this.save();
    return autoSwitch;
  }

  touchLastUsed(agent: AgentKind, id: string): void {
    const found = this.data.accounts.find((a) => a.agent === agent && a.id === id);
    if (!found) return;
    found.last_used_at = new Date().toISOString();
    this.save();
  }

  remove(agent: AgentKind, id: string): StoredAccount | null {
    const idx = this.data.accounts.findIndex((a) => a.agent === agent && a.id === id);
    if (idx < 0) return null;
    const [removed] = this.data.accounts.splice(idx, 1);
    if (this.data.active[agent] === id) {
      const next = this.list(agent)[0];
      this.data.active[agent] = next?.id ?? null;
    }
    this.save();
    return removed ?? null;
  }

  private save(): void {
    this.data = normalizeAccountsFile(this.data);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, JSON.stringify(this.data, null, 2) + '\n');
  }
}
