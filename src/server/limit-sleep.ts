/**
 * Coordinator for per-agent and per-account limit sleep gates, subscription load counting,
 * and live limit ingestion across Claude Code, Codex and Antigravity (T-101, T-232, T-249, T-252, T-273, T-418).
 */
import {
  LAUNCH_AGENT_SETTINGS,
  agentOf,
  type AgentKind,
  type AppState,
  type DrivenAgent,
  type LimitSleep,
  type LiveLimitsIngest,
  type ServerMessage,
  type SessionInfo,
} from '../shared/api.js';
import type { AccountManager } from './accounts/service.js';
import type { AgentRegistry } from './agent/driver.js';
import { AgyLimits } from './agy/limits.js';
import { CodexLimits, type LimitsRequest } from './codex/limits.js';
import { isLiveState } from './graph.js';
import type { HelperRegistry } from './helpers/registry.js';
import type { LimitsService } from './limits.js';
import type { PeerChatManager } from './peer-chat.js';
import type { PresenceService } from './presence/service.js';
import type { ProvidersService } from './providers/service.js';
import type { PtyBackend } from './pty.js';
import type { PushNotice } from './remote/notifier.js';
import { readSettings } from './settings.js';
import { LimitSleepGate, sleepNoticeText, wakeNoticeText, type SleepHold, type SleepHost, type SleepLoad, type WakeReason } from './sleep.js';
import type { SessionRegistry } from './state.js';
import type { SubagentManager } from './subagent.js';

/** The phone's notice of the sleep at the limit (T-101): its wake-up replaces it. */
export const LIMIT_SLEEP_TAG = 'limit-sleep';
/** …and of the sleep at Codex's own limit (T-232): its own notice, Claude's stays as it is. */
export const CODEX_LIMIT_SLEEP_TAG = 'codex-limit-sleep';
/** …and at Antigravity's (T-249). */
export const AGY_LIMIT_SLEEP_TAG = 'agy-limit-sleep';

/**
 * The numbers a driven agent's sleep watches (`App.registerSleep`): `hit` — read past the cache after a turn failed on
 * the limit; `spends` — false: the session spends another quota of the agent, its turns do not wait (T-252); `quotaOf`
 * — the quota of a model by fresh numbers (`AgentHost.quotaOf`).
 */
export type SleepLimits = SleepHost['limits'] & {
  hit?(): Promise<void>;
  spends?(info: SessionInfo): boolean;
  quotaOf?(model?: string): 'spent' | 'left' | null;
};

/** `background_kinds` values representing active subagents/workflows rather than shell commands or timers (T-273). */
const AGENT_BACKGROUND_KINDS: ReadonlySet<string> = new Set(['subagent', 'workflow', 'teammate', 'cloud session']);
function hasAgentBackground(kinds?: readonly string[]): boolean {
  return !!kinds?.some((k) => AGENT_BACKGROUND_KINDS.has(k));
}

/** Each driven agent's sleep in the state (`AppState`). */
const AGENT_SLEEP_STATE = { codex: 'codex_limit_sleep', antigravity: 'agy_limit_sleep' } as const satisfies Record<DrivenAgent, keyof AppState>;

/** …its phone notice (Codex's since T-232: `CODEX_LIMIT_SLEEP_TAG`). */
const AGENT_SLEEP_TAG: Record<DrivenAgent, string> = { codex: CODEX_LIMIT_SLEEP_TAG, antigravity: AGY_LIMIT_SLEEP_TAG };

/** …and its WS message. */
function agentSleepEvent(agent: DrivenAgent, sleep: LimitSleep | null): ServerMessage {
  return agent === 'codex' ? { type: 'codex-limit-sleep', sleep } : { type: 'agy-limit-sleep', sleep };
}

export interface LimitSleepCoordinatorHost {
  settingsFile: string;
  limits: LimitsService;
  accounts: AccountManager;
  sessions: SessionRegistry;
  pty: PtyBackend;
  log: (line: string) => void;
  broadcast: (msg: ServerMessage) => void;
  emitNotice: (n: PushNotice) => void;
  toast: (level: 'info' | 'warn' | 'error', message: string) => void;
  publish: (info: SessionInfo) => void;
  providers: () => ProvidersService;
  agents: () => AgentRegistry | undefined;
  subagents: () => SubagentManager | undefined;
  peerChat: () => PeerChatManager | undefined;
  presence: () => PresenceService | undefined;
  codexLimitsRequest: (accountId: string | null) => LimitsRequest | null;
  claudeRunningAgents: (sessionId: string) => number;
  codexRunningAgents: (sessionId: string) => number;
  effectiveBackgroundKinds: (info: SessionInfo) => readonly string[] | undefined;
  isStopping: () => boolean;
}

