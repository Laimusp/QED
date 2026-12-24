/**
 * The agent a session runs on (T-229, T-249, ui/design/codex.md): Claude Code, Codex or Antigravity (`SessionInfo.agent`,
 * `agentOf`). The words of the board that name the running agent of one session take its name from here: «Claude пишет»
 * / «Codex пишет» / «Antigravity пишет», «Claude Code запускается» / «Codex запускается». What a session can do — its
 * agent's row of `AGENT_CAPS` (`capsOf`): the board asks the table, not the agent's name. A session of Claude Code keeps
 * its words as they were.
 */
import { AGENT_KINDS, agentOf, capsOf, DEFAULT_AGENT, END_REASON_IDLE, isAgentKind, LAUNCH_AGENT_SETTINGS, launchAgent, taskAgentSetting, type AgentCaps, type AgentKind, type SessionInfo, type SessionState, type SettingsResponse, type Task, type TaskKind } from '@shared/api';
import { repairSessionKind, type RepairKind } from '@shared/asks';
import { AGENT_LABEL, AGENT_WHO, IDLE_ASLEEP_LABEL, REPAIR_CONFLICT_LABEL, REPAIR_MERGE_CHECK_LABEL, REPAIR_RELEASE_LABEL, agentRunningLabel } from '@shared/labels';
import type { TaskHold } from './sessionstate';
import { sessionOnScreen, type DockPlace } from './dockplace';
import { isAgentHidden, limitsVisibilityOf } from './limits';

/**
 * The board's main agent (`chat_agent`): the fallback for new conversations and the main gauge of limits.
 */
export function mainAgentOf(settings: { settings: { chat_agent?: unknown } } | null | undefined): AgentKind {
  const v = settings?.settings.chat_agent;
  return isAgentKind(v) ? v : DEFAULT_AGENT;
}

/**
 * Who names new tasks and finds their links (`link_agent` of the settings, T-243): the one chosen, not chosen — the main
 * agent. The words about that work name it: «Codex заново даст название и найдёт связи». A server older than T-243 (no
 * `link_agent` in its answer) links on Claude Code whatever the main agent.
 */
export function linkAgentOf(settings: { settings: { chat_agent?: unknown; link_agent?: unknown } } | null | undefined): AgentKind {
  if (!settings || settings.settings.link_agent === undefined) return DEFAULT_AGENT;
  const v = settings.settings.link_agent;
  return isAgentKind(v) ? v : mainAgentOf(settings);
}

export function taskLaunchAgent(settings: SettingsResponse | null, kind?: TaskKind): AgentKind {
  return launchAgent(settings?.settings, taskAgentSetting(kind));
}

export function chatLaunchAgent(settings: SettingsResponse | null, loose: boolean): AgentKind {
  return launchAgent(settings?.settings, loose ? 'loose_chat_agent' : 'project_chat_agent');
}

/** An older interface can offer only the agents it knows how to open and name. */
export function installedSessionAgents(settings: SettingsResponse | null): AgentKind[] {
  return Array.isArray(settings?.session_agents) ? settings.session_agents.filter(isAgentKind) : [];
}

/** One option in the «В работу» or new-chat agent launch menu (T-289, T-304). */
export interface LaunchAgentChoice {
  agent: AgentKind;
  isDefault: boolean;
}

/**
 * Installed session agents ordered for starting a new task before its kind is known (T-289), matching the queued
 * card's right-click menu (`cardActions` / `CardActions`). When task and analysis rules resolve to the same agent,
 * that agent leads with «По умолчанию»; when they differ, no single default is known before link search, so the
 * installed order stands with no «По умолчанию» hint.
 */
export function launchAgentChoices(settings: SettingsResponse | null): LaunchAgentChoice[] {
  const agents = installedSessionAgents(settings);
  if (!agents.length) return [];
  const taskDefault = taskLaunchAgent(settings, 'task');
  const analysisDefault = taskLaunchAgent(settings, 'analysis');
  const defaultAgent = taskDefault === analysisDefault ? taskDefault : undefined;
  const ordered = defaultAgent && agents.includes(defaultAgent)
    ? [defaultAgent, ...agents.filter((a) => a !== defaultAgent)]
    : agents;
  return ordered.map((agent) => ({ agent, isDefault: agent === defaultAgent }));
}

