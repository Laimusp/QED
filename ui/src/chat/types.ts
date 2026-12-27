/**
 * The seam inside the board's chat (T-053): the data side (`ui/src/chat/store.ts`, `useChat`) keeps the chat of each
 * open session from the server's snapshot and changes, and gives the view (`ui/src/components/chat/`) a `ChatModel` and
 * `ChatActions`; the view draws it for its screen and never talks to the server itself.
 */
import type { AnswerStyle, ChatAgent, ChatFile, ChatFileDbResponse, ChatItem, ChatJournalState, ChatPasteInput, ChatQuestionReply, ChatRewindResponse, ChatUploadFile, ChatUsage, CommandsResponse, SessionAgyRequest, SessionCodexRequest, SessionInfo } from '@shared/api';

/** How a save of a file of the chat ended (T-309): its new `ETag`, or why not — `changed` on the disk since, `busy` (a program holds it). */
export type ChatSaveOutcome = { ok: true; etag: string; size: number } | { ok: false; error: string; code?: 'changed' | 'busy' | 'gone' };

/** What the base viewer asks of a SQLite file of the chat (T-309): a page of a table, or the rows of a query. */
export type ChatDbAsk = { table?: string; offset?: number; limit?: number } | { sql: string };

/** A message this board sent that the journal has not shown yet (it is shown at once, then replaced by the real one). */
export interface LocalMessage {
  id: string;
  text: string;
  /** ISO time it was sent */
  at: string;
  /** the pictures it carries (T-064): the view shows their number, as under a message of the journal */
  images?: number;
  /** base64 image payloads of an unsent/in-flight message (T-329) so thumbnails and fullscreen viewer work at once */
  pictures?: readonly string[];
  /** non-image files attached to an unsent/in-flight message (T-405) so optimistic file cards render immediately */
  files?: readonly ChatFile[];
  /** pasted long-text attachments of an unsent/in-flight message (T-406) so cards show immediately and retry keeps them */
  pastes?: readonly ChatPasteInput[];
  /** the server refused it or the connection was down: why, one line — the view offers to send it again */
  failed?: string;
  /** machine-readable failure code from the server (e.g. `agy-model-unavailable` → offer picking another model, T-363) */
  failedCode?: string;
  /** structured target when this outgoing message is a Codex quick-question reply (T-353) */
  questionReply?: ChatQuestionReply;
}

/**
 * A message Claude Code put back into its input after this board's «Остановить» (T-079): Esc came before Claude
 * answered it, and it left the conversation — the field takes it back.
 */
export interface ReturnedMessage {
  /** the id the message had in the conversation */
  id: string;
  text: string;
  /** its pictures (their number): the field takes them from what it sent, when it still has them */
  images?: number;
  /** its attached non-image files (their number, T-405): restored alongside pictures from what this field sent */
  files?: number;
}

/** The conversation of one agent opened from the agents list. */
export interface AgentConversation {
  /** null — being loaded */
  items: ChatItem[] | null;
  more: boolean;
}

export interface ChatModel {
  /** the session (its state: `running` — Claude works, `waiting` — waits for the person, `needs_input` — a window of
   *  Claude Code is open in the terminal…; its task; `chat` — a chat without a task) */
  session: SessionInfo;
  /** the conversation from the server, oldest first */
  items: ChatItem[];
  /** messages this board sent that are not in `items` yet, oldest first */
  local: LocalMessage[];
  agents: ChatAgent[];
  /** older items exist on the server (`loadOlder`) */
  more: boolean;
  loadingOlder: boolean;
  /** `loading` — the snapshot has not come yet */
  journal: ChatJournalState | 'loading';
  /** the model and the permission mode as the journal tells them (`claude-opus-5-5`, `bypassPermissions`) */
  model?: string;
  mode?: string;
  /** the tokens of the conversation per model (T-134): the field shows the money of a session on a provider's profile */
  usage?: ChatUsage;
  /** conversations of agents the person opened, by agent id */
  agentChats: Record<string, AgentConversation>;
  /** the session takes messages now (live, not `needs_input`) */
  canSend: boolean;
  /** «Остановить» was pressed here, its Esc is on its way and Claude still works: the button waits, a press sends nothing */
  stopping: boolean;
  /** the message this board's «Остановить» put back (T-079): the field takes it (`takeReturned`) */
  returned?: ReturnedMessage;
}

