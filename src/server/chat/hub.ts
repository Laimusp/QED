/**
 * ChatHub (T-053, SPEC §«Сессии, обработчики, живое состояние» «Чат»): the chat of each session the boards look at. A channel per session — the journal
 * side (`JournalChat`, types.ts) plus what only the hooks know laid over it: the text while Claude prints it
 * (MessageDisplay) and a question or the plan the PreToolUse hook holds. The hub numbers the changes (`seq`), keeps the
 * last CHAT_RING of them for a board that reconnects, and builds snapshots. The WebSocket layer (ws.ts) subscribes the
 * boards and delivers what the hub emits:
 * - `ops` (session, seq, json): one `chat-ops` message — a batch of the journal or one hook call — serialized once;
 * - `reset` (session): the conversation was rebuilt (another journal file): every board gets a snapshot;
 * - `closed` (session): the channel is gone (the session was removed): its subscriptions go without a word;
 * - `asks` (session): the calls the hook holds for the session changed (one more, answered, dropped, let go) — the App
 *   shows the session waiting for the person while any is held (`asks.ofSession`);
 * - `progress` (session, at): the journal shows Claude going on at `at` (a new step of the conversation, a call's
 *   result) — a window of Claude Code was answered in the terminal (T-095);
 * - `returned` (session, at): after the board's Esc (`stopped`) Claude Code put the person's message back into its
 *   input — Claude stopped before it answered, and no hook or line of the journal says so (T-079).
 *
 * A permission the PermissionRequest hook holds (T-095) is no chat item: the App shows it as the session's
 * `permission`. Claude Code shows the same question in its window in the terminal, and an answer given there leaves the
 * hook's request open — so the hub watches the journal: the call the permission is for (paired by its title and
 * detail, as the journal shows calls) leaving `running`, the person's Esc, a new step of the conversation after it was
 * asked, or the agent that asked it going on — and lets the request go (`{}`, Claude Code ignores it by then).
 *
 * Text being printed is an item `live:<message_id>` (`live: true`): its first batch goes as a `put` of the whole item,
 * each next one as `append` of that batch (one out of order — the whole item again). The journal's block takes its
 * place (`put` with `replace`) — paired by the same text (whitespace aside), else by the start of it (the block came
 * before the last batch), else the oldest one whose last batch came. One without a pair after Stop, or LIVE_SETTLE_MS
 * after its last batch, loses `live` and stays until its block comes. A held question or plan is the item of its call
 * (`toolu_…`): the journal's one with `ask` added, or one built from the hook's input until the journal brings its
 * own; once answered, it shows the answer at once, without waiting for the journal.
 *
 * `seq` starts at the clock's milliseconds and jumps to them on a rebuild: a board with a number from before a restart
 * of the server, or from an older journal, can never take the new changes for its own and gets a snapshot.
 */
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import {
  CHAT_IMAGES_BYTES_MAX,
  CHAT_PAGE,
  CHAT_RING,
  type ChatAgent,
  type ChatAgentItem,
  type ChatFile,
  type ChatItem,
  type ChatOp,
  type ChatPlanItem,
  type ChatQuestionItem,
  type ChatSnapshot,
  type ChatTextItem,
  type ChatToolItem,
  type ChatUserItem,
  type ServerMessage,
  type SessionPermission,
} from '../../shared/api.js';
import { shorten } from '../../shared/labels.js';
import { promptKey } from '../../shared/prompt.js';
import {
  AskBook,
  LET_GO,
  PlanDecisions,
  askItem,
  permissionModeOf,
  planApprovedBody,
  planRejectedBody,
  type AskInput,
  type AskKind,
  type HeldAsk,
  type HookAnswer,
  type PlanPermission,
} from './asks.js';
import { isCompaction } from '../hooks.js';
import { imagePayload } from './images.js';
import { TITLE_MAX, clip, toolDetail, toolTitle } from './parse.js';
import { samePath } from './paths.js';
import type { CreateJournalChat, CutPoint, JournalChat, UserImageBytes } from './types.js';

/** A live text without its journal block becomes an ordinary one this long after its last batch. */
export const LIVE_SETTLE_MS = 30_000;
/** A channel nobody looks at whose journal is no longer followed is forgotten after this long (it is read anew on demand). */
export const IDLE_DROP_MS = 5 * 60_000;
/** After the process exits its journal is followed this long more: the last lines are written right before the exit. */
export const END_GRACE_MS = 2_000;
/** Serialized changes kept per channel at most, besides CHAT_RING messages: a long text printed batch by batch is big. */
export const RING_MAX_BYTES = 8 * 1024 * 1024;
/** Journal texts that came without a live one are looked at by later batches this long. */
const UNPAIRED_KEEP_MS = 30_000;
const UNPAIRED_MAX = 20;
/** Messages whose live text the journal took over: their later batches are ignored. */
const DONE_MESSAGES_MAX = 200;
/** Transcript paths learnt from hooks for sessions without a channel. */
const TRANSCRIPTS_MAX = 1000;
/** How often `turnSince` reads the journal while it waits for a turn: Claude Code writes its `dequeue` ~10 ms after an Esc. */
const TURN_LOOK_MS = 50;

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface ChatHubOptions {
  createJournal: CreateJournalChat;
  log?: (line: string) => void;
  liveSettleMs?: number;
  idleDropMs?: number;
  endGraceMs?: number;
  /** the journal's poll, ms (tests — less) */
  pollMs?: number;
  /** how long after an Esc the journal is looked at, ms (ESC_SETTLE_MS of journal.ts; tests — less) */
  escSettleMs?: number;
  ringMaxBytes?: number;
  /** how long a decision on a plan waits for its PermissionRequest, ms (PLAN_DECISION_TTL_MS) */
  planDecisionMs?: number;
  /** called when a parent tool item binds to a live inter-environment subagent (persists `tool_use`, T-306) */
  onLiveAgentBind?: (parent: string, childId: string, toolUse: string) => void;
  /** resolves transformed user messages (`ChatUserItem.id → originalText`) so the feed always shows the person's text (T-328) */
  resolveUserItems?: (session: string, items: readonly ChatItem[]) => ReadonlyMap<string, string>;
  /** resolves transformed user messages & attached user files (`ChatUserItem.id → { text, files? }`, T-328, T-406) */
  resolveUserDisplay?: (session: string, items: readonly ChatItem[]) => ReadonlyMap<string, { text: string; files?: readonly ChatFile[] }>;
  /** resolves HMAC-verified `<qed-peer-message>` user rows into honest peer-sender items (T-429) */
  resolvePeerUserItem?: (session: string, item: ChatUserItem) => ChatUserItem;
  /** resolves a single transformed prompt/message text back to its recorded readable original (T-367) */
  resolveOriginalText?: (session: string, raw: string, atIso?: string) => string;
  /** resolves server-verified files attached by `mcp__qed__attach_file` for a confirmed tool item (T-350) */
  resolveToolFiles?: (session: string, item: ChatToolItem) => ChatFile[] | undefined;
}

/** How to open the channel of a session. */
export interface OpenChat {
  /** the session's folder */
  cwd: string;
  /** its journal: computed (paths.ts) — a transcript path a hook brought wins */
  file: string;
  /** follow the journal as it is written (a live session); false — read it once */
  follow: boolean;
  /** the channel of a board's pty: kept while its process runs */
  pty: boolean;
  /**
   * the session's journal moved to `file` (T-200, a chat moved into a project or out of every one): the chat leaves the
   * one it follows — a transcript path a hook brought before included — and every board gets the conversation anew
   */
  moved?: boolean;
}

/** One batch of MessageDisplay. */
export interface DisplayInput {
  messageId: string;
  index: number;
  final: boolean;
  delta: string;
  transcriptPath?: string;
  /** the batch came from inside a subagent: not the session's own text */
  agentId?: string;
}

/** The body of `POST /hook/display` → a batch; null — not a MessageDisplay batch. */
export function parseDisplayInput(body: unknown): DisplayInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.message_id !== 'string' || !MESSAGE_ID_RE.test(b.message_id)) return null;
  const index = typeof b.index === 'number' && Number.isInteger(b.index) && b.index >= 0 && b.index <= 100_000 ? b.index : null;
  if (index === null) return null;
  const out: DisplayInput = { messageId: b.message_id, index, final: b.final === true, delta: typeof b.delta === 'string' ? b.delta : '' };
  if (typeof b.transcript_path === 'string' && b.transcript_path) out.transcriptPath = b.transcript_path;
  if (typeof b.agent_id === 'string' && b.agent_id) out.agentId = b.agent_id;
  return out;
}

interface LiveText {
  id: string;
  message: string;
  at: string;
  /** deltas by batch index */
  parts: string[];
  final: boolean;
  /** `live` taken off: no more batches are expected */
  settled: boolean;
  /** put to the boards at least once (an empty text is not) */
  shown: boolean;
  /** the text the boards have */
  sent: string;
  timer: ReturnType<typeof setTimeout> | null;
}

interface AskOverlay {
  /** the call's id: the item's */
  id: string;
  kind: AskKind;
  /** built from the hook's input */
  item: ChatQuestionItem | ChatPlanItem;
  /** held: the board answers with it */
  ask?: string;
  answers?: Record<string, string>;
  outcome?: 'approved' | 'rejected';
  feedback?: string;
  /** the boards got the item built from the hook's input (the journal had none): the journal's one goes to the end */
  temp?: boolean;
}

/** A permission held for the session (T-095): what it asks, and how the journal tells it was answered elsewhere. */
interface PermWatch {
  /** the held ask's id (`HeldAsk.id`) */
  ask: string;
  /** the call as the journal shows it (`callKey`): pairs the permission with its call */
  key: string;
  view: SessionPermission;
  /** when the hook brought it, ms */
  at: number;
  /** the journal's call it is for (`toolu_…`), once found */
  call?: string;
  /** asked by this agent of the session, at this many steps of it */
  agent?: string;
  steps?: number;
}

interface Channel {
  session: string;
  cwd: string;
  pty: boolean;
  /** the process of a pty channel exited */
  ended: boolean;
  follow: boolean;
  journal: JournalChat;
  ready: Promise<void>;
  isReady: boolean;
  seq: number;
  ring: Array<{ seq: number; json: string }>;
  ringBytes: number;
  subs: number;
  idle: ReturnType<typeof setTimeout> | null;
  endTimer: ReturnType<typeof setTimeout> | null;
  /** ids of the journal's items the boards have: a `put` of an id not here is a new item */
  shown: Set<string>;
  /** live texts by item id, oldest first */
  live: Map<string, LiveText>;
  done: Set<string>;
  unpaired: Array<{ id: string; text: string; at: number }>;
  asks: Map<string, AskOverlay>;
  /** permissions held, oldest first (T-095) */
  perms: Map<string, PermWatch>;
  closed: boolean;
}

export interface ChatHub {
  on(event: 'ops', listener: (session: string, seq: number, json: string) => void): this;
  on(event: 'reset' | 'closed' | 'asks', listener: (session: string) => void): this;
  /** the journal brought a new note that the person stopped Claude (Esc); `at` — its time */
  on(event: 'interrupted', listener: (session: string, at: string) => void): this;
  /** the journal brought a new message of the person (or one put in Claude Code's queue): `text` as it holds it */
  on(event: 'user', listener: (session: string, text: string) => void): this;
  /** the journal shows Claude going on: a new step of the conversation or a call's result, the latest at `at` (ISO) */
  on(event: 'progress', listener: (session: string, at: string) => void): this;
  /** after the board's Esc Claude Code put the message back into its input: Claude stopped; `at` — the Esc's time */
  on(event: 'returned', listener: (session: string, at: string) => void): this;
  off(event: 'ops', listener: (session: string, seq: number, json: string) => void): this;
  off(event: 'reset' | 'closed' | 'asks', listener: (session: string) => void): this;
  off(event: 'interrupted' | 'user' | 'progress' | 'returned', listener: (session: string, value: string) => void): this;
  emit(event: 'ops', session: string, seq: number, json: string): boolean;
  emit(event: 'reset' | 'closed' | 'asks', session: string): boolean;
  emit(event: 'interrupted' | 'user' | 'progress' | 'returned', session: string, value: string): boolean;
}