/**
 * Installed session agents ordered for starting a new chat without a task (T-304): the default agent for this chat
 * place (`loose_chat_agent` when `loose`, else `project_chat_agent`) leads with «По умолчанию».
 */
export function chatAgentChoices(settings: SettingsResponse | null, loose: boolean): LaunchAgentChoice[] {
  const agents = installedSessionAgents(settings);
  if (!agents.length) return [];
  const defaultAgent = chatLaunchAgent(settings, loose);
  const ordered = agents.includes(defaultAgent)
    ? [defaultAgent, ...agents.filter((a) => a !== defaultAgent)]
    : agents;
  return ordered.map((agent) => ({ agent, isDefault: agent === defaultAgent }));
}

/** A task with a session names its agent, even after the launch rule changes. */
export function taskAgent(session: HasAgent, fallback: AgentKind): AgentKind {
  return session ? agentOf(session) : fallback;
}

const LIVE_SESSION_STATES: ReadonlySet<SessionState> = new Set(['starting', 'running', 'waiting', 'background', 'limit', 'needs_input']);

/** Minimal slice of UI state needed to decide which agent's limits lead the header (T-261). */
export interface HeaderLimitsContext {
  settings: SettingsResponse | null;
  sessions: readonly SessionInfo[];
  tasks: readonly Task[];
  selected: string | null;
  view: 'board' | 'graph' | 'sessions';
  dock: { active: string | null; open: boolean; place: DockPlace };
  phone?: boolean;
}

/**
 * The agent shown in the main limits block of the header (T-261):
 * - dynamic off (`limits_dynamic === false`): fixed `limits_agent`, else `chat_agent`;
 * - dynamic on (default): the agent of the session on screen (`sessionOnScreen`), else of the selected task (its
 *   latest live or finished session, or its launch rule by kind), else fallback to the main agent (`chat_agent`).
 */
export function headerLimitAgent(ctx: HeaderLimitsContext): AgentKind {
  const main = mainAgentOf(ctx.settings);
  const st = ctx.settings?.settings;
  if (st && st.limits_dynamic === false) {
    return isAgentKind(st.limits_agent) ? st.limits_agent : main;
  }
  const onScreen = sessionOnScreen({
    active: ctx.dock.active,
    open: ctx.dock.open,
    place: ctx.dock.place,
    sessions: ctx.view === 'sessions',
    phone: !!ctx.phone,
  });
  if (onScreen) {
    const s = ctx.sessions.find((x) => x.session_id === onScreen);
    if (s) return agentOf(s);
  }
  if (ctx.selected) {
    let best: SessionInfo | undefined;
    for (const s of ctx.sessions) {
      if (s.task !== ctx.selected) continue;
      if (!best) {
        best = s;
        continue;
      }
      const bestLive = LIVE_SESSION_STATES.has(best.state);
      const sLive = LIVE_SESSION_STATES.has(s.state);
      if (sLive !== bestLive) {
        if (sLive) best = s;
      } else if (s.updated > best.updated) {
        best = s;
      }
    }
    if (best) return agentOf(best);
    const task = ctx.tasks.find((t) => t.id === ctx.selected);
    if (task) return taskLaunchAgent(ctx.settings, task.kind);
  }
  return main;
}

/**
 * Effective leading agent for the header limits block and `LimitsMini` after applying `limits_hidden_agents` (T-364):
 * - preferred agent (`headerLimitAgent`), when visible and available;
 * - else `limits_agent` → `chat_agent` → remaining visible available agents;
 * - returns `null` when every available agent is hidden (the header shows the quiet restore button instead).
 */