export class LimitSleepCoordinator {
  /** the sleep at the limit (T-101): `serve` starts it — an App of a test reads no limits by itself */
  readonly sleep: LimitSleepGate;
  /** Codex's own limits (T-232): read through the app-server of a session on Codex */
  readonly codexLimits: CodexLimits;
  /** Antigravity's own quota for the sleep of its sessions (T-252): set via `attachAgyLimits` once helpers exist */
  private _agyLimits: AgyLimits | null = null;
  /**
   * the sleep at each driven agent's own limit (T-232 Codex, T-249 by agent, `registerSleep`): its numbers and its gate
   * — the sessions on that agent start no turn until its reset; `serve` starts them (`sleepGates`)
   */
  private readonly agentSleeps = new Map<DrivenAgent, { limits: SleepLimits; gate: LimitSleepGate }>();
  /** Per-account secondary limit-sleep gates keyed by `${agent}:${accountId}` (T-418) */
  private readonly accountSleeps = new Map<string, LimitSleepGate>();
  /** Set once shutdown stops gates; combined with `host.isStopping()` forbids creating/starting new gates from the start of `shutdown()`. */
  private stopped = false;

  private isStopped(): boolean {
    return this.stopped || this.host.isStopping();
  }

  constructor(private readonly host: LimitSleepCoordinatorHost) {
    this.sleep = new LimitSleepGate({
      limits: this.host.limits,
      enabled: () => readSettings(this.host.settingsFile).limit_sleep,
      load: () => this.sleepLoad('claude'),
      changed: (s, prev, why) => this.onSleepChanged(s, prev, why),
      held: (id, until) => this.onSessionHeld(id, until),
      log: this.host.log,
    });
    // the sessions on Codex spend Codex's login (T-232): a gate of their own, the same setting
    this.codexLimits = new CodexLimits({
      request: () => this.host.codexLimitsRequest(this.host.accounts.store.activeId('codex')),
      log: this.host.log,
    });
    this.registerSleep('codex', this.codexLimits);
  }

  /** Wires `codexLimits`, `helpers` and `agyLimits` once `HelperRegistry` is constructed (T-241, T-252). */
  attachAgyLimits(helpers: HelperRegistry): AgyLimits {
    // the numbers the sessions on Codex read for their sleep are the main gauge's too (T-241): no second request
    this.codexLimits.onRead((r) => {
      helpers.noteCodexLimits(r);
      this.host.accounts.noteCodexLimits(null, r);
    });
    helpers.onAgyLimits((l) => {
      const plan = helpers.list().find((h) => h.id === 'antigravity')?.plan || undefined;
      this.host.accounts.noteAgyLimits(null, l, plan);
    });
    // the sessions on Antigravity spend Google's quota of their login (T-252): the gate reads it through the registry —
    // one read for the main gauge, the second opinion and the sleep — while Antigravity is active on the board or runs a session
    const agyLimits = new AgyLimits({
      source: { read: (mode) => helpers.agyLimitsFor(mode), onRead: (fn) => helpers.onAgyLimits(fn) },
      wanted: () =>
        this.limitAgents().has('antigravity') ||
        this.host.sessions.list().some((i) => i.agent === 'antigravity' && this.host.pty.isLive(i.session_id)),
      log: this.host.log,
    });
    this._agyLimits = agyLimits;
    this.registerSleep('antigravity', agyLimits);
    return agyLimits;
  }

  backgroundAsleep(): boolean {
    const settings = readSettings(this.host.settingsFile);
    return !!this.sleepOf(settings.link_agent ?? settings.chat_agent)?.current();
  }

  /** The sleep at Codex's limit (T-232): its gate (`sleepOf('codex')`). */
  get codexSleep(): LimitSleepGate {
    return this.agentSleeps.get('codex')!.gate;
  }