export interface ChatActions {
  /**
   * sends a message (or a slash command) as typed, with the pictures (T-064) and/or non-image files (T-405) attached
   * to the field (with attachments the text may be empty); false — not sent (the session takes no input), with a notice
   */
  send(text: string, pictures?: readonly string[], files?: readonly ChatUploadFile[], pastes?: readonly ChatPasteInput[]): Promise<boolean>;
  /** sends a native Codex quick-answer reply (`<send_user_message_question_reply>`) over the regular chat path (T-353) */
  replyQuestion(reply: ChatQuestionReply): Promise<boolean>;
  /** what Claude Code takes after «/» in the session's folder (T-078); rejects when the server does not answer */
  commands(): Promise<CommandsResponse>;
  /**
   * The rewind to item `to` (T-078, T-212): to before the person's message (the files Claude changed since too, when
   * `files`), or to an item of Claude's — Claude Code starts again on the cut conversation; the answer once done; null —
   * not done (a notice with the reason)
   */
  rewind(to: string, files: boolean): Promise<ChatRewindResponse | null>;
  /**
   * the conversation goes on with the model profile `profile` (T-081) — or without one, on `model` (absent: Claude
   * Code's own) — in a new Claude Code; false — not changed (a notice with the reason)
   */
  profile(profile: string | null, model?: string): Promise<boolean>;
  /** the conversation goes on in another style of answers (T-223) in a new Claude Code; false — not changed (a notice with the reason) */
  style(style: AnswerStyle): Promise<boolean>;
  /**
   * a session on Codex (T-229): its next turns take another model or level (`null` — Codex's own), no restart; false —
   * not changed (a notice with the reason)
   */
  codex(change: SessionCodexRequest): Promise<boolean>;
  /**
   * a session on Antigravity (T-251): its next turn takes another model or level (`null` — agy's own), no restart; false —
   * not changed (a notice with the reason)
   */
  agy(change: SessionAgyRequest): Promise<boolean>;
  /** Esc: stops Claude's turn — each press, as in Claude Code; a press while the last one is on its way (`stopping`) sends nothing */
  stop(): void;
  /** the field took the message back (`ChatModel.returned`): the chat forgets it */
  takeReturned(id: string): void;
  /** answers a question the hook holds: question → chosen labels joined by «, », or own words */
  answer(ask: string, answers: Record<string, string>): Promise<boolean>;
  approvePlan(ask: string): Promise<boolean>;
  /** sends the plan back to planning with the person's words */
  rejectPlan(ask: string, feedback: string): Promise<boolean>;
  /** lets the question or the plan go to Claude Code's own window, and opens the terminal */
  answerInTerminal(ask: string): Promise<boolean>;
  /** answers the permission Claude Code asks (`SessionInfo.permission`, T-095): allowed, or denied */
  permit(ask: string, allow: boolean): Promise<boolean>;
  /** asks the server for older items */
  loadOlder(): void;
  /** opens (loads) the conversation of an agent; `closeAgent` forgets it */
  openAgent(id: string): void;
  closeAgent(id: string): void;
  /** sends a failed local message again / drops it */
  retry(localId: string): void;
  discard(localId: string): void;
  /** shows the terminal of this session instead of the chat */
  openTerminal(): void;
  /** where the board takes a file Claude named in the chat (T-206, `ChatTextItem.files`); `download` — as a download; `ticket` — device single-file ticket (T-299); `item` — optional item id binding (T-350) */
  fileUrl(path: string, download?: boolean, ticket?: string, item?: string): string;
  /** where the board takes a picture attached by the person to a user chat message (`item` — `ChatUserItem.id`, `index` — 0-based, T-329) */
  userImageUrl(item: string, index: number): string;
  /** short-lived single-file ticket for opening a tab or large download on a device (T-299, T-350); null — unavailable */
  fileTicket(path: string, item?: string): Promise<string | null>;
  /** a table or a document of the chat opens in its program on the PC (T-206); false — not (a notice why) */
  openFile(path: string, item?: string): Promise<boolean>;
  /** saves a file of the chat the viewer edited (T-309): its new bytes whole, `etag` — the one it was read with */
  saveFile(path: string, body: Blob | Uint8Array | string, etag: string, item?: string): Promise<ChatSaveOutcome>;
  /** a SQLite base of the chat (T-309): its tables and a page of rows, or a query's rows; throws an Error with the server's words */
  fileDb(path: string, ask: ChatDbAsk, item?: string): Promise<ChatFileDbResponse>;
  /** the session is over: «Продолжить» — the conversation goes on (`claude --resume`): a task's last one, a chat's own */
  restart(): void;
  /** closes the tab of the session (a live one is stopped first — after the person's confirmation) */
  closeTab(): void;
}
