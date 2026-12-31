/**
 * Chat message routing, delivery, mid-turn steering, profile outgoing transforms, long-paste handling,
 * hidden system/peer wake delivery, and message origin tracking
 * (T-053, T-152, T-229, T-259, T-314, T-328, T-390, T-391, T-405, T-406, T-429).
 */
import {
  CHAT_SEND_MAX,
  SUBAGENT_PROMPT_MAX,
  agentOf,
  isDrivenAgent,
  isIdleAsleep,
  isLongPasteMode,
  profileAgent,
  profileLayoutSwitch,
  profileSendMode,
  profileUsesBackgroundPrompt,
  type ChatPasteInput,
  type CommandsResponse,
  type LongPasteMode,
  type ModelProfile,
  type SessionInfo,
} from '../../shared/api.js';
import { taskRef } from '../../shared/labels.js';
import { isCodexQuestionReplyText } from '../../shared/quick-reply.js';
import type { Task } from '../../shared/schema.js';
import { readProfiles } from '../../shared/settings.js';
import type { AccountManager } from '../accounts/service.js';
import { agentNotReady } from '../agent/coordinator.js';
import type { AgentRegistry, DriverSendOptions, SystemWakeResult } from '../agent/driver.js';
import { HttpError } from '../http-error.js';
import { isLiveState } from '../graph.js';
import type { IdleSleepService } from '../idlesleep.js';
import type { QedMcpBridge, UserInputTicket } from '../mcp/server.js';
import type { MergeQueue } from '../mergequeue.js';
import type { PeerChatManager } from '../peer-chat.js';
import type { PresenceService } from '../presence/service.js';
import type { PtyBackend } from '../pty.js';
import { chatRestart, type ServerRestart } from '../restart.js';
import { readSettings } from '../settings.js';
import type { CommandsService } from '../slash.js';
import type { SessionRegistry } from '../state.js';
import type { SubagentManager } from '../subagent.js';
import { ChatRefusal } from './asks.js';
import {
  fileReferencePrompt,
  isChatCommand,
  ruToEnLayout,
  type ChatMessageFiles,
  type MessageOriginals,
  type StoredUserFile,
} from './delivery.js';
import type { ChatHub } from './hub.js';
import { decodeImages, type ChatImages } from './images.js';
import { SEND_NOT_LIVE, SEND_WINDOW_OPEN, pasteText, type ChatDeliveryOutcome, type ChatInput, type Pictures } from './input.js';
import { decodePastes, expandPastePlaceholders, type ChatPasteFiles, type SavedPasteFile } from './pastes.js';
import { journalFile } from './paths.js';
import { appendAttachedFiles, decodeUploadFiles, type ChatUploads, type DecodedUploadFile } from './uploads.js';

const CLOSE_CHAT = /^(?:закрой(?:те)?(?: задачу)?|закрывай|заверши|запиши решение|уже залил,? закрывай|(?:[/$](?:qed-)?|qed )done)(?:\s+T-\d{3,})?(?: без выкладки)?[.!]?$/iu;

/** 10000 → «10 000» */
const groupDigits = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

/**
 * The body of `POST /api/sessions/:id/chat`: `{key: 'esc'}`, or `{text, images, files}` — something to send once
 * control characters are taken out, ≤ CHAT_SEND_MAX, pictures (`decodeImages`) and/or files (`decodeUploadFiles`);
 * with attachments the text may be empty or absent; else 400.
 */
export function chatSendRequest(
  b: Record<string, unknown>,
  maxChars: number = CHAT_SEND_MAX,
): { key: 'esc' } | { text: string; images: Buffer[]; files: DecodedUploadFile[]; pastes: ChatPasteInput[]; pasteMode?: LongPasteMode } {
  if (b.key !== undefined) {
    if (b.key !== 'esc') throw new HttpError(400, { error: 'клавиша: бывает только esc' });
    if (b.text !== undefined || b.images !== undefined || b.files !== undefined || b.pastes !== undefined) {
      throw new HttpError(400, { error: 'сообщение: либо text и вложения, либо key — не вместе' });
    }
    return { key: 'esc' };
  }
  let images: Buffer[];
  let files: DecodedUploadFile[];
  let pastes: ChatPasteInput[];
  try {
    images = decodeImages(b.images);
    const imagesBytes = images.reduce((n, buf) => n + buf.length, 0);
    files = decodeUploadFiles(b.files, images.length, imagesBytes);
    pastes = decodePastes(b.pastes);
  } catch (e) {
    throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
  }
  if (b.paste_mode !== undefined && !isLongPasteMode(b.paste_mode)) {
    throw new HttpError(400, { error: 'режим длинной вставки: нужен file или inline (поле paste_mode)' });
  }
  const pasteMode = b.paste_mode;
  const hasAttachments = images.length > 0 || files.length > 0 || pastes.length > 0;
  const text = b.text === undefined && hasAttachments ? '' : b.text;
  if (typeof text !== 'string') throw new HttpError(400, { error: 'сообщение: не указан текст (поле text)' });
  if (text.length > maxChars) throw new HttpError(400, { error: `сообщение длиннее ${groupDigits(maxChars)} символов` });
  if (!pasteText(text).trim() && !hasAttachments) throw new HttpError(400, { error: 'сообщение пустое' });
  return { text, images, files, pastes, ...(pasteMode ? { pasteMode } : {}) };
}

