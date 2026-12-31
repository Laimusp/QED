/**
 * Interactive chat state tracking: held asks & permissions, terminal window close detection,
 * Esc / interrupt / progress transitions, regular chat graceful close, and chat naming/history
 * (T-053, T-060, T-079, T-095, T-106, T-126, T-176, T-200, T-253, T-335).
 */
import {
  CHAT_HISTORY_MAX,
  CHAT_SEND_MAX,
  END_REASON_CHAT_CLOSED,
  agentOf,
  isDrivenAgent,
  type CloseChatResponse,
  type PastChat,
  type SessionInfo,
} from '../../shared/api.js';
import { AGENT_LABEL, AGENT_WHO, CHAT_UNTITLED, plural, shorten, taskRef } from '../../shared/labels.js';
import { nowIso, type Task } from '../../shared/schema.js';
import { loadConfig } from '../../shared/store.js';
import type { AgentRegistry } from '../agent/driver.js';
import type { NotesReport } from '../chatnotes.js';
import { SESSION_ID_RE, codexThreadName, drivenConversation, pastChats, shownCodexTitle, type ChatTitles } from '../chats.js';
import { isLiveState } from '../graph.js';
import { HttpError } from '../http-error.js';
import type { PresenceService } from '../presence/service.js';
import type { ProjectPrefsStore } from '../projects.js';
import type { PtyBackend } from '../pty.js';
import { parseJsonOut, type Runner } from '../runner.js';
import { askText, sameRoot, type SessionRegistry } from '../state.js';
import { claudeSessionOf } from '../subagent-bridge.js';
import type { SubagentManager } from '../subagent.js';
import {
  ChatRefusal,
  LET_GO,
  heldAskLine,
  parseAskInput,
  parsePermissionInput,
  parsePlanPermission,
  type HookAnswer,
} from './asks.js';
import type { MessageOriginals } from './delivery.js';
import { parseDisplayInput, type ChatHub } from './hub.js';
import type { ChatInput } from './input.js';
import { ESC_SETTLE_MS } from './journal.js';
import { journalFile, samePath } from './paths.js';
import { WindowWatch } from './window.js';

/**
 * After the chat's Esc (T-106) the journal is looked at this long for a turn Claude Code began with a message from its
 * queue (its `dequeue` comes ~10 ms after the Esc, T-085, T-099) before the session is shown stopped.
 */
export const ESC_TURN_LOOK_MS = 80;

/** A chat's name looked for again this long after the person's message (Claude Code names it a few seconds in). */
export const CHAT_TITLE_RECHECK_MS = 12_000;

/** Grace wait after `/exit` in a Claude Code chat closed by agent before forcing `pty.kill` (env QED_CHAT_EXIT_GRACE_MS — for tests). */
function chatExitGraceMs(): number {
  const v = Number(process.env.QED_CHAT_EXIT_GRACE_MS);
  return process.env.QED_CHAT_EXIT_GRACE_MS && Number.isFinite(v) && v >= 0 ? v : 8000;
}

type PendingChatClose = { timer: NodeJS.Timeout | null; graceTimer: NodeJS.Timeout | null; exiting: boolean };

export interface ChatInteractionHost {
  looseRoot: string;
  sessions: SessionRegistry;
  pty: PtyBackend;
  runner: Runner;
  projects: ProjectPrefsStore;
  chat: ChatHub;
  input: ChatInput;
  originals: MessageOriginals;
  chatTitles: ChatTitles;
  agents: AgentRegistry;
  subagents: SubagentManager;
  presence: PresenceService;
  log: (line: string) => void;
  root: () => string | null;
  requireRoot: () => string;
  isStopping: () => boolean;
  restarting: (id: string) => boolean;
  hasRunningSubagents: (id: string) => boolean;
  backgroundAsleep: () => boolean;
  backgroundEnv: () => NodeJS.ProcessEnv;
  conversationOf: (id: string) => string;
  agyChatTitle: (sessionId: string, conv: string) => Promise<string>;
  sessionTask: (info: Pick<SessionInfo, 'session_id' | 'task'>) => Task | null;
  sessionWho: (info: SessionInfo, root: string) => string;
  noteActivity: (id: string, opts?: { cancelSleep?: boolean }) => void;
  clearOwnBackground: (id: string) => void;
  persistSession: (info: SessionInfo) => void;
  publish: (info: SessionInfo) => void;
  toast: (level: 'info' | 'warn' | 'error', message: string) => void;
  withChat: (what: string, fn: () => void) => void;
  exitDelayMs: () => number;
}