export class ChatHub extends EventEmitter {
  private readonly channels = new Map<string, Channel>();
  private readonly transcripts = new Map<string, string>();
  /**
   * the last permission mode other than `plan` the hooks of each session told (`permission_mode` of their inputs):
   * where an approved plan returns the session. The journal's `permission-mode` lines are written late: its mode is
   * only the fallback (`modeBeforePlan`)
   */
  private readonly modes = new Map<string, string>();
  /**
   * the permission mode each session is in as its hooks last told it (`plan` too): what the chat shows — ahead of the
   * journal, whose mode comes late; each change goes to the boards as `meta {mode}`
   */
  private readonly current = new Map<string, string>();
  /** live child subagents projected into each parent session (T-274): parentId → (childId → ChatAgent) */
  private readonly liveAgents = new Map<string, Map<string, ChatAgent>>();
  /** parent `qed agent` / `mcp__qed__*` tool item id → live child session id (T-274, T-307) */
  private readonly liveBindings = new Map<string, Map<string, string>>();
  /** Claude Code 120s MCP background task id → bound parent tool item id (T-307) */
  private readonly mcpBgTasks = new Map<string, Map<string, string>>();
  /** live child session ids currently rendered via synthetic `live-agent:<id>` card until paired with a tool item */
  private readonly syntheticLive = new Map<string, Set<string>>();
  /** recently uploaded image paths per session (T-329): serves queued/held user messages before journal base64 arrives */
  private readonly sentImages = new Map<string, Array<{ text: string; paths: readonly string[]; at: number }>>();
  readonly asks = new AskBook();
  readonly plans: PlanDecisions;
  private readonly log: (line: string) => void;
  private readonly liveSettleMs: number;
  private readonly idleDropMs: number;
  private readonly endGraceMs: number;
  private readonly ringMaxBytes: number;

  constructor(private readonly o: ChatHubOptions) {
    super();
    this.log = o.log ?? (() => {});
    this.liveSettleMs = o.liveSettleMs ?? LIVE_SETTLE_MS;
    this.idleDropMs = o.idleDropMs ?? IDLE_DROP_MS;
    this.endGraceMs = o.endGraceMs ?? END_GRACE_MS;
    this.ringMaxBytes = o.ringMaxBytes ?? RING_MAX_BYTES;
    this.plans = new PlanDecisions(o.planDecisionMs);
  }

  // ---------- channels -------------------------------------------------------------------------------

  has(session: string): boolean {
    return this.channels.has(session);
  }

  /**
   * The channel of `session`, opened now if there is none (a transcript path a hook brought before wins over `o.file`).
   * A pty channel opened over a lazy one (the board started the pty while a board looked at an old journal) takes its
   * place: the boards get a snapshot.
   */
  open(session: string, o: OpenChat): void {
    const had = this.channels.get(session);
    // a pty's chat replaces one only looked at, or the ended one of the same session continued (`claude --resume`)
    if (had && !o.moved && !(o.pty && (!had.pty || had.ended))) return;
    if (had) this.close(had, false);
    if (o.moved) {
      this.transcripts.delete(session);
      this.transcripts.set(session, o.file);
    }
    const file = this.transcripts.get(session) ?? o.file;
    const ch: Channel = {
      session,
      cwd: o.cwd,
      pty: o.pty,
      ended: false,
      follow: o.follow,
      journal: null as unknown as JournalChat,
      ready: Promise.resolve(),
      isReady: false,
      seq: Date.now(),
      ring: [],
      ringBytes: 0,
      subs: had?.subs ?? 0,
      idle: null,
      endTimer: null,
      shown: new Set(),
      live: new Map(),
      done: new Set(),
      unpaired: [],
      asks: new Map(),
      perms: new Map(),
      closed: false,
    };
    this.channels.set(session, ch);
    this.startJournal(ch, file, !!had);
    if (!ch.subs) this.maybeIdle(ch);
  }

  /** Resolves once the channel's journal has been read (at once for a session without a channel). */
  whenReady(session: string): Promise<void> {
    return this.channels.get(session)?.ready ?? Promise.resolve();
  }

  /** A board follows the chat of `session` (ws.ts): the channel is kept while anyone does. */
  retain(session: string): void {
    const ch = this.channels.get(session);
    if (!ch) return;
    ch.subs++;
    if (ch.idle) clearTimeout(ch.idle);
    ch.idle = null;
  }

  release(session: string): void {
    const ch = this.channels.get(session);
    if (!ch) return;
    ch.subs = Math.max(0, ch.subs - 1);
    this.maybeIdle(ch);
  }

  /** The process of the session exited: its held calls go their own way, live texts settle, following stops soon. */
  ended(session: string): void {
    this.plans.forget(session);
    const ch = this.channels.get(session);
    if (!ch || ch.ended) return;
    ch.ended = true;
    const ops: ChatOp[] = [];
    this.letGoAll(ch, ops);
    this.settleAll(ch, ops);
    this.emitOps(ch, ops);
    if (ch.endTimer) clearTimeout(ch.endTimer);
    ch.endTimer = setTimeout(() => {
      ch.endTimer = null;
      if (ch.closed) return;
      ch.journal.stop();
      ch.follow = false;
      this.maybeIdle(ch);
    }, this.endGraceMs);
    ch.endTimer.unref?.();
  }

  /** The session was removed: its channel closes and is forgotten. */
  remove(session: string): void {
    const ch = this.channels.get(session);
    if (ch) this.close(ch, true);
    this.transcripts.delete(session);
    this.modes.delete(session);
    this.current.delete(session);
    this.liveAgents.delete(session);
    this.liveBindings.delete(session);
    this.mcpBgTasks.delete(session);
    this.syntheticLive.delete(session);
    this.sentImages.delete(session);
    this.plans.forget(session);
  }

  /** Projected live child subagent for `parent` by child `session_id` (T-274). */
  liveAgentOf(parent: string, childId: string): ChatAgent | undefined {
    return this.liveAgents.get(parent)?.get(childId);
  }

  /**
   * Restores a persisted historical child subagent into `parent`'s projection map without overwriting
   * an already-tracked live entry (T-306, T-307). Pre-binds `agent.tool_use` and any resumed `extraToolUses`.
   */
  hydrateLiveAgent(parent: string, agent: ChatAgent, extraToolUses?: readonly string[]): void {
    let map = this.liveAgents.get(parent);
    if (!map) {
      map = new Map();
      this.liveAgents.set(parent, map);
    }
    if (map.has(agent.id)) return;
    const stored: ChatAgent = { ...agent };
    map.set(agent.id, stored);
    const toBind = new Set<string>(extraToolUses ?? []);
    if (stored.tool_use) toBind.add(stored.tool_use);
    if (toBind.size) {
      let bindings = this.liveBindings.get(parent);
      if (!bindings) {
        bindings = new Map();
        this.liveBindings.set(parent, bindings);
      }
      for (const tid of toBind) {
        if (tid && !bindings.has(tid)) bindings.set(tid, stored.id);
      }
    }
  }

