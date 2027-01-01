/**
 * Opening a task session (SPEC §«Сессии, обработчики, живое состояние», §«Параллельная работа»): choose checkout (main vs worktree), `qed start`, spawn `claude` in a pty — a
 * task not closed goes on with its last conversation there (`claude --resume`, T-075); a chat without a task —
 * `claude` in the main checkout, nothing else.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind, AnswerStyle, CreateSessionRequest, LaunchAgentSetting, ModelProfile, SessionInfo, SubagentAccessLevel } from '../shared/api.js';
import { CLAUDE_READONLY_DENY_TOOLS, CLAUDE_READONLY_SHELL_TOOLS, CLAUDE_SUBAGENT_DENY_TOOLS } from './readonly-policy.js';
import { AGENT_CAPS, CHAT_SESSION_HEADER, DEFAULT_HOST, ROUTES, ANSWER_STYLES, LINK_WAIT_MAX_SEC, PROFILE_ID_RE, QED_MCP_SERVER_NAME, SKILL_TASK, SUBAGENT_DEPTH_MAX, agentOf, claudeArgsFor, claudeChatArgs, claudeResumeArgs, isAnswerStyle, isDrivenAgent, isEffortLevel, isIdleAsleep, isModelValue, launchAgent, profileAgent, profileUsesBackgroundPrompt, qedMcpUrl, sessionEnvFor, sessionSettings, taskAgentSetting } from '../shared/api.js';
import { AGENT_LABEL, AGENT_WHO, ANSWER_STYLE_LABEL, CHAT_REF, LOOSE_REF, taskRef } from '../shared/labels.js';
import { DEFAULT_CONFIG, TASK_ID_RE, nowIso, type QedConfig, type SessionFile, type SessionState, type Task } from '../shared/schema.js';
import { claudeHome } from '../shared/journal.js';
import { sessionChoiceEnv } from '../shared/roles.js';
import { selfCommand, selfCommandLine } from '../shared/self.js';
import { profileFile, profilesDir, settingsPath } from '../shared/settings.js';
import { loadConfig, readSession, sessionPath } from '../shared/store.js';
import type { App } from './app.js';
import { HttpError } from './http-error.js';
import { SEND_NOT_LIVE } from './chat/input.js';
import { journalFile, samePath } from './chat/paths.js';
import { keepRewindMark } from './chat/rewindmark.js';
import { SESSION_ID_RE } from './chats.js';
import { isLiveState } from './graph.js';
import { claudeLaunch } from './proc.js';
import { PtySpawnError, spawnErrorText } from './pty.js';
import { outputLines } from './runner.js';
import { chatEffortEnv, chatModelEnv, launchAgentUnavailable, readSettings } from './settings.js';
import { networkForLaunch } from './providers/agent-network.js';
import { argsWithKeyHelper, fullscreenEnv, scrubEnv, sessionEnv, type ProfileEnv } from './sessionenv.js';
import { parseMovePosition } from './sessionorder.js';
import type { AgentDriver } from './agent/driver.js';
import { END_REASON_SHUTDOWN, loadTask, mainRootOf, sameRoot } from './state.js';
import { inferAgentFromModel, parseSessionLaunchInput, resolveSessionLaunchOverride, type ResolvedSessionLaunch } from './model-selection.js';
import { ensureClaudeTrust } from './subagent.js';
import { QED_NOT_IN_GIT, chooseCwd, commitQedConfig, discardWorktree, ensureWorktree, hasBranch, worktreeBlocker, worktreeExists } from './worktree.js';

export { SCRUB_ENV_KEYS, argsWithKeyHelper, scrubEnv, sessionEnv, type ProfileEnv } from './sessionenv.js';

/**
 * The answer of `openSession`: `ready` — a session answered before it was made (T-213, `background`): settles once its
 * Claude Code runs or the attempt ended (a notice said why).
 */
export interface OpenedSession {
  status: number;
  session: SessionInfo;
  ready?: Promise<void>;
}

/** A live or concurrently opening task already owns its terminal. A different explicit choice must not look successful. */
export function alreadyOpen(session: SessionInfo, choice?: AgentKind, hasOverrides = false): OpenedSession {
  const actual = agentOf(session);
  if (choice && choice !== actual) {
    throw new HttpError(409, { error: `Сессия уже открыта в ${AGENT_LABEL[actual]} → закрой её, чтобы начать разговор в ${AGENT_LABEL[choice]}` });
  }
  if (hasOverrides) {
    throw new HttpError(409, { error: `Сессия уже открыта в ${AGENT_LABEL[actual]} → закрой её или смени модель и глубину в её чате` });
  }
  return { status: 200, session };
}

function newSessionAgent(app: App, purpose: LaunchAgentSetting): AgentKind {
  const settings = readSettings(app.settingsFile);
  const agent = launchAgent(settings, purpose);
  if (settings[purpose] && !app.agents.available(agent)) throw new HttpError(409, { error: launchAgentUnavailable(agent) });
  return agent;
}

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
export const MAX_DIM = 1000;


export function clampDim(v: unknown, dflt: number): number {
  const n = typeof v === 'number' ? Math.floor(v) : Number(v);
  return Number.isInteger(n) && n >= 2 && n <= MAX_DIM ? n : dflt;
}

const QED_STATUSLINE_RE = /\bhook\s+status\b/;

/**
 * True when board sessions may set `--settings.statusLine` to `qed hook status` (T-273): when `~/.claude/settings.json`
 * has no `statusLine` or already points to QED.
 * Preserves a user's own custom `statusLine` untouched.
 */
export function shouldInjectStatusLine(env: NodeJS.ProcessEnv = process.env): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(claudeHome(env), 'settings.json'), 'utf8'));
  } catch {
    return true;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
  const sl = (raw as { statusLine?: unknown }).statusLine;
  if (!sl || typeof sl !== 'object' || Array.isArray(sl)) return true;
  const cmd = (sl as { command?: unknown }).command;
  if (typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed) return true;
  return QED_STATUSLINE_RE.test(trimmed);
}

/**
 * `--settings` of the sessions the board starts: Claude Code tells `qed hook agents` the rows of its agents panel
 * (`subagentStatusLine`, SPEC §«Сессии, обработчики, живое состояние»), and `qed hook status` live `rate_limits`
 * (`statusLine`, T-273, unless the user configured a custom `statusLine`) — this very CLI, by an absolute
 * path, like the hooks `qed install` writes; with the server's `port` — the chat's own http hooks too (`chatHooks`:
 * the text while it is printed, questions and the plan); with `style` — the output style of the session's style of
 * answers (T-223), else Claude Code's own.
 */
export function boardSessionSettings(port?: number, style?: AnswerStyle, env: NodeJS.ProcessEnv = process.env, settingsFile = settingsPath(env)): string {
  const status = shouldInjectStatusLine(env) ? selfCommandLine(['hook', 'status']) : undefined;
  return sessionSettings(selfCommandLine(['hook', 'agents']), port, style, status, readSettings(settingsFile).blocked_mcps);
}

/**
 * `--settings` for a live child Claude Code subagent (T-313, T-393):
 * always denies `EnterPlanMode` / `ExitPlanMode` so subagents never hang on interactive plan approval;
 * when restricted (`read-only` or `sandbox`), also denies file-writing/mutating tools and routes read/shell
 * `PreToolUse` calls through `ROUTES.hookAsk` for synchronous policy filtering (`read-only` allows WebFetch/WebSearch
 * and Python/external reads without secrets; `sandbox` keeps strict cwd & allowlist filtering).
 */
export function subagentClaudeSettings(
  port: number | undefined,
  readOnly: boolean,
  env: NodeJS.ProcessEnv = process.env,
  settingsFile = settingsPath(env),
  bypass = false,
  style: AnswerStyle = 'default',
  accessLevel: SubagentAccessLevel = readOnly ? 'sandbox' : 'full',
): string {
  const effectiveLevel: SubagentAccessLevel = readOnly ? (accessLevel === 'read-only' ? 'read-only' : 'sandbox') : 'full';
  const raw = JSON.parse(boardSessionSettings(port, style, env, settingsFile)) as Record<string, unknown>;
  const perms =
    raw.permissions && typeof raw.permissions === 'object' && !Array.isArray(raw.permissions)
      ? { ...(raw.permissions as Record<string, unknown>) }
      : {};
  const prevDeny = Array.isArray(perms.deny) ? perms.deny.filter((x): x is string => typeof x === 'string') : [];
  const extraDeny: readonly string[] = effectiveLevel !== 'full' ? [...CLAUDE_SUBAGENT_DENY_TOOLS, ...CLAUDE_READONLY_DENY_TOOLS] : [...CLAUDE_SUBAGENT_DENY_TOOLS];
  perms.deny = [...new Set([...prevDeny, ...extraDeny])];
  raw.permissions = perms;
  // T-313: never stall headless/live child PTY on Claude Code's one-time Bypass Permissions confirmation prompt
  if (bypass && effectiveLevel === 'full') raw.skipDangerousModePermissionPrompt = true;

  if (port && raw.hooks && typeof raw.hooks === 'object' && !Array.isArray(raw.hooks)) {
    const hooks = { ...(raw.hooks as Record<string, unknown>) };
    if (Array.isArray(hooks.PreToolUse)) {
      const askHook = {
        type: 'http',
        url: `http://${DEFAULT_HOST}:${port}${ROUTES.hookAsk}`,
        timeout: 30,
        headers: { [CHAT_SESSION_HEADER]: '$QED_SESSION' },
        allowedEnvVars: ['QED_SESSION'],
      };
      // One matcher per tool, never `|` (Windows cmd shim safety, matching `chatHooks` in shared/api.ts)
      const extraMatchers: readonly string[] =
        effectiveLevel === 'sandbox'
          ? ['EnterPlanMode', 'mcp__.*', 'Agent', 'Task', 'WebFetch', 'WebSearch', 'Read', 'Grep', 'Glob', ...CLAUDE_READONLY_SHELL_TOOLS, ...CLAUDE_READONLY_DENY_TOOLS]
          : effectiveLevel === 'read-only'
            ? ['EnterPlanMode', 'mcp__.*', 'Agent', 'Task', 'Read', 'Grep', 'Glob', ...CLAUDE_READONLY_SHELL_TOOLS, ...CLAUDE_READONLY_DENY_TOOLS]
            : ['EnterPlanMode'];
      const existing = hooks.PreToolUse as Array<Record<string, unknown>>;
      const hasAsk = new Set(
        existing
          .filter((e) => {
            const list = Array.isArray(e?.hooks) ? (e.hooks as Array<Record<string, unknown>>) : [];
            return typeof e?.matcher === 'string' && list.some((h) => h?.url === askHook.url);
          })
          .map((e) => e.matcher as string),
      );
      const added = extraMatchers.filter((m) => !hasAsk.has(m)).map((matcher) => ({ matcher, hooks: [askHook] }));
      const withMatcher = existing.filter((e) => typeof e?.matcher === 'string' && e.matcher);
      const catchAll = existing.filter((e) => !e?.matcher);
      hooks.PreToolUse = [...withMatcher, ...added, ...catchAll];
    }
    raw.hooks = hooks;
  }
  return JSON.stringify(raw);
}

/** Inline `--mcp-config` JSON connecting Claude Code to QED's per-session Streamable HTTP MCP bridge (T-307). */
export function qedClaudeMcpConfig(port: number, sessionId: string): string {
  return JSON.stringify({
    mcpServers: {
      [QED_MCP_SERVER_NAME]: {
        type: 'http',
        url: qedMcpUrl(port, sessionId),
      },
    },
  });
}

/** The style of answers a new conversation starts with (T-223): the board's settings, read at each launch. */
function newStyle(app: App): AnswerStyle {
  return readSettings(app.settingsFile).answer_style;
}

/**
 * The style of answers a conversation gone on with keeps (T-223): its session's (`was`: the terminal's in memory, else
 * its file). undefined — a conversation started before the styles: it goes on with Claude Code's own `outputStyle`, as
 * it was started — another one would not reach the model (Claude Code sends the system prompt it recorded).
 */
function keptStyle(was: { answer_style?: string } | null | undefined): AnswerStyle | undefined {
  return isAnswerStyle(was?.answer_style) ? was.answer_style : undefined;
}

