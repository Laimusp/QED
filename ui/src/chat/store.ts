/**
 * The chats of the dock's sessions (T-053): what the server sent of each — a snapshot, then numbered changes — and the
 * messages this board sent that the journal has not shown yet. Pure functions apply the server's messages; the hub
 * (`ChatHub`) keeps a chat open on the server (`chat-open`) for every tab of the dock, asks again after a gap or a new
 * connection, and tells the view (useChat.ts) when a chat changed. The view draws a `ChatModel` and never talks to the
 * server itself.
 */
import { chatFileKind, isIdleAsleep, type ChatAgent, type ChatItem, type ChatJournalState, type ChatOp, type ChatPasteInput, type ChatQuestionReply, type ChatSnapshot, type ChatUploadFile, type ChatUsage, type ClientMessage, type SessionInfo, type TokenCount } from '@shared/api';
import { promptKey } from '@shared/prompt';
import { ws, type ChatServerMessage } from '../api';
import { PHONE_QUERY, matches } from '../lib/mobile';
import { getState, isLive, subscribe as subscribeUi, type DockState, type TabView } from '../store';
import type { AgentConversation, ChatModel, LocalMessage, ReturnedMessage } from './types';
import { DraftSync } from './drafts';

/** Items a board keeps per chat: older ones go, and `more` says the server has them. */
export const CHAT_ITEMS_MAX = 3000;
/** A message the server took stays on screen until its echo comes, at most this long (a slash command may leave none). */
export const LOCAL_ECHO_MS = 60_000;
/** The journal's clock and this device's may differ: an echo may carry a time this much before the sending. */
export const CLOCK_SKEW_MS = 120_000;
/** After a gap in the changes the board asks for what it missed once per this long: the answer may take a while. */
export const RESYNC_MS = 5_000;
/** An open agent's conversation is asked again this long after the agent changed (it grows while the agent works). */
export const AGENT_REFRESH_MS = 1_500;
/** The same text sent again this soon (Enter and a click of «send» together) is the same message. */
export const DOUBLE_SEND_MS = 1_000;
/**
 * «Остановить» waits for the server's answer to its Esc (T-099) — it answers at once, or within ~1 s when the Esc before
 * went less than that ago (it waits for Claude Code to take a message from its queue); an answer lost on the way frees
 * the button after this long.
 */
export const STOP_WAIT_MS = 5_000;
/** A message Claude Code put back this long after this board's «Остановить» goes back into its field. */
export const RETURN_WAIT_MS = 15_000;
/**
 * Chats of tabs that left the dock kept for the way back (T-208), the last ones left: a project opened again opens
 * them from their last change — the server sends what they missed instead of a page of 200 items each (~200 KB a chat).
 */
export const PARKED_MAX = 16;

/** A message this board sent, as the hub keeps it: the view sees it as a `LocalMessage`. */
export interface PendingMessage extends LocalMessage {
  /** ids of the person's messages with the same text the chat held when this one went: its echo is none of them */
  before: string[];
  /** its pictures in base64 (T-064): «Повторить» sends them again */
  pictures?: readonly string[];
  /** its non-image upload payloads (T-405): «Повторить» sends them again */
  uploadFiles?: readonly ChatUploadFile[];
  /** raw wire payload when different from display `text` (e.g. Codex `<send_user_message_question_reply>`, T-353) */
  sendText?: string;
}

export interface SessionChat {
  session: string;
  /** the number of the last change applied; null — no snapshot yet (changes wait for it) */
  seq: number | null;
  /** the conversation, oldest first, in the server's order */
  items: ChatItem[];
  agents: ChatAgent[];
  more: boolean;
  loadingOlder: boolean;
  journal: ChatJournalState | 'loading';
  model?: string;
  mode?: string;
  /** the tokens of the conversation per model (T-134): the money of a session on a provider; absent — no answer yet */
  usage?: ChatUsage;
  agentChats: Record<string, AgentConversation>;
  local: PendingMessage[];
  /** this board pressed «Остановить» at (ms), and the server has not answered that Esc yet */
  stopAt?: number;
  /** the message its «Остановить» put back, until the field takes it */
  returned?: ReturnedMessage;
}

/** Does the server know the chat: `no` — a server from before T-053 (the dock shows terminals then). */
export type ChatSupport = 'unknown' | 'yes' | 'no';

export function emptyChat(session: string): SessionChat {
  return { session, seq: null, items: [], agents: [], more: false, loadingOlder: false, journal: 'loading', agentChats: {}, local: [] };
}

/**
 * A message's text as the echo is compared: as Claude Code keeps it (T-189) — without the invisible characters it takes
 * out of a paste, runs of whitespace one space, no space at the ends.
 */