  /**
   * The sleep at the own limit of `agent` (T-249; Codex's since T-232): a gate on `limits` and the same setting
   * `limit_sleep` as Claude's. The boards learn it by WS (`agentSleepEvent`) and in the state (`AGENT_SLEEP_STATE`), the
   * phone by its own notice (`AGENT_SLEEP_TAG`); when it begins, the agent's driver hears it (`sleepBegan`). A session's
   * turn waits at it (`agentHost(agent).sleepHold`); `limits.hit` reads the numbers past the cache after a turn failed
   * on the limit (`agentHost(agent).limitHit`). Registered again — the new one replaces the old.
   */
  registerSleep(agent: DrivenAgent, limits: SleepLimits): LimitSleepGate {
    const gate = new LimitSleepGate({
      agent,
      limits,
      enabled: () => readSettings(this.host.settingsFile).limit_sleep,
      load: () => this.sleepLoad(agent),
      changed: (s, prev, why) => this.onAgentSleepChanged(agent, s, prev, why),
      held: (id, until) => this.onSessionHeld(id, until),
      log: this.host.log,
    });
    this.agentSleeps.get(agent)?.gate.stop();
    this.agentSleeps.set(agent, { limits, gate });
    return gate;
  }

  /** The gate of the sleep at the limit of `agent`: Claude Code's (`sleep`), a driven agent's; null — none registered. */
  sleepOf(agent: AgentKind): LimitSleepGate | null {
    return agent === 'claude' ? this.sleep : (this.agentSleeps.get(agent)?.gate ?? null);
  }

  /** Per-account limit sleep gate (T-418): active/default account uses the primary gate; secondary accounts isolate in `accountSleeps`. */
  sleepGateFor(agent: AgentKind, accountId?: string | null): LimitSleepGate | null {
    const activeId = this.host.accounts?.store.activeId(agent) ?? null;
    if (!accountId || !activeId || accountId === activeId) return this.sleepOf(agent);
    const acc = this.host.accounts.store.get(agent, accountId);
    if (acc && acc.auth_kind !== 'subscription') return null;
    if (agent === 'antigravity') return this.sleepOf('antigravity');
    const key = `${agent}:${accountId}`;
    let gate = this.accountSleeps.get(key);
    if (!gate) {
      if (this.isStopped()) return null;
      const limits =
        agent === 'claude' ? this.host.accounts.claudeLimitsFor(accountId) : this.host.accounts.codexLimitsFor(accountId);
      gate = new LimitSleepGate({
        agent,
        limits,
        enabled: () => readSettings(this.host.settingsFile).limit_sleep,
        load: () => this.sleepLoad(agent, accountId),
        changed: () => undefined,
        held: (id, until) => this.onSessionHeld(id, until),
        log: this.host.log,
      });
      gate.start();
      this.accountSleeps.set(key, gate);
    }
    return gate;
  }

  /** Every gate of the sleep at the limit: Claude's first, then the driven agents' (start, stop, the setting changed). */
  sleepGates(): LimitSleepGate[] {
    return [this.sleep, ...[...this.agentSleeps.values()].map((s) => s.gate), ...this.accountSleeps.values()];
  }

  /** The sleeps of the driven agents in the state (`AppState.codex_limit_sleep`, `agy_limit_sleep`): each registered one. */
  agentSleepState(): Pick<AppState, 'codex_limit_sleep' | 'agy_limit_sleep'> {
    const out: Pick<AppState, 'codex_limit_sleep' | 'agy_limit_sleep'> = {};
    for (const [agent, s] of this.agentSleeps) out[AGENT_SLEEP_STATE[agent]] = s.gate.current();
    return out;
  }

  /** The session runs on a profile with a model provider (T-134). */
  onProvider(id: string): boolean {
    const profile = this.host.sessions.get(id)?.profile;
    return !!profile && !!this.host.providers().findProfile(profile)?.provider;
  }

