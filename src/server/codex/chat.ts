/**
 * The chat of a board's session on Codex (T-229): what `ChatHub` (chat/hub.ts) reads instead of Claude Code's journal
 * (`JournalChat`, chat/types.ts). The conversation comes from the session's own app-server: its history
 * (`thread/turns/list` + `thread/items/list`, through `CodexThreadSource`) when the chat opens or the thread changes,
 * then its notifications — of the main thread and of the threads of its subagents alike, all on one connection
 * (`notify`). Each Codex item becomes rows (items.ts), each subagent a `ChatAgent` whose id is its thread.
 *
 * The rows of one notification go out as one batch of changes (`onOps`); a text being written comes as `put` (live) →
 * `append`… → `put` of the whole text. A history read anew (another thread, a rewind) — `onReset`: the hub sends a
 * snapshot. Notifications that come while a history is read wait and are applied over it; those of a thread not
 * known yet (a subagent whose spawn has not told its thread) wait until it is.
 */
import fsp from 'node:fs/promises';
import type { ChatAgent, ChatAgentState, ChatFile, ChatItem, ChatJournalState, ChatOp, ChatUsage, TokenCount } from '../../shared/api.js';
import { CHAT_IMAGES_BYTES_MAX, CHAT_TEXT_MAX } from '../../shared/api.js';
import { shorten } from '../../shared/labels.js';
import { extractAsyncQuestions } from '../../shared/quick-reply.js';
import { findFiles, sentFiles } from '../chat/files.js';
import { imagePayload } from '../chat/images.js';
import { CHAT_MESSAGE_MAX, clip } from '../chat/parse.js';
import type { JournalChat, JournalChatOptions, UserImageBytes } from '../chat/types.js';
import { agentDescription, agentTaskName, collabState, isCall, isObj, itemAt, lastLine, mapItem, num, str, tokenCount, turnNote, turnState, type AgentView, type MapContext } from './items.js';

type Obj = Record<string, unknown>;

export interface CodexHistory {
  /** thread/turns/list → turns, oldest first */
  turns: Array<{ id: string; status: string; error?: { message?: string } | null; startedAt?: number | null; completedAt?: number | null }>;
  /** thread/items/list (all pages) → items, oldest first */
  items: Array<{ turnId: string; item: unknown }>;
}

/** Verification boundary for `CodexChat.reloadThread` so stale post-rewind history is retried / rejected (ВР1). */
export interface ReloadExpectation {
  droppedIds?: ReadonlySet<string>;
  droppedTurnId?: string;
  maxTurns?: number;
}

/**
 * Orders turns chronologically (oldest first) even when multiple turns share the exact same second in `startedAt`
 * (ВР9): uses first-appearance order in `items` when available, otherwise reverses newest-first responses.
 */
export function sortTurnsChronologically(
  turns: CodexHistory['turns'],
  items: CodexHistory['items'],
  assumeNewestFirst = false,
): CodexHistory['turns'] {
  const list = (Array.isArray(turns) ? turns : []).filter((t) => t && typeof t.id === 'string');
  if (list.length <= 1) return list;
  const itemOrder = new Map<string, number>();
  for (const e of Array.isArray(items) ? items : []) {
    if (e && typeof e.turnId === 'string' && e.turnId && !itemOrder.has(e.turnId)) {
      itemOrder.set(e.turnId, itemOrder.size);
    }
  }
  const seen = list.filter((t) => itemOrder.has(t.id));
  let shouldReverse = false;
  if (seen.length >= 2) {
    shouldReverse = itemOrder.get(seen[0].id)! > itemOrder.get(seen[seen.length - 1].id)!;
  } else {
    const firstAt = list[0].startedAt ?? 0;
    const lastAt = list[list.length - 1].startedAt ?? 0;
    if (firstAt > lastAt) shouldReverse = true;
    else if (firstAt === lastAt && assumeNewestFirst) shouldReverse = true;
  }
  const ordered = shouldReverse ? [...list].reverse() : [...list];
  const origIdx = new Map(ordered.map((t, i) => [t.id, i]));
  ordered.sort((a, b) => {
    const ia = itemOrder.get(a.id);
    const ib = itemOrder.get(b.id);
    if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
    const sa = a.startedAt ?? 0;
    const sb = b.startedAt ?? 0;
    if (sa !== sb) return sa - sb;
    return (origIdx.get(a.id) ?? 0) - (origIdx.get(b.id) ?? 0);
  });
  return ordered;
}

export interface CodexThreadSource {
  /** the history of a thread as the app-server keeps it (the main one, or a subagent's) */
  history(threadId: string): Promise<CodexHistory>;
}

/** How a rewind to a row of the main thread is executed (T-326). */
export type CodexRewindPlan =
  | { ok: false; reason: 'gone' | 'not-here' }
  | { ok: true; mode: 'noop'; turnId: string; rawId: string; isUser: boolean }
  | { ok: true; mode: 'before-turn'; turnId: string; beforeTurnId: string; rawId: string; isUser: boolean }
  | { ok: true; mode: 'before-user'; turnId: string; rawId: string; isUser: true }
  | { ok: true; mode: 'through-item'; turnId: string; rawId: string; isUser: false };

export interface CodexChatOptions extends JournalChatOptions {
  source: CodexThreadSource;
  /** the main thread when already known */
  thread?: string | null;
  /** the model of that thread when known (`thread/resume` answers it; Codex sends no `thread/started` then) */
  model?: string;
  /** the clock (tests) */
  now?: () => number;
  /** files named in a text / made by a call (tests; default files.ts) */
  files?: (text: string, cwd: string) => ChatFile[];
  sent?: (paths: unknown, cwd: string) => ChatFile[];
}

/** Notifications kept while a history is read: more — the oldest go (a runaway output of deltas). */
const QUEUE_MAX = 20_000;
/** Threads not known yet whose notifications are kept, and how many of each. */
const UNKNOWN_THREADS_MAX = 32;
const UNKNOWN_EVENTS_MAX = 5_000;
/** Turns whose state and final text are kept for `finalText` / `turnAt`. */
const TURNS_KEPT = 10_000;
/** Questions of `putItem` kept to be put again after a history read. */
const FOREIGN_MAX = 100;
/** A command's output kept from its deltas: its start and its end (clip keeps 3/4 of CHAT_TEXT_MAX of the start). */
const OUT_KEEP = CHAT_TEXT_MAX;

/** Notifications of a thread the chat reads; others are not kept for a thread not known yet. */
const THREAD_EVENTS = new Set([
  'thread/started',
  'thread/settings/updated',
  'thread/tokenUsage/updated',
  'model/rerouted',
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
  'item/fileChange/patchUpdated',
]);

// ---------- the rows of one thread -----------------------------------------------------------------------------------

/** The rows in order: what the boards hold, changed the way `ChatOp`s change it (a new row goes at the end). */
class Store {
  private readonly order: string[] = [];
  private readonly map = new Map<string, ChatItem>();
  private cache: ChatItem[] | null = null;

  constructor(base: readonly ChatItem[] = []) {
    for (const i of base) this.put(i, null);
  }

  get(id: string): ChatItem | undefined {
    return this.map.get(id);
  }

  get size(): number {
    return this.order.length;
  }

  list(): readonly ChatItem[] {
    this.cache ??= this.order.map((id) => this.map.get(id)!);
    return this.cache;
  }

  /** A new row at the end, a new version in its place; the same row again — nothing. */
  put(item: ChatItem, ops: ChatOp[] | null): void {
    const was = this.map.get(item.id);
    if (was && sameItem(was, item)) return;
    if (!was) this.order.push(item.id);
    this.map.set(item.id, item);
    this.cache = null;
    ops?.push({ op: 'put', item });
  }