export function normalizeText(text: string): string {
  return promptKey(text);
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The tokens per model as the server sent them, made safe to count: a model's entry that is not an object goes, a count
 * that is not a number is 0 (the money must never read «NaN»); not an object at all — none.
 */
export function cleanUsage(v: unknown): ChatUsage | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: ChatUsage = {};
  for (const [name, t] of Object.entries(v as Record<string, unknown>)) {
    if (!t || typeof t !== 'object') continue;
    const c = t as Partial<Record<keyof TokenCount, unknown>>;
    out[name] = { input: count(c.input), output: count(c.output), cache_read: count(c.cache_read), cache_write: count(c.cache_write), requests: count(c.requests) };
  }
  return out;
}

/** Keeps the newest CHAT_ITEMS_MAX items; true in `cut` — older ones went. */
function capped(items: ChatItem[]): { items: ChatItem[]; cut: boolean } {
  return items.length > CHAT_ITEMS_MAX ? { items: items.slice(items.length - CHAT_ITEMS_MAX), cut: true } : { items, cut: false };
}

/**
 * The chat as the server holds it now (`chat`): the conversation, the agents, the journal's state and the change number
 * replace what the board had; its own messages not echoed yet and the agents' conversations it opened stay.
 */
export function withSnapshot(chat: SessionChat, snap: ChatSnapshot): SessionChat {
  const { items, cut } = capped(Array.isArray(snap.items) ? snap.items.slice() : []);
  return reconcile({
    ...chat,
    seq: Number.isInteger(snap.seq) ? snap.seq : 0,
    items,
    agents: Array.isArray(snap.agents) ? snap.agents.slice() : [],
    more: !!snap.more || cut,
    loadingOlder: false,
    journal: snap.journal ?? 'ok',
    model: snap.model,
    mode: snap.mode,
    usage: cleanUsage(snap.usage),
  });
}

/**
 * `put` into an array the caller owns: an item of a known id — in its place; with `replace` — in the place of that item
 * (the journal's text over the text printed live, a delivered message over the queued one), its own old copy gone; a
 * `replace` the chat does not hold (it went with the older items) — as a plain `put`; a new one — at the end.
 */
function putItem(items: ChatItem[], item: ChatItem, replace?: string): void {
  const own = items.findIndex((x) => x.id === item.id);
  if (replace && replace !== item.id) {
    const at = items.findIndex((x) => x.id === replace);
    if (at >= 0) {
      items[at] = item;
      if (own >= 0) items.splice(own, 1);
      return;
    }
  }
  if (own >= 0) items[own] = item;
  else items.push(item);
}

/**
 * The changes of one `chat-ops` message, numbered `seq`. Applied only right after the board's own number; an older
 * number is a repeat (dropped), a newer one — a gap: nothing applied, the board asks for what it missed (`gap`).
 * Before the snapshot every change waits for it (dropped, no gap: the snapshot holds them). A change the chat cannot
 * apply (`append` to an item it does not hold) is skipped, the number still counts.
 */
export function withOps(chat: SessionChat, seq: number, ops: readonly ChatOp[]): { chat: SessionChat; gap: boolean } {
  if (chat.seq === null || !Number.isInteger(seq) || seq <= chat.seq) return { chat, gap: false };
  if (seq !== chat.seq + 1) return { chat, gap: true };
  let items = chat.items;
  let agents = chat.agents;
  const meta: Partial<Pick<SessionChat, 'model' | 'mode' | 'journal' | 'usage'>> = {};
  let owned = false;
  const own = (): ChatItem[] => {
    if (!owned) {
      items = items.slice();
      owned = true;
    }
    return items;
  };
  for (const op of Array.isArray(ops) ? ops : []) {
    switch (op?.op) {
      case 'put':
        if (op.item && typeof op.item.id === 'string') putItem(own(), op.item, op.replace);
        break;
      case 'append': {
        // the text being printed grows: no such text item here (it went with the older ones, another kind) — skipped,
        // the next `put` of that id carries the whole text
        if (typeof op.text !== 'string') break;
        const at = items.findIndex((x) => x.id === op.id);
        const cur = at >= 0 ? items[at] : undefined;
        if (cur?.kind !== 'text') break;
        own()[at] = { ...cur, text: cur.text + op.text };
        break;
      }
      case 'del': {
        const at = items.findIndex((x) => x.id === op.id);
        if (at >= 0) own().splice(at, 1);
        break;
      }
      case 'agent': {
        if (!op.agent || typeof op.agent.id !== 'string') break;
        const at = agents.findIndex((a) => a.id === op.agent.id);
        agents = at < 0 ? [...agents, op.agent] : agents.map((a, i) => (i === at ? op.agent : a));
        break;
      }
      case 'meta':
        if (op.model !== undefined) meta.model = op.model;
        if (op.mode !== undefined) meta.mode = op.mode;
        if (op.journal !== undefined) meta.journal = op.journal;
        // the whole count anew (not an increment): a change missed and asked again leaves no hole in the money
        if (op.usage !== undefined) meta.usage = cleanUsage(op.usage);
        break;
    }
  }
  const { items: kept, cut } = capped(items);
  return { chat: reconcile({ ...chat, ...meta, seq, items: kept, agents, more: chat.more || cut }), gap: false };
}