export class ChatInteractionService {
  /**
   * `last_ask` the chat gave a session while a question or the plan waits in it (`onChatAsks`): the session is
   * «ждёт тебя» then — Claude Code shows no window, so no Notification says it
   */
  private readonly chatWaits = new Map<string, string>();
  /** when the last turn or conversation of each session began (its UserPromptSubmit, SessionStart), ms */
  private readonly turnAt = new Map<string, number>();
  /** sessions the person stopped (Esc) while the chat held a question: when it is closed they wait, not work */
  private readonly stoppedHeld = new Set<string>();
  /** sessions the chat shows a permission of (`SessionInfo.permission`, T-095): once none is held it goes */
  private readonly permWaits = new Set<string>();
  /**
   * since when each session is `needs_input`, ms: a step of its journal after that means its window was answered in
   * the terminal (T-095). A session seen in that state only now (the server started) — from the first step seen
   */
  private readonly needsSince = new Map<string, number>();
  /**
   * the state each session had before its window (`needs_input`) and what it waited for then: a window of an agent
   * while Claude waits for its background work, answered, leaves it waiting, not working (T-126)
   */
  private readonly needsFrom = new Map<string, Pick<SessionInfo, 'state' | 'background_kinds'>>();
  /** the state each session was told to the boards with last (`publish`): where a window came from */
  private readonly shownState = new Map<string, Pick<SessionInfo, 'state' | 'background_kinds'>>();
  /** the sessions whose window is open (`needs_input`): its close is read off the terminal's screen (T-126) */
  private readonly windows: WindowWatch;
  /** regular chats requested to close by the agent once the current turn finishes (T-335) */
  private readonly pendingChatCloses = new Map<string, PendingChatClose>();
  /** a name looked for again a while after the person's message: Claude Code names a chat during its first turn */
  private readonly titleTimers = new Map<string, NodeJS.Timeout>();
  private readonly namingChats = new Set<string>();
  private readonly onAsksBound: (id: string) => void;
  private readonly onInterruptedBound: (id: string, at: string) => void;
  private readonly onProgressBound: (id: string, at: string) => void;
  private readonly onReturnedBound: (id: string, at: string) => void;
  private readonly onUserBound: (id: string, text: string) => void;

  constructor(private readonly host: ChatInteractionHost) {
    this.onAsksBound = (id) => this.host.withChat('вопрос', () => this.onChatAsks(id));
    this.onInterruptedBound = (id, at) => this.host.withChat('остановка хода', () => this.onChatInterrupted(id, at));
    this.onProgressBound = (id, at) => this.host.withChat('ход после окна', () => this.onChatProgress(id, at));
    // Esc before Claude answered: the message went back into Claude Code's input — no note, no hook says Claude stopped
    this.onReturnedBound = (id, at) => this.host.withChat('остановка хода', () => this.onChatInterrupted(id, at));
    // a message of the chat reached Claude Code: its line in the journal (UserPromptSubmit tells it too, `ingestHook`)
    this.onUserBound = (id, text) => this.host.input.delivered(id, text);
    this.host.chat.on('asks', this.onAsksBound);
    this.host.chat.on('interrupted', this.onInterruptedBound);
    this.host.chat.on('progress', this.onProgressBound);
    this.host.chat.on('returned', this.onReturnedBound);
    this.host.chat.on('user', this.onUserBound);
    this.windows = new WindowWatch({
      screen: (id) => this.host.pty.screen(id),
      closed: (id, at) => this.host.withChat('окно закрыто', () => this.onWindowClosed(id, at)),
    });
  }

  hasChatWait(id: string): boolean {
    return this.chatWaits.has(id);
  }

  hasPermWait(id: string): boolean {
    return this.permWaits.has(id);
  }

  turnAtOf(id: string): number {
    return this.turnAt.get(id) ?? 0;
  }

  noteTurnStarted(id: string, at: number = Date.now()): void {
    this.turnAt.set(id, at);
    this.stoppedHeld.delete(id);
  }

  pokeWindow(id: string): void {
    this.windows.poke(id);
  }

  hasPendingChatClose(id: string): boolean {
    return this.pendingChatCloses.has(id);
  }

  isChatCloseExiting(id: string): boolean {
    return this.pendingChatCloses.get(id)?.exiting === true;
  }

  pendingChatCloseCount(): number {
    return this.pendingChatCloses.size;
  }

  onRestartReset(id: string): void {
    this.dropChatClose(id);
    this.permWaits.delete(id);
  }

  onPtyExitBeforeChatEnd(id: string): void {
    this.dropChatClose(id);
  }

  onPtyExitAfterMarkExit(id: string): void {
    this.permWaits.delete(id);
  }

  onSessionRemoved(id: string): void {
    this.dropChatClose(id);
    this.turnAt.delete(id);
    this.stoppedHeld.delete(id);
    this.permWaits.delete(id);
    this.needsSince.delete(id);
    this.needsFrom.delete(id);
    this.shownState.delete(id);
    this.windows.forget(id);
  }