export interface ChatMessagingHost {
  settingsFile: string;
  sessions: SessionRegistry;
  pty: PtyBackend;
  accounts: AccountManager;
  commands: CommandsService;
  chat: ChatHub;
  input: ChatInput;
  images: ChatImages;
  uploads: ChatUploads;
  originals: MessageOriginals;
  messageFiles: ChatMessageFiles;
  pasteFiles: ChatPasteFiles;
  agents: AgentRegistry;
  subagents: SubagentManager;
  peerChat: PeerChatManager;
  mcp: QedMcpBridge;
  merges: MergeQueue;
  presence: PresenceService;
  idleSleep: IdleSleepService;
  root: () => string | null;
  serverRestart: () => ServerRestart | null;
  isStopping: () => boolean;
  isStarting: (id: string) => boolean;
  isWaking: (id: string) => boolean;
  restarting: (id: string) => boolean;
  restartWaitOf: (id: string) => Promise<void> | undefined;
  isChatCloseExiting: (id: string) => boolean;
  hasChatWait: (id: string) => boolean;
  hasPermWait: (id: string) => boolean;
  turnAtOf: (id: string) => number;
  sessionTask: (info: Pick<SessionInfo, 'session_id' | 'task'>) => Task | null;
  noteActivity: (id: string, opts?: { cancelSleep?: boolean }) => void;
  wakeIdleSession: (id: string, opts?: { waitReady?: boolean }) => Promise<SessionInfo>;
  cancelChatClose: (id: string) => void;
  flushTerminalWanted: (info: SessionInfo) => void;
  escStopped: (id: string, at: number) => Promise<void>;
  prepareOutgoing?: (
    owner: string,
    info: SessionInfo | undefined,
    originalText: string,
    pastes?: readonly ChatPasteInput[],
    opts?: { pasteMode?: LongPasteMode; maxChars?: number },
  ) => Promise<{ text: string; rollback: () => Promise<void> }>;
  toast: (level: 'info' | 'warn' | 'error', message: string) => void;
  withChat: (what: string, fn: () => void) => void;
}

export class ChatMessagingService {
  /**
   * session (owner) → where the person typed last (`device`, T-314, `noteOrigin`) and where the message Claude works on
   * came from (`msg`: fixed when its hook read it — a permission answered later from another device moves nothing)
   */
  private readonly origins = new Map<string, { device: string | null; told: boolean; msg?: string | null }>();
  /** per-session chain preserving submission order for driven agents across async startup / image saves */
  private readonly drivenQueue = new Map<string, Promise<unknown>>();
  /** cancel hooks for messages waiting on `restartWaits` (Esc during background startup) */
  private readonly startingCancels = new Map<string, Set<() => void>>();
  /**
   * ptys whose Claude Code got a message of the chat since it was started (T-152): while it starts, the message sits in
   * its input (Claude Code takes what was typed before it is ready) and is in no journal yet — a new launch would lose it
   */
  private readonly chatWritten = new Set<string>();

  constructor(private readonly host: ChatMessagingHost) {}

  /** The chat has sent a message into the Claude Code of `id` since it was started, or one is on its way (T-152). */
  chatHolds(id: string): boolean {
    return this.chatWritten.has(id) || this.host.input.busy(id);
  }

  onRestartReset(id: string): void {
    this.chatWritten.delete(id);
  }

  onPtyExit(id: string): void {
    this.chatWritten.delete(id);
    this.drivenQueue.delete(id);
    this.startingCancels.delete(id);
  }

  onSessionRemoved(id: string): void {
    this.chatWritten.delete(id);
  }

  /**
   * A person typed into session `id` (or its owner): from a device (its id) or this PC (null). `qed hook
   * user-prompt-submit` tells the session (`sessionOrigin`): «сюда», «тут» are that device; `qed device --to here` sends
   * there. A device's message is told every time; the PC's — once after a device's, then nothing.
   */
  noteOrigin(id: string, device: string | null, message = false): void {
    const owner = this.host.sessions.resolve(id);
    const prev = this.origins.get(owner);
    const told = device === null && (!prev || prev.device === null) ? (prev?.told ?? true) : false;
    // a new message: the device of the one before is no more «сюда» (its own hook fixes it again)
    const keep = !message && prev && prev.msg !== undefined;
    this.origins.delete(owner); // the oldest-used go first past 500
    this.origins.set(owner, { device, told, ...(keep ? { msg: prev.msg } : {}) });
    if (this.origins.size > 500) this.origins.delete(this.origins.keys().next().value as string);
  }

  /**
   * Where the last message of session `id` came from; `take` — its hook reads it as the message is sent: `tell` is spent
   * for the PC, and the message's device is fixed for `sessionHere`. null — nobody typed yet.
   */
  sessionOrigin(id: string, take: boolean): { device: string | null; tell: boolean } | null {
    const o = this.origins.get(this.host.sessions.resolve(id));
    if (!o) return null;
    const tell = o.device !== null || !o.told;
    if (take) {
      o.told = true;
      o.msg = o.device;
    }
    return { device: o.device, tell };
  }

  /**
   * «Сюда» of session `id` for `qed device`: the device of the message Claude works on (fixed by its hook), else of the
   * last typing. null — nobody typed yet.
   */
  sessionHere(id: string): { device: string | null } | null {
    const owner = this.host.sessions.resolve(id);
    // a subagent of the session: «сюда» is where its parent's message came from
    const parent = this.host.sessions.get(owner)?.parent_session;
    const o = this.origins.get(owner) ?? (parent ? this.origins.get(this.host.sessions.resolve(parent)) : undefined);
    if (!o) return null;
    return { device: o.msg !== undefined ? o.msg : o.device };
  }