/**
 * A page of older items (`chat-older`, the answer to `chat-more` before the item `before`): it goes in front of the
 * chat, unless the chat changed under it meanwhile (a snapshot came: its first item is another one). Items the chat
 * holds already are not doubled; past CHAT_ITEMS_MAX the oldest of the page stay away.
 */
export function withOlder(chat: SessionChat, before: string, page: readonly ChatItem[], more: boolean): SessionChat {
  if (chat.items[0]?.id !== before) return chat.loadingOlder ? { ...chat, loadingOlder: false } : chat;
  const have = new Set(chat.items.map((x) => x.id));
  const fresh = (Array.isArray(page) ? page : []).filter((x) => x && typeof x.id === 'string' && !have.has(x.id));
  const room = Math.max(0, CHAT_ITEMS_MAX - chat.items.length);
  const take = fresh.slice(Math.max(0, fresh.length - room));
  return reconcile({ ...chat, items: [...take, ...chat.items], more: !!more || take.length < fresh.length, loadingOlder: false });
}

/** The conversation of an agent the person opened (`chat-agent`); one closed meanwhile stays closed. */
export function withAgentChat(chat: SessionChat, agent: string, items: readonly ChatItem[], more: boolean): SessionChat {
  if (!(agent in chat.agentChats)) return chat;
  return { ...chat, agentChats: { ...chat.agentChats, [agent]: { items: Array.isArray(items) ? items.slice() : [], more: !!more } } };
}

function matchesLocalEcho(m: PendingMessage, x: ChatItem): boolean {
  if (x.kind !== 'user') return false;
  if (m.questionReply && x.questionReplies?.length) {
    const r = m.questionReply;
    const ans = normalizeText(r.answer);
    if (x.questionReplies.some((e) => e.itemId === r.itemId && e.index === r.index && normalizeText(e.answer) === ans)) return true;
  }
  const mx = normalizeText(m.text);
  if (normalizeText(x.text) !== mx) return false;
  if (mx === '') {
    if ((m.images ?? 0) !== (x.images ?? 0)) return false;
    if ((m.files?.length ?? 0) + (m.pastes?.length ?? 0) !== (x.files?.length ?? 0)) return false;
  }
  return true;
}

function approxBase64Bytes(s: string): number {
  const t = s.trim();
  if (!t) return 0;
  return Math.floor((t.length * 3) / 4) - (t.endsWith('==') ? 2 : t.endsWith('=') ? 1 : 0);
}

/**
 * Drops the board's messages the conversation now shows: a message of the person with the same text (whitespace
 * aside) that was not in the chat when it was sent, not dated well before the sending; one echo per message, oldest
 * first. A failed one goes too — its echo means it got through after all (the answer was lost, not the message).
 */
export function reconcile(chat: SessionChat): SessionChat {
  if (!chat.local.length) return chat;
  const used = new Set<string>();
  const left = chat.local.filter((m) => {
    const sent = Date.parse(m.at);
    const echo = chat.items.find(
      (x) => x.kind === 'user' && !used.has(x.id) && !m.before.includes(x.id) && matchesLocalEcho(m, x) && !(Date.parse(x.at) < sent - CLOCK_SKEW_MS),
    );
    if (!echo) return true;
    used.add(echo.id);
    return false;
  });
  return left.length === chat.local.length ? chat : { ...chat, local: left };
}

let localSeq = 0;

export interface LocalMessageOptions {
  sendText?: string;
  questionReply?: ChatQuestionReply;
  files?: readonly ChatUploadFile[];
  pastes?: readonly ChatPasteInput[];
}