  /**
   * The session a chat hook of Claude Code names: its header (env QED_SESSION of the pty), else its own session id (an
   * alias after /clear resolves to the terminal) — one with a chat here; null — none.
   */
  private chatSessionOf(header: string | undefined, claudeId: string): string | null {
    for (const id of [header, claudeId]) {
      if (!id) continue;
      const owner = this.host.sessions.resolve(id);
      if (this.host.chat.has(owner)) return owner;
    }
    return null;
  }

  /** `POST /hook/display`: a batch of the text Claude prints (its answer went out before: Claude Code waits for it). */
  chatDisplay(header: string | undefined, body: unknown): void {
    const d = parseDisplayInput(body);
    if (!d) return;
    const id = this.chatSessionOf(header, claudeSessionOf(body));
    if (id) {
      this.host.chat.display(id, d);
      this.host.noteActivity(id);
    }
  }

  /**
   * `POST /hook/ask`: a question or the plan of a live board session waits for a board's answer (`respond`, once), a
   * permission (T-095) — for a board's answer or the one given in Claude Code's window in the terminal; null — nothing
   * is held (another event, AskUserQuestion's permission, no chat, the process is gone): the hook answers `{}` at once.
   */
  chatAsk(header: string | undefined, body: unknown, respond: (answer: HookAnswer) => void): string | null {
    const a = parseAskInput(body);
    const p = a ? null : parsePermissionInput(body);
    const input = a ?? p;
    if (!input) return null;
    const id = this.chatSessionOf(header, input.sessionId);
    if (!id || !this.host.pty.isLive(id)) return null;
    return (a ? this.host.chat.holdAsk(id, a, respond) : this.host.chat.holdPermission(id, input, respond))?.id ?? null;
  }

  /**
   * `POST /hook/ask` with the PermissionRequest of ExitPlanMode (it follows the plan's held PreToolUse): answered at once
   * — the board's decision on the plan, or `{}` and Claude Code shows its window; null — not that request.
   */
  chatPlanPermission(header: string | undefined, body: unknown): HookAnswer | null {
    const p = parsePlanPermission(body);
    if (!p) return null;
    const id = this.chatSessionOf(header, p.sessionId);
    return id ? this.host.chat.planPermission(id, p) : LET_GO;
  }

  /** Claude Code dropped a held request (Esc in the terminal stopped the turn). */
  chatDropAsk(ask: string): void {
    this.host.chat.dropAsk(ask);
  }