/** Command line for the pty: claude with `claudeArgs`. Env `QED_PTY_CMD` (+ JSON `QED_PTY_ARGS`) replaces claude entirely (tests). */
export function launcherFor(claudeArgs: string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  if (env.QED_PTY_CMD) {
    let args: string[] = [];
    if (env.QED_PTY_ARGS) {
      try {
        const parsed = JSON.parse(env.QED_PTY_ARGS) as unknown;
        if (Array.isArray(parsed)) args = parsed.map(String);
      } catch {
        args = [];
      }
    }
    return { file: env.QED_PTY_CMD, args };
  }
  return claudeLaunch(claudeArgs, env);
}

/**
 * Opens the session of `req.task` in the project `root` — the one open on the board, or another one (`qed open` from
 * that project's folder, T-030): there the card, the config, the worktree and the queue of CLI calls are that project's,
 * the watcher of the open project does not take its worktree, and the board learns of it as of another project's
 * terminal (`App.publish` → `away`).
 * Its conversation: the last one of the task in the chosen folder, gone on with under its own id (`lastConversation`);
 * none — a new one with `/qed-task T-NNN` (or `req.prompt`).
 */
export async function openSession(app: App, req: CreateSessionRequest, root: string = app.requireRoot()): Promise<OpenedSession> {
  // asked anew at each use: the board may go to another project while git and `qed start` run (T-167) — then the open
  // project's card, config and watcher are no longer this task's
  const here = (): boolean => sameRoot(root, app.root);
  const launchInput = parseSessionLaunchInput(req);
  if (req && req.task === null && req.resume !== undefined) return resumeChat(app, root, req);
  if (req && req.task === null) return openChat(app, root, req, launchInput);
  if (!req || typeof req.task !== 'string' || !TASK_ID_RE.test(req.task)) throw new HttpError(400, { error: 'номер задачи должен быть вида T-001' });
  const cardOf = (id: string) => (here() ? app.effectiveTask(id) : loadTask(root, id));
  let task = cardOf(req.task);
  // «Сразу в работу» may race the link search which assigns the kind. Only a first conversation with
  // different effective rules needs that answer. A failed or timed-out search leaves the card's current kind.
  if (task && !req.agent && !task.linked && !task.kind_manual && !task.sessions.length && (task.status === 'backlog' || task.status === 'doing')) {
    const s = readSettings(app.settingsFile);
    if (launchAgent(s, 'task_agent') !== launchAgent(s, 'analysis_agent')) {
      const link = await app.waitLink(req.task, root, LINK_WAIT_MAX_SEC);
      if (link.waited) task = cardOf(req.task);
    }
  }
  if (!task) throw new HttpError(404, { error: `${here() ? '' : `${path.basename(root)}: `}задача ${req.task} не найдена` });
  const ref = taskRef(task.id, task.title);
  /** what a person reads: another project's task — with the project's name in front */
  const who = app.projectRef(root, ref);
  if (task.status === 'dropped') throw new HttpError(409, { error: `${who} отменена — верни её в очередь, потом открывай сессию` });

  // one live pty per task (concurrent requests for the same task are coalesced in App.openSession)
  const existing = app.existingTaskSession(root, task.id);
  if (existing) {
    let wantAgent = req.agent;
    if (!wantAgent && launchInput?.model) {
      wantAgent = await inferAgentFromModel(app, launchInput.model, launchInput.provider, agentOf(existing));
    }
    return alreadyOpen(existing, wantAgent, Boolean(launchInput));
  }
  // a task session sleeping after idle timeout (T-312): wake it in place when no prompt/agent/model/effort override requires a fresh start
  const idleTask =
    task.status !== 'done' && !req.prompt && !req.now && !req.timer && !launchInput
      ? app.sessions.listAllIn(root).find((s) => s.task === task.id && isIdleAsleep(s) && (!req.agent || req.agent === agentOf(s)))
      : undefined;
  if (idleTask) {
    const woke = await app.wakeIdleSession(idleTask.session_id);
    return { status: 200, session: woke };
  }
  if (req.agent && !app.agents.available(req.agent)) throw new HttpError(409, { error: launchAgentUnavailable(req.agent) });

  const cols = clampDim(req.cols, DEFAULT_COLS);
  const rows = clampDim(req.rows, DEFAULT_ROWS);
  const asked = typeof req.prompt === 'string' && req.prompt.trim() ? req.prompt.trim() : undefined;
  const config = here() ? app.config : configOf(app, root);
  const atOnce = req.now === true;
  // the server's own start of a deferred task at its time (T-202): only a card that still waits for it
  const byTimer = req.timer === true;
  if (byTimer && (task.status !== 'backlog' || !task.start_at)) throw new HttpError(409, { error: `${who} не ждёт запуска по времени` });
  // nobody is there to type into a conversation gone on with (a task put back into the queue, then deferred): the
  // clock's start sends the first message itself — a new conversation gets it anyway
  const prompt = asked ?? (byTimer ? `/${SKILL_TASK} ${task.id}` : undefined);
  const base = baseOf(req.base, task, cardOf, who);

  // git in the background: the server keeps serving every terminal while the checkout is looked at and made; a project
  // of another tab may not have been opened by this server run
  await app.trustGit(root);
  const [blocker0, branchThere] = await Promise.all([worktreeBlocker(root), hasBranch(root, `qed/${task.id}`)]);
  const cwdFor = (blocker: string | null) =>
    chooseCwd({
      root,
      task: task.id,
      mode: config.parallel.mode,
      sessions: app.sessions.listAllIn(root),
      worktreeExists: worktreeExists(root, task.id),
      canWorktree: blocker === null,
      whyNot: blocker ?? undefined,
      status: task.status,
      branchExists: branchThere,
    });
  let choice = cwdFor(blocker0);
  const willCommitConfig = blocker0 === QED_NOT_IN_GIT && cwdFor(null).create;
  const previewCwd = willCommitConfig ? cwdFor(null).cwd : choice.cwd;
  // a task not closed goes on with its last conversation in this folder (T-075): Claude Code's own `--resume`
  const last = task.status === 'done' ? undefined : await lastConversation(app, root, task, previewCwd);
  const known = last ? app.sessions.get(last) : undefined;
  const file = last ? readSession(previewCwd, last) : null;

  // Resolve target environment and strictly validate one-shot model/provider/effort BEFORE any git/worktree/start mutation (T-402, T-419).
  const taskPurpose = taskAgentSetting(task.kind);
  let targetAgent: AgentKind;
  if (req.agent) {
    targetAgent = req.agent;
  } else {
    const settingsNow = readSettings(app.settingsFile);
    const rawFallback = last ? agentOf(known ?? file) : launchAgent(settingsNow, taskPurpose);
    if (launchInput?.model) {
      targetAgent = await inferAgentFromModel(app, launchInput.model, launchInput.provider, rawFallback);
      if (targetAgent !== rawFallback) {
        if (!app.agents.available(targetAgent)) throw new HttpError(409, { error: launchAgentUnavailable(targetAgent) });
      } else if (!last && settingsNow[taskPurpose] && !app.agents.available(targetAgent)) {
        throw new HttpError(409, { error: launchAgentUnavailable(targetAgent) });
      }
    } else {
      targetAgent = last ? rawFallback : newSessionAgent(app, taskPurpose);
    }
  }
  const driver = driverFor(app, targetAgent, who);
  // Only a deliberate choice (or inferred choice) of another agent starts a fresh conversation on a paused card.
  let past = last && targetAgent === agentOf(known ?? file) ? last : undefined;
  let was = past ? (known ?? file) : undefined;
  let id = past ?? randomUUID();
  const resolved: ResolvedSessionLaunch | null = launchInput
    ? await resolveSessionLaunchOverride(app, targetAgent, launchInput, { sessionId: id, was, resuming: Boolean(past) })
    : null;
  if (resolved?.agent === 'codex' && resolved.resetConversation) {
    past = undefined;
    was = undefined;
    id = randomUUID();
    app.log(`сессия ${task.id}: Codex не меняет провайдера начатого разговора — начат новый разговор`);
  }

  // the settings not in git are the one thing between the task and its worktree: QED commits them itself (T-115)
  if (willCommitConfig) {
    const why = await commitQedConfig(root);
    if (why === null) app.log(`${path.basename(root)}: настройки QED (.qed/config.yaml) закоммичены в основной папке — для рабочих копий задач`);
    choice = cwdFor(why === null ? await worktreeBlocker(root) : why);
  }
  // a branch left from an earlier attempt may hold commits: a failed start removes only a branch it made itself
  const madeBranch = choice.create && !branchThere;
  // the work of `base` comes only with a new branch: a task with its own branch or copy keeps what it has (T-207); one
  // folder for all tasks (no worktree) has that work in it anyway
  const stack = base && choice.worktree && task.status !== 'done' ? await stackPoint(root, base, task, who, madeBranch) : null;
  // the folder is known before it is made: the conversation, the id and the session are too
  const cwd = choice.cwd;
  const now = nowIso();
  const started = past ? (known?.session_id === past ? known.started : file?.started) ?? now : now;
  const info: SessionInfo = { session_id: id, task: task.id, state: 'starting', started, updated: now, cwd, cols, rows, worktree: choice.worktree };
  // its style of answers (T-223): the one it was going on in, a new conversation — the board's
  const style = past ? keptStyle(was) : newStyle(app);
  if (style) info.answer_style = style;
  // a board can ask for the chat of a driven agent before the session's process exists
  if (driver) info.agent = driver.agent;
  const settings = boardSessionSettings(app.port, style, process.env, app.settingsFile);
  // its model profile (T-081): the terminal's — an id after /clear resolves to it — else the one its file keeps; a new
  // conversation — the board's default (T-211); a driven agent takes its own model and level (its driver's `spawn`);
  // one-shot overrides (T-419) take precedence over defaults and resumed profile/effort.
  let look: { args: string[]; env: ProfileEnv | null };
  let claudeSpawnOpts: { extraEnv?: Record<string, string>; skipDefaultModel?: boolean; skipDefaultEffort?: boolean } = {};
  if (driver) {
    look = NO_PROFILE;
  } else if (resolved?.agent === 'claude') {
    if (resolved.profile) info.profile = resolved.profile.id;
    const promptFresh = (past && was?.prompt_fresh === true) || resolved.profileChanged;
    if (promptFresh) info.prompt_fresh = true;
    look = { args: profileArgs(app.settingsFile, resolved.profile, promptFresh, resolved.modelArg), env: resolved.profEnv };
    claudeSpawnOpts = {
      ...(resolved.effort && !resolved.profEnv ? { extraEnv: { CLAUDE_CODE_EFFORT_LEVEL: resolved.effort } } : {}),
      skipDefaultModel: resolved.skipDefaultModel,
      skipDefaultEffort: resolved.skipDefaultEffort,
    };
  } else {
    look = past ? profileLaunch(app, info, was, who) : defaultLaunch(app, info, who);
  }
  // gone on with: no `/qed-task` again — the conversation has the task, and SessionStart (source resume) brings the card
  // anew; a message asked for (`/qed-done`, `/qed-review`) is sent in it at once
  const fresh = claudeArgsFor(task.id, task.title, id, prompt, settings);

  // T-213: the board's session answers at once and is made in the background — unless its start is refused anyway
  const background = req.background === true && !startRefused(task, atOnce || byTimer, base, cardOf);
  /** the person closed the session while it was being made: it goes no further */
  const gone = (): boolean => background && app.sessions.get(id) !== info;
  /** Claude Code is being started: a failure from here on has made the session crashed and said so (`spawnPty`) */
  const prevKnown =
    past && known?.session_id === id && known !== info
      ? { info: known, owned: app.sessions.isOwned(id), root: app.sessions.rootOf(id) }
      : null;
  // Capture any in-flight restart/rewind wait BEFORE `beginStarting(id, ready)` installs `ready` into `restartWaits`
  // (otherwise `background: true` with `past === id` deadlocks awaiting itself, T-427).
  const prevRestartWait = past ? app.restartWaitOf(past) : undefined;
  let spawning = false;
  let startedOnDisk = false;
  /** the worktree made for this attempt goes when the attempt ends before Claude Code (T-150: the watcher lets go first) */
  const dropMade = async (): Promise<void> => {
    if (!choice.create) return;
    if (here()) app.watcherDropCheckout(cwd);
    await discardWorktree(root, task.id, app, madeBranch);
  };
  /** closed after its start: the task is in work, as after «×» on a live session — no Claude Code; its file, which
   * `qed start --session` wrote «running», says it ended, or the watcher would bring the session back as a live one */
  const endGone = (): void => {
    app.endStarting(id);
    if (!past && task.status !== 'done') app.persistSession(info);
  };
  /** aborted by server shutdown: finish new disk record with `END_REASON_SHUTDOWN` (never `killed`), or preserve resumed state */
  const abortTaskShutdown = (): void => {
    const persist = !past && task.status !== 'done' && startedOnDisk;
    if (app.sessions.get(id) === info) {
      app.abortStarting(id, { reason: END_REASON_SHUTDOWN, persist });
      if (prevKnown) app.sessions.restore(prevKnown.info, prevKnown.root, prevKnown.owned);
    } else if (!past) {
      const stoppedAt = nowIso();
      info.state = 'ended';
      info.ended = stoppedAt;
      info.end_reason = END_REASON_SHUTDOWN;
      info.updated = stoppedAt;
      if (persist) app.persistSession(info);
    }
  };

  const launch = async (): Promise<void> => {
    if (prevRestartWait) await prevRestartWait;
    if (choice.create) {
      try {
        await ensureWorktree(root, task.id, stack ?? undefined);
      } catch (e) {
        throw new HttpError(500, { error: `${who}: не удалось создать рабочую копию — ${(e as Error).message}` });
      }
      // the watcher follows the open project only: its events are read as that project's
      if (here()) app.watcherAddCheckout(cwd);
      app.log(`сессия ${task.id}: рабочая копия ${cwd}, ветка qed/${task.id}`);
    }
    if (task.status === 'done') {
      // a closed task: the session revisits/extends its record (e.g. prompt "/qed-done T-NNN"); `qed start` would
      // refuse (done → doing is not a transition), the status stays `done`, the hook attaches the session to the card
      app.log(`сессия ${task.id}: задача уже готова — открыта без qed start`);
    } else {
      // closed before its start: the task stays where it was, the worktree made for it goes
      if (gone()) return dropMade();
      if (app.stopping) {
        await dropMade();
        abortTaskShutdown();
        throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
      }
      // a conversation gone on with is on the card already, and its session file keeps what its hooks wrote
      const attach = past ? [] : ['--session', id];
      // the person's word in a chat (T-207): the start goes past open dependencies and tells the session to ask nothing
      // the clock's start says so itself (T-202): the same way past open dependencies, and nobody is there to answer
      const word = [...(byTimer ? ['--timer'] : atOnce ? ['--now'] : []), ...(stack && base ? ['--base', base.id] : [])];
      // after the card's earlier actions (a «Закрыть без сессии» of it), not after other cards' merges (T-170)
      const r = await app.runForTask(root, task.id, () => app.runner.run(['start', task.id, ...attach, ...word, '--json', '--repo', cwd], { cwd }));
      const lines = outputLines(r);
      if (r.code === 1) {
        const card = cardOf(task.id);
        if (card?.status !== 'doing') {
          // a worktree created just for this attempt must not litter the repo
          await dropMade();
          throw new HttpError(409, { error: lines[0] ?? `${who}: задачу не удалось начать, причина не указана`, details: lines });
        }
        // in work already, and not by the clock (started by hand meanwhile): no second session by the clock
        if (byTimer) throw new HttpError(409, { error: lines[0] ?? `${who} не ждёт запуска по времени`, details: lines });
        // the CLI lines name the task themselves (core prints «T-002 «…» …»); a bare line gets the reference
        const msg = lines.join(' · ');
        if (msg) app.toast('warn', app.projectRef(root, msg.startsWith(task.id) ? msg : `${ref}: ${msg}`));
        startedOnDisk = !past;
      } else if (r.code !== 0) {
        await dropMade();
        throw new HttpError(500, { error: `${who}: задачу не удалось начать (код выхода ${r.code})`, details: lines });
      } else {
        startedOnDisk = !past;
        if (lines.length) {
          // started, with a warning (T-225: work of the task left uncommitted in the main checkout) — the person sees it too
          app.toast('warn', app.projectRef(root, `${ref}: ${lines[0]}`));
        }
      }
    }
    if (gone()) return endGone();
    if (app.stopping) {
      abortTaskShutdown();
      throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
    }
    // the session file may be written from now: its folder is there
    app.endStarting(id);
    if (driver) {
      // its failures it tells itself (the session crashed, a notice) — the catch below sees `info.state`
      const conversation = past ? driver.conversation(was) : undefined;
      const override = resolved && resolved.agent === driver.agent ? resolved.override : undefined;
      const made = await driver.spawn(
        app,
        root,
        info,
        { conversation, prompt: past ? prompt : (prompt ?? `/${SKILL_TASK} ${task.id}`), was, gone, ...(override ? { override } : {}) },
        who,
      );
      if (!made) {
        if (gone()) return endGone();
        // Aborted due to server shutdown (not user dismissal): finish the disk record, clear registration
        // without stamping `killed`, and reject with 409 instead of leaving `starting` or returning 201 (T-427).
        abortTaskShutdown();
        throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
      }
      if (past) app.log(`сессия ${task.id}: продолжен прошлый разговор ${AGENT_LABEL[driver.agent]} ${conversation ?? id}`);
    } else {
      const firstPrompt = past ? prompt : (prompt ?? `/${SKILL_TASK} ${task.id}`);
      const out = firstPrompt ? await app.prepareOutgoing(id, info, firstPrompt) : null;
      const spawnArgs = past
        ? [...claudeResumeArgs(past, settings), ...look.args, ...(out ? [out.text] : [])]
        : [...fresh.slice(0, -1), ...look.args, out ? out.text : fresh[fresh.length - 1]];
      spawning = true;
      try {
        await spawnPty(app, root, info, spawnArgs, who, look.env, !background, {
          ...claudeSpawnOpts,
          persistOnCancel: !past && task.status !== 'done' && startedOnDisk,
          preserveOnCancel: Boolean(past),
        });
      } catch (e) {
        await out?.rollback().catch(() => undefined);
        throw e;
      }
      if (past) {
        // an exit before its SessionStart: Claude Code could not go on with it — the next open starts a new one
        app.noteResuming(id);
        // Claude Code shows the conversation and waits at its prompt: its SessionStart is no work begun
        if (!prompt) app.markIdleChat(id);
        app.log(`сессия ${task.id}: продолжен прошлый разговор ${id}`);
      }
    }
    // only now: a refused `qed start` or a failed spawn must not be preceded by the warning
    if (choice.note) app.toast('warn', `${who}: ${choice.note}`);
    const after = here() ? app.effectiveTask(task.id) : null;
    if (after) app.broadcastTask(after, true);
    app.dismissIdleSessionsForTask(root, task.id, id, 'killed');
    app.publish(info);
    // a terminal a board attached while the session was being made gets the agent's screen now
    if (background) app.emit('pty-restart', id);
  };

  if (!background) {
    await launch();
    return { status: 201, session: info };
  }
  app.sessions.register(info, root);
  // what fails from here is told by a notice: the answer has gone. `launch` runs after this turn: the session counts as
  // being made before any of it — a closed task with its worktree has no await before its spawn
  const ready = Promise.resolve()
    .then(launch)
    .catch((e: unknown) => {
      if (info.state === 'crashed') return;
      if (app.sessions.get(id) === info) {
        if (app.stopping) abortTaskShutdown();
        else if (!spawning) app.dropStarting(id);
      }
      if (spawning || app.stopping) return;
      const why = e instanceof Error ? e.message : String(e);
      app.toast('error', why.startsWith(who) ? why : why.startsWith(task.id) ? app.projectRef(root, why) : `${who}: сессия не открылась — ${why}`);
    })
    .finally(() => app.endStarting(id));
  app.beginStarting(id, ready);
  // Claude Code's journal can be followed before it exists. A driven agent's `spawn` opens the live channel only after
  // registering the session that feeds it. A board that subscribes sooner gets a channel without a pty, replaced on spawn.
  if (!driver) app.startChat(info);
  app.publish(info);
  return { status: 201, session: info, ready };
}