  /** Inserts a new row right after `afterId` (if present) or appends at the end; updates in-place if already present (V4). */
  insertAfter(afterId: string | null, item: ChatItem, ops: ChatOp[] | null): void {
    const was = this.map.get(item.id);
    if (was) {
      this.put(item, ops);
      return;
    }
    const idx = afterId ? this.order.indexOf(afterId) : -1;
    if (idx >= 0) this.order.splice(idx + 1, 0, item.id);
    else this.order.push(item.id);
    this.map.set(item.id, item);
    this.cache = null;
    ops?.push({ op: 'put', item });
  }

  del(id: string, ops: ChatOp[] | null): void {
    if (!this.map.delete(id)) return;
    const at = this.order.lastIndexOf(id);
    if (at >= 0) this.order.splice(at, 1);
    this.cache = null;
    ops?.push({ op: 'del', id });
  }

  /** More text of a text being written; false — no such text being written. */
  append(id: string, text: string, ops: ChatOp[] | null): boolean {
    const was = this.map.get(id);
    if (was?.kind !== 'text' || !was.live) return false;
    this.map.set(id, { ...was, text: was.text + text });
    this.cache = null;
    ops?.push({ op: 'append', id, text });
    return true;
  }
}

function sameItem(a: ChatItem, b: ChatItem): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** A command's output from its deltas: the start and the end, the middle dropped (clip shows no more). */
class OutBuf {
  private start = '';
  private end = '';
  private cut = false;

  add(s: string): void {
    if (!this.cut) {
      const room = OUT_KEEP - this.start.length;
      if (s.length <= room) {
        this.start += s;
        return;
      }
      this.start += s.slice(0, room);
      s = s.slice(room);
      this.cut = true;
    }
    this.end = (this.end + s).slice(-OUT_KEEP);
  }

  text(): string {
    return this.cut ? `${this.start}\n…\n${this.end}` : this.start;
  }
}

/** One Codex item of a thread and the rows it shows as. */
interface Rec {
  id: string;
  turn: string;
  raw: Obj;
  done: boolean;
  /** the time of the notification that brought it: for an item that carries none */
  at: string;
  chat: string[];
  out?: OutBuf;
}

interface TurnRec {
  status: string;
  startedAt: number | null;
  completedAt: number | null;
}

/** The conversation of one thread: the main one (its rows start with those of the threads before it) or an agent's. */
class ThreadView {
  readonly store: Store;
  readonly recs = new Map<string, Rec>();
  readonly turns = new Map<string, TurnRec>();
  /** row → the turn it belongs to */
  readonly chatTurn = new Map<string, string>();

  constructor(
    readonly thread: string,
    readonly main: boolean,
    base: readonly ChatItem[] = [],
  ) {
    this.store = new Store(base);
  }
}

/** A subagent of the session: a thread a `spawnAgent` started. */
interface AgentRec {
  id: string;
  toolUse: string;
  description: string;
  type: string;
  state: ChatAgentState;
  /** ms of what told the state: an older word does not undo a newer one */
  stateAt: number;
  started: string;
  ended?: string;
  /** what `agentsStates` of the lead's calls told it answered */
  told?: string;
  parent?: string;
  /** its row: the spawn call in the thread that made it */
  row: { thread: string; item: string };
  view: ThreadView;
  /** its thread was followed from its start: its rows are all here (else its history is read once asked) */
  complete: boolean;
  loading?: Promise<ChatItem[]>;
  order: number;
  /** the view told last */
  sent?: ChatAgent;
}

/** The end of a turn and its final answer, by turn id: Stop's `last_assistant_message`, `turnAt`. */
interface TurnInfo {
  thread: string;
  status: string;
  /** ms */
  startedAt: number;
  seq: number;
  /** the last `final_answer` of the turn */
  final?: string;
  /** the last text of no phase / a partial answer (models that tell no phase) */
  other?: string;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function threadOf(p: Obj): string {
  return str(p.threadId) || (isObj(p.thread) ? str(p.thread.id) : '');
}

function openQuestion(i: ChatItem): boolean {
  return i.kind === 'question' && !i.answers && !i.declined;
}

export class CodexChat implements JournalChat {
  private readonly o: CodexChatOptions;
  private readonly now: () => number;
  private readonly findText: (text: string, cwd: string) => ChatFile[];
  private readonly findSent: (paths: unknown, cwd: string) => ChatFile[];
  private main: string | null;
  private view: ThreadView;
  /** the rows of the threads shown before this one (a new conversation in the same terminal), a `clear` note last */
  private prefix: ChatItem[] = [];
  private readonly agentMap = new Map<string, AgentRec>();
  private agentN = 0;
  private readonly changed = new Set<string>();
  private readonly models = new Map<string, string>();
  private readonly tokens = new Map<string, { total: unknown; sum: number; requests: number }>();
  /** the tokens by the model each update was spent on ('' — the model not known then: the main thread's at reading) */
  private readonly spent = new Map<string, TokenCount>();
  private readonly turnInfo = new Map<string, TurnInfo>();
  private turnSeq = 0;
  private readonly turnStart = new Map<string, number>();
  private readonly unknown = new Map<string, Array<[string, Obj]>>();
  private readonly foreign = new Map<string, ChatItem>();
  /** raw userMessage content parts from conversations before `/clear` (T-329: userImage keeps working after clear) */
  private readonly prefixImageParts = new Map<string, readonly Obj[]>();
  /** the turn each held question was asked in: an answered one stays after a re-read while its turn is in the history */
  private readonly foreignTurn = new Map<string, string>();
  /** the non-foreign row id immediately preceding each foreign question so reload keeps its exact position (V4) */
  private readonly foreignAnchor = new Map<string, string | null>();
  /** the newest turn + item of the main thread's history last read; null — none */
  private lastAnchor: string | null = null;
  /** `noteNow`'s note: its thread, the history tail anchor when it was put (undefined — the read under way names it) */
  private tail: { item: ChatItem; thread: string; anchor: string | null | undefined } | null = null;
  /** set by `pruneRewind(..., { stopRunningAgents: true })` so the next `rebuildFromHistory` stops any agents re-hydrated as `running` after an app-server restart (V5) */
  private stopAgentsOnNextLoad = false;
  /** notifications that wait: until start() and while a history is read */
  private queued: Array<[string, unknown]> | null = [];
  private state: ChatJournalState = 'wait';
  private begun: Promise<void> | undefined;
  private loading: Promise<void> | null = null;
  private loadingResult: Promise<boolean> | null = null;
  private gen = 0;
  private live = false;
  private stopped = false;
  /** where the changes of the main thread's rows go during one call */
  private sink: ChatOp[] | null = null;
  private usageSent = '';
  private modelSent: string | undefined;

  constructor(o: CodexChatOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.findText = o.files ?? findFiles;
    this.findSent = o.sent ?? sentFiles;
    this.main = o.thread || null;
    if (this.main && o.model) this.models.set(this.main, o.model);
    this.view = new ThreadView(this.main ?? '', true);
  }

  // ---------- JournalChat ----------

  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.begun ??= this.begin();
    return this.begun;
  }

  private async begin(): Promise<void> {
    if (this.main) void this.load(this.main, false);
    else this.drain();
    // a thread named meanwhile is read too: the chat is live once the latest read is in
    while (this.loading) {
      const read = this.loading;
      await read;
      // A stop during history() ends load() before it clears this.loading. Awaiting the same
      // settled promise forever would starve shutdown. Only follow a different, newer read.
      if (this.loading === read) break;
    }
    if (this.stopped) return;
    this.live = true;
    this.told();
  }

