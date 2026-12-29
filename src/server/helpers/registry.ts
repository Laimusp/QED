/**
 * Codex, Antigravity and Claude for the second opinion (T-072, D-2026-10-26-T070, SPEC §«Интерфейс» «Другие модели»): which
 * programs are installed, their own login, their limits. QED never asks for nor keeps passwords and keys: it works from
 * the login the program already has.
 *
 * - Programs: `codex --version`, `agy --version` (asynchronous spawn, ~0.1–0.3 s), only when the settings are opened
 *   (`programs()`), a model is connected or checked, or at the start while one is connected. A program not found is
 *   `missing` without a spawn (proc.ts).
 * - Codex: `codex app-server` (codex.ts) — `account/read` tells the login, `account/rateLimits/read` the limits; the
 *   login from the board (`account/login/start`) keeps the process open until `account/login/completed`.
 * - Antigravity: the record of the Credential Manager (agy.ts) + `agy models` (the list, ~4 s) + Google's quota.
 * - Claude (T-241): `claude --version`; the login — Claude Code's own file (`readClaudeLogin`, no process); the limits —
 *   the board's LimitsService (one read of Anthropic for everyone, no request of its own).
 * - Beside the second opinion (T-241): with Codex the main agent (`mainAgent`) Codex's limits are read even when it is
 *   not connected (the board's main gauge), and Claude's are listed (its gauge goes to «Лимиты других моделей»). With
 *   Antigravity the main agent (T-252) — Antigravity's (the main gauge: its group «Gemini»), Claude's and Codex's.
 *   Antigravity's reads are the sleep's numbers too (agy/limits.ts: `agyLimitsFor`, `onAgyLimits`) — one read of Google.
 * - Limits: a cache of HELPER_LIMITS_TTL_MS per model, one read in flight, `refresh` not sooner than
 *   LIMITS_REFRESH_MIN_MS; read only for connected models (`enabled`, installed, checked) and while a board is open
 *   (`boardOpened` / `boardClosed` from ws.ts, or GET /api/helpers/limits itself); fresh numbers go to every board as
 *   `helper-limits`, a changed row as `helpers`.
 * Nothing connected: no network request and no process of codex or agy, except `--version` when the settings open.
 */
import { AGY_EFFORTS, CODEX_EFFORTS, DEFAULT_AGENT, EFFORT_LEVELS, HELPER_IDS, HELPER_LIMITS_TTL_MS, HELPER_USABLE, LIMITS_REFRESH_MIN_MS, isAgyEffort, isCodexEffort, isEffortLevel, isModelValue } from '../../shared/api.js';
import type {
  AgentKind,
  AgyModel,
  HelperId,
  HelperInfo,
  HelperLimitWindow,
  HelperLimits,
  HelperLimitsProblem,
  HelperLimitsResponse,
  HelperLogin,
  HelperPatchRequest,
  HelperState,
  LimitsProblem,
  LimitsResponse,
  ServerMessage,
  SleepThresholdInfo,
} from '../../shared/api.js';
import { HELPER_INSTALL_HINT, HELPER_LABEL, HELPER_LOGIN_HINT, HELPER_STATE_LABEL } from '../../shared/labels.js';
import { readHelperSettings, settingsPath, type HelperSettings } from '../../shared/settings.js';
import { readClaudeLogin, throttleWaitMs, userAgent, type ClaudeLogin, type LimitsService } from '../limits.js';
import { writeHelperSettings } from '../settings.js';
import { agyChoiceProblem, agyModelOf, agyRunModel, parseAgyModelList, splitAgyLevel } from '../agy/models.js';
import { AGY_MODELS_TIMEOUT_MS, agyModelsEnv, fetchAgyQuota, modelGroups, modelLine, rankModels, readAgyCredential, type AgyCredential, type AgyQuotaOutcome } from './agy.js';
import { CodexRpcError, CodexServer, parseCodexAccount, parseCodexLimits, type CodexAccount } from './codex.js';
import { firstLine, locateHelper, parseVersion, runHelper, type HelperRun } from './proc.js';

export interface HelperReviewCheck {
  id: HelperId;
  ok: boolean;
  /** Why this agent cannot run review right now, one Russian line («Codex: не выполнен вход → …», «Codex: лимит до 14:30») */
  reason?: string;
  /** Resolved model to pass to the live review subagent (absent — agent's own default) */
  model?: string;
  /** Resolved reasoning/thinking effort to pass to the live review subagent (absent — model's default) */
  effort?: string;
  version?: string;
}

/** A refusal of a request, by its HTTP status (helpers/routes.ts turns it into the answer). */
export class HelperRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HelperRefusal';
  }
}

/** `--version` of a program (a cold `codex` after an update is the slow case). */
export const VERSION_TIMEOUT_MS = 15_000;
/** The settings opened again sooner than this: the found programs are not looked for again. */
export const PROGRAMS_RECHECK_MS = 10_000;
/** The first GET /api/helpers waits for the programs this long at most, then answers with what it has. */
export const PROGRAMS_WAIT_MS = 5_000;
/** The login from the board stays open this long (a device code of OpenAI lapses in 15 min [гипотеза]), then cancelled. */
export const LOGIN_MAX_MS = 15 * 60_000;
/** `agy models` this fresh is not run again by a check that is not «Проверить снова» (a second opinion runs none with a list). */
export const AGY_MODELS_FRESH_MS = 30 * 60_000;
/** The record of agy: read again no sooner than this while it is missing, lapsed or refused. */
export const AGY_CRED_REREAD_MS = 30_000;
/** GET /api/helpers/limits waits for the reads this long, then answers with the kept numbers (the rest come as `helper-limits`). */
export const LIMITS_WAIT_MS = 10_000;
/** `agy models` that ended this recently is not run again to renew the login (it renewed what it could then). */
export const AGY_RENEW_RUN_MS = 60_000;
/** A token that lapses within this margin is read again. */
const AGY_CRED_MARGIN_MS = 60_000;