/**
 * The start of `task` is refused anyway (T-213): a queued task with a dependency not closed — not an analysis, not the
 * task its branch begins on — and no `now` (`qed start` says the same, `openDependencies` of the core). Such a session
 * is answered after its start, so the board says why at once, as before.
 */
function startRefused(task: Task, atOnce: boolean, base: Task | null, cardOf: (id: string) => Task | null | undefined): boolean {
  if (task.status !== 'backlog' || atOnce) return false;
  return task.depends_on.some((dep) => {
    if (dep === base?.id) return false;
    const d = cardOf(dep);
    if (!d) return true;
    if (d.kind === 'analysis') return false;
    return d.merge === 'pending' || (d.status !== 'done' && d.status !== 'dropped');
  });
}

/**
 * The task of `CreateSessionRequest.base` (T-207): a number of another card of the project, not an analysis (its
 * conclusions come as a record) and not dropped; none asked — null. What is wrong → 400 / 404 / 409 with what to do.
 */
function baseOf(raw: unknown, task: Task, cardOf: (id: string) => Task | null | undefined, who: string): Task | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !TASK_ID_RE.test(raw)) throw new HttpError(400, { error: 'base: номер задачи должен быть вида T-001' });
  if (raw === task.id) throw new HttpError(400, { error: `${who} не может начаться со своих же правок → убери base` });
  const b = cardOf(raw);
  if (!b) throw new HttpError(404, { error: `задача ${raw} не найдена → проверь номер в base` });
  const ref = taskRef(b.id, b.title);
  if (b.kind === 'analysis') throw new HttpError(409, { error: `${ref} — анализ: его выводы придут записью при закрытии → открой без base` });
  if (b.status === 'dropped') throw new HttpError(409, { error: `${ref} отменена → открой без base` });
  return b;
}

/**
 * Where the new branch of `task` starts when it is to begin on the work of `base` (T-207): `qed/<base>`, its committed
 * work. The task's branch is there already (`fresh` false) — 409: its copy has its own start. `base` has no branch: its
 * work is in the main branch (closed and merged) — null, from HEAD as always; no branch of a task not closed — 409: it
 * works in the main folder, a branch would not hold its work.
 */
async function stackPoint(root: string, base: Task, task: Task, who: string, fresh: boolean): Promise<string | null> {
  const ref = taskRef(base.id, base.title);
  if (!fresh) throw new HttpError(409, { error: `у ${who} уже есть своя ветка — начать её с правок ${ref} нельзя → открой без base` });
  const branch = `qed/${base.id}`;
  if (await hasBranch(root, branch)) return branch;
  if (base.status === 'done' && base.merge !== 'pending') return null;
  throw new HttpError(409, { error: `у ${ref} нет своей ветки: она работает в основной папке → открой без base` });
}

/**
 * The conversation a task not closed goes on with (T-075): of its sessions — the card's `sessions` (they outlive the
 * server's memory: «×» on the tab, a restart) and the ones the server knows, with the ids their terminals went on under
 * after /clear — the one whose journal in `cwd` was written last and holds a word of the person. Claude Code keys a
 * journal by the folder it ran in: a conversation of another folder is not looked for. undefined — none (journals go
 * after 30 days), Claude Code already failed to go on with that one in this server run (`App.resumable`), or it is live
 * in a Claude Code the server did not start (two of them would write one journal): the task gets a new conversation, as
 * before.
 */