  /**
   * Locates an unbound running `mcp__qed__call_agent` / `mcp__qed__start_agent` tool item in `parent`'s journal
   * when the MCP client did not pass `tool_use_id` in `_meta` (Antigravity, T-307).
   */
  findUnboundMcpTool(parent: string, tool: 'call_agent' | 'start_agent', args: Record<string, unknown>): string | undefined {
    const ch = this.channels.get(parent);
    if (!ch || ch.closed) return undefined;
    const wantName = tool === 'start_agent' ? MCP_QED_START : MCP_QED_CALL;
    const bindings = this.liveBindings.get(parent);
    const live = this.liveAgents.get(parent);
    const reserved = new Set<string>();
    if (live) {
      for (const a of live.values()) if (a.tool_use) reserved.add(a.tool_use);
    }
    const candidates: Array<{ item: ChatToolItem; parsed: ParsedQedMcpTool }> = [];
    const items = ch.journal.items();
    for (let i = items.length - 1, n = 0; i >= 0 && n < 50; i--, n++) {
      const it = items[i];
      if (it.kind !== 'tool' || it.name !== wantName || it.status !== 'running') continue;
      if (bindings?.has(it.id) || reserved.has(it.id)) continue;
      const parsed = parseQedMcpTool(it);
      if (parsed) candidates.push({ item: it, parsed });
    }
    if (!candidates.length) return undefined;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : '');
    const wantResume = str(args.resume);
    const wantDesc = str(args.desc);
    const wantRole = str(args.role);
    const wantAgent = str(args.agent);
    const wantModel = str(args.model);
    const wantPrompt = str(args.prompt).slice(0, 120);
    // Drop any candidate whose known arguments explicitly contradict this MCP call (prevents cross-binding parallel Antigravity calls)
    const compatible = candidates.filter((c) => {
      if (wantResume && c.parsed.resume && c.parsed.resume !== wantResume) return false;
      if (wantDesc && c.parsed.desc && c.parsed.desc.toLowerCase() !== wantDesc) return false;
      if (wantRole && c.parsed.role && c.parsed.role.toLowerCase() !== wantRole) return false;
      if (wantAgent && c.parsed.agent && c.parsed.agent.toLowerCase() !== wantAgent) return false;
      if (wantModel && c.parsed.model && c.parsed.model.toLowerCase() !== wantModel) return false;
      if (wantPrompt && c.parsed.promptPrefix) {
        const p = c.parsed.promptPrefix.toLowerCase();
        const a = wantPrompt.slice(0, 40);
        const b = p.slice(0, 40);
        if (!p.startsWith(a) && !wantPrompt.startsWith(b)) return false;
      }
      return true;
    });
    if (!compatible.length) return undefined;
    if (wantResume) {
      const hit = compatible.find((c) => c.parsed.resume === wantResume);
      if (hit) return hit.item.id;
    }
    if (wantDesc) {
      const hit = compatible.find((c) => c.parsed.desc?.toLowerCase() === wantDesc);
      if (hit) return hit.item.id;
    }
    if (wantRole || wantAgent || wantModel || wantPrompt) {
      const hit = compatible.find(
        (c) =>
          (!wantRole || c.parsed.role?.toLowerCase() === wantRole) &&
          (!wantAgent || c.parsed.agent?.toLowerCase() === wantAgent) &&
          (!wantModel || c.parsed.model?.toLowerCase() === wantModel) &&
          (!wantPrompt || !c.parsed.promptPrefix || c.parsed.promptPrefix.toLowerCase().startsWith(wantPrompt.slice(0, 60))),
      );
      if (hit) return hit.item.id;
    }
    return compatible.length === 1 ? compatible[0].item.id : undefined;
  }

  /**
   * Projects or updates a live inter-environment child subagent into `parent`'s chat (T-274, T-306, T-307):
   * binds directly by `tool_use_id` (MCP bridge), else pairs with an unbound `mcp__qed__call_agent` / `start_agent`,
   * `qed agent` Bash/PowerShell call, or wrapper printing the child UUID, or shows a temporary live card until it arrives.
   */
  upsertLiveAgent(parent: string, agent: ChatAgent): void {
    let map = this.liveAgents.get(parent);
    if (!map) {
      map = new Map();
      this.liveAgents.set(parent, map);
    }
    const prev = map.get(agent.id);
    const stored: ChatAgent = { ...agent, ...(agent.tool_use || prev?.tool_use ? { tool_use: agent.tool_use || prev?.tool_use } : {}) };
    map.set(agent.id, stored);
    const ch = this.channels.get(parent);
    if (!ch || ch.closed) return;

    const ops: ChatOp[] = [];
    let bindings = this.liveBindings.get(parent);
    const boundIds = bindings ? [...bindings.entries()].filter(([, cid]) => cid === agent.id).map(([tid]) => tid) : [];
    const journalItems = ch.journal.items();

    // Direct binding by explicit `tool_use_id` (also handles a resumed child receiving a new tool_use_id)
    if (stored.tool_use && !boundIds.includes(stored.tool_use)) {
      const exact = journalItems.find((it): it is ChatToolItem => it.kind === 'tool' && it.id === stored.tool_use);
      if (exact && !bindings?.has(exact.id)) {
        if (!bindings) {
          bindings = new Map();
          this.liveBindings.set(parent, bindings);
        }
        bindings.set(exact.id, stored.id);
        this.recordMcpBgTask(parent, exact);
        this.o.onLiveAgentBind?.(parent, stored.id, exact.id);
        const synId = `live-agent:${stored.id}`;
        const wasSyn = this.syntheticLive.get(parent)?.delete(stored.id) ?? false;
        ops.push(wasSyn ? { op: 'put', item: liveAgentItem(exact, stored), replace: synId } : { op: 'put', item: liveAgentItem(exact, stored) });
        boundIds.push(exact.id);
        this.collectSuppressedBgNotes(ch, exact.id, ops);
      }
    }

    // Heuristic scan ONLY when no explicit `tool_use_id` is waiting for its journal row
    if (!boundIds.length && !stored.tool_use) {
      const single = new Map([[stored.id, stored]]);
      for (let i = journalItems.length - 1, n = 0; i >= 0 && n < 100; i--, n++) {
        const it = journalItems[i];
        if (it.kind !== 'tool') continue;
        if (bindings?.has(it.id)) continue;
        if (MCP_QED_NON_PLAQUE.has(it.name)) continue;
        const mcpParsed = parseQedMcpTool(it);
        const shellParsed = mcpParsed ? null : parseQedAgentTool(it);
        const ok = mcpParsed
          ? matchesLiveMcp(mcpParsed, it, stored)
          : shellParsed
            ? matchesLiveAgent(shellParsed, it, stored)
            : !!findLiveAgentByResult(it, single, new Set());
        if (!ok) continue;
        if (!bindings) {
          bindings = new Map();
          this.liveBindings.set(parent, bindings);
        }
        bindings.set(it.id, stored.id);
        if (!stored.tool_use) stored.tool_use = it.id;
        this.recordMcpBgTask(parent, it);
        this.o.onLiveAgentBind?.(parent, stored.id, it.id);
        const synId = `live-agent:${stored.id}`;
        const wasSyn = this.syntheticLive.get(parent)?.delete(stored.id) ?? false;
        ops.push(wasSyn ? { op: 'put', item: liveAgentItem(it, stored), replace: synId } : { op: 'put', item: liveAgentItem(it, stored) });
        boundIds.push(it.id);
        this.collectSuppressedBgNotes(ch, it.id, ops);
        break;
      }
    } else if (boundIds.length) {
      for (const tid of boundIds) {
        const it = journalItems.find((x) => x.id === tid);
        if (it?.kind === 'tool') {
          this.recordMcpBgTask(parent, it);
          ops.push({ op: 'put', item: liveAgentItem(it, stored) });
        }
      }
    }

    if (!boundIds.length) {
      let syn = this.syntheticLive.get(parent);
      if (!syn) {
        syn = new Set();
        this.syntheticLive.set(parent, syn);
      }
      syn.add(stored.id);
      ops.push({ op: 'put', item: syntheticAgentItem(stored) });
    }

    ops.push({ op: 'agent', agent: { ...stored } });
    this.emitOps(ch, ops);
  }

  /** The server stops: every held call answers `{}`, no journal is followed, no timer fires. */
  shutdown(): void {
    for (const ch of [...this.channels.values()]) this.close(ch, false);
    this.asks.letGoAll();
    this.transcripts.clear();
  }

  /**
   * The PermissionRequest of ExitPlanMode of `session` — Claude Code asks it right after the held PreToolUse of the plan
   * answered: the board's decision at once (approved — the session back in its mode before the plan), or `{}` when none
   * waits (the plan went to the terminal, no board answered, too late): Claude Code shows its window.
   */
  planPermission(session: string, p: PlanPermission): HookAnswer {
    if (p.transcriptPath) this.noteTranscript(session, p.transcriptPath, false);
    this.noteMode(session, p.permissionMode);
    const d = this.plans.take(session);
    if (!d) return LET_GO;
    if (!d.approve) return planRejectedBody(d.feedback);
    const mode = this.modeBeforePlan(session);
    // the session leaves plan for it now: the chat shows it at once, not when a later hook tells it
    if (mode) this.noteMode(session, mode);
    return planApprovedBody(p.input, mode);
  }

  /**
   * Where an approved plan returns the session: the last mode other than `plan` its hooks told; none — the journal's
   * mode, when it is not `plan` (its lines come late, so it may still name the mode before); else unknown.
   */
  private modeBeforePlan(session: string): string | undefined {
    const told = this.modes.get(session);
    if (told) return told;
    const journal = this.channels.get(session)?.journal.mode();
    return journal && journal !== 'plan' && /^[A-Za-z]{1,40}$/.test(journal) ? journal : undefined;
  }

  // ---------- what the boards read -------------------------------------------------------------------

  /** The chat as it is now: the latest `limit` items (default CHAT_PAGE). null — no channel. */
  snapshot(session: string, limit: number = CHAT_PAGE): ChatSnapshot | null {
    const ch = this.channels.get(session);
    if (!ch) return null;
    const all = this.compose(ch);
    const items = all.slice(-Math.max(1, limit));
    const snap: ChatSnapshot = { session, seq: ch.seq, items, more: all.length > items.length, agents: this.mergedAgents(ch), journal: ch.journal.journal() };
    const model = ch.journal.model();
    // the hooks' mode is ahead of the journal's
    const mode = this.current.get(session) ?? ch.journal.mode();
    if (model) snap.model = model;
    if (mode) snap.mode = mode;
    const usage = ch.journal.usage?.();
    if (usage) snap.usage = usage;
    return snap;
  }

  /** Latest change number emitted by `session`'s channel; null — no ready channel. */
  seqOf(session: string): number | null {
    const ch = this.channels.get(session);
    return ch && ch.isReady ? ch.seq : null;
  }

  /**
   * The `chat-ops` messages after `since`, serialized, oldest first ([] — nothing missed); null — not all of them are
   * kept (or the number is not this channel's): the board needs a snapshot.
   */
  since(session: string, since: number): string[] | null {
    const ch = this.channels.get(session);
    if (!ch || !ch.isReady) return null;
    if (since === ch.seq) return [];
    if (since > ch.seq) return null;
    const first = ch.ring[0];
    if (!first || first.seq > since + 1) return null;
    return ch.ring.filter((m) => m.seq > since).map((m) => m.json);
  }

  /** Items older than `before`, a page of CHAT_PAGE; an id the chat does not have → none. null — no channel. */
  older(session: string, before: string): { items: ChatItem[]; more: boolean } | null {
    const ch = this.channels.get(session);
    if (!ch) return null;
    const all = this.compose(ch);
    const at = all.findIndex((i) => i.id === before);
    if (at < 0) return { items: [], more: false };
    const start = Math.max(0, at - CHAT_PAGE);
    return { items: all.slice(start, at), more: start > 0 };
  }

  /** The conversation of one agent: its latest CHAT_PAGE items. null — no channel or no such agent. */
  async agentItems(session: string, agent: string): Promise<{ items: ChatItem[]; more: boolean } | null> {
    const ch = this.channels.get(session);
    if (!ch) return null;
    const all = await ch.journal.agentItems(agent);
    if (!all) return null;
    const userMap = this.resolveUserMap(session, all);
    const projected = all.map((it) => {
      if (it.kind === 'user') return projectUserItem(it, userMap?.get(it.id));
      if (it.kind === 'tool') return this.hydrateToolItem(session, it);
      return it;
    });
    const items = projected.slice(-CHAT_PAGE);
    return { items, more: projected.length > items.length };
  }

  // ---------- hooks ----------------------------------------------------------------------------------

  /**
   * An event of `qed hook` (POST /hook) of `session`: its transcript path (SessionStart: the conversation goes on in it —
   * /clear, /resume), Stop (live texts settle), SessionEnd of a session the board did not start (following stops).
   */
  hookEvent(session: string, event: string, payload: Record<string, unknown>): void {
    const tp = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
    if (tp) this.noteTranscript(session, tp, event === 'session-start');
    this.noteMode(session, permissionModeOf(payload));
    const ch = this.channels.get(session);
    if (!ch || ch.closed) return;
    // a window of Claude Code is closed by now: the person's prompt, a new conversation, the end; a Stop — the turn's own;
    // a compaction is none of them (T-119): an agent's window open while the main thread compacted still waits
    if (event === 'user-prompt-submit' || (event === 'session-start' && !isCompaction(event, payload)) || event === 'session-end') this.retirePerms(ch, [...ch.perms.keys()]);
    // a turn that ended on an API error (StopFailure, T-100) is over as well as one with a Stop
    else if (event === 'stop' || event === 'stop-failure') this.retirePerms(ch, mainPerms(ch));
    if (event === 'stop' || event === 'stop-failure') {
      const ops: ChatOp[] = [];
      this.settleAll(ch, ops);
      this.emitOps(ch, ops);
    }
    if (event === 'session-end' && !ch.pty && ch.follow) {
      ch.journal.stop();
      ch.follow = false;
      this.maybeIdle(ch);
    }
  }

  /**
   * The board sent Esc into the session's terminal at `at` (ms): the journal, a moment later, tells whether Claude Code
   * put the person's last message back into its input (`returned`).
   */
  stopped(session: string, at: number = Date.now()): void {
    const ch = this.channels.get(session);
    if (ch && !ch.closed && !ch.ended) ch.journal.escaped?.(at);
  }

  /**
   * Whether Claude Code began a turn at `since` (ms) or later — took a message from its queue, or a message of the
   * person started one — as the session's journal tells it (T-099), or as `also` says (a hook): the journal is read at
   * once, then every TURN_LOOK_MS until `until`. No chat of the session — false.
   */
  async turnSince(session: string, since: number, until: number, also: () => boolean = () => false): Promise<boolean> {
    for (;;) {
      const ch = this.channels.get(session);
      if (!ch || ch.closed) return false;
      await ch.journal.readNow?.();
      if ((ch.journal.turnAt?.() ?? 0) >= since || also()) return true;
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(TURN_LOOK_MS, left)));
    }
  }

  /** The conversation of `session` now, oldest first (the journal's; the hooks' overlays aside); [] — no chat. */
  items(session: string): readonly ChatItem[] {
    const ch = this.channels.get(session);
    return ch && !ch.closed ? ch.journal.items() : [];
  }

  /**
   * The composed conversation of `session` as the boards see it (hydrated `mcp__qed__attach_file` tool rows, projected
   * child agent plaques, hook overlays); used by file authorization (`App.chatFile`, T-350).
   */
  composedItems(session: string): readonly ChatItem[] {
    const ch = this.channels.get(session);
    return ch && !ch.closed ? this.compose(ch) : [];
  }

  /** The person's original text for user item `itemId` when transformed by a profile or long paste (T-328, T-406), else `fallback`. */
  displayUserText(session: string, itemId: string, fallback: string): string {
    const ch = this.channels.get(session);
    if (!ch || ch.closed) return fallback;
    return this.userDisplayMap(ch)?.get(itemId)?.text ?? fallback;
  }

  /** The journal the chat of `session` follows now, else the last transcript path a hook brought; null — none known. */
  transcriptOf(session: string): string | null {
    const ch = this.channels.get(session);
    if (ch && !ch.closed) return ch.journal.file();
    return this.transcripts.get(session) ?? null;
  }

  /**
   * Where a rewind of `session`'s conversation to item `id` cuts it (T-212), the journal read to its end first.
   * undefined — no live chat, or not a place to cut.
   */
  async cutPoint(session: string, id: string): Promise<CutPoint | undefined> {
    const ch = this.channels.get(session);
    if (!ch || ch.closed || ch.ended || !ch.journal.cutPoint) return undefined;
    await ch.journal.readNow?.();
    return ch.closed || ch.ended ? undefined : ch.journal.cutPoint(id);
  }

  /** Reads the journal of `session`'s chat to its end now: what it changed reaches the boards before this resolves. */
  async readNow(session: string): Promise<void> {
    const ch = this.channels.get(session);
    if (ch && !ch.closed) await ch.journal.readNow?.();
  }

  /** Records paths of images just saved for a user message of `session` so queued/held items serve them immediately (T-329). */
  noteSentImages(session: string, text: string, paths: readonly string[], at = Date.now()): void {
    if (!paths.length) return;
    let list = this.sentImages.get(session);
    if (!list) {
      list = [];
      this.sentImages.set(session, list);
    }
    list.push({ text: promptKey(text), paths: [...paths], at });
    if (list.length > 32) list.splice(0, list.length - 32);
  }

  /**
   * The `index`-th (0-based) picture attached by the person to user message `itemId` of `session` (T-329):
   * asks the journal first (embedded base64 or localImage), falling back to recently uploaded files for queued/held items.
   */
  async userImage(session: string, itemId: string, index: number): Promise<UserImageBytes | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    const ch = this.channels.get(session);
    if (!ch || ch.closed) return null;
    const fromJournal = await ch.journal.userImage?.(itemId, index);
    if (fromJournal) return fromJournal;
    const items = ch.journal.items();
    const item = items.find((it): it is ChatUserItem => it.kind === 'user' && it.id === itemId);
    if (!item || !item.queued || !item.images || index >= item.images) return null;
    const key = promptKey(item.text);
    const queuedSame = items.filter((it): it is ChatUserItem => it.kind === 'user' && it.queued === true && it.images === item.images && promptKey(it.text) === key);
    const ord = queuedSame.findIndex((it) => it.id === itemId);
    if (ord < 0) return null;
    const itemAt = Date.parse(item.at);
    const sent = (this.sentImages.get(session) ?? []).filter(
      (s) => s.paths.length === item.images && s.text === key && (!Number.isFinite(itemAt) || Math.abs(itemAt - s.at) <= 120_000),
    );
    if (sent.length < queuedSame.length) return null;
    const match = sent[sent.length - queuedSame.length + ord];
    const file = match?.paths[index];
    if (!file) return null;
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > CHAT_IMAGES_BYTES_MAX) return null;
      return imagePayload(await fsp.readFile(file));
    } catch {
      return null;
    }
  }

  /** A batch of text being printed. */
  display(session: string, d: DisplayInput): void {
    if (d.transcriptPath) this.noteTranscript(session, d.transcriptPath, false);
    const ch = this.channels.get(session);
    if (!ch || ch.closed || d.agentId || ch.done.has(d.messageId)) return;
    const id = `live:${d.messageId}`;
    let lt = ch.live.get(id);
    if (!lt) {
      lt = { id, message: d.messageId, at: new Date().toISOString(), parts: [], final: false, settled: false, shown: false, sent: '', timer: null };
      ch.live.set(id, lt);
    }
    lt.parts[d.index] = d.delta;
    if (d.final && !lt.final) {
      lt.final = true;
      const t = lt;
      lt.timer = setTimeout(() => {
        t.timer = null;
        const ops: ChatOp[] = [];
        this.settle(ch, t, ops);
        this.emitOps(ch, ops);
      }, this.liveSettleMs);
      lt.timer.unref?.();
    }
    const ops: ChatOp[] = [];
    // the journal's block came before this batch: the live text is that block — it goes
    if (this.takenByJournal(ch, lt, ops)) {
      this.emitOps(ch, ops);
      return;
    }
    const text = liveText(lt);
    // an empty text is not shown; the last batch of a text that ends with a line break adds nothing
    if (!text.trim() || (lt.shown && text === lt.sent)) return;
    // the boards have the text up to here: only the new batch goes; anything else (a batch out of order) — the whole item
    const op: ChatOp = lt.shown && !lt.settled && text.startsWith(lt.sent) ? { op: 'append', id: lt.id, text: text.slice(lt.sent.length) } : { op: 'put', item: liveItem(lt) };
    lt.shown = true;
    lt.sent = text;
    this.emitOps(ch, [op]);
  }

  /**
   * Holds a question or the plan of `session` until a board answers; `respond` ends the hook's request (once). null —
   * the session has no chat here: the caller answers `{}` at once.
   */
  holdAsk(session: string, a: AskInput, respond: (body: HookAnswer) => void): HeldAsk | null {
    if (a.transcriptPath) this.noteTranscript(session, a.transcriptPath, false);
    this.noteMode(session, a.permissionMode);
    // a new plan: a decision on an earlier one that its PermissionRequest never took must not answer this one
    if (a.kind === 'plan') this.plans.forget(session);
    const ch = this.channels.get(session);
    if (!ch || ch.closed || ch.ended) return null;
    // the same call held again (Claude Code asked anew): the earlier request goes its own way
    const before = this.asks.heldFor(session, a.toolUseId);
    if (before) this.asks.letGo(before.id);
    const held = this.asks.hold(session, a, respond);
    let ov = ch.asks.get(a.toolUseId);
    if (!ov || ov.kind !== a.kind) {
      ov = { id: a.toolUseId, kind: a.kind, item: askItem(a, new Date().toISOString()) };
      ch.asks.set(a.toolUseId, ov);
    }
    ov.ask = held.id;
    delete ov.answers;
    delete ov.outcome;
    delete ov.feedback;
    // the journal has not brought the call yet: the boards append the hook's item now, the journal's goes after
    // what the journal writes before it (Claude's Write of the plan file…) — see onJournalOps
    if (!ch.shown.has(ov.id)) ov.temp = true;
    this.emitOps(ch, [{ op: 'put', item: this.askView(ch, ov) }]);
    this.emit('asks', session);
    return held;
  }

  /**
   * Holds a permission of `session` (T-095) until a board answers it or the journal tells it was answered in the
   * terminal's window; `respond` ends the hook's request (once). null — the session has no chat here: `{}` at once.
   */
  holdPermission(session: string, a: AskInput, respond: (body: HookAnswer) => void): HeldAsk | null {
    if (a.transcriptPath) this.noteTranscript(session, a.transcriptPath, false);
    this.noteMode(session, a.permissionMode);
    const ch = this.channels.get(session);
    if (!ch || ch.closed || ch.ended || a.kind !== 'permission') return null;
    const held = this.asks.hold(session, a, respond);
    const tool = a.tool ?? '';
    const title = toolTitle(tool, a.input, ch.cwd);
    const { detail, diff } = toolDetail(tool, a.input, ch.cwd);
    const view: SessionPermission = { ask: held.id, tool, title };
    const shown = permissionText(detail, diff);
    if (shown) view.detail = shown;
    const w: PermWatch = { ask: held.id, key: callKey(tool, title, detail, diff), view, at: Date.now() };
    if (a.agentId) {
      const agent = ch.journal.agents().find((x) => x.id === a.agentId);
      w.agent = a.agentId;
      w.steps = agent?.steps ?? 0;
      view.agent = agent?.description ?? '';
      const call = this.findAgentCall(ch, w);
      if (call) w.call = call;
    } else {
      const call = this.findCall(ch, w);
      if (call) w.call = call;
    }
    ch.perms.set(held.id, w);
    this.emit('asks', session);
    return held;
  }

  /**
   * Claude Code's input box came back on the screen of `session` at `before` (ms, T-126): every window of it was answered
   * in the terminal — the permissions held from before then go (`{}` to their requests). One asked later stays: its
   * window may not have been drawn when the box was seen.
   */
  windowClosed(session: string, before: number): void {
    const ch = this.channels.get(session);
    if (!ch) return;
    this.retirePerms(ch, [...ch.perms.values()].filter((w) => w.at <= before).map((w) => w.ask));
  }

  /** The permission of `session` a board answers now: the oldest held (T-095); null — none. */
  permissionOf(session: string): SessionPermission | null {
    const ch = this.channels.get(session);
    if (!ch) return null;
    for (const w of ch.perms.values()) if (this.asks.get(w.ask)) return { ...w.view };
    return null;
  }

  /** A board's answer (ChatAnswerRequest as sent) to a call of `session`. Throws ChatRefusal (400, 409). */
  answer(session: string, raw: unknown): void {
    const { ask, outcome } = this.asks.answer(session, raw);
    if (ask.kind === 'permission') {
      // «в терминале» leaves a permission held: its window is there already
      if (outcome.kind === 'let-go') return;
      this.channels.get(session)?.perms.delete(ask.id);
    }
    // the plan's PreToolUse got `{}`: its PermissionRequest comes right after and takes this decision
    if (outcome.kind === 'plan') this.plans.arm(session, outcome.outcome === 'approved', outcome.feedback ?? '');
    else if (ask.kind === 'plan') this.plans.forget(session);
    this.emit('asks', session);
    const ch = this.channels.get(session);
    const ov = ch?.asks.get(ask.toolUseId);
    if (!ch || !ov || ov.ask !== ask.id) return;
    delete ov.ask;
    if (outcome.kind === 'question') ov.answers = outcome.answers;
    else if (outcome.kind === 'plan') {
      ov.outcome = outcome.outcome;
      if (outcome.feedback) ov.feedback = outcome.feedback;
    }
    this.emitOps(ch, [{ op: 'put', item: this.askView(ch, ov) }]);
    this.tidyAsk(ch, ov);
  }

  /** Claude Code dropped a held request (Esc in the terminal stopped the turn): the item loses `ask`. */
  dropAsk(id: string): void {
    const ask = this.asks.drop(id);
    if (!ask) return;
    this.channels.get(ask.session)?.perms.delete(id);
    this.emit('asks', ask.session);
    const ch = this.channels.get(ask.session);
    const ov = ch?.asks.get(ask.toolUseId);
    if (!ch || !ov || ov.ask !== id) return;
    delete ov.ask;
    this.emitOps(ch, [{ op: 'put', item: this.askView(ch, ov) }]);
    this.tidyAsk(ch, ov);
  }

  // ---------- inside ---------------------------------------------------------------------------------

  /** A permission mode a hook of `session` told; `plan` is not where an approved plan returns. */
  /**
   * A permission mode a hook of `session` told (or an approved plan set): the mode the chat shows — a change goes to
   * the boards as `meta {mode}` — and, unless it is `plan`, where a later approved plan returns the session.
   */
  private noteMode(session: string, mode: string | undefined): void {
    if (!mode) return;
    if (mode !== 'plan') remember(this.modes, session, mode);
    if (this.current.get(session) === mode) return;
    remember(this.current, session, mode);
    const ch = this.channels.get(session);
    if (ch && !ch.closed) this.emitOps(ch, [{ op: 'meta', mode }]);
  }

  /**
   * Opens the journal side on `file`. It failing to open or to read costs the conversation of this chat (an empty one,
   * `none`), never the session: the hooks' text and questions still go.
   */
  private startJournal(ch: Channel, file: string, announce: boolean): void {
    let j!: JournalChat;
    try {
      j = this.o.createJournal({
        file,
        cwd: ch.cwd,
        log: this.log,
        ...(this.o.pollMs ? { pollMs: this.o.pollMs } : {}),
        ...(this.o.escSettleMs ? { escSettleMs: this.o.escSettleMs } : {}),
        onOps: (ops) => {
          if (ch.journal === j && !ch.closed) this.onJournalOps(ch, ops);
        },
        onTakenBack: (item, at) => {
          if (ch.journal === j && !ch.closed) this.takenBack(ch, item, at);
        },
        onReset: () => {
          if (ch.journal === j && !ch.closed) this.rebuilt(ch);
        },
      });
    } catch (e) {
      this.log(`чат сессии: журнал не открыт (${(e as Error).message})`);
      j = unreadJournal(file);
    }
    ch.journal = j;
    ch.isReady = false;
    ch.ready = Promise.resolve()
      .then(() => j.start())
      .catch((e: Error) => this.log(`чат сессии: журнал не прочитан (${e.message})`))
      .then(() => {
        if (ch.journal !== j || ch.closed) return;
        if (!ch.follow) j.stop();
        ch.isReady = true;
        ch.shown = new Set(j.items().map((i) => i.id));
        if (announce) this.rebuilt(ch);
        else this.pairLiveWithJournal(ch, []);
      });
  }

  /** The conversation was rebuilt as a whole: a new number, no kept changes, a snapshot to every board. */
  private rebuilt(ch: Channel): void {
    ch.shown = new Set(ch.journal.items().map((i) => i.id));
    this.pairLiveWithJournal(ch, null);
    ch.seq = Math.max(ch.seq + 1, Date.now());
    ch.ring = [];
    ch.ringBytes = 0;
    this.emit('reset', ch.session);
  }

  /**
   * A transcript path a hook brought. A journal nothing was read from yet (the computed path was wrong, or the file is
   * not there yet) is replaced by it; after SessionStart (/clear, /resume) the conversation goes on in it. Other hooks
   * never switch a journal that is read: a late hook of the conversation before /clear must not bring it back.
   */
  private noteTranscript(session: string, file: string, authoritative: boolean): void {
    this.transcripts.delete(session);
    this.transcripts.set(session, file);
    if (this.transcripts.size > TRANSCRIPTS_MAX) this.transcripts.delete(this.transcripts.keys().next().value!);
    const ch = this.channels.get(session);
    if (!ch || ch.closed || samePath(ch.journal.file(), file)) return;
    if (ch.journal.journal() !== 'ok' && ch.journal.items().length === 0) {
      this.log(`чат сессии: журнал — ${file} (вместо ${ch.journal.file()})`);
      ch.journal.stop();
      this.startJournal(ch, file, true);
      return;
    }
    if (authoritative) {
      this.log(`чат сессии: разговор продолжается в ${file}`);
      ch.journal.switchFile(file);
    }
  }

  private resolveUserMap(session: string, list: readonly ChatItem[]): ReadonlyMap<string, { text: string; files?: readonly ChatFile[] }> | null {
    if (this.o.resolveUserDisplay) {
      const map = this.o.resolveUserDisplay(session, list);
      return map.size ? map : null;
    }
    if (!this.o.resolveUserItems) return null;
    const raw = this.o.resolveUserItems(session, list);
    if (!raw.size) return null;
    const out = new Map<string, { text: string }>();
    for (const [id, text] of raw) out.set(id, { text });
    return out;
  }

  private userDisplayMap(ch: Channel, extra?: readonly ChatItem[]): ReadonlyMap<string, { text: string; files?: readonly ChatFile[] }> | null {
    if (!this.o.resolveUserDisplay && !this.o.resolveUserItems) return null;
    const base = ch.journal.items();
    let list: readonly ChatItem[] = base;
    if (extra?.length) {
      const have = new Set(base.map((x) => x.id));
      const add = extra.filter((x) => !have.has(x.id));
      if (add.length) list = [...base, ...add];
    }
    return this.resolveUserMap(ch.session, list);
  }

  private onJournalOps(ch: Channel, ops: ChatOp[]): void {
    // before the batch changes what the boards have: what is new in it, Claude going on, the permissions it answers
    const { progress, answered } = this.watchJournal(ch, ops);
    const userPuts: ChatItem[] = [];
    for (const op of ops) if (op.op === 'put' && op.item.kind === 'user') userPuts.push(op.item);
    const userText = userPuts.length ? this.userDisplayMap(ch, userPuts) : null;
    const out: ChatOp[] = [];
    const interrupted: string[] = [];
    const users: string[] = [];
    for (const op of ops) {
      if (op.op === 'put') {
        const item = op.item;
        const isNew = !ch.shown.has(item.id);
        // the item it takes the place of (a queued message delivered) is gone from the boards
        if (op.replace) ch.shown.delete(op.replace);
        ch.shown.add(item.id);
        const ov = ch.asks.get(item.id);
        if (ov) {
          // the boards have the hook's item where it came: it moves to the journal's place, as in a snapshot
          if (isNew && ov.temp) out.push({ op: 'del', id: item.id });
          ov.temp = false;
          out.push({ ...op, item: mergeAsk(item, ov) });
          this.tidyAsk(ch, ov, item);
          continue;
        }
        // an Esc that took a queued message into a new turn stops nothing: Claude works on that message
        if (isNew && item.kind === 'note' && item.note === 'interrupted' && !ch.journal.goesOnAfter?.(item.id)) interrupted.push(item.at);
        if (isNew && item.kind === 'user') users.push(item.text);
        if (isNew && item.kind === 'text' && !op.replace) {
          const lt = this.pairText(ch, item);
          if (lt) {
            this.forgetLive(ch, lt);
            out.push(lt.shown ? { op: 'put', item, replace: lt.id } : { op: 'put', item });
            continue;
          }
          this.noteUnpaired(ch, item);
        }
        if (item.kind === 'tool') {
          const projected = this.projectToolItem(ch.session, item, out);
          if (projected) {
            out.push(projected.replace ? { op: 'put', item: projected.item, replace: projected.replace } : { ...op, item: projected.item });
            if (projected.newlyBound) this.collectSuppressedBgNotes(ch, item.id, out);
            continue;
          }
          const hydrated = this.hydrateToolItem(ch.session, item);
          if (hydrated !== item) {
            out.push({ ...op, item: hydrated });
            continue;
          }
        }
        if (this.isSuppressedBgNote(ch, item)) continue;
        if (item.kind === 'user') {
          let projectedUser = projectUserItem(item, userText?.get(item.id));
          if (this.o.resolvePeerUserItem) projectedUser = this.o.resolvePeerUserItem(ch.session, projectedUser);
          out.push(projectedUser !== item ? { ...op, item: projectedUser } : op);
          continue;
        }
        out.push(op);
        continue;
      }
      if (op.op === 'del') {
        ch.shown.delete(op.id);
        out.push(op);
        const ov = ch.asks.get(op.id);
        // a held call stays on the board with the item built from the hook's input
        if (ov?.ask) {
          out.push({ op: 'put', item: mergeAsk(null, ov) });
          ov.temp = true;
        } else if (ov) ch.asks.delete(op.id);
        continue;
      }
      // the mode the hooks told is ahead of the journal's (its lines come late): the journal's goes only while none is
      if (op.op === 'meta' && op.mode !== undefined && this.current.has(ch.session)) {
        const { mode: _late, ...rest } = op;
        if (Object.keys(rest).length > 1) out.push(rest);
        continue;
      }
      out.push(op);
    }
    this.emitOps(ch, out);
    for (const text of users) this.emit('user', ch.session, text);
    for (const at of interrupted) this.emit('interrupted', ch.session, at);
    // the person's Esc answers the window of the conversation's own call too (its agents' calls go on)
    if (interrupted.length) for (const id of mainPerms(ch)) answered.add(id);
    this.retirePerms(ch, answered);
    if (progress) this.emit('progress', ch.session, new Date(progress).toISOString());
  }

  /**
   * What a journal batch says beyond its items (T-095): the latest time Claude went on in it (a new step of the
   * conversation, a call's result; 0 — none), and the permissions it answered — the call one is for left `running`
   * (allowed or denied in the terminal's window), a new step came after a permission of the conversation was asked
   * (Claude went on, the call was not found), the agent that asked one went on. Calls not paired yet pair here.
   */
  private watchJournal(ch: Channel, ops: ChatOp[]): { progress: number; answered: Set<string> } {
    let progress = 0;
    const answered = new Set<string>();
    const perms = [...ch.perms.values()];
    const puts = ops.filter((op): op is Extract<ChatOp, { op: 'put' }> => op.op === 'put');
    for (const { item } of puts) {
      const at = stepAt(item, !ch.shown.has(item.id));
      if (at > progress) progress = at;
    }
    if (!perms.length) return { progress, answered };
    // first the calls: a permission pairs with its call wherever it is in the batch (a call read late is done already)
    for (const { item } of puts) {
      if (item.kind !== 'tool') continue;
      let w = perms.find((x) => x.call === item.id);
      if (!w) {
        const key = callKey(item.name, item.title, item.detail, item.diff);
        w = perms.find((x) => !x.call && !x.agent && x.key === key);
        if (w) w.call = item.id;
      }
      if (w && item.status !== 'running') answered.add(w.ask);
    }
    for (const op of ops) {
      if (op.op === 'agent') {
        for (const w of perms) {
          if (w.agent !== op.agent.id) continue;
          if (op.agent.state !== 'running') {
            answered.add(w.ask);
            continue;
          }
          // paired with its call (T-126): the call's result tells — the line of the call itself, read after the hook
          // came, is no step of the agent; calls made next to it in the same answer are none either
          w.call ??= this.findAgentCall(ch, w);
          if (w.call) {
            if (ch.journal.agentCalls?.(w.agent)?.find((c) => c.id === w.call)?.done !== false) answered.add(w.ask);
            continue;
          }
          if (op.agent.steps > (w.steps ?? 0)) answered.add(w.ask);
        }
        continue;
      }
      if (op.op !== 'put' || ch.shown.has(op.item.id)) continue;
      // a new step after a permission of the conversation was asked (its call not found): the window is closed. A call's
      // result is no step here — a call made next to it may end while the window waits
      const item = op.item;
      if (item.kind === 'tool' && item.status !== 'running') continue;
      const at = stepAt(item, true);
      if (at > 0) for (const w of perms) if (!w.agent && !w.call && at > w.at) answered.add(w.ask);
    }
    return { progress, answered };
  }

  /** The journal's call a permission is for: the newest running call that looks the same and no other permission took. */
  private findCall(ch: Channel, w: PermWatch): string | undefined {
    const taken = new Set([...ch.perms.values()].map((x) => x.call).filter(Boolean));
    const items = ch.journal.items();
    for (let i = items.length - 1, n = 0; i >= 0 && n < 200; i--, n++) {
      const it = items[i];
      if (it.kind !== 'tool' || it.status !== 'running' || taken.has(it.id)) continue;
      if (callKey(it.name, it.title, it.detail, it.diff) === w.key) return it.id;
    }
    return undefined;
  }

  /**
   * The agent's call a permission of it is for (T-126): the newest of its calls with no result yet that looks the same
   * and no other permission took; undefined — not read yet, or the journal side does not tell an agent's calls.
   */
  private findAgentCall(ch: Channel, w: PermWatch): string | undefined {
    const calls = w.agent ? ch.journal.agentCalls?.(w.agent) : undefined;
    if (!calls?.length) return undefined;
    const taken = new Set([...ch.perms.values()].map((x) => x.call).filter(Boolean));
    for (let i = calls.length - 1; i >= 0; i--) {
      const c = calls[i];
      if (c.done || taken.has(c.id)) continue;
      const { detail, diff } = toolDetail(c.name, c.input, ch.cwd);
      if (callKey(c.name, toolTitle(c.name, c.input, ch.cwd), detail, diff) === w.key) return c.id;
    }
    return undefined;
  }

  /** The permissions answered elsewhere go: their requests get `{}` (Claude Code no longer waits for them). */
  private retirePerms(ch: Channel, ids: Iterable<string>): void {
    let any = false;
    for (const id of ids) {
      if (!ch.perms.delete(id)) continue;
      this.asks.letGo(id);
      any = true;
    }
    if (any) this.emit('asks', ch.session);
  }

  /**
   * Claude Code put the message `item` back into its input after the Esc at `escAt`: the text it printed for that turn
   * goes too (it never got a block of the journal), then `returned`.
   */
  private takenBack(ch: Channel, item: ChatUserItem, escAt: number): void {
    const from = Date.parse(item.at);
    const ops: ChatOp[] = [];
    for (const lt of [...ch.live.values()]) {
      if (!(Date.parse(lt.at) >= from)) continue;
      this.forgetLive(ch, lt);
      if (lt.shown) ops.push({ op: 'del', id: lt.id });
    }
    this.emitOps(ch, ops);
    this.log(`чат: Claude остановлен до ответа — сообщение вернулось в поле ввода Claude Code`);
    this.emit('returned', ch.session, new Date(escAt).toISOString());
  }

  /** The live text the journal's new text block takes the place of, if any. */
  private pairText(ch: Channel, item: ChatTextItem): LiveText | null {
    const text = norm(item.text);
    const all = [...ch.live.values()];
    return (
      all.find((l) => norm(liveText(l)) === text) ??
      all.find((l) => {
        const t = norm(liveText(l));
        return t.length > 0 && text.startsWith(t);
      }) ??
      all.find((l) => l.final || l.settled) ??
      null
    );
  }

  /** A journal text no live text took: a batch still to come may belong to it. */
  private noteUnpaired(ch: Channel, item: ChatTextItem): void {
    const now = Date.now();
    ch.unpaired = ch.unpaired.filter((u) => now - u.at < UNPAIRED_KEEP_MS).slice(-(UNPAIRED_MAX - 1));
    ch.unpaired.push({ id: item.id, text: norm(item.text), at: now });
  }

  /** The live text is a journal block that came before its batches: it goes (and its later batches are ignored). */
  private takenByJournal(ch: Channel, lt: LiveText, ops: ChatOp[]): boolean {
    const t = norm(liveText(lt));
    if (!t) return false;
    const now = Date.now();
    const u = ch.unpaired.find((x) => now - x.at < UNPAIRED_KEEP_MS && x.text.startsWith(t));
    if (!u) return false;
    ch.unpaired = ch.unpaired.filter((x) => x !== u);
    this.forgetLive(ch, lt);
    if (lt.shown) ops.push({ op: 'del', id: lt.id });
    return true;
  }

  /**
   * Live texts whose blocks the journal already holds (it was read anew): they go. `ops` — where to tell the boards
   * (null — a snapshot follows, nothing to tell).
   */
  private pairLiveWithJournal(ch: Channel, ops: ChatOp[] | null): void {
    if (!ch.live.size) return;
    const texts = ch.journal
      .items()
      .slice(-50)
      .filter((i): i is ChatTextItem => i.kind === 'text')
      .map((i) => norm(i.text));
    for (const lt of [...ch.live.values()]) {
      const t = norm(liveText(lt));
      if (!t || !texts.some((x) => x === t || x.startsWith(t))) continue;
      this.forgetLive(ch, lt);
      if (lt.shown && ops) ops.push({ op: 'del', id: lt.id });
    }
    if (ops) this.emitOps(ch, ops);
  }

  private forgetLive(ch: Channel, lt: LiveText): void {
    if (lt.timer) clearTimeout(lt.timer);
    lt.timer = null;
    ch.live.delete(lt.id);
    ch.done.add(lt.message);
    if (ch.done.size > DONE_MESSAGES_MAX) ch.done.delete(ch.done.values().next().value!);
  }

  /** The live text stops being live: Stop came, the session ended, or its last batch is LIVE_SETTLE_MS old. */
  private settle(ch: Channel, lt: LiveText, ops: ChatOp[]): void {
    if (lt.settled || !ch.live.has(lt.id)) return;
    lt.settled = true;
    if (lt.timer) clearTimeout(lt.timer);
    lt.timer = null;
    if (!lt.shown) {
      ch.live.delete(lt.id);
      return;
    }
    ops.push({ op: 'put', item: liveItem(lt) });
  }

  private settleAll(ch: Channel, ops: ChatOp[]): void {
    for (const lt of [...ch.live.values()]) this.settle(ch, lt, ops);
  }

  /** Every held call of the channel goes its own way (`{}`): the items lose `ask`. */
  private letGoAll(ch: Channel, ops: ChatOp[]): void {
    ch.perms.clear();
    const held = this.asks.ofSession(ch.session);
    for (const a of held) {
      this.asks.letGo(a.id);
      const ov = ch.asks.get(a.toolUseId);
      if (!ov || ov.ask !== a.id) continue;
      delete ov.ask;
      ops.push({ op: 'put', item: this.askView(ch, ov) });
    }
    if (held.length) this.emit('asks', ch.session);
  }

  /** The item of a held call as the boards see it: the journal's one with what the hook knows. */
  private askView(ch: Channel, ov: AskOverlay): ChatItem {
    const base = ch.shown.has(ov.id) ? (ch.journal.items().find((i) => i.id === ov.id) ?? null) : null;
    return mergeAsk(base, ov);
  }

  /** The overlay goes once the journal's item says all of it itself. */
  private tidyAsk(ch: Channel, ov: AskOverlay, item?: ChatItem): void {
    if (ov.ask) return;
    const base = item ?? (ch.shown.has(ov.id) ? ch.journal.items().find((i) => i.id === ov.id) : undefined);
    if (!base) return;
    if (base.kind === 'question' && ov.item.kind === 'question') {
      if ((ov.answers && !base.answers) || (!base.questions?.length && ov.item.questions.length)) return;
    } else if (base.kind === 'plan' && ov.item.kind === 'plan') {
      if ((ov.outcome && !base.outcome) || (!base.plan && ov.item.plan)) return;
    } else return;
    ch.asks.delete(ov.id);
  }

  /** The conversation as the boards see it: the journal's items with the hook's overlays and live subagent projections. */
  private compose(ch: Channel): ChatItem[] {
    const extra: ChatItem[] = [];
    for (const ov of ch.asks.values()) if (!ch.shown.has(ov.id)) extra.push(mergeAsk(null, ov));
    for (const lt of ch.live.values()) if (lt.shown) extra.push(liveItem(lt));
    const rawProjected: ChatItem[] = [];
    const pairedChildren = new Set<string>();
    const userText = this.userDisplayMap(ch);
    for (const item of ch.journal.items()) {
      const ov = ch.asks.get(item.id);
      if (ov) {
        rawProjected.push(mergeAsk(item, ov));
        continue;
      }
      if (item.kind === 'tool') {
        const projected = this.projectToolItem(ch.session, item);
        if (projected) {
          rawProjected.push(projected.item);
          if (projected.item.kind === 'agent' && projected.item.agent) pairedChildren.add(projected.item.agent);
          continue;
        }
        rawProjected.push(this.hydrateToolItem(ch.session, item));
        continue;
      }
      if (item.kind === 'user') {
        let projectedUser = projectUserItem(item, userText?.get(item.id));
        if (this.o.resolvePeerUserItem) projectedUser = this.o.resolvePeerUserItem(ch.session, projectedUser);
        rawProjected.push(projectedUser);
        continue;
      }
      rawProjected.push(item);
    }
    // Suppress duplicate «Фоновая команда» completion notes for background Bash calls already shown as live subagent plaques (T-306)
    const projectedItems = rawProjected.filter((item) => !this.isSuppressedBgNote(ch, item));
    const live = this.liveAgents.get(ch.session);
    if (live?.size) {
      let syn = this.syntheticLive.get(ch.session);
      for (const agent of live.values()) {
        if (pairedChildren.has(agent.id)) {
          syn?.delete(agent.id);
          continue;
        }
        if (!syn) {
          syn = new Set();
          this.syntheticLive.set(ch.session, syn);
        }
        syn.add(agent.id);
        extra.push(syntheticAgentItem(agent));
      }
    }
    extra.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const out: ChatItem[] = [];
    let k = 0;
    for (const item of projectedItems) {
      while (k < extra.length && extra[k].at < item.at) out.push(extra[k++]);
      out.push(item);
    }
    while (k < extra.length) out.push(extra[k++]);
    return out;
  }

  private mergedAgents(ch: Channel): ChatAgent[] {
    const live = this.liveAgents.get(ch.session);
    const base = [...ch.journal.agents()];
    if (!live?.size) return base;
    const out = base.filter((a) => !live.has(a.id));
    for (const a of live.values()) out.push({ ...a });
    return out;
  }

  /** Records Claude Code's 120s MCP background `taskId` when a bound `mcp__qed__*` tool result reports moving to background (T-307). */
  private recordMcpBgTask(parent: string, item: ChatToolItem): void {
    if (!item.result) return;
    const m = MCP_MOVED_BG_RE.exec(item.result);
    if (!m) return;
    let map = this.mcpBgTasks.get(parent);
    if (!map) {
      map = new Map();
      this.mcpBgTasks.set(parent, map);
    }
    map.set(m[1], item.id);
  }

  /**
   * True when `item` is a duplicate background-completion info note for a live QED subagent plaque:
   * - Bash `Фоновая команда «…»` (T-306)
   * - Claude Code 120s MCP background task `MCP task <id> (qed/call_agent) completed.` / failed / stopped (T-307)
   */
  private isSuppressedBgNote(ch: Channel, item: ChatItem): boolean {
    if (item.kind !== 'note' || item.note !== 'info') return false;
    const bindings = this.liveBindings.get(ch.session);
    const tid = ch.journal.noteToolUse?.(item.id);
    if (tid && bindings?.has(tid)) return true;
    if (item.text.startsWith('Фоновая команда «')) {
      // Fallback when a task-notification lacked tool_use_id: suppress only if this parent has a live subagent and the note names `qed agent`
      if (this.liveAgents.get(ch.session)?.size) {
        const m = /^Фоновая команда «(.+?)»/.exec(item.text);
        if (m && isQedAgentLaunchCommand(m[1])) return true;
      }
      return false;
    }
    const mcp = MCP_BG_TASK_NOTE_RE.exec(item.text);
    if (mcp) {
      const taskId = mcp[1];
      const ref = (mcp[2] ?? '').toLowerCase();
      if (ref === 'qed/call_agent' || ref === 'qed/start_agent') return true;
      if (this.mcpBgTasks.get(ch.session)?.has(taskId)) return true;
    }
    return false;
  }

  /** Emits `del` for any already-shown duplicate background note belonging to newly bound tool `toolId`. */
  private collectSuppressedBgNotes(ch: Channel, toolId: string, ops: ChatOp[]): void {
    const bgTasks = this.mcpBgTasks.get(ch.session);
    for (const it of ch.journal.items()) {
      if (it.kind !== 'note' || it.note !== 'info') continue;
      if (it.text.startsWith('Фоновая команда «') && ch.journal.noteToolUse?.(it.id) === toolId) {
        ops.push({ op: 'del', id: it.id });
        continue;
      }
      const mcp = MCP_BG_TASK_NOTE_RE.exec(it.text);
      if (mcp) {
        const ref = (mcp[2] ?? '').toLowerCase();
        if (ch.journal.noteToolUse?.(it.id) === toolId || bgTasks?.get(mcp[1]) === toolId || ref === 'qed/call_agent' || ref === 'qed/start_agent') {
          ops.push({ op: 'del', id: it.id });
        }
      }
    }
  }

  /** Hydrates `SendMessage` with readable originals (T-367) and `mcp__qed__attach_file` with server-verified attachment grants (T-350). */
  private hydrateToolItem(session: string, item: ChatToolItem): ChatToolItem {
    if (item.name === 'SendMessage' && this.o.resolveOriginalText && item.detail) {
      const nl = item.detail.indexOf('\n');
      const hasPrefix = item.detail.startsWith('кому: ') && nl > 0;
      const prefix = hasPrefix ? item.detail.slice(0, nl) : '';
      const to = hasPrefix ? prefix.slice('кому: '.length) : '';
      const rawBody = hasPrefix ? item.detail.slice(nl + 1) : item.detail;
      const orig = this.o.resolveOriginalText(session, rawBody, item.at);
      if (orig !== rawBody) {
        const detail = clip(hasPrefix ? `${prefix}\n${orig}` : orig);
        const rawFirst = rawBody.split('\n').find((l) => l.trim()) ?? '';
        const origFirst = orig.split('\n').find((l) => l.trim()) ?? '';
        const rawTitle = shorten([to, rawFirst].filter(Boolean).join(': '), TITLE_MAX);
        const nextTitle = item.title === rawTitle ? shorten([to, origFirst].filter(Boolean).join(': '), TITLE_MAX) : item.title;
        return { ...item, detail, title: nextTitle };
      }
      return item;
    }
    if (item.name !== 'mcp__qed__attach_file') return item;
    const verified = item.status === 'ok' ? this.o.resolveToolFiles?.(session, item) : undefined;
    if (verified?.length) return { ...item, files: verified };
    if (item.files) {
      const { files: _dropped, ...rest } = item;
      return rest;
    }
    return item;
  }

  private projectToolItem(
    parent: string,
    item: ChatToolItem,
    extraOps?: ChatOp[],
  ): { item: ChatAgentItem; replace?: string; newlyBound?: boolean } | null {
    if (MCP_QED_NON_PLAQUE.has(item.name)) return null;
    const live = this.liveAgents.get(parent);
    if (!live?.size) return null;
    let bindings = this.liveBindings.get(parent);
    const boundId = bindings?.get(item.id);
    if (boundId) {
      const a = live.get(boundId);
      if (a) {
        this.recordMcpBgTask(parent, item);
        return { item: liveAgentItem(item, a) };
      }
      return null;
    }
    const alreadyBound = new Set(bindings ? bindings.values() : []);
    let matched: ChatAgent | undefined;
    // 1. Direct exact `tool_use_id` match (MCP bridge `_meta` or persisted `tool_use`, T-307)
    for (const a of live.values()) {
      if (a.tool_use === item.id) {
        matched = a;
        break;
      }
    }
    // 2. Structured MCP `mcp__qed__call_agent` / `mcp__qed__start_agent` match (Antigravity race / fallback, zero shell regex)
    const mcpParsed = matched ? null : parseQedMcpTool(item);
    if (!matched && mcpParsed) {
      if (mcpParsed.resume) {
        matched = live.get(mcpParsed.resume);
      }
      if (!matched) {
        const candidates = [...live.values()].filter((a) => !alreadyBound.has(a.id) && !a.tool_use);
        if (mcpParsed.desc) {
          const want = mcpParsed.desc.trim().toLowerCase();
          matched = candidates.find((a) => a.description.trim().toLowerCase() === want);
        }
        if (!matched && mcpParsed.role) {
          const wantRole = mcpParsed.role.trim().toLowerCase();
          matched = candidates.find((a) => (a.role ?? '').trim().toLowerCase() === wantRole);
        }
        if (!matched) {
          const itemMs = Date.parse(item.at);
          matched = candidates.find((a) => {
            if (mcpParsed.agent && a.program && a.program !== mcpParsed.agent) return false;
            const startMs = Date.parse(a.started);
            return !Number.isFinite(itemMs) || !Number.isFinite(startMs) || Math.abs(itemMs - startMs) <= 120_000;
          });
        }
      }
    }
    // 3. CLI `qed agent` shell command match (T-274)
    const parsed = matched || mcpParsed ? null : parseQedAgentTool(item);
    if (!matched && parsed) {
      if (parsed.resume) {
        matched = live.get(parsed.resume);
      }
      if (!matched) {
        const candidates = [...live.values()].filter((a) => !alreadyBound.has(a.id) && !a.tool_use);
        if (parsed.desc) {
          const want = parsed.desc.trim().toLowerCase();
          matched = candidates.find((a) => a.description.trim().toLowerCase() === want);
        }
        if (!matched) {
          const itemMs = Date.parse(item.at);
          matched = candidates.find((a) => {
            const startMs = Date.parse(a.started);
            return !Number.isFinite(itemMs) || !Number.isFinite(startMs) || Math.abs(itemMs - startMs) <= 120_000;
          });
        }
      }
    }
    // 4. Result UUID fallback (Python/shell wrappers or late MCP result containing child `session_id`)
    if (!matched) {
      matched = findLiveAgentByResult(item, live, alreadyBound);
    }
    if (!matched) return null;
    if (!bindings) {
      bindings = new Map();
      this.liveBindings.set(parent, bindings);
    }
    bindings.set(item.id, matched.id);
    this.recordMcpBgTask(parent, item);
    if (!matched.tool_use) {
      matched.tool_use = item.id;
      extraOps?.push({ op: 'agent', agent: { ...matched } });
    }
    this.o.onLiveAgentBind?.(parent, matched.id, item.id);
    const wasSyn = this.syntheticLive.get(parent)?.delete(matched.id) ?? false;
    return { item: liveAgentItem(item, matched), newlyBound: true, ...(wasSyn ? { replace: `live-agent:${matched.id}` } : {}) };
  }

  /** One `chat-ops` message: numbered, kept in the ring, emitted serialized. */
  private emitOps(ch: Channel, batch: ChatOp[]): void {
    const ops = collapse(batch);
    if (!ops.length || ch.closed) return;
    const seq = ++ch.seq;
    const json = JSON.stringify({ type: 'chat-ops', session: ch.session, seq, ops } satisfies ServerMessage);
    ch.ring.push({ seq, json });
    ch.ringBytes += json.length;
    while (ch.ring.length > 1 && (ch.ring.length > CHAT_RING || ch.ringBytes > this.ringMaxBytes)) ch.ringBytes -= ch.ring.shift()!.json.length;
    this.emit('ops', ch.session, seq, json);
  }

  /** A channel nobody looks at and no process feeds is forgotten after IDLE_DROP_MS. */
  private maybeIdle(ch: Channel): void {
    if (ch.closed || ch.subs > 0 || ch.idle || (ch.pty && !ch.ended)) return;
    ch.idle = setTimeout(() => {
      ch.idle = null;
      if (ch.subs === 0 && !ch.closed && (!ch.pty || ch.ended)) this.close(ch, true);
    }, this.idleDropMs);
    ch.idle.unref?.();
  }

  private close(ch: Channel, announce: boolean): void {
    if (ch.closed) return;
    ch.closed = true;
    ch.journal.stop();
    if (ch.idle) clearTimeout(ch.idle);
    if (ch.endTimer) clearTimeout(ch.endTimer);
    for (const lt of ch.live.values()) if (lt.timer) clearTimeout(lt.timer);
    ch.perms.clear();
    const held = this.asks.ofSession(ch.session);
    for (const a of held) this.asks.letGo(a.id);
    if (this.channels.get(ch.session) === ch) this.channels.delete(ch.session);
    if (held.length) this.emit('asks', ch.session);
    if (announce) this.emit('closed', ch.session);
  }
}