  /**
   * `POST /hook/gate`: a call of a board session (its tool, its agent's tool, a turn) while the agents sleep at the limit
   * waits for `respond`; awake → null, the hook answers `{}` at once. The header names the terminal (an id after
   * `/clear` resolves to it); an unknown one is held all the same — the limit is the login's.
   */
  sleepHold(header: string | undefined, respond: () => void): SleepHold | null {
    const id = header ? this.host.sessions.resolve(header) : null;
    const known = id && this.host.sessions.has(id) ? id : null;
    const info = known ? this.host.sessions.get(known) : undefined;
    // a session on a model provider (T-134) spends no Claude login: the sleep at its limit does not hold it
    if (known && this.onProvider(known)) return null;
    const gate = this.sleepGateFor('claude', info?.account_id);
    if (!gate) return null;
    return gate.hold(known, respond);
  }

  /** Holds a driven agent session's turn at its agent/account sleep gate (`AgentHost.sleepHold`). */
  agentSleepHold(agent: DrivenAgent, id: string, respond: () => void): { drop(): void } | null {
    const sleep = this.agentSleeps.get(agent);
    const info = this.host.sessions.get(id);
    // a session that spends another quota of its agent works on (T-252: Antigravity on a model of another group)
    if (!sleep || (info && sleep.limits.spends?.(info) === false)) return null;
    const gate = this.sleepGateFor(agent, info?.account_id);
    if (!gate) return null;
    const h = gate.hold(id, respond);
    return h ? { drop: () => gate.drop(h) } : null;
  }

  async limitHit(agent: DrivenAgent): Promise<void> {
    await this.agentSleeps.get(agent)?.limits.hit?.();
  }

  quotaOf(agent: DrivenAgent, model?: string): 'spent' | 'left' | null {
    return this.agentSleeps.get(agent)?.limits.quotaOf?.(model) ?? null;
  }

  /** Active sessions and running subagents spending `agent`'s subscription limit across all projects (T-273, per-account T-418). */
  sleepLoad(agent: AgentKind, accountId?: string | null): SleepLoad {
    const activeId = this.host.accounts?.store.activeId(agent) ?? null;
    const targetAcc = accountId ?? activeId;
    let sessions = 0;
    let subagents = 0;
    for (const s of this.host.sessions.liveEverywhere()) {
      if (agentOf(s) !== agent) continue;
      if (targetAcc && s.account_id && s.account_id !== targetAcc) continue;
      if (agent === 'claude' && this.onProvider(s.session_id)) continue;
      if (agent === 'codex' && s.codex_provider) continue;
      if (agent === 'antigravity' && this._agyLimits?.spends(s) === false) continue;
      if (s.state === 'running') sessions++;
      const ownKinds = this.host.effectiveBackgroundKinds(s);
      if (agent === 'claude') {
        let sub = this.host.claudeRunningAgents(s.session_id);
        if (sub === 0 && s.state === 'background' && hasAgentBackground(ownKinds)) sub = 1;
        subagents += sub;
      } else if (agent === 'codex') {
        subagents += this.host.codexRunningAgents(s.session_id);
      } else if (s.state === 'background' && hasAgentBackground(ownKinds)) {
        subagents += 1;
      }
    }
    return { sessions, subagents };
  }

  /** Agents whose limits the board may show in the header or beside it (T-261): main, launch rules, fixed header, live sessions. */
  limitAgents(): Set<AgentKind> {
    const s = readSettings(this.host.settingsFile);
    const out = new Set<AgentKind>([s.chat_agent]);
    for (const key of LAUNCH_AGENT_SETTINGS) if (s[key]) out.add(s[key]);
    if (!s.limits_dynamic && s.limits_agent) out.add(s.limits_agent);
    for (const x of this.host.sessions.list()) if (isLiveState(x.state)) out.add(agentOf(x));
    for (const { info } of this.host.sessions.away()) if (isLiveState(info.state)) out.add(agentOf(info));
    return out;
  }

  /** `POST /hook/limits`: live Claude `rate_limits` from `statusLine` (`qed hook status`, T-273, per-account T-418). */
  ingestLiveLimits(ingest: LiveLimitsIngest): boolean {
    const own =
      ingest.qed_session && this.host.sessions.isOwned(ingest.qed_session) ? ingest.qed_session : ingest.session_id;
    const id = own ? this.host.sessions.resolve(own) : null;
    if (id && this.onProvider(id)) return false;
    const info = id ? this.host.sessions.get(id) : undefined;
    const accountId = info?.account_id ?? null;
    const activeId = this.host.accounts.store.activeId('claude');
    if (accountId && activeId && accountId !== activeId) {
      return this.host.accounts.ingestClaudeLiveLimits(accountId, ingest.windows);
    }
    this.host.accounts.ingestClaudeLiveLimits(accountId, ingest.windows);
    return this.host.limits.ingestLive(ingest.windows);
  }