export async function lastConversation(app: App, root: string, task: Task, cwd: string): Promise<string | undefined> {
  const ids = new Set<string>();
  const add = (raw: string): void => {
    const id = raw.trim().toLowerCase();
    if (SESSION_ID_RE.test(id)) ids.add(id);
  };
  for (const id of task.sessions) add(id);
  for (const s of app.sessions.listAllIn(root)) {
    if (s.task !== task.id) continue;
    add(s.session_id);
    for (const a of app.sessions.aliasesOf(s.session_id)) add(a);
  }
  const read = await Promise.all([...ids].map(async (id) => ({ id, j: await app.chatTitles.read(journalFile(cwd, id)) })));
  let best: { id: string; used: number } | null = null;
  for (const { id, j } of read) if (j?.meta?.words && (!best || j.used > best.used)) best = { id, used: j.used };
  // a conversation of a driven agent (T-229, T-249): its file in this folder names its conversation; the agent keeps it itself
  for (const id of ids) {
    const f = readSession(cwd, id);
    if (!f || !isDrivenAgent(f.agent) || !app.agents.get(f.agent)?.conversation(f) || !samePath(f.cwd || cwd, cwd)) continue;
    const used = Date.parse(f.updated || f.started || '');
    if (Number.isFinite(used) && (!best || used > best.used)) best = { id, used };
  }
  // not an older one instead: the person may have left it by /clear
  if (!best || !app.resumable(best.id)) return undefined;
  const known = app.sessions.get(best.id);
  if (known && isLiveState(known.state)) return undefined;
  return best.id;
}

/** `.qed/config.yaml` of a project the board does not show; unreadable — the defaults, as the board does for its own. */
function configOf(app: App, root: string): QedConfig {
  try {
    return loadConfig(root);
  } catch (e) {
    app.log(`${path.basename(root)}: config.yaml не прочитан — взяты настройки по умолчанию (${(e as Error).message.split('\n')[0]})`);
    return DEFAULT_CONFIG;
  }
}

/**
 * A chat without a task (SPEC §«Сессии, обработчики, живое состояние»): Claude Code in the main checkout — the merged state of the project — with no card,
 * no `qed start` and no worktree; every request opens a new chat. Its hooks see no task (no QED_TASK): the session-start
 * hint lists the tasks in work, Stop never holds Claude back, no card gets the session.
 */
async function openChat(
  app: App,
  root: string,
  req: CreateSessionRequest,
  launchInput: ReturnType<typeof parseSessionLaunchInput>,
): Promise<{ status: number; session: SessionInfo }> {
  const id = randomUUID();
  const prompt = typeof req.prompt === 'string' && req.prompt.trim() ? req.prompt.trim() : undefined;
  const cols = clampDim(req.cols, DEFAULT_COLS);
  const rows = clampDim(req.rows, DEFAULT_ROWS);
  const now = nowIso();
  const info: SessionInfo = { session_id: id, task: null, chat: true, state: 'starting', started: now, updated: now, cwd: root, cols, rows, worktree: false };
  const who = app.projectRef(root, CHAT_REF);
  const chatPurpose = app.sessions.isLoose(root) ? 'loose_chat_agent' : 'project_chat_agent';
  let targetAgent: AgentKind;
  if (req.agent) {
    if (!app.agents.available(req.agent)) throw new HttpError(409, { error: launchAgentUnavailable(req.agent) });
    targetAgent = req.agent;
  } else {
    const settingsNow = readSettings(app.settingsFile);
    const rawFallback = launchAgent(settingsNow, chatPurpose);
    if (launchInput?.model) {
      targetAgent = await inferAgentFromModel(app, launchInput.model, launchInput.provider, rawFallback);
      if (targetAgent !== rawFallback) {
        if (!app.agents.available(targetAgent)) throw new HttpError(409, { error: launchAgentUnavailable(targetAgent) });
      } else if (settingsNow[chatPurpose] && !app.agents.available(targetAgent)) {
        throw new HttpError(409, { error: launchAgentUnavailable(targetAgent) });
      }
    } else {
      targetAgent = newSessionAgent(app, chatPurpose);
    }
  }
  const driver = driverFor(app, targetAgent, who);
  const resolved: ResolvedSessionLaunch | null = launchInput
    ? await resolveSessionLaunchOverride(app, targetAgent, launchInput, { sessionId: id, resuming: false })
    : null;
  if (driver) {
    info.answer_style = newStyle(app);
    const override = resolved && resolved.agent === driver.agent ? resolved.override : undefined;
    const spawned = await driver.spawn(app, root, info, { prompt, ...(override ? { override } : {}) }, who);
    if (!spawned) throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
    app.publish(info);
    return { status: 201, session: info };
  }
  // the board's default model profile (T-211) and style of answers (T-223); the first message stays the last argument
  let look: { args: string[]; env: ProfileEnv | null };
  let claudeSpawnOpts: { extraEnv?: Record<string, string>; skipDefaultModel?: boolean; skipDefaultEffort?: boolean } = {};
  if (resolved?.agent === 'claude') {
    if (resolved.profile) info.profile = resolved.profile.id;
    look = { args: profileArgs(app.settingsFile, resolved.profile, false, resolved.modelArg), env: resolved.profEnv };
    claudeSpawnOpts = {
      ...(resolved.effort && !resolved.profEnv ? { extraEnv: { CLAUDE_CODE_EFFORT_LEVEL: resolved.effort } } : {}),
      skipDefaultModel: resolved.skipDefaultModel,
      skipDefaultEffort: resolved.skipDefaultEffort,
    };
  } else {
    look = defaultLaunch(app, info, who);
  }
  info.answer_style = newStyle(app);
  const out = prompt ? await app.prepareOutgoing(id, info, prompt) : null;
  try {
    await spawnPty(
      app,
      root,
      info,
      [...claudeChatArgs(id, undefined, boardSessionSettings(app.port, info.answer_style, process.env, app.settingsFile)), ...look.args, ...(out ? [out.text] : [])],
      who,
      look.env,
      true,
      claudeSpawnOpts,
    );
  } catch (e) {
    await out?.rollback().catch(() => undefined);
    throw e;
  }
  if (!prompt) app.markIdleChat(id); // its hooks reach the server only after this request: the same event loop
  app.publish(info);
  return { status: 201, session: info };
}

/**
 * A past chat continued (T-060): `claude --resume <id>` in the main checkout — Claude Code keeps the id and writes on in
 * the same journal, so the chat's tab, file and history stay the chat's. A live one here comes back as it is (200).
 * Refused: not a session id (400); a session of a task (409 — its card opens it), one live in a Claude Code the server
 * did not start (409 — two of them would write one journal); no journal of this project's folder (404).
 */
async function resumeChat(app: App, root: string, req: CreateSessionRequest): Promise<{ status: number; session: SessionInfo }> {
  const id = typeof req.resume === 'string' ? req.resume.trim().toLowerCase() : '';
  if (!SESSION_ID_RE.test(id)) throw new HttpError(400, { error: 'чат не продолжить: нужен идентификатор сессии (resume)' });
  const who = app.projectRef(root, CHAT_REF);
  // Wait for any cancelled rewind/restart `prepare()` still settling on this session id before touching its journal (T-427).
  const waitRestart = app.restartWaitOf(id);
  if (waitRestart) {
    await waitRestart;
    if (app.stopping) throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
  }
  const owner = app.sessions.get(id);
  // the id of a conversation a live terminal went on from by /clear: that terminal is the chat now
  if (owner && app.pty.isLive(owner.session_id)) return { status: 200, session: owner };
  const known = owner?.session_id === id ? owner : undefined;
  if (known && isIdleAsleep(known) && !known.task) {
    const woke = await app.wakeIdleSession(known.session_id);
    return { status: 200, session: woke };
  }
  if (known?.task) throw new HttpError(409, { error: `${who}: это сессия задачи ${known.task} — открой её с карточки` });
  if (known && isLiveState(known.state) && !app.sessions.isOwned(known.session_id))
    throw new HttpError(409, { error: `${who}: этот чат открыт в другом окне — продолжи его там или закрой то окно` });
  const drivenWas = known ?? readSession(root, id);
  const driver = driverFor(app, agentOf(drivenWas), who);
  if (driver && drivenWas) {
    // a past chat of a driven agent (T-229, T-249): its conversation, gone on with in a new pty
    const conversation = driver.conversation(drivenWas);
    if (!conversation) throw new HttpError(404, { error: `${who}: чат не найден — у ${AGENT_WHO[driver.agent]} нет его разговора` });
    const now = nowIso();
    const info: SessionInfo = { session_id: id, task: null, chat: true, state: 'starting', started: drivenWas.started || now, updated: now, cwd: root, cols: clampDim(req.cols, DEFAULT_COLS), rows: clampDim(req.rows, DEFAULT_ROWS), worktree: false };
    if (known?.chat_title) info.chat_title = known.chat_title;
    // what tells the chat had a word (its last answer): a continuation that gets none keeps it among the past chats
    if (drivenWas.last_message) info.last_message = drivenWas.last_message;
    if (drivenWas.last_ask) info.last_ask = drivenWas.last_ask;
    const style = keptStyle(drivenWas);
    if (style) info.answer_style = style;
    const spawned = await driver.spawn(app, root, info, { conversation, was: drivenWas }, who);
    if (!spawned) throw new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
    app.publish(info);
    app.log(`${CHAT_REF} ${id}: продолжен (${AGENT_LABEL[driver.agent]})`);
    return { status: 201, session: info };
  }
  if (!fs.existsSync(journalFile(root, id))) throw new HttpError(404, { error: `${who}: чат не найден — у Claude Code нет его журнала в папке проекта` });
  const cols = clampDim(req.cols, DEFAULT_COLS);
  const rows = clampDim(req.rows, DEFAULT_ROWS);
  const now = nowIso();
  const started = known?.started ?? readSession(root, id)?.started ?? now;
  const info: SessionInfo = { session_id: id, task: null, chat: true, state: 'starting', started, updated: now, cwd: root, cols, rows, worktree: false };
  const title = known?.chat_title || app.chatTitles.cached(journalFile(root, id));
  if (title) info.chat_title = title;
  const was = owner ?? readSession(root, id);
  const look = profileLaunch(app, info, was, who);
  const style = keptStyle(was);
  if (style) info.answer_style = style;
  await spawnPty(
    app,
    root,
    info,
    [...claudeResumeArgs(id, boardSessionSettings(app.port, style, process.env, app.settingsFile)), ...look.args],
    who,
    look.env,
    true,
    { preserveOnCancel: true },
  );
  // Claude Code shows the conversation and waits at its prompt: its SessionStart is no work begun
  app.markIdleChat(id);
  app.publish(info);
  app.log(`${CHAT_REF} ${id}: продолжен`);
  return { status: 201, session: info };
}

/**
 * The flags of a launch on a model profile (T-081): its model, its prompt file appended to Claude Code's system prompt
 * (a file: the Windows command line holds 32 767 characters), and for a conversation whose profile changed after its
 * first request `--system-prompt-snapshot off` — Claude Code records the system prompt on that request and sends the
 * record on every later one and every resume, whatever the flags (checked on 2.1.312: a new prompt file on `--resume`
 * reached the model only with `off`). No profile — `model` (Claude Code's own when absent); a profile with an empty
 * prompt, or its file gone, — its model only.
 */
export function profileArgs(settingsFile: string, p: ModelProfile | null, fresh: boolean, model?: string): string[] {
  const out: string[] = [];
  const file = p ? profileFile(profilesDir(settingsFile), p.id) : '';
  if (p) out.push('--model', p.model);
  else if (model) out.push('--model', model);
  if (p && profileUsesBackgroundPrompt(p) && fs.existsSync(file)) out.push('--append-system-prompt-file', file);
  if (fresh) out.push('--system-prompt-snapshot', 'off');
  return out;
}


const NO_PROFILE: { args: string[]; env: ProfileEnv | null } = { args: [], env: null };

/** The environment of a launch on `p`, or why the session cannot go to its provider («что не так → что сделать»). */
export function profileEnv(
  app: App,
  p: ModelProfile | null,
  session: string,
  opts?: { strictEffort?: boolean },
): ProfileEnv | { problem: string } | null {
  if (!p) return null;
  const launch = app.providers.launchFor(p, session, opts);
  if (launch) return launch;
  return p.level && isEffortLevel(p.level) ? { env: { CLAUDE_CODE_EFFORT_LEVEL: p.level }, unset: [] } : null;
}

/**
 * A conversation gone on with gets the profile its session had (`was`: the terminal's in memory, else its file), as
 * `info`, as flags and as the environment. A profile removed from the settings meanwhile, or one whose provider cannot
 * take the session now (removed, no key, another format) — the conversation goes on without it, the log and a notice say so.
 */
