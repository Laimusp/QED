/**
 * `qed hook <event>` — Claude Code hook endpoint (SPEC §«Сессии, обработчики, живое состояние»). Fast, silent, never fails:
 * reads the hook JSON from stdin, updates `.qed/sessions/<id>.json`, POSTs to the server when
 * QED_PORT is set, and answers Claude Code only on session-start (context), user-prompt-submit (the task's kind
 * changed since the session was told; the links found since it started — the prompt waits for the board's search, T-107;
 * footings added since; records closed since it last heard) and stop (block).
 * Session start runs no git and no AI (T-031: git made it miss Claude Code's 5 s): files only.
 * Any internal failure → one stderr line, exit 0 (a hook must not break Claude Code).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HookEvent, HookIngest, LinkWaitResponse, OptionalSkillName, SessionOriginResponse } from '../shared/api.js';
import { DEFAULT_AGENT, LARGE_OUTPUT_READ_RULE, LINK_WAIT_MAX_SEC, MANAGED_END_REASONS, ROUTES, SKILL_DONE, SKILL_TASK, SUBAGENT_READONLY_WARNING, SUBAGENT_SANDBOX_RULE, agentOf, qedSubagentRule, type AgentKind } from '../shared/api.js';
import { answerOnPrompt, answerOnStop, readAnswer, writeAnswer, type AnswerFile } from '../shared/answer.js';
import { saveChildHook } from '../shared/subagent-hook.js';
import {
  ANALYSIS_DIR,
  type DecisionRecord,
  LIMITS,
  LIMIT_ERROR,
  RECORD_ID_IN_TEXT_RE,
  type SessionFile,
  type SessionState,
  type Task,
  type TaskKind,
  awaitedWork,
  backgroundEntries,
  backgroundSeen,
  claimsDone,
  hasSessionCrons,
  inputOriginOf,
  isTaskNotification,
  nowIso,
  startBases,
  startedByTimer,
  startedNow,
  stopAsk,
  stopFailureState,
  stopState,
  taskKind,
  today,
} from '../shared/schema.js';
import { AGENT_LABEL, agentOsLabel, MERGE_LABEL, OUTSIDE_TASKS_LABEL, RELATION_LABEL, TASK_FIELD_LABEL, TASK_KIND_LABEL, TASK_STATUS_LABEL, apiErrorText, oneLine, shorten, taskRef } from '../shared/labels.js';
import {
  findRepoRoot,
  indexPath,
  isLooseRoot,
  leftoverWorktreeOf,
  mainCheckoutOf,
  parseRecordFile,
  readSession,
  readTask,
  recordsDir,
  taskExists,
  taskImageFiles,
  taskImagesDir,
  taskRootFor,
  worktreePath,
  worktreeTaskIds,
  writeSession,
  writeTask,
} from '../shared/store.js';
import { isDirty } from '../shared/git.js';
import {
  type NoteOf,
  type TitleOf,
  bodyWithLinks,
  cardLinkLines,
  conflictsSettled,
  cutSectionTail,
  decisionLines,
  isTaskId,
  listRecordsSafe,
  listRecordsWithMain,
  listTasksSafe,
  noTitles,
  sectionLines,
  titleLookup,
  withMainTitles,
} from './common.js';
import {
  CANDIDATE_GROUP,
  CONFLICTS_HEADER,
  CONFLICTS_RULE,
  type Candidate,
  footings,
  recordFileRef,
  renderCandidate,
  renderConflict,
  renderFooting,
  startCandidates,
} from './related.js';
import { coordBlock, markTold, pendingAlerts, type Pending } from './coord.js';
import { rolesContext, sessionChoiceFromEnv } from '../shared/roles.js';
import { resolveStorageDirs, storageRoutingRule, type ResolvedStorageDirs } from '../shared/homeguard.js';
import { providerNameOf, readProfiles, readProviderModelProfiles, readRoles, readSettings, settingsPath } from '../shared/settings.js';

export const HOOK_EVENTS: readonly HookEvent[] = ['session-start', 'user-prompt-submit', 'stop', 'stop-failure', 'notification', 'session-end'];

/** The rule under the decisions of the session-start context: what to do when a record and the code disagree. */
/** How to use the whole table of contents (T-190): it outgrew what one file read takes, and sessions grep it anyway. */
export const INDEX_SEARCH_RULE = 'Ищи в нём по словам (Grep) или `qed related --text "…"`; целиком не читай — оно больше предела чтения файла.';
export const PAST_DECISIONS_HEADER =
  'Записи решений сверяют с кодом: противоречит коду — новая запись (supersedes, если она заменяет старую целиком, или раздел «Пересматривает» — если пункт), старую не правят.';
export const FOOTINGS_HEADER = '# Опоры — записи, на которые задача опирается';
export const FOOTINGS_RULE = 'Прочитай каждую целиком до работы: там выбор, отвергнутые варианты и что не проверено.';
export const CANDIDATES_HEADER = '# Может касаться задачи — строки оглавления решений';
export const CANDIDATES_RULE = 'Открой записи, которые по теме (`.qed/decisions/<номер>.md`); остальное — в полном оглавлении.';
export const NEARBY_HEADER = '# В работе рядом';
export const NEARBY_RULE = 'Эти задачи сейчас в работе и связаны с этой: прежде чем менять общие файлы, посмотри их правки.';

/** Tasks in work listed in the session-start hint without a task; the rest are counted. */
export const HINT_MAX_TASKS = 5;

export interface HookResult {
  stdout: string;
  stderr: string;
}

type Payload = Record<string, unknown>;

/** Whole stdin as text; '' for a TTY, a closed descriptor or any read error. */
export function readStdinSync(): string {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parsePayload(text: string): Payload | null {
  const s = text.replace(/^﻿/, '').trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Payload) : null;
  } catch {
    return null;
  }
}

/**
 * `.qed/` root: the hook's cwd first (worktree sessions own their `.qed/`), then env QED_REPO. A session left in what
 * remains of its removed worktree gets none (T-116): QED_REPO would send it to the main checkout's cards.
 */
function resolveRoot(cwd: string | null, env: NodeJS.ProcessEnv): string | null {
  const fromCwd = cwd ? findRepoRoot(cwd) : null;
  if (fromCwd) return fromCwd;
  if (cwd && leftoverWorktreeOf(cwd)) return null;
  return env.QED_REPO ? findRepoRoot(env.QED_REPO) : null;
}

const NEEDS_INPUT = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

/**
 * The state a SessionStart leaves (T-119; the events checked live on 2.1.314). A launch — `running`: the board's first
 * message comes with it (a launch without one the board marks waiting itself). `/clear`, a compaction and another
 * conversation taken up by `/resume` in the board's terminal (`switched`) start no turn, and no Stop follows them:
 * `running` would stay till the person's next message while the terminal waits. After `/clear` and a switch nothing
 * works — unless a prompt of the new conversation came first; a compaction keeps what was: mid-turn Claude goes on, one
 * while idle (`/compact`, «Compacted while idle») leaves the session waiting as it did.
 */
function startState(payload: Payload, prev: Pick<SessionFile, 'state'> | null | undefined, switched: boolean): SessionState {
  if (payload.source === 'compact') return prev && prev.state !== 'ended' && prev.state !== 'crashed' ? prev.state : 'waiting';
  if (payload.source === 'clear') return prev?.state === 'running' ? 'running' : 'waiting';
  return switched ? 'waiting' : 'running';
}

/**
 * State change implied by the event; undefined = keep. `prev` = the session before it: the idle notice (Claude finished a
 * minute ago) keeps the wait for background work — the Stop counted only work that reports back by itself (`awaitedWork`;
 * a server left running is no wait), and Claude goes on when it does (T-077); it keeps a stop on the limit too: nothing
 * the user types goes through before the reset (T-100). `switched` — a SessionStart of another conversation taken up in
 * the same terminal (`startState`). A Stop counts its entries against the ones the last Stop listed
 * (`prev.background_tasks`): a monitor listed longer than Claude's live is a subscription, no wait (T-215).
 */
/** True when the session file on disk already holds `crashed` or a QED-managed end reason that a late `session-end` hook must not overwrite (T-375). */
function preservesTerminalEnd(prev: Pick<SessionFile, 'state' | 'end_reason'> | null | undefined): boolean {
  if (!prev) return false;
  if (prev.state === 'crashed') return true;
  return prev.state === 'ended' && typeof prev.end_reason === 'string' && MANAGED_END_REASONS.has(prev.end_reason);
}

export function stateFor(
  event: HookEvent,
  payload: Payload,
  prev?: Pick<SessionFile, 'state' | 'end_reason' | 'background_kinds' | 'background_tasks'> | null,
  switched = false,
): SessionState | undefined {
  switch (event) {
    case 'session-start':
      return startState(payload, prev, switched);
    case 'user-prompt-submit':
      return 'running';
    case 'stop':
      return stopState(payload, backgroundSeen(prev?.background_tasks));
    case 'stop-failure':
      return stopFailureState(payload);
    case 'session-end':
      return preservesTerminalEnd(prev) ? prev!.state : 'ended';
    case 'notification': {
      const t = typeof payload.notification_type === 'string' ? payload.notification_type : '';
      if (NEEDS_INPUT.has(t)) return 'needs_input';
      if (t === 'idle_prompt') return prev?.state === 'background' || prev?.state === 'limit' ? undefined : 'waiting';
      return undefined;
    }
  }
}

/**
 * What a StopFailure leaves as the session's last message (SPEC §«Сессии, обработчики, живое состояние», T-100): the error in Russian (`apiErrorText`) —
 * «Claude Code: кончился лимит на 5 часов, сброс в 18:20»; Claude Code sends no text — the error type alone. A session on
 * Codex (T-241) — its own name: «Codex: кончился лимит».
 */
export function stopFailureMessage(payload: Payload, agent: AgentKind = DEFAULT_AGENT): string {
  const text = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  const kind = typeof payload.error === 'string' ? payload.error : '';
  if (!text.trim() && kind === LIMIT_ERROR) return `${AGENT_LABEL[agent]}: кончился лимит`;
  // a driven agent (Codex, Antigravity — T-249) sends its error in words: no text — its own name and the error's kind
  if (agent !== 'claude' && !text.trim()) return `Ошибка ${AGENT_LABEL[agent]}: ${kind || 'нет ответа'}`.slice(0, LIMITS.lastMessageChars);
  return apiErrorText(text || kind).slice(0, LIMITS.lastMessageChars);
}

/** `/clear` or `/resume` replaced the conversation: its open question no longer holds (the server drops it too). */
function conversationReplaced(event: HookEvent, payload: Payload): boolean {
  if (event === 'session-start') return payload.source === 'clear';
  return event === 'session-end' && (payload.reason === 'clear' || payload.reason === 'resume');
}

/** The user replied: a prompt they sent — not a turn started by background work or a hidden QED system wake (T-391). */
function userAnswered(event: HookEvent, payload: Payload): boolean {
  return event === 'user-prompt-submit' && inputOriginOf(payload) === 'human';
}

/** The kind the session was told about `task`; a kind told about another task (a chat bound to one later) is none. */
function toldKind(prev: SessionFile | null, task: string | null): TaskKind | undefined {
  return prev?.kind && prev.task === task ? prev.kind : undefined;
}

/** What the session is told of its card's links and footings with this event (T-107); a field left out — kept. */
interface LinksTold {
  links?: boolean;
  footings?: string[];
  /** the records of the start's lines «Может касаться» (T-244): the notice of the links found does not repeat them */
  candidates?: string[];
  /** the hook of this prompt waits for the link search till then; null — no wait any more */
  waitUntil?: string | null;
}

/**
 * `kind` — the card's kind when this event tells it to the session (its start, the user's prompt); undefined — the
 * session keeps the kind it was told before. `goesOn` — a Stop after which Claude goes on by itself (`claudeGoesOn`).
 * `links` — what it is told of the card's links and footings (`LinksTold`); kept otherwise, for the same task only.
 * `switched` — a SessionStart of another conversation taken up in the board's terminal (`startState`).
 */
