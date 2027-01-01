/**
 * Live state kept by the server: the session registry (pty-owned + hook-reported + file-sourced sessions)
 * and tolerant loaders for tasks/records across the main checkout and task worktrees (SPEC §«Сессии, обработчики, живое состояние», §«Параллельная работа»).
 */
import fs from 'node:fs';
import path from 'node:path';
import { END_REASON_KILLED, END_REASON_SHUTDOWN, isAgyEffort, isAnswerStyle, isCodexEffort, isIdleAsleep, type HookIngest, type SessionInfo } from '../shared/api.js';
import { apiErrorText, shorten } from '../shared/labels.js';
import { LIMITS, SESSION_STATES, awaitedWork, inputOriginOf, nowIso, stopAsk, stopFailureState, stopState, type DecisionRecord, type SessionFile, type SessionState, type Task } from '../shared/schema.js';
import { QED_DIR, findRepoRoot, parseRecordFile, parseRecordText, parseTaskFile, parseTaskText, recordsDir, tasksDir, worktreesDir } from '../shared/store.js';
import { isLiveState } from './graph.js';
import { isCompaction } from './hooks.js';
import { pidLooksLikeSession } from './proc.js';
import { GitHeadCache } from './gitcache.js';
import { gitAsync } from './gitasync.js';

export const END_REASON_RESTART = 'server restart';
export { END_REASON_KILLED, END_REASON_SHUTDOWN };
/** SessionEnd reasons after which the `claude` process keeps running and opens a new session (https://code.claude.com/docs/en/hooks, SessionEnd). */
export const CONTINUING_END_REASONS: ReadonlySet<string> = new Set(['clear', 'resume']);
/** Ended sessions kept in `list()` next to the live ones (the files and the registry keep everything). */
export const ENDED_KEEP = 20;
/** Upper bound for tombstones of removed sessions so long-lived servers stay bounded. */
export const TOMBSTONES_MAX = 2000;
/** Upper bound for the shared parsed-file text cache across projects and worktrees. */
export const PARSED_BY_TEXT_MAX = 2000;

const NEEDS_INPUT_TYPES = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