function profileLaunch(app: App, info: SessionInfo, was: Pick<SessionInfo, 'profile' | 'prompt_fresh'> | null | undefined, who: string): { args: string[]; env: ProfileEnv | null } {
  const fresh = was?.prompt_fresh === true;
  const found = was?.profile ? app.providers.findProfile(was.profile) : null;
  let p = found && profileAgent(found) === 'claude' ? found : null;
  if (was?.profile && !p) app.log(`${who}: профиля сессии больше нет в настройках — разговор продолжается без него`);
  let env = profileEnv(app, p, info.session_id);
  if (env && 'problem' in env) {
    app.log(`${who}: профиль «${p?.name}» не запустить — ${env.problem}; разговор продолжается без него`);
    app.toast('warn', `${who}: разговор продолжается без профиля «${p?.name}» — ${env.problem}`);
    p = null;
    env = null;
  }
  if (p) info.profile = p.id;
  if (fresh) info.prompt_fresh = true;
  return { args: profileArgs(app.settingsFile, p, fresh), env };
}

/**
 * A new conversation (a task's first one, a new chat) on the board's default (T-211, `BoardSettings.chat_profile`): a
 * profile or a provider's model, as if picked in the chat's menu — its flags, its environment, `info.profile`, so the
 * conversation gone on with keeps it (`profileLaunch`). One gone from the settings, or whose provider cannot take the
 * session now — Claude Code's own model; the log and a notice say why. A plain model of the default is no flag: it
 * rides in the environment of every launch without a profile (`chatModelEnv`, `spawnPty`).
 */
function defaultLaunch(app: App, info: SessionInfo, who: string): { args: string[]; env: ProfileEnv | null } {
  const id = readSettings(app.settingsFile).chat_profile;
  if (!id) return NO_PROFILE;
  const found = app.providers.findProfile(id);
  const p = found && profileAgent(found) === 'claude' ? found : null;
  const env = p ? profileEnv(app, p, info.session_id) : { problem: 'её больше нет в настройках → выбери другую в настройках доски, «Агенты и модели»' };
  if (!p || (env && 'problem' in env)) {
    const why = env && 'problem' in env ? env.problem : '';
    app.log(`${who}: модель сессий «${p?.name ?? id}» не запустить — ${why}; сессия идёт на модели Claude Code`);
    app.toast('warn', `${who}: модель сессий «${p?.name ?? id}» не запустить — ${why}`);
    return NO_PROFILE;
  }
  info.profile = p.id;
  return { args: profileArgs(app.settingsFile, p, false), env: env as ProfileEnv | null };
}

/** Why a launch setting (`what`: «профиль», «стиль») of a session is not changed in `state`: what to do first. */
function launchBusyText(state: SessionState, what: string): string | undefined {
  switch (state) {
    case 'starting':
      return 'Claude Code ещё запускается → подожди пару секунд';
    case 'running':
      return `Claude работает → дождись ответа или останови его, потом меняй ${what}`;
    case 'background':
      return 'Claude ждёт фоновую работу, перезапуск её оборвёт → дождись ответа или останови его';
    case 'needs_input':
      return `Claude ждёт ответа → ответь, потом меняй ${what}`;
    default:
      return undefined;
  }
}

/**
 * Why the profile (or the style of answers, T-223: `what`) of `info` is not changed now; undefined — it is. A Claude
 * Code that starts with nothing to lose (a new chat, no word sent yet: `App.startingWith`) is replaced at once (T-152)
 * — the person picks the model before it is up; one that holds a message of the chat would lose it.
 */
function launchBusy(app: App, info: SessionInfo, what = 'профиль'): string | undefined {
  if (info.state !== 'starting') return launchBusyText(info.state, what);
  const holds = app.startingWith(info.session_id);
  return holds === 'nothing' ? undefined : holds === 'message' ? `сообщение уже ушло в Claude Code → меняй ${what}, когда Claude ответит` : launchBusyText('starting', what);
}

/**
 * The chat's model menu chose a profile (T-081, `SessionProfileRequest`): the conversation goes on in a new Claude Code
 * with the profile's flags — a system prompt is set only at launch. The terminal stays the session's (the same pty id,
 * the same tab, the same chat); Claude Code goes on with the conversation the terminal is in now (after /clear — its new
 * id). Taken only while Claude waits for the person: a restart would cut a turn or background work short — or while a
 * new chat's Claude Code starts and holds no word yet (T-152): then a plain model too goes by a launch of its own, as
 * `/model` would save it as Claude Code's default for every new session (2.1.316: «saved as your default»).
 */
export async function switchProfile(app: App, id: string, body: Record<string, unknown>): Promise<SessionInfo> {
  const want = body.profile;
  if (want !== null && (typeof want !== 'string' || !PROFILE_ID_RE.test(want))) throw new HttpError(400, { error: 'profile — номер профиля строкой или null' });
  if (body.model !== undefined && !isModelValue(body.model)) throw new HttpError(400, { error: 'model — имя модели Claude Code одним словом' });
  const model = typeof body.model === 'string' ? body.model : undefined;
  const info = app.sessions.get(id);
  if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
  const sid = info.session_id;
  const root = app.sessions.rootOf(sid) ?? app.requireRoot();
  const who = app.projectRef(root, info.task ? taskRef(info.task, app.sessionTask(info)?.title) : CHAT_REF);
  const agent = agentOf(info);
  if (!AGENT_CAPS[agent].profiles) {
    const name = AGENT_LABEL[agent];
    throw new HttpError(409, { error: `${who}: сессия на ${name} — её модель меняется в меню моделей ${name} над полем ввода` });
  }
  if (agent === 'codex') {
    return app.setSessionCodex(sid, { profile: want, ...(model !== undefined ? { model } : want === null ? { model: null } : {}) });
  }
  if (agent === 'antigravity') {
    return app.setSessionAgy(sid, { profile: want, ...(model !== undefined ? { model } : want === null ? { model: null } : {}) });
  }
  if (!app.sessions.isOwned(sid) || !app.pty.isLive(sid)) throw new HttpError(409, { error: `${who}: сессия закрыта или открыта не доской — профиль меняется у живой сессии доски` });
  const busy = launchBusy(app, info);
  if (busy) throw new HttpError(409, { error: `${who}: ${busy}` });
  const p = want ? app.providers.findProfile(want) : null;
  if (want && !p) throw new HttpError(404, { error: 'профиля нет — его удалили в настройках (или модель убрали у провайдера)' });
  if (p && profileAgent(p) !== 'claude') throw new HttpError(400, { error: `профиль «${p.name}» — для ${AGENT_LABEL[profileAgent(p)]} → выбери профиль Claude Code` });
  const conv = app.conversationOf(sid);
  // no message yet: Claude Code writes the journal with the first one, and `--resume` of a conversation it has none of
  // exits at once (a chat opened empty, a profile chosen before the first word) — the same id starts it anew
  const begun = fs.existsSync(journalFile(info.cwd, conv));
  // nothing to change: the same profile, or none to leave — a plain model goes by `/model` in the session itself, except
  // in a conversation with no word yet (T-152): there a launch with `--model` loses nothing and leaves Claude Code's
  // default as it was
  const blank = !begun && !app.chatHolds(sid);
  if ((info.profile ?? null) === (want ?? null) && !(model && blank)) return info;
  const env = profileEnv(app, p ?? null, sid);
  if (env && 'problem' in env) throw new HttpError(409, { error: `${who}: ${env.problem}` });
  const settings = boardSessionSettings(app.port, info.answer_style, process.env, app.settingsFile);
  const args = [...(begun ? claudeResumeArgs(conv, settings) : ['--session-id', conv, '--settings', settings]), ...profileArgs(app.settingsFile, p ?? null, begun, model)];
  await app.restartPty(sid, async () => {
    if (p) info.profile = p.id;
    else delete info.profile;
    if (begun) info.prompt_fresh = true;
    info.state = 'starting';
    info.updated = nowIso();
    delete info.pid;
    await spawnPty(app, root, info, args, who, env, true, { existing: true });
    // an exit before its SessionStart: Claude Code could not go on with it — the tab says so, «Продолжить» tries again
    app.noteResuming(sid);
    app.markIdleChat(sid);
    app.publish(info);
    app.log(`${who}: разговор ${conv} продолжается ${p ? `с профилем «${p.name}» (${p.model}${p.provider ? `, провайдер ${app.providers.list().providers.find((x) => x.id === p.provider)?.name ?? p.provider}` : ''})` : `без профиля${model ? ` на ${model}` : ''}`}`);
  });
  return info;
}

/**
 * The chat's buttons chose a style of answers (T-223, `SessionStyleRequest`): the conversation goes on in a new Claude
 * Code with the style's output style — it is a part of the system prompt, set only at launch. As a change of profile
 * (`switchProfile`): the same pty, the same tab, the same conversation (after /clear — its new id), its profile kept;
 * a conversation with a first request gets `prompt_fresh` (`--system-prompt-snapshot off` on every launch), else
 * Claude Code would send the system prompt it recorded with the old style. Taken only while Claude waits for the person
 * or a new chat starts with no word yet; the same style again — nothing to do.
 */
export async function switchStyle(app: App, id: string, body: Record<string, unknown>): Promise<SessionInfo> {
  const want = body.style;
  if (!isAnswerStyle(want)) throw new HttpError(400, { error: `style — один из стилей: ${ANSWER_STYLES.join(', ')}` });
  const info = app.sessions.get(id);
  if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
  const sid = info.session_id;
  const root = app.sessions.rootOf(sid) ?? app.requireRoot();
  const who = app.projectRef(root, info.task ? taskRef(info.task, app.sessionTask(info)?.title) : CHAT_REF);
  if (!app.sessions.isOwned(sid) || !app.pty.isLive(sid)) throw new HttpError(409, { error: `${who}: сессия закрыта или открыта не доской — стиль меняется у живой сессии доски` });
  if (info.answer_style === want) return info;
  const driver = driverFor(app, agentOf(info), who);
  if (driver) {
    // a driven agent takes the new instructions itself (Codex: between turns, no restart — T-229; `AGENT_CAPS.style_live`)
    const name = AGENT_LABEL[driver.agent];
    if (!driver.ready(sid)) throw new HttpError(409, { error: `${who}: ${AGENT_WHO[driver.agent]} ещё запускается → подожди пару секунд` });
    try {
      await driver.restyle(sid, want);
    } catch (e) {
      if (driver.agent !== 'antigravity') throw e;
      throw new HttpError(409, { error: `${who}: стиль не передан в Antigravity — ${(e as Error).message}` });
    }
    info.answer_style = want;
    app.persistSession(info);
    app.publish(info);
    app.log(`${who}: разговор ${name} продолжается в стиле «${ANSWER_STYLE_LABEL[want]}»`);
    return info;
  }
  const busy = launchBusy(app, info, 'стиль');
  if (busy) throw new HttpError(409, { error: `${who}: ${busy}` });
  const p = info.profile ? app.providers.findProfile(info.profile) : null;
  const env = profileEnv(app, p ?? null, sid);
  if (env && 'problem' in env) throw new HttpError(409, { error: `${who}: ${env.problem}` });
  const conv = app.conversationOf(sid);
  // no message yet: no journal for `--resume` to go on with — the same id starts anew, as a change of profile does
  const begun = fs.existsSync(journalFile(info.cwd, conv));
  const settings = boardSessionSettings(app.port, want, process.env, app.settingsFile);
  const args = [...(begun ? claudeResumeArgs(conv, settings) : ['--session-id', conv, '--settings', settings]), ...profileArgs(app.settingsFile, p ?? null, begun || info.prompt_fresh === true)];
  await app.restartPty(sid, async () => {
    info.answer_style = want;
    // its profile gone from the settings meanwhile: the conversation goes on without it, as when it is gone on with
    if (!p) delete info.profile;
    if (begun) info.prompt_fresh = true;
    info.state = 'starting';
    info.updated = nowIso();
    delete info.pid;
    await spawnPty(app, root, info, args, who, env, true, { existing: true });
    // an exit before its SessionStart: Claude Code could not go on with it — the tab says so, «Продолжить» tries again
    app.noteResuming(sid);
    app.markIdleChat(sid);
    app.publish(info);
    app.log(`${who}: разговор ${conv} продолжается в стиле «${ANSWER_STYLE_LABEL[want]}»`);
  }, 'стиль ответов не сменён');
  return info;
}