/** A message being sent, shown at once (its echo replaces it, `reconcile`); `pictures` — in base64, `opts.files` — non-image uploads. */
export function withLocal(
  chat: SessionChat,
  text: string,
  at: string,
  pictures: readonly string[] = [],
  opts?: LocalMessageOptions,
): { chat: SessionChat; local: PendingMessage } {
  const local: PendingMessage = {
    id: `local:${Date.now().toString(36)}:${++localSeq}`,
    text,
    at,
    before: [],
    ...(opts?.sendText !== undefined ? { sendText: opts.sendText } : {}),
    ...(opts?.questionReply ? { questionReply: opts.questionReply } : {}),
    ...(opts?.pastes?.length ? { pastes: opts.pastes } : {}),
  };
  if (pictures.length) {
    local.images = pictures.length;
    local.pictures = pictures;
  }
  if (opts?.files?.length) {
    local.uploadFiles = opts.files;
    local.files = opts.files.map((f) => ({
      path: '',
      name: f.name,
      size: approxBase64Bytes(f.data),
      kind: chatFileKind(f.name),
    }));
  }
  local.before = chat.items.filter((x) => matchesLocalEcho(local, x)).map((x) => x.id);
  return { chat: { ...chat, local: [...chat.local, local] }, local };
}

/** The chat a view gets: what the server sent and the board's own messages, for its session. */
export function chatModel(chat: SessionChat | undefined, session: SessionInfo): ChatModel {
  return {
    session,
    items: chat?.items ?? [],
    local: chat?.local ?? [],
    agents: chat?.agents ?? [],
    // at the limit the board keeps no more: older pages would push the newest out
    more: !!chat && chat.more && chat.items.length < CHAT_ITEMS_MAX,
    loadingOlder: chat?.loadingOlder ?? false,
    journal: chat?.journal ?? 'loading',
    model: chat?.model,
    mode: chat?.mode,
    ...(chat?.usage ? { usage: chat.usage } : {}),
    agentChats: chat?.agentChats ?? {},
    canSend: (isLive(session) && session.state !== 'needs_input') || (isIdleAsleep(session) && !session.parent_session),
    stopping: chat?.stopAt !== undefined && (session.state === 'running' || (chat?.local.some((m) => !m.failed) ?? false)),
    ...(chat?.returned ? { returned: chat.returned } : {}),
  };
}

/**
 * The message a `del` with `back` of `ops` takes away (T-079), as the chat held it before them or as a `put` of the
 * same batch brought it; only a message of the person.
 */
export function returnedOf(items: readonly ChatItem[], ops: readonly ChatOp[]): ReturnedMessage | undefined {
  const put = new Map<string, ChatItem>();
  for (const op of Array.isArray(ops) ? ops : []) {
    if (op?.op === 'put' && op.item && typeof op.item.id === 'string') put.set(op.item.id, op.item);
    if (op?.op !== 'del' || op.back !== true) continue;
    const it = put.get(op.id) ?? items.find((x) => x.id === op.id);
    if (it?.kind !== 'user') continue;
    return {
      id: it.id,
      text: it.text,
      ...(it.images ? { images: it.images } : {}),
      ...(it.files?.length ? { files: it.files.length } : {}),
    };
  }
  return undefined;
}

/** A question or the plan the hook holds for the board's answer: the newest one. */
export interface PendingAsk {
  ask: string;
  kind: 'question' | 'plan';
  /** the item's id */
  item: string;
}

const askCache = new WeakMap<SessionChat, PendingAsk | null>();
export function pendingAsk(chat: SessionChat | undefined): PendingAsk | null {
  if (!chat) return null;
  const known = askCache.get(chat);
  if (known !== undefined) return known;
  let found: PendingAsk | null = null;
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const x = chat.items[i];
    if (x.kind === 'note' && x.note === 'clear') break;
    if (x.kind === 'question' && x.ask && !x.answers && !x.declined) {
      found = { ask: x.ask, kind: x.kind, item: x.id };
      break;
    }
    if (x.kind === 'plan' && x.ask && !x.outcome) {
      found = { ask: x.ask, kind: x.kind, item: x.id };
      break;
    }
  }
  askCache.set(chat, found);
  return found;
}

type Send = (msg: ClientMessage) => boolean;

/**
 * Keeps one chat per tab of the dock open on the server and applies what comes back. A chat opens (`chat-open`) as its
 * tab appears and once per WebSocket connection — after the connection's first `state`, which drops the tabs of
 * sessions the server no longer knows; with `since` — the number of its last change, so the server sends only what it
 * missed (or a snapshot). A tab gone — `chat-close`, and the chat is forgotten.
 */
