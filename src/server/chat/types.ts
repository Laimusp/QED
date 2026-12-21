/**
 * The seam inside the server's chat (T-053): the journal side (journal.ts and its parts) turns Claude Code's journal of
 * one session into the conversation — `ChatItem`s and `ChatAgent`s — and tells every change as `ChatOp`s; the hub
 * (hub.ts) lays over them what only the hooks know (text being printed, a question or the plan waiting for the board),
 * numbers the changes and sends them to the boards that opened the chat.
 */
import type { ChatAgent, ChatItem, ChatJournalState, ChatOp, ChatUsage, ChatUserItem } from '../../shared/api.js';
import type { CutPoint } from './conversation.js';

export type { CutPoint };

export interface JournalChatOptions {
  /** the session's journal: `~/.claude/projects/<folder>/<id>.jsonl` (its agents: `<folder>/<id>/subagents/`) */
  file: string;
  /** the session's folder: titles of tool calls show paths relative to it */
  cwd: string;
  /** the changes of the conversation, in order; never called before `start()` has read what the journal held */
  onOps(ops: ChatOp[]): void;
  /**
   * the conversation was rebuilt as a whole (the journal file was replaced or shrank and was read anew): `items()` and
   * `agents()` are to be taken anew — the hub sends the boards a snapshot instead of changes
   */
  onReset?(): void;
  /**
   * after an Esc (`escaped`): Claude Code put the person's message back into its input — the message is gone from the
   * conversation (its `del` with `back` went to onOps just before); `escAt` — the Esc's time, ms
   */
  onTakenBack?(item: ChatUserItem, escAt: number): void;
  log?(line: string): void;
  /** how often the journal and the agents' folder are looked at for new lines, ms (default 300; tests — less) */
  pollMs?: number;
  /** how long after an Esc the journal is looked at to learn what Claude Code did, ms (ESC_SETTLE_MS; tests — less) */
  escSettleMs?: number;
}

/**
 * The conversation of one Claude Code session as its journal tells it. Reading never blocks the event loop for long:
 * a big journal is read in chunks with a yield between them, lines of kinds the chat does not show are skipped without
 * parsing where their start tells it (`api-request-blob`…).
 */
/** A call an agent made, as its journal has it (T-126): a permission of the agent pairs with it by what it does. */
export interface AgentCall {
  /** `toolu_…` */
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** its result is in the agent's journal (allowed, denied or failed) */
  done: boolean;
}

/** Validated bytes and Content-Type of an image attached by the person to a chat message (T-329). */
export interface UserImageBytes {
  bytes: Buffer;
  mime: string;
}

export interface JournalChat {
  /** reads what the journal holds now, then follows it (and the agents' journals) until `stop()` */
  start(): Promise<void>;
  /** stops following: the session ended; what was read stays */
  stop(): void;
  /** the conversation now, oldest first */
  items(): readonly ChatItem[];
  /** the agents of the session, in the order they started */
  agents(): readonly ChatAgent[];
  /** `wait` until the journal file appears, `ok` once read, `none` — it is gone or unreadable */
  journal(): ChatJournalState;
  /** the model of the last answer, the permission mode — as the journal tells them */
  model(): string | undefined;
  mode(): string | undefined;
  /** the tokens of the conversation per model (T-134); undefined — no answer counted yet */
  usage?(): ChatUsage | undefined;
  /**
   * Claude Code goes on in the same terminal with another journal (/clear: a new session id): the conversation goes on
   * from that file after a `clear` note; the agents of the old one stay in the list
   */
  switchFile(file: string): void;
  /** the file followed now */
  file(): string;
  /** the whole conversation of one agent (its journal, read now), oldest first; null — no such agent */
  agentItems(id: string): Promise<ChatItem[] | null>;
  /**
   * The latest calls of agent `id` as read so far, oldest first (T-126): a permission the agent asked pairs with its
   * call, and the call's result tells it was answered. Not given — the hub knows only how many calls the agent made.
   */
  agentCalls?(id: string): readonly AgentCall[];
  /**
   * Claude goes on after the note `noteId` that the person stopped it (Esc): the same Esc took a message from Claude
   * Code's queue and started a turn with it. Not given — every such note stops Claude.
   */
  goesOnAfter?(noteId: string): boolean;
  /**
   * The board sent Esc at `at` (ms): the first look at the journal ESC_SETTLE_MS later decides whether Claude Code put
   * the person's last message back into its input (it had no answer yet) — then `onTakenBack`. Not given — never.
   */
  escaped?(at: number): void;
  /**
   * When Claude Code last began a turn of Claude's, by the times of the journal's lines (ms; 0 — none seen): it took a
   * message or a notification from its queue (`dequeue`), or a message of the person starts one (T-099).
   */
  turnAt?(): number;
  /** Reads the journal's new lines now (or waits for the read under way); what they change goes out as usual. */
  readNow?(): Promise<void>;
  /**
   * For a task-notification info note (`noteId`), the `tool_use_id` of the tool call that spawned that background task
   * (e.g. a `Bash` call running `qed agent`, T-306). Undefined when unknown or not a task notification.
   */
  noteToolUse?(noteId: string): string | undefined;
  /**
   * Where a rewind to item `id` cuts the conversation of the journal followed now (T-212, `Conversation.cutPoint`);
   * the rewind itself is a line of the journal, read as any other. undefined — not a place to cut. Not given — the
   * chat cannot rewind.
   */
  cutPoint?(id: string): CutPoint | undefined;
  /**
   * The `index`-th (0-based) picture attached by the person to user item `itemId` (T-329); null — unavailable.
   */
  userImage?(itemId: string, index: number): Promise<UserImageBytes | null>;
}

export type CreateJournalChat = (o: JournalChatOptions) => JournalChat;
