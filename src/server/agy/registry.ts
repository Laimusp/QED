/**
 * The sessions on Antigravity this server runs (T-250): one `AgySession` per pty of `qed agy-host`. It starts them once
 * their pty runs, takes them up again after a restart of the server (the terminal holder kept the pty, T-173), and makes
 * their chat for the hub (`chatFor`: the channel's file is `agy:<session id>`) — read from the session's journal, so a
 * chat opened before its session is registered (T-248) and the chat of an ended session read the same file.
 */
import type { SessionInfo, SubagentAccessLevel } from '../../shared/api.js';
import { agyMainData, agySubagentData } from '../../shared/agypaths.js';
import type { JournalChat, JournalChatOptions } from '../chat/types.js';
import { AgyChat } from './chat.js';
import type { AgyHostStartStatus } from './host.js';
import { journalPath } from './journal.js';
import { dropHostFiles } from './launch.js';
import { AgySession, type AgyApp, type AgySessionParams } from './session.js';

/** The chat channel of a session on Antigravity is opened with this «file»: the journal of the host tells the conversation. */
export const AGY_CHAT_PREFIX = 'agy:';

export function agyChatFile(id: string): string {
  return `${AGY_CHAT_PREFIX}${id}`;
}

export class AgySessions {
  private readonly map = new Map<string, AgySession>();
  /** the chats the hub opened, by session: a session made after its chat binds to it */
  private readonly chats = new Map<string, AgyChat>();

  constructor(readonly app: AgyApp) {}

  get(id: string): AgySession | undefined {
    return this.map.get(id);
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  /** The pty of `id` is spawned with the host listening on `port` (or 0 when published via `resolvePort`): its session, not connected yet. */
  create(
    id: string,
    port: number,
    opts: {
      token: string;
      bridgeToken?: string;
      readOnly?: boolean;
      accessLevel?: SubagentAccessLevel;
      agyData?: string | null;
      resolvePort?: () => number | null;
      readStatus?: () => AgyHostStartStatus | null;
      onPort?: (port: number) => void;
    },
  ): AgySession {
    const prev = this.map.get(id);
    prev?.close();
    const s = new AgySession(this.app, id, port, {
      token: opts.token,
      ...(opts.bridgeToken ? { bridgeToken: opts.bridgeToken } : {}),
      ...(opts.readOnly ? { readOnly: true } : {}),
      ...(opts.accessLevel ? { accessLevel: opts.accessLevel } : {}),
      ...(opts.agyData !== undefined ? { agyData: opts.agyData } : {}),
      ...(opts.resolvePort ? { resolvePort: opts.resolvePort } : {}),
      ...(opts.readStatus ? { readStatus: opts.readStatus } : {}),
      ...(opts.onPort ? { onPort: opts.onPort } : {}),
    });
    this.map.set(id, s);
    const chat = this.chats.get(id);
    if (chat) s.bindChat(chat);
    return s;
  }

  /**
   * Starts the conversation of a session just spawned: waits for its host, connects, starts or takes up the conversation,
   * runs SessionStart, sends the first message. Rejects on a failure (the pty shows the host's own words).
   */
  start(
    id: string,
    params: AgySessionParams,
    opts: { conversation?: string; prompt?: string; displayPrompt?: string; onPromptFailed?: () => Promise<void>; timeoutMs?: number; deadline?: number },
  ): Promise<void> {
    const s = this.map.get(id);
    if (!s) {
      void opts.onPromptFailed?.().catch(() => undefined);
      return Promise.reject(new Error('сессия Antigravity не создана'));
    }
    return s.launch(params, opts);
  }

  /** A pty the holder kept over a restart of the server: connect to its host again, the state from the journal. */
  rejoin(
    id: string,
    port: number,
    opts: {
      token: string;
      bridgeToken?: string;
      readOnly?: boolean;
      accessLevel?: SubagentAccessLevel;
      agyData?: string | null;
      resolvePort?: () => number | null;
      readStatus?: () => AgyHostStartStatus | null;
      onPort?: (port: number) => void;
    },
  ): Promise<void> {
    const s = this.map.get(id) ?? this.create(id, port, opts);
    return s.attach();
  }

  /** The session ended (its pty exited) or is removed. */
  /** The gate of Antigravity's limit fell asleep (T-252): each session whose last turn failed on the limit takes its place. */
  sleepBegan(): void {
    for (const s of this.map.values()) s.sleepBegan();
  }

  close(id: string): void {
    const s = this.map.get(id);
    this.map.delete(id);
    const failure = s && !s.sessionId ? s.readStartFailure() : null;
    s?.close(failure?.message, failure ?? undefined);
    dropHostFiles(id);
  }

  dispose(): void {
    for (const s of this.map.values()) s.close();
    this.map.clear();
    for (const c of this.chats.values()) c.stop();
    this.chats.clear();
  }

  /** The hub opens a channel (`createJournal`): for `agy:<id>` — the chat of that session's journal; null — not this agent's. */
  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null {
    if (!o.file.startsWith(AGY_CHAT_PREFIX)) return null;
    const id = o.file.slice(AGY_CHAT_PREFIX.length);
    const data = info(id)?.parent_session ? agySubagentData(id) : agyMainData();
    const resolveText = this.app.resolveOriginalText
      ? (raw: string, at?: string) => this.app.resolveOriginalText!(id, raw, at)
      : undefined;
    // its subagents: from agy's own files of them (T-271)
    const chat = new AgyChat({ ...o, journal: journalPath(id), data, ...(resolveText ? { resolveText } : {}) });
    const was = this.chats.get(id);
    if (was && was !== chat) was.stop();
    this.chats.set(id, chat);
    // the chat stops when the hub closes it: the map must not keep it then
    const stop = chat.stop.bind(chat);
    chat.stop = () => {
      stop();
      if (this.chats.get(id) === chat) this.chats.delete(id);
    };
    this.map.get(id)?.bindChat(chat);
    return chat;
  }
}