  stop(): void {
    this.stopped = true;
  }

  items(): readonly ChatItem[] {
    return this.view.store.list();
  }

  agents(): readonly ChatAgent[] {
    return [...this.agentMap.values()].sort((a, b) => a.started.localeCompare(b.started) || a.order - b.order).map((a) => this.agentOf(a));
  }

  journal(): ChatJournalState {
    return this.state;
  }

  model(): string | undefined {
    return this.main ? this.models.get(this.main) : undefined;
  }

  mode(): string | undefined {
    return undefined;
  }

  usage(): ChatUsage | undefined {
    const out: ChatUsage = {};
    for (const [key, t] of this.spent) {
      const model = key || (this.main ? this.models.get(this.main) : undefined);
      if (!model || !t.requests) continue;
      const c = (out[model] ??= { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 });
      c.input += t.input;
      c.output += t.output;
      c.cache_read += t.cache_read;
      c.cache_write += t.cache_write;
      c.requests += t.requests;
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Claude Code's /clear: Codex's new conversation comes by `setThread`. */
  switchFile(): void {}

  file(): string {
    return this.o.file;
  }

  async agentItems(id: string): Promise<ChatItem[] | null> {
    const a = this.agentMap.get(id);
    if (!a) return null;
    if (a.complete) return [...a.view.store.list()];
    return this.loadAgent(a);
  }

  turnAt(): number {
    return this.main ? (this.turnStart.get(this.main) ?? 0) : 0;
  }

  readNow(): Promise<void> {
    return this.loading ?? Promise.resolve();
  }

  async userImage(itemId: string, index: number): Promise<UserImageBytes | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    const row = this.view.store.get(itemId);
    if (!row || row.kind !== 'user' || !row.images || index >= row.images) return null;
    const raw = this.view.recs.get(itemId)?.raw;
    const content = Array.isArray(raw?.content) ? raw.content.filter(isObj) : (this.prefixImageParts.get(itemId) ?? []);
    const images = content.filter((p) => p.type === 'localImage' || p.type === 'local_image' || p.type === 'image');
    const part = images[index];
    if (!part) return null;
    if (part.type === 'localImage' || part.type === 'local_image') {
      const file = str(part.path);
      if (!file) return null;
      try {
        const st = await fsp.stat(file);
        if (!st.isFile() || st.size > CHAT_IMAGES_BYTES_MAX) return null;
        return imagePayload(await fsp.readFile(file));
      } catch {
        return null;
      }
    }
    if (part.type === 'image') {
      const url = str(part.url);
      const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(url);
      if (!m) return null;
      return imagePayload(Buffer.from(m[1], 'base64'));
    }
    return null;
  }

  // ---------- what the session tells ----------

  /**
   * The main thread became known or changed (a new conversation in the same terminal), or its history changed (a
   * rewind): its history is read anew → onReset. Another thread after one shown — its rows after a `clear` note.
   * `model` — the thread's model when the caller knows it (`thread/resume` answers it).
   */
  setThread(id: string, model?: string): Promise<void> {
    return this.reloadThread(id, model).then(() => undefined);
  }

  /**
   * Same as `setThread`, but resolves `true` only when history was actually read, rebuilt, and satisfies `expect`
   * (V1, ВР1 — retries once after a brief pause if the source returned stale pre-rewind items/turns).
   */
  async reloadThread(id: string, model?: string, expect?: ReloadExpectation): Promise<boolean> {
    if (this.stopped || !id) return false;
    if (model) this.models.set(id, model);
    if (id !== this.main) {
      if (this.main && this.view.store.size) {
        for (const [rid, rec] of this.view.recs) {
          if (rec.raw.type === 'userMessage' && Array.isArray(rec.raw.content)) {
            const parts = rec.raw.content.filter(isObj).filter((p) => p.type === 'localImage' || p.type === 'local_image' || p.type === 'image');
            if (parts.length) this.prefixImageParts.set(rid, parts);
          }
        }
        this.prefix = [...this.view.store.list(), { kind: 'note', id: `clear:${id}`, at: iso(this.now()), note: 'clear', text: 'Новый разговор' }];
      }
      this.main = id;
    }
    // before start() — start reads it
    if (!this.begun) return true;
    const keepStop = this.stopAgentsOnNextLoad;
    let ok = await this.load(id, true);
    if (!ok) return false;
    if (expect && !this.matchesExpectation(expect)) {
      await new Promise((r) => setTimeout(r, 150));
      if (this.stopped || this.main !== id) return false;
      if (keepStop) this.stopAgentsOnNextLoad = true;
      ok = await this.load(id, true);
      if (!ok || !this.matchesExpectation(expect)) return false;
    }
    return true;
  }

  private matchesExpectation(expect: ReloadExpectation): boolean {
    if (expect.droppedTurnId && this.view.turns.has(expect.droppedTurnId)) return false;
    if (expect.maxTurns !== undefined && this.view.turns.size > expect.maxTurns) return false;
    if (expect.droppedIds) {
      for (const id of expect.droppedIds) {
        if (this.view.recs.has(id) || this.view.store.get(id)) return false;
      }
    }
    return true;
  }

  /**
   * Rebuilds the main thread view directly from an already-parsed `CodexHistory` (fallback on legacy threads where
   * `thread/items/list` is unsupported so the chat feed still syncs immediately after a rewind, V1).
   */
  applyDirectHistory(id: string, h: CodexHistory, model?: string): void {
    if (this.stopped || !id) return;
    this.gen++;
    this.loading = null;
    this.loadingResult = null;
    this.main = id;
    if (model) this.models.set(id, model);
    this.rebuildFromHistory(id, h);
    this.replayKept(id);
    this.drain();
    if (this.live) {
      this.told();
      this.o.onReset?.();
    }
  }

  /** One notification of the app-server, of any thread: the changes go out as one batch. */
  notify(method: string, params: unknown): void {
    if (this.stopped) return;
    const p = isObj(params) ? params : {};
    this.track(method, p);
    if (this.queued) {
      this.queued.push([method, p]);
      if (this.queued.length > QUEUE_MAX) this.queued.shift();
      return;
    }
    const ops: ChatOp[] = [];
    this.sink = ops;
    try {
      this.apply(method, p);
    } catch (e) {
      this.o.log?.(`чат Codex: ${method}: ${(e as Error).message ?? e}`);
    } finally {
      this.sink = null;
    }
    this.emit(ops);
  }

  /**
   * The text of the last final answer of turn `turnId`; absent — of the last completed turn of the main thread that has
   * one (a compaction's turn has none: the answer before it is the last one); '' — none.
   */
  finalText(turnId?: string): string {
    let t = turnId ? this.turnInfo.get(turnId) : undefined;
    if (!turnId) {
      for (const x of this.turnInfo.values()) {
        if (x.thread !== this.main || x.status !== 'completed' || (x.final ?? x.other) === undefined) continue;
        if (!t || x.startedAt > t.startedAt || (x.startedAt === t.startedAt && x.seq > t.seq)) t = x;
      }
    }
    return t?.final ?? t?.other ?? '';
  }

  /** The turn of a row of the main thread; undefined — not known. */
  turnOf(itemId: string): string | undefined {
    return this.view.chatTurn.get(itemId) ?? this.foreignTurn.get(itemId);
  }

  /**
   * Plans a rewind to `itemId` on the main thread (T-326):
   * - first user message of a turn, or final item of a completed non-last turn → fast `before-turn` (`thread/revert`);
   * - steer user message inside a turn → `before-user` (mid-turn rollout cut);
   * - any other agent item (text, tool, multi-file fileChange, agent, question, plan, before in-turn compaction) →
   *   `through-item` (mid-turn rollout cut);
   * - very last item of the very last completed turn → `noop`.
   */
  rewindPlan(itemId: string): CodexRewindPlan {
    const item = this.view.store.get(itemId);
    if (!item) return { ok: false, reason: 'gone' };
    if (item.kind === 'note' || (item.kind === 'text' && item.live) || (item.kind === 'user' && item.queued)) {
      return { ok: false, reason: 'not-here' };
    }
    const turnId = this.view.chatTurn.get(itemId) ?? this.foreignTurn.get(itemId);
    if (!turnId) return { ok: false, reason: 'not-here' };

    let rawId = itemId;
    for (const r of this.view.recs.values()) {
      if (r.chat.includes(itemId)) {
        rawId = r.id;
        break;
      }
    }

    const turnItems = this.view.store.list().filter((i) => (this.view.chatTurn.get(i.id) ?? this.foreignTurn.get(i.id)) === turnId);
    if (item.kind === 'user') {
      const pos = turnItems.findIndex((i) => i.id === itemId);
      const hasEarlier = pos > 0 && turnItems.slice(0, pos).some((i) => i.kind !== 'note');
      if (!hasEarlier) return { ok: true, mode: 'before-turn', turnId, beforeTurnId: turnId, rawId, isUser: true };
      return { ok: true, mode: 'before-user', turnId, rawId, isUser: true };
    }

    const rec = this.view.recs.get(rawId);
    let lastPos = -1;
    for (let i = 0; i < turnItems.length; i++) {
      const id = turnItems[i].id;
      if (id === itemId || (rec && rec.chat.includes(id))) lastPos = i;
    }
    const hasLaterInTurn = lastPos >= 0 && lastPos < turnItems.length - 1;
    const turnRec = this.view.turns.get(turnId);
    const turnOrder = [...this.view.turns.keys()];
    const turnPos = turnOrder.indexOf(turnId);

    if (!hasLaterInTurn && turnRec?.status === 'completed' && !this.foreign.has(itemId)) {
      if (turnPos >= 0 && turnPos + 1 < turnOrder.length) {
        return { ok: true, mode: 'before-turn', turnId, beforeTurnId: turnOrder[turnPos + 1], rawId, isUser: false };
      }
      return { ok: true, mode: 'noop', turnId, rawId, isUser: false };
    }
    return { ok: true, mode: 'through-item', turnId, rawId, isUser: false };
  }

  /** True when `itemId` is a user message steered into an already-running turn (not the turn's first item). */
  isSteerUser(itemId: string): boolean {
    const p = this.rewindPlan(itemId);
    return p.ok && p.mode === 'before-user';
  }

  /**
   * Clears rewind-dropped foreign items, tail notes, and stale unknown-thread buffers right before reloading the thread
   * after a rewind (T-326). When `keptItemIds` is provided (mid-turn cut), foreign items not in `keptItemIds` go.
   * When `stopRunningAgents` is true (app-server restarted), surviving running agents are marked `stopped` (V5).
   */
  pruneRewind(keptItemIds?: ReadonlySet<string> | null, opts?: { stopRunningAgents?: boolean }): void {
    this.tail = null;
    this.unknown.clear();
    if (opts?.stopRunningAgents) {
      this.stopAgentsOnNextLoad = true;
      this.markRunningAgentsStopped();
    }
    if (!keptItemIds) return;
    for (const [id] of [...this.foreign]) {
      if (!keptItemIds.has(id)) {
        this.foreign.delete(id);
        this.foreignTurn.delete(id);
        this.foreignAnchor.delete(id);
      }
    }
  }

  private markRunningAgentsStopped(): void {
    const now = this.now();
    const ended = iso(now);
    for (const a of this.agentMap.values()) {
      if (a.state === 'running') {
        a.state = 'stopped';
        a.stateAt = now;
        a.ended = ended;
        a.complete = true;
        this.changed.add(a.id);
      }
    }
  }

  /** A question the server holds for the board: put (or put anew) as a row; kept over a history read while open. */
  putItem(item: ChatItem, turnId?: string): void {
    if (this.stopped) return;
    const isNew = !this.foreign.has(item.id);
    if (isNew) {
      let anchor: string | null = null;
      const rows = this.view.store.list();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (!this.foreign.has(rows[i].id)) {
          anchor = rows[i].id;
          break;
        }
      }
      this.foreignAnchor.set(item.id, anchor);
    }
    // ВР6: update in place (without delete+set) so answering/updating an earlier question preserves chronological order!
    this.foreign.set(item.id, item);
    if (turnId) this.foreignTurn.set(item.id, turnId);
    if (this.foreign.size > FOREIGN_MAX) {
      for (const [k, v] of this.foreign) {
        if (this.foreign.size <= FOREIGN_MAX) break;
        if (!openQuestion(v)) {
          this.foreign.delete(k);
          this.foreignTurn.delete(k);
          this.foreignAnchor.delete(k);
        }
      }
    }
    const ops: ChatOp[] = [];
    this.view.store.put(item, ops);
    this.emit(ops);
  }