/**
 * The conversation of the live session `id` goes on in a new Claude Code with the same profile (T-212, a rewind of the
 * chat): the old one closes, `prepare` runs once it has exited (it writes into the journal what the new one is to load
 * — no Claude Code holds the file then), and `claude --resume` starts on the same pty id — the same tab, the same chat,
 * no «закончилась». A failed `prepare` still starts Claude Code with the conversation as it was, and then rejects.
 * The caller makes sure Claude waits for the person: a restart cuts a turn and background work short.
 */
export async function relaunchSession(
  app: App,
  id: string,
  prepare: (conv: string, signal: AbortSignal) => Promise<void>,
  what: string,
): Promise<void> {
  const info = app.sessions.get(id);
  if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
  const sid = info.session_id;
  const root = app.sessions.rootOf(sid) ?? app.requireRoot();
  const who = app.projectRef(root, info.task ? taskRef(info.task, app.sessionTask(info)?.title) : CHAT_REF);
  if (!app.sessions.isOwned(sid) || !app.pty.isLive(sid)) throw new HttpError(409, { error: `${who}: Claude Code этой сессии запущен не доской — откати в его терминале (Esc Esc)` });
  const conv = app.conversationOf(sid);
  if (!fs.existsSync(journalFile(info.cwd, conv))) throw new HttpError(409, { error: `${who}: у разговора ещё нет журнала — откатывать нечего` });
  const look = profileLaunch(app, info, info, who);
  const args = [...claudeResumeArgs(conv, boardSessionSettings(app.port, info.answer_style, process.env, app.settingsFile)), ...look.args];
  await app.restartPty(
    sid,
    async () => {
      info.state = 'starting';
      info.updated = nowIso();
      delete info.pid;
      await spawnPty(app, root, info, args, who, look.env, true, { existing: true });
      app.noteResuming(sid);
      app.markIdleChat(sid);
      app.publish(info);
    },
    what,
    (signal) => prepare(conv, signal),
  );
}

/** How long Claude waits for the person before a move that waited for it goes (T-205): Claude Code takes a message
 *  queued during its turn right after Stop — the new turn puts the move off again. */
export const MOVE_SETTLE_MS = 1_500;

/**
 * The live chat `info` holds something a new Claude Code would lose (T-200, T-205): Claude works, asks, waits for the
 * background work, a message of the chat is on its way or sits in the input of a starting one, its Claude Code is being
 * replaced already. false — it waits for the person, or a new chat starts with no word yet: it goes over now.
 */
function moveHolds(app: App, info: SessionInfo): boolean {
  const sid = info.session_id;
  if (app.restarting(sid) || app.input.busy(sid)) return true;
  if (info.state === 'waiting' || info.state === 'limit') return false;
  return info.state !== 'starting' || app.startingWith(sid) !== 'nothing';
}