/**
 * One `chat-ops` carries each item once: a later `put` of an id folds into its first one (that place, the newest item,
 * the first `replace`), `append`s of it between them go (the later `put` holds the text), an agent's changes fold
 * into one; a `del` starts the id anew. The journal tells a call and its result in one batch — the boards need the last.
 */
function collapse(ops: ChatOp[]): ChatOp[] {
  if (ops.length < 2) return ops;
  const out: Array<ChatOp | null> = [];
  const puts = new Map<string, number>();
  const agents = new Map<string, number>();
  for (const op of ops) {
    if (op.op === 'put') {
      const at = puts.get(op.item.id);
      if (at === undefined) {
        puts.set(op.item.id, out.length);
        out.push(op);
        continue;
      }
      const first = out[at] as Extract<ChatOp, { op: 'put' }>;
      const replace = first.replace ?? op.replace;
      out[at] = replace ? { op: 'put', item: op.item, replace } : { op: 'put', item: op.item };
      for (let i = at + 1; i < out.length; i++) {
        const o = out[i];
        if (o?.op === 'append' && o.id === op.item.id) out[i] = null;
      }
      continue;
    }
    if (op.op === 'del') puts.delete(op.id);
    if (op.op === 'agent') {
      const at = agents.get(op.agent.id);
      if (at !== undefined) {
        out[at] = op;
        continue;
      }
      agents.set(op.agent.id, out.length);
    }
    out.push(op);
  }
  return out.filter((o): o is ChatOp => o !== null);
}