  /**
   * `POST /api/sessions/:id/answer` (ChatAnswerRequest): the answer to a question or the plan the hook holds — the first
   * one counts. 404 — no such session; 409 — answered already, or Claude Code waits for it no more; 400 — not an answer.
   */
  async answerChat(id: string, body: Record<string, unknown>, origin?: string | null): Promise<void> {
    const owner = this.host.sessions.resolve(id);
    if (!this.host.sessions.get(owner)) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    this.cancelChatClose(owner);
    const info = this.host.sessions.get(owner);
    const noteHumanAnswer = () => {
      if (!info?.parent_session) {
        this.host.presence.onHumanAction({
          kind: 'answer',
          deviceId: origin ?? null,
          sessionId: owner,
          repoRoot: this.host.sessions.rootOf(owner) ?? this.host.root(),
          anchorSession: true,
        });
      }
    };
    if (isDrivenAgent(info?.agent)) {
      const ask = typeof body.ask === 'string' ? body.ask : '';
      if (body.terminal !== undefined && typeof body.terminal !== 'boolean') throw new HttpError(400, { error: 'ответ: поле terminal — true или false' });
      const d = this.host.agents.of(info);
      const closed = `вопрос уже закрыт: ${AGENT_WHO[agentOf(info)]} его больше не ждёт`;
      // the terminal of the agent has the same question/permission: the chat lets it go, the first answer there counts
      if (body.terminal === true) {
        try {
          if (!d?.toTerminal(owner, ask)) throw new HttpError(409, { error: closed });
        } catch (e) {
          throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
        }
        this.host.noteActivity(owner);
        noteHumanAnswer();
        return;
      }
      if (body.approve !== undefined) {
        if (!ask) throw new HttpError(400, { error: 'ответ на разрешение: не указан запрос (поле ask)' });
        if (typeof body.approve !== 'boolean') throw new HttpError(400, { error: 'ответ на разрешение: поле approve — true (разрешить) или false (запретить)' });
        if (body.feedback !== undefined && typeof body.feedback !== 'string') throw new HttpError(400, { error: 'ответ на разрешение: поле feedback — строка' });
        const feedback = typeof body.feedback === 'string' ? body.feedback : '';
        if (feedback.length > CHAT_SEND_MAX) throw new HttpError(400, { error: 'ответ на разрешение слишком длинный' });
        const permClosed = `разрешение уже не нужно: ${AGENT_WHO[agentOf(info)]} его больше не ждёт`;
        try {
          if (!d?.permit || !(await d.permit(owner, ask, body.approve, feedback))) throw new HttpError(409, { error: permClosed });
        } catch (e) {
          throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
        }
        this.host.noteActivity(owner);
        noteHumanAnswer();
        return;
      }
      if (body.answers !== undefined && (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers))) throw new HttpError(400, { error: 'ответ: answers — объект «вопрос → ответ»' });
      try {
        if (!(await d?.answer(owner, ask, body.answers as Record<string, unknown> | undefined))) throw new HttpError(409, { error: closed });
      } catch (e) {
        throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
      }
      this.host.noteActivity(owner);
      noteHumanAnswer();
      return;
    }
    try {
      this.host.chat.answer(owner, body);
    } catch (e) {
      throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
    }
    this.host.noteActivity(owner);
    noteHumanAnswer();
  }

  /**
   * The questions the chat holds for session `id` changed. While one is held the session waits for the person
   * (`waiting`, `last_ask` = the first question, or that the plan waits): «Ждут тебя», the sound, the push to a phone —
   * as when Claude asks in its text. Once none is held, a state still the chat's own (`waiting` with its `last_ask`)
   * goes back to `running`; one a hook set meanwhile stays.
   */
  private onChatAsks(id: string): void {
    const info = this.host.sessions.get(id);
    const set = this.chatWaits.get(id);
    if (!info) {
      this.chatWaits.delete(id);
      this.permWaits.delete(id);
      return;
    }
    const live = !this.host.isStopping() && this.host.pty.isLive(id) && info.exit_code === undefined;
    if (this.permissionAsks(id, info, live)) return;
    const held = this.host.chat.asks.ofSession(id).find((a) => a.kind !== 'permission');
    if (held && live && isLiveState(info.state)) {
      const ask = askText(heldAskLine(held));
      this.chatWaits.set(id, ask);
      if (info.state === 'waiting' && info.last_ask === ask) return;
      info.state = 'waiting';
      delete info.background_kinds;
      info.last_ask = ask;
      this.host.persistSession(info);
      this.host.publish(info);
      return;
    }
    if (set === undefined) return;
    this.chatWaits.delete(id);
    if (info.last_ask !== set) return;
    // the exit (or the stop) records the end and tells the boards: only the question goes
    if (!live) {
      delete info.last_ask;
      return;
    }
    if (info.state !== 'waiting') return;
    // stopped (Esc) while the question waited: Claude does not work on — the person is waited for, with no question
    const wasStopped = this.stoppedHeld.delete(id);
    info.state = wasStopped ? 'waiting' : 'running';
    this.host.clearOwnBackground(id);
    delete info.last_ask;
    this.host.persistSession(info);
    this.host.publish(info);
    if (wasStopped && info.parent_session) this.host.subagents.onInterrupted(id);
  }

  /**
   * The permission part of `onChatAsks` (T-095). true — the session's state is a permission's: told here, nothing else
   * to do. A permission gone (answered, or let go) while none other is held takes `needs_input` back to `running` — or to
   * `waiting` after the person's Esc — and the question part goes on.
   */
  private permissionAsks(id: string, info: SessionInfo, live: boolean): boolean {
    const perm = live && isLiveState(info.state) ? this.host.chat.permissionOf(id) : null;
    if (perm) {
      this.permWaits.add(id);
      if (info.state === 'needs_input' && JSON.stringify(info.permission) === JSON.stringify(perm)) return true;
      info.state = 'needs_input';
      info.permission = perm;
      this.host.persistSession(info);
      this.host.publish(info);
      return true;
    }
    if (!this.permWaits.delete(id)) return false;
    const had = info.permission !== undefined;
    delete info.permission;
    const others = this.host.chat.asks.ofSession(id).length > 0;
    if (live && info.state === 'needs_input' && !others) {
      const wasStopped = this.stoppedHeld.delete(id);
      if (wasStopped) info.state = 'waiting';
      else this.afterWindow(info);
      this.host.persistSession(info);
      this.host.publish(info);
      if (wasStopped && info.parent_session) this.host.subagents.onInterrupted(id);
    } else if (had) this.host.publish(info);
    return false;
  }

  /**
   * The chat's Esc went at `at` (T-106): Claude Code stops the turn on it at once (T-099, checked live), so the boards are
   * told at once too — not when the journal brings the note of the Esc (the next read, up to 300 ms) or, Esc before
   * Claude answered, decides that the message came back (ESC_SETTLE_MS).
   */
  async escStopped(id: string, at: number): Promise<void> {
    // a turn after the Esc, not the one it stopped: a message sent the same millisecond is that one
    const since = at + 1;
    const also = () => (this.turnAt.get(id) ?? 0) >= since;
    if (this.host.chat.items(id).some((i) => i.kind === 'user' && i.queued)) return;
    try {
      if (await this.host.chat.turnSince(id, since, at + ESC_TURN_LOOK_MS, also)) return;
    } catch {
      return; // the journal unread: its note tells it, as before
    }
    const info = this.host.sessions.get(id);
    if (!info || this.host.isStopping() || info.exit_code !== undefined || !this.host.pty.isLive(id) || (info.state !== 'running' && info.state !== 'needs_input')) return;
    if (this.host.chat.asks.ofSession(id).length) {
      this.stoppedHeld.add(id);
      return;
    }
    info.state = 'waiting';
    delete info.permission;
    delete info.last_ask;
    delete info.background_kinds;
    this.host.clearOwnBackground(id);
    this.host.persistSession(info);
    this.host.publish(info);
    if (info.parent_session) this.host.subagents.onInterrupted(id);
    void this.host.chat
      .turnSince(id, since, at + ESC_SETTLE_MS, also)
      .then((began) => {
        const now = this.host.sessions.get(id);
        if (!began || !now || this.host.isStopping() || now.state !== 'waiting' || !this.host.pty.isLive(id)) return;
        now.state = 'running';
        this.host.persistSession(now);
        this.host.publish(now);
      })
      .catch((e: unknown) => this.host.log(`чат: после Esc журнал не прочитан (${(e as Error).message ?? e})`));
  }

  /**
   * The journal brought the note that the person stopped Claude (Esc), or after the chat's Esc Claude Code put the
   * message back into its input (`returned`, T-079). Claude Code sends no Stop for it, so the session would stay
   * «Claude работает» till the next message: a live one still `running` waits for the person now (no `last_ask`).
   */
  onChatInterrupted(id: string, at: string): void {
    const info = this.host.sessions.get(id);
    if (!info || this.host.isStopping() || info.exit_code !== undefined || !this.host.pty.isLive(id)) return;
    const when = Date.parse(at);
    if (Number.isFinite(when) && (this.turnAt.get(id) ?? 0) > when) return;
    if (this.host.chat.asks.ofSession(id).length) {
      this.stoppedHeld.add(id);
      return;
    }
    // Esc in a window of Claude Code (a permission the hook did not see, an MCP question): no Stop comes either (T-095)
    if (info.state !== 'running' && info.state !== 'needs_input') return;
    this.cancelChatClose(id);
    info.state = 'waiting';
    delete info.permission;
    delete info.last_ask;
    delete info.background_kinds;
    this.host.clearOwnBackground(id);
    this.host.persistSession(info);
    this.host.publish(info);
    if (info.parent_session) this.host.subagents.onInterrupted(id);
  }

  /**
   * The journal shows Claude going on at `at` (T-095): a session still `needs_input` since before that had its window
   * answered in the terminal — Claude Code sends no hook for it (a permission, an MCP question; a Stop only at the end of
   * the turn), so it works again. A permission the chat holds decides by itself (`permissionAsks`).
   */
  private onChatProgress(id: string, at: string): void {
    const info = this.host.sessions.get(id);
    if (!info || info.state !== 'needs_input' || this.host.isStopping() || info.exit_code !== undefined || isDrivenAgent(info.agent)) return;
    if (this.host.chat.asks.ofSession(id).length) return;
    const since = this.needsSince.get(id);
    if (since === undefined) {
      // seen in that state only now (a server restarted): this step may be older than the window
      this.needsSince.set(id, Date.now());
      return;
    }
    const when = Date.parse(at);
    if (!Number.isFinite(when) || when <= since) return;
    info.state = 'running';
    delete info.permission;
    this.host.persistSession(info);
    this.host.publish(info);
  }

  /**
   * Claude Code's input box came back on the session's screen at `at` (T-126, chat/window.ts): its window was answered
   * in the terminal — at once, not when the journal shows the call's result or the next step.
   */
  private onWindowClosed(id: string, at: number): void {
    const info = this.host.sessions.get(id);
    if (!info || info.state !== 'needs_input' || this.host.isStopping() || info.exit_code !== undefined || !this.host.pty.isLive(id) || isDrivenAgent(info.agent)) return;
    this.host.chat.windowClosed(id, at);
    if (info.state !== 'needs_input' || this.host.chat.permissionOf(id)) return;
    this.afterWindow(info);
    delete info.permission;
    this.host.persistSession(info);
    this.host.publish(info);
  }

  /**
   * Since when the session is `needs_input` (`needsSince`) and what it was before (`needsFrom`): set when it gets
   * there, gone when it leaves; its screen is watched for the window to close meanwhile (`windows`).
   */
  trackNeeds(info: SessionInfo): void {
    const id = info.session_id;
    // how long it is in its state (T-180): from the first message of the state on; one never sent — `updated`
    if (this.shownState.get(id)?.state !== info.state || !info.state_since) info.state_since = nowIso();
    if (info.state !== 'needs_input') {
      this.needsSince.delete(id);
      this.needsFrom.delete(id);
      this.windows.forget(id);
    } else if (!this.needsSince.has(id)) {
      this.needsSince.set(id, Date.now());
      const before = this.shownState.get(id);
      if (before) this.needsFrom.set(id, before);
      if (this.host.sessions.isOwned(id) && !isDrivenAgent(info.agent)) this.windows.watch(id);
    }
    this.shownState.set(id, { state: info.state, ...(info.background_kinds && { background_kinds: [...info.background_kinds] }) });
  }

  /**
   * The state of a session whose window was answered (T-126): it waited for its background work or for the person
   * before the window (an agent's window, Claude idle) — it waits so again; otherwise Claude works on.
   */
  private afterWindow(info: SessionInfo): void {
    const from = this.needsFrom.get(info.session_id);
    if (from?.state === 'background' || from?.state === 'waiting') {
      info.state = from.state;
      if (from.background_kinds?.length) info.background_kinds = [...from.background_kinds];
    } else info.state = 'running';
  }

  /**
   * `POST /api/sessions/:id/close` (T-335): schedules a graceful close of a regular board chat (project-bound or loose)
   * requested by the agent itself (MCP `close_chat` or `qed close-chat`). Closes only after the current turn settles
   * into `waiting`, never mid-turn, and refuses task sessions, child subagents, unowned sessions, and active subagents.
   */
  requestCloseChat(id: string): CloseChatResponse {
    const sid = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(sid);
    if (!info) throw new HttpError(404, { error: 'чат не найден — возможно, уже закрыт' });
    if (info.parent_session) {
      throw new HttpError(409, { error: 'дочерний субагент не может закрывать чат — его закрывает родительская сессия' });
    }
    if (info.task) {
      const title = this.host.sessionTask(info)?.title;
      throw new HttpError(409, {
        error: `${taskRef(info.task, title)}: это сессия задачи — закрытие обычного чата для неё не работает; задачу закрывают через карточку или просьбу «закрой задачу»`,
      });
    }
    if (!this.host.sessions.isOwned(sid)) {
      throw new HttpError(409, { error: 'этот чат открыт не доской — закрыть можно только чат доски QED' });
    }
    if (!isLiveState(info.state) || !this.host.pty.isLive(sid)) {
      throw new HttpError(409, { error: 'чат уже закрыт' });
    }
    if (this.host.hasRunningSubagents(sid)) {
      throw new HttpError(409, { error: 'в этом чате ещё работают субагенты → дождись их окончания, потом закрывай чат' });
    }
    if (this.pendingChatCloses.has(sid)) {
      return { ok: true, session_id: sid, scheduled: true };
    }
    this.pendingChatCloses.set(sid, { timer: null, graceTimer: null, exiting: false });
    const who = this.host.sessionWho(info, this.host.sessions.rootOf(sid) ?? '');
    this.host.log(`${who}: агент попросил закрыть чат после конца хода`);
    this.pokeChatClose(sid);
    return { ok: true, session_id: sid, scheduled: true };
  }

  /** Cancels a scheduled chat close (e.g. user sent a new prompt, pressed Esc, or switched mode). */
  cancelChatClose(id: string, opts: { force?: boolean } = {}): void {
    const sid = this.host.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry) return;
    if (entry.exiting && !opts.force) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    this.pendingChatCloses.delete(sid);
    if (entry.exiting) this.host.sessions.keepRunning(sid);
  }

  /** Drops scheduled close timers without calling `keepRunning` (used on exit/kill/shutdown so `endAs` stays intact). */
  dropChatClose(id: string): void {
    const sid = this.host.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    this.pendingChatCloses.delete(sid);
  }

  private chatCloseReady(sid: string, entry: PendingChatClose): SessionInfo | null {
    if (this.host.isStopping() || this.pendingChatCloses.get(sid) !== entry || entry.exiting) return null;
    const info = this.host.sessions.get(sid);
    if (!info || info.task || info.parent_session) return null;
    if (!this.host.sessions.isOwned(sid) || !this.host.pty.isLive(sid)) return null;
    if (info.state !== 'waiting' || info.move) return null;
    if (this.host.hasRunningSubagents(sid)) return null;
    if (this.host.agents.of(info)?.busy(sid) || this.host.input.busy(sid) || this.host.restarting(sid)) return null;
    if (this.host.chat.asks.ofSession(sid).length > 0 || this.chatWaits.has(sid) || this.permWaits.has(sid)) return null;
    return info;
  }

  pokeChatClose(id: string): void {
    const sid = this.host.sessions.resolve(id);
    const entry = this.pendingChatCloses.get(sid);
    if (!entry || entry.exiting) return;
    if (!this.chatCloseReady(sid, entry)) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      return;
    }
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.finishChatClose(sid, entry), this.host.exitDelayMs());
    entry.timer.unref?.();
  }

  private finishChatClose(sid: string, entry: PendingChatClose): void {
    entry.timer = null;
    const info = this.chatCloseReady(sid, entry);
    if (!info) return;
    if (!this.host.sessions.endAs(sid, END_REASON_CHAT_CLOSED)) {
      this.pendingChatCloses.delete(sid);
      return;
    }
    entry.exiting = true;
    const who = this.host.sessionWho(info, this.host.sessions.rootOf(sid) ?? '');
    const driver = this.host.agents.of(info);
    if (driver) {
      driver.prepareClose?.(sid);
      if (this.host.pty.kill(sid)) {
        this.host.log(`${who}: чат закрыт по просьбе агента (${AGENT_LABEL[agentOf(info)]})`);
      } else {
        this.host.sessions.keepRunning(sid);
        this.pendingChatCloses.delete(sid);
      }
      return;
    }
    if (!this.host.pty.write(sid, '/exit\r')) {
      this.host.sessions.keepRunning(sid);
      this.pendingChatCloses.delete(sid);
      return;
    }
    this.host.log(`${who}: чат закрывается по просьбе агента (${AGENT_LABEL[agentOf(info)]})`);
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (this.host.isStopping() || this.pendingChatCloses.get(sid) !== entry) return;
      if (this.host.pty.isLive(sid)) {
        this.host.sessions.endAs(sid, END_REASON_CHAT_CLOSED);
        if (!this.host.pty.kill(sid)) {
          this.host.sessions.keepRunning(sid);
          this.pendingChatCloses.delete(sid);
        }
      } else {
        this.pendingChatCloses.delete(sid);
      }
    }, chatExitGraceMs());
    entry.graceTimer.unref?.();
  }

  /**
   * `GET /api/chats`: the past chats of the open project and those without a project (T-200, `PastChat.loose`), the
   * last used first (T-060). No project open — those without one alone.
   */
  async pastChats(): Promise<PastChat[]> {
    const resolveOriginal = (sid: string, raw: string) => this.host.originals.resolveTitle(sid, raw);
    const root = this.host.root();
    const [own, loose] = await Promise.all([
      root ? pastChats(root, this.host.sessions, this.host.chatTitles, process.env, resolveOriginal) : Promise.resolve([]),
      pastChats(this.host.looseRoot, this.host.sessions, this.host.chatTitles, process.env, resolveOriginal),
    ]);
    if (!root && !loose.length) this.host.requireRoot();
    const all = [...own, ...loose.map((c): PastChat => ({ ...c, loose: true }))];
    return all.sort((a, b) => (a.used < b.used ? 1 : a.used > b.used ? -1 : 0)).slice(0, CHAT_HISTORY_MAX);
  }

  /**
   * Manual names win over the title QED saved for the conversation. A changed title goes to the boards.
   * `delayMs` — looked for once more after that (the latest call wins).
   */
  refreshChatTitle(info: SessionInfo, delayMs = 0): void {
    const id = info.session_id;
    // a chat runs in the main checkout of its project, or in the folder of the chats without a project (T-200)
    const root = this.host.sessions.rootOf(id);
    if (info.task || !root || !samePath(info.cwd, root)) return;
    if (delayMs > 0) {
      const had = this.titleTimers.get(id);
      if (had) clearTimeout(had);
      const t = setTimeout(() => {
        this.titleTimers.delete(id);
        const now = this.host.sessions.get(id);
        if (now) this.refreshChatTitle(now);
      }, delayMs);
      t.unref?.();
      this.titleTimers.set(id, t);
      return;
    }
    const convOf = (s: SessionInfo) => (s.agent === 'codex' || s.agent === 'antigravity' ? drivenConversation(s) : this.host.conversationOf(s.session_id));
    const conv = convOf(info);
    if (!conv) return;
    const title = info.agent === 'codex'
      ? Promise.resolve(
          shownCodexTitle(
            (() => {
              const native = codexThreadName(conv);
              return native ? shorten(this.host.originals.resolveTitle(id, native), 80) : native;
            })(),
            this.host.chatTitles.saved(conv),
          ),
        )
      : info.agent === 'antigravity'
        ? this.host.agyChatTitle(id, conv)
        : this.host.chatTitles.read(journalFile(info.cwd, conv)).then((r) => {
            if (!r?.meta) return '';
            if (r.meta.manual) return r.meta.title;
            const saved = this.host.chatTitles.saved(conv);
            if (saved) return saved;
            if (r.meta.title) {
              const orig = this.host.originals.resolveTitle(id, r.meta.title);
              if (orig !== r.meta.title) return shorten(orig, 80);
            }
            return r.meta.title || '';
          });
    void title
      .then((title) => {
        const now = this.host.sessions.get(id);
        if (!now || now.task || convOf(now) !== conv) return;
        if ((now.chat_title ?? '') === title) return;
        if (title) now.chat_title = title;
        else delete now.chat_title;
        this.host.publish(now);
      })
      .catch((e: Error) => this.host.log(`чат ${id}: название не прочитано: ${e.message}`));
  }

  async nameChat(info: SessionInfo, prompt: string): Promise<void> {
    const id = info.session_id;
    const root = this.host.sessions.rootOf(id);
    const conv = info.agent === 'codex' || info.agent === 'antigravity' ? drivenConversation(info) : this.host.conversationOf(id);
    if (!conv || !SESSION_ID_RE.test(conv) || !root || !samePath(root, info.cwd) || !this.host.sessions.isOwned(id)) return;
    if (this.namingChats.has(conv) || this.host.chatTitles.saved(conv) || this.host.backgroundAsleep()) return;
    this.namingChats.add(conv);
    try {
      if (info.agent === 'codex') {
        if (shownCodexTitle(codexThreadName(conv), '')) return;
      } else if (info.agent === 'antigravity') {
        // agy's own title is automatic (chats.ts): only a person's name keeps the board's from being made
        if (this.host.chatTitles.manual(conv)) return;
      } else {
        const journal = await this.host.chatTitles.read(journalFile(info.cwd, conv));
        if (journal?.meta?.manual) return;
      }
      const r = await this.host.runner.run(['--repo', root, 'chat-title'], {
        cwd: root,
        env: this.host.backgroundEnv(),
        stdin: prompt.slice(0, 4000),
        timeoutMs: Math.max(120_000, loadConfig(root).ai.link_timeout_sec * 1000 + 65_000),
      });
      const value = (parseJsonOut(r) as { title?: unknown } | null)?.title;
      if (r.code !== 0 || typeof value !== 'string' || !value.trim()) throw new Error(r.stderr.trim() || 'пустое название');
      this.host.chatTitles.save(conv, value);
      const now = this.host.sessions.get(id);
      if (now) this.refreshChatTitle(now);
    } catch (e) {
      this.host.log(`чат ${id}: название не получено: ${(e as Error).message}`);
    } finally {
      this.namingChats.delete(conv);
    }
  }

  /**
   * A run of `qed chat-notes` that wrote lines (T-176): one toast — the chat and how many lines went to which project.
   * A failed run only once it was the last try (`final`): a limit hit or a merge going would otherwise toast three times.
   */
  onChatNotes(r: NotesReport): void {
    const chat = `«${shorten(r.title || CHAT_UNTITLED, 50)}»`;
    const lines = r.saved.reduce((n, s) => n + s.lines.length, 0);
    if (lines) {
      const where = r.saved.map(
        (s) =>
          `${sameRoot(s.root, r.root) ? this.host.projects.name(s.root) : `${this.host.projects.name(s.root)} (другой проект)`} — ${s.lines.length} ${plural(s.lines.length, ['строка', 'строки', 'строк'])}`,
      );
      this.host.toast('info', `Выводы чата ${chat} — в память проекта: ${where.join('; ')}`);
    }
    if (r.error && r.final) this.host.toast('warn', `Выводы чата ${chat} не записаны: ${shorten(r.error, 160)}`);
  }

  /** Stops screen polling and pending title / close timers prior to `chat.shutdown()`. */
  stopTimers(): void {
    this.windows.stop();
    for (const t of this.titleTimers.values()) clearTimeout(t);
    this.titleTimers.clear();
    for (const entry of this.pendingChatCloses.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.pendingChatCloses.clear();
  }

  /** Stops all timers and unregisters `ChatHub` listeners once held asks have been released by `chat.shutdown()`. */
  dispose(): void {
    this.stopTimers();
    this.host.chat.off('asks', this.onAsksBound);
    this.host.chat.off('interrupted', this.onInterruptedBound);
    this.host.chat.off('progress', this.onProgressBound);
    this.host.chat.off('returned', this.onReturnedBound);
    this.host.chat.off('user', this.onUserBound);
  }
}