/** One file or folder to another place: a rename, else (another disk, a file held a moment) a copy and a removal. */
function moveEntry(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw e;
    fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/**
 * The journal of a conversation to another folder's journals (T-200): `<id>.jsonl` — what `--resume` goes on with —
 * and its folder beside it (its subagents' journals, long results of tools). A failure of the journal itself throws
 * and leaves it where it was; of the folder — a line in the log: the conversation goes on without it.
 */
export function moveJournal(app: Pick<App, 'log'>, from: string, to: string): void {
  if (samePath(from, to)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(from)) moveEntry(from, to);
  const dir = from.replace(/\.jsonl$/i, '');
  const dest = to.replace(/\.jsonl$/i, '');
  try {
    if (dir !== from && fs.existsSync(dir) && fs.statSync(dir).isDirectory() && !fs.existsSync(dest)) moveEntry(dir, dest);
  } catch (e) {
    app.log(`журнал ${path.basename(from)}: папка агентов не перенесена — ${(e as Error).message}`);
  }
}

/** The session file of `id` in the project it left: the new one is written where the chat is now. */
function dropSessionFile(app: App, root: string, id: string): void {
  try {
    fs.rmSync(sessionPath(root, id), { force: true });
  } catch (e) {
    app.log(`сессия ${id}: прежний файл сессии не удалён — ${(e as Error).message}`);
  }
}

/** The journal of the conversation `conv` a session goes on with: the one its chat follows when it is that one and there, else where Claude Code keeps it in the session's folder. */
function resumedJournal(app: App, info: SessionInfo, conv: string): string {
  const followed = app.chat.transcriptOf(info.session_id);
  if (followed && path.basename(followed, '.jsonl').toLowerCase() === conv.toLowerCase() && fs.existsSync(followed)) return followed;
  return journalFile(info.cwd, conv, { ...process.env, ...app.accounts?.envForSync('claude', info.account_id) });
}

/** The journal the terminal of `sid` writes now, and where it goes in `to`'s folder. */
function journalsOf(app: App, info: SessionInfo, from: string, to: string): { conv: string; src: string; dst: string } {
  const conv = app.conversationOf(info.session_id);
  const env = { ...process.env, ...app.accounts?.envForSync('claude', info.account_id) };
  return { conv, src: app.chat.transcriptOf(info.session_id) ?? journalFile(info.cwd || from, conv, env), dst: journalFile(to, conv, env) };
}

/** `SessionInfo.move` of a chat going to `to`: the place as the board names it (T-205). */
function moveMark(app: App, to: string): NonNullable<SessionInfo['move']> {
  return app.sessions.isLoose(to) ? { to: null, name: LOOSE_REF } : { to, name: app.projects.name(to) };
}

/** «перенесён — в проект X» / «без проекта» in the server's log. */
function logMoved(app: App, who: string, to: string): void {
  app.log(`${who}: перенесён — ${app.sessions.isLoose(to) ? 'без проекта' : `в проект ${path.basename(to)}`}`);
}

/**
 * A chat without a task goes into the project `body.to` or out of every project (`to: null`, T-200, `MoveChatRequest`).
 * Claude Code keys a journal by the folder it runs in; `--resume` from another folder finds it under the old key and
 * writes on there (checked on 2.1.319) — then the project would not see the chat. So the journal of the terminal's
 * conversation moves to the new folder's key first, and a live chat's Claude Code starts anew there with `--resume`:
 * the same id, the same tab, the same chat; one with no word yet starts anew under its id. Its session file moves too.
 * An ended chat only moves: «Продолжить» goes on with it in the new folder.
 * The answer never waits for Claude Code (T-205): a live chat that waits is the new place's at once and its Claude Code
 * goes over in the background (`moveLive`); one that holds something a restart would lose (`moveHolds`: Claude works,
 * asks, a message on its way) is marked `move` — the board shows it there at once — and goes over once Claude waits
 * (`App.pokeMove` → `goMove`). Dropped back on its own place — the waiting move is called off.
 */
interface MoveOrderPlan {
  fromKey: string;
  toKey: string;
  alsoFromKey?: string;
  index?: number;
  order?: string[];
}

export async function moveChat(app: App, id: string, body: Record<string, unknown>): Promise<SessionInfo> {
  const want = body.to;
  if (want !== null && (typeof want !== 'string' || !want.trim())) throw new HttpError(400, { error: 'to — путь к папке проекта строкой или null (без проекта)' });
  const pos = parseMovePosition(body);
  if (typeof pos === 'string') throw new HttpError(400, { error: pos });
  const info = app.sessions.get(id);
  const from = info ? app.sessions.rootOf(info.session_id) : undefined;
  if (!info || !from) throw new HttpError(404, { error: 'чат не найден — возможно, его уже закрыли' });
  const sid = info.session_id;
  const who = app.projectRef(from, CHAT_REF);
  if (info.task) throw new HttpError(409, { error: `${app.projectRef(from, taskRef(info.task, app.sessionTask(info)?.title))}: это сессия задачи — переносятся только чаты без задачи` });
  const to = want === null ? app.ensureLoose() : app.projectOf(want);
  const fromKey = app.sessionOrderGroupKey(from);
  const toKey = app.sessionOrderGroupKey(to);
  const prevMoveKey = info.move ? app.sessionOrderGroupKey(info.move.to) : undefined;
  if (sameRoot(from, to)) {
    // back on its own place: the move that waited for Claude is called off (and order restored / repositioned)
    if (info.move) {
      delete info.move;
      app.moveSessionOrder(sid, prevMoveKey ?? fromKey, fromKey, { ...pos, existingTo: app.sessionOrderExisting(from) });
      app.persistSession(info);
      app.publish(info);
      app.broadcastState();
    } else if (pos.index !== undefined || pos.order !== undefined) {
      const order = app.moveSessionOrder(sid, fromKey, fromKey, { ...pos, existingTo: app.sessionOrderExisting(from) });
      if (order) app.broadcast({ type: 'session-order', order });
    }
    return info;
  }
  const live = isLiveState(info.state);
  if (live && (!app.sessions.isOwned(sid) || !app.pty.isLive(sid))) throw new HttpError(409, { error: `${who}: чат открыт не доской — переносится чат, который запустила доска` });
  const { src, dst } = journalsOf(app, info, from, to);
  if (!samePath(src, dst) && fs.existsSync(src) && fs.existsSync(dst))
    throw new HttpError(409, { error: `${who}: в новом месте уже есть журнал этого разговора (${dst}) → убери его, потом переноси чат` });
  const orderPlan: MoveOrderPlan = { fromKey, toKey, ...(prevMoveKey ? { alsoFromKey: prevMoveKey } : {}), ...pos };
  if (!live) {
    try {
      moveEnded(app, info, to, orderPlan);
    } catch (e) {
      throw new HttpError(500, { error: `${who}: чат не перенесён — журнал Claude Code не переложен (${(e as Error).message})` });
    }
    return info;
  }
  if (moveHolds(app, info)) {
    info.move = moveMark(app, to);
    app.moveSessionOrder(sid, fromKey, toKey, { alsoFromKey: prevMoveKey, ...pos, existingTo: app.sessionOrderExisting(to) });
    app.persistSession(info);
    app.publish(info);
    app.broadcastState();
    app.log(`${who}: перенесётся ${app.sessions.isLoose(to) ? 'без проекта' : `в проект ${path.basename(to)}`}, когда чат будет ждать`);
    app.pokeMove(sid);
    return info;
  }
  moveLive(app, info, to, orderPlan);
  return info;
}

/** An ended chat (or one whose move waited and it ended meanwhile): its journal and its file go to `to`; throws when the journal stays. */
function moveEnded(app: App, info: SessionInfo, to: string, orderPlan?: MoveOrderPlan): void {
  const sid = info.session_id;
  const from = app.sessions.rootOf(sid);
  if (!from) return;
  const driver = app.agents.of(info);
  if (driver) {
    // a chat of a driven agent (T-229, T-249): the agent keeps the conversation itself — only its file moves; «Продолжить» goes on in the new folder
    delete info.move;
    app.sessions.moveTo(sid, to);
    dropSessionFile(app, from, sid);
    app.persistSession(info);
    app.chatMoved(sid, to, driver.chatFile(sid), false);
    if (orderPlan) app.moveSessionOrder(sid, orderPlan.fromKey, orderPlan.toKey, { alsoFromKey: orderPlan.alsoFromKey, index: orderPlan.index, order: orderPlan.order, existingTo: app.sessionOrderExisting(to) });
    logMoved(app, app.projectRef(from, CHAT_REF), to);
    app.broadcastState();
    return;
  }
  const { src, dst } = journalsOf(app, info, from, to);
  moveJournal(app, src, dst);
  delete info.move;
  app.sessions.moveTo(sid, to);
  dropSessionFile(app, from, sid);
  app.persistSession(info);
  app.chatMoved(sid, to, dst, false);
  if (orderPlan) app.moveSessionOrder(sid, orderPlan.fromKey, orderPlan.toKey, { alsoFromKey: orderPlan.alsoFromKey, index: orderPlan.index, order: orderPlan.order, existingTo: app.sessionOrderExisting(to) });
  logMoved(app, app.projectRef(from, CHAT_REF), to);
  app.broadcastState();
}

/**
 * A live chat that waits goes to `to` (T-205): the board's at once — its row stands there, its file is written there,
 * a message sent now waits for the new Claude Code (`App.sendChat` waits for the restart) — and its Claude Code goes
 * over in the background: the old one closes, the journal moves, the new one starts in the new folder. The journal
 * that cannot be moved, or an old Claude Code that does not close, leaves the chat where it was: a notice says why.
 */
function moveLive(app: App, info: SessionInfo, to: string, orderPlan?: MoveOrderPlan): void {
  const sid = info.session_id;
  const from = app.sessions.rootOf(sid);
  if (!from) return;
  const who = app.projectRef(from, CHAT_REF);
  const driver = app.agents.of(info);
  if (driver) {
    moveLiveDriven(app, driver, info, from, to, who, orderPlan);
    return;
  }
  const { conv, src, dst } = journalsOf(app, info, from, to);
  delete info.move;
  app.sessions.moveTo(sid, to);
  dropSessionFile(app, from, sid);
  app.persistSession(info);
  if (orderPlan) app.moveSessionOrder(sid, orderPlan.fromKey, orderPlan.toKey, { alsoFromKey: orderPlan.alsoFromKey, index: orderPlan.index, order: orderPlan.order, existingTo: app.sessionOrderExisting(to) });
  app.broadcastState();
  const there = app.projectRef(to, CHAT_REF);
  const settings = boardSessionSettings(app.port, info.answer_style, process.env, app.settingsFile);
  let ran = false;
  void app
    .restartPty(
      sid,
      async () => {
        ran = true;
        let failed: Error | null = null;
        try {
          moveJournal(app, src, dst);
        } catch (e) {
          failed = e as Error;
        }
        // the journal stayed: the chat goes on where it was; else the file the old Claude Code's last hooks may have
        // written in its folder goes too
        if (failed) {
          app.sessions.moveTo(sid, from);
          dropSessionFile(app, to, sid);
          app.moveSessionOrder(sid, app.sessionOrderGroupKey(to), app.sessionOrderGroupKey(from), { existingTo: app.sessionOrderExisting(from) });
        } else dropSessionFile(app, from, sid);
        const file = failed ? src : dst;
        const begun = fs.existsSync(file);
        const look = profileLaunch(app, info, info, failed ? who : there);
        const args = [...(begun ? claudeResumeArgs(conv, settings) : ['--session-id', conv, '--settings', settings]), ...look.args];
        info.state = 'starting';
        info.updated = nowIso();
        delete info.pid;
        await spawnPty(app, failed ? from : to, info, args, failed ? who : there, look.env, true, { existing: true });
        app.chatMoved(sid, info.cwd, file, true);
        // an exit before its SessionStart: Claude Code could not go on with it — the tab says so, «Продолжить» tries again
        if (begun) app.noteResuming(sid);
        app.markIdleChat(sid);
        app.publish(info);
        if (failed) {
          app.toast('error', `${who}: чат не перенесён — журнал Claude Code не переложен (${failed.message}); чат продолжается на прежнем месте`);
          app.broadcastState();
        } else logMoved(app, who, to);
      },
      'чат не перенесён',
    )
    .catch((e: Error) => {
      const why = e.message;
      // the old Claude Code did not close: nothing moved on the disk, the chat is where it was
      if (!ran && app.sessions.get(sid) === info && sameRoot(app.sessions.rootOf(sid), to)) {
        app.sessions.moveTo(sid, from);
        dropSessionFile(app, to, sid);
        app.persistSession(info);
        app.moveSessionOrder(sid, app.sessionOrderGroupKey(to), app.sessionOrderGroupKey(from), { existingTo: app.sessionOrderExisting(from) });
        app.broadcastState();
      }
      if (!app.stopping && app.sessions.get(sid) === info) app.toast('error', `${who}: чат не перенесён — ${why}`);
    });
}

/**
 * A live chat of a driven agent goes to `to` (T-229 Codex, T-249): its pty closes and opens again in the new folder on
 * the same conversation — Codex's app-server takes the thread up with the new folder (`thread/resume` with `cwd`): the
 * agent keeps no journal per folder, nothing moves on the disk but the session's file. An old pty that does not close
 * leaves the chat where it was.
 */
function moveLiveDriven(app: App, driver: AgentDriver, info: SessionInfo, from: string, to: string, who: string, orderPlan?: MoveOrderPlan): void {
  const name = AGENT_LABEL[driver.agent];
  const sid = info.session_id;
  delete info.move;
  app.sessions.moveTo(sid, to);
  dropSessionFile(app, from, sid);
  app.persistSession(info);
  if (orderPlan) app.moveSessionOrder(sid, orderPlan.fromKey, orderPlan.toKey, { alsoFromKey: orderPlan.alsoFromKey, index: orderPlan.index, order: orderPlan.order, existingTo: app.sessionOrderExisting(to) });
  app.broadcastState();
  const there = app.projectRef(to, CHAT_REF);
  let ran = false;
  void app
    .restartPty(
      sid,
      async () => {
        if (app.stopping) return;
        ran = true;
        dropSessionFile(app, from, sid);
        info.state = 'starting';
        info.updated = nowIso();
        delete info.pid;
        try {
          const spawned = await driver.spawn(
            app,
            to,
            info,
            { conversation: driver.conversation(info), was: info, gone: () => app.stopping || app.sessions.get(sid) !== info },
            there,
          );
          if (!spawned || app.stopping || app.sessions.get(sid) !== info) return;
          app.chatMoved(sid, info.cwd, driver.chatFile(sid), true);
          app.publish(info);
          logMoved(app, who, to);
        } catch (e: unknown) {
          if (app.stopping || app.sessions.get(sid) !== info) return;
          const why = (e as Error).message;
          app.sessions.markSpawnError(sid, `${name} не запустился: ${why}`);
          app.persistSession(info);
          app.publish(info);
          app.toast('error', `${who}: чат перенесён, но ${name} не запустился — ${why}; «Продолжить» откроет его снова`);
        }
      },
      'чат не перенесён',
    )
    .catch((e: Error) => {
      if (!ran && app.sessions.get(sid) === info && sameRoot(app.sessions.rootOf(sid), to)) {
        app.sessions.moveTo(sid, from);
        dropSessionFile(app, to, sid);
        app.persistSession(info);
        app.moveSessionOrder(sid, app.sessionOrderGroupKey(to), app.sessionOrderGroupKey(from), { existingTo: app.sessionOrderExisting(from) });
        app.broadcastState();
      }
      if (!app.stopping && app.sessions.get(sid) === info) app.toast('error', `${who}: чат не перенесён — ${e.message}`);
    });
}

/**
 * The move that waited (`SessionInfo.move`, T-205) goes now, if nothing holds it any more: the chat ended — it only
 * moves; Claude waits and the chat holds nothing a restart would lose — it goes over as a waiting one. Called by
 * `App.pokeMove` once Claude has waited for MOVE_SETTLE_MS (Claude Code takes a message queued during its turn right
 * after Stop). A project gone meanwhile, a journal already there or one that cannot be moved — the move is called off,
 * a notice says why.
 */
export function goMove(app: App, id: string): void {
  const info = app.sessions.get(id);
  const mark = info?.move;
  if (!info || !mark) return;
  const sid = info.session_id;
  const from = app.sessions.rootOf(sid);
  if (!from) return;
  const who = app.projectRef(from, CHAT_REF);
  const off = (why: string): void => {
    const markKey = app.sessionOrderGroupKey(mark.to);
    const fromKey = app.sessionOrderGroupKey(from);
    delete info.move;
    if (markKey !== fromKey) app.moveSessionOrder(sid, markKey, fromKey, { existingTo: app.sessionOrderExisting(from) });
    app.persistSession(info);
    app.publish(info);
    app.broadcastState();
    app.toast('error', `${who}: чат не перенесён — ${why}`);
  };
  let to: string;
  try {
    to = mark.to === null ? app.ensureLoose() : app.projectOf(mark.to);
  } catch (e) {
    off((e as Error).message);
    return;
  }
  if (sameRoot(from, to)) {
    delete info.move;
    app.persistSession(info);
    app.publish(info);
    return;
  }
  const { src, dst } = journalsOf(app, info, from, to);
  if (!samePath(src, dst) && fs.existsSync(src) && fs.existsSync(dst)) return off(`в новом месте уже есть журнал этого разговора (${dst}) → убери его, потом переноси чат`);
  if (!isLiveState(info.state)) {
    try {
      moveEnded(app, info, to);
    } catch (e) {
      off(`журнал Claude Code не переложен (${(e as Error).message})`);
    }
    return;
  }
  if (!app.sessions.isOwned(sid) || !app.pty.isLive(sid)) return off('чат открыт не доской');
  if (moveHolds(app, info)) return;
  moveLive(app, info, to);
}

/**
 * Registers `info` as a pty-owned session of `root`, spawns its pty in `info.cwd` and writes its session file.
 * A failed spawn leaves the session crashed (file, clients, toast) and throws 500 «<who>: Claude Code не запустился — …».
 * `prof` — the environment of its profile (`profileEnv`): a provider's variables go over the server's, its key command
 * into `--settings`. `chat` false — its chat is open already.
 */
export async function spawnPty(
  app: App,
  root: string,
  info: SessionInfo,
  claudeArgs: string[],
  who: string,
  prof: ProfileEnv | null = null,
  chat = true,
  opts: {
    extraEnv?: Record<string, string>;
    silent?: boolean;
    skipDefaultModel?: boolean;
    skipDefaultEffort?: boolean;
    readOnly?: boolean;
    accessLevel?: SubagentAccessLevel;
    existing?: boolean;
    persistOnCancel?: boolean;
    preserveOnCancel?: boolean;
    gone?: () => boolean;
  } = {},
): Promise<void> {
  const id = info.session_id;
  const wasRegistered = app.sessions.get(id) === info;
  const parentGone = (): boolean => {
    if (!info.parent_session) return false;
    const pOwner = app.sessions.resolve(info.parent_session);
    const p = app.sessions.get(pOwner);
    return !p || !isLiveState(p.state) || p.exit_code !== undefined;
  };
  const finishShutdownAbort = (): HttpError => {
    if (!opts.existing && !opts.preserveOnCancel) {
      const persist = opts.persistOnCancel === true;
      if (app.sessions.get(id) === info) {
        app.abortStarting(id, { reason: END_REASON_SHUTDOWN, persist });
      } else {
        const stoppedAt = nowIso();
        info.state = 'ended';
        info.ended = stoppedAt;
        info.end_reason = END_REASON_SHUTDOWN;
        info.updated = stoppedAt;
        if (persist) app.persistSession(info);
      }
    }
    return new HttpError(409, { error: `${who}: запуск сессии отменён — сервер QED останавливается` });
  };
  if (app.stopping) throw finishShutdownAbort();
  if (opts.existing && !wasRegistered) throw new HttpError(409, { error: `${who}: сессия закрыта во время перезапуска` });
  if (opts.gone?.() === true || parentGone()) throw new HttpError(409, { error: `${who}: родительская сессия уже закрыта` });
  // the effort chosen in the board's settings (a task session and a chat alike); read here, so a change applies to
  // the next session without a restart; the model chosen there — to a launch without a profile (T-211)
  const chosen = readSettings(app.settingsFile);
  const effort = {
    ...(opts.skipDefaultEffort ? {} : chatEffortEnv(chosen)),
    ...(info.profile || opts.skipDefaultModel ? {} : chatModelEnv(chosen)),
  };
  const subEnv: Record<string, string> = info.parent_session
    ? { QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: String(info.subagent_depth ?? 1) }
    : {};
  // a conversation gone on with: a rewind from the chat stays the last word over the old branch Claude Code stamped on exit (T-210)
  const resumed = claudeArgs.indexOf('--resume');
  if (resumed >= 0 && claudeArgs[resumed + 1]) {
    const file = resumedJournal(app, info, claudeArgs[resumed + 1]);
    if (keepRewindMark(file, (l) => app.log(l))) app.log(`сессия ${id}: откат из чата снова последний в журнале — Claude Code продолжит без стёртого`);
  }
  // Style/profile changes, wake-up and retries also come here. A restart cannot discard the child's launch policy.
  const storedAccess: SubagentAccessLevel = info.parent_session ? app.subagents.accessLevelOf(id) : 'full';
  const reqAccess: SubagentAccessLevel = opts.accessLevel ?? (opts.readOnly === true ? 'sandbox' : 'full');
  const accessLevel: SubagentAccessLevel = !info.parent_session
    ? 'full'
    : storedAccess === 'sandbox' || reqAccess === 'sandbox'
      ? 'sandbox'
      : storedAccess === 'read-only' || reqAccess === 'read-only'
        ? 'read-only'
        : 'full';
  const readOnly = accessLevel !== 'full';
  if (info.parent_session && readOnly) subEnv.QED_SUBAGENT_ACCESS = accessLevel;
  if (info.parent_session && (opts.readOnly === undefined || readOnly !== opts.readOnly || (opts.accessLevel !== undefined && accessLevel !== opts.accessLevel))) {
    const at = claudeArgs.indexOf('--settings');
    if (at < 0 || !claudeArgs[at + 1]) throw new HttpError(409, { error: 'Не удалось сохранить ограничения субагента → запусти новый разговор' });
    claudeArgs = [...claudeArgs];
    claudeArgs[at + 1] = subagentClaudeSettings(app.port, readOnly, process.env, app.settingsFile, false, info.answer_style, accessLevel);
    const mode = claudeArgs.indexOf('--permission-mode');
    if (mode === -1) claudeArgs.push('--permission-mode', 'default');
    else claudeArgs[mode + 1] = 'default';
  }
  if (readOnly) {
    if (claudeArgs.includes('--mcp-config')) throw new HttpError(409, { error: 'В режиме чтения подключать MCP нельзя → запусти отдельный разговор' });
    claudeArgs = ['--strict-mcp-config', ...claudeArgs];
  }
  // T-307, T-391: attach built-in QED MCP bridge before `--strict-mcp-config`/`--session-id`/`--resume` (variadic `--mcp-config` stops at the next `--` flag).
  // Child sessions always attach the local QED MCP bridge (under `--strict-mcp-config` in restricted mode so third-party MCPs remain isolated);
  // `mcp/server.ts` + `readonly-policy.ts` expose ONLY `reply_to_parent` in restricted mode and `reply_to_parent` + `attach_file` at max depth.
  const attachMcp =
    app.port > 0 &&
    !claudeArgs.includes('--mcp-config') &&
    ((!readOnly && (info.subagent_depth ?? 0) < SUBAGENT_DEPTH_MAX) || !!info.parent_session);
  const effectiveArgs = attachMcp ? ['--mcp-config', qedClaudeMcpConfig(app.port, id), ...claudeArgs] : claudeArgs;
  let launch: { file: string; args: string[] } | null = null;
  const cancelled = () =>
    app.stopping ||
    (!!info.parent_session && (app.subagents.shuttingDown || parentGone())) ||
    opts.gone?.() === true ||
    (wasRegistered && app.sessions.get(id) !== info) ||
    !isLiveState(info.state);
  try {
    let accountEnv: Record<string, string> = {};
    let accountKeyHelper: string | undefined;
    if (!prof?.keyHelper && app.accounts) {
      const acct = await app.accounts.resolveForLaunch('claude', {
        accountId: info.account_id ?? null,
        purpose: info.parent_session ? 'subagent' : info.task ? 'task' : 'chat',
      });
      if (acct.accountId) info.account_id = acct.accountId;
      accountEnv = acct.env;
      accountKeyHelper = acct.keyHelper;
    }
    const network = prof?.keyHelper ? undefined : await networkForLaunch(app.settingsFile, 'claude');
    if (cancelled()) throw new HttpError(409, { error: 'Сессия закрыта во время проверки подключения' });
    // the fullscreen renderer, whatever Claude Code's start check decided after the board killed young sessions (T-208)
    const env = sessionEnv(
      { ...process.env, ...accountEnv },
      { ...fullscreenEnv(process.env, info.cwd), ...sessionEnvFor(info.task, id, app.port, info.cwd), ...subEnv },
      effort,
      prof,
      network,
    );
    if (opts.extraEnv) Object.assign(env, opts.extraEnv);
    if (opts.skipDefaultEffort && !prof?.env.CLAUDE_CODE_EFFORT_LEVEL && !opts.extraEnv?.CLAUDE_CODE_EFFORT_LEVEL) {
      delete env.CLAUDE_CODE_EFFORT_LEVEL;
    }
    if (accountEnv.CLAUDE_CONFIG_DIR) {
      ensureClaudeTrust(info.cwd, env, (l) => app.log(l));
    }
    // what the session runs on, for its start hook (T-293): the roles on the same model are left out of its context
    if (!info.parent_session) {
      const at = claudeArgs.indexOf('--model');
      const model = at >= 0 && claudeArgs[at + 1] ? claudeArgs[at + 1] : info.profile || opts.skipDefaultModel ? null : chosen.chat_model;
      Object.assign(env, sessionChoiceEnv({ agent: 'claude', profile: info.profile ?? null, model }));
    }
    // throws for a `claude.cmd` of an unknown kind and a text cmd.exe would run as a command (T-185)
    const activeKeyHelper = prof?.keyHelper ?? accountKeyHelper;
    launch = launcherFor(activeKeyHelper ? argsWithKeyHelper(effectiveArgs, activeKeyHelper) : effectiveArgs);
    if (cancelled()) throw new HttpError(409, { error: 'Сессия закрыта во время запуска' });
    // Register directly before spawning PTY so an abort during account/network checks leaves no orphan entry (T-427).
    app.sessions.register(info, root);
    // the terminal holder keeps what a server after a restart needs to take the session back (T-173)
    const { pid } = app.pty.spawn({ id, file: launch.file, args: launch.args, cwd: info.cwd, env, cols: info.cols, rows: info.rows, meta: app.ptyMeta(id) });
    if (pid > 0) info.pid = pid; // otherwise arrives via the pty `pid` event (ConPTY connects asynchronously)
  } catch (e) {
    if (cancelled()) {
      if (app.stopping) throw finishShutdownAbort();
      throw e;
    }
    if (app.sessions.get(id) !== info) app.sessions.register(info, root);
    // PtySpawnError already says it plainly («файл не найден: <path>»)
    const text = String((e as Error)?.message ?? e);
    const reason = e instanceof PtySpawnError ? e.message : launch ? spawnErrorText(text, launch.file) : text;
    app.sessions.markSpawnError(id, `Claude Code не запустился: ${reason}`);
    app.persistSession(info);
    app.publish(info);
    if (!opts.silent && !info.parent_session) app.toast('error', `${who}: Claude Code не запустился — ${reason}`);
    throw new HttpError(500, { error: `${who}: Claude Code не запустился — ${reason}` });
  }
  app.persistSession(info);
  app.noteActivity(id);
  // the chat of the session: its journal from the first line, the hooks' text and questions (T-053); a session answered
  // before it was made has it since then (T-213)
  if (chat) app.startChat(info);
}

/**
 * Wakes an idle-asleep session in place under the same session id and tab (T-312): resumes Claude Code via
 * `--resume` (or `--session-id` when no journal exists yet), Codex via `thread/resume`, or Antigravity via
 * `session/load`. With `waitReady`, waits until the resumed agent is ready to take a chat message cleanly.
 */
export async function wakeIdleSession(app: App, id: string, opts: { waitReady?: boolean } = {}): Promise<SessionInfo> {
  const owner = app.sessions.resolve(id);
  const info = app.sessions.get(owner);
  if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
  if (app.pty.isLive(owner)) return info;
  if (!isIdleAsleep(info)) throw new HttpError(409, { error: SEND_NOT_LIVE });
  const root = app.sessions.rootOf(owner) ?? (info.loose ? app.ensureLoose() : (mainRootOf(info.cwd) ?? app.root));
  if (!root) throw new HttpError(409, { error: SEND_NOT_LIVE });
  const task = info.task ? loadTask(root, info.task) : null;
  const who = app.projectRef(root, info.task ? taskRef(info.task, task?.title) : CHAT_REF);
  if (task?.status === 'dropped') {
    throw new HttpError(409, { error: `${who} отменена — верни её в очередь, потом открывай сессию` });
  }
  if (info.cwd && !fs.existsSync(info.cwd)) {
    throw new HttpError(409, { error: `${who}: папка сессии больше не существует` });
  }
  const was = { ...info };
  const wasOwned = app.sessions.isOwned(owner);
  const agent = agentOf(was);
  const driver = driverFor(app, agent, who);
  delete info.ended;
  delete info.end_reason;
  delete info.exit_code;
  delete info.pid;
  info.state = 'starting';
  info.updated = nowIso();
  if (!info.cols) info.cols = DEFAULT_COLS;
  if (!info.rows) info.rows = DEFAULT_ROWS;
  // Temporarily pin ownership while waking an unowned disk-loaded session so switching projects (`dropUnowned`)
  // does not evict `info` mid-launch and look like a user tab dismissal (T-427).
  if (!wasOwned) app.sessions.register(info, root);
  const restoreOnFailure = () => {
    if (app.sessions.get(owner) === info && !app.pty.isLive(owner) && info.state === 'starting') {
      Object.assign(info, was);
      if (!wasOwned) {
        app.sessions.restore(info, root, false);
        if (!sameRoot(root, app.root) && !app.sessions.isLoose(root)) app.sessions.dropUnowned();
      }
      if (!app.stopping) app.publish(info);
    }
  };
  const gone = () => app.stopping || app.sessions.get(owner) !== info || !isLiveState(info.state);
  if (driver) {
    const conversation = driver.conversation(was);
    try {
      const spawned = await driver.spawn(app, root, info, { conversation, was, gone }, who);
      if (!spawned) {
        const why = app.stopping
          ? `${who}: пробуждение сессии отменено — сервер QED останавливается`
          : `${who}: сессия закрыта во время пробуждения`;
        throw new HttpError(409, { error: why });
      }
    } catch (e) {
      restoreOnFailure();
      throw e;
    }
    app.noteActivity(owner);
    app.publish(info);
    app.emit('pty-restart', owner);
    app.log(`${who}: сессия разбужена после простоя (${AGENT_LABEL[driver.agent]})`);
    if (opts.waitReady && driver.waitReady && !driver.queuesInput?.(owner)) {
      await driver.waitReady(owner);
    }
    return info;
  }
  const conv = app.conversationOf(owner);
  const journal = resumedJournal(app, info, conv);
  const begun = fs.existsSync(journal);
  let look: ReturnType<typeof profileLaunch>;
  try {
    look = profileLaunch(app, info, was, who);
  } catch (e) {
    restoreOnFailure();
    throw e;
  }
  const style = keptStyle(was);
  if (style) info.answer_style = style;
  const settings = boardSessionSettings(app.port, style, process.env, app.settingsFile);
  const args = [...(begun ? claudeResumeArgs(conv, settings) : ['--session-id', conv, '--settings', settings]), ...look.args];
  app.resetClaudeReady(owner);
  try {
    await spawnPty(app, root, info, args, who, look.env, true, { existing: true });
  } catch (e) {
    restoreOnFailure();
    throw e;
  }
  if (begun) app.noteResuming(owner);
  app.markIdleChat(owner);
  app.publish(info);
  app.emit('pty-restart', owner);
  app.log(`${who}: сессия разбужена после простоя (${AGENT_LABEL.claude})`);
  if (opts.waitReady) await app.waitClaudeReady(owner);
  return info;
}

/**
 * The driver of `agent` for a new session or one gone on with (T-249): Claude Code — none (null); a driven agent this
 * server has a driver of — it; one it has none of (the settings file names an agent of a newer QED, a conversation of
 * one) — refused with what to do.
 */
function driverFor(app: App, agent: AgentKind, who: string): AgentDriver | null {
  if (agent === 'claude') return null;
  const d = app.agents.get(agent);
  if (!d) throw new HttpError(409, { error: `${who}: ${AGENT_LABEL[agent]} основным агентом в этой версии QED не подключён → выбери другого основного агента в настройках` });
  return d;
}