/** `key` → `value` as the newest entry of a map kept to TRANSCRIPTS_MAX entries (the oldest go). */
function remember(map: Map<string, string>, key: string, value: string): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > TRANSCRIPTS_MAX) map.delete(map.keys().next().value!);
}

/** The journal side of a chat whose journal could not be opened: no conversation, `none`. */
function projectUserItem(item: ChatUserItem, resolved: { text: string; files?: readonly ChatFile[] } | undefined): ChatUserItem {
  if (!resolved) return item;
  const textChanged = resolved.text !== item.text;
  let nextFiles: ChatFile[] | undefined = item.files;
  if (resolved.files?.length) {
    const existing = item.files ?? [];
    const seen = new Set(existing.map((f) => f.path));
    const extra = resolved.files.filter((f) => !seen.has(f.path)).map((f) => ({ ...f }));
    if (extra.length) nextFiles = [...existing, ...extra];
  }
  const filesChanged = nextFiles !== item.files;
  if (!textChanged && !filesChanged) return item;
  return {
    ...item,
    ...(textChanged ? { text: resolved.text } : {}),
    ...(nextFiles?.length ? { files: nextFiles } : {}),
  };
}

function unreadJournal(file: string): JournalChat {
  let cur = file;
  return {
    start: async () => {},
    stop: () => {},
    items: () => [],
    agents: () => [],
    journal: () => 'none',
    model: () => undefined,
    mode: () => undefined,
    switchFile: (f) => {
      cur = f;
    },
    file: () => cur,
    agentItems: async () => null,
  };
}