  activeProfileOf(info: SessionInfo | undefined): ModelProfile | null {
    if (!info?.profile) return null;
    return readProfiles(this.host.settingsFile).find((x) => x.id === info.profile && profileAgent(x) === agentOf(info)) ?? null;
  }

  profilePromptOf(info: SessionInfo): string | undefined {
    const p = this.activeProfileOf(info);
    return profileUsesBackgroundPrompt(p) ? p!.prompt : undefined;
  }

  /** Whether `info`'s active profile uses custom delivery (`layout_switch` or `send_mode=file`). */
  profileUsesCustomDelivery(info: SessionInfo | undefined): boolean {
    const p = this.activeProfileOf(info);
    return !!p && (profileLayoutSwitch(p) || profileSendMode(p) === 'file');
  }

  /** Resolves a raw sent/journal text back to its recorded readable original for `session` (T-328, T-367). */
  resolveOriginalText(session: string, raw: string, atIso?: string): string {
    return this.host.originals.resolveRawText(session, raw, atIso);
  }

  /** The «file» the chat of `info` follows: its driver's channel (a driven agent), else Claude Code's journal. */
  chatFileOf(info: SessionInfo): string {
    return (
      this.host.agents.of(info)?.chatFile(info.session_id) ??
      journalFile(info.cwd, info.session_id, { ...process.env, ...this.host.accounts.envForSync('claude', info.account_id) })
    );
  }

  /** The pty of `info` started: its chat follows the journal Claude Code is to write (a hook's transcript path wins). */
  startChat(info: SessionInfo): void {
    this.host.noteActivity(info.session_id);
    this.host.subagents.hydrateParent(info.session_id);
    const file = this.chatFileOf(info);
    this.host.withChat('запуск', () => this.host.chat.open(info.session_id, { cwd: info.cwd, file, follow: true, pty: true }));
    this.host.flushTerminalWanted(info);
  }

  /**
   * The journal of `id` moved to another folder (T-200): its chat follows `file` from now on — every board gets the
   * conversation anew; `live` — followed as it is written.
   */
  chatMoved(id: string, cwd: string, file: string, live: boolean): void {
    this.host.withChat('перенос', () => this.host.chat.open(id, { cwd, file, follow: live, pty: live, moved: true }));
  }

  /** Session metadata for opening a chat channel: live/registered session, else persisted historical child subagent (T-306). */
  sessionInfoForChat(id: string): SessionInfo | undefined {
    return this.host.sessions.get(id) ?? this.host.subagents.historicalSession(id);
  }