  /**
   * A row of `putItem` goes: a message held at Codex's limit (T-232) was sent at last (Codex's own row of it comes) or
   * taken back by Esc — `back`: the board that pressed «Остановить» puts its text into the field (T-079).
   */
  dropItem(id: string, back = false): void {
    if (this.stopped || !this.foreign.delete(id)) return;
    this.foreignTurn.delete(id);
    this.foreignAnchor.delete(id);
    const ops: ChatOp[] = [];
    this.view.store.del(id, ops);
    this.emit(back ? ops.map((o) => (o.op === 'del' ? { ...o, back: true as const } : o)) : ops);
  }

  /**
   * A note of the server about the conversation as it is now — the files a rewind left as they were (T-233): at the end
   * of the rows, and again after a re-read of the same history (the revert's own `thread/reverted` reads it once more,
   * maybe right after the rewind's read); once the history ends on another turn (a new one, another rewind), it goes.
   */
  noteNow(item: ChatItem): void {
    if (this.stopped || !this.main) return;
    this.tail = { item, thread: this.main, anchor: this.loading ? undefined : this.lastAnchor };
    const ops: ChatOp[] = [];
    this.view.store.put(item, ops);
    this.emit(ops);
  }

  // ---------- reading the history ----------

  /** Rebuilds `this.view` and thread metadata (`turnInfo`, `agentMap`, positioned `foreign`, `tail`) from loaded history `h`. */
  private rebuildFromHistory(thread: string, h: CodexHistory | null): void {
    this.view = new ThreadView(thread, true, this.prefix);
    if (h) {
      // V5: rebuild `turnInfo` for this thread from scratch so mid-turn cut final answers never linger in `finalText()`.
      for (const [tid, ti] of [...this.turnInfo]) {
        if (ti.thread === thread) this.turnInfo.delete(tid);
      }
      this.turnStart.delete(thread);
      // ВР7: drop agents spawned directly in `thread` before replaying `h` so surviving agents rebuild `state`,
      // `stateAt`, `told`, `ended`, and `view` strictly from remaining history (never leaking erased `wait` results!).
      for (const [aid, a] of [...this.agentMap]) {
        if (a.row.thread === thread) {
          this.agentMap.delete(aid);
          this.changed.delete(aid);
        }
      }
    }
    try {
      if (h) this.applyHistory(this.view, h);
    } catch (e) {
      this.o.log?.(`чат Codex: история разговора ${thread}: ${(e as Error).message ?? e}`);
    }
    this.state = h ? 'ok' : 'none';
    // Prune subagents whose spawn row is no longer in the conversation (removed by a rewind, T-326).
    if (h) {
      const liveAgents = new Set<string>();
      for (const row of this.view.store.list()) {
        if (row.kind === 'agent' && row.agent) liveAgents.add(row.agent);
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const a of this.agentMap.values()) {
          if (a.parent && liveAgents.has(a.parent) && !liveAgents.has(a.id)) {
            liveAgents.add(a.id);
            grew = true;
          }
        }
      }
      for (const id of [...this.agentMap.keys()]) {
        if (!liveAgents.has(id)) {
          this.agentMap.delete(id);
          this.changed.delete(id);
        }
      }
      if (this.stopAgentsOnNextLoad) {
        this.stopAgentsOnNextLoad = false;
        this.markRunningAgentsStopped();
      }
      // Keep surviving stopped agents' spawn rows consistent with their stopped state after a reload (V5).
      for (const a of this.agentMap.values()) {
        if (a.state === 'stopped' && a.row.thread === thread) {
          const row = this.view.store.get(a.row.item);
          if (row && row.kind === 'agent' && row.status === 'running') {
            this.view.store.put({ ...row, status: 'error' }, null);
          }
        }
      }
    }
    // Restore held questions at their anchored position (V4, ВР6): track a per-anchor cursor so multiple consecutive
    // questions sharing the same anchor (`m → q1 → q2 → q3`) stay in exact chronological order!
    const anchorCursor = new Map<string | null, string>();
    for (const [id, q] of [...this.foreign]) {
      const turn = this.foreignTurn.get(id);
      if (openQuestion(q) || (turn && h?.turns.some((t) => t.id === turn))) {
        let baseAnchor = this.foreignAnchor.get(id) ?? null;
        if (!baseAnchor || !this.view.store.get(baseAnchor)) {
          baseAnchor = null;
          if (turn) {
            const rows = this.view.store.list();
            for (let i = rows.length - 1; i >= 0; i--) {
              if (!this.foreign.has(rows[i].id) && this.view.chatTurn.get(rows[i].id) === turn) {
                baseAnchor = rows[i].id;
                break;
              }
            }
          }
        }
        const cursor = anchorCursor.get(baseAnchor);
        const insertPos = cursor && this.view.store.get(cursor) ? cursor : baseAnchor;
        this.view.store.insertAfter(insertPos, q, null);
        anchorCursor.set(baseAnchor, id);
      } else if (h && !openQuestion(q)) {
        this.foreign.delete(id);
        this.foreignTurn.delete(id);
        this.foreignAnchor.delete(id);
      }
    }
    const tailTurn = h ? (h.turns.at(-1)?.id ?? '') : '';
    const tailItem = h && h.items.length ? (isObj(h.items.at(-1)!.item) ? str((h.items.at(-1)!.item as Obj).id) : '') : '';
    this.lastAnchor = h ? `${tailTurn}\n${tailItem}` : null;
    // the server's note about the conversation as it is now (`noteNow`): again at the end while the history ends
    // at the same turn and item — the revert's own `thread/reverted` reads it once more (live 18.11); else it goes
    const t = this.tail;
    if (t) {
      if (t.thread === thread && h && t.anchor === undefined) t.anchor = this.lastAnchor;
      if (t.thread === thread && h && t.anchor === this.lastAnchor) this.view.store.put(t.item, null);
      else this.tail = null;
    }
  }

  /** Reads the history of the main thread `thread` and builds its rows anew; `reset` — the boards get a snapshot. Returns true when history read succeeded. */
  private load(thread: string, reset: boolean): Promise<boolean> {
    const gen = ++this.gen;
    this.queued ??= [];
    let run!: Promise<boolean>;
    run = (async (): Promise<boolean> => {
      let h: CodexHistory | null = null;
      try {
        h = await this.o.source.history(thread);
      } catch (e) {
        this.o.log?.(`чат Codex: история разговора ${thread} не прочитана: ${(e as Error).message ?? e}`);
      }
      if (this.stopped) return false;
      // A newer read for the same thread took over (e.g. `thread/reverted` arrived mid-reload): await its outcome!
      if (gen !== this.gen) {
        if (this.main === thread && this.loadingResult && this.loadingResult !== run) return this.loadingResult;
        return false;
      }
      // a re-read that failed keeps what is shown; another thread starts after the ones before it
      const keep = !h && this.view.thread === thread && this.view.store.size > this.prefix.length;
      if (!keep) this.rebuildFromHistory(thread, h);
      this.replayKept(thread);
      this.drain();
      // a rewind told among drained notifications started another read: await its outcome
      if (gen !== this.gen) {
        if (this.main === thread && this.loadingResult && this.loadingResult !== run) return this.loadingResult;
        return false;
      }
      this.loading = null;
      this.loadingResult = null;
      if (reset && this.live) {
        this.told();
        this.o.onReset?.();
      }
      this.catchUp();
      return h !== null;
    })();
    this.loadingResult = run;
    this.loading = run.then(() => undefined);
    return run;
  }

  /** The notifications that waited, applied as part of the snapshot (no changes told). */
  private drain(): void {
    const q = this.queued ?? [];
    this.queued = null;
    for (const [m, p] of q) {
      try {
        const o = isObj(p) ? p : {};
        this.track(m, o);
        this.apply(m, o);
      } catch (e) {
        this.o.log?.(`чат Codex: ${m}: ${(e as Error).message ?? e}`);
      }
    }
  }

  /** Everything told so far is in the snapshot: the next changes are told against it. */
  private told(): void {
    this.changed.clear();
    for (const a of this.agentMap.values()) a.sent = this.agentOf(a);
    this.usageSent = JSON.stringify(this.usage() ?? null);
    this.modelSent = this.model();
  }

  /**
   * A thread's history into `view`: its items in order, the note of a turn's end after the turn's last item (a turn
   * with none — after the turn before it).
   */
  private applyHistory(view: ThreadView, h: CodexHistory): void {
    const turns = sortTurnsChronologically(h.turns, h.items, false);
    const index = new Map(turns.map((t, i) => [t.id, i]));
    for (const t of turns) {
      view.turns.set(t.id, { status: t.status, startedAt: t.startedAt ?? null, completedAt: t.completedAt ?? null });
      this.trackTurn(view.thread, t.id, t.status, (t.startedAt ?? 0) * 1000);
      if (view.main && t.startedAt) this.turnStart.set(view.thread, Math.max(this.turnStart.get(view.thread) ?? 0, t.startedAt * 1000));
    }
    let next = 0;
    const endsBefore = (k: number) => {
      for (; next < k; next++) {
        const t = turns[next];
        this.turnEnd(view, { id: t.id, status: t.status, error: t.error ?? null, completedAt: t.completedAt ?? null }, iso((t.completedAt ?? t.startedAt ?? this.now() / 1000) * 1000), (t.completedAt ?? t.startedAt ?? 0) * 1000);
      }
    };
    for (const e of Array.isArray(h.items) ? h.items : []) {
      if (!e || !isObj(e.item)) continue;
      const k = index.get(e.turnId);
      if (k !== undefined && k > next) endsBefore(k);
      const t = k !== undefined ? turns[k] : undefined;
      const at = t?.startedAt ? iso(t.startedAt * 1000) : iso(this.now());
      this.item(view, e.item, str(e.turnId), 'history', at);
    }
    endsBefore(turns.length);
  }

  /** The history of agent `a`'s thread, what came live since laid over it: its rows from now on. */
  private loadAgent(a: AgentRec): Promise<ChatItem[]> {
    a.loading ??= (async () => {
      let h: CodexHistory | null = null;
      try {
        h = await this.o.source.history(a.id);
      } catch (e) {
        this.o.log?.(`чат Codex: история агента ${a.id} не прочитана: ${(e as Error).message ?? e}`);
      }
      a.loading = undefined;
      if (!h || this.stopped || this.agentMap.get(a.id) !== a) return [...a.view.store.list()];
      const old = a.view;
      const v = new ThreadView(a.id, false);
      a.view = v;
      const ops: ChatOp[] = [];
      this.sink = ops;
      try {
        this.applyHistory(v, h);
        // what came live while it was read, or before: newer than the history
        for (const r of old.recs.values()) {
          const nv = v.recs.get(r.id);
          if (nv?.done && !r.done) continue;
          this.item(v, r.raw, r.turn, r.done ? 'completed' : 'started', r.at);
          const nr = v.recs.get(r.id);
          if (nr && r.out && !nr.out) nr.out = r.out;
        }
        for (const [id, t] of old.turns) {
          const was = v.turns.get(id);
          if (was?.status === t.status) continue;
          // under way as the live events saw it: an end the history has is newer
          if (t.status === 'inProgress') {
            if (!was) v.turns.set(id, t);
          } else this.turnEnd(v, { id, status: t.status, completedAt: t.completedAt }, iso(this.now()), (t.completedAt ?? 0) * 1000);
        }
        for (const i of old.store.list()) if (!v.store.get(i.id)) v.store.put(i, null);
      } catch (e) {
        this.o.log?.(`чат Codex: история агента ${a.id}: ${(e as Error).message ?? e}`);
      } finally {
        this.sink = null;
      }
      a.complete = true;
      this.changed.add(a.id);
      this.emit(ops);
      // the agents it spawned are known now (agents v2: the spawn is an item of the spawner's thread)
      this.catchUp();
      return [...v.store.list()];
    })();
    return a.loading;
  }

  /**
   * Agents the chat did not follow from their start (a history read): the ones the history leaves at work — their
   * threads tell how they went on while no one listened —, and the ones whose answer the lead's thread does not tell
   * (agents v2: its `wait` names no one, live 23.11) — their threads tell it, and their steps.
   */
  private catchUp(): void {
    for (const a of this.agentMap.values()) if (!a.complete && (a.state === 'running' || a.told === undefined)) void this.loadAgent(a);
  }

  // ---------- notifications ----------

  /**
   * What `finalText` and `turnAt` need, kept at once — also while the rest waits (the Stop of a turn asks for its
   * answer right after `turn/completed`).
   */
  private track(method: string, p: Obj): void {
    const thread = threadOf(p);
    if (method === 'turn/started' || method === 'turn/completed') {
      const t = isObj(p.turn) ? p.turn : {};
      const id = str(t.id);
      if (!id) return;
      const started = num(t.startedAt);
      this.trackTurn(thread, id, str(t.status), (started ?? 0) * 1000);
      // Codex's start is in whole seconds: the moment it came, unless it came long after (told again)
      if (method === 'turn/started') this.turnStart.set(thread, this.secMs(started));
      return;
    }
    if (method === 'item/completed' && isObj(p.item) && p.item.type === 'agentMessage') this.trackText(str(p.turnId), p.item);
  }

  private trackTurn(thread: string, id: string, status: string, startedAt: number): void {
    const was = this.turnInfo.get(id);
    if (was) {
      if (status) was.status = status;
      if (startedAt && !was.startedAt) was.startedAt = startedAt;
      if (thread && !was.thread) was.thread = thread;
      return;
    }
    this.turnInfo.set(id, { thread, status, startedAt, seq: ++this.turnSeq });
    if (this.turnInfo.size > TURNS_KEPT) this.turnInfo.delete(this.turnInfo.keys().next().value!);
  }

  private trackText(turn: string, item: Obj): void {
    const rawText = str(item.text);
    const text = rawText.trim() ? rawText : extractAsyncQuestions(item).map((q) => q.title).join('\n');
    if (!turn || !text.trim()) return;
    let t = this.turnInfo.get(turn);
    if (!t) {
      this.trackTurn('', turn, '', 0);
      t = this.turnInfo.get(turn)!;
    }
    if (item.phase === 'final_answer') t.final = text;
    else if (item.phase !== 'commentary') t.other = text;
  }

  private apply(method: string, p: Obj): void {
    switch (method) {
      case 'thread/started': {
        const t = isObj(p.thread) ? p.thread : {};
        const id = str(t.id);
        if (id && str(t.model)) this.setModel(id, str(t.model));
        const a = this.agentMap.get(id);
        if (a && str(t.agentRole) && a.type !== str(t.agentRole)) {
          a.type = str(t.agentRole);
          this.changed.add(a.id);
          this.refreshRow(a, this.sink);
        }
        return;
      }
      case 'thread/settings/updated': {
        const s = isObj(p.threadSettings) ? p.threadSettings : {};
        if (str(s.model)) this.setModel(threadOf(p), str(s.model));
        return;
      }
      case 'model/rerouted':
        if (str(p.toModel)) this.setModel(threadOf(p), str(p.toModel));
        return;
      case 'thread/reverted':
        // the thread's history changed under the chat (a rewind in Codex's terminal or the board's)
        if (threadOf(p) === this.main && this.main && this.begun) void this.load(this.main, true);
        return;
      default:
        this.route(method, p);
    }
  }

  /** A notification of a thread's conversation → its view; a thread not known yet — kept until it is. */
  private route(method: string, p: Obj): void {
    if (!THREAD_EVENTS.has(method)) return;
    const thread = threadOf(p);
    const view = this.viewOf(thread);
    if (!view) {
      if (thread) this.keep(thread, method, p);
      return;
    }
    if (!view.main) this.changed.add(thread);
    switch (method) {
      case 'turn/started': {
        const t = isObj(p.turn) ? p.turn : {};
        const id = str(t.id);
        if (!id) return;
        view.turns.set(id, { status: 'inProgress', startedAt: num(t.startedAt) ?? null, completedAt: null });
        const a = view.main ? undefined : this.agentMap.get(thread);
        if (a) this.setState(a, 'running', this.secMs(num(t.startedAt)));
        return;
      }
      case 'turn/completed': {
        const t = isObj(p.turn) ? p.turn : {};
        const id = str(t.id);
        if (!id) return;
        const end = { id, status: str(t.status), error: isObj(t.error) ? { message: str(t.error.message) } : null, completedAt: num(t.completedAt) ?? null };
        this.turnEnd(view, end, iso(this.now()), this.secMs(end.completedAt ?? undefined));
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const at = num(p.startedAtMs) ?? num(p.completedAtMs);
        this.item(view, p.item, str(p.turnId), method === 'item/started' ? 'started' : 'completed', iso(at ?? this.now()));
        return;
      }
      case 'item/agentMessage/delta':
        this.delta(view, p);
        return;
      case 'item/commandExecution/outputDelta': {
        const id = str(p.itemId);
        const delta = str(p.delta);
        if (!id || !delta) return;
        let r = view.recs.get(id);
        if (!r) {
          r = { id, turn: str(p.turnId), raw: { type: 'commandExecution', id }, done: false, at: iso(this.now()), chat: [] };
          view.recs.set(id, r);
        }
        if (!r.done) (r.out ??= new OutBuf()).add(delta);
        return;
      }
      case 'item/fileChange/patchUpdated': {
        const r = view.recs.get(str(p.itemId));
        if (!r || r.done || !Array.isArray(p.changes)) return;
        r.raw = { ...r.raw, changes: p.changes };
        this.render(view, r);
        return;
      }
      case 'thread/tokenUsage/updated':
        this.countTokens(thread, p);
        return;
      default:
        return;
    }
  }

  /**
   * A time Codex gives in whole seconds, in ms: the moment it came (it is not before the event), unless that is past the
   * second it names — a notification told again later.
   */
  private secMs(sec: number | undefined): number {
    const now = this.now();
    return sec === undefined ? now : Math.min(now, sec * 1000 + 999);
  }

  private viewOf(thread: string): ThreadView | undefined {
    if (!thread) return undefined;
    if (thread === this.main) return this.view;
    return this.agentMap.get(thread)?.view;
  }

  /** A notification of a thread not known yet: a subagent's that came before its spawn named it. */
  private keep(thread: string, method: string, p: Obj): void {
    let list = this.unknown.get(thread);
    if (!list) {
      if (this.unknown.size >= UNKNOWN_THREADS_MAX) this.unknown.delete(this.unknown.keys().next().value!);
      list = [];
      this.unknown.set(thread, list);
    }
    list.push([method, p]);
    if (list.length > UNKNOWN_EVENTS_MAX) list.shift();
  }

  private replayKept(thread: string): void {
    const list = this.unknown.get(thread);
    if (!list) return;
    this.unknown.delete(thread);
    for (const [m, p] of list) this.apply(m, p);
  }

  /**
   * An item started, ended, or read from the history. `at` — the time of what brought it, for an item that carries
   * none. An item already ended is not taken back by a late «started» (a replay over the history).
   */
  private item(view: ThreadView, raw: unknown, turn: string, phase: 'started' | 'completed' | 'history', at: string): void {
    if (!isObj(raw)) return;
    const id = str(raw.id);
    if (!id) return;
    let r = view.recs.get(id);
    if (r?.done && phase === 'started') return;
    if (!r) {
      r = { id, turn, raw, done: false, at, chat: [] };
      view.recs.set(id, r);
    }
    r.raw = raw;
    if (turn) r.turn = turn;
    r.done = phase === 'completed' || (phase === 'history' && raw.completedAtMs !== null);
    if (phase === 'history' && raw.type === 'agentMessage' && r.done) this.trackText(r.turn, raw);
    if (raw.type === 'collabAgentToolCall') this.collab(view, raw, phase);
    else if (raw.type === 'subAgentActivity') {
      this.activity(view, raw, phase);
      // an agent a `spawnAgent` call made has its row there: no second one
      const a = raw.kind === 'started' ? this.agentMap.get(str(raw.agentThreadId)) : undefined;
      if (a && a.row.item !== id) {
        this.place(view, r, []);
        return;
      }
    }
    // a text being written: its deltas show it; whole once it ends. Async questions already carry structured fields:
    // render them directly so the chat never flashes a raw fallback bullet list before `item/completed`.
    if (raw.type === 'agentMessage' && !r.done && !extractAsyncQuestions(raw).length) {
      const text = str(raw.text);
      const cur = view.store.get(id);
      if (text && (!cur || (cur.kind === 'text' && cur.live && cur.text !== text))) this.place(view, r, [{ kind: 'text', id, at: itemAt(raw, r.at), text, live: true }]);
      return;
    }
    this.render(view, r);
  }

  private delta(view: ThreadView, p: Obj): void {
    const id = str(p.itemId);
    const delta = str(p.delta);
    if (!id || !delta) return;
    let r = view.recs.get(id);
    if (r?.done) return; // the whole text is in already
    if (!r) {
      r = { id, turn: str(p.turnId), raw: { type: 'agentMessage', id, text: '' }, done: false, at: iso(this.now()), chat: [] };
      view.recs.set(id, r);
    }
    if (view.main && this.foreign.has(id)) return;
    const ops = view.main ? this.sink : null;
    const cur = view.store.get(id);
    if (cur) {
      view.store.append(id, delta, ops);
      return;
    }
    this.place(view, r, [{ kind: 'text', id, at: itemAt(r.raw, r.at), text: delta, live: true }]);
  }

  /** The rows of item `r` anew (it changed, or the state of its agent did). */
  private render(view: ThreadView, r: Rec): void {
    const ctx: MapContext = {
      cwd: this.o.cwd,
      done: r.done,
      at: r.at,
      ...(r.out && { output: r.out.text() }),
      agent: (t) => this.agentView(t),
    };
    // the files the texts name: the session's own words only (an agent's are its lead's to pass on)
    if (view.main) {
      ctx.files = this.findText;
      ctx.sent = this.findSent;
    }
    this.place(view, r, mapItem(r.raw, ctx));
  }

  /** The rows of an item in place of the ones it showed: a row it shows no more goes. */
  private place(view: ThreadView, r: Rec, items: ChatItem[]): void {
    const ops = view.main ? this.sink : null;
    const next = view.main ? items.filter((i) => !this.foreign.has(i.id)) : items;
    for (const old of r.chat) {
      if (next.some((i) => i.id === old)) continue;
      view.store.del(old, ops);
      view.chatTurn.delete(old);
    }
    for (const i of next) {
      view.store.put(i, ops);
      if (r.turn) view.chatTurn.set(i.id, r.turn);
    }
    r.chat = next.map((i) => i.id);
  }

  /** A turn ended: its note (stopped, failed); the agent the thread is takes the state. */
  private turnEnd(view: ThreadView, t: { id: string; status: string; error?: { message?: string } | null; completedAt?: number | null }, fallbackAt: string, atMs: number): void {
    const was = view.turns.get(t.id);
    view.turns.set(t.id, { status: t.status, startedAt: was?.startedAt ?? null, completedAt: t.completedAt ?? null });
    // a turn stopped or failed: a call of it that never completed (a command Codex left to its background terminal) is
    // no longer «running» in the chat (seen live 18.11: `ping` after Esc kept its row running)
    if (t.status === 'interrupted' || t.status === 'failed') {
      for (const r of view.recs.values()) {
        if (r.turn !== t.id || r.done) continue;
        for (const cid of r.chat) {
          const item = view.store.get(cid);
          if (item?.kind === 'tool' && item.status === 'running') view.store.put({ ...item, status: 'error' }, view.main ? this.sink : null);
        }
      }
    }
    const note = turnNote(t, fallbackAt);
    if (note && !(view.main && this.foreign.has(note.id))) {
      view.store.put(note, view.main ? this.sink : null);
      view.chatTurn.set(note.id, t.id);
    }
    const a = view.main ? undefined : this.agentMap.get(view.thread);
    const s = turnState(t.status);
    if (a && s) this.setState(a, s, atMs || this.now());
  }

  private countTokens(thread: string, p: Obj): void {
    const u = isObj(p.tokenUsage) ? p.tokenUsage : {};
    if (!isObj(u.total)) return;
    const sum = num(u.total.totalTokens) ?? 0;
    const was = this.tokens.get(thread);
    // one answer of the model is one update whose total grew; the same total told again (after a stop, a compaction)
    // is none
    const grew = sum > (was?.sum ?? 0);
    this.tokens.set(thread, { total: u.total, sum, requests: (was?.requests ?? 0) + (grew ? 1 : 0) });
    if (!grew) return;
    // `total` is the thread's whole: what this update added belongs to the model the thread runs on now — after a
    // change of model the tokens spent before stay the old one's
    const now = tokenCount(u.total);
    const before = was ? tokenCount(was.total) : { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };
    const model = this.models.get(thread) ?? (this.agentMap.has(thread) && this.main ? this.models.get(this.main) : undefined) ?? '';
    const c = this.spent.get(model) ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };
    c.input += Math.max(0, now.input - before.input);
    c.output += Math.max(0, now.output - before.output);
    c.cache_read += Math.max(0, now.cache_read - before.cache_read);
    c.cache_write += Math.max(0, now.cache_write - before.cache_write);
    c.requests += 1;
    this.spent.set(model, c);
  }

  private setModel(thread: string, model: string): void {
    if (thread) this.models.set(thread, model);
  }

  // ---------- agents ----------

  /** A call of the agents' tools: a spawn makes an agent; what any of them tells of agents' states is taken. */
  private collab(view: ThreadView, raw: Obj, phase: 'started' | 'completed' | 'history'): void {
    if (raw.tool === 'spawnAgent' && raw.status !== 'failed') {
      const thread = (Array.isArray(raw.receiverThreadIds) ? raw.receiverThreadIds : []).find((x): x is string => typeof x === 'string' && !!x);
      if (thread) this.register(thread, view, raw, phase !== 'history');
    }
    if (!isObj(raw.agentsStates)) return;
    const at = num(raw.completedAtMs) ?? num(raw.startedAtMs) ?? this.now();
    for (const [thread, st] of Object.entries(raw.agentsStates)) {
      const a = this.agentMap.get(thread);
      if (!a || !isObj(st)) continue;
      const s = collabState(st.status);
      if (!s) continue;
      // closed after its end: it ended as it did
      if (st.status === 'shutdown' && a.state !== 'running') continue;
      if (!this.setState(a, s, at)) continue;
      const msg = str(st.message);
      if (msg.trim() && s !== 'running' && a.told !== msg) {
        a.told = msg;
        this.changed.add(a.id);
      }
    }
  }

  /**
   * The agent of thread `id`, spawned by call `raw` in `view` (a `spawnAgent` call, or the `started` activity of agents
   * v2 — named by its task name: its task is encrypted); what its thread told before is applied.
   */
  private register(id: string, view: ThreadView, raw: Obj, live: boolean): void {
    const model = str(raw.model);
    if (model) this.models.set(id, model);
    const had = this.agentMap.get(id);
    if (had) {
      if (!had.toolUse) had.toolUse = str(raw.id);
      return;
    }
    const sender = str(raw.senderThreadId) || view.thread;
    const startedMs = num(raw.startedAtMs) ?? this.now();
    const a: AgentRec = {
      id,
      toolUse: str(raw.id),
      description: agentDescription(str(raw.prompt)) || agentDescription(agentTaskName(str(raw.agentPath))),
      type: '',
      state: 'running',
      stateAt: startedMs,
      started: iso(startedMs),
      row: { thread: view.thread, item: str(raw.id) },
      view: new ThreadView(id, false),
      // spawned before the eyes of the chat: its thread is followed from its start
      complete: live,
      order: this.agentN++,
    };
    if (sender && sender !== this.main) a.parent = sender;
    this.agentMap.set(id, a);
    this.changed.add(id);
    this.replayKept(id);
  }

  /**
   * `subAgentActivity`: Codex's word on an agent it runs — its state, its model. Codex's agents v2 (0.170, live 23.11)
   * tell a spawn by its `started` alone — no `spawnAgent` call, no `thread/started` of the agent's thread: it makes the
   * agent (its row is this item), as a `spawnAgent` does.
   */
  private activity(view: ThreadView, raw: Obj, phase: 'started' | 'completed' | 'history'): void {
    const thread = str(raw.agentThreadId);
    if (!thread) return;
    if (str(raw.model)) this.models.set(thread, str(raw.model));
    if (raw.kind === 'started') this.register(thread, view, raw, phase !== 'history');
    const a = this.agentMap.get(thread);
    if (!a) return;
    const s = raw.kind === 'completed' ? 'done' : raw.kind === 'interrupted' ? 'stopped' : raw.kind === 'started' || raw.kind === 'interacted' ? 'running' : undefined;
    if (s) this.setState(a, s, num(raw.completedAtMs) ?? num(raw.startedAtMs) ?? this.now());
  }

  /** The agent's state, unless what told it is older than what told the state it has; false — not taken. */
  private setState(a: AgentRec, s: ChatAgentState, atMs: number): boolean {
    if (atMs < a.stateAt) return false;
    a.stateAt = atMs;
    if (s === 'running') delete a.ended;
    else if (a.state !== s || !a.ended) a.ended = iso(atMs);
    if (a.state === s) return true;
    a.state = s;
    this.changed.add(a.id);
    this.refreshRow(a, this.sink);
    return true;
  }

  /** The agent's row follows the agent. */
  private refreshRow(a: AgentRec, ops: ChatOp[] | null): void {
    const v = this.viewOf(a.row.thread);
    const r = v?.recs.get(a.row.item);
    if (!v || !r) return;
    const keep = this.sink;
    this.sink = ops;
    try {
      this.render(v, r);
    } finally {
      this.sink = keep;
    }
  }

  private agentView(thread: string): AgentView | undefined {
    const a = this.agentMap.get(thread);
    if (!a) return undefined;
    return { state: a.state, type: a.type, name: shorten(a.description, 60) };
  }

  private agentOf(a: AgentRec): ChatAgent {
    let steps = 0;
    let result: string | undefined;
    let task = '';
    for (const r of a.view.recs.values()) {
      if (isCall(r.raw.type) && r.chat.length) steps++;
      if (r.raw.type === 'agentMessage' && r.done && r.raw.phase === 'final_answer' && str(r.raw.text).trim()) result = str(r.raw.text);
      if (!task && r.raw.type === 'userMessage') {
        const u = a.view.store.get(r.chat[0] ?? '');
        if (u?.kind === 'user') task = u.text;
      }
    }
    let last: string | undefined;
    const rows = a.view.store.list();
    for (let i = rows.length - 1; i >= 0 && last === undefined; i--) last = lastLine(rows[i]);
    const v: ChatAgent = {
      id: a.id,
      tool_use: a.toolUse,
      // no prompt in the call: the first message of its thread is its task
      description: a.description || agentDescription(task),
      type: a.type,
      state: a.state,
      started: a.started,
      background: true,
      steps,
    };
    if (a.ended && a.state !== 'running') v.ended = a.ended;
    if (last) v.last = last;
    const answer = result ?? a.told;
    if (answer) v.result = clip(answer, CHAT_MESSAGE_MAX);
    if (a.parent) v.parent = a.parent;
    return v;
  }

  // ---------- changes ----------

  /** The batch: the rows' changes, the agents that changed, the tokens and the model when they moved. */
  private emit(ops: ChatOp[]): void {
    for (const id of this.changed) {
      const a = this.agentMap.get(id);
      if (!a) continue;
      const v = this.agentOf(a);
      if (a.sent && sameAgent(a.sent, v)) continue;
      a.sent = v;
      ops.push({ op: 'agent', agent: v });
    }
    this.changed.clear();
    const usage = this.usage();
    const json = JSON.stringify(usage ?? null);
    if (json !== this.usageSent) {
      this.usageSent = json;
      if (usage) ops.push({ op: 'meta', usage });
    }
    const model = this.model();
    if (model !== this.modelSent) {
      this.modelSent = model;
      if (model) ops.push({ op: 'meta', model });
    }
    if (!this.live || this.stopped || !ops.length) return;
    try {
      this.o.onOps(ops);
    } catch (e) {
      this.o.log?.(`чат Codex: ошибка в обработке правок: ${(e as Error).message ?? e}`);
    }
  }
}

function sameAgent(a: ChatAgent, b: ChatAgent): boolean {
  return (
    a.id === b.id &&
    a.tool_use === b.tool_use &&
    a.description === b.description &&
    a.type === b.type &&
    a.state === b.state &&
    a.started === b.started &&
    a.ended === b.ended &&
    a.steps === b.steps &&
    a.last === b.last &&
    a.result === b.result &&
    a.parent === b.parent
  );
}