export class ChatHub {
  private readonly chats = new Map<string, SessionChat>();
  /** chats of tabs gone from the dock (another project opened): their tab back — opened from their last change */
  private readonly parked = new Map<string, SessionChat>();
  private wanted: readonly string[] = [];
  /** dock tabs currently wanted (`want`), kept separately from live subagent layer subscriptions (`watchLive`) */
  private tabWanted: readonly string[] = [];
  /** ref-counted live child subagent sessions currently open in `<LiveAgentLayer>` (T-274) */
  private readonly liveSubs = new Map<string, number>();
  /** the connection each chat's `chat-open` went on: one per connection */
  private readonly sent = new Map<string, number>();
  private conn = 0;
  /** false between a new connection and its first `state`: the tabs may still lose sessions the server forgot */
  private ready = true;
  private readonly resyncAt = new Map<string, number>();
  private readonly agentTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<() => void>();
  private supportNow: ChatSupport = 'unknown';
  /** when this board last pressed «Остановить» in each chat (ms): a message put back within RETURN_WAIT_MS is its own */
  private readonly stoppedAt = new Map<string, number>();
  private readonly stopTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly send: Send,
    private readonly now: () => number = Date.now,
  ) {}

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  get(session: string): SessionChat | undefined {
    return this.chats.get(session);
  }

  /** Returns the chat whether actively open (`chats`) or cached after leaving a tab/project (`parked`). */
  peek(session: string): SessionChat | undefined {
    return this.chats.get(session) ?? this.parked.get(session);
  }

  /** For the stall journal (T-208): chats open and kept for the way back, items they hold. */
  stats(): { open: number; parked: number; items: number } {
    let items = 0;
    for (const c of this.chats.values()) items += c.items.length;
    for (const c of this.parked.values()) items += c.items.length;
    return { open: this.chats.size, parked: this.parked.size, items };
  }

  readonly support = (): ChatSupport => this.supportNow;

  /**
   * The dock's tabs: a chat for each, opened now; a tab gone — its chat closed on the server and kept a while (`parked`):
   * the tabs of a project left come back with it, and their chats open from their last change.
   */
  want(sessions: readonly string[]): void {
    if (sessions === this.tabWanted || sameIds(sessions, this.tabWanted)) return;
    this.tabWanted = sessions;
    this.syncWanted();
  }

  /**
   * Subscribes to a live child subagent session's chat while `<LiveAgentLayer>` is open (T-274):
   * sends `chat-open` without adding the child to dock tabs, and releases (`chat-close`) on unmount.
   */
  watchLive(session: string): () => void {
    if (!session) return () => {};
    this.liveSubs.set(session, (this.liveSubs.get(session) ?? 0) + 1);
    this.syncWanted();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const n = (this.liveSubs.get(session) ?? 0) - 1;
      if (n <= 0) this.liveSubs.delete(session);
      else this.liveSubs.set(session, n);
      this.syncWanted();
    };
  }

  private syncWanted(): void {
    const merged: string[] = [];
    const keep = new Set<string>();
    for (const id of this.tabWanted) {
      if (keep.has(id)) continue;
      keep.add(id);
      merged.push(id);
    }
    for (const id of this.liveSubs.keys()) {
      if (keep.has(id)) continue;
      keep.add(id);
      merged.push(id);
    }
    let changed = false;
    for (const id of [...this.chats.keys()]) {
      if (keep.has(id)) continue;
      if (this.sent.get(id) === this.conn) this.send({ type: 'chat-close', session: id });
      const chat = this.chats.get(id);
      this.forget(id);
      if (chat) this.park(chat);
      changed = true;
    }
    for (const id of merged) {
      if (this.chats.has(id)) continue;
      const back = this.parked.get(id);
      this.parked.delete(id);
      this.chats.set(id, back ?? emptyChat(id));
      changed = true;
      if (this.ready) this.open(id);
    }
    this.wanted = merged;
    if (changed) this.notify();
  }

  /**
   * The session is gone for good (`session-removed`): a chat kept for its tab is forgotten. A chat of a tab still in the
   * dock goes with the tab (`want`).
   */
  drop(session: string): void {
    this.parked.delete(session);
  }

  /** Kept for the way back: what the server sent and the messages not echoed yet; what waited for an answer does not wait any more. */
  private park(chat: SessionChat): void {
    // a chat that never got its snapshot has nothing to go on from
    if (chat.seq === null) return;
    this.parked.delete(chat.session);
    // a message still on its way shows again with its echo (the changes it missed bring it); one that failed keeps «Повторить»
    this.parked.set(chat.session, { ...chat, local: chat.local.filter((m) => m.failed), loadingOlder: false, agentChats: {}, stopAt: undefined, returned: undefined });
    for (const id of this.parked.keys()) {
      if (this.parked.size <= PARKED_MAX) break;
      this.parked.delete(id);
    }
  }

  /** A new WebSocket connection opened: the chats wait for its first `state` (`reopen`). */
  connected(): void {
    this.conn++;
    this.ready = false;
    // an answer to a gap asked on the old connection will not come: the reopen asks anew
    this.resyncAt.clear();
  }

  /**
   * The first `state` of a connection: every chat opens again — from its last change — and the agents' conversations
   * the person keeps open are asked anew; a page of older items asked on the old connection will not come.
   */
  reopen(): void {
    this.ready = true;
    let changed = false;
    for (const id of this.wanted) {
      const chat = this.chats.get(id);
      if (!chat) continue;
      if (chat.loadingOlder) {
        this.chats.set(id, { ...chat, loadingOlder: false });
        changed = true;
      }
      this.open(id);
      for (const agent of Object.keys(chat.agentChats)) this.send({ type: 'chat-agent', session: id, agent });
    }
    if (changed) this.notify();
  }

  /** A server from before T-053 refused `chat-*`: the dock shows terminals (each new connection asks again). */
  unsupported(): void {
    if (this.supportNow === 'no') return;
    this.supportNow = 'no';
    this.notify();
  }

  receive(msg: ChatServerMessage): void {
    const wasSupport = this.supportNow;
    this.supportNow = 'yes';
    const changed = this.apply(msg);
    if (changed || wasSupport !== 'yes') this.notify();
  }

  private apply(msg: ChatServerMessage): boolean {
    switch (msg.type) {
      case 'chat': {
        const id = msg.snapshot?.session;
        const chat = id ? this.chats.get(id) : undefined;
        if (!id || !chat) return false;
        this.resyncAt.delete(id);
        this.chats.set(id, withSnapshot(chat, msg.snapshot));
        return true;
      }
      case 'chat-ops': {
        const chat = this.chats.get(msg.session);
        if (!chat) return false;
        const r = withOps(chat, msg.seq, msg.ops);
        if (r.gap) {
          this.resync(msg.session, chat);
          return false;
        }
        if (r.chat === chat) return false;
        const back = this.ownReturned(msg.session, chat, msg.ops);
        this.chats.set(msg.session, back ? { ...r.chat, returned: back } : r.chat);
        this.refreshAgents(msg.session, msg.ops);
        return true;
      }
      case 'chat-older': {
        const chat = this.chats.get(msg.session);
        if (!chat) return false;
        const next = withOlder(chat, msg.before, msg.items, msg.more);
        if (next === chat) return false;
        this.chats.set(msg.session, next);
        return true;
      }
      case 'chat-agent': {
        const chat = this.chats.get(msg.session);
        if (!chat) return false;
        const next = withAgentChat(chat, msg.agent, msg.items, msg.more);
        if (next === chat) return false;
        this.chats.set(msg.session, next);
        return true;
      }
    }
    return false;
  }

  /** Older items: one page at a time, while the server has them and the chat is under its limit. */
  loadOlder(session: string): void {
    const chat = this.chats.get(session);
    if (!chat || !chat.more || chat.loadingOlder || !chat.items.length || chat.items.length >= CHAT_ITEMS_MAX) return;
    if (!this.send({ type: 'chat-more', session, before: chat.items[0].id })) return;
    this.set(session, { ...chat, loadingOlder: true });
  }

  /** Opens (loads) the conversation of an agent; it is asked again while the agent works. */
  openAgent(session: string, agent: string): void {
    const chat = this.chats.get(session);
    if (!chat || !agent) return;
    if (!(agent in chat.agentChats)) this.set(session, { ...chat, agentChats: { ...chat.agentChats, [agent]: { items: null, more: false } } });
    this.send({ type: 'chat-agent', session, agent });
  }

  closeAgent(session: string, agent: string): void {
    const key = agentKey(session, agent);
    const t = this.agentTimers.get(key);
    if (t) clearTimeout(t);
    this.agentTimers.delete(key);
    const chat = this.chats.get(session);
    if (!chat || !(agent in chat.agentChats)) return;
    const agentChats = { ...chat.agentChats };
    delete agentChats[agent];
    this.set(session, { ...chat, agentChats });
  }

  /**
   * «Остановить» pressed (or Esc in the field): true — the Esc goes now; false — this board's last Esc is still on its
   * way (the server decides whether it goes, T-099): this press is that one.
   */
  noteStop(session: string): boolean {
    const chat = this.chats.get(session);
    if (chat?.stopAt !== undefined) return false;
    this.stoppedAt.set(session, this.now());
    if (!chat) return true;
    this.set(session, { ...chat, stopAt: this.now() });
    const old = this.stopTimers.get(session);
    if (old) clearTimeout(old);
    this.stopTimers.set(session, setTimeout(() => this.endStop(session), STOP_WAIT_MS));
    return true;
  }

  /** The server answered the Esc (or its answer is lost, STOP_WAIT_MS): the button works again. */
  endStop(session: string): void {
    const t = this.stopTimers.get(session);
    if (t) clearTimeout(t);
    this.stopTimers.delete(session);
    const chat = this.chats.get(session);
    if (chat?.stopAt !== undefined) this.set(session, { ...chat, stopAt: undefined });
  }

  /** The field took the message put back: the chat forgets it. */
  takeReturned(session: string, id: string): void {
    const chat = this.chats.get(session);
    if (chat?.returned?.id === id) this.set(session, { ...chat, returned: undefined });
  }

  /** The message a batch puts back, when this board's «Остановить» went RETURN_WAIT_MS ago or less. */
  private ownReturned(session: string, before: SessionChat, ops: readonly ChatOp[]): ReturnedMessage | undefined {
    const at = this.stoppedAt.get(session);
    if (at === undefined || this.now() - at > RETURN_WAIT_MS) return undefined;
    const back = returnedOf(before.items, ops);
    if (back) this.stoppedAt.delete(session);
    return back;
  }

  /** A message being sent: on screen at once. null — the chat is not open (nothing to show it in). */
  addLocal(session: string, text: string, pictures: readonly string[] = [], opts?: LocalMessageOptions): PendingMessage | null {
    const chat = this.chats.get(session);
    if (!chat) return null;
    const r = withLocal(chat, text, new Date(this.now()).toISOString(), pictures, opts);
    this.set(session, r.chat);
    return r.local;
  }

  /** True while an outgoing quick-question reply for `(itemId, index)` is still in flight (prevents duplicate clicks). */
  hasPendingQuestionReply(session: string, itemId: string, index: number): boolean {
    const chat = this.chats.get(session);
    if (!chat) return false;
    return chat.local.some((m) => !m.failed && m.questionReply?.itemId === itemId && m.questionReply.index === index);
  }

  /** Removes failed local quick-reply attempts for `(itemId, index)` when the person clicks a quick option again. */
  dropFailedQuestionReply(session: string, itemId: string, index: number): void {
    const chat = this.chats.get(session);
    if (!chat) return;
    const next = chat.local.filter((m) => !(m.failed && m.questionReply?.itemId === itemId && m.questionReply.index === index));
    if (next.length !== chat.local.length) this.set(session, { ...chat, local: next });
  }

  /** The same text (and as many attachments/pastes) sent a moment ago and still on its way: a double press, not a second message. */
  justSent(session: string, text: string, pictures = 0, files = 0, pastes = 0): boolean {
    const last = this.chats.get(session)?.local.at(-1);
    return (
      !!last &&
      !last.failed &&
      (last.sendText ?? last.text) === text &&
      (last.images ?? 0) === pictures &&
      (last.files?.length ?? 0) === files &&
      (last.pastes?.length ?? 0) === pastes &&
      this.now() - Date.parse(last.at) < DOUBLE_SEND_MS
    );
  }

  /** The request failed: the message stays with the reason. false — it is gone (the chat closed, discarded). */
  failLocal(session: string, id: string, why: string, code?: string): boolean {
    return this.updateLocal(session, id, (m) => ({ ...m, failed: why, ...(code ? { failedCode: code } : { failedCode: undefined }) }));
  }

  /** Sent again: the message moves to the end, as just sent, without its old reason. null — it is gone. */
  retryLocal(session: string, id: string): PendingMessage | null {
    const chat = this.chats.get(session);
    const m = chat?.local.find((x) => x.id === id);
    if (!chat || !m) return null;
    const rest = { ...chat, local: chat.local.filter((x) => x !== m) };
    const r = withLocal(rest, m.text, new Date(this.now()).toISOString(), m.pictures, {
      ...(m.sendText !== undefined ? { sendText: m.sendText } : {}),
      ...(m.questionReply ? { questionReply: m.questionReply } : {}),
      ...(m.uploadFiles?.length ? { files: m.uploadFiles } : {}),
      ...(m.pastes?.length ? { pastes: m.pastes } : {}),
    });
    this.set(session, r.chat);
    return r.local;
  }

  dropLocal(session: string, id: string): void {
    const chat = this.chats.get(session);
    if (!chat || !chat.local.some((x) => x.id === id)) return;
    this.set(session, { ...chat, local: chat.local.filter((x) => x.id !== id) });
  }

  /**
   * LOCAL_ECHO_MS after the server took a message its echo has not come (a command that leaves no message): it goes,
   * if the journal is read; while there is no journal to show it, it stays — the only sign the message went.
   * true — look again later.
   */
  expireLocal(session: string, id: string): boolean {
    const chat = this.chats.get(session);
    const m = chat?.local.find((x) => x.id === id);
    if (!chat || !m || m.failed) return false;
    if (chat.journal !== 'ok') return true;
    this.dropLocal(session, id);
    return false;
  }

  private updateLocal(session: string, id: string, fn: (m: PendingMessage) => PendingMessage): boolean {
    const chat = this.chats.get(session);
    if (!chat || !chat.local.some((x) => x.id === id)) return false;
    this.set(session, { ...chat, local: chat.local.map((x) => (x.id === id ? fn(x) : x)) });
    return true;
  }

  private open(id: string): void {
    if (this.sent.get(id) === this.conn) return;
    const seq = this.chats.get(id)?.seq;
    const msg: ClientMessage = seq !== null && seq !== undefined ? { type: 'chat-open', session: id, since: seq } : { type: 'chat-open', session: id };
    if (this.send(msg)) this.sent.set(id, this.conn);
  }

  /** A gap: ask for the changes after the last one applied — not again while the answer may still be on its way. */
  private resync(id: string, chat: SessionChat): void {
    const at = this.resyncAt.get(id);
    if (at !== undefined && this.now() - at < RESYNC_MS) return;
    if (chat.seq === null) return;
    if (!this.send({ type: 'chat-open', session: id, since: chat.seq })) return;
    this.resyncAt.set(id, this.now());
    this.sent.set(id, this.conn);
  }

  /** An agent whose conversation is open changed: its conversation is asked again a moment later (once per burst). */
  private refreshAgents(session: string, ops: readonly ChatOp[]): void {
    const chat = this.chats.get(session);
    if (!chat) return;
    for (const op of ops) {
      if (op.op !== 'agent' || !op.agent || !(op.agent.id in chat.agentChats)) continue;
      const agent = op.agent.id;
      const key = agentKey(session, agent);
      if (this.agentTimers.has(key)) continue;
      this.agentTimers.set(
        key,
        setTimeout(() => {
          this.agentTimers.delete(key);
          if (this.chats.get(session)?.agentChats[agent] !== undefined) this.send({ type: 'chat-agent', session, agent });
        }, AGENT_REFRESH_MS),
      );
    }
  }

  private forget(id: string): void {
    this.chats.delete(id);
    this.sent.delete(id);
    this.resyncAt.delete(id);
    this.stoppedAt.delete(id);
    const stop = this.stopTimers.get(id);
    if (stop) clearTimeout(stop);
    this.stopTimers.delete(id);
    for (const [key, t] of this.agentTimers) {
      if (!key.startsWith(`${id}\u0000`)) continue;
      clearTimeout(t);
      this.agentTimers.delete(key);
    }
  }

  private set(session: string, chat: SessionChat): void {
    this.chats.set(session, chat);
    this.notify();
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

const agentKey = (session: string, agent: string): string => `${session}\u0000${agent}`;

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Which dock chats should be actively subscribed on the server (T-282):
 * - phone: only the single visible chat when the dock is open (inactive tabs stay in `ChatHub.parked` with their
 *   cached items and `seq`, so waking on the board or switching projects pulls 0 idle chat snapshots over mobile);
 * - desktop: every dock tab, with the active tab first so it gets wire priority on connect/reconnect.
 */
export function wantedChats(dock: Pick<DockState, 'tabs' | 'active' | 'open'>, phone: boolean): readonly string[] {
  if (phone) return dock.open && dock.active && dock.tabs.includes(dock.active) ? [dock.active] : [];
  if (!dock.active || !dock.tabs.includes(dock.active) || dock.tabs[0] === dock.active) return dock.tabs;
  return [dock.active, ...dock.tabs.filter((id) => id !== dock.active)];
}

/** The board's hub: chat messages go over the board's WebSocket. */
export const chatHub = new ChatHub((msg) => ws.send(msg));

/** The drafts of the chat field (T-148), over the same WebSocket: boot.ts hands it the server's messages. */
export const drafts = new DraftSync((msg) => ws.send(msg));

/**
 * What a tab shows: the person's choice, the chat by default; a server without the chat — the terminal (a page built
 * after the server it talks to, until that server restarts).
 */
export function viewOf(views: DockState['views'], session: string, support: ChatSupport = chatHub.support()): TabView {
  return support === 'no' ? 'term' : views[session] ?? 'chat';
}

/** Follows the dock: on phone subscribes only to the visible chat, on PC to every tab with the active one first (boot.ts, once). */
export function startChats(): () => void {
  const sync = (): void => chatHub.want(wantedChats(getState().dock, matches(PHONE_QUERY)));
  sync();
  const unsub = subscribeUi(sync);
  const mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null;
  mq?.addEventListener('change', sync);
  return () => {
    unsub();
    mq?.removeEventListener('change', sync);
  };
}
