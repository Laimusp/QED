/**
 * The models Codex offers (T-229, GET /api/codex/models): `model/list` of its app-server — the models of the login with
 * their reasoning levels, no model call, no tokens (checked live 18.11 on 0.170: 4 models, `gpt-6-astra` the default).
 * Read through a short-lived app-server over stdio (helpers/codex.ts `CodexServer`, it exits after a minute without
 * requests). Kept like Claude Code's list (models.ts): MODELS_TTL_MS, a failed read retried not sooner than
 * MODELS_RETRY_MS, the kept list served while a new one is read.
 */
import { CODEX_EFFORTS, MODELS_RETRY_MS, MODELS_TTL_MS, isCodexEffort, isModelValue, type CodexEffort, type CodexModel, type CodexModelsProblem, type CodexModelsResponse } from '../../shared/api.js';
import { CodexServer, parseCodexAccount } from '../helpers/codex.js';
import { locateHelper } from '../helpers/proc.js';

/** `model/list` → the models, Codex's order, hidden ones left out; null — not a list. */
export function parseCodexModels(result: unknown): CodexModel[] | null {
  if (!result || typeof result !== 'object') return null;
  const data = (result as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const out: CodexModel[] = [];
  for (const m of data) {
    if (!m || typeof m !== 'object') continue;
    const r = m as Record<string, unknown>;
    if (r.hidden === true) continue;
    const value = typeof r.model === 'string' && r.model ? r.model : typeof r.id === 'string' ? r.id : '';
    if (!isModelValue(value) || out.some((x) => x.value === value)) continue;
    const efforts: CodexEffort[] = [];
    if (Array.isArray(r.supportedReasoningEfforts)) {
      for (const e of r.supportedReasoningEfforts) {
        const level = e && typeof e === 'object' ? (e as { reasoningEffort?: unknown }).reasoningEffort : e;
        if (isCodexEffort(level) && !efforts.includes(level)) efforts.push(level);
      }
    }
    efforts.sort((a, b) => CODEX_EFFORTS.indexOf(a) - CODEX_EFFORTS.indexOf(b));
    out.push({
      value,
      name: typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName.trim() : value,
      description: typeof r.description === 'string' ? r.description : '',
      efforts,
      default_effort: isCodexEffort(r.defaultReasoningEffort) ? r.defaultReasoningEffort : null,
      is_default: r.isDefault === true,
    });
  }
  return out;
}

export type CodexModelsOutcome = { models: CodexModel[] } | { problem: CodexModelsProblem; detail?: string };

/** Asks a Codex app-server for the list (the login first: without one the list says nothing). Never rejects. */
export async function readCodexModels(server: Pick<CodexServer, 'request'>): Promise<CodexModelsOutcome> {
  try {
    const account = parseCodexAccount(await server.request('account/read', { refreshToken: false }));
    if (account?.kind === 'none') return { problem: 'no-login' };
    const models = parseCodexModels(await server.request('model/list', {}));
    return models ? { models } : { problem: 'failed', detail: 'model/list без списка' };
  } catch (e) {
    const detail = (e as Error)?.message ?? String(e);
    return { problem: /не ответил/.test(detail) ? 'timeout' : 'failed', detail };
  }
}

export interface CodexModelsOptions {
  /** the read itself (tests: a fake); default — a CodexServer of its own, `locateHelper` first */
  read?: () => Promise<CodexModelsOutcome>;
  /** active Codex account env (`CODEX_HOME` + key) so switching accounts refreshes models cleanly (T-418) */
  accountEnv?: () => { key: string; env?: NodeJS.ProcessEnv; extraArgs?: readonly string[] };
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
  version?: string;
}

export class CodexModelsService {
  private readonly read: () => Promise<CodexModelsOutcome>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly log: (line: string) => void;
  private server: CodexServer | null = null;
  private serverKey = '';
  private models: CodexModel[] = [];
  private fetchedAt: number | null = null;
  private problem: CodexModelsProblem | undefined;
  private triedAt: number | null = null;
  private inflight: Promise<CodexModelsResponse> | null = null;

  constructor(opts: CodexModelsOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.read =
      opts.read ??
      (async () => {
        if (!(await locateHelper('codex'))) return { problem: 'no-codex' };
        const acct = opts.accountEnv?.() ?? { key: '' };
        if (this.server && this.serverKey !== acct.key) {
          this.server.close(true);
          this.server = null;
        }
        this.serverKey = acct.key;
        this.server ??= new CodexServer({ log: this.log, version: opts.version, env: acct.env, extraArgs: acct.extraArgs });
        return readCodexModels(this.server);
      });
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? MODELS_TTL_MS;
    this.retryMs = opts.retryMs ?? MODELS_RETRY_MS;
  }

  /** Invalidates cached model catalog and closes the pooled CodexServer (e.g. after account switch, T-418). */
  invalidate(): void {
    this.triedAt = null;
    this.fetchedAt = null;
    this.problem = undefined;
    this.server?.close(true);
    this.server = null;
  }

  /** The list read last; null — none yet. */
  known(): CodexModel[] | null {
    return this.fetchedAt == null ? null : this.models;
  }

  get(): Promise<CodexModelsResponse> {
    const age = this.triedAt == null ? Infinity : this.now() - this.triedAt;
    const due = age < 0 || age >= (this.problem ? this.retryMs : this.ttlMs);
    if (due && !this.inflight) this.start();
    if (this.fetchedAt == null && this.inflight) return this.inflight;
    return Promise.resolve(this.snapshot());
  }

  dispose(): void {
    this.server?.close(true);
    this.server = null;
  }

  private start(): void {
    this.triedAt = this.now();
    this.inflight = this.read()
      .catch((e: unknown): CodexModelsOutcome => ({ problem: 'failed', detail: (e as Error)?.message ?? String(e) }))
      .then((o) => this.apply(o))
      .finally(() => {
        this.inflight = null;
      });
  }

  private snapshot(): CodexModelsResponse {
    const r: CodexModelsResponse = { models: this.models, fetched_at: this.fetchedAt == null ? null : new Date(this.fetchedAt).toISOString() };
    if (this.problem) r.problem = this.problem;
    return r;
  }

  private apply(o: CodexModelsOutcome): CodexModelsResponse {
    if ('models' in o) {
      if (this.problem || this.fetchedAt == null) this.log(`модели Codex: в списке ${o.models.length}`);
      this.models = o.models;
      this.fetchedAt = this.now();
      this.problem = undefined;
    } else {
      if (this.problem !== o.problem) this.log(`модели Codex: список не получен (${o.problem}${o.detail ? `: ${o.detail}` : ''})`);
      this.problem = o.problem;
    }
    return this.snapshot();
  }
}