// ---------- items ----------------------------------------------------------------------------------------

/** The permissions of the conversation itself, not of its agents. */
function mainPerms(ch: Channel): string[] {
  return [...ch.perms.values()].filter((w) => !w.agent).map((w) => w.ask);
}

/** A call as the journal shows it: a permission and its call look the same (both by `toolTitle` and `toolDetail`). */
function callKey(name: string, title: string, detail?: string, diff?: ChatToolItem['diff']): string {
  return JSON.stringify([name, title, detail ?? '', diff ?? null]);
}

const QED_AGENT_SHELL = new Set(['Bash', 'PowerShell']);
const MCP_QED_CALL = 'mcp__qed__call_agent';
const MCP_QED_START = 'mcp__qed__start_agent';
const MCP_QED_PLAQUE = new Set([MCP_QED_CALL, MCP_QED_START]);
const MCP_QED_NON_PLAQUE = new Set([
  'mcp__qed__wait_agent',
  'mcp__qed__send_to_agent',
  'mcp__qed__read_agent',
  'mcp__qed__stop_agent',
  'mcp__qed__reply_to_parent',
  'mcp__qed__message_parent',
  'mcp__qed__list_agents',
  'mcp__qed__list_chats',
  'mcp__qed__read_chat',
  'mcp__qed__send_to_chat',
  'mcp__qed__watch_chat',
  'mcp__qed__close_chat',
  'mcp__qed__attach_file',
]);
const MCP_MOVED_BG_RE = /\bmoved to the background as task ([A-Za-z0-9_-]+)\b/i;
const MCP_BG_TASK_NOTE_RE = /^MCP task ([A-Za-z0-9_-]+)(?:\s+\(([^)]+)\))?/;
const QED_AGENT_CMD_RE = /(?:^|[\n;&|(]|(?:-c|-lc|-Command)\s+["']?)\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:&\s*)?(?:"[^"]*qed(?:\.cmd)?"|'[^']*qed(?:\.cmd)?'|qed(?:\.cmd)?|node\s+\S*cli\.js)\s+agent\b([^\n;&|]*)/i;
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface ParsedQedMcpTool {
  tool: 'call_agent' | 'start_agent';
  desc?: string;
  resume?: string;
  role?: string;
  agent?: string;
  model?: string;
  promptPrefix?: string;
  detach: boolean;
}

/** Recognizes a built-in QED MCP bridge subagent launch call (`mcp__qed__call_agent` / `mcp__qed__start_agent`, T-307). */
export function parseQedMcpTool(item: ChatItem): ParsedQedMcpTool | null {
  if (item.kind !== 'tool' || !MCP_QED_PLAQUE.has(item.name)) return null;
  const tool = item.name === MCP_QED_START ? 'start_agent' : 'call_agent';
  let parsed: Record<string, unknown> | null = null;
  if (item.detail) {
    try {
      const v = JSON.parse(item.detail) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>;
    } catch {
      /* truncated detail JSON — fall back to regex-free title or field extraction */
    }
  }
  const str = (k: string): string | undefined => {
    const v = parsed?.[k];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };
  const desc = str('desc') ?? (item.title?.trim() || undefined);
  const resumeRaw = str('resume');
  const resume = resumeRaw && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resumeRaw) ? resumeRaw.toLowerCase() : undefined;
  const role = str('role');
  const agent = str('agent')?.toLowerCase();
  const model = str('model');
  const promptPrefix = str('prompt')?.slice(0, 120);
  return {
    tool,
    ...(desc ? { desc } : {}),
    ...(resume ? { resume } : {}),
    ...(role ? { role } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(promptPrefix ? { promptPrefix } : {}),
    detach: tool === 'start_agent',
  };
}

function matchesLiveMcp(parsed: ParsedQedMcpTool, item: ChatToolItem, agent: ChatAgent): boolean {
  if (parsed.resume) return parsed.resume === agent.id;
  if (parsed.desc && agent.description && parsed.desc.trim().toLowerCase() === agent.description.trim().toLowerCase()) return true;
  if (parsed.role && agent.role && parsed.role.trim().toLowerCase() === agent.role.trim().toLowerCase()) return true;
  if (parsed.agent && agent.program && parsed.agent !== agent.program) return false;
  const itemMs = Date.parse(item.at);
  const startMs = Date.parse(agent.started);
  return !Number.isFinite(itemMs) || !Number.isFinite(startMs) || Math.abs(itemMs - startMs) <= 120_000;
}

function isQedAgentLaunchCommand(cmd: string): boolean {
  const m = QED_AGENT_CMD_RE.exec(cmd);
  if (!m) return false;
  const rest = m[1] ?? '';
  if (/(?:^|\s)--list(?:\s|$)/.test(rest)) return false;
  if (/^\s*wait(?:\s|$)/i.test(rest)) return false;
  return true;
}

function isQedAgentWaitOrList(cmd: string): boolean {
  const m = QED_AGENT_CMD_RE.exec(cmd);
  if (!m) return false;
  const rest = m[1] ?? '';
  return /(?:^|\s)--list(?:\s|$)/.test(rest) || /^\s*wait(?:\s|$)/i.test(rest);
}

/** Matches a shell wrapper (`python launch.py`) or QED MCP launch call to an unbound live child whose UUID appears in `item.result` (T-306, T-307). */
function findLiveAgentByResult(
  item: ChatToolItem,
  live: ReadonlyMap<string, ChatAgent>,
  alreadyBound: ReadonlySet<string>,
): ChatAgent | undefined {
  if ((!QED_AGENT_SHELL.has(item.name) && !MCP_QED_PLAQUE.has(item.name)) || !item.result) return undefined;
  if (QED_AGENT_SHELL.has(item.name)) {
    const cmd = item.detail || item.title || '';
    if (cmd && isQedAgentWaitOrList(cmd)) return undefined;
  }
  for (const m of item.result.matchAll(UUID_GLOBAL_RE)) {
    const id = m[0].toLowerCase();
    if (alreadyBound.has(id)) continue;
    const hit = live.get(id);
    if (hit && !hit.tool_use) return hit;
  }
  return undefined;
}

interface ParsedQedAgentTool {
  desc?: string;
  resume?: string;
  detach: boolean;
}

/** Recognizes a parent shell tool call invoking `qed agent` (excluding `--list` and `wait`). */
export function parseQedAgentTool(item: ChatItem): ParsedQedAgentTool | null {
  if (item.kind !== 'tool' || !QED_AGENT_SHELL.has(item.name)) return null;
  const cmd = item.detail || item.title;
  if (!cmd) return null;
  const m = QED_AGENT_CMD_RE.exec(cmd);
  if (!m) return null;
  const rest = m[1] ?? '';
  if (/(?:^|\s)--list(?:\s|$)/.test(rest)) return null;
  if (/^\s*wait(?:\s|$)/i.test(rest)) return null;
  const detach = /^\s*start(?:\s|$)/i.test(rest) || /(?:^|\s)--detach(?:\s|$)/.test(rest);
  const resume = /(?:^|\s)--resume(?:=|\s+)["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']?/i.exec(rest)?.[1]?.toLowerCase();
  const dm = /(?:^|\s)--desc(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(rest);
  const desc = (dm?.[1] ?? dm?.[2] ?? dm?.[3] ?? '').trim() || undefined;
  return { ...(desc ? { desc } : {}), ...(resume ? { resume } : {}), detach };
}

function matchesLiveAgent(parsed: ParsedQedAgentTool, item: ChatToolItem, agent: ChatAgent): boolean {
  if (parsed.resume) return parsed.resume === agent.id;
  if (parsed.desc) return parsed.desc.trim().toLowerCase() === agent.description.trim().toLowerCase();
  const itemMs = Date.parse(item.at);
  const startMs = Date.parse(agent.started);
  return !Number.isFinite(itemMs) || !Number.isFinite(startMs) || Math.abs(itemMs - startMs) <= 120_000;
}

function liveAgentItem(tool: ChatToolItem, agent: ChatAgent): ChatAgentItem {
  return {
    kind: 'agent',
    id: tool.id,
    at: tool.at,
    agent: agent.id,
    description: agent.description || tool.title,
    type: agent.type,
    background: agent.background,
    status: agent.state === 'running' || agent.state === 'needs_input' ? 'running' : agent.state === 'failed' ? 'error' : 'ok',
    ...(agent.state === 'done' && agent.files?.length ? { files: agent.files } : {}),
  };
}

function syntheticAgentItem(agent: ChatAgent): ChatAgentItem {
  return {
    kind: 'agent',
    id: `live-agent:${agent.id}`,
    at: agent.started,
    agent: agent.id,
    description: agent.description,
    type: agent.type,
    background: agent.background,
    status: agent.state === 'running' || agent.state === 'needs_input' ? 'running' : agent.state === 'failed' ? 'error' : 'ok',
    ...(agent.state === 'done' && agent.files?.length ? { files: agent.files } : {}),
  };
}

/** What a permission shows below its line: what the call does in full, or the file edit it makes. */
function permissionText(detail?: string, diff?: ChatToolItem['diff']): string {
  if (!diff) return detail ?? '';
  const parts = [diff.path];
  if (diff.removed) parts.push(`было:\n${diff.removed}`);
  if (diff.added) parts.push(diff.removed ? `станет:\n${diff.added}` : diff.added);
  if (detail) parts.push(detail);
  return clip(parts.join('\n\n'));
}

/**
 * When an item of the journal shows Claude going on, ms (0 — it does not): a new step of the conversation — Claude's
 * text, a call, an agent, a question, the plan, the person's message (not one waiting in Claude Code's queue) — at its
 * time; a call's result — at the time it came (the call's time and how long it took).
 */
function stepAt(item: ChatItem, isNew: boolean): number {
  const at = Date.parse(item.at);
  if (!Number.isFinite(at)) return 0;
  switch (item.kind) {
    case 'tool':
      return item.status !== 'running' ? at + (item.ms ?? 0) : isNew ? at : 0;
    case 'text':
      return isNew && !item.live ? at : 0;
    case 'user':
      return isNew && !item.queued ? at : 0;
    case 'agent':
    case 'question':
    case 'plan':
      return isNew ? at : 0;
    default:
      return 0;
  }
}

/** Whitespace does not tell texts apart: the printed batches and the journal's block break lines alike, end differently. */
function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function liveText(lt: LiveText): string {
  return lt.parts.join('');
}

function liveItem(lt: LiveText): ChatTextItem {
  return lt.settled ? { kind: 'text', id: lt.id, at: lt.at, text: liveText(lt) } : { kind: 'text', id: lt.id, at: lt.at, text: liveText(lt), live: true };
}

/**
 * The item of a call the hook knows: the journal's (`base`) with what it lacks — the questions or the plan text from
 * the hook's input, `ask` while held, the answer given before the journal tells it. A journal item of another kind (or
 * none) — the one built from the hook's input.
 */
function mergeAsk(base: ChatItem | null, ov: AskOverlay): ChatItem {
  if (base && base.kind === 'question' && ov.item.kind === 'question') {
    const out: ChatQuestionItem = { ...base };
    if (!out.questions?.length) out.questions = ov.item.questions;
    if (!out.answers && ov.answers) out.answers = ov.answers;
    delete out.ask;
    if (ov.ask) out.ask = ov.ask;
    return out;
  }
  if (base && base.kind === 'plan' && ov.item.kind === 'plan') {
    const out: ChatPlanItem = { ...base };
    if (!out.plan) out.plan = ov.item.plan;
    if (!out.outcome && ov.outcome) {
      out.outcome = ov.outcome;
      if (ov.feedback) out.feedback = ov.feedback;
    }
    delete out.ask;
    if (ov.ask) out.ask = ov.ask;
    return out;
  }
  if (ov.item.kind === 'question') {
    const out: ChatQuestionItem = { ...ov.item };
    if (ov.answers) out.answers = ov.answers;
    if (ov.ask) out.ask = ov.ask;
    return out;
  }
  const out: ChatPlanItem = { ...ov.item };
  if (ov.outcome) {
    out.outcome = ov.outcome;
    if (ov.feedback) out.feedback = ov.feedback;
  }
  if (ov.ask) out.ask = ov.ask;
  return out;
}