export interface HelperRegistryOptions {
  log: (line: string) => void;
  broadcast: (msg: ServerMessage) => void;
  /** `~/.qed/settings.json` (tests: a temp file) */
  settingsFile?: string;
  /** tests: override the shared program lookup */
  locate?: (id: HelperId) => Promise<string | null>;
  /** tests: a run of the program (default: proc.ts `runHelper`) */
  run?: (id: HelperId, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<HelperRun>;
  /** tests: the record of the Credential Manager (default: PowerShell) */
  readAgyCredential?: () => Promise<AgyCredential | null>;
  fetch?: typeof fetch;
  /** Google's address (default: env CLOUD_CODE_URL, else Google's own) */
  cloudCodeUrl?: string;
  now?: () => number;
  ttlMs?: number;
  refreshMinMs?: number;
  /** GET /api/helpers/limits waits for the reads this long at most (default LIMITS_WAIT_MS) */
  limitsWaitMs?: number;
  codexIdleMs?: number;
  /** QED's version for Codex's `clientInfo` */
  version?: string;
  /** false — no check at the start, no poll timer (tests drive every step) */
  autoStart?: boolean;
  /** the board's main agent (`chat_agent`, T-241): Codex — its limits and Claude's are read beside the second opinion */
  mainAgent?: () => AgentKind;
  /** T-261: all agents active on the board (main, launch rules, fixed header, live sessions) — their limits and Claude's beside them */
  wantedAgents?: () => Iterable<AgentKind>;
  /** T-251: the output of a good `agy models` run — the board's list of Antigravity's models takes it (no run of its own) */
  onAgyModels?: (stdout: string) => void;
  /** T-363: called when Antigravity's plan changed in limits and the automatic `agy models` refresh failed */
  onAgyPlanModelsFailed?: () => void;
  /** Claude's limits (the board's LimitsService): Claude as a model of the second opinion and beside a main Codex */
  claudeLimits?: Pick<LimitsService, 'get' | 'onRead'>;
  /** current effective sleep threshold for each agent while `limit_sleep` is on (T-273) */
  sleepThreshold?: (id: HelperId) => SleepThresholdInfo | null;
  /** tests: Claude Code's login (default: its own file, `readClaudeLogin`) */
  readClaudeLogin?: () => ClaudeLogin | null;
  /** T-418: active Codex account env (`CODEX_HOME`) so `HelperRegistry.codex` follows active account switch */
  codexAccountEnv?: () => { env?: NodeJS.ProcessEnv; extraArgs?: readonly string[] };
}

type CheckState = Extract<HelperState, 'ready' | 'no-login' | 'api-key' | 'blocked' | 'failed'>;

interface Check {
  state: CheckState;
  plan: string;
  account: string;
  problem?: string;
  at: number;
}

interface LimitsSlot {
  windows: HelperLimitWindow[];
  fetchedAt: number | null;
  problem?: HelperLimitsProblem;
  /** when the last read started (successful or not) */
  triedAt: number;
  /** no request before this moment (throttled) */
  retryAt: number;
  inflight: Promise<void> | null;
  /** the provider said the included usage is used up (Codex) */
  reached: boolean;
}

interface Slot {
  id: HelperId;
  /** null — not looked for yet */
  installed: boolean | null;
  version: string;
  detectedAt: number;
  detecting: Promise<void> | null;
  check: Check | null;
  checking: Promise<void> | null;
  /** Antigravity: `agy models` of the last good run (the whole ids), and when */
  models?: string[];
  /** Antigravity (T-251): the same run as families with their levels (`AgyModel`) */
  families?: AgyModel[];
  modelsAt: number;
  limits: LimitsSlot;
}

interface CodexLoginState extends HelperLogin {
  id: string;
  device: boolean;
  timer: NodeJS.Timeout;
}

const emptyLimits = (): LimitsSlot => ({ windows: [], fetchedAt: null, triedAt: 0, retryAt: 0, inflight: null, reached: false });

/** «14:30» today, «28.10 14:30» another day (the server's local time). */
export function clock(iso: string, now: number): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString() ? hm : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${hm}`;
}

/** Claude's LimitsProblem → the same words of a model (T-241): `expired` keeps its own advice. */
const CLAUDE_PROBLEM: Record<LimitsProblem, HelperLimitsProblem> = { 'no-login': 'no-login', expired: 'expired', 'rate-limited': 'rate-limited', offline: 'offline', failed: 'failed' };

/** Claude's windows as a model's (T-241): 5 hours and the week, the week of a model family under its name. */
export function claudeHelperWindows(r: LimitsResponse): HelperLimitWindow[] {
  return r.windows.map((w) => ({ kind: w.kind === 'five_hour' ? 'five_hour' : 'seven_day', group: w.kind === 'seven_day_model' ? (w.model ?? '') : '', used: w.used, resets_at: w.resets_at }));
}

/** The text of a failed Codex request → why the limits are missing (its words, as Codex passes them from OpenAI). */
function codexProblem(e: unknown): HelperLimitsProblem {
  const m = e instanceof Error ? e.message : String(e);
  if (/429|rate.?limit|too many/i.test(m)) return 'rate-limited';
  if (/401|unauthori[sz]ed|not logged|login required|sign in/i.test(m)) return 'no-login';
  if (/network|connect|dns|timed? ?out|offline|unreachable|stream/i.test(m) && !(e instanceof Error && /не ответил/.test(m))) return 'offline';
  return 'failed';
}

export class HelperRegistry {
  private readonly log: (line: string) => void;
  private readonly broadcastFn: (msg: ServerMessage) => void;
  private readonly settingsFile: string;
  private readonly locate: (id: HelperId) => Promise<string | null>;
  private readonly run: (id: HelperId, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<HelperRun>;
  private readonly readCred: () => Promise<AgyCredential | null>;
  private readonly fetchImpl?: typeof fetch;
  private readonly cloudCodeUrl?: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly refreshMinMs: number;
  private readonly limitsWaitMs: number;
  private readonly mainAgent: () => AgentKind;
  private readonly wantedAgentsFn: () => Set<AgentKind>;
  private lastWantedKey = '';
  private readonly claudeLimits: Pick<LimitsService, 'get' | 'onRead'> | null;
  private readonly sleepThresholdFn: ((id: HelperId) => SleepThresholdInfo | null) | null;
  private readonly readClaude: () => ClaudeLogin | null;
  private readonly onAgyModels: (stdout: string) => void;
  private readonly onAgyPlanModelsFailed: () => void;
  private offClaudeLimits: (() => void) | null = null;
  private readonly slots: Record<HelperId, Slot>;
  readonly codex: CodexServer;
  private login: CodexLoginState | null = null;
  /** the record of agy as last read: undefined — never, null — no record */
  private cred: AgyCredential | null | undefined = undefined;
  private credAt = 0;
  private credReading: Promise<AgyCredential | null> | null = null;
  /** every read of Antigravity's limits (T-252: the sleep at its limit sees the board's poll too) */
  private readonly agyReaders = new Set<(l: HelperLimits) => void>();
  /** a token Google refused (401): not sent again until the record holds another */
  private agyBadToken: string | null = null;
  /** the token whose renewal through `agy models` was tried (once per token: per its lifetime) */
  private agyRenewTried: string | null = null;
  private agyModelsRun: Promise<string[] | null> | null = null;
  private agyModelsGen = 0;
  private agyModelsRunGen = 0;
  private agyPlanRefreshQueued = false;
  private watchers = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private lastHelpersJson = '';
  private lastLimitsJson = '';

  constructor(opts: HelperRegistryOptions) {
    this.log = opts.log;
    this.broadcastFn = opts.broadcast;
    this.settingsFile = opts.settingsFile ?? settingsPath();
    this.locate = opts.locate ?? ((id) => locateHelper(id));
    this.run = opts.run ?? ((id, args, timeoutMs, env) => runHelper(id, args, { timeoutMs, env }));
    this.readCred = opts.readAgyCredential ?? readAgyCredential;
    this.fetchImpl = opts.fetch;
    this.cloudCodeUrl = opts.cloudCodeUrl;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? HELPER_LIMITS_TTL_MS;
    this.refreshMinMs = opts.refreshMinMs ?? LIMITS_REFRESH_MIN_MS;
    this.limitsWaitMs = opts.limitsWaitMs ?? LIMITS_WAIT_MS;
    const slot = (id: HelperId): Slot => ({ id, installed: null, version: '', detectedAt: 0, detecting: null, check: null, checking: null, modelsAt: 0, limits: emptyLimits() });
    this.slots = { codex: slot('codex'), antigravity: slot('antigravity'), claude: slot('claude') };
    this.mainAgent = opts.mainAgent ?? (() => DEFAULT_AGENT);
    this.wantedAgentsFn = opts.wantedAgents ? () => new Set(opts.wantedAgents!()) : () => new Set([this.mainAgent()]);
    this.claudeLimits = opts.claudeLimits ?? null;
    this.sleepThresholdFn = opts.sleepThreshold ?? null;
    this.readClaude = opts.readClaudeLogin ?? (() => readClaudeLogin());
    this.onAgyModels = opts.onAgyModels ?? (() => {});
    this.onAgyPlanModelsFailed = opts.onAgyPlanModelsFailed ?? (() => {});
    // every read of Anthropic (a board, the sleep at the limit) is Claude's numbers here too: no request of its own
    this.offClaudeLimits = this.claudeLimits?.onRead((r) => this.setClaudeLimits(r)) ?? null;
    // QED's own version for `clientInfo` (Codex names the client in its User-Agent: `qed/<codex> (…) (qed; <version>)`)
    this.codex = new CodexServer({
      log: this.log,
      idleMs: opts.codexIdleMs,
      version: opts.version ?? (userAgent().split('/')[1] || '0.0.0'),
      ...(opts.codexAccountEnv
        ? {
            env: () => opts.codexAccountEnv!().env,
            extraArgs: () => opts.codexAccountEnv!().extraArgs ?? [],
          }
        : {}),
    });
    this.codex.on('notification', (method, params) => this.onCodexNotification(method, params));
    this.codex.on('exit', () => {
      if (this.login) this.finishLogin(false, 'Codex app-server вышел');
    });
    if (opts.autoStart !== false) {
      // a model connected before the restart: its login is checked again, in the background
      const s = this.settings();
      const enabled = HELPER_IDS.filter((id) => s[id].enabled);
      if (enabled.length) {
        const t = setTimeout(() => {
          for (const id of enabled) void this.ensureChecked(id);
        }, 0);
        t.unref?.();
      }
    }
  }

  // ---------- what the board sees ----------------------------------------------------------------

  private settings(): HelperSettings {
    return readHelperSettings(this.settingsFile);
  }

  /** The rows of both models, no network, no process (HELPER_IDS order). */
  list(): HelperInfo[] {
    const s = this.settings();
    return HELPER_IDS.map((id) => this.info(id, s));
  }

  private info(id: HelperId, s: HelperSettings = this.settings()): HelperInfo {
    const slot = this.slots[id];
    const enabled = s[id].enabled;
    let state: HelperState;
    if (slot.installed === false) state = 'missing';
    else if (!enabled) state = 'off';
    else if (slot.checking || !slot.check) state = 'checking';
    else state = slot.check.state;
    const out: HelperInfo = {
      id,
      state,
      ...(slot.installed !== false && slot.check ? { auth_state: slot.check.state } : {}),
      enabled,
      version: slot.version,
      plan: slot.check?.plan ?? '',
      account: slot.check?.account ?? '',
      checked_at: slot.check ? new Date(slot.check.at).toISOString() : null,
    };
    if (slot.installed !== false && state !== 'checking' && slot.check?.problem) out.problem = slot.check.problem;
    if (id === 'antigravity') {
      out.model = s.antigravity.model;
      // T-251: its level apart from the model, as Claude's and Codex's
      out.effort = s.antigravity.effort;
      if (slot.models) out.models = slot.models;
    }
    if (id === 'claude') {
      out.model = s.claude.model;
      out.effort = s.claude.effort;
    }
    if (id === 'codex') {
      out.model = s.codex.model;
      out.effort = s.codex.effort;
    }
    if (id === 'codex' && this.login) {
      const l: HelperLogin = { url: this.login.url };
      if (this.login.code) l.code = this.login.code;
      if (this.login.expires_at) l.expires_at = this.login.expires_at;
      out.login = l;
    }
    return out;
  }

  /** `helpers` to every board when a row changed. */
  private broadcastHelpers(): void {
    if (this.disposed) return;
    const helpers = this.list();
    const json = JSON.stringify(helpers);
    if (json === this.lastHelpersJson) return;
    this.lastHelpersJson = json;
    this.broadcastFn({ type: 'helpers', helpers });
  }

  private broadcastLimits(): void {
    if (this.disposed) return;
    const limits = this.limitsSnapshot();
    const json = JSON.stringify(limits);
    if (json === this.lastLimitsJson) return;
    this.lastLimitsJson = json;
    this.broadcastFn({ type: 'helper-limits', limits });
  }

  // ---------- programs ---------------------------------------------------------------------------

  /**
   * GET /api/helpers[?check=1]: the first call waits for the programs (≤ PROGRAMS_WAIT_MS), later ones answer at once
   * and look for them again in the background. With `check = true` (Settings → «Ревью» or the one-off chooser), also
   * checks login status for installed agents that haven't been checked yet without flipping their `enabled` toggle.
   */
  async programs(check = false): Promise<HelperInfo[]> {
    const fresh = HELPER_IDS.some((id) => this.slots[id].installed === null);
    const needsCheck = (id: HelperId) =>
      this.slots[id].installed === true &&
      !this.slots[id].checking &&
      (!this.slots[id].check || !HELPER_USABLE.includes(this.slots[id].check.state));
    const p = Promise.all(
      HELPER_IDS.map(async (id) => {
        await this.detect(id, !fresh && this.now() - this.slots[id].detectedAt >= PROGRAMS_RECHECK_MS);
        if (check && needsCheck(id)) {
          await this.recheck(id, false).catch(() => undefined);
        }
      }),
    );
    if (fresh || (check && HELPER_IDS.some(needsCheck))) {
      await Promise.race([p, new Promise((r) => setTimeout(r, PROGRAMS_WAIT_MS).unref?.())]);
    } else {
      void p;
    }
    return this.list();
  }

  /** Looks the program up and asks its version (single flight per program); `again` — even when known. */
  private detect(id: HelperId, again = false): Promise<void> {
    const slot = this.slots[id];
    if (slot.detecting) return slot.detecting;
    if (slot.installed !== null && !again) return Promise.resolve();
    const p = (async () => {
      const where = await this.locate(id).catch(() => null);
      if (!where) {
        if (slot.installed !== false) this.log(`${HELPER_LABEL[id]}: программа не найдена`);
        slot.installed = false;
        slot.version = '';
        return;
      }
      const r = await this.run(id, ['--version'], VERSION_TIMEOUT_MS);
      const version = r.code === 0 ? parseVersion(r.stdout) || parseVersion(r.stderr) : '';
      if (r.code !== 0) this.log(`${HELPER_LABEL[id]}: --version не сработал (${r.timedOut ? 'не ответил' : `код ${r.code}`})${firstLine(r.stderr, r.failed ?? '') ? `: ${firstLine(r.stderr, r.failed ?? '')}` : ''}`);
      // found on PATH but would not start (a broken install): still «installed», the check tells what is wrong
      slot.installed = true;
      slot.version = version;
    })()
      .catch((e) => this.log(`${HELPER_LABEL[id]}: поиск программы не удался: ${(e as Error).message}`))
      .finally(() => {
        slot.detectedAt = this.now();
        slot.detecting = null;
        this.broadcastHelpers();
      });
    slot.detecting = p;
    return p;
  }

  // ---------- connect, check, patch --------------------------------------------------------------

  /** «Подключить», «Проверить снова»: `enabled` + the program looked for again + the login checked now. */
  async connect(id: HelperId): Promise<HelperInfo> {
    this.alive();
    await this.detect(id, true);
    if (this.slots[id].installed === false) return this.info(id);
    if (!this.settings()[id].enabled) {
      this.saveSettings(id, { enabled: true });
      this.log(`${HELPER_LABEL[id]}: подключаю, проверяю вход`);
    }
    await this.recheck(id, true);
    return this.info(id);
  }

  /**
   * «Отключить» (`enabled: false`), `enabled: true` (as «Подключить»), the model of Antigravity (null — the strongest; T-251:
   * a family of its list, a whole id of it too), of Claude and Codex (T-243: Codex's own list, null — its config.toml) and
   * their level (`effort`, null — the model's own; Antigravity's — one its family has, T-251).
   */
  async patch(id: HelperId, req: HelperPatchRequest): Promise<HelperInfo> {
    this.alive();
    if (!req || typeof req !== 'object') throw new HelperRefusal(400, 'тело должно быть JSON-объектом');
    for (const k of Object.keys(req)) if (k !== 'enabled' && k !== 'model' && k !== 'effort') throw new HelperRefusal(400, `неизвестное поле ${k}`);
    if ('enabled' in req && typeof req.enabled !== 'boolean') throw new HelperRefusal(400, 'enabled — true или false');
    if ('effort' in req) {
      const e = req.effort ?? null;
      if (id === 'antigravity') {
        if (e !== null && !isAgyEffort(e)) throw new HelperRefusal(400, `глубина ${JSON.stringify(e)} — нужна одна из: ${AGY_EFFORTS.join(', ')} (null — как у модели)`);
        // the family chosen with it, else the one of the file: a level it lacks is refused while the list is known
        const m = 'model' in req ? (req.model ?? null) : this.settings().antigravity.model;
        const why = e !== null && m ? agyChoiceProblem({ model: m, effort: e }, this.slots.antigravity.families ?? null) : null;
        if (why) throw new HelperRefusal(400, why);
      }
      if (id === 'codex' && e !== null && !isCodexEffort(e)) throw new HelperRefusal(400, `глубина ${JSON.stringify(e)} — нужна одна из: ${CODEX_EFFORTS.join(', ')} (null — как у модели)`);
      if (id === 'claude' && e !== null && !isEffortLevel(e)) throw new HelperRefusal(400, `глубина ${JSON.stringify(e)} — нужна одна из: ${EFFORT_LEVELS.join(', ')} (null — как решит Claude Code)`);
      this.saveSettings(id, { effort: e });
      this.log(`${HELPER_LABEL[id]}: глубина ревью — ${e ?? 'как у модели'}`);
    }
    if ('model' in req) {
      const m = req.model;
      if (id === 'codex') {
        // Codex's own list (GET /api/codex/models): any model name it takes; null — its config.toml's
        if (m !== null && !isModelValue(m)) throw new HelperRefusal(400, `модель ${JSON.stringify(m)} — нужно имя модели одним словом, как в списке Codex (null — его модель из config.toml)`);
        this.saveSettings(id, { model: m });
        this.log(`Codex: модель ревью — ${m ?? 'как в его config.toml'}`);
      } else if (id === 'claude') {
        // the list is Claude Code's own (the board's menu of models): any model name it takes; null — its default
        if (m !== null && !isModelValue(m)) throw new HelperRefusal(400, `модель ${JSON.stringify(m)} — нужно имя модели одним словом, как в списке Claude Code (null — его модель по умолчанию)`);
        this.saveSettings(id, { model: m });
        this.log(`Claude: модель ревью — ${m ?? 'как в Claude Code по умолчанию'}`);
      } else {
        if (m !== null && !isModelValue(m)) throw new HelperRefusal(400, `модель ${JSON.stringify(m)} — нужно имя модели одним словом, как в agy models (null — самая сильная)`);
        // T-251: a family of the list (`gemini-4-neon`) or a whole id of it (`gemini-4-neon-high`)
        const known = this.slots.antigravity.families;
        if (m !== null && known?.length && !agyModelOf(m, known)) throw new HelperRefusal(400, `модели ${m} нет в списке agy models → выбери из списка или нажми «Проверить снова»`);
        this.saveSettings(id, { model: m });
        this.log(`Antigravity: модель ревью — ${m ?? 'самая сильная из списка'}`);
      }
    }
    if (req.enabled === true) return this.connect(id);
    if (req.enabled === false && this.settings()[id].enabled) {
      this.saveSettings(id, { enabled: false });
      this.log(`${HELPER_LABEL[id]}: отключён`);
      if (id === 'codex') {
        if (this.login) await this.cancelLogin();
        this.codex.close();
      }
      this.broadcastLimits(); // the model leaves the limits
    }
    this.broadcastHelpers();
    return this.info(id);
  }

  private saveSettings(id: HelperId, patch: { enabled?: boolean; model?: string | null; effort?: string | null }): void {
    try {
      writeHelperSettings(id, patch, this.settingsFile);
    } catch (e) {
      throw new HelperRefusal(500, `настройки не сохранены: ${(e as Error).message}`);
    }
  }

  private alive(): void {
    if (this.disposed) throw new HelperRefusal(503, 'сервер останавливается');
  }

  /** Checked at least once (the start, a limits read before the first check). */
  private ensureChecked(id: HelperId): Promise<void> {
    const slot = this.slots[id];
    if (slot.checking) return slot.checking;
    if (slot.check) return Promise.resolve();
    return this.recheck(id, false);
  }

  /**
   * The login checked now (single flight per model: two «Подключить» at once share one check). `full` — Antigravity
   * runs `agy models` even when its last run is fresh. A usable login then reads the limits.
   */
  private recheck(id: HelperId, full: boolean): Promise<void> {
    const slot = this.slots[id];
    if (slot.checking) return slot.checking;
    const p = (async () => {
      await this.detect(id);
      if (slot.installed === false) return;
      const check = id === 'codex' ? await this.checkCodex() : id === 'claude' ? this.checkClaude() : await this.checkAgy(full);
      this.setCheck(id, check);
    })()
      .catch((e) => {
        this.log(`${HELPER_LABEL[id]}: проверка входа не удалась: ${(e as Error).message}`);
        this.setCheck(id, { state: 'failed', plan: slot.check?.plan ?? '', account: slot.check?.account ?? '', problem: 'вход не проверен → нажми «Проверить снова»', at: this.now() });
      })
      .finally(() => {
        slot.checking = null;
        this.broadcastHelpers();
        if (!this.disposed && this.limitsWanted(id)) void this.readLimits(id, 'force');
      });
    slot.checking = p;
    this.broadcastHelpers(); // «проверяю вход…»
    return p;
  }

  private setCheck(id: HelperId, check: Check): void {
    const prev = this.slots[id].check;
    if (!prev || prev.state !== check.state) this.log(`${HELPER_LABEL[id]}: ${HELPER_STATE_LABEL[check.state]}${check.plan ? ` · ${check.plan}` : ''}`);
    this.slots[id].check = check;
  }

  private checkFromCodexAccount(acc: CodexAccount): Check {
    const at = this.now();
    if (acc.kind === 'none') return { state: 'no-login', plan: '', account: '', problem: `не выполнен вход → ${HELPER_LOGIN_HINT.codex}`, at };
    if (acc.kind === 'api-key') return { state: 'api-key', plan: '', account: '', at };
    return { state: 'ready', plan: acc.plan, account: acc.email, at };
  }

  /** `account/read` → the row; Codex not answering → `failed`. */
  private async checkCodex(): Promise<Check> {
    let acc: CodexAccount | null;
    try {
      acc = parseCodexAccount(await this.codex.request('account/read', { refreshToken: false }));
    } catch (e) {
      this.log(`Codex: account/read не прошёл: ${(e as Error).message}`);
      return { state: 'failed', plan: '', account: '', problem: 'не ответил → проверь, что codex запускается в терминале', at: this.now() };
    }
    if (!acc) return { state: 'failed', plan: '', account: '', problem: 'ответил непонятно → обнови Codex CLI', at: this.now() };
    return this.checkFromCodexAccount(acc);
  }

  /**
   * Claude Code's login (T-241): its own file, no process. A subscription login — `ready` with its plan; none, with an API
   * key in the server's environment — `api-key` (Claude Code works with it, no subscription limits); none — `no-login`.
   */
  private checkClaude(): Check {
    const at = this.now();
    let login: ClaudeLogin | null;
    try {
      login = this.readClaude();
    } catch (e) {
      this.log(`Claude: ${(e as Error).message}`);
      return { state: 'failed', plan: this.slots.claude.check?.plan ?? '', account: '', problem: 'файл входа Claude Code не читается → нажми «Проверить снова»', at };
    }
    if (login) return { state: 'ready', plan: login.plan ?? '', account: login.email ?? '', at };
    if (process.env.ANTHROPIC_API_KEY) return { state: 'api-key', plan: '', account: '', at };
    return { state: 'no-login', plan: '', account: '', problem: `не выполнен вход → ${HELPER_LOGIN_HINT.claude}`, at };
  }

  /** The record of agy (cached until its token lapses); throws when PowerShell fails. */
  private agyCred(force = false): Promise<AgyCredential | null> {
    if (this.credReading) return this.credReading;
    const now = this.now();
    const c = this.cred;
    if (!force && c !== undefined) {
      const usable = c && c.token !== this.agyBadToken && (c.expiresAt == null || c.expiresAt > now + AGY_CRED_MARGIN_MS);
      if (usable || now - this.credAt < AGY_CRED_REREAD_MS) return Promise.resolve(c);
    }
    const p = this.readCred()
      .then((r) => {
        if (r?.token !== this.cred?.token && this.cred !== undefined) this.log(r ? 'Antigravity: вход в диспетчере обновился' : 'Antigravity: записи входа в диспетчере нет');
        this.cred = r;
        return r;
      })
      .finally(() => {
        this.credAt = this.now();
        this.credReading = null;
      });
    this.credReading = p;
    return p;
  }

  /**
   * `agy models` with QED's profile folder → the list (the last good one stays when it fails); null — it failed. One run
   * at a time: a check, plan-change refresh and a renewal of the login share it. agy renews a lapsed login when it starts.
   */
  private agyModels(): Promise<string[] | null> {
    if (this.agyModelsRun) return this.agyModelsRun;
    const gen = this.agyModelsGen;
    this.agyModelsRunGen = gen;
    const p = (async () => {
      const r = await this.run('antigravity', ['models'], AGY_MODELS_TIMEOUT_MS, agyModelsEnv());
      const list = r.code === 0 ? parseAgyModelList(r.stdout) : null;
      const models = list?.ids ?? [];
      if (list && models.length) {
        const slot = this.slots.antigravity;
        const changed = JSON.stringify(slot.models) !== JSON.stringify(models);
        if (changed) this.log(`Antigravity: моделей в agy models — ${models.length}`);
        slot.models = models;
        slot.families = list.models;
        slot.modelsAt = this.now();
        this.onAgyModels(r.stdout);
        if (changed) this.broadcastHelpers();
        return models;
      }
      this.log(`Antigravity: agy models не сработал (${r.timedOut ? 'не ответил' : r.failed ? r.failed : `код ${r.code}`})${firstLine(r.stderr, r.stdout) ? `: ${firstLine(r.stderr, r.stdout)}` : ''}`);
      return null;
    })().finally(() => {
      this.agyModelsRun = null;
      if (this.agyPlanRefreshQueued && !this.disposed) {
        this.agyPlanRefreshQueued = false;
        if (this.agyModelsRunGen < this.agyModelsGen) void this.refreshAgyModelsForPlan();
      }
    });
    this.agyModelsRun = p;
    return p;
  }

  /** Refreshes `agy models` once after a plan change in limits, deduplicating parallel triggers (T-363). */
  private refreshAgyModelsForPlan(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.agyModelsRun) {
      if (this.agyModelsRunGen < this.agyModelsGen) this.agyPlanRefreshQueued = true;
      return this.agyModelsRun.then(() => undefined);
    }
    return this.agyModels()
      .then((models) => {
        if (!models && !this.disposed) this.onAgyPlanModelsFailed();
      })
      .catch(() => {
        if (!this.disposed) this.onAgyPlanModelsFailed();
      });
  }

  /** Resets cached credential/limits for `id` after an active account switch (T-418) and triggers a refresh. */
  onAccountSwitch(id: HelperId): void {
    if (this.disposed) return;
    const slot = this.slots[id];
    slot.limits.triedAt = 0;
    slot.limits.retryAt = 0;
    if (id === 'antigravity') {
      this.cred = undefined;
      this.credAt = 0;
      this.agyBadToken = null;
      this.agyRenewTried = null;
      this.agyModelsGen++;
    } else if (id === 'codex') {
      this.codex.close(false);
    }
    void this.recheck(id, true).catch(() => undefined);
    void this.limits(true).catch(() => undefined);
  }

  /** Syncs a fresh model list obtained outside HelperRegistry (e.g. AgyModelsService refresh, T-363) without looping back. */
  noteAgyModels(ids: readonly string[], families: readonly AgyModel[]): void {
    if (this.disposed || !ids.length || !families.length) return;
    const slot = this.slots.antigravity;
    const nextIds = [...ids];
    const changed = JSON.stringify(slot.models) !== JSON.stringify(nextIds);
    slot.models = nextIds;
    slot.families = [...families];
    slot.modelsAt = this.now();
    if (changed) {
      this.log(`Antigravity: список моделей обновлён (${nextIds.length})`);
      this.broadcastHelpers();
    }
  }

  /**
   * The login of agy lapsed or Google refused it: `agy models` once per token (agy renews the login when it starts),
   * then the record again. A new usable token — returned; the same one, none or still lapsed — null (`stale-login`
   * until agy runs and renews it). QED never renews the token itself.
   */
  private async renewAgyLogin(cred: AgyCredential): Promise<AgyCredential | null> {
    if (this.agyRenewTried === cred.token) return null;
    this.agyRenewTried = cred.token;
    // a run that ended a moment ago already had its chance to renew it: the record is read again only
    if (this.now() - this.slots.antigravity.modelsAt > AGY_RENEW_RUN_MS) {
      this.log('Antigravity: вход истёк — запускаю agy models, он обновит его сам');
      await this.agyModels();
    }
    let next: AgyCredential | null;
    try {
      next = await this.agyCred(true);
    } catch (e) {
      this.log(`Antigravity: ${(e as Error).message}`);
      return null;
    }
    if (!next || next.token === cred.token || (next.expiresAt != null && next.expiresAt <= this.now())) {
      this.log('Antigravity: agy вход не обновил — цифры подождут его следующего запуска');
      return null;
    }
    return next;
  }

  /**
   * The record + `agy models` (`full`, or the last good run is older than AGY_MODELS_FRESH_MS). A record and the list —
   * `ready`; no record, but the list — `ready` (a way of login whose limits QED cannot read); the list failed and Google
   * refuses the country — `blocked`; no record and no list — `no-login`.
   */
  private async checkAgy(full: boolean): Promise<Check> {
    const slot = this.slots.antigravity;
    const at = () => this.now();
    const fresh = !full && slot.models?.length && this.now() - slot.modelsAt < AGY_MODELS_FRESH_MS;
    // the list first, the record after it: `agy models` may renew a lapsed login while it runs
    const models = fresh ? (slot.models ?? null) : await this.agyModels();
    const cred = await this.agyCred(true).catch((e: Error) => {
      this.log(`Antigravity: ${e.message}`);
      return undefined;
    });
    const account = cred?.email ?? '';
    const plan = slot.check?.plan ?? '';
    if (models) return { state: 'ready', plan, account, at: at() };
    if (cred === null) return { state: 'no-login', plan: '', account: '', problem: `не выполнен вход → ${HELPER_LOGIN_HINT.antigravity}`, at: at() };
    if (cred) {
      // agy failed with a login present: Google's word on the country tells «blocked» from «agy is broken»
      const q = await this.agyQuota(cred);
      if ('windows' in q) this.applyLimits('antigravity', q);
      if (q.blockedCountry) return { state: 'blocked', plan, account, problem: 'Google не пускает из твоей страны, а agy models не запустился → нужен доступ к Google из другой страны', at: at() };
    }
    return { state: 'failed', plan, account, problem: 'agy models не сработал → набери agy в терминале и посмотри, что он пишет', at: at() };
  }

  // ---------- Codex login from the board ---------------------------------------------------------

  /**
   * «Войти»: Codex's own login — `device` false: a page of OpenAI to open in the browser of the PC; true: a code to type
   * on any device. Never over a login Codex already has (it would replace the person's login): that is refused.
   */
  async startLogin(device: boolean): Promise<HelperInfo> {
    this.alive();
    await this.detect('codex');
    if (this.slots.codex.installed === false) throw new HelperRefusal(409, `Codex не установлен → ${HELPER_INSTALL_HINT.codex}`);
    if (this.login && this.login.device === device) return this.info('codex');
    if (this.login) await this.cancelLogin();
    let acc: CodexAccount | null;
    try {
      acc = parseCodexAccount(await this.codex.request('account/read', { refreshToken: false }));
    } catch (e) {
      throw new HelperRefusal(502, `Codex не ответил → проверь, что codex запускается в терминале (${(e as Error).message})`);
    }
    // only over «no login» for sure: an answer QED does not read may hide a login the new one would replace
    if (!acc) throw new HelperRefusal(502, 'Codex ответил на проверку входа непонятно → войди командой codex login в терминале');
    if (acc.kind !== 'none') {
      this.setCheck('codex', this.checkFromCodexAccount(acc));
      this.broadcastHelpers();
      throw new HelperRefusal(409, `вход в Codex уже выполнен${acc.kind === 'chatgpt' && acc.email ? ` (${acc.email})` : ''} → другим аккаунтом: codex logout в терминале и снова «Войти»`);
    }
    let r: unknown;
    try {
      r = await this.codex.request('account/login/start', device ? { type: 'chatgptDeviceCode' } : { type: 'chatgpt' });
    } catch (e) {
      const m = e instanceof CodexRpcError ? e.message : (e as Error).message;
      throw new HelperRefusal(502, `Codex не начал вход: ${m}`);
    }
    const o = (r ?? {}) as { loginId?: unknown; authUrl?: unknown; verificationUrl?: unknown; userCode?: unknown };
    const url = device ? o.verificationUrl : o.authUrl;
    if (typeof o.loginId !== 'string' || typeof url !== 'string' || !/^https?:\/\//i.test(url) || (device && typeof o.userCode !== 'string')) {
      throw new HelperRefusal(502, 'Codex ответил на вход непонятно → обнови Codex CLI или войди командой codex login в терминале');
    }
    const timer = setTimeout(() => void this.cancelLogin('время входа вышло'), LOGIN_MAX_MS);
    timer.unref?.();
    this.codex.hold(true);
    this.login = { id: o.loginId, device, url, code: device ? (o.userCode as string) : undefined, expires_at: new Date(this.now() + LOGIN_MAX_MS).toISOString(), timer };
    if (!this.login.code) delete this.login.code;
    this.log(`Codex: вход начат ${device ? 'кодом' : 'в браузере'}`);
    this.broadcastHelpers();
    return this.info('codex');
  }

  /** «Отмена» of the login from the board (and its time running out). */
  async cancelLogin(why = 'вход отменён'): Promise<HelperInfo> {
    const l = this.login;
    if (l) {
      this.finishLogin(false, why, true);
      await this.codex.request('account/login/cancel', { loginId: l.id }).catch(() => undefined);
    }
    return this.info('codex');
  }

  private onCodexNotification(method: string, params: unknown): void {
    if (method !== 'account/login/completed' || !this.login) return;
    const p = (params ?? {}) as { loginId?: unknown; success?: unknown; error?: unknown };
    if (typeof p.loginId === 'string' && p.loginId !== this.login.id) return;
    this.finishLogin(p.success === true, typeof p.error === 'string' ? p.error : '');
  }

  /** The login ends: success → the login is checked again (and the limits read); else its row tells it did not go. */
  private finishLogin(success: boolean, error: string, cancelled = false): void {
    const l = this.login;
    if (!l) return;
    clearTimeout(l.timer);
    this.login = null;
    this.codex.hold(false);
    if (success) {
      this.log('Codex: вход выполнен');
      void this.recheck('codex', true);
      return;
    }
    this.log(`Codex: ${cancelled ? error : `вход не прошёл${error ? `: ${error}` : ''}`}`);
    const slot = this.slots.codex;
    if (!cancelled && slot.check && slot.check.state === 'no-login') slot.check = { ...slot.check, problem: 'вход Codex не прошёл → нажми «Войти» ещё раз или набери codex login в терминале' };
    this.broadcastHelpers();
  }

  // ---------- limits -------------------------------------------------------------------------------

  /** Connected: `enabled`, installed and checked (its login may have gone since — the limits then say so). */
  private connected(id: HelperId, s: HelperSettings = this.settings()): boolean {
    const slot = this.slots[id];
    return s[id].enabled && slot.installed !== false && slot.check !== null;
  }

  /**
   * Its limits are wanted beside the second opinion (T-241, T-261): any non-Claude agent active on the board (main,
   * launch rules, fixed header, live sessions) — its own limits, and Claude's beside it when any non-Claude is active.
   */
  private besideMain(id: HelperId): boolean {
    if (this.slots[id].installed === false) return false;
    const wanted = this.wantedAgentsFn();
    if (id === 'claude') {
      for (const a of wanted) if (a !== 'claude') return true;
      return false;
    }
    return wanted.has(id);
  }

  /**
   * The limits are read and shown: connected, or wanted beside the second opinion and checked — Codex and Antigravity
   * even with no login (the main gauge says so), Claude only with a subscription login (by a key it has no limits to show).
   */
  private limitsWanted(id: HelperId, s: HelperSettings = this.settings()): boolean {
    if (this.connected(id, s)) return true;
    const check = this.slots[id].check;
    if (!this.besideMain(id) || !check) return false;
    return id !== 'claude' || check.state === 'ready';
  }

  /**
   * The main agent, launch rules, header setting or live sessions changed (T-241, T-261): the list of limits follows at
   * once. `onlyIfChanged` — skip when the active agent set did not change (session ticks).
   */
  mainAgentChanged(onlyIfChanged = false): void {
    if (this.disposed) return;
    const key = [...this.wantedAgentsFn()].sort().join(',');
    if (onlyIfChanged && key === this.lastWantedKey) return;
    this.lastWantedKey = key;
    for (const id of HELPER_IDS)
      if (this.besideMain(id))
        void (async () => {
          await this.detect(id).catch(() => undefined);
          await this.ensureChecked(id).catch(() => undefined);
          if (this.limitsWanted(id)) await this.readLimits(id, 'ttl');
          this.broadcastLimits();
        })();
    this.broadcastLimits();
  }

  /**
   * The numbers of a session's own app-server (T-232: a read of the sleep, the rolling update after a model answer):
   * Codex's main gauge shows what its sleep sees, sooner than its own poll. A failed read or older numbers tell nothing.
   */
  noteCodexLimits(r: LimitsResponse): void {
    if (this.disposed || r.problem || !r.windows.length || !r.fetched_at) return;
    const L = this.slots.codex.limits;
    const at = Date.parse(r.fetched_at);
    if (!Number.isFinite(at) || (L.fetchedAt != null && at <= L.fetchedAt)) return;
    L.windows = r.windows.filter((w) => w.kind !== 'seven_day_model').map((w) => ({ kind: w.kind === 'five_hour' ? 'five_hour' : 'seven_day', group: '', used: w.used, resets_at: w.resets_at }));
    L.fetchedAt = at;
    L.problem = undefined;
    this.broadcastLimits();
  }

  /**
   * Antigravity's limits for the sleep at its limit (T-252, agy/limits.ts): the program looked for and its login checked
   * when not yet, then a read of `mode` (`force` — now; a read in flight is shared) — whether or not it is connected or
   * the main agent: its sessions spend the quota. Resolves with the numbers kept; null — no program or no check.
   */
  async agyLimitsFor(mode: 'ttl' | 'refresh' | 'force'): Promise<HelperLimits | null> {
    if (this.disposed) return null;
    const slot = this.slots.antigravity;
    if (slot.installed === null) await this.detect('antigravity').catch(() => undefined);
    if (slot.installed === false) return null;
    await this.ensureChecked('antigravity').catch(() => undefined);
    if (!slot.check) return null;
    await this.readLimits('antigravity', mode);
    return this.agySnapshot();
  }

  /** `fn` gets Antigravity's numbers after every read (the board's poll, a check, the sleep's own); returns the unsubscribe. */
  onAgyLimits(fn: (l: HelperLimits) => void): () => void {
    this.agyReaders.add(fn);
    return () => this.agyReaders.delete(fn);
  }

  private agySnapshot(): HelperLimits {
    const L = this.slots.antigravity.limits;
    return { id: 'antigravity', windows: L.windows, fetched_at: L.fetchedAt == null ? null : new Date(L.fetchedAt).toISOString(), ...(L.problem ? { problem: L.problem } : {}) };
  }

  /** Claude's numbers as LimitsService read them: its own time of the read, its problem in a model's words. */
  private setClaudeLimits(r: LimitsResponse): void {
    if (this.disposed) return;
    const L = this.slots.claude.limits;
    const at = r.fetched_at ? Date.parse(r.fetched_at) : NaN;
    L.windows = claudeHelperWindows(r);
    L.fetchedAt = Number.isFinite(at) ? at : null;
    L.problem = r.problem ? CLAUDE_PROBLEM[r.problem] : undefined;
    this.broadcastLimits();
  }

  private limitsSnapshot(): HelperLimitsResponse {
    const s = this.settings();
    const helpers: HelperLimits[] = [];
    for (const id of HELPER_IDS) {
      if (!this.limitsWanted(id, s)) continue;
      const L = this.slots[id].limits;
      const h: HelperLimits = { id, windows: L.windows, fetched_at: L.fetchedAt == null ? null : new Date(L.fetchedAt).toISOString() };
      if (L.problem) h.problem = L.problem;
      const th = this.sleepThresholdFn?.(id);
      if (th) h.sleep_threshold = th;
      helpers.push(h);
    }
    return { helpers };
  }

  /** GET /api/helpers/limits: the connected models, read within the TTL (`refresh` — now, at most once a minute). */
  async limits(refresh = false): Promise<HelperLimitsResponse> {
    if (this.disposed) return { helpers: [] };
    const s = this.settings();
    const ids = HELPER_IDS.filter((id) => (s[id].enabled || this.besideMain(id)) && this.slots[id].installed !== false);
    // right after the start the first check of a connected model is still going: its answer waits for it; a slow read
    // (Google through a proxy, agy renewing its login ~6 s) does not hold the board — the numbers follow as `helper-limits`
    const work = (async () => {
      // beside a main Codex nobody pressed «Подключить»: the program is looked for here
      await Promise.all(ids.map((id) => (this.slots[id].installed === null ? this.detect(id).catch(() => undefined) : undefined)));
      await Promise.all(ids.map((id) => this.ensureChecked(id).catch(() => undefined)));
      await Promise.all(ids.filter((id) => this.limitsWanted(id)).map((id) => this.readLimits(id, refresh ? 'refresh' : 'ttl')));
    })();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((r) => (timer = setTimeout(r, this.limitsWaitMs)))]);
    clearTimeout(timer);
    return this.limitsSnapshot();
  }

  /**
   * One read per model at a time; `ttl` — when the last one is older than the TTL, `refresh` — older than the minimum
   * interval, `force` — now (a check just ended).
   */
  private readLimits(id: HelperId, mode: 'ttl' | 'refresh' | 'force'): Promise<void> {
    const L = this.slots[id].limits;
    if (L.inflight) return L.inflight;
    const now = this.now();
    const age = now - L.triedAt;
    if (mode !== 'force' && L.triedAt && age < (mode === 'refresh' ? this.refreshMinMs : this.ttlMs)) return Promise.resolve();
    L.triedAt = now;
    if (id === 'claude') {
      // LimitsService's cache and single flight: its answer comes through `onRead` as well (the same numbers twice — once shown)
      const read = this.claudeLimits ? this.claudeLimits.get(mode !== 'ttl') : Promise.resolve<LimitsResponse>({ windows: [], fetched_at: null, problem: 'failed' });
      const p = read
        .then((r) => this.setClaudeLimits(r))
        .catch((e) => this.log(`Claude: лимиты не прочитаны: ${(e as Error).message}`))
        .finally(() => {
          L.inflight = null;
        });
      L.inflight = p;
      return p;
    }
    const p = (id === 'codex' ? this.codexLimits() : this.agyLimits())
      .then((o) => this.applyLimits(id, o))
      .catch((e) => {
        this.log(`${HELPER_LABEL[id]}: лимиты не прочитаны: ${(e as Error).message}`);
        this.applyLimits(id, { problem: 'failed' });
      })
      .finally(() => {
        L.inflight = null;
      });
    L.inflight = p;
    return p;
  }

  private applyLimits(id: HelperId, o: { windows: HelperLimitWindow[]; reached?: boolean } | { problem: HelperLimitsProblem; retryAt?: number }): void {
    const L = this.slots[id].limits;
    if ('windows' in o) {
      L.windows = o.windows;
      L.fetchedAt = this.now();
      L.reached = o.reached ?? false;
      if (L.problem) this.log(`${HELPER_LABEL[id]}: лимиты снова читаются`);
      L.problem = undefined;
    } else {
      if (o.problem !== L.problem) this.log(`${HELPER_LABEL[id]}: лимиты — ${o.problem}`);
      L.problem = o.problem;
      if (o.retryAt) L.retryAt = o.retryAt;
    }
    this.broadcastLimits();
    if (id === 'antigravity' && this.agyReaders.size) {
      const l = this.agySnapshot();
      for (const fn of this.agyReaders) {
        try {
          fn(l);
        } catch (e) {
          this.log(`Antigravity: ${(e as Error).message}`);
        }
      }
    }
  }

  /** Codex: `account/read` (the login may have changed) → `account/rateLimits/read`. */
  private async codexLimits(): Promise<{ windows: HelperLimitWindow[]; reached: boolean } | { problem: HelperLimitsProblem; retryAt?: number }> {
    const L = this.slots.codex.limits;
    if (this.now() < L.retryAt) return { problem: 'rate-limited' };
    let acc: CodexAccount | null;
    try {
      acc = parseCodexAccount(await this.codex.request('account/read', { refreshToken: false }));
    } catch (e) {
      this.log(`Codex: account/read не прошёл: ${(e as Error).message}`);
      return { problem: 'failed' };
    }
    if (acc) {
      const prev = this.slots.codex.check;
      const next = this.checkFromCodexAccount(acc);
      if (!prev || prev.state !== next.state || prev.plan !== next.plan || prev.account !== next.account) {
        this.setCheck('codex', next);
        this.broadcastHelpers();
      }
    }
    if (!acc || acc.kind === 'none') return { problem: 'no-login' };
    if (acc.kind === 'api-key') return { problem: 'api-key' };
    let r: unknown;
    try {
      r = await this.codex.request('account/rateLimits/read', { excludeResetCreditDetails: true });
    } catch (e) {
      const problem = codexProblem(e);
      this.log(`Codex: account/rateLimits/read не прошёл: ${(e as Error).message}`);
      return problem === 'rate-limited' ? { problem, retryAt: this.now() + throttleWaitMs(null, this.now()) } : { problem };
    }
    const parsed = parseCodexLimits(r);
    if (!parsed) return { problem: 'failed' };
    const check = this.slots.codex.check;
    if (check && parsed.plan && check.plan !== parsed.plan) {
      check.plan = parsed.plan;
      this.broadcastHelpers();
    }
    return { windows: parsed.windows, reached: parsed.reached };
  }

  private agyQuota(cred: AgyCredential): Promise<AgyQuotaOutcome> {
    return fetchAgyQuota(cred.token, { settingsFile: this.settingsFile, fetch: this.fetchImpl, baseUrl: this.cloudCodeUrl, now: this.now, agyVersion: this.slots.antigravity.version });
  }

  /** Antigravity: the record → Google. Lapsed or refused token — `stale-login` until agy writes a new one. */
  private async agyLimits(): Promise<{ windows: HelperLimitWindow[] } | { problem: HelperLimitsProblem; retryAt?: number }> {
    const L = this.slots.antigravity.limits;
    let cred: AgyCredential | null;
    try {
      cred = await this.agyCred();
    } catch (e) {
      this.log(`Antigravity: ${(e as Error).message}`);
      return { problem: 'failed' };
    }
    if (!cred) return { problem: this.slots.antigravity.check?.state === 'ready' ? 'unsupported' : 'no-login' };
    if (this.now() < L.retryAt) return { problem: 'rate-limited' };
    const lapsed = (c: AgyCredential) => c.token === this.agyBadToken || (c.expiresAt != null && c.expiresAt <= this.now());
    if (lapsed(cred)) {
      const next = await this.renewAgyLogin(cred);
      if (!next) return { problem: 'stale-login' };
      cred = next;
    }
    let q = await this.agyQuota(cred);
    if (!('windows' in q) && q.badToken) {
      this.agyBadToken = cred.token;
      this.log('Antigravity: Google не принял вход');
      const next = await this.renewAgyLogin(cred);
      if (next) {
        q = await this.agyQuota(next);
        if (!('windows' in q) && q.badToken) this.agyBadToken = next.token;
      }
    }
    if ('windows' in q) {
      const check = this.slots.antigravity.check;
      if (check && q.plan && check.plan !== q.plan) {
        const prevPlan = check.plan;
        check.plan = q.plan;
        this.broadcastHelpers();
        // Plan changed from a known plan to another: refresh the model list automatically without manual recheck (T-363).
        if (prevPlan) {
          this.log(`Antigravity: тариф сменился (${prevPlan} → ${q.plan}) — обновляю список моделей`);
          this.agyModelsGen++;
          void this.refreshAgyModelsForPlan();
        }
      }
      return { windows: q.windows };
    }
    if (q.badToken) return { problem: 'stale-login' };
    if (q.detail) this.log(`Antigravity: ${q.detail}`);
    return { problem: q.problem, retryAt: q.retryAt };
  }

  // ---------- boards watching ----------------------------------------------------------------------

  /** A board connected (ws.ts): the limits of connected models are read every TTL while one is open. */
  boardOpened(): void {
    this.watchers++;
    if (this.disposed) return;
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.poll(), this.ttlMs);
      this.pollTimer.unref?.();
    }
    if (this.watchers === 1) this.poll();
  }

  boardClosed(): void {
    this.watchers = Math.max(0, this.watchers - 1);
    if (!this.watchers && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private poll(): void {
    if (this.disposed || !this.watchers) return;
    const s = this.settings();
    for (const id of HELPER_IDS) {
      if (this.limitsWanted(id, s)) void this.readLimits(id, 'ttl');
      // beside a main Codex nobody pressed «Подключить»: the first look comes with the poll
      else if (this.besideMain(id) && !this.slots[id].check && !this.slots[id].checking)
        void (async () => {
          await this.detect(id).catch(() => undefined);
          await this.ensureChecked(id).catch(() => undefined);
        })();
    }
  }

  // ---------- before a live review (T-395) --------------------------------------------------------

  /** Default review agents enabled in Settings → «Ревью», in HELPER_IDS order. */
  defaultReviewAgents(): HelperId[] {
    const s = this.settings();
    return HELPER_IDS.filter((id) => s[id].enabled);
  }

  /**
   * Checks whether `id` can launch a live review subagent right now (even if `enabled` is false for a one-off pick):
   * installed, logged in, and quota not exhausted. Returns configured model and effort for live subagent launch.
   */
  async reviewCheck(id: HelperId): Promise<HelperReviewCheck> {
    if (this.disposed) return { id, ok: false, reason: 'сервер останавливается' };
    const s = this.settings();
    const label = HELPER_LABEL[id];
    const slot = this.slots[id];
    await this.detect(id, slot.installed !== true);
    if (slot.installed === false) return { id, ok: false, reason: `${label}: не установлен → ${HELPER_INSTALL_HINT[id]}` };
    const version = slot.version || undefined;
    if (slot.checking) await slot.checking;
    const stands = id === 'antigravity' && !!slot.check && HELPER_USABLE.includes(slot.check.state) && !!slot.models?.length;
    if (!stands) await this.recheck(id, false).catch(() => undefined);
    const check = slot.check;
    const base = { id, ...(version ? { version } : {}) };
    if (!check) return { ...base, ok: false, reason: `${label}: вход не проверен → проверь вход в настройках` };
    if (!HELPER_USABLE.includes(check.state)) return { ...base, ok: false, reason: `${label}: ${check.problem ?? HELPER_STATE_LABEL[check.state]}` };
    const fetched = slot.limits.fetchedAt;
    if (fetched != null && this.now() - fetched <= 2 * this.ttlMs) void this.readLimits(id, 'ttl');
    else await this.readLimits(id, 'ttl');
    if (id === 'codex' || id === 'claude') {
      const until = this.exhaustedUntil(id);
      const model = s[id].model ?? undefined;
      const effort = s[id].effort ?? undefined;
      const picked = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      return until === undefined ? { ...base, ...picked, ok: true } : { ...base, ...picked, ok: false, reason: `${label}: ${until ? `лимит до ${clock(until, this.now())}` : 'лимит исчерпан'}` };
    }
    const known = slot.models ?? [];
    const families = slot.families ?? [];
    const chosen = s.antigravity.model;
    const effort = s.antigravity.effort ?? undefined;
    let candidates: string[];
    if (chosen && (!known.length || agyModelOf(chosen, families))) {
      candidates = [known.length ? agyRunModel(known, families, chosen, effort ?? null) : chosen];
    } else {
      if (chosen) this.log(`Antigravity: модели ${chosen} нет в agy models — беру самую сильную`);
      const level = effort ?? 'high';
      candidates = [...new Set(rankModels(known).map((m) => agyRunModel(known, families, agyModelOf(modelLine(m), families)?.id ?? m, level)))];
    }
    if (!candidates.length) return { ...base, ...(effort ? { effort } : {}), ok: true };
    const splitResolved = (m: string): { model: string; effort?: string } => {
      const fam = agyModelOf(m, families);
      if (fam) {
        const parsed = splitAgyLevel(m);
        const resolvedEffort = (parsed && fam.id === parsed.base ? parsed.level : undefined) ?? effort;
        return { model: fam.id, ...(resolvedEffort ? { effort: resolvedEffort } : {}) };
      }
      return { model: m, ...(effort ? { effort } : {}) };
    };
    let first: string | null | undefined;
    for (const model of candidates) {
      const until = this.exhaustedUntil(id, model);
      if (until === undefined) {
        if (model !== candidates[0]) this.log(`Antigravity: у ${candidates[0]} кончился лимит — ревью даст ${model}`);
        return { ...base, ...splitResolved(model), ok: true };
      }
      if (first === undefined) first = until;
    }
    return { ...base, ...splitResolved(candidates[0]), ok: false, reason: `${label}: ${first ? `лимит до ${clock(first, this.now())}` : 'лимит исчерпан'}` };
  }

  /**
   * undefined — quota left; a time — the used-up window that reopens last; null — used up, reopening not told.
   * Antigravity: only the groups whose quota `model` spends (`modelGroups`).
   */
  private exhaustedUntil(id: HelperId, model?: string): string | null | undefined {
    const L = this.slots[id].limits;
    if (!L.fetchedAt) return undefined;
    let windows = L.windows;
    if (id === 'antigravity') {
      const groups = model ? modelGroups(model, [...new Set(windows.map((w) => w.group))]) : [];
      windows = windows.filter((w) => groups.includes(w.group));
    }
    // Claude: 5 hours and the week of every model; the week of one family does not stop another
    if (id === 'claude') windows = windows.filter((w) => !w.group);
    const now = this.now();
    // a window whose reset passed is open again whatever its old numbers say
    const live = windows.filter((w) => !w.resets_at || Date.parse(w.resets_at) > now);
    const full = live.filter((w) => w.used >= 100);
    if (full.length) {
      const times = full.map((w) => w.resets_at).filter((t): t is string => !!t);
      return times.length ? times.sort().pop()! : null;
    }
    if (id === 'codex' && L.reached) {
      const top = [...live].sort((a, b) => b.used - a.used)[0];
      return top?.resets_at ?? null;
    }
    return undefined;
  }

  // ---------- the end ------------------------------------------------------------------------------

  /** app.shutdown: the login, the timers and the app-server go. */
  dispose(): void {
    if (this.disposed) return;
    if (this.login) {
      clearTimeout(this.login.timer);
      this.login = null;
    }
    this.disposed = true;
    this.offClaudeLimits?.();
    this.offClaudeLimits = null;
    this.agyReaders.clear();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.codex.close(true);
  }
}