  /** Latest active wake-up ISO timestamp across all gates still holding session `id`; null when none hold it. */
  private activeHeldUntil(id: string): string | null {
    let latest: string | null = null;
    let latestMs = -Infinity;
    for (const gate of this.sleepGates()) {
      const u = gate.heldUntil(id);
      if (!u) continue;
      const ms = Date.parse(u);
      if (!latest || (Number.isFinite(ms) && ms > latestMs)) {
        latest = u;
        latestMs = ms;
      }
    }
    return latest;
  }

  /** The first held call of a session / its last one went: the board says «спит до сброса лимита» on it, or stops. */
  private onSessionHeld(id: string, until: string | null): void {
    const info = this.host.sessions.get(id);
    if (!info) return;
    const effective = this.activeHeldUntil(id) ?? until;
    if (effective) {
      if (info.asleep === effective) return;
      info.asleep = effective;
      if (!info.parent_session) this.host.peerChat()?.onTargetLimitSleep(id, effective);
    } else {
      if (!info.asleep) return;
      delete info.asleep;
    }
    this.host.publish(info);
  }

  /** Every board learns the sleep; the phone — when it begins, moves its wake-up and ends. */
  private onSleepChanged(sleep: LimitSleep | null, prev: LimitSleep | null, why?: WakeReason): void {
    this.host.broadcast({ type: 'limit-sleep', sleep });
    if (sleep && (!prev || prev.until !== sleep.until)) {
      this.host.emitNotice({ tag: LIMIT_SLEEP_TAG, body: sleepNoticeText(sleep, Date.now()), url: '/' });
    }
    if (!sleep && prev && why) {
      // replaces the phone's «спят до …»; the board that woke them or switched the sleep off knows it — the toast only for the reset
      this.host.emitNotice({ tag: LIMIT_SLEEP_TAG, body: wakeNoticeText(why), url: '/' });
      if (why === 'reset') {
        this.host.toast('info', wakeNoticeText(why));
        this.host.presence()?.onAutoWakeFromLimit();
      }
    }
    if (!sleep && prev) {
      this.host.peerChat()?.onAgentLimitWoke('claude');
    }
  }

  /**
   * The same of the sleep at a driven agent's own limit (T-232 Codex, T-249): the boards, the phone; and a session whose
   * turn failed on the limit before the numbers showed it takes its place at the gate now (its driver's `sleepBegan`).
   */
  private onAgentSleepChanged(agent: DrivenAgent, sleep: LimitSleep | null, prev: LimitSleep | null, why?: WakeReason): void {
    this.host.broadcast(agentSleepEvent(agent, sleep));
    const tag = AGENT_SLEEP_TAG[agent];
    if (sleep && (!prev || prev.until !== sleep.until)) {
      this.host.emitNotice({ tag, body: sleepNoticeText(sleep, Date.now()), url: '/' });
    }
    if (sleep && !prev) this.host.agents()?.get(agent)?.sleepBegan();
    if (!sleep && prev && why) {
      this.host.emitNotice({ tag, body: wakeNoticeText(why, agent), url: '/' });
      if (why === 'reset') {
        this.host.toast('info', wakeNoticeText(why, agent));
        this.host.presence()?.onAutoWakeFromLimit();
      }
    }
    if (!sleep && prev) {
      this.host.subagents()?.onAgentLimitWoke(agent);
      this.host.peerChat()?.onAgentLimitWoke(agent);
    }
  }

  /** Stops all active sleep gates and forbids creating or starting new gates during/after shutdown. */
  stop(): void {
    this.stopped = true;
    for (const gate of this.sleepGates()) gate.stop();
  }

  /** Disposes Antigravity quota polling prior to `accounts.dispose()`. */
  disposeAgy(): void {
    this._agyLimits?.dispose();
  }

  /** Clears stopped per-account gates once `accounts.dispose()` has completed. */
  clearAccountSleeps(): void {
    this.accountSleeps.clear();
  }
}