function updateSession(
  root: string,
  event: HookEvent,
  payload: Payload,
  prev: SessionFile | null,
  sid: string,
  task: string | null,
  cwd: string,
  kind?: TaskKind,
  goesOn = false,
  recordsToldAt?: string,
  links: LinksTold = {},
  switched = false,
): SessionFile {
  // A late `session-end` hook (e.g. Claude Code firing after forced close or kill) must not overwrite
  // a server-managed end reason (`task closed`, `chat closed`, `idle`, `killed`, `server shutdown`) or `crashed` (T-375).
  if (event === 'session-end' && preservesTerminalEnd(prev)) return prev!;
  const now = nowIso();
  // last_ask: the line where Claude waits for the user, set by a Stop; gone once the user answers or the conversation
  // is replaced. Turns started by background work reporting back answer nothing: an open question outlives them, and
  // the Stop that leaves nothing to wait for calls with it even when it asks nothing new. While work Claude waits for
  // runs, a question does not call (T-209): the session waits for that work, the card shows the question. Two Stops in
  // a row (a Stop hook sent Claude back to work) leave just what the last message asks. A Stop Claude goes on from waits
  // for no answer: the user's queued message is that answer, a block sends Claude back to work. The offer to close the
  // task while work Claude waits for still runs asks nothing (`stopAsk`, T-132).
  // the entries of background_tasks the last Stop listed, by id: since when each is listed (T-215, `entryKind`)
  const seen = backgroundSeen(prev?.background_tasks);
  let ask = prev?.last_ask && !userAnswered(event, payload) && !conversationReplaced(event, payload) ? prev.last_ask : undefined;
  if (event === 'stop' && typeof payload.last_assistant_message === 'string') {
    const turnSinceStop = prev?.state !== 'waiting' && prev?.state !== 'background';
    ask = stopAsk(payload, seen) ?? (turnSinceStop ? ask : undefined);
  }
  if (goesOn) ask = undefined;
  const s: SessionFile = {
    session_id: sid,
    task,
    state: goesOn ? 'running' : (stateFor(event, payload, prev, switched) ?? prev?.state ?? 'running'),
    started: prev?.started || now,
    updated: now,
    cwd,
  };
  if (prev?.pid) s.pid = prev.pid;
  if (prev?.last_message) s.last_message = prev.last_message;
  if (event === 'stop' && typeof payload.last_assistant_message === 'string') s.last_message = payload.last_assistant_message.slice(0, LIMITS.lastMessageChars);
  // a turn ended on an API error: its «message» is the error Claude Code shows (T-100) — the card tells it in Russian
  if (event === 'stop-failure') s.last_message = stopFailureMessage(payload, agentOf(prev));
  if (ask) s.last_ask = ask;
  // what the wait is for — the board says it («ждёт фоновую команду», «ждёт субагентов»); a later event keeping the
  // state keeps it too
  if (s.state === 'background') {
    const kinds = event === 'stop' ? awaitedWork(payload, seen) : prev?.background_kinds;
    if (kinds?.length) s.background_kinds = kinds;
  }
  // what Claude Code counted as running at the last Stop and since when (T-215): the diagnostics of a wait that does
  // not end, and the age of a monitor; other events keep it
  const entries = event === 'stop' ? backgroundEntries(payload, prev?.background_tasks) : prev?.background_tasks;
  const kept = Array.isArray(entries) ? entries.filter((e) => e !== null && typeof e === 'object') : [];
  if (kept.length) s.background_tasks = kept.map((e) => ({ ...e }));
  // active Claude Code session_crons survive Esc / StopFailure until a Stop clears them or the conversation resets (T-312)
  const hasCrons = event === 'stop'
    ? hasSessionCrons(payload)
    : event === 'session-end' || conversationReplaced(event, payload)
      ? false
      : prev?.has_crons === true;
  if (hasCrons) s.has_crons = true;
  if (prev?.chat === true && !task) s.chat = true;
  const told = kind ?? toldKind(prev, task);
  if (told) s.kind = told;
  const recordsTold = recordsToldAt ?? prev?.records_told_at;
  if (recordsTold) s.records_told_at = recordsTold;
  const same = prev?.task === task;
  const linksTold = links.links ?? (same ? prev?.links_told : undefined);
  if (typeof linksTold === 'boolean') s.links_told = linksTold;
  const footingsTold = links.footings ?? (same ? prev?.footings_told : undefined);
  if (footingsTold) s.footings_told = [...footingsTold];
  const candidatesTold = links.candidates ?? (same ? prev?.candidates_told : undefined);
  if (candidatesTold) s.candidates_told = [...candidatesTold];
  const waitUntil = links.waitUntil === undefined ? prev?.links_wait_until : links.waitUntil;
  if (waitUntil) s.links_wait_until = waitUntil;
  // the model profile the board launched the session on (T-081): only the server sets it, a hook's rewrite keeps it
  if (typeof prev?.profile === 'string' && prev.profile) s.profile = prev.profile;
  if (prev?.prompt_fresh === true) s.prompt_fresh = true;
  // the style of answers it was launched with (T-223): the server's too
  if (typeof prev?.answer_style === 'string' && prev.answer_style) s.answer_style = prev.answer_style;
  // a session on Codex (T-229): its agent, thread, model and level — the server's as well
  if (prev?.agent === 'codex' || prev?.agent === 'antigravity') s.agent = prev.agent;
  if (typeof prev?.codex_thread === 'string' && prev.codex_thread) s.codex_thread = prev.codex_thread;
  if (typeof prev?.codex_model === 'string' && prev.codex_model) s.codex_model = prev.codex_model;
  if (typeof prev?.codex_effort === 'string' && prev.codex_effort) s.codex_effort = prev.codex_effort;
  if (typeof prev?.codex_provider === 'string' && prev.codex_provider) s.codex_provider = prev.codex_provider;
  // a session on Antigravity (T-249, T-303): its conversation, model, provider and level — the server's as well
  if (typeof prev?.agy_session === 'string' && prev.agy_session) s.agy_session = prev.agy_session;
  if (typeof prev?.agy_model === 'string' && prev.agy_model) s.agy_model = prev.agy_model;
  if (typeof prev?.agy_effort === 'string' && prev.agy_effort) s.agy_effort = prev.agy_effort;
  if (typeof prev?.agy_provider === 'string' && prev.agy_provider) s.agy_provider = prev.agy_provider;
  // official harness account id (T-418): preserved across hook rewrites
  if (typeof prev?.account_id === 'string' && prev.account_id) s.account_id = prev.account_id;
  if (event === 'session-end') {
    s.ended = now;
    s.end_reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : 'other';
  } else if (prev?.ended && event !== 'session-start') {
    s.ended = prev.ended;
    if (prev.end_reason) s.end_reason = prev.end_reason;
  }
  return writeSession(root, s);
}

/**
 * A Claude started from inside a task session — a `claude -p` reviewer run from its Bash — inherits QED_SESSION,
 * QED_TASK and QED_PORT, so its hooks would pass for the session itself: its id would join the card, and its exit
 * would end the session's terminal tab on the board. Its session id differs from QED_SESSION; so does the session's own
 * new id after `/clear` or `/resume`, but that one starts with source clear|resume, and its later events find the
 * session file written then. Anything else under a foreign id is the nested run — the hook stays silent for it.
 */
export function isNestedRun(env: NodeJS.ProcessEnv, event: HookEvent, payload: Payload, sid: string, prev: SessionFile | null): boolean {
  const own = typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
  if (!own || sid === own || prev) return false;
  return !(event === 'session-start' && (payload.source === 'clear' || payload.source === 'resume'));
}

/** Events a subagent fires under the session's id that are no event of the session (`subagentEvent`). */
const SUBAGENT_SKIPPED: ReadonlySet<HookEvent> = new Set<HookEvent>(['session-start', 'stop-failure']);

/**
 * An event fired inside a subagent, under the session's id with the subagent's `agent_id` (common hook input, Claude
 * Code 2.1.319+), that is no event of the session — no session file, no card touched, no POST, no QED context:
 * - SessionStart (T-209): Claude Code compacts a long subagent's conversation and runs the SessionStart hooks
 *   (source=compact) with the subagent's cwd — for an agent in a worktree of its own (`isolation: "worktree"`) a checkout
 *   with a `.qed/` of its own;
 * - StopFailure (T-222): a subagent's turn ended on an API error (the model's safeguards refused it, 2.1.323): the
 *   subagent is over, Claude gets its failure as the tool's result and works on — the session neither waits for the
 *   person nor ends its turn. Its own StopFailure carries no `agent_id`.
 * A Notification inside a subagent (a permission prompt) does need the person — it is kept.
 */
export function subagentEvent(event: HookEvent, payload: Payload): boolean {
  return SUBAGENT_SKIPPED.has(event) && typeof payload.agent_id === 'string' && payload.agent_id !== '';
}

/**
 * Another conversation taken up in the board's terminal by `/resume` (T-119): a SessionStart resume|fork under an id
 * that is not the terminal's (env QED_SESSION). The board's launch (`claude --resume <id>`) goes on with the terminal's
 * own id; a Claude Code the board did not start is never known to switch.
 */
export function switchedConversation(env: NodeJS.ProcessEnv, event: HookEvent, payload: Payload, sid: string): boolean {
  const own = typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
  return event === 'session-start' && (payload.source === 'resume' || payload.source === 'fork') && !!own && sid !== own;
}

/**
 * The answer the card keeps when the task closes (T-066, T-140, `src/shared/answer.ts`): the person's prompt begins a
 * work, the closing one a work that does not count, Claude Code's own turns go on with the work; a Stop that ends a turn
 * adds its message to the work. A Stop Claude goes on from (`goesOn`: QED blocked it, a message waits in the queue) ends
 * no turn — the next one comes. `closingTurn` — the turn ran the closing by the person's words (`closingInTranscript`).
 */
function noteAnswer(
  root: string,
  event: HookEvent,
  payload: Payload,
  sid: string,
  task: string,
  goesOn: boolean,
  closingTurn: boolean,
  out: HookResult,
): void {
  try {
    const prev = readAnswer(root, sid);
    let next: AnswerFile | null = null;
    if (event === 'user-prompt-submit' && typeof payload.prompt === 'string') next = answerOnPrompt(prev, sid, task, payload.prompt);
    else if (event === 'stop' && !goesOn && typeof payload.last_assistant_message === 'string')
      next = answerOnStop(prev, sid, task, payload.last_assistant_message, { closing: closingTurn });
    if (next) writeAnswer(root, next);
  } catch (e) {
    out.stderr += `qed hook: ответ агента не сохранён: ${(e as Error).message}\n`;
  }
}

function attachSession(root: string, task: string, sid: string, out: HookResult): void {
  try {
    if (!taskExists(root, task)) {
      out.stderr += `qed hook: задача ${task} не найдена в ${root}\n`;
      return;
    }
    const t = readTask(root, task);
    if (!t.sessions.includes(sid)) writeTask(root, { ...t, sessions: [...t.sessions, sid] });
  } catch (e) {
    out.stderr += `qed hook: карточка ${task}: ${(e as Error).message}\n`;
  }
}