function ts(iso: string | undefined): number {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/** true when `cwd` is inside some `.qed/wt/<task>` worktree. */
export function cwdIsWorktree(cwd: string): boolean {
  const norm = cwd.replace(/\\/g, '/');
  return /\/\.qed\/wt\/[^/]+/.test(norm);
}

/** Comparable key of a repo root (case-insensitive on Windows); '' for «no repo». */
export function rootKey(root: string | null | undefined): string {
  if (!root) return '';
  const r = path.resolve(root);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function sameRoot(a: string | null | undefined, b: string | null | undefined): boolean {
  return rootKey(a) === rootKey(b);
}

/** Main-checkout root a path belongs to: the nearest `.qed/` above it, with a `.qed/wt/<task>` worktree mapped to its repo. */
export function mainRootOf(cwd: string): string | null {
  if (!cwd) return null;
  const found = findRepoRoot(cwd);
  if (!found) return null;
  const m = /^(.*?)[\\/]\.qed[\\/]wt[\\/][^\\/]+$/.exec(found);
  return m ? m[1] : found;
}

/** State implied by a hook event when `qed hook` did not send one (SPEC §«Сессии, обработчики, живое состояние»). */
export function deriveHookState(event: HookIngest['event'], current: SessionState | undefined, payload: Record<string, unknown>): SessionState | undefined {
  switch (event) {
    case 'session-start':
      // a compaction keeps what was: mid-turn Claude works on, while idle — or waiting for its background work — it waits
      if (isCompaction(event, payload)) return undefined;
      return current === 'running' ? 'running' : 'waiting';
    case 'user-prompt-submit':
      return 'running';
    case 'stop':
      return stopState(payload);
    case 'stop-failure':
      return stopFailureState(payload);
    case 'notification': {
      const t = typeof payload.notification_type === 'string' ? payload.notification_type : '';
      if (NEEDS_INPUT_TYPES.has(t)) return 'needs_input';
      // the Stop counted only work that reports back by itself (`awaitedWork`): the idle notice keeps the wait (T-077);
      // a stop on the limit too — nothing the user types goes through before the reset (T-100)
      if (t === 'idle_prompt') return current === 'background' || current === 'limit' ? undefined : 'waiting';
      return undefined;
    }
    case 'session-end':
      return 'ended';
  }
}

/** `last_ask` as stored: one line ≤ `LIMITS.askChars`; '' = Claude asks nothing (also for a non-string). */
export function askText(v: unknown): string {
  return typeof v === 'string' ? shorten(v, LIMITS.askChars) : '';
}

export function fileToInfo(f: SessionFile): SessionInfo {
  const info: SessionInfo = {
    session_id: f.session_id,
    task: f.task ?? null,
    // a state this server does not know was written by a newer `qed hook` of a live session; the restart scan still
    // ends it when no `claude` holds its pid
    state: SESSION_STATES.includes(f.state) ? f.state : 'running',
    started: f.started || f.updated || nowIso(),
    updated: f.updated || f.started || nowIso(),
    cwd: f.cwd || '',
    cols: 0,
    rows: 0,
    worktree: cwdIsWorktree(f.cwd || ''),
  };
  if (f.ended) info.ended = f.ended;
  if (f.end_reason) info.end_reason = f.end_reason;
  if (f.last_message) info.last_message = f.last_message;
  // a file of the old format has none; a conversation ended by /clear or /resume left its question behind
  const ask = askText(f.last_ask);
  if (ask && !(info.state === 'ended' && CONTINUING_END_REASONS.has(info.end_reason ?? ''))) info.last_ask = ask;
  if (typeof f.pid === 'number') info.pid = f.pid;
  if (typeof f.profile === 'string' && f.profile) info.profile = f.profile;
  if (f.prompt_fresh === true) info.prompt_fresh = true;
  if (isAnswerStyle(f.answer_style)) info.answer_style = f.answer_style;
  // a session on Codex (T-229): its thread, model and level
  if (f.agent === 'codex') {
    info.agent = 'codex';
    if (typeof f.codex_thread === 'string' && f.codex_thread) info.codex_thread = f.codex_thread;
    if (typeof f.codex_model === 'string' && f.codex_model) info.codex_model = f.codex_model;
    if (isCodexEffort(f.codex_effort)) info.codex_effort = f.codex_effort;
    if (typeof f.codex_provider === 'string' && f.codex_provider) info.codex_provider = f.codex_provider;
  }
  // a session on Antigravity (T-249, T-303): its conversation, model, provider and level
  if (f.agent === 'antigravity') {
    info.agent = 'antigravity';
    if (typeof f.agy_session === 'string' && f.agy_session) info.agy_session = f.agy_session;
    if (typeof f.agy_model === 'string' && f.agy_model) info.agy_model = f.agy_model;
    if (isAgyEffort(f.agy_effort)) info.agy_effort = f.agy_effort;
    if (typeof f.agy_provider === 'string' && f.agy_provider) info.agy_provider = f.agy_provider;
  }
  if (typeof f.parent_session === 'string' && f.parent_session) info.parent_session = f.parent_session;
  if (typeof f.account_id === 'string' && f.account_id) info.account_id = f.account_id;
  if (typeof f.subagent_desc === 'string' && f.subagent_desc) info.subagent_desc = f.subagent_desc;
  if (typeof f.subagent_depth === 'number' && Number.isInteger(f.subagent_depth) && f.subagent_depth > 0) info.subagent_depth = f.subagent_depth;
  if (f.chat === true && !info.task) info.chat = true;
  const kinds = kindList(f.background_kinds);
  if (info.state === 'background' && kinds) info.background_kinds = kinds;
  return info;
}

/** `background_kinds` as stored: the strings of a non-empty list; null — none. */
function kindList(v: unknown): string[] | null {
  const kinds = Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string' && k !== '') : [];
  return kinds.length ? kinds : null;
}

/**
 * What a session in `background` waits for (`background_kinds`): the kinds the hook sent (a Stop without them — the
 * server derives them from its payload, as the state), else the ones known; gone in any other state.
 */
function applyKinds(info: SessionInfo, kinds: unknown, ingest?: HookIngest): void {
  const next = kindList(kinds) ?? (ingest?.event === 'stop' && !ingest.state ? kindList(awaitedWork(ingest.payload ?? {})) : null);
  if (info.state !== 'background') delete info.background_kinds;
  else if (next) info.background_kinds = next;
}

export function infoToFile(s: SessionInfo): SessionFile {
  const f: SessionFile = { session_id: s.session_id, task: s.task, state: s.state, started: s.started, updated: s.updated, cwd: s.cwd };
  if (s.ended) f.ended = s.ended;
  if (s.end_reason) f.end_reason = s.end_reason;
  if (s.last_message) f.last_message = s.last_message;
  if (s.last_ask) f.last_ask = s.last_ask;
  if (s.state === 'background' && s.background_kinds?.length) f.background_kinds = [...s.background_kinds];
  if (typeof s.pid === 'number') f.pid = s.pid;
  if (s.profile) f.profile = s.profile;
  if (s.prompt_fresh) f.prompt_fresh = true;
  if (s.answer_style) f.answer_style = s.answer_style;
  if (s.agent === 'codex') {
    f.agent = 'codex';
    if (s.codex_thread) f.codex_thread = s.codex_thread;
    if (s.codex_model) f.codex_model = s.codex_model;
    if (s.codex_effort) f.codex_effort = s.codex_effort;
    if (s.codex_provider) f.codex_provider = s.codex_provider;
  }
  if (s.agent === 'antigravity') {
    f.agent = 'antigravity';
    if (s.agy_session) f.agy_session = s.agy_session;
    if (s.agy_model) f.agy_model = s.agy_model;
    if (s.agy_effort) f.agy_effort = s.agy_effort;
    if (s.agy_provider) f.agy_provider = s.agy_provider;
  }
  if (s.parent_session) f.parent_session = s.parent_session;
  if (s.account_id) f.account_id = s.account_id;
  if (s.subagent_desc) f.subagent_desc = s.subagent_desc;
  if (typeof s.subagent_depth === 'number' && s.subagent_depth > 0) f.subagent_depth = s.subagent_depth;
  if (s.chat === true && !s.task) f.chat = true;
  return f;
}

/**
 * The file the server writes for `s` over the one on disk (`prev`), keeping what only `qed hook` writes there:
 * `kind` — the task kind the session was told (for the same task only, as the hook itself reads it: a chat bound to a
 * task later was told nothing about it), `background_kinds` — while the state written stays `background`, and
 * `records_told_at` — up to when the session knows the closed records (without it the next prompt retells them all),
 * `links_told` / `footings_told` / `links_wait_until` — what it was told of its card's links and footings (T-107),
 * `candidates_told` — the records of its start's lines «Может касаться» (T-244),
 * `background_tasks` — the entries the last Stop listed (T-215): the diagnostics, and since when a monitor is listed.
 * On Windows the pid comes up to ~10 s after the start, after the SessionStart hook: a rewrite without `kind` would
 * leave the session without the change notice of the task kind.
 */
export function sessionFileOver(s: SessionInfo, prev: SessionFile | null): SessionFile {
  const f = infoToFile(s);
  if (prev && typeof prev.kind === 'string' && prev.kind && (prev.task ?? null) === (f.task ?? null)) f.kind = prev.kind;
  if (f.state === 'background' && !f.background_kinds && Array.isArray(prev?.background_kinds) && prev.background_kinds.length) f.background_kinds = [...prev.background_kinds];
  // up to when the session knows the closed records (the hook's mark): lost, its next prompt would retell them all
  if (typeof prev?.records_told_at === 'string' && prev.records_told_at) f.records_told_at = prev.records_told_at;
  // what the session was told of its card's links and footings (T-107): lost, the next prompt would tell them again
  if (prev && typeof prev.links_told === 'boolean' && (prev.task ?? null) === (f.task ?? null)) f.links_told = prev.links_told;
  if (prev && Array.isArray(prev.footings_told) && (prev.task ?? null) === (f.task ?? null)) f.footings_told = [...prev.footings_told];
  // the records of the start's lines «Может касаться» (T-244): lost, the notice of the links found would repeat them
  if (prev && Array.isArray(prev.candidates_told) && (prev.task ?? null) === (f.task ?? null)) f.candidates_told = [...prev.candidates_told];
  if (typeof prev?.links_wait_until === 'string' && prev.links_wait_until) f.links_wait_until = prev.links_wait_until;
  // the entries the last Stop listed (T-215): lost, a subscription would count as a fresh monitor again
  const entries = Array.isArray(prev?.background_tasks) ? prev.background_tasks.filter((e) => e !== null && typeof e === 'object') : [];
  if (entries.length) f.background_tasks = entries.map((e) => ({ ...e }));
  if (prev?.has_crons === true && isLiveState(f.state)) f.has_crons = true;
  if (prev?.chat === true && !f.task) f.chat = true;
  return f;
}

/**
 * Sessions known to the server. Rules:
 * - every session belongs to a repo root; `list()`/`liveFor()` see only the current root (task ids repeat across repos);
 * - pty-owned sessions (spawned here) are the truth for state after the pty exited: hooks/files cannot resurrect them;
 *   the first terminal `end_reason` wins and `crashed` is never downgraded to `ended`;
 * - an owned pty survives `/clear` and interactive `/resume`: a SessionEnd with such a reason makes the session `waiting`
 *   (Claude Code continues in the same process under a new session id), only the pty exit ends it;
 * - a hook never erases `task` (a later hook with task:null keeps the known task);
 * - `last_ask` (where Claude waits for the user) is set on Stop and gone once the user answers or the terminal's
 *   conversation is replaced (`applyAsk`); an ended session keeps it, like `last_message`;
 * - a session file applies to a known session only when strictly newer than what memory has;
 * - a removed (DELETE) session is tombstoned: late `ended` files/hooks do not re-add it, live events do;
 * - an end QED brought itself (`endAs`) keeps its reason whatever SessionEnd, the file or the exit say, and is no crash.
 */
export class SessionRegistry {
  private readonly map = new Map<string, SessionInfo>();
  private readonly owned = new Set<string>();
  /** session id → the main checkout of its project, as a path ('' — no project); compared by `rootKey` */
  private readonly roots = new Map<string, string>();
  private readonly tombstones = new Set<string>();
  /** removed child subagent ids (T-297): late hooks/files (even live ones) must never resurrect them as top-level sessions */
  private readonly subagentTombstones = new Set<string>();
  /** owned session id → the reason its coming end is recorded with (`endAs`) */
  private readonly endReasons = new Map<string, string>();
  /** alias session_id (issued by Claude Code after /clear or /resume inside an owned pty) → owner session_id */
  private readonly aliases = new Map<string, string>();
  private current = '';
  /** the current root as a path (`current` is its key) */
  private currentPath = '';
  /** the folder of the chats without a project (T-200) as a key and as a path; '' — none */
  private loose = '';
  private loosePath = '';

  /** Current repo root; sessions of other roots stay registered but hidden. */
  setRoot(root: string | null): void {
    this.current = rootKey(root);
    this.currentPath = root ? path.resolve(root) : '';
  }

  /**
   * The folder of the chats without a project (T-200, `looseChatsRoot`): its sessions belong to whatever project is
   * open — `list()`, `belongs()` — and are never another project's (`away()`).
   */
  setLoose(root: string): void {
    this.loose = rootKey(root);
    this.loosePath = path.resolve(root);
  }

  /** `root` is the folder of the chats without a project. */
  isLoose(root: string | null | undefined): boolean {
    return !!this.loose && !!root && rootKey(root) === this.loose;
  }

  /** The session is a chat without a project. */
  isLooseSession(id: string): boolean {
    return this.isLoose(this.roots.get(this.resolve(id)));
  }

  /** true when the session belongs to the current root — or to no project: such a chat is on every board (T-200). */
  belongs(id: string): boolean {
    const key = rootKey(this.roots.get(this.resolve(id)));
    return key === this.current || (!!this.loose && key === this.loose);
  }

  /**
   * The session `id` is of the project `root` from now on (T-200: a chat moved into a project or out of every one).
   * Its info's `cwd` and `loose` follow; false — not known here.
   */
  moveTo(id: string, root: string): boolean {
    const owner = this.resolve(id);
    const info = this.map.get(owner);
    if (!info) return false;
    this.roots.set(owner, path.resolve(root));
    info.cwd = path.resolve(root);
    if (this.isLoose(root)) info.loose = true;
    else delete info.loose;
    return true;
  }

  /** The main checkout of the session's project (where its card lives); undefined — not known here. */
  rootOf(id: string): string | undefined {
    return this.roots.get(this.resolve(id));
  }

  private rootFor(root: string | null | undefined): string {
    if (root === undefined) return this.currentPath;
    return root ? path.resolve(root) : '';
  }

  /**
   * Binds a new session id to a pty-owned session: hooks and session files for `alias` apply to `owner`, the UI keeps
   * one tab. A hook-only session already created for the alias is folded into the owner. false = not an owned owner.
   */
  alias(alias: string, owner: string): boolean {
    if (alias === owner || !this.owned.has(owner) || this.aliases.get(alias) === owner) return false;
    if (this.map.has(alias) && !this.owned.has(alias)) {
      this.map.delete(alias);
      this.roots.delete(alias);
    } else if (this.owned.has(alias)) return false;
    this.aliases.set(alias, owner);
    this.tombstones.delete(alias);
    this.subagentTombstones.delete(alias);
    return true;
  }

  /** Owner id of an alias, else the id itself. */
  resolve(id: string): string {
    return this.aliases.get(id) ?? id;
  }

  aliasesOf(owner: string): string[] {
    return [...this.aliases].filter(([, o]) => o === owner).map(([a]) => a);
  }

  private sorted(items: Iterable<SessionInfo>): SessionInfo[] {
    return [...items].sort((a, b) => ts(b.started) - ts(a.started) || (a.session_id < b.session_id ? -1 : 1));
  }

  /** Every session of the current root and every chat without a project (T-200), newest first. */
  listAll(): SessionInfo[] {
    const own = this.listAllIn(this.currentPath);
    if (!this.loose || this.loose === this.current) return own;
    return this.sorted([...own, ...this.listAllIn(this.loosePath)]);
  }

  /** Every session of the project `root`, newest first (`qed open` of a project the board does not show). Excludes child subagents (T-274). */
  listAllIn(root: string | null): SessionInfo[] {
    const key = rootKey(root);
    return this.sorted([...this.map.values()].filter((s) => !s.parent_session && rootKey(this.roots.get(s.session_id)) === key));
  }

  /**
   * Live sessions of the other projects — the server's own terminals (only those exist there: sessions known from hooks
   * and files are the open project's, `dropUnowned`), oldest first: `AppState.away` (T-030). Excludes child subagents (T-274).
   */
  away(): Array<{ info: SessionInfo; root: string }> {
    const out: Array<{ info: SessionInfo; root: string }> = [];
    for (const [id, info] of this.map) {
      if (info.parent_session) continue;
      const root = this.roots.get(id) ?? '';
      if (!this.owned.has(id) || !isLiveState(info.state) || rootKey(root) === this.current || this.isLoose(root)) continue;
      out.push({ info, root });
    }
    return out.sort((a, b) => ts(a.info.started) - ts(b.info.started) || (a.info.session_id < b.info.session_id ? -1 : 1));
  }

  /** Direct child subagent sessions of `parentId` (T-274), oldest first. */
  childrenOf(parentId: string): SessionInfo[] {
    const owner = this.resolve(parentId);
    const out: SessionInfo[] = [];
    for (const s of this.map.values()) if (s.parent_session === owner) out.push(s);
    return out.sort((a, b) => ts(a.started) - ts(b.started) || (a.session_id < b.session_id ? -1 : 1));
  }

  /** Count of currently live direct child subagent sessions of `parentId` (T-274). */
  subagentCount(parentId: string): number {
    const owner = this.resolve(parentId);
    let n = 0;
    for (const s of this.map.values()) if (s.parent_session === owner && isLiveState(s.state)) n++;
    return n;
  }

  /** Live and recent child subagent sessions belonging to the current root (or loose chats), for UI live layers (T-274). */
  subagents(): SessionInfo[] {
    const all = this.sorted([...this.map.values()].filter((s) => !!s.parent_session && this.belongs(s.session_id)));
    let ended = 0;
    return all.filter((s) => isLiveState(s.state) || ended++ < 50);
  }

  /** Live and idle-asleep sessions of the current root plus the `ENDED_KEEP` most recent ended ones, newest first. */
  list(): SessionInfo[] {
    const all = this.listAll();
    let ended = 0;
    return all.filter((s) => isLiveState(s.state) || isIdleAsleep(s) || ended++ < ENDED_KEEP);
  }

  get(id: string): SessionInfo | undefined {
    return this.map.get(this.resolve(id));
  }

  has(id: string): boolean {
    return this.map.has(this.resolve(id));
  }

  isOwned(id: string): boolean {
    return this.owned.has(this.resolve(id));
  }

  /** Live session of the current root for a task (prefers pty-owned). */
  liveFor(task: string): SessionInfo | undefined {
    return this.liveForIn(this.currentPath, task);
  }

  /** Live session of the project `root` for a task (prefers pty-owned): task ids repeat across projects. */
  liveForIn(root: string | null, task: string): SessionInfo | undefined {
    const key = rootKey(root);
    let found: SessionInfo | undefined;
    for (const s of this.map.values()) {
      if (s.parent_session || s.task !== task || !isLiveState(s.state) || rootKey(this.roots.get(s.session_id)) !== key) continue;
      if (this.owned.has(s.session_id)) return s;
      found ??= s;
    }
    return found;
  }

  /** Live sessions of the current root. */
  live(): SessionInfo[] {
    return this.listAll().filter((s) => isLiveState(s.state));
  }

  /** Every live session known to this server across all projects (open project, loose chats, away projects). */
  liveEverywhere(): SessionInfo[] {
    const out: SessionInfo[] = [];
    for (const s of this.map.values()) if (isLiveState(s.state)) out.push(s);
    return out;
  }

  /**
   * The coming end of the live owned session `id` is recorded as `reason`, whatever SessionEnd, its file or the pty exit
   * report, and an exit with any code is no crash: QED typed `/exit` into it (its task got closed). A Stop or a
   * SessionStart before that end takes it back — a turn ran, the `/exit` did not take. false — not live and owned.
   */
  endAs(id: string, reason: string): boolean {
    const owner = this.resolve(id);
    const cur = this.map.get(owner);
    if (!cur || !this.owned.has(owner) || cur.exit_code !== undefined || !isLiveState(cur.state)) return false;
    this.endReasons.set(owner, reason);
    return true;
  }

  /** Takes an `endAs` back: the `/exit` never reached Claude Code. */
  keepRunning(id: string): void {
    this.endReasons.delete(this.resolve(id));
  }

  /** Registers a pty-owned session of `root` (default: the current root). */
  register(info: SessionInfo, root?: string | null): SessionInfo {
    this.tombstones.delete(info.session_id);
    this.subagentTombstones.delete(info.session_id);
    // a past chat continued under an id an earlier terminal went on from (/clear): the id is its own session again
    this.aliases.delete(info.session_id);
    this.map.set(info.session_id, info);
    this.owned.add(info.session_id);
    this.roots.set(info.session_id, this.rootFor(root));
    if (this.isLoose(this.rootFor(root))) info.loose = true;
    else delete info.loose;
    return info;
  }

  /** Restores a previously registered session snapshot (e.g. when a background resume aborts before launch, T-427). */
  restore(info: SessionInfo, root: string | undefined, owned: boolean): void {
    this.tombstones.delete(info.session_id);
    this.subagentTombstones.delete(info.session_id);
    this.map.set(info.session_id, info);
    if (owned) this.owned.add(info.session_id);
    else this.owned.delete(info.session_id);
    if (root !== undefined) {
      const resolved = this.rootFor(root);
      this.roots.set(info.session_id, resolved);
      if (this.isLoose(resolved)) info.loose = true;
      else delete info.loose;
    }
  }

  /** Applies a `POST /hook` body; `root` = repo of a session seen for the first time (default: the current root). */
  applyHook(ingest: HookIngest, root?: string | null): SessionInfo | null {
    const id = this.resolve(ingest.session_id);
    const now = nowIso();
    const cur = this.map.get(id);
    const payload = ingest.payload ?? {};
    const explicit = ingest.state && SESSION_STATES.includes(ingest.state) ? ingest.state : undefined;
    if (!cur) {
      if (this.subagentTombstones.has(id)) return null;
      const state = explicit ?? deriveHookState(ingest.event, undefined, payload) ?? 'waiting';
      if (this.tombstones.has(id) && !isLiveState(state)) return null;
      this.tombstones.delete(id);
      const info: SessionInfo = {
        session_id: id,
        task: ingest.task ?? null,
        state,
        started: now,
        updated: now,
        cwd: ingest.cwd ?? '',
        cols: 0,
        rows: 0,
        worktree: cwdIsWorktree(ingest.cwd ?? ''),
      };
      applyMessage(info, ingest, payload);
      applyKinds(info, ingest.background_kinds, ingest);
      if (ingest.event === 'session-end') endInfo(info, payload, now);
      this.map.set(id, info);
      this.roots.set(id, this.rootFor(root));
      return info;
    }
    const owned = this.owned.has(id);
    if (owned && cur.exit_code !== undefined) {
      // pty already exited: the exit is the truth; keep only the last message
      applyMessage(cur, ingest, payload);
      applyKinds(cur, undefined);
      return cur;
    }
    // a compaction begins no turn and ends none (T-119): the state stays the server's — it knows of an Esc no hook told
    let state = (isCompaction(ingest.event, payload) ? undefined : explicit) ?? deriveHookState(ingest.event, cur.state, payload);
    // a turn ended or a conversation started after `endAs`: the `/exit` did not take, the session goes on
    if (ingest.event === 'stop' || ingest.event === 'stop-failure' || ingest.event === 'session-start') this.endReasons.delete(id);
    if (ingest.event === 'session-end') {
      if (owned && CONTINUING_END_REASONS.has(endReason(payload))) state = 'waiting'; // /clear or /resume: same process, new session id
      else endInfo(cur, payload, now, this.endReasons.get(id));
    }
    if (state) cur.state = state;
    if (ingest.event === 'session-start' && isLiveState(cur.state)) {
      // resumed (`claude --resume`, source=resume): the earlier end no longer holds
      delete cur.ended;
      delete cur.end_reason;
    }
    if (ingest.task) cur.task = ingest.task;
    if (!owned && ingest.cwd) {
      cur.cwd = ingest.cwd;
      cur.worktree = cwdIsWorktree(ingest.cwd);
    }
    applyMessage(cur, ingest, payload);
    applyKinds(cur, ingest.background_kinds, ingest);
    cur.updated = now;
    return cur;
  }

  /**
   * Applies a `.qed/sessions/<id>.json` file (watcher or startup scan); `root` = repo of the checkout the file lives in.
   * `restart: true` = startup: live states without a living `claude`-like pid become `ended` («server restart»).
   */
  applyFile(f: SessionFile, root?: string | null, opts: { restart?: boolean; checkPid?: boolean } = {}): SessionInfo | null {
    if (!f || typeof f.session_id !== 'string' || !f.session_id) return null;
    const id = this.resolve(f.session_id); // the file of an alias id (written by the hook) describes the owner's pty
    const cur = this.map.get(id);
    const owned = this.owned.has(id);
    const next = fileToInfo(f);
    const check = !owned && (opts.restart || (opts.checkPid && next.pid !== undefined));
    const stale = check && isLiveState(next.state) && !pidLooksLikeSession(next.pid);
    if (stale) {
      next.state = 'ended';
      next.ended = nowIso();
      next.end_reason = END_REASON_RESTART;
    }
    if (!cur) {
      if (this.subagentTombstones.has(id)) return null;
      const info = next;
      if (this.tombstones.has(id) && !isLiveState(info.state)) return null;
      this.tombstones.delete(id);
      this.map.set(id, info);
      this.roots.set(id, this.rootFor(root));
      if (this.isLoose(this.rootFor(root))) info.loose = true;
      return info;
    }
    if (this.owned.has(id) && cur.exit_code !== undefined) return null;
    // A pid can die without another file write. An older file must never end a different, resumed process.
    const fileAt = ts(f.updated);
    const knownAt = ts(cur.updated);
    // Files have one-second timestamps. A resumed external process can publish its new PID in the same second.
    const changedProcess = check && fileAt === knownAt && (
      (next.pid !== undefined && cur.pid !== next.pid) || (isLiveState(cur.state) && !isLiveState(next.state))
      || (next.pid && isLiveState(next.state) && cur.end_reason === END_REASON_RESTART));
    if (fileAt <= knownAt && !changedProcess && !(stale && cur.pid === f.pid && isLiveState(cur.state))) return null;
    if (owned && next.state === 'ended' && CONTINUING_END_REASONS.has(next.end_reason ?? '')) {
      cur.state = 'waiting'; // the hook wrote `ended` for /clear or /resume while the pty keeps running
    } else {
      cur.state = next.state;
      if (next.ended) cur.ended = next.ended;
      else if (!owned && isLiveState(next.state)) delete cur.ended;
      const reason = (!isLiveState(next.state) && this.endReasons.get(id)) || next.end_reason;
      if (reason) cur.end_reason = reason;
      else if (!owned && isLiveState(next.state)) delete cur.end_reason;
    }
    if (next.task) cur.task = next.task;
    if (next.last_message) cur.last_message = next.last_message;
    // the file is the hook's snapshot: no `last_ask` in it = the user answered or Claude asks nothing
    if (next.last_ask) cur.last_ask = next.last_ask;
    else delete cur.last_ask;
    applyKinds(cur, next.background_kinds);
    if (!owned) {
      if (next.cwd) cur.cwd = next.cwd;
      cur.worktree = cwdIsWorktree(cur.cwd);
      if (next.pid !== undefined) cur.pid = next.pid;
    }
    cur.updated = next.updated;
    return cur;
  }

  /**
   * Records the pty exit once; a second exit (real exit after kill/shutdown already recorded) is ignored → null.
   * `crashed` is never downgraded; an `end_reason` recorded earlier (hook SessionEnd, kill, shutdown) is kept.
   * An end planned by `endAs` is that end with any exit code: `ended` with its reason.
   */
  markExit(id: string, exitCode: number, opts: { killed?: boolean; reason?: string } = {}): SessionInfo | null {
    const cur = this.map.get(id);
    if (!cur || cur.exit_code !== undefined) return null;
    const now = nowIso();
    const planned = this.endReasons.get(id);
    this.endReasons.delete(id);
    const crashed = !planned && !opts.killed && exitCode !== 0;
    cur.state = crashed || cur.state === 'crashed' ? 'crashed' : 'ended';
    cur.exit_code = exitCode;
    cur.ended ??= now;
    const reason = opts.reason ?? (opts.killed ? END_REASON_KILLED : exitCode === 0 ? 'exit' : `exit ${exitCode}`);
    if (planned) cur.end_reason = planned;
    else if (!cur.end_reason) cur.end_reason = reason;
    else if (crashed) cur.end_reason = `${cur.end_reason} (exit ${exitCode})`;
    cur.updated = now;
    return cur;
  }

  /** Marks a pty-owned session as crashed before it ever ran (spawn error). */
  markSpawnError(id: string, message: string): SessionInfo | null {
    const cur = this.map.get(id);
    if (!cur) return null;
    const now = nowIso();
    cur.state = 'crashed';
    cur.exit_code = -1;
    cur.ended = now;
    cur.end_reason = message;
    cur.updated = now;
    return cur;
  }

  resize(id: string, cols: number, rows: number): SessionInfo | null {
    const cur = this.map.get(id);
    if (!cur) return null;
    cur.cols = cols;
    cur.rows = rows;
    return cur;
  }

  private addTombstone(id: string): void {
    this.tombstones.delete(id);
    this.tombstones.add(id);
    while (this.tombstones.size > TOMBSTONES_MAX) {
      const oldest = this.tombstones.values().next().value;
      if (oldest === undefined) break;
      this.tombstones.delete(oldest);
    }
  }

  private addSubagentTombstone(id: string): void {
    this.subagentTombstones.delete(id);
    this.subagentTombstones.add(id);
    while (this.subagentTombstones.size > TOMBSTONES_MAX) {
      const oldest = this.subagentTombstones.values().next().value;
      if (oldest === undefined) break;
      this.subagentTombstones.delete(oldest);
    }
  }

  remove(id: string): boolean {
    const wasChild = !!this.map.get(id)?.parent_session;
    const had = this.map.delete(id);
    this.owned.delete(id);
    this.roots.delete(id);
    this.endReasons.delete(id);
    if (had) {
      this.addTombstone(id);
      if (wasChild) this.addSubagentTombstone(id);
    }
    for (const a of this.aliasesOf(id)) {
      this.aliases.delete(a);
      if (had) {
        this.addTombstone(a); // a late `ended` hook/file of the new id must not re-add it either
        if (wasChild) this.addSubagentTombstone(a);
      }
    }
    return had;
  }

  /** Drops non-owned sessions of every root (used when switching repos; files are re-read on return); owned ptys keep running. */
  dropUnowned(): void {
    for (const id of [...this.map.keys()]) {
      if (this.owned.has(id)) continue;
      this.map.delete(id);
      this.roots.delete(id);
    }
  }
}

function endReason(payload: Record<string, unknown>): string {
  return typeof payload.reason === 'string' && payload.reason ? payload.reason : 'session-end';
}

function applyMessage(info: SessionInfo, ingest: HookIngest, payload: Record<string, unknown>): void {
  if (typeof ingest.last_message === 'string') info.last_message = ingest.last_message.slice(0, LIMITS.lastMessageChars);
  else if (ingest.event === 'stop' && typeof payload.last_assistant_message === 'string')
    info.last_message = payload.last_assistant_message.slice(0, LIMITS.lastMessageChars);
  // a StopFailure without the hook's own text: the error Claude Code shows, in Russian (T-100)
  else if (ingest.event === 'stop-failure' && typeof payload.last_assistant_message === 'string')
    info.last_message = apiErrorText(payload.last_assistant_message).slice(0, LIMITS.lastMessageChars);
  applyAsk(info, ingest, payload);
}

/** /clear or /resume: the terminal now shows another conversation, a question from the old one is not pending. */
function conversationReplaced(ingest: HookIngest, payload: Record<string, unknown>): boolean {
  if (ingest.event === 'session-start') return payload.source === 'clear';
  return ingest.event === 'session-end' && CONTINUING_END_REASONS.has(endReason(payload));
}

/**
 * `last_ask` (SPEC §«Сессии, обработчики, живое состояние»): the user answered (user-prompt-submit) or the conversation was replaced → gone, whatever the
 * hook sent; otherwise the hook's value ('' = Claude asks nothing); no value from the hook (an older `qed hook`) →
 * on Stop it is taken from the message itself (`stopAsk`); other events (and a Stop without the message, as `qed hook` does
 * in the session file) leave it as is. A turn started by background work reporting back (`<task-notification>`) is
 * no answer: the hook's value decides, and the open question stays.
 */
function applyAsk(info: SessionInfo, ingest: HookIngest, payload: Record<string, unknown>): void {
  let ask: string | undefined;
  if ((ingest.event === 'user-prompt-submit' && inputOriginOf(payload) === 'human') || conversationReplaced(ingest, payload)) ask = '';
  else if (typeof ingest.last_ask === 'string') ask = ingest.last_ask;
  else if (ingest.event === 'stop' && typeof payload.last_assistant_message === 'string') ask = stopAsk(payload) ?? '';
  if (ask === undefined) return;
  const text = askText(ask);
  if (text) info.last_ask = text;
  else delete info.last_ask;
}

/** `reason` — the one `endAs` planned: it wins over the hook's. */
function endInfo(info: SessionInfo, payload: Record<string, unknown>, now: string, reason?: string): void {
  info.ended = now;
  info.end_reason = reason ?? endReason(payload);
}

// ---------- tolerant loaders (main checkout + worktrees) ----------------------------------

export interface Problem {
  file: string;
  message: string;
}

/** Existing task worktrees under `.qed/wt/*` that carry their own `.qed/`. */
export function worktreeRoots(root: string): string[] {
  const dir = worktreesDir(root);
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const wt = path.join(dir, name);
    try {
      if (fs.statSync(wt).isDirectory() && fs.existsSync(path.join(wt, QED_DIR))) out.push(wt);
    } catch {
      /* vanished */
    }
  }
  return out;
}

/**
 * A file written this recently may be written again within the same tick of its write time (~1 ms on NTFS) with the
 * same size: its parse is not trusted until it is older (git's «racily clean» index entries).
 */
const PARSED_RACY_MS = 100;

interface ParsedEntry<T> {
  stamp: string;
  /** the write time was older than {@link PARSED_RACY_MS} when it was parsed */
  settled: boolean;
  value?: T;
  error?: string;
}

/**
 * The parsed `*.md` files of folders, kept while a file has the same size, write time and file id: every state and
 * every card event read all cards and records of all checkouts — ~100 ms of YAML on the event loop per state with five
 * checkouts (T-054); now a stat per file and a parse per change. The store writes through a temp file and a rename (a
 * new file id), an edit in place moves the write time. A file that does not parse stays a problem until it changes.
 * The objects are shared: the loaders below hand out copies.
 */
class ParsedFiles<T extends { path: string }> {
  private readonly dirs = new Map<string, Map<string, ParsedEntry<T>>>();
  /**
   * The last good parse of each file name with its text (T-208): a worktree's copy of a card or record is mostly the
   * main checkout's, byte for byte — a new worktree's ~400 copies took ~100 ms of YAML at once; the same text under the
   * same name is the same card, at another path.
   */
  private readonly byText = new Map<string, { text: string; value: T }>();

  constructor(
    private readonly parseFile: (file: string) => T,
    private readonly parseText: (text: string, file: string) => T,
  ) {}

  /** `parseFile` of `file`, or the parse of the same text under the same name; throws as `parseFile` does. */
  private parse(file: string): T {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return this.parseFile(file); // its own error
    }
    const name = path.basename(file);
    const kept = this.byText.get(name);
    if (kept && kept.text === text) {
      this.byText.delete(name);
      this.byText.set(name, kept);
      return { ...kept.value, path: file };
    }
    const value = this.parseText(text, file);
    // the file name check of `parseFile` (the id is the name): a mismatch — its own error, word for word
    if ((value as { id?: unknown }).id !== path.basename(file, '.md')) return this.parseFile(file);
    this.byText.delete(name);
    this.byText.set(name, { text, value });
    while (this.byText.size > PARSED_BY_TEXT_MAX) {
      const oldest = this.byText.keys().next().value;
      if (oldest === undefined) break;
      this.byText.delete(oldest);
    }
    return value;
  }

  list(dir: string, problems: Problem[]): T[] {
    if (!fs.existsSync(dir)) {
      this.dirs.delete(dir);
      return [];
    }
    const before = this.dirs.get(dir);
    const now = new Map<string, ParsedEntry<T>>();
    const out: T[] = [];
    for (const f of fs.readdirSync(dir).sort()) {
      if (!f.endsWith('.md')) continue;
      const file = path.join(dir, f);
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(file, { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (!st) continue; // gone since the listing
      const stamp = `${st.size}|${st.mtimeMs}|${st.ino}`;
      let entry = before?.get(f);
      if (!entry || entry.stamp !== stamp || !entry.settled) {
        const settled = Date.now() - st.mtimeMs > PARSED_RACY_MS;
        try {
          entry = { stamp, settled, value: this.parse(file) };
        } catch (e) {
          entry = { stamp, settled, error: (e as Error).message };
        }
      }
      now.set(f, entry);
      if (entry.error !== undefined) problems.push({ file, message: entry.error });
      else out.push(entry.value as T);
    }
    // files gone from the folder leave the cache with it
    this.dirs.set(dir, now);
    return out;
  }

  /**
   * The file `name` of `dir` alone, as {@link list} would give it — a listing of the folder (the exact name, as the
   * id check of the parse wants it) and one stat, not one per file: an event of one card cost a stat of every card of
   * every checkout (T-208: ~400 events of a worktree going away × 400 files — the server stood 0.8–7 s). Null — no such
   * file, or it does not parse (then its problem goes into `problems`).
   */
  one(dir: string, name: string, problems?: Problem[]): T | null {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return null; // no folder (a worktree on its way out)
    }
    const known = this.dirs.get(dir);
    if (!names.includes(name)) {
      known?.delete(name);
      return null;
    }
    const file = path.join(dir, name);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(file, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (!st) {
      known?.delete(name);
      return null;
    }
    const stamp = `${st.size}|${st.mtimeMs}|${st.ino}`;
    let entry = known?.get(name);
    if (!entry || entry.stamp !== stamp || !entry.settled) {
      const settled = Date.now() - st.mtimeMs > PARSED_RACY_MS;
      try {
        entry = { stamp, settled, value: this.parse(file) };
      } catch (e) {
        entry = { stamp, settled, error: (e as Error).message };
      }
      // into the folder's cache: the next `list` takes it as parsed (it builds the folder's listing anew anyway)
      if (known) known.set(name, entry);
      else this.dirs.set(dir, new Map([[name, entry]]));
    }
    if (entry.error !== undefined) {
      problems?.push({ file, message: entry.error });
      return null;
    }
    return entry.value as T;
  }

  /** Forgets the folders under `parent` other than `keep` (the worktrees of closed tasks). */
  forgetUnder(parent: string, keep: readonly string[]): void {
    const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
    for (const dir of [...this.dirs.keys()]) if (dir.startsWith(prefix) && !keep.includes(dir)) this.dirs.delete(dir);
  }
}

const TASK_FILES = new ParsedFiles<Task>(
  (f) => parseTaskFile(f),
  (text, f) => parseTaskText(text, f),
);
const RECORD_FILES = new ParsedFiles<DecisionRecord>(
  (f) => parseRecordFile(f),
  (text, f) => parseRecordText(text, f),
);

/**
 * Merges main-checkout entities with their copies in worktrees (SPEC §«Параллельная работа»):
 * - the copy of task X inside X's own worktree (`.qed/wt/X`) wins unconditionally — that is where X is being worked on;
 * - otherwise `newer(candidate, current)` decides (tasks: newest `updated`; ties → main), a worktree copy of a
 *   foreign card is a HEAD snapshot and loses unless it was really changed there.
 */
function overlay<T extends { id: string }>(main: T[], others: Array<{ dir: string; items: T[] }>, newer: (a: T, b: T) => boolean): T[] {
  const byId = new Map<string, T>();
  const pinned = new Set<string>();
  for (const t of main) byId.set(t.id, t);
  for (const { dir, items } of others) {
    const own = path.basename(dir);
    for (const t of items) {
      const cur = byId.get(t.id);
      if (t.id === own) {
        byId.set(t.id, t);
        pinned.add(t.id);
      } else if (!cur || (!pinned.has(t.id) && newer(t, cur))) byId.set(t.id, t);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The effective cards (shared objects of the cache) and the ids whose branch did not merge into the main checkout. */
export function loadTasks(root: string, wtRoots: string[] = worktreeRoots(root), changed?: () => void): { tasks: Task[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const main = TASK_FILES.list(tasksDir(root), problems);
  const others = wtRoots.map((wt) => ({ dir: wt, items: TASK_FILES.list(tasksDir(wt), problems) }));
  TASK_FILES.forgetUnder(worktreesDir(root), wtRoots.map((wt) => tasksDir(wt)));
  const originals = new Map(main.map((t) => [t.id, t]));
  const copies = new Map(wtRoots.map((wt) => [path.basename(wt), wt]));
  const tasks = overlay(main, others, (a, b) => ts(a.updated) > ts(b.updated));
  return { tasks: tasks.map((t) => taskCopy(t, originals.get(t.id), root, copies.get(t.id), changed)), problems };
}

interface BranchCheck {
  main: GitHeadCache;
  own: GitHeadCache;
  ownDir: string;
  pair?: string;
  landed?: boolean;
  landedTip?: string;
  pending?: Promise<boolean>;
  changed?: () => void;
}
const branchChecks = new Map<string, BranchCheck>();
const BRANCH_CHECKS_MAX = 500;

function branchCheckKey(root: string, id: string): string {
  return `${rootKey(root)}|${id}`;
}

/** The worktree may retain later commits even when both cards say done. Check once per pair of tips, off the event loop. */
function copyLanded(t: Task, root: string, own: string, changed?: () => void): boolean {
  const key = branchCheckKey(root, t.id);
  let check = branchChecks.get(key);
  if (!check || check.ownDir !== own) {
    if (branchChecks.size >= BRANCH_CHECKS_MAX) {
      const oldest = branchChecks.keys().next().value;
      if (oldest !== undefined) branchChecks.delete(oldest);
    }
    const options = { onChange: () => check?.changed?.() };
    check = { main: new GitHeadCache(root, options), own: new GitHeadCache(own, options), ownDir: own };
    branchChecks.set(key, check);
  }
  if (changed) check.changed = changed;
  const head = check.main.get().head;
  const tip = check.own.get();
  if (!head || !tip.head || tip.branch !== `qed/${t.id}`) return false;
  const tipHead = tip.head;
  const pair = `${tipHead}/${head}`;
  if (check.pair !== pair) {
    check.pair = pair;
    // Preserve `landed = true` while `tip.head` is unchanged and `main` moved forward so later merges never flash `pending` (T-378).
    if (check.landedTip !== tipHead) check.landed = false;
    const prevLanded = !!check.landed;
    const ancestry = head === tipHead ? Promise.resolve({ code: 0 }) : gitAsync(['merge-base', '--is-ancestor', tipHead, head], root);
    const p = Promise.all([ancestry, gitAsync(['show', `${head}:./.qed/tasks/${t.id}.md`], root)]).then(([r, card]) => {
      if (check!.pair !== pair) return !!check!.landed;
      let next = false;
      try { next = r.code === 0 && card.code === 0 && parseTaskText(card.stdout).status === 'done'; }
      catch { next = false; }
      check!.landed = next;
      if (next) check!.landedTip = tipHead;
      else if (check!.landedTip === tipHead) check!.landedTip = undefined;
      if ((r.code !== 0 && r.code !== 1) || card.code < 0) check!.pair = undefined;
      if (check!.pending === p) check!.pending = undefined;
      if (next !== prevLanded) check!.changed?.();
      return next;
    });
    check.pending = p;
  }
  return !!check.landed;
}

/** True while an async `copyLanded` git check for `(root, id)` is currently in flight (T-378). */
export function isLandedCheckPending(root: string, id: string): boolean {
  return !!branchChecks.get(branchCheckKey(root, id))?.pending;
}

/**
 * Refreshes and awaits the async `copyLanded` git check for `(root, id)` (~15-30 ms) so callers after a merge do not
 * broadcast transient `merge: 'pending'` before `git merge-base` finishes (T-378).
 */
export async function settleTaskLanded(root: string, id: string): Promise<boolean> {
  loadTask(root, id);
  const key = branchCheckKey(root, id);
  for (let i = 0; i < 3; i++) {
    const check = branchChecks.get(key);
    const pending = check?.pending;
    if (!pending) return !!check?.landed;
    await pending;
  }
  return !!branchChecks.get(key)?.landed;
}

function taskCopy(t: Task, main: Task | null | undefined, root: string, own?: string, changed?: () => void): Task {
  const c = structuredClone(t);
  if (c.merge === 'none' && main) c.merge = main.merge;
  if (c.merge === 'none' && c.status === 'done' && t !== main &&
    (main?.status !== 'done' || (own && !copyLanded(t, root, own, changed)))) c.merge = 'pending';
  return c;
}

/** The effective records (shared objects of the cache). */
function overlaidRecords(root: string, wtRoots: string[]): { records: DecisionRecord[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const main = RECORD_FILES.list(recordsDir(root), problems);
  const others = wtRoots.map((wt) => ({ dir: wt, items: RECORD_FILES.list(recordsDir(wt), problems) }));
  RECORD_FILES.forgetUnder(worktreesDir(root), wtRoots.map((wt) => recordsDir(wt)));
  // records carry no `updated`: a worktree copy wins only when the main copy is missing (new record) or it is the
  // worktree's own task's record — main is canonical otherwise
  return { records: overlay(main, others, () => false), problems };
}

export function loadRecords(root: string, wtRoots: string[] = worktreeRoots(root)): { records: DecisionRecord[]; problems: Problem[] } {
  const { records, problems } = overlaidRecords(root, wtRoots);
  return { records: records.map((r) => structuredClone(r)), problems };
}

/**
 * Effective single task by id — the overlay rule of {@link loadTasks} over the copies of this one card only (`<id>.md`
 * of the main checkout and of each worktree: the parse checks that the file holds the card of its name), so a card's
 * file event, a hook or a message costs a stat per checkout, not one per card of every checkout (T-208). Null — no
 * card; a copy that does not parse is left out as there, its problem goes into `problems`.
 */
export function loadTask(root: string, id: string, wtRoots: string[] = worktreeRoots(root), problems?: Problem[], changed?: () => void): Task | null {
  const name = `${id}.md`;
  const main = TASK_FILES.one(tasksDir(root), name, problems);
  let cur = main;
  let pinned: string | undefined;
  for (const wt of wtRoots) {
    const t = TASK_FILES.one(tasksDir(wt), name, problems);
    if (!t) continue;
    // as `overlay`: the copy in the task's own worktree wins unconditionally, a foreign one only when really newer
    if (path.basename(wt) === id) {
      cur = t;
      pinned = wt;
    } else if (!cur || (!pinned && ts(t.updated) > ts(cur.updated))) cur = t;
  }
  if (!cur) return null;
  return taskCopy(cur, main, root, pinned, changed);
}

/**
 * Effective single record by id, as {@link loadRecords} has it: the main checkout's copy, else the first worktree's
 * (records carry no `updated`) — a stat or two, not one per record of every checkout (T-208).
 */
export function loadRecord(root: string, id: string, wtRoots: string[] = worktreeRoots(root), problems?: Problem[]): DecisionRecord | null {
  const name = `${id}.md`;
  let r = RECORD_FILES.one(recordsDir(root), name, problems);
  for (const wt of wtRoots) {
    if (r) break;
    r = RECORD_FILES.one(recordsDir(wt), name, problems);
  }
  return r ? structuredClone(r) : null;
}