  /** Opens the chat of `id` for a board (live, ended, or persisted historical child subagent, T-306). */
  openChat(id: string): string | null {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) {
      const hist = this.host.subagents.historicalSession(owner);
      if (!hist) return null;
      this.host.subagents.hydrateParent(hist.session_id);
      if (!this.host.chat.has(hist.session_id)) {
        const file =
          this.host.agents.of(hist)?.chatFile(hist.session_id) ??
          this.host.subagents.historicalTranscript(hist.session_id) ??
          journalFile(hist.cwd, hist.session_id);
        this.host.chat.open(hist.session_id, { cwd: hist.cwd, file, follow: false, pty: false });
      }
      return hist.session_id;
    }
    this.host.subagents.hydrateParent(owner);
    const pty = this.host.pty.isLive(owner);
    if (!this.host.chat.has(owner) || pty) {
      const follow = pty || (!this.host.sessions.isOwned(owner) && isLiveState(info.state));
      const file = this.chatFileOf(info);
      this.host.chat.open(owner, { cwd: info.cwd, file, follow, pty });
    }
    return owner;
  }

  /** Why the session takes no message now (the board's state of it, SPEC §«Сессии, обработчики, живое состояние»); null — it takes one. */
  chatInputBlock(id: string, allowWhenNeedsInput = false): string | null {
    const info = this.host.sessions.get(id);
    // a session of a driven agent being made (T-213): its agent is on its way, as just after its start
    if (isDrivenAgent(info?.agent) && this.host.isStarting(id)) return agentNotReady(info.agent);
    if (!info || info.exit_code !== undefined || !this.host.pty.isLive(id)) return SEND_NOT_LIVE;
    if (isDrivenAgent(info.agent)) {
      if (!this.host.agents.of(info)?.ready(id)) return agentNotReady(info.agent);
      if (info.state === 'needs_input' && !allowWhenNeedsInput) return SEND_WINDOW_OPEN;
      return null;
    }
    if (info.state === 'needs_input') return SEND_WINDOW_OPEN;
    return null;
  }

  /**
   * `GET /api/sessions/:id/commands` (T-078): what Claude Code takes after «/» in the session's folder — its project's
   * skills and commands count; kept by the server per folder. 404 — no such session.
   */
  sessionCommands(id: string): Promise<CommandsResponse> {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const d = this.host.agents.of(info);
    if (d) return d.commands(owner);
    return this.host.commands.get(info.cwd);
  }

  /**
   * A text the board types into a session (`/qed-review T-NNN`, `/qed-done T-NNN`): Claude Code's input in its pty, or
   * a message of the chat to Codex (T-229). `opts.system` marks automated server deliveries (`ReviewService`,
   * `MergeQueue`) so the work presence tracker ignores them (T-316).
   */
  typeInto(session: string, text: string, opts?: { system?: boolean }): Promise<void> {
    if (opts?.system) this.host.presence.markSystemInput(this.host.sessions.resolve(session));
    const info = this.host.sessions.get(session);
    // the terminal of a driven agent takes no «/qed-…» of QED's (`AGENT_CAPS.terminal_commands`): its driver sends the skill
    if (isDrivenAgent(info?.agent)) {
      const d = this.host.agents.of(info);
      if (d?.queuesInput?.(session)) {
        if (!info || info.exit_code !== undefined || !this.host.pty.isLive(session) || !d.has(session)) {
          return Promise.reject(new ChatRefusal(409, SEND_NOT_LIVE));
        }
        return d.send(session, text, []);
      }
      const refused = this.chatInputBlock(session);
      if (refused) return Promise.reject(new ChatRefusal(409, refused));
      if (!d?.has(session)) return Promise.reject(new ChatRefusal(409, SEND_NOT_LIVE));
      return d.send(session, text, []);
    }
    return this.host.input.send(session, text, () => this.chatInputBlock(session));
  }

  /** Delivers a signed peer-chat envelope into a top-level target session without triggering human shortcuts or presence (T-429). */
  async deliverPeerMessage(targetId: string, envelope: string): Promise<void> {
    const owner = this.host.sessions.resolve(targetId);
    const info = this.host.sessions.get(owner);
    if (!info || info.exit_code !== undefined || !this.host.pty.isLive(owner)) {
      throw new HttpError(409, { error: SEND_NOT_LIVE });
    }
    this.host.cancelChatClose(owner);
    try {
      await this.typeInto(owner, envelope, { system: true });
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }

  /** Delivers a `<qed-peer-wake>` notification to an idle Claude Code watcher session (T-429). */
  async deliverClaudePeerWake(watcherId: string, envelope: string): Promise<SystemWakeResult> {
    if (this.host.isStopping()) return { status: 'deferred', reason: 'not_ready' };
    const owner = this.host.sessions.resolve(watcherId);
    const info = this.host.sessions.get(owner);
    if (!info || !this.host.pty.isLive(owner) || this.host.isChatCloseExiting(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.host.restarting(owner) || this.host.isStarting(owner) || this.host.isWaking(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.host.chat.asks.ofSession(owner).length > 0 || this.host.hasChatWait(owner) || this.host.hasPermWait(owner)) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    if (info.asleep || info.state === 'limit') {
      return { status: 'deferred', reason: 'limit_sleep' };
    }
    if (info.state === 'running' || info.state === 'starting' || this.host.input.busy(owner)) {
      return { status: 'deferred', reason: 'busy' };
    }
    const refused = this.chatInputBlock(owner);
    if (refused) return { status: 'deferred', reason: 'busy' };
    try {
      this.host.presence.markSystemInput(owner);
      await this.host.input.send(owner, envelope, () => this.chatInputBlock(owner));
      this.onSystemWakeStarted(owner);
      return { status: 'delivered' };
    } catch (e) {
      return { status: 'failed', error: (e as Error).message || 'не удалось доставить пробуждение Claude Code' };
    }
  }

  /** Delivers a hidden subagent mailbox wake to a driven parent session, strictly bypassing `prepareOutgoing` and `MessageOriginals` (T-391). */
  async deliverSystemWake(id: string, payload: string): Promise<SystemWakeResult> {
    if (this.host.isStopping()) return { status: 'deferred', reason: 'not_ready' };
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info || !this.host.pty.isLive(owner) || this.host.isChatCloseExiting(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    const driver = this.host.agents.of(info);
    if (!driver?.deliverSystemWake || !driver.has(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.host.restarting(owner) || this.host.isStarting(owner) || this.host.isWaking(owner)) {
      return { status: 'deferred', reason: 'not_ready' };
    }
    if (this.host.chat.asks.ofSession(owner).length > 0 || this.host.hasChatWait(owner) || this.host.hasPermWait(owner)) {
      return { status: 'deferred', reason: 'open_ask' };
    }
    return driver.deliverSystemWake(owner, payload);
  }

  /** Marks a hidden system wake turn so work presence never treats it as human input (T-391). */
  onSystemWakeStarted(id: string): void {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info || info.parent_session) return;
    this.host.presence.markSystemInput(owner);
    this.host.noteActivity(owner);
  }

  /**
   * Applies long-paste expansion (T-406) and the active profile's outgoing message transforms (T-328: layout switch
   * and/or file delivery), recording the compact original text (and any saved TXT files) in `originals` before
   * handing the message to the agent. Plain profiles without pastes, empty texts and chat commands pass through unchanged.
   */
  async prepareOutgoing(
    owner: string,
    info: SessionInfo | undefined,
    originalText: string,
    pastes: readonly ChatPasteInput[] = [],
    opts: { pasteMode?: LongPasteMode; maxChars?: number } = {},
  ): Promise<{ text: string; rollback: () => Promise<void> }> {
    const noop = { text: originalText, rollback: async () => {} };
    const hasPastes = pastes.length > 0;
    if (!hasPastes && (!originalText.trim() || isChatCommand(originalText) || isCodexQuestionReplyText(originalText))) return noop;
    const prof = this.activeProfileOf(info);
    const layout = !!prof && profileLayoutSwitch(prof);
    const viaFile = !!prof && profileSendMode(prof) === 'file';
    if (!hasPastes && !layout && !viaFile) return noop;

    let savedPastes: SavedPasteFile[] = [];
    const writtenPastePaths: string[] = [];
    let body = originalText;
    let displayOriginal = originalText;
    const mode: LongPasteMode = opts.pasteMode ?? readSettings(this.host.settingsFile).long_paste_mode;

    if (hasPastes) {
      // Ensure every supplied paste has a placeholder in the message (append missing tokens cleanly for API callers).
      for (const p of pastes) {
        if (!displayOriginal.includes(p.token)) {
          displayOriginal = displayOriginal.trim() ? `${displayOriginal}\n${p.token}` : p.token;
        }
      }
      try {
        savedPastes = await this.host.pasteFiles.save(info?.cwd ?? '', owner, pastes, { layoutSwitch: layout });
      } catch (e) {
        throw new Error(`текстовая вставка не сохранена в файл: ${(e as Error).message}`);
      }
      for (const s of savedPastes) writtenPastePaths.push(...s.writtenPaths);
      const replacements = new Map<string, string>();
      for (const s of savedPastes) {
        if (mode === 'file') {
          replacements.set(s.token, `\`${s.agentPath}\``);
        } else {
          replacements.set(s.token, layout ? ruToEnLayout(s.text) : s.text);
        }
      }
      body = expandPastePlaceholders(displayOriginal, replacements, layout ? ruToEnLayout : undefined);
      const maxChars = opts.maxChars ?? (info?.parent_session ? SUBAGENT_PROMPT_MAX : CHAT_SEND_MAX);
      if (mode === 'inline' && !viaFile && body.length > maxChars) {
        await this.host.pasteFiles.remove(writtenPastePaths);
        throw new ChatRefusal(
          400,
          `сообщение с развёрнутыми вставками длиннее ${groupDigits(maxChars)} символов — сократи текст или переключи отправку длинной вставки на «Файлом» в настройках`,
        );
      }
    } else {
      body = layout ? ruToEnLayout(originalText) : originalText;
    }

    let filePath: string | undefined;
    let sent = body;
    if (viaFile) {
      try {
        filePath = await this.host.messageFiles.save(info?.cwd ?? '', owner, body);
      } catch (e) {
        await this.host.pasteFiles.remove(writtenPastePaths);
        throw new Error(`сообщение не сохранено во временный файл: ${(e as Error).message}`);
      }
      sent = fileReferencePrompt(filePath);
    }
    const storedFiles: StoredUserFile[] = savedPastes.map((s) => s.viewerFile);
    if (sent === displayOriginal && !storedFiles.length) return noop;
    const rec = this.host.originals.record(owner, sent, displayOriginal, new Date().toISOString(), filePath, storedFiles);
    let rolledBack = false;
    return {
      text: sent,
      rollback: async () => {
        if (rolledBack) return;
        rolledBack = true;
        this.host.originals.drop(owner, rec.id);
        if (filePath) await this.host.messageFiles.remove(filePath);
        if (writtenPastePaths.length) await this.host.pasteFiles.remove(writtenPastePaths);
      },
    };
  }

  /**
   * `POST /api/sessions/:id/chat` (ChatSendRequest): a message pasted into Claude Code's input and Enter — after the
   * messages sent before it — or Esc at once; its pictures are written to files first, their paths go after the text.
   * `origin` — the device the message comes from (null — this PC; undefined — not told): noted as its turn comes, so its
   * hook reads it and not the one of a message after it (T-314).
   */
  async sendChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    if (this.host.isChatCloseExiting(owner)) throw new HttpError(409, { error: 'чат уже закрывается' });
    this.host.cancelChatClose(owner);
    const req = chatSendRequest(body, info.parent_session ? SUBAGENT_PROMPT_MAX : CHAT_SEND_MAX);
    const directive = !info.parent_session && 'text' in req && !req.images.length && !req.files.length && !req.pastes.length ? chatRestart(req.text) : null;
    if (directive) {
      const restart = this.host.serverRestart();
      if (!restart || !this.host.pty.keepsSessions) throw new HttpError(409, { error: 'Перезапуск из чата недоступен: сервер не может сохранить живые сессии' });
      if (restart.stopping() || !directive.close) {
        restart.request();
        return;
      }
      const root = this.host.sessions.rootOf(owner);
      const task = info.task && root ? this.host.sessionTask(info) : null;
      const named = /\bT-\d{3,}\b/i.exec(directive.close)?.[0].toUpperCase();
      if (!root || !task || (named && named !== task.id)) {
        throw new HttpError(409, { error: 'Закрытие с перезапуском нужно попросить в чате самой задачи' });
      }
      if (task.status !== 'doing' && (task.status !== 'done' || task.merge !== 'waiting')) {
        throw new HttpError(409, { error: `${taskRef(task.id, task.title)}: сейчас нечего закрывать и вливать` });
      }
      const order = restart.after(root, task, owner, directive.close);
      if (!order) return;
      try {
        if (task.status === 'doing') {
          this.host.peerChat.clearPendingClose(root, task.id, { clearLock: true });
          await this.host.merges.requestClose(root, task.id, /без выкладки/iu.test(directive.close) ? ['--skip-release'] : [], directive.close);
        }
        this.host.toast('info', 'Перезапущу сервер QED после закрытия задачи и выкладки');
      } catch (e) {
        restart.cancel(order);
        throw e;
      }
      return;
    }
    if (this.host.serverRestart()?.stopping()) throw new HttpError(409, { error: 'Сервер QED перезапускается → отправь сообщение после его запуска' });
    // T-312: if the session is currently exiting to idle sleep, wait for exit; then wake transparently on text/image
    if ('text' in req && !info.parent_session) {
      if (this.host.idleSleep.isSleeping(owner)) await this.host.idleSleep.waitExit(owner);
      const cur = this.host.sessions.get(owner);
      if (cur && isIdleAsleep(cur)) await this.host.wakeIdleSession(owner, { waitReady: true });
    }
    if (!info.parent_session && 'text' in req && !req.images.length && !req.files.length && !req.pastes.length && CLOSE_CHAT.test(req.text.trim())) {
      const root = this.host.sessions.rootOf(owner);
      const target = /\bT-\d{3,}\b/i.exec(req.text)?.[0].toUpperCase() ?? info.task;
      if (root && target) {
        this.host.noteActivity(owner);
        this.host.presence.onHumanAction({ kind: 'chat', deviceId: origin ?? null, sessionId: owner, repoRoot: root, anchorSession: true });
        const flags = /без выкладки/iu.test(req.text) ? ['--skip-release'] : /уже залил/iu.test(req.text) ? ['--already-released'] : [];
        this.host.peerChat.clearPendingClose(root, target, { clearLock: true });
        await this.host.merges.requestClose(root, target, flags, req.text);
        return;
      }
    }
    this.host.noteActivity(owner);
    if (!info.parent_session) {
      const isEsc = 'key' in req;
      this.host.presence.onHumanAction({
        kind: isEsc ? 'board' : 'chat',
        deviceId: origin ?? null,
        sessionId: owner,
        repoRoot: this.host.sessions.rootOf(owner) ?? this.host.root(),
        anchorSession: !isEsc,
      });
    }
    // T-390: record pending user input BEFORE saving images / `prepareOutgoing` so no new long MCP wait opens past it.
    // Programmatic subagent launches/resumes call `sendChat(childId, { text })` without `origin`; human input into a child chat supplies `origin` (`null` or device id).
    const isHumanInput = 'text' in req && (!info.parent_session || origin !== undefined);
    if (isHumanInput && !info.parent_session && 'text' in req) {
      this.host.peerChat.onHumanMessage(owner, req.text);
    }
    const inputTicket = isHumanInput ? this.host.mcp.beginUserInput(owner) : undefined;
    return this.sendChatMessage(
      owner,
      req,
      origin === undefined || 'key' in req ? undefined : () => this.noteOrigin(owner, origin, true),
      inputTicket,
    );
  }

  private runPrepareOutgoing(
    owner: string,
    info: SessionInfo | undefined,
    originalText: string,
    pastes: readonly ChatPasteInput[] = [],
    opts: { pasteMode?: LongPasteMode; maxChars?: number } = {},
  ): Promise<{ text: string; rollback: () => Promise<void> }> {
    return this.host.prepareOutgoing
      ? this.host.prepareOutgoing(owner, info, originalText, pastes, opts)
      : this.prepareOutgoing(owner, info, originalText, pastes, opts);
  }

  /** Mid-turn steer delivery to a running Claude Code child subagent (`send_to_agent`, T-390). */
  async sendClaudeSteer(id: string, text: string, onDelivery: (outcome: ChatDeliveryOutcome) => void): Promise<void> {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const check = () => this.chatInputBlock(owner);
    const refused = check();
    if (refused) throw new HttpError(409, { error: refused });
    const inputTicket = this.host.mcp.beginUserInput(owner);
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    let handedToInput = false;
    try {
      out = await this.runPrepareOutgoing(owner, info, text);
      handedToInput = true;
      await this.host.input.send(owner, out.text, check, undefined, undefined, (outcome) => {
        if (outcome === 'failed') inputTicket.cancel();
        else inputTicket.confirm();
        onDelivery(outcome);
      });
    } catch (e) {
      if (!handedToInput) inputTicket.cancel();
      await out?.rollback();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }

  /** Mid-turn steer delivery to a running Codex or Antigravity child subagent (`send_to_agent`, T-390). */
  async sendDrivenSteer(id: string, text: string, opts: DriverSendOptions): Promise<void> {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner);
    if (!info) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    const d = this.host.agents.of(info);
    if (!d?.has(owner)) throw new HttpError(409, { error: SEND_NOT_LIVE });
    if (!d.queuesInput?.(owner)) {
      const refused = this.chatInputBlock(owner);
      if (refused) throw new HttpError(409, { error: refused });
    }
    const inputTicket = this.host.mcp.beginUserInput(owner);
    let out: { text: string; rollback: () => Promise<void> } | null = null;
    try {
      out = await this.runPrepareOutgoing(owner, info, text);
      await d.send(owner, out.text, [], {
        strictDelivery: opts.strictDelivery,
        onAccepted: () => {
          inputTicket.confirm();
          opts.onAccepted?.();
        },
      });
    } catch (e) {
      await out?.rollback();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    } finally {
      inputTicket.cancel();
    }
  }

  private async sendChatMessage(
    owner: string,
    req: ReturnType<typeof chatSendRequest>,
    onTurn?: () => void,
    inputTicket?: UserInputTicket,
  ): Promise<void> {
    if (isDrivenAgent(this.host.sessions.get(owner)?.agent)) {
      onTurn?.();
      return this.sendDriven(owner, req, inputTicket);
    }
    let handedToInput = false;
    try {
      if ('key' in req) {
        const refused = this.chatInputBlock(owner);
        if (refused) throw new ChatRefusal(409, refused);
        const working = () => this.host.sessions.get(owner)?.state === 'running' && this.chatInputBlock(owner) === null;
        if (!working()) return; // nothing to stop
        // a turn began after the last Esc: the journal shows it, or a UserPromptSubmit came since (a skill from the queue)
        const began = (since: number, until: number) => this.host.chat.turnSince(owner, since, until, () => this.host.turnAtOf(owner) >= since);
        const esc = await this.host.input.esc(owner, began, working);
        if (esc.outcome === 'dead') throw new ChatRefusal(409, SEND_NOT_LIVE);
        // a message of the chat on its way: Claude Code's input holds it, and with text there it puts nothing back; our
        // Enter starts the next turn right away — the session works on
        if (esc.outcome === 'sent' && !esc.sending) {
          const at = Date.now();
          this.host.chat.stopped(owner, at);
          await this.host.escStopped(owner, at);
        }
        return;
      }
      // the profile of a chat chosen while its Claude Code starts (T-152): the message goes to the new one, which takes
      // what is typed before it is ready — no refusal for the moment between the two
      const restarting = this.host.restartWaitOf(owner);
      if (restarting) await restarting;
      this.chatWritten.add(owner);
      const check = () => this.chatInputBlock(owner);
      let pictures: Pictures | undefined;
      if (req.images.length) {
        const refused = check();
        if (refused) throw new ChatRefusal(409, refused);
        const paths = await this.host.images.save(owner, req.images).catch((e: unknown) => {
          throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
        });
        pictures = { paths, bytes: req.images.reduce((n, b) => n + b.length, 0) };
      }
      const refused = check();
      if (refused) throw new ChatRefusal(409, refused);
      const curInfo = this.host.sessions.get(owner);
      let savedUploadPaths: string[] = [];
      if (req.files.length) {
        const saved = await this.host.uploads.save(curInfo?.cwd ?? '', owner, req.files).catch((e: unknown) => {
          throw new Error(`файлы не сохранены: ${(e as Error).message}`);
        });
        savedUploadPaths = saved.map((f) => f.path);
      }
      let out: { text: string; rollback: () => Promise<void> };
      try {
        out = await this.runPrepareOutgoing(owner, curInfo, req.text, req.pastes, {
          ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
        });
      } catch (e) {
        await this.host.uploads.remove(savedUploadPaths);
        throw e;
      }
      const wireText = appendAttachedFiles(out.text, savedUploadPaths);
      if (pictures) this.host.chat.noteSentImages(owner, out.text, pictures.paths);
      try {
        handedToInput = true;
        await this.host.input.send(
          owner,
          wireText,
          check,
          pictures,
          onTurn,
          inputTicket
            ? (outcome) => {
                if (outcome === 'failed') inputTicket.cancel();
                else inputTicket.confirm();
              }
            : undefined,
        );
      } catch (e) {
        await out.rollback();
        await this.host.uploads.remove(savedUploadPaths);
        throw e;
      }
    } catch (e) {
      if (!handedToInput) inputTicket?.cancel();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
  }

  /**
   * `sendChat` of a session of a driven agent (T-229 Codex, T-249, T-259): Esc stops the turn (or cancels queued
   * messages), a message goes as a turn (or into the one running); drivers that support `queuesInput` accept messages
   * during startup and terminal handoff and deliver them in strict order.
   */
  private async sendDriven(owner: string, req: ReturnType<typeof chatSendRequest>, inputTicket?: UserInputTicket): Promise<void> {
    try {
      const info0 = this.host.sessions.get(owner);
      const d0 = this.host.agents.of(info0);
      const canQueue = !!d0?.queuesInput;
      if ('key' in req) {
        if (canQueue) {
          const cancels = this.startingCancels.get(owner);
          if (cancels) {
            this.startingCancels.delete(owner);
            for (const fn of cancels) fn();
          }
          if (d0.has(owner)) {
            await d0.interrupt(owner);
            return;
          }
          if (this.host.isStarting(owner)) return;
          throw new ChatRefusal(409, SEND_NOT_LIVE);
        }
        const refused = this.chatInputBlock(owner, true);
        if (refused) throw new ChatRefusal(409, refused);
        if (!d0?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await d0.interrupt(owner);
        return;
      }
      if (!canQueue) {
        const refused = this.chatInputBlock(owner);
        if (refused) throw new ChatRefusal(409, refused);
        if (!d0?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        this.chatWritten.add(owner);
        try {
          let paths: string[] = [];
          if (req.images.length) {
            paths = await this.host.images.save(owner, req.images).catch((e: unknown) => {
              throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
            });
          }
          const curInfo = this.host.sessions.get(owner);
          let savedUploadPaths: string[] = [];
          if (req.files.length) {
            const saved = await this.host.uploads.save(curInfo?.cwd ?? '', owner, req.files).catch((e: unknown) => {
              throw new Error(`файлы не сохранены: ${(e as Error).message}`);
            });
            savedUploadPaths = saved.map((f) => f.path);
          }
          let out: { text: string; rollback: () => Promise<void> };
          try {
            out = await this.runPrepareOutgoing(owner, curInfo, req.text, req.pastes, {
              ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
            });
          } catch (e) {
            await this.host.uploads.remove(savedUploadPaths);
            throw e;
          }
          const wireText = appendAttachedFiles(out.text, savedUploadPaths);
          if (paths.length) this.host.chat.noteSentImages(owner, out.text, paths);
          const claimedWake = this.host.subagents.claimWakeForUserTurn(owner);
          const claimedPeerWake = this.host.peerChat.claimWakeForUserTurn(owner);
          const combinedWake = [claimedWake?.envelope, claimedPeerWake?.envelope].filter(Boolean).join('\n\n');
          let accepted = false;
          let wakeSkipped = false;
          try {
            await d0.send(owner, wireText, paths, {
              ...(combinedWake
                ? {
                    systemWakeContext: combinedWake,
                    onWakeSkipped: () => {
                      wakeSkipped = true;
                      claimedWake?.rollback();
                      claimedPeerWake?.rollback();
                    },
                  }
                : {}),
              onAccepted: () => {
                accepted = true;
                if (!wakeSkipped) {
                  claimedWake?.confirm();
                  claimedPeerWake?.confirm();
                }
                inputTicket?.confirm();
                this.host.subagents.onParentHumanTurnStarted(owner);
                this.host.peerChat.onTargetTurnStarted(owner);
              },
            });
          } catch (e) {
            if (!accepted && !wakeSkipped) {
              claimedWake?.rollback();
              claimedPeerWake?.rollback();
            }
            await out.rollback();
            await this.host.uploads.remove(savedUploadPaths);
            throw e;
          } finally {
            if (!accepted && !wakeSkipped) {
              claimedWake?.rollback();
              claimedPeerWake?.rollback();
            }
          }
        } finally {
          inputTicket?.cancel();
          this.chatWritten.delete(owner);
        }
        return;
      }
      let cancelled = false;
      let cancelReject!: (err: Error) => void;
      const cancelPromise = new Promise<never>((_r, reject) => {
        cancelReject = reject;
      });
      cancelPromise.catch(() => undefined);
      const cancelFn = () => {
        cancelled = true;
        cancelReject(new ChatRefusal(409, 'отправка отменена'));
      };
      let cancels = this.startingCancels.get(owner);
      if (!cancels) {
        cancels = new Set();
        this.startingCancels.set(owner, cancels);
      }
      cancels.add(cancelFn);
      const dropCancel = () => {
        const set = this.startingCancels.get(owner);
        if (!set) return;
        set.delete(cancelFn);
        if (!set.size) this.startingCancels.delete(owner);
      };
      const prev = this.drivenQueue.get(owner) ?? Promise.resolve();
      const enqueue = prev.then(async (): Promise<Promise<void>> => {
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        const restarting = this.host.restartWaitOf(owner);
        if (restarting) await Promise.race([restarting, cancelPromise]);
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        const info = this.host.sessions.get(owner);
        if (!info || info.exit_code !== undefined || !this.host.pty.isLive(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        const d = this.host.agents.of(info);
        if (!d?.has(owner)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        let paths: string[] = [];
        if (req.images.length) {
          paths = await this.host.images.save(owner, req.images).catch((e: unknown) => {
            throw new Error(`картинки не сохранены во временной папке: ${(e as Error).message}`);
          });
        }
        if (cancelled) throw new ChatRefusal(409, 'отправка отменена');
        let savedUploadPaths: string[] = [];
        if (req.files.length) {
          const saved = await this.host.uploads.save(info.cwd, owner, req.files).catch((e: unknown) => {
            throw new Error(`файлы не сохранены: ${(e as Error).message}`);
          });
          savedUploadPaths = saved.map((f) => f.path);
        }
        if (cancelled) {
          await this.host.uploads.remove(savedUploadPaths);
          throw new ChatRefusal(409, 'отправка отменена');
        }
        let out: { text: string; rollback: () => Promise<void> };
        try {
          out = await this.runPrepareOutgoing(owner, info, req.text, req.pastes, {
            ...(req.pasteMode ? { pasteMode: req.pasteMode } : {}),
          });
        } catch (e) {
          await this.host.uploads.remove(savedUploadPaths);
          throw e;
        }
        if (cancelled) {
          await out.rollback();
          await this.host.uploads.remove(savedUploadPaths);
          throw new ChatRefusal(409, 'отправка отменена');
        }
        dropCancel();
        const wireText = appendAttachedFiles(out.text, savedUploadPaths);
        if (paths.length) this.host.chat.noteSentImages(owner, out.text, paths);
        const claimedWake = this.host.subagents.claimWakeForUserTurn(owner);
        const claimedPeerWake = this.host.peerChat.claimWakeForUserTurn(owner);
        const combinedWake = [claimedWake?.envelope, claimedPeerWake?.envelope].filter(Boolean).join('\n\n');
        let accepted = false;
        let wakeSkipped = false;
        const delivery = d
          .send(owner, wireText, paths, {
            ...(combinedWake
              ? {
                  systemWakeContext: combinedWake,
                  onWakeSkipped: () => {
                    wakeSkipped = true;
                    claimedWake?.rollback();
                    claimedPeerWake?.rollback();
                  },
                }
              : {}),
            onAccepted: () => {
              accepted = true;
              if (!wakeSkipped) {
                claimedWake?.confirm();
                claimedPeerWake?.confirm();
              }
              inputTicket?.confirm();
              this.host.subagents.onParentHumanTurnStarted(owner);
              this.host.peerChat.onTargetTurnStarted(owner);
            },
          })
          .then(
            () => {
              if (!accepted && !wakeSkipped) {
                claimedWake?.rollback();
                claimedPeerWake?.rollback();
              }
            },
            async (e: unknown) => {
              if (!accepted && !wakeSkipped) {
                claimedWake?.rollback();
                claimedPeerWake?.rollback();
              }
              await out.rollback();
              await this.host.uploads.remove(savedUploadPaths);
              throw e;
            },
          );
        delivery.catch(() => undefined);
        return delivery;
      });
      const tail = enqueue.then(
        () => undefined,
        () => undefined,
      );
      this.drivenQueue.set(owner, tail);
      void tail.then(() => {
        if (this.drivenQueue.get(owner) === tail) this.drivenQueue.delete(owner);
      });
      this.chatWritten.add(owner);
      try {
        const delivery = await Promise.race([enqueue, cancelPromise]);
        await delivery;
      } finally {
        inputTicket?.cancel();
        dropCancel();
        if (!this.drivenQueue.has(owner)) this.chatWritten.delete(owner);
      }
    } catch (e) {
      inputTicket?.cancel();
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) }) : e;
    }
  }
}