/** The board server's port of a session the board started (env QED_PORT); null — none. */
function boardPortOf(env: NodeJS.ProcessEnv): number | null {
  const port = Number(env.QED_PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

async function postToServer(env: NodeJS.ProcessEnv, body: HookIngest): Promise<void> {
  const port = boardPortOf(env);
  if (!port) return;
  const qedSession = typeof env.QED_SESSION === 'string' && env.QED_SESSION.trim() ? env.QED_SESSION.trim() : undefined;
  const post = async (value: HookIngest) => {
    const res = await fetch(`http://127.0.0.1:${port}${ROUTES.hook}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(qedSession ? { ...value, qed_session: qedSession } : value),
      signal: AbortSignal.timeout(300),
    });
    await res.arrayBuffer().catch(() => undefined);
    return res.status;
  };
  const sent = Date.now();
  const status = await post(body).catch(() => 0);
  if (env.QED_SUBAGENT === '1' && qedSession && (!status || status === 503)) {
    // The new listener may come up between the failed POST and the atomic write. The second
    // request only asks it to consume the file, so a simultaneous startup scan cannot replay it twice.
    const settings = settingsPath(env.QED_HOME ? env : process.env);
    if (saveChildHook(settings, qedSession, body, sent)) {
      await post({ ...body, payload: { qed_subagent: true, qed_pending: true } }).catch(() => undefined);
    }
  }
}

/** The board answers where a message came from at once: a hook waits for it no longer. */
const ORIGIN_WAIT_MS = 500;

/**
 * Where the person's message came from (T-314, `GET /api/sessions/:id/origin` of the board): the line for the session —
 * a device («сюда», «тут» are it, `qed device … --to here`), or this PC again after a device. '' — nothing to tell, no
 * board, any failure.
 */
export async function originNote(env: NodeJS.ProcessEnv): Promise<string> {
  const port = boardPortOf(env);
  const qs = typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
  if (!port || !/^[A-Za-z0-9_-]{1,128}$/.test(qs)) return '';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(qs)}/origin`, { signal: AbortSignal.timeout(ORIGIN_WAIT_MS) });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      return '';
    }
    return originLine((await res.json()) as SessionOriginResponse);
  } catch {
    return '';
  }
}

/** The line of `originNote` for an answer of the board. */
export function originLine(o: SessionOriginResponse | null | undefined): string {
  if (!o || !o.tell) return '';
  if (!o.device) return 'QED: это сообщение пришло с этого ПК: «сюда», «тут», «здесь» — снова этот компьютер.';
  const d = o.device;
  const agent = d.agent === 'online' ? 'мини-агент на связи' : d.agent === 'offline' ? 'мини-агент не в сети' : 'мини-агента нет';
  const what = [d.os ? agentOsLabel(d.os) : '', agent].filter(Boolean).join(', ');
  const how =
    d.agent === 'none'
      ? 'Мини-агента на нём нет: файлы и команды туда не передать. Мини-агент есть для macOS и Windows — на таком компьютере человек ставит его сам: Настройки → Это устройство → «Настроить агента»; на телефон так не передать (навык qed-device).'
      : 'Файлы и команды на него — навык qed-device: `qed device put <файлы> --to here`, `qed device run --on here --text "…"`.';
  return `QED: это сообщение пришло с устройства «${d.name}» (${what}): «сюда», «тут», «здесь», «на рабочий стол» — это устройство, не ПК.\n${how}`;
}

/** The hook of a prompt waits for the board's link search this long (the server holds its answer no longer). */
export const LINK_WAIT_SEC = LINK_WAIT_MAX_SEC;
/** The request lasts this much past the server's hold: its answer, not our timer, ends the wait. */
const LINK_WAIT_SLACK_MS = 5_000;
/** The session start only asks whether a search runs: the server answers at once, or it is not there. */
const LINK_PROBE_MS = 500;

/**
 * Asks the board (`GET /api/tasks/:id/link`, T-107) whether a link search of `task` runs; `waitSec` > 0 — the answer
 * comes when it ends or the wait runs out. `root` — the session's checkout: the search is keyed by the main one. null —
 * no board (a session not started by it), another server's answer, any failure.
 */
export async function askLinking(env: NodeJS.ProcessEnv, root: string, task: string, waitSec: number, timeoutMs = waitSec * 1000 + LINK_WAIT_SLACK_MS): Promise<LinkWaitResponse | null> {
  const port = boardPortOf(env);
  if (!port) return null;
  const query = new URLSearchParams({ repo: mainCheckoutOf(root), wait: String(waitSec) });
  try {
    const res = await fetch(`http://127.0.0.1:${port}${ROUTES.tasks}/${encodeURIComponent(task)}/link?${query}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    const body = (await res.json()) as Partial<LinkWaitResponse>;
    return typeof body.linking === 'boolean' ? { linking: body.linking, waited: body.waited === true } : null;
  } catch {
    return null;
  }
}

// ---------- session-start context ------------------------------------------------------------

function fmt(v: unknown): string {
  if (v == null || v === '') return '—';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
  return String(v);
}

/** The write-up of an analysis task, repo-relative: `.qed/analysis/T-NNN.md` (SPEC §«Раскладка»). */
export function analysisPath(taskId: string): string {
  return `${ANALYSIS_DIR}/${taskId}.md`;
}

/** The section of a write-up that comes first and goes into the context of its own task's session. */
export const ANALYSIS_GIST_SECTION = 'Суть';

/**
 * The rule of an analysis task's session, under the card's fields (SPEC §«Навыки»). It comes back after `/clear` and a
 * compaction, when the skill's text is gone from the conversation: so it names the end of an analysis too.
 */
export function analysisRule(taskId: string): string {
  return (
    `Вид «${TASK_KIND_LABEL.analysis}»: код проекта не меняют; выводы — сразу в ${analysisPath(taskId)}, первым разделом «## ${ANALYSIS_GIST_SECTION}»; ` +
    'в конце — предложить задачи реализации и завести их после согласия пользователя (навык qed-task, «Как заводить задачи»).'
  );
}

/**
 * The rule of every session in a QED project (SPEC §«Сессии, обработчики, живое состояние», §«Навыки»): subagents, even one, and new tasks only after the user
 * answers a question that says how many and why, or which task and why; how many depends on the task's kind (none
 * known — both). It rides with the card and with the hint without a task, so it comes back after `/clear` and a
 * compaction, when the skill's text is gone. No «готово»/«сделано» — Claude may repeat it.
 */
export function consentRule(kind?: TaskKind, boardSubagents = false, eventDriven?: boolean): string {
  const analysis = `вид «${TASK_KIND_LABEL.analysis}» — по одному на независимый вопрос или вариант, обычно 2–3`;
  const task = `вид «${TASK_KIND_LABEL.task}» — обычно ни одного, только на большую часть, которая не задевает твоих правок`;
  const howMany = kind === 'analysis' ? analysis : kind === 'task' ? task : `${analysis}; ${task}`;
  return (
    'Субагенты и новые задачи — с согласия пользователя. ' +
    'Перед запуском субагентов, даже одного (Agent, Workflow, MCP-мост `qed`, `qed agent`), напиши, сколько, на что и зачем — или что сделаешь сам; ' +
    'перед `qed new` — какую задачу, какого вида и зачем; затем строка «Тебе: …» и ждать ответа. ' +
    `Сколько субагентов: ${howMany}; малая работа — всё сам. ` +
    'Без вопроса — если пользователь сам велел или заранее разрешил («без вопросов», «даю контроль»): тогда одной строкой скажи, что делаешь. ' +
    qedSubagentRule(boardSubagents, eventDriven !== undefined ? { eventDriven } : undefined) + ' ' +
    'Это правило доски главнее общих советов звать субагентов (навык qed-task, «Субагенты и новые задачи»).'
  );
}

/**
 * The rule of every session in a QED project about the «Тебе:» line (T-077): it calls the user — the board, a
 * notification on the phone — so it goes only where Claude waits for the user; a wait for its own background work goes
 * without it (`extractAsk` reads «Тебе: пока ничего» as no question too). It rides with the consent rule, so it comes
 * back after `/clear` and a compaction. No «готово»/«сделано» — Claude may repeat it.
 */
export const ASK_RULE =
  'Строка «Тебе: …» зовёт пользователя (доска, уведомление на телефон) — пиши её, только когда ждёшь его ответа или действия. ' +
  'Ждёшь свою фоновую команду, тесты или субагента — без неё; оставил ему сервер разработки — «Тебе: …» с тем, что проверить.';

/**
 * The rule of every session about «приложи в чат» (T-242): without it Claude went reading QED's code to learn how the
 * chat shows a file. SendUserFile is the way — the chat shows the files of its call as buttons (T-221); Claude Code
 * gives the tool only to an Anthropic session with Remote Control (`remoteControlAtStartup`), often deferred, so the
 * rule says how to load it, and without it — the full path on a line of the answer, a button for the kinds of
 * `FILE_TYPES` (T-206). «Сделай артефакт» stays a link of the Artifact tool; «…и приложи в чат» is the file itself. It
 * rides with the consent rule, so it comes back after `/clear` and a compaction. No «готово»/«сделано» — Claude may repeat it.
 */
export const FILE_RULE =
  '«Приложи в чат» (TXT, файл, картинку, HTML, таблицу) — сразу: `attach_file` MCP `qed` ' +
  '(Codex, Antigravity, Claude Code; включая `.txt`) или `SendUserFile` (ToolSearch «select:SendUserFile», `files` — полные пути, `status: "normal"`). ' +
  '«Прикрепил» — лишь после ответа инструмента; иначе файл только создан. ' +
  'Инструмента нет — полный путь к файлу отдельной строкой ответа (в обратных кавычках `…`): кнопкой станут только картинка, видео, звук, таблица, документ, pdf и html (не `.txt`). ' +
  '«Сделай артефакт» — ссылка Artifact; «…и приложи в чат» — файл через `attach_file`/SendUserFile, без публикации; новый временный файл — в папку черновиков `scratch/`, не в проект и не в корень `~`. ' +
  'HTML и отчёт — автономный файл без CDN, `localStorage` и `fetch`, адаптивный UI/UX в тёмной палитре QED под телефон (`viewport-fit=cover`, цели ≥ 44 px, таблицы с прокруткой), ноутбук и ПК; `/qed-visual`.';

const FILE_RULE_VISUAL_SUFFIX_RE = /;\s*(?:для схем и отчётов бери шаблоны\s+)?`\/qed-visual`(?=\.)/;

/** `FILE_RULE` without `/qed-visual` template references when `qed-visual` is disabled (T-351). */
export function fileRule(disabledSkills: readonly OptionalSkillName[] = []): string {
  return disabledSkills.includes('qed-visual') ? FILE_RULE.replace(FILE_RULE_VISUAL_SUFFIX_RE, '') : FILE_RULE;
}

/** Resolved storage paths & guard flag for session-start context rules (T-376). */
export interface StorageContext {
  dirs: ResolvedStorageDirs;
  protectHomeRoot: boolean;
}

export function storageContextOf(env: NodeJS.ProcessEnv = process.env): StorageContext {
  try {
    const file = settingsPath(env.QED_HOME ? env : process.env);
    const s = readSettings(file);
    return {
      dirs: resolveStorageDirs(s, { env, qedHomeDir: path.dirname(file) }),
      protectHomeRoot: s.protect_home_root !== false,
    };
  } catch {
    return { dirs: resolveStorageDirs({}, { env }), protectHomeRoot: true };
  }
}

/** Concrete storage routing line (`reports/`, `scratch/`, `projects_dir`, flat-folder rule & home-root guard, T-376). */
export function storageRule(storage?: StorageContext): string {
  const s = storage ?? storageContextOf();
  return storageRoutingRule(s.dirs, s.protectHomeRoot);
}

/**
 * The rule of a task started at once on the person's word in a chat (T-207, `qed open --now`, the note `startedNow`):
 * the chat that made it gave the description, the criteria and the links, so its start asks nothing — no description,
 * no open dependency, no subagents (working alone needs no question) — the summary and the work go at once. A task
 * begun on another task's branch (`qed open --base`, `startBases`): how to take that task's newer work, and that its
 * closing waits for it. A deferred task the board's server started at its time (T-202, `qed start --timer`, the note
 * `startedByTimer`): nobody sits at its session — it asks nothing at all, works by the card and waits for the person
 * with its result. It rides with the card, so it comes back after `/clear`; '' — none. No «готово»/«сделано».
 */
export function startNowRule(t: Task, titleOf: TitleOf = noTitles): string {
  const parts: string[] = [];
  if (startedByTimer(t))
    parts.push(
      'Отложенная задача: её запустила доска по времени (заметка «отложенная задача запущена по времени…»), пользователя рядом нет. ' +
        'Ничего не спрашивай — ни на старте, ни по ходу: описание и критерии в карточке, незакрытые задачи, от которых она зависит, её не держат, обычных субагентов не зови — работай сам (активные роли агентов с автовызовом можно звать без вопроса). ' +
        'Выбор, о котором спросил бы, сделай сам и назови в итоге. Короткий старт (в стиле «СДВГ» — 1 строка без 6-строчной анкеты) и сразу работа; в конце — итог: что проверил, что нашёл, что изменил — и строка закрытия: она позовёт пользователя, жди его. ' +
        'Сообщение на телефон (`qed notify`, навык qed-notify) — если о нём просит текст задачи. Упёрся в то, что без пользователя не решить, — итог того, что успел, и «Тебе: …» с тем, что нужно.',
    );
  if (startedNow(t))
    parts.push(
      'Задачу начали сразу по слову пользователя (заметка «сразу в работу…»): на старте ничего не спрашивай — описание и критерии в карточке, ' +
        'незакрытые задачи, от которых она зависит, её не держат, обычных субагентов не зови — работай сам; ' +
        'исключение — активные роли агентов из настроек (автовызов — зови сразу без вопроса, по согласию — спроси одной строкой «Тебе: …» до их части работы); ' +
        'короткий старт (в стиле «СДВГ» — 1 строка без 6-строчной анкеты) и сразу работа.',
    );
  const bases = startBases(t);
  if (bases.length)
    parts.push(
      `Рабочая копия начата с правок ${bases.map((id) => taskRef(id, titleOf(id))).join(', ')}: их новые правки — \`git merge qed/<номер>\` в этой ветке; ` +
        'просьбу о закрытии принимай сразу. Доска сама дождётся нужных коммитов и вернёт продолжение в эту сессию.',
    );
  return parts.join(' ');
}

/** Sections of the card body that give way, in this order, when the session-start context does not fit (SPEC §«Сессии, обработчики, живое состояние»). */
export const CARD_GIVES_WAY = ['Заметки', 'Задача'] as const;

export interface RenderCardOptions {
  /** after a linked task's title in «Связи» (`openAnalysisNote`) */
  noteOf?: NoteOf;
  /** at most this long: «Заметки», then the description («Задача») are cut from their end — fields and «Связи» never */
  max?: number;
  /** `conflictsSettled` of the card: «Связи» say which conflicts are settled already */
  settled?: Readonly<Record<string, string>>;
  /** T-351: disabled built-in optional skills (suppresses `/qed-visual` mention in `FILE_RULE`) */
  disabledSkills?: readonly OptionalSkillName[];
  /** T-373: true when board subagents priority is active for this session */
  boardSubagents?: boolean;
  /** T-391: true when event-driven subagent delivery is active for this session (Antigravity/Codex unless `wait`). */
  eventDrivenSubagents?: boolean;
  /** T-376: resolved storage paths & guard flag for `storageRule` */
  storage?: StorageContext;
}

/**
 * Card as text for Claude: fields as `подпись: значение` lines (labels and values from labels.ts, ids with titles;
 * the kind always, right after the title), for an analysis — its rule, on every card — the consent rule of its kind and
 * the rule of the «Тебе:» line (`ASK_RULE`) and the rule of «приложи в чат» (`FILE_RULE`),
 * then the body with «Связи» rebuilt from the fields — the links are shown once, with titles and reasons.
 */
export function renderCard(t: Task, titleOf: TitleOf = noTitles, opts: RenderCardOptions = {}): string {
  const L = TASK_FIELD_LABEL;
  const fields: Array<[string, unknown]> = [
    [L.id, t.id],
    [L.title, t.title],
    [L.kind, TASK_KIND_LABEL[taskKind(t)]],
    [L.status, TASK_STATUS_LABEL[t.status]],
    [L.created, t.created],
    [L.updated, t.updated],
    [L.tags, t.tags],
    [L.files, t.files],
    [L.decisions, t.decisions.map((d) => taskRef(d, titleOf(d)))],
    [L.sessions, t.sessions],
    [L.linked, t.linked ? 'да' : 'нет'],
    [L.merge, MERGE_LABEL[t.merge]],
  ];
  const kind = taskKind(t);
  const now = startNowRule(t, titleOf);
  const rules = [
    ...(kind === 'analysis' ? [analysisRule(t.id)] : []),
    consentRule(kind, opts.boardSubagents === true, opts.eventDrivenSubagents),
    ...(now ? [now] : []),
    ASK_RULE,
    fileRule(opts.disabledSkills),
    storageRule(opts.storage),
    LARGE_OUTPUT_READ_RULE,
  ];
  const head = [`# Карточка ${t.id}`, ...fields.map(([k, v]) => `${k}: ${fmt(v)}`), ...rules].join('\n');
  let body = bodyWithLinks(t, titleOf, opts.noteOf, opts.settled).trim();
  for (const section of CARD_GIVES_WAY) {
    const over = head.length + 2 + body.length - (opts.max ?? Infinity);
    if (over <= 0) break;
    body = cutSectionTail(body, section, over).trim();
  }
  return `${head}\n\n${body}`;
}

/**
 * « (анализ, в очереди)» / « (анализ, в работе)» after a linked task in «Связи» of the session context: an analysis not
 * closed yet, which the session should know before it starts. Kind and status come from the task's live card
 * (`taskRootFor`; from a task worktree through the main checkout — the copies of other cards there are old).
 */
export function openAnalysisNote(root: string): NoteOf {
  const notes = new Map<string, string>();
  return (id) => {
    let note = notes.get(id);
    if (note === undefined) {
      note = '';
      try {
        const where = isTaskId(id) ? taskRootFor(root, id) : null;
        const c = where && taskExists(where, id) ? readTask(where, id) : null;
        if (c && taskKind(c) === 'analysis' && (c.status === 'backlog' || c.status === 'doing')) note = ` (${TASK_KIND_LABEL.analysis}, ${TASK_STATUS_LABEL[c.status]})`;
      } catch {
        /* an unreadable card: no note */
      }
      notes.set(id, note);
    }
    return note;
  };
}

/** Whole lines within `max` characters; a cut ends with « …» (a first line longer than `max` is cut inside). */
function cutLines(lines: string[], max: number): string {
  const all = lines.join('\n');
  if (all.length <= max) return all;
  const kept: string[] = [];
  let size = 0;
  for (const l of lines) {
    const add = l.length + (kept.length ? 1 : 0);
    if (size + add > max - 2) break;
    kept.push(l);
    size += add;
  }
  return kept.length ? `${kept.join('\n')} …` : `${lines[0].slice(0, Math.max(0, max - 2))} …`;
}

/**
 * «## Суть» of an analysis task's own write-up, as a block after its card: the session keeps it after `/clear`.
 * '' — not an analysis, no write-up in `root` yet, or no «Суть» in it.
 */
export function analysisGist(root: string, t: Task, out: HookResult): string {
  if (taskKind(t) !== 'analysis') return '';
  const rel = analysisPath(t.id);
  const file = path.join(root, ...rel.split('/'));
  let text: string;
  try {
    if (!fs.existsSync(file)) return '';
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    out.stderr += `qed hook: разбор ${rel} не читается: ${(e as Error).message}\n`;
    return '';
  }
  const lines = sectionLines(text, ANALYSIS_GIST_SECTION);
  if (!lines.length) return '';
  return `\n\n# Разбор ${rel} — ${ANALYSIS_GIST_SECTION}\n${cutLines(lines, LIMITS.analysisGistChars)}`;
}

/**
 * What the session is told on the user's prompt when the card's kind changed since it was last told (a person in the
 * board's menu, a repeated link search): the rules of the new kind. No «готово»/«сделано» — Claude may repeat it.
 */
export function kindNotice(t: Task): string {
  const ref = taskRef(t.id, t.title);
  return taskKind(t) === 'analysis'
    ? `QED: вид задачи ${ref} сменился: теперь ${TASK_KIND_LABEL.analysis} — код проекта не меняй, выводы пиши сразу в ${analysisPath(t.id)}.`
    : `QED: вид задачи ${ref} сменился: теперь ${TASK_KIND_LABEL.task} — правила анализа больше не действуют, код менять можно.`;
}

/**
 * What a session never told this task's kind (started before this version, a chat bound to the task later) hears when
 * the task is an analysis: its rules — without «сменился», nothing is known to have changed. An implementation needs
 * no word: such a session never had the rules of an analysis.
 */
export function analysisNotice(t: Task): string {
  return `QED: задача ${taskRef(t.id, t.title)} — ${TASK_KIND_LABEL.analysis}: код проекта не меняй, выводы пиши сразу в ${analysisPath(t.id)}.`;
}

/** The line of the hint without a task about work outside tasks: it goes into the table of contents (`qed log`; a chat's conclusions — `qed chat-notes` after it ends, T-176). */
export const OUTSIDE_TASKS_RULE =
  'Работа вне задач (починка, правило, договорённость) — строкой в оглавление решений: qed log "что изменилось и где" (--files до 5 ключевых файлов); когда чат закроют, важное из него QED выпишет туда сам — и в другой проект, если работа шла в его папке.';

/**
 * How a chat of the board starts a task (T-225): the board opens the task's own session, in its worktree; `qed start`
 * from the chat refuses. A terminal started by hand (no board) still starts it in place.
 */
export const BOARD_CHAT_START_RULE =
  'Начать задачу: qed open T-NNN (сразу в работу — с --now; разовый выбор среды, модели/профиля, провайдера и глубины — --agent, --model, --provider, --effort, точный id и уровни сверь через list_agents или qed agent --list, неуказанное берётся из настроек выбранной среды) — доска откроет её сессию в рабочей копии; в этом чате задачу не начинают (qed start откажет) и правок по ней не делают.';

/**
 * How a regular chat of the board (with or without a project) closes itself on explicit user request (T-335):
 * only when the user explicitly asked to close this chat, after every requested action is run and verified.
 */
export const BOARD_CHAT_CLOSE_RULE =
  'Закрыть этот чат сам (только если пользователь прямо попросил — например «заведи, запусти и закрой этот чат»): сначала выполни и проверь всё, о чём просил пользователь (например `qed new` и `qed open T-NNN --now`), затем вызови инструмент `close_chat` (MCP `qed`) или команду `qed close-chat`, напиши короткий итог без вопросов и строки «Тебе: …» и закончи ответ — доска закроет чат после конца ответа, а открытая сессия задачи продолжит работу. Без явной просьбы пользователя и при ошибке запуска чат не закрывай.';

/**
 * Native inter-chat communication & dispatcher rule for board chats (T-429): prevents bypassing the local HTTP API as a fake user.
 */
export const BOARD_PEER_CHAT_RULE =
  'Связь с другими открытыми чатами и задачами (и диспетчеризация задач — навык `qed-dispatch`): используй штатные инструменты MCP `qed` (`list_chats`, `read_chat`, `send_to_chat`, `watch_chat`) или CLI `qed chat`, а для ревью с возвратом итога — `qed review T-NNN --watch`; никогда не пиши в другие чаты прямым HTTP-запросом в `/api/sessions/:id/chat` от лица человека.';

export function peerChatRule(disabledSkills: readonly OptionalSkillName[] = []): string | null {
  return disabledSkills.includes('qed-dispatch') ? null : BOARD_PEER_CHAT_RULE;
}

/**
 * Context without a known task (a chat from the board too): project, tasks in work, how to start one, the consent rule.
 * `board` — a terminal the board opened (env `QED_SESSION`): a task starts in its own session (`BOARD_CHAT_START_RULE`).
 */
export function sessionStartHint(
  root: string,
  tasks: Task[],
  board = false,
  disabledSkills?: readonly OptionalSkillName[],
  boardSubagents = false,
  storage?: StorageContext,
  eventDrivenSubagents?: boolean,
): string {
  const doing = tasks.filter((t) => t.status === 'doing');
  const shown = doing.slice(0, HINT_MAX_TASKS).map((t) => taskRef(t.id, t.title));
  const more = doing.length > shown.length ? ` и ещё ${doing.length - shown.length}` : '';
  return [
    `QED: проект ${path.basename(root) || root}.`,
    doing.length ? `В работе: ${shown.join(', ')}${more}.` : 'В работе ничего.',
    board ? BOARD_CHAT_START_RULE : `Начать задачу: /${SKILL_TASK} T-NNN.`,
    `Прошлые решения — оглавление ${indexRef(root)}: строка на решение, запись целиком — .qed/decisions/<номер>.md.`,
    OUTSIDE_TASKS_RULE,
    consentRule(undefined, boardSubagents, eventDrivenSubagents),
    ASK_RULE,
    fileRule(disabledSkills),
    storageRule(storage),
    LARGE_OUTPUT_READ_RULE,
    ...(board ? [...(peerChatRule(disabledSkills) ? [peerChatRule(disabledSkills)!] : []), BOARD_CHAT_CLOSE_RULE] : []),
  ].join('\n');
}

/**
 * A task of a project asked for in a chat without a project (T-225: once Claude made one, started it from the chat and
 * edited the project's main checkout): made and opened with `--repo`, worked on in its own session — never here.
 */
export const LOOSE_TASK_RULE =
  'Задача проекта — qed new --repo <папка проекта>, затем qed open T-NNN --repo <папка проекта> (сразу в работу — с --now; разовый выбор среды, модели/профиля, провайдера и глубины — --agent, --model, --provider, --effort, сверь через list_agents или qed agent --list): работа идёт в её сессии, в рабочей копии; файлы проекта из этого чата не правят, qed start отсюда откажет.';

/**
 * Context of a chat without a project (T-200, its folder `looseChatsRoot`): no project, tasks and records there — no
 * hint of them; how it gets into a project; how a project's task is made and opened (T-225); the consent rule and the
 * questions, as in every chat.
 */
export function looseChatHint(
  root: string,
  board = false,
  disabledSkills?: readonly OptionalSkillName[],
  boardSubagents = false,
  storage?: StorageContext,
  eventDrivenSubagents?: boolean,
): string {
  return [
    `QED: чат без проекта — ты работаешь в папке ${root}: задач, записей решений и git здесь нет.`,
    'Нужен проект — человек перетащит строку этого чата в «Сессиях» доски на нужный проект: разговор продолжится в его папке.',
    LOOSE_TASK_RULE,
    consentRule(undefined, boardSubagents, eventDrivenSubagents),
    ASK_RULE,
    fileRule(disabledSkills),
    storageRule(storage),
    LARGE_OUTPUT_READ_RULE,
    ...(board ? [...(peerChatRule(disabledSkills) ? [peerChatRule(disabledSkills)!] : []), BOARD_CHAT_CLOSE_RULE] : []),
  ].join('\n');
}

/** The card of a known task; null — no task, no card, or one that does not read (`error` then says why). */
function readCard(root: string, task: string | null): { card: Task | null; error: string } {
  if (!task || !taskExists(root, task)) return { card: null, error: '' };
  try {
    return { card: readTask(root, task), error: '' };
  } catch (e) {
    return { card: null, error: (e as Error).message };
  }
}

/** Room the candidates keep in the session-start context before the card's notes and description give way. */
export const CANDIDATES_RESERVE_CHARS = 2500;
/** «Задача» of a task in work nearby is cut to this: what it changes, not its whole text. */
const NEARBY_GIST_CHARS = 200;

/** The table of contents to read: the main checkout's (the worktree's copy is as old as the worktree), else ours. */
export function indexRef(root: string): string {
  const main = mainCheckoutOf(root);
  return main === root ? '.qed/INDEX.md' : indexPath(main);
}

/** Lines of the main checkout's INDEX.md (the one with the records closed after a worktree was made); [] when there is none. */
function indexLines(root: string): string[] {
  try {
    return fs.readFileSync(indexPath(mainCheckoutOf(root)), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** A record line of INDEX.md as `qed index` writes it since T-059: the date, then the task. */
const INDEX_RECORD_LINE_RE = /^\d{4}-\d{2}-\d{2} · T-\d{3,}\b/;

/**
 * INDEX.md lines of records by the record's id (the first id of a line), and the lines of work outside tasks. A line of
 * the old format (`<date> · D-… · класс …`, before `qed index` ran again) is left out: the candidate gets a line made
 * like the new ones instead.
 */
function indexParts(root: string): { byId: Map<string, string>; outside: string[] } {
  const byId = new Map<string, string>();
  const outside: string[] = [];
  const outsideRe = new RegExp(`^\\d{4}-\\d{2}-\\d{2} · ${OUTSIDE_TASKS_LABEL} — `, 'u');
  for (const line of indexLines(root)) {
    const id = line.match(RECORD_ID_IN_TEXT_RE)?.[0];
    if (INDEX_RECORD_LINE_RE.test(line) && id && !byId.has(id)) byId.set(id, line);
    else if (outsideRe.test(line)) outside.push(line);
  }
  return { byId, outside };
}

/**
 * The cards as they stand now (SPEC §«Параллельная работа»): the main checkout's, and of a task with its own worktree — its copy there;
 * `own` stands for its task. Unreadable cards are left out.
 */
export function liveTasks(root: string, own?: Task | null): Task[] {
  const main = mainCheckoutOf(root);
  const inWorktrees = new Set(worktreeTaskIds(main));
  const out: Task[] = [];
  for (const t of listTasksSafe(main).tasks) {
    if (own && t.id === own.id) {
      out.push(own);
      continue;
    }
    let live = t;
    if (inWorktrees.has(t.id)) {
      try {
        const wt = worktreePath(main, t.id);
        if (taskExists(wt, t.id)) live = readTask(wt, t.id);
      } catch {
        /* the main copy stands in */
      }
    }
    out.push(live);
  }
  if (own && !out.some((t) => t.id === own.id)) out.push(own);
  return out;
}

export interface Nearby {
  task: Task;
  /** how it is linked to the task, from that task's side or this one's */
  how: string;
  /** its worktree — where its changes are; null — it works in the main checkout */
  folder: string | null;
}

/**
 * Tasks in work linked to `t` either way (SPEC §«Сессии, обработчики, живое состояние»): its parts and what it is part of, what it depends on and what
 * depends on it, «связана с» written in either card, a record both build on. At most LIMITS.nearbyTasks, the closest
 * links first. A link written only in the other card counts: the link search writes it into the new card alone.
 */
export function nearbyTasks(t: Task, live: readonly Task[], root: string): Nearby[] {
  const main = mainCheckoutOf(root);
  const inWorktrees = new Set(worktreeTaskIds(main));
  const mine = new Set((t.builds_on ?? []).map((b) => b.decision));
  const found: Array<Nearby & { rank: number }> = [];
  for (const o of live) {
    if (o.id === t.id || o.status !== 'doing') continue;
    const shared = (o.builds_on ?? []).find((b) => mine.has(b.decision))?.decision;
    const how: Array<[number, string | false]> = [
      [0, t.parent === o.id && `эта задача ${RELATION_LABEL.parent} неё`],
      [0, o.parent === t.id && `${RELATION_LABEL.parent} эту задачу`],
      [1, t.depends_on.includes(o.id) && `эта задача ${RELATION_LABEL.depends_on} неё`],
      [1, o.depends_on.includes(t.id) && `${RELATION_LABEL.depends_on} этой задачи`],
      [2, (t.related.includes(o.id) || o.related.includes(t.id)) && `${RELATION_LABEL.related} ней`],
      [3, !!shared && `${RELATION_LABEL.builds_on} ту же запись ${shared}`],
    ];
    const hit = how.find(([, h]) => h);
    if (!hit) continue;
    found.push({ task: o, how: hit[1] as string, folder: inWorktrees.has(o.id) ? worktreePath(main, o.id) : null, rank: hit[0] });
  }
  return found
    .sort((a, b) => a.rank - b.rank || b.task.updated.localeCompare(a.task.updated))
    .slice(0, LIMITS.nearbyTasks)
    .map(({ rank: _rank, ...n }) => n);
}

/** A task in work nearby: its number and title, how it is linked, its folder, the start of its «Задача». */
export function renderNearby(n: Nearby, short = false): string {
  const lines = [`- ${taskRef(n.task.id, n.task.title)} — ${n.how}${n.folder ? `; рабочая копия: ${n.folder}` : ''}`];
  if (short) return lines[0];
  const text = sectionLines(n.task.body, 'Задача').filter((l, i) => !(i === 0 && oneLine(l) === oneLine(n.task.title)));
  if (text.length) lines.push(`  ${shorten(text.join(' '), NEARBY_GIST_CHARS)}`);
  return lines.join('\n');
}

/** `header`, `rule` and `lines` as a block of the context; '' without lines. */
function block(header: string, rule: string, lines: string[]): string {
  return lines.length ? `\n\n${header}\n${rule}\n${lines.join('\n')}` : '';
}

/** The block of the task's pictures in the session-start context (T-094). No «готово»/«сделано» — Claude may repeat it. */
export const IMAGES_HEADER = '# Картинки задачи';
export const IMAGES_RULE =
  'Пользователь приложил их к задаче, когда её заводил, — это часть описания. ' +
  'Открой каждую инструментом Read до первого ответа, если ещё не видел их в этом разговоре.';

/**
 * The pictures of task `t` as lines of absolute paths (`.qed/images/T-NNN/` of the main checkout, whichever copy the
 * session runs in): Read shows a png, jpeg, gif or webp to Claude as the picture itself. '' — none.
 */
export function imagesBlock(root: string, t: Task): string {
  const dir = taskImagesDir(root, t.id);
  return block(IMAGES_HEADER, IMAGES_RULE, taskImageFiles(root, t.id).map((f) => `- ${path.join(dir, f)}`));
}

/**
 * Context of a session start (SPEC §«Сессии, обработчики, живое состояние»): the card, its pictures (paths to open), an analysis's «Суть», tasks in work nearby, the records the task
 * builds on as footings (the session reads them whole), up to LIMITS.startCandidates lines of the table of contents that
 * may concern it, and where the whole table of contents is — within LIMITS.additionalContextChars, from files alone
 * (no git, no AI). Without a readable card — the hint. `card` — the card the caller read already (null: none); omitted —
 * read here. What gives way when it does not fit, in order: the candidates beyond the room, from the end; the end of
 * the card's «Заметки», then of its description — while the candidates keep their room (up to CANDIDATES_RESERVE_CHARS);
 * the footings' «отвергнуто» and «почему опирается» (each keeps its line and where to read it); the gists of the tasks
 * nearby; at last the card's own tail (its fields and «Связи» alone over the limit). The footer — where the whole table
 * of contents is — always stays.
 */
export function sessionStartContext(
  root: string,
  task: string | null,
  out: HookResult,
  card?: Task | null,
  board = false,
  disabledSkills?: readonly OptionalSkillName[],
  boardSubagents = false,
  storage?: StorageContext,
): string {
  return sessionStart(root, task, out, card, board, 0, disabledSkills, boardSubagents, storage).text;
}

/** The context of a session start (`sessionStartContext`) and the records its lines «Может касаться» showed. */
export interface SessionStartShown {
  text: string;
  /** ids of the records among the candidates shown: the notice of the links found later does not repeat them (T-244) */
  candidates: string[];
}

export function sessionStart(
  root: string,
  task: string | null,
  out: HookResult,
  card?: Task | null,
  board = false,
  reserve = 0,
  disabledSkills?: readonly OptionalSkillName[],
  boardSubagents = false,
  storage?: StorageContext,
  eventDrivenSubagents?: boolean,
): SessionStartShown {
  let t: Task | null = card ?? null;
  if (card === undefined) {
    const read = readCard(root, task);
    if (read.error) out.stderr += `qed hook: карточка ${task} не читается (${read.error}), даю общую подсказку\n`;
    t = read.card;
  }
  if (!t) {
    return {
      text: isLooseRoot(root)
        ? looseChatHint(root, board, disabledSkills, boardSubagents, storage, eventDrivenSubagents)
        : sessionStartHint(root, listTasksSafe(root).tasks, board, disabledSkills, boardSubagents, storage, eventDrivenSubagents),
      candidates: [],
    };
  }
  const live = liveTasks(root, t);
  // in a task worktree the main checkout's records count too: an analysis closed there after the copy was made
  const { records } = listRecordsWithMain(root);
  const titleOf = withMainTitles(root, titleLookup(live, records));
  const gist = analysisGist(root, t, out);
  // the pictures never give way: they are the person's words about the task, and eight paths take under 1 000 characters
  const pics = imagesBlock(root, t);
  // the room the roles' registry takes after it (T-293): the whole context stays within Claude Code's limit
  const cap = LIMITS.additionalContextChars - reserve;

  // the blocks in their full and short forms: [nearby, footings, the records the task disputes, the neighbours' plans (T-239)]
  let forms: Array<[string, string, string, string]> = [['', '', '', '']];
  let found: Candidate[] = [];
  let settled: Record<string, string> = {};
  try {
    const near = nearbyTasks(t, live, root);
    const feet = footings(t, records);
    settled = conflictsSettled(t, records);
    const nearbyIn = (short: boolean) => block(NEARBY_HEADER, NEARBY_RULE, near.map((n) => renderNearby(n, short)));
    const feetIn = (short: boolean) => block(FOOTINGS_HEADER, FOOTINGS_RULE, feet.map((f) => renderFooting(f, records, root, titleOf, short)));
    const disputedIn = (short: boolean) => conflictBlock(t, settled, { pool: records, tasks: live, task: t.id, root, titleOf }, short);
    // the plans of the tasks in work beside it and the «чиню» marks (T-239): files only, no git
    let coordFull = '';
    let coordShort = '';
    try {
      coordFull = coordBlock(root, t, false, Date.now(), live).text;
      coordShort = coordBlock(root, t, true, Date.now(), live).text;
    } catch (e) {
      out.stderr += `qed hook: планы соседей: ${(e as Error).message}\n`;
    }
    forms = [
      [nearbyIn(false), feetIn(false), disputedIn(false), coordFull],
      [nearbyIn(false), feetIn(true), disputedIn(false), coordFull],
      [nearbyIn(true), feetIn(true), disputedIn(true), coordShort],
    ];
    const index = indexParts(root);
    found = startCandidates(t, records, { titleOf, indexLines: index.byId, outsideLines: index.outside, tasks: live, max: Infinity });
  } catch (e) {
    out.stderr += `qed hook: прошлые решения: ${(e as Error).message}\n`;
  }
  const all = found.map(renderCandidate);
  const cands = all.slice(0, LIMITS.startCandidates);
  const footer = records.length || all.length ? `\n\nПолное оглавление решений: ${indexRef(root)}\n${INDEX_SEARCH_RULE}\n${PAST_DECISIONS_HEADER}` : '';
  const candHead = `\n\n${CANDIDATES_HEADER}\n${CANDIDATES_RULE}\n`;
  const noteOf = openAnalysisNote(root);
  // the fullest form of the blocks that fits next to the card cut as far as it goes (the candidates may get no room)
  const sizeOf = ([n, f, d, c]: [string, string, string, string]) => pics.length + gist.length + n.length + f.length + d.length + c.length + footer.length;
  const [nearby, feet, disputed, coord] = forms.find((v) => renderCard(t, titleOf, { noteOf, settled, disabledSkills, boardSubagents, eventDrivenSubagents, storage, max: cap - sizeOf(v) }).length + sizeOf(v) <= cap) ?? forms[forms.length - 1];
  const fixed = pics.length + gist.length + nearby.length + feet.length + disputed.length + coord.length + footer.length;
  const want = cands.length ? candHead.length + cands.join('\n').length : 0;
  let text = renderCard(t, titleOf, { noteOf, settled, disabledSkills, boardSubagents, eventDrivenSubagents, storage, max: cap - fixed - Math.min(want, CANDIDATES_RESERVE_CHARS) });
  // поля карточки и «Связи» сами больше лимита — режем хвост карточки, лимит Claude Code (10 000) нарушать нельзя
  if (text.length + fixed > cap) text = `${text.slice(0, Math.max(0, cap - fixed - 2))} …`;

  // candidates in the room left, whole lines from the top; the ones beyond the room or the count are counted
  const moreLine = (n: number) => `… и ещё ${n} — в полном оглавлении`;
  let room = cap - text.length - fixed - candHead.length;
  const shown: string[] = [];
  for (const [i, line] of cands.entries()) {
    const left = all.length - i - 1;
    const more = left ? moreLine(left).length + 1 : 0;
    if (line.length + 1 + more > room) break;
    shown.push(line);
    room -= line.length + 1;
  }
  const fit = shown.length;
  if (shown.length && shown.length < all.length) shown.push(moreLine(all.length - shown.length));
  const ctx = text + pics + gist + nearby + coord + feet + disputed + (shown.length ? `${candHead}${shown.join('\n')}` : '') + footer;
  // the records of the lines shown — the ones beyond the room or the count the session has not seen
  const told = found.slice(0, fit).flatMap((c) => (c.record ? [c.record.id] : []));
  // the blocks themselves over the limit (dozens of footings): the tail goes
  return { text: ctx.length <= cap ? ctx : ctx.slice(0, cap - 2) + ' …', candidates: told };
}

// ---------- links that reach a session after its start (UserPromptSubmit, T-107) --------------

/** A hook whose wait for the links ran out holds no prompt for this long: Claude goes on without them meanwhile. */
const LINK_WAIT_PAUSE_MS = 5 * 60_000;

/**
 * The first line of a session-start context whose card's link search still runs (T-107): the board opened the session
 * at once («В работу»). No «готово»/«сделано» — Claude may repeat it.
 */
export function linksPendingNote(t: Task): string {
  return (
    `QED: связи задачи ${taskRef(t.id, t.title)} ещё ищутся. Обработчик QED держит сообщение пользователя до конца поиска (до минуты) ` +
    'и добавляет к нему найденное блоком «QED: поиск связей … закончился». Пока этого блока нет — сводку старта не давай и работу не начинай.'
  );
}

/** The search ran past the hook's wait: Claude starts without the links, they come with a later prompt. */
export function linksSlowNotice(t: Task): string {
  return `QED: связи задачи ${taskRef(t.id, t.title)} ищутся дольше минуты — начинай без них; найденное придёт с одним из следующих сообщений.`;
}

/** The search ended without links (Claude did not answer, its answer did not read): the card stays without them. */
export function linksFailedNotice(t: Task): string {
  return `QED: поиск связей задачи ${taskRef(t.id, t.title)} не удался — работай без связей; повторить поиск — кнопка «повторить» на карточке.`;
}

/**
 * The tasks `t` depends on that are not closed — what `qed start` would have stopped at (an analysis never holds; a
 * closed one with its branch not merged does), with their state; a card that is not there — «(не найдена)».
 */
export function openDependencyRefs(t: Task, live: readonly Task[]): string[] {
  const byId = new Map(live.map((x) => [x.id, x]));
  const out: string[] = [];
  for (const id of t.depends_on) {
    const d = byId.get(id);
    if (!d) out.push(`${id} (не найдена)`);
    else if (taskKind(d) === 'analysis') continue;
    else if (d.merge === 'pending') out.push(`${taskRef(d.id, d.title)} (${MERGE_LABEL.pending})`);
    else if (d.status !== 'done' && d.status !== 'dropped') out.push(`${taskRef(d.id, d.title)} (${TASK_STATUS_LABEL[d.status]})`);
  }
  return out;
}

/**
 * The records task `t` contradicts (`link_conflicts`) as a block of the context (T-177): each with the point it disputes
 * and what that stands on, a settled one in a line; '' — none.
 */
function conflictBlock(t: Task, settled: Readonly<Record<string, string>>, ctx: Parameters<typeof renderConflict>[2], short: boolean): string {
  return block(CONFLICTS_HEADER, CONFLICTS_RULE, (t.link_conflicts ?? []).map((c) => renderConflict(c, settled, ctx, short)));
}

/** The rendered footings of `t` whose record the task names in `ids` (the replaced one by its own id). */
function footingBlock(root: string, t: Task, records: DecisionRecord[], titleOf: TitleOf, ids: readonly string[] | null, short: boolean): string {
  const feet = footings(t, records).filter((f) => !ids || ids.includes(f.instead_of ?? f.record.id));
  return block(FOOTINGS_HEADER, FOOTINGS_RULE, feet.map((f) => renderFooting(f, records, root, titleOf, short)));
}

/**
 * What a session opened before the link search ended is told with the user's prompt once the card has its links
 * (T-107): the kind (an analysis — with its rule), the links as «Связи» of the start context shows them, the tasks it
 * depends on that are not closed (the start no longer stops at them — Claude asks), the footings to read whole, the
 * tasks in work nearby, and the lines «Может касаться» the links brought (T-244, `linkedCandidates`) — the start had
 * none of them: 37 % of the sessions start before the search ends, and 16 of 22 records the start missed were those
 * (T-191). `told` — the records the start's lines showed (`SessionFile.candidates_told`): not shown again. Within
 * LIMITS.additionalContextChars: the footings, then the tasks nearby give way to their short forms while the lines keep
 * up to CANDIDATES_RESERVE_CHARS; the lines beyond the room are counted. No «готово»/«сделано» — Claude may repeat it.
 */
export function linksFoundNotice(root: string, t: Task, out: HookResult, told: readonly string[] = []): string {
  const live = liveTasks(root, t);
  const { records } = listRecordsWithMain(root);
  const titleOf = withMainTitles(root, titleLookup(live, records));
  const kind = taskKind(t);
  const settled = conflictsSettled(t, records);
  const lines = cardLinkLines(t, titleOf, openAnalysisNote(root), settled);
  const open = openDependencyRefs(t, live);
  const head = [
    `QED: поиск связей задачи ${taskRef(t.id, t.title)} закончился — учти найденное до работы.`,
    `${TASK_FIELD_LABEL.kind}: ${TASK_KIND_LABEL[kind]}`,
    ...(kind === 'analysis' ? [analysisRule(t.id)] : []),
    ...(lines.length ? ['Связи:', ...lines] : ['Связи: нет']),
    ...(open.length
      ? [
          startedByTimer(t)
            ? `Не закрыты задачи, от которых она зависит: ${open.join(', ')} — отложенную задачу доска запустила по времени без них: не спрашивай.`
            : startedNow(t)
            ? `Не закрыты задачи, от которых она зависит: ${open.join(', ')} — задачу начали без них по слову пользователя: не спрашивай.`
            : `Не закрыты задачи, от которых она зависит: ${open.join(', ')} — спроси пользователя, начинать ли без них; согласие — заметкой в карточку (qed note).`,
        ]
      : []),
  ].join('\n');
  let forms: Array<[string, string, string]> = [['', '', '']];
  try {
    const near = nearbyTasks(t, live, root);
    const nearIn = (short: boolean) => block(NEARBY_HEADER, NEARBY_RULE, near.map((n) => renderNearby(n, short)));
    const disputedIn = (short: boolean) => conflictBlock(t, settled, { pool: records, tasks: live, task: t.id, root, titleOf }, short);
    forms = [
      [footingBlock(root, t, records, titleOf, null, false), disputedIn(false), nearIn(false)],
      [footingBlock(root, t, records, titleOf, null, true), disputedIn(false), nearIn(false)],
      [footingBlock(root, t, records, titleOf, null, true), disputedIn(true), nearIn(true)],
    ];
  } catch (e) {
    out.stderr += `qed hook: опоры и задачи рядом: ${(e as Error).message}\n`;
  }
  let cands: string[] = [];
  try {
    cands = linkedCandidates(root, t, records, live, titleOf, told);
  } catch (e) {
    out.stderr += `qed hook: прошлые решения: ${(e as Error).message}\n`;
  }
  const candHead = `\n\n${CANDIDATES_HEADER}\n${LINKED_CANDIDATES_RULE}\n`;
  const want = cands.length ? candHead.length + cands.join('\n').length : 0;
  const keep = Math.min(want, CANDIDATES_RESERVE_CHARS);
  const cap = LIMITS.additionalContextChars;
  const [feet, disputed, nearby] = forms.find(([f, d, n]) => head.length + f.length + d.length + n.length + keep <= cap) ?? forms[forms.length - 1];
  const fixed = head + feet + disputed + nearby;
  // the lines in the room left, whole ones from the top; the ones beyond it are counted
  let room = cap - fixed.length - candHead.length;
  const shown: string[] = [];
  for (const [i, line] of cands.entries()) {
    const left = cands.length - i - 1;
    const more = left ? linkedMoreLine(left).length + 1 : 0;
    if (line.length + 1 + more > room) break;
    shown.push(line);
    room -= line.length + 1;
  }
  if (shown.length && shown.length < cands.length) shown.push(linkedMoreLine(cands.length - shown.length));
  const text = fixed + (shown.length ? `${candHead}${shown.join('\n')}` : '');
  return text.length <= cap ? text : `${text.slice(0, cap - 2)} …`;
}

/** The rule of the lines «Может касаться» in the notice of the links found (`linksFoundNotice`). */
export const LINKED_CANDIDATES_RULE = 'Строки по найденным связям — на старте их не было. Открой записи, которые по теме (`.qed/decisions/<номер>.md`).';
const linkedMoreLine = (n: number) => `… и ещё ${n} — в полном оглавлении`;

/**
 * The lines «Может касаться» the links found after the start bring (T-244): the records of the tasks it is part of,
 * depends on, has as parts or is «связана с», the records and tasks its card names (the search's «Заметки» too) — up to
 * LIMITS.startCandidates, none the start's lines showed (`told`). Not the files and words: the card's text the start
 * had already, and they help least (8 % and 5 % of their lines, T-191).
 */
export function linkedCandidates(root: string, t: Task, records: DecisionRecord[], live: readonly Task[], titleOf: TitleOf, told: readonly string[]): string[] {
  const seen = new Set(told);
  return startCandidates(t, records, { titleOf, indexLines: indexParts(root).byId, tasks: live, max: Infinity })
    .filter((c) => c.record && !seen.has(c.record.id) && c.group <= CANDIDATE_GROUP.related)
    .slice(0, LIMITS.startCandidates)
    .map(renderCandidate);
}

/** Records the task came to build on after the session was told its footings (an analysis closed and tied to it). */
export function newFootingsNotice(root: string, t: Task, ids: readonly string[], out: HookResult): string {
  try {
    const { records } = listRecordsWithMain(root);
    const titleOf = withMainTitles(root, titleLookup(liveTasks(root, t), records));
    const full = footingBlock(root, t, records, titleOf, ids, false);
    const feet = full.length <= LIMITS.additionalContextChars - 200 ? full : footingBlock(root, t, records, titleOf, ids, true);
    if (!feet) return '';
    return `QED: у задачи ${taskRef(t.id, t.title)} новые опоры с начала сессии.${feet}`.slice(0, LIMITS.additionalContextChars);
  } catch (e) {
    out.stderr += `qed hook: новые опоры: ${(e as Error).message}\n`;
    return '';
  }
}

/** What the user's prompt tells the session of its card, and what the session knows after it. */
interface PromptTold {
  text: string;
  kind: TaskKind;
  links: LinksTold;
}

/**
 * The hook of this prompt waits for the board's link search (T-107): a session the board started, whose card has no
 * links, that was told none yet (its start had a card without them), and no other prompt's hook waits now — or waited
 * in vain a short while ago.
 */
export function holdsForLinks(env: NodeJS.ProcessEnv, prev: SessionFile | null, task: string, t: Task, now = Date.now()): boolean {
  if (t.linked || !boardPortOf(env)) return false;
  if (!prev || prev.task !== task || prev.links_told !== false) return false;
  const until = Date.parse(prev.links_wait_until ?? '');
  return !(Number.isFinite(until) && until > now);
}

/**
 * What the user's prompt tells the session of card `t` (SPEC §«Сессии, обработчики, живое состояние»): the links, once the search found them after the session
 * started (`linksFoundNotice`, the kind inside); else the change of the kind, a wait for the links that ran out or a
 * search that failed (`wait` — the board's answer), the footings added since the session last heard. A session from
 * before these fields (`links_told` / `footings_told` absent) is told no links and keeps its footings as known.
 */
export function promptTold(root: string, t: Task, prev: SessionFile | null, task: string, wait: LinkWaitResponse | null, out: HookResult): PromptTold {
  const kind = taskKind(t);
  const same = prev?.task === task;
  const ids = (t.builds_on ?? []).map((b) => b.decision);
  if (same && prev?.links_told === false && t.linked) return { text: linksFoundNotice(root, t, out, prev?.candidates_told), kind, links: { links: true, footings: ids } };
  const parts: string[] = [];
  const before = toldKind(prev, task);
  const kindText = before ? (kind !== before ? kindNotice(t) : '') : kind === 'analysis' ? analysisNotice(t) : '';
  if (kindText) parts.push(kindText);
  if (same && prev?.links_told === false && wait?.waited && !t.linked) parts.push(wait.linking ? linksSlowNotice(t) : linksFailedNotice(t));
  const known = same ? prev?.footings_told : undefined;
  const fresh = known ? ids.filter((id) => !known.includes(id)) : [];
  if (fresh.length) {
    const text = newFootingsNotice(root, t, fresh, out);
    if (text) parts.push(text);
  }
  return { text: parts.join('\n\n'), kind, links: { footings: ids } };
}

/** The session file after a prompt's wait for the links: what it was told then, over what other hooks wrote meanwhile. */
function patchTold(root: string, sid: string, task: string, kind: TaskKind, links: LinksTold): void {
  const cur = readSession(root, sid);
  if (!cur || cur.task !== task) return;
  const s: SessionFile = { ...cur, kind };
  if (typeof links.links === 'boolean') s.links_told = links.links;
  if (links.footings) s.footings_told = [...links.footings];
  if (links.waitUntil) s.links_wait_until = links.waitUntil;
  else if (links.waitUntil === null) delete s.links_wait_until;
  writeSession(root, s);
}

// ---------- records closed since the session last heard (UserPromptSubmit) -------------------

/** A record file written later than this is new to the session; an older record touched again (a merge) is not. */
const REWRITE_GRACE_MS = 24 * 3600_000;

/**
 * What the session is told on the user's prompt (SPEC §«Сессии, обработчики, живое состояние»): records of other tasks closed since `since` (its start, then
 * its last notice) — they reach the main checkout's `.qed/decisions/` when their task is closed and merged. A record
 * file is new by its time of change; one whose date is older than a day before `since` was only rewritten (a merge, a
 * «Пересмотрено»). '' — nothing new. No «готово»/«сделано» — Claude may repeat it.
 */
export function closedSinceNotice(root: string, task: string | null, since: string): string {
  const from = Date.parse(since);
  if (!Number.isFinite(from)) return '';
  const dir = recordsDir(mainCheckoutOf(root));
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return '';
  }
  const oldest = today(new Date(from - REWRITE_GRACE_MS));
  const fresh: DecisionRecord[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs <= from) continue;
      const r = parseRecordFile(file);
      if ((r.status === 'accepted' || r.status === 'provisional') && r.task !== task && r.date >= oldest) fresh.push(r);
    } catch {
      /* a file being written or broken: the next prompt sees it */
    }
  }
  if (!fresh.length) return '';
  fresh.sort((a, b) => (a.date === b.date ? b.id.localeCompare(a.id) : a.date < b.date ? 1 : -1));
  const titleOf: TitleOf = (id) => {
    try {
      const where = taskRootFor(root, id);
      return taskExists(where, id) ? readTask(where, id).title : undefined;
    } catch {
      return undefined;
    }
  };
  const shown = fresh.slice(0, LIMITS.closedNoticeRecords).map((r) => {
    const first = decisionLines(r, 1)[0];
    return `- ${r.id} «${oneLine(r.title)}» · ${taskRef(r.task, titleOf(r.task))}${first ? ` — ${shorten(first, LIMITS.decisionLineChars)}` : ''} (запись: ${recordFileRef(root, r)})`;
  });
  const left = fresh.length - shown.length;
  return [
    'QED: с начала сессии закрыты задачи — их записи решений могут касаться твоей работы:',
    ...shown,
    ...(left ? [`… и ещё ${left} — в оглавлении ${indexRef(root)}`] : []),
  ].join('\n');
}

// ---------- messages waiting in Claude Code's queue at a Stop -----------------------------------

/** The end of the transcript read at a Stop: the turn's own lines and the messages queued during it fit many times. */
export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Queued items not counted: what Claude Code queues itself (reports of background work, messages of other sessions —
 * each starts its turn with UserPromptSubmit, and some wait in the queue past the Stop) and slash commands (a skill
 * fires UserPromptSubmit when it is taken from the queue, a command of Claude Code itself starts no turn). A message of
 * the user that starts with pasted text (`<pasted_content …>`) is counted.
 */
const NOT_COUNTED_RE = /^\s*(?:<(?!pasted_content\b)[a-z][\w-]*[\s>]|\/)/i;

/** Queue operations that take a message out without starting a turn with it: into the running turn, to an agent, back into the input line (↑). */
const TAKEN_OUT = new Set(['remove', 'popAll', 'popOne']);

/**
 * How many messages the user typed while Claude worked still wait in Claude Code's queue at this Stop (SPEC §«Сессии, обработчики, живое состояние»).
 * Claude Code fires UserPromptSubmit for such a message right on Enter, mid-turn; a message the turn did not take in
 * between tool calls starts the next turn right after the Stop — with no hook event at all. The queue is read from the
 * session transcript (`transcript_path`): its `queue-operation` lines from the first line of this turn (`prompt_id`) on —
 * `enqueue` adds a message, `remove` / `popAll` / `popOne` (`TAKEN_OUT`) drop the one with the same text, `dequeue` the
 * oldest. Without `prompt_id` (Claude Code before the field) — from the end of the previous turn (its
 * `stop_hook_summary`). 0 — nothing waits, no transcript, or it does not read.
 */
export function queuedPrompts(payload: Payload): number {
  const tail = transcriptTail(payload);
  return tail ? queuedInTranscript(tail.text, tail.whole, tail.promptId) : 0;
}

/** The end of the session transcript a Stop reads (`TRANSCRIPT_TAIL_BYTES`); null — no transcript, or it does not read. */
export interface TranscriptTail {
  text: string;
  /** the whole transcript, else its end (starts inside a line) */
  whole: boolean;
  /** the turn's `prompt_id`; '' — Claude Code before the field */
  promptId: string;
}

export function transcriptTail(payload: Payload): TranscriptTail | null {
  const file = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
  if (!file || !path.isAbsolute(file)) return null;
  const promptId = typeof payload.prompt_id === 'string' && /^[\w-]{1,100}$/.test(payload.prompt_id) ? payload.prompt_id : '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      const got = fs.readSync(fd, buf, 0, len, size - len);
      return { text: buf.toString('utf8', 0, got), whole: len === size, promptId };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * The lines of this turn in the text read: from its first line (`promptId`), without it — from the end of the previous
 * turn (its `stop_hook_summary`); a turn begun before the text read — from the first whole line.
 */
function turnText(text: string, whole: boolean, promptId: string): string {
  let from = whole ? 0 : text.indexOf('\n') + 1;
  const turn = promptId ? text.indexOf(`"promptId":"${promptId}"`, from) : -1;
  if (turn >= 0) from = text.lastIndexOf('\n', turn) + 1;
  else if (!promptId || whole) {
    const end = text.lastIndexOf('"subtype":"stop_hook_summary"');
    if (end >= from) from = text.indexOf('\n', end) + 1 || text.length;
  }
  return text.slice(from);
}

/** `queuedPrompts` over the text read (`TranscriptTail`). */
export function queuedInTranscript(text: string, whole: boolean, promptId: string): number {
  const waiting: string[] = [];
  for (const line of turnText(text, whole, promptId).split('\n')) {
    if (!line.slice(0, 64).includes('"type":"queue-operation"')) continue;
    let op: Record<string, unknown>;
    try {
      op = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a line still being written
    }
    const content = typeof op.content === 'string' ? op.content : '';
    if (op.operation === 'enqueue') {
      if (!NOT_COUNTED_RE.test(content)) waiting.push(content);
    } else if (TAKEN_OUT.has(String(op.operation))) {
      const at = waiting.indexOf(content);
      if (at >= 0) waiting.splice(at, 1);
    } else if (op.operation === 'dequeue') waiting.shift();
  }
  return waiting.length;
}

/** The closing skill by its name in the Skill tool (`qed-done`, a plugin's `<plugin>:qed-done`). */
const CLOSING_SKILL_RE = /^(?:[\w-]+:)?qed-done$/;
/**
 * A step of the closing the skill qed-done runs — `qed class T-…`, `qed draft T-…`, `qed done T-…`, `qed validate D-…`
 * — as a command: at the start of the command line or after `&&`, `;`, `|`, `(` (env assignments before it allowed).
 * The words inside a string — `grep "qed done"`, a commit message, a test name — are no step: a session working on QED
 * itself mentions them all the time.
 */
const CLOSING_STEP_RE = /(?:^|[\n;&|(])\s*(?:[A-Za-z_]\w*=\S*\s+)*qed(?:\.cmd)?\s+(?:(?:class|draft|done)\s+T-\d|validate\s+(?:D-\d|\.qed[\\/]))/;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * This turn runs the closing of the task by the person's words (T-140): «закрой задачу» is a prompt like any, but
 * Claude takes the skill qed-done (the Skill tool) or runs a step of it — the work turns into the closing, and its
 * question on the way («выкладка не настроена — как выкладывать?») is no answer. Only Claude's own tool calls count:
 * a line of another kind (the request shape lists the skills) or of an agent (`isSidechain`) does not.
 */
export function closingInTranscript(text: string, whole: boolean, promptId: string): boolean {
  for (const line of turnText(text, whole, promptId).split('\n')) {
    if (!line.includes('"tool_use"') || !line.includes('qed')) continue;
    let e: { type?: unknown; isSidechain?: unknown; message?: { content?: unknown } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue; // a line still being written
    }
    if (e.type !== 'assistant' || e.isSidechain === true || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content as Array<{ type?: unknown; name?: unknown; input?: Record<string, unknown> }>) {
      if (b?.type !== 'tool_use' || !b.input) continue;
      if (b.name === 'Skill' && typeof b.input.skill === 'string' && CLOSING_SKILL_RE.test(b.input.skill.trim())) return true;
      if (SHELL_TOOLS.has(String(b.name)) && typeof b.input.command === 'string' && CLOSING_STEP_RE.test(b.input.command)) return true;
    }
  }
  return false;
}

// ---------- stop block ------------------------------------------------------------------------

/** Shown in the transcript as the hook's message and fed back to Claude: a fact, then what to do. */
export function stopReason(task: string, title?: string): string {
  return `QED: задача ${taskRef(task, title)} ещё открыта — записи решения нет. Закрой её через /${SKILL_DONE} или напиши пользователю, что осталось.`;
}

/** SPEC §«Сессии, обработчики, живое состояние»: block only when ALL hold — task known & doing, tree dirty, done marker, no record ≠ draft. Returns the task. */
function blockingTask(root: string, task: string | null, payload: Payload): Task | null {
  if (payload.stop_hook_active === true) return null;
  if (!task || !taskExists(root, task)) return null;
  const t = readTask(root, task);
  if (t.status !== 'doing') return null;
  const msg = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  if (!claimsDone(msg)) return null;
  if (listRecordsSafe(root).records.some((r) => r.task === task && r.status !== 'draft')) return null;
  let dirty = false;
  try {
    dirty = isDirty(root);
  } catch {
    dirty = false; // не git-репо — доказать «есть незакоммиченное» нечем
  }
  return dirty ? t : null;
}

export function shouldBlockStop(root: string, task: string | null, payload: Payload): boolean {
  return blockingTask(root, task, payload) !== null;
}

// ---------- entry --------------------------------------------------------------------------------

/**
 * The registry of the agent roles for a board's Claude Code session (T-293, src/shared/roles.ts): the enabled roles of
 * `~/.qed/settings.json` without the ones on the session's own model — on every SessionStart (start, resume, /clear,
 * compaction), so the roles live through them. A session of Codex or Antigravity has them in its thread's
 * instructions (they live through its compaction there), a live child subagent and a terminal outside the board have
 * none: '' then, as when no role is on.
 */
export function rolesBlock(env: NodeJS.ProcessEnv, out: HookResult): string {
  if (!env.QED_SESSION?.trim() || env.QED_SUBAGENT === '1') return '';
  if (env.QED_MODEL === 'codex' || env.QED_MODEL === 'antigravity') return '';
  try {
    // the hook's own environment names QED_HOME (a test, a second setup); else the process's (a test's disposable one)
    const file = settingsPath(env.QED_HOME ? env : process.env);
    const profiles = [...readProfiles(file), ...readProviderModelProfiles(file)];
    return rolesContext(readRoles(file), sessionChoiceFromEnv(env), profiles, providerNameOf(file), readSettings(file)).text;
  } catch (e) {
    out.stderr += `qed hook: роли агентов: ${(e as Error).message}\n`;
    return '';
  }
}

function disabledSkillsOf(env: NodeJS.ProcessEnv): OptionalSkillName[] {
  try {
    const file = settingsPath(env.QED_HOME ? env : process.env);
    return readSettings(file).disabled_skills ?? [];
  } catch {
    return [];
  }
}

function boardSubagentsOf(env: NodeJS.ProcessEnv): boolean {
  if (!env.QED_SESSION?.trim()) return false;
  try {
    const file = settingsPath(env.QED_HOME ? env : process.env);
    return readSettings(file).board_subagents !== false;
  } catch {
    return true;
  }
}

function eventDrivenSubagentsOf(env: NodeJS.ProcessEnv): boolean | undefined {
  if (!env.QED_SESSION?.trim()) return undefined;
  const model = env.QED_MODEL?.trim().toLowerCase();
  if (model !== 'codex' && model !== 'antigravity') return false;
  try {
    const file = settingsPath(env.QED_HOME ? env : process.env);
    return readSettings(file).subagent_delivery !== 'wait';
  } catch {
    return true;
  }
}

export async function runHook(eventName: string, stdinText: string, env: NodeJS.ProcessEnv = process.env): Promise<HookResult> {
  const out: HookResult = { stdout: '', stderr: '' };
  try {
    if (!(HOOK_EVENTS as readonly string[]).includes(eventName)) {
      out.stderr = `qed hook: неизвестное событие "${eventName}" (ожидалось ${HOOK_EVENTS.join('|')})\n`;
      return out;
    }
    const event = eventName as HookEvent;
    if (env.QED_HOOK_SKIP === '1') return out; // headless run spawned by qed itself (link/recover)
    const payload = parsePayload(stdinText);
    if (!payload) return out;
    if (subagentEvent(event, payload)) return out;
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null;
    if (env.QED_SUBAGENT === '1') {
      const sid = typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
      if (!sid || /[\\/]/.test(sid)) return out;
      if (isNestedRun(env, event, payload, sid, null)) return out;
      const switched = switchedConversation(env, event, payload, sid);
      const state = stateFor(event, payload, null, switched);
      const lastMessage =
        event === 'stop' && typeof payload.last_assistant_message === 'string'
          ? payload.last_assistant_message.slice(0, LIMITS.lastMessageChars)
          : event === 'stop-failure'
            ? stopFailureMessage(payload, 'claude')
            : undefined;
      const kinds = state === 'background' && event === 'stop' ? awaitedWork(payload) : undefined;
      const effectiveCwd = cwd ? path.resolve(cwd) : env.QED_REPO ? path.resolve(env.QED_REPO) : process.cwd();
      await postToServer(env, {
        event,
        session_id: sid,
        task: null,
        cwd: effectiveCwd,
        payload: { ...payload, qed_subagent: true },
        ...(state ? { state } : {}),
        ...(lastMessage ? { last_message: lastMessage } : {}),
        ...(state === 'background' && kinds?.length ? { background_kinds: kinds } : {}),
      });
      if (event === 'session-start') {
        const access = env.QED_SUBAGENT_ACCESS?.trim();
        const accessRule = access === 'read-only' ? SUBAGENT_READONLY_WARNING : access === 'sandbox' ? SUBAGENT_SANDBOX_RULE : '';
        const rules = [accessRule, LARGE_OUTPUT_READ_RULE].filter(Boolean).join('\n\n');
        if (rules) {
          out.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rules } }) + '\n';
        }
      }
      return out;
    }
    const root = resolveRoot(cwd, env);
    if (!root) {
      // нет .qed/ — молчим; с QED_TASK без .qed/ писать некуда. Откуда сообщение (T-314) — и без проекта
      if (event === 'user-prompt-submit' && userAnswered(event, payload)) {
        const origin = await originNote(env);
        if (origin) out.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: origin } }) + '\n';
      }
      return out;
    }
    const sid = typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
    if (!sid || /[\\/]/.test(sid)) return out;

    const prev = readSession(root, sid);
    if (isNestedRun(env, event, payload, sid, prev)) return out;
    const task = isTaskId(env.QED_TASK) ? env.QED_TASK : prev?.task ?? null;
    if (task) attachSession(root, task, sid, out);
    // The session is told the task's kind with the card at its start and, when it changed, on the user's next prompt;
    // a turn started by background work reporting back is no prompt of the user — the change waits for one.
    const told = event === 'session-start' || userAnswered(event, payload) ? readCard(root, task) : { card: null, error: '' };
    const kind = told.card ? taskKind(told.card) : undefined;
    // a Stop Claude goes on from — QED blocks it, or a message the user typed meanwhile waits in the queue — is no end
    // of the work; the queue is read last, right before the session file is written (a message typed just now counts)
    let blocked: Task | null = null;
    if (event === 'stop') {
      try {
        blocked = blockingTask(root, task, payload);
      } catch (e) {
        out.stderr += `qed hook: проверка остановки: ${(e as Error).message}\n`;
      }
    }
    // one read of the transcript's end: the queue, and whether this turn runs the closing (the answer, T-140)
    const tail = event === 'stop' && blocked === null ? transcriptTail(payload) : null;
    const queued = event === 'stop' && blocked === null && (tail ? queuedInTranscript(tail.text, tail.whole, tail.promptId) : 0) > 0;
    const closingTurn = !!tail && closingInTranscript(tail.text, tail.whole, tail.promptId);
    // what the sessions of the project's other tasks do and where they touch this one (T-239): the board's pass over the
    // branches and the fixes of «чиню» marks; told with any prompt, and at a Stop the session hands over to the user —
    // not one QED blocks already, a closing turn, a Stop a message waits after (it carries them), a Stop of a hook's block
    let alerts: Pending[] = [];
    if (task && (event === 'user-prompt-submit' || (event === 'stop' && blocked === null && !queued && !closingTurn && payload.stop_hook_active !== true))) {
      try {
        alerts = pendingAlerts(root, task);
      } catch (e) {
        out.stderr += `qed hook: планы соседей: ${(e as Error).message}\n`;
      }
    }
    const alertStop = event === 'stop' && alerts.length > 0;
    const goesOn = event === 'stop' && (blocked !== null || queued || alertStop);
    // records closed since the session last heard: told with the user's prompt, then the mark moves on; the session
    // start counts as heard — its context lists the records of that moment
    const heard = event === 'session-start' || userAnswered(event, payload);
    const stamp = new Date().toISOString();
    let closed = '';
    if (event === 'user-prompt-submit' && heard) {
      try {
        closed = closedSinceNotice(root, task, prev?.records_told_at ?? prev?.started ?? stamp);
      } catch (e) {
        out.stderr += `qed hook: закрытые записи: ${(e as Error).message}\n`;
      }
    }
    // What the session learns of its card's links and footings (T-107): its start sets the mark; the user's prompt tells
    // the links found since — at once, or after the hook waited for the board's search (the session file is patched then)
    const prompted = event === 'user-prompt-submit' && heard && !!told.card && !!task;
    const holds = prompted && holdsForLinks(env, prev, task!, told.card!);
    let tell = prompted && !holds ? promptTold(root, told.card!, prev, task!, null, out) : null;
    let linksNow: LinksTold = {};
    // the start's context before the session file: the file keeps which records its lines showed (T-244)
    let start: SessionStartShown | null = null;
    const roles = event === 'session-start' ? rolesBlock(env, out) : '';
    const disabledSkills = event === 'session-start' ? disabledSkillsOf(env) : [];
    const boardSubagents = event === 'session-start' ? boardSubagentsOf(env) : false;
    const eventDrivenSubagents = event === 'session-start' ? eventDrivenSubagentsOf(env) : undefined;
    const storage = event === 'session-start' ? storageContextOf(env) : undefined;
    try {
      if (event === 'session-start') start = sessionStart(root, task, out, told.card, !!env.QED_SESSION?.trim(), roles ? roles.length + 2 : 0, disabledSkills, boardSubagents, storage, eventDrivenSubagents);
    } catch (e) {
      out.stderr += `qed hook: контекст старта: ${(e as Error).message}\n`;
    }
    if (event === 'session-start' && told.card)
      linksNow = { links: told.card.linked, footings: (told.card.builds_on ?? []).map((b) => b.decision), waitUntil: null, candidates: start?.candidates ?? [] };
    else if (holds) linksNow = { waitUntil: new Date(Date.now() + LINK_WAIT_SEC * 1000 + LINK_WAIT_SLACK_MS).toISOString() };
    else if (tell) linksNow = tell.links;
    const kindNow = holds ? undefined : tell ? tell.kind : kind;
    const switched = switchedConversation(env, event, payload, sid);
    const session = updateSession(root, event, payload, prev, sid, task, cwd ? path.resolve(cwd) : root, kindNow, goesOn, heard ? stamp : undefined, linksNow, switched);
    if (task) noteAnswer(root, event, payload, sid, task, goesOn, closingTurn, out);
    // the hook knows the ask only from a Stop message and from the user's answer; '' tells the server to clear it
    const knowsAsk = event === 'user-prompt-submit' || (event === 'stop' && typeof payload.last_assistant_message === 'string');
    await postToServer(env, {
      event,
      session_id: sid,
      task,
      cwd: session.cwd,
      payload,
      state: session.state,
      last_message: session.last_message,
      ...(knowsAsk ? { last_ask: session.last_ask ?? '' } : {}),
      ...(session.state === 'background' && session.background_kinds?.length ? { background_kinds: session.background_kinds } : {}),
    });

    if (event === 'session-start') {
      if (told.error) out.stderr += `qed hook: карточка ${task} не читается (${told.error}), даю общую подсказку\n`;
      // a terminal the board opened (QED_SESSION) starts a task by `qed open`, not in itself (T-225)
      let ctx = [start?.text ?? '', roles].filter(Boolean).join('\n\n');
      // opened at once («В работу», T-107): the links come with the user's prompt — the session waits for them
      if (told.card && task && !told.card.linked && (await askLinking(env, root, task, 0, LINK_PROBE_MS))?.linking) ctx = `${linksPendingNote(told.card)}\n\n${ctx}`;
      out.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }) + '\n';
    } else if (event === 'user-prompt-submit') {
      // the card's news ride along with the prompt: `hookSpecificOutput.additionalContext` of UserPromptSubmit
      // (https://code.claude.com/docs/en/hooks, «UserPromptSubmit decision control»). The prompt of a card whose links are being
      // searched is held till the search ends (Claude Code waits for the hook, its `timeout` in settings.json is above
      // the wait): Claude starts with the links, not without them. A session never told this task's kind (started
      // before this version, a chat bound to the task later) hears the rules of an analysis, an implementation it just
      // learns silently — the board promises the change reaches Claude with the next prompt
      if (holds) {
        const wait = await askLinking(env, root, task!, LINK_WAIT_SEC);
        const card = wait?.waited ? (readCard(root, task).card ?? told.card!) : told.card!;
        tell = promptTold(root, card, prev, task!, wait, out);
        const pause = wait?.waited && wait.linking && !card.linked ? new Date(Date.now() + LINK_WAIT_PAUSE_MS).toISOString() : null;
        try {
          patchTold(root, sid, task!, tell.kind, { ...tell.links, waitUntil: pause });
        } catch (e) {
          out.stderr += `qed hook: файл сессии после ожидания связей: ${(e as Error).message}\n`;
        }
      }
      const origin = heard ? await originNote(env) : '';
      const notice = [origin, tell?.text ?? '', closed, alerts.map((a) => a.text).join('\n')].filter(Boolean).join('\n\n');
      if (notice) out.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notice } }) + '\n';
    } else if (blocked) {
      out.stdout = JSON.stringify({ decision: 'block', reason: stopReason(blocked.id, blocked.title) }) + '\n';
    } else if (alertStop) {
      out.stdout = JSON.stringify({ decision: 'block', reason: alerts.map((a) => a.text).join('\n') }) + '\n';
    }
    // told with the start context (its block «Планы соседей»), the prompt or the Stop: not told again
    try {
      if (task && event === 'session-start') markTold(root, task, pendingAlerts(root, task).map((a) => a.key));
      else if (task && alerts.length && (event === 'user-prompt-submit' || alertStop)) markTold(root, task, alerts.map((a) => a.key));
    } catch (e) {
      out.stderr += `qed hook: отметка услышанного: ${(e as Error).message}\n`;
    }
  } catch (e) {
    out.stderr += `qed hook: ${(e as Error).message}\n`;
  }
  return out;
}

export async function hookCommand(event: string): Promise<void> {
  const r = await runHook(event, readStdinSync(), process.env);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
}