export function effectiveHeaderLimitAgent(
  ctx: HeaderLimitsContext,
  available?: readonly AgentKind[],
): AgentKind | null {
  const vis = limitsVisibilityOf(ctx.settings);
  const pool = available ? [...new Set(available)] : [...AGENT_KINDS];
  const canPick = (a: AgentKind | null | undefined): a is AgentKind =>
    !!a && pool.includes(a) && !isAgentHidden(a, vis);

  const preferred = headerLimitAgent(ctx);
  if (canPick(preferred)) return preferred;

  const fixed = ctx.settings?.settings.limits_agent;
  if (isAgentKind(fixed) && canPick(fixed)) return fixed;

  const main = mainAgentOf(ctx.settings);
  if (canPick(main)) return main;

  for (const a of pool) if (canPick(a)) return a;
  return null;
}

/**
 * Agents active on the board whose limits should be fetched and kept visible alongside second-opinion models (T-261):
 * main agent, launch rules, fixed header agent (when dynamic is off), and every session known to the board.
 */
export function wantedLimitAgents(ctx: { settings: SettingsResponse | null; sessions: readonly SessionInfo[]; away?: readonly SessionInfo[] }): Set<AgentKind> {
  const out = new Set<AgentKind>([mainAgentOf(ctx.settings)]);
  const st = ctx.settings?.settings;
  if (st) {
    for (const key of LAUNCH_AGENT_SETTINGS) {
      const a = st[key];
      if (isAgentKind(a)) out.add(a);
    }
    if (st.limits_dynamic === false && isAgentKind(st.limits_agent)) out.add(st.limits_agent);
  }
  for (const s of ctx.sessions) out.add(agentOf(s));
  if (ctx.away) for (const s of ctx.away) out.add(agentOf(s));
  return out;
}

/** Anything that may say its agent: a session, a session of another project; absent — Claude Code. */
export type HasAgent = Pick<SessionInfo, 'agent'> | null | undefined;

/** The session runs on Codex: only for what is Codex's own (its models, its limits) — the rest asks `sessionCaps`. */
export function isCodex(s: HasAgent): boolean {
  return agentOf(s) === 'codex';
}

/** What the session's agent can do (`AGENT_CAPS`): absent — Claude Code's. */
export function sessionCaps(s: HasAgent): Readonly<AgentCaps> {
  return capsOf(s);
}

/** Who answers in the chat, as a sentence names it: «Claude» (of Claude Code), «Codex», «Antigravity» (`AGENT_WHO`). */
export function agentWho(kind: AgentKind): string {
  return AGENT_WHO[kind];
}

/** The program of the session: «Claude Code», «Codex», «Antigravity» (`AGENT_LABEL`). */
export function agentProgram(kind: AgentKind): string {
  return AGENT_LABEL[kind];
}

const REPAIR_TITLE: Record<RepairKind, string> = {
  conflict: REPAIR_CONFLICT_LABEL,
  checks: REPAIR_MERGE_CHECK_LABEL,
  release: REPAIR_RELEASE_LABEL,
};

/**
 * The tooltip of a session's state glyph where it differs from the glyph's own (`STATE_GLYPH_LABEL`, «Claude работает»):
 * active repair on a closed task — «чинит конфликт» / «чинит проверку слияния» / «чинит выкладку»; another agent at
 * work — «Codex работает», «Antigravity работает»; undefined — the glyph's own words.
 */
export function glyphTitle(
  s: (Pick<SessionInfo, 'agent'> & Partial<Pick<SessionInfo, 'end_reason' | 'state' | 'asleep'>>) | null | undefined,
  shown: SessionState | 'review' | 'merge' | 'merging' | 'release' | 'released' | 'closed' | null | undefined,
  hold?: TaskHold | null,
): string | undefined {
  if (shown === 'ended' && s?.end_reason === END_REASON_IDLE) return IDLE_ASLEEP_LABEL;
  if (shown === 'running') {
    const repair = repairSessionKind({ state: s?.state ?? 'running', asleep: s?.asleep }, hold?.task, hold?.release);
    if (repair) return REPAIR_TITLE[repair];
  }
  const agent = agentOf(s);
  return shown === 'running' && agent !== 'claude' ? agentRunningLabel(agent) : undefined;
}
