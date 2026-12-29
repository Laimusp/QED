/**
 * The sessions on Codex this server runs (T-229): one `CodexSession` per pty of `qed codex-host`. It starts them once
 * their pty runs, takes them up again after a restart of the server (the terminal holder kept the pty, T-173), makes
 * their chat for the hub (`chatFor`: the channel's file is `codex:<session id>`) and reads the history of an ended one
 * through a short-lived app-server of its own.
 */
import type { SessionInfo } from '../../shared/api.js';
import { CodexServer } from '../helpers/codex.js';
import type { JournalChat, JournalChatOptions } from '../chat/types.js';
import { CodexChat } from './chat.js';
import { clearStaleReload } from './host.js';
import { CodexSession, dropHostFiles, hostFiles, readHistoryWithLegacyFallback, recoverInterruptedRewind, type CodexApp, type CodexSessionOptions, type ThreadParams } from './session.js';

/** The chat channel of a session on Codex is opened with this «file»: no journal, the app-server tells the conversation. */
export const CODEX_CHAT_PREFIX = 'codex:';

/** A read of Codex's limits through a session's app-server (T-232) gives up after this. */
const LIMITS_READ_TIMEOUT_MS = 15_000;

export function codexChatFile(id: string): string {
  return `${CODEX_CHAT_PREFIX}${id}`;
}

export class CodexSessions {
  private readonly map = new Map<string, CodexSession>();
  /** reads the history of ended sessions (keyed by accountId so isolated CODEX_HOME threads resolve cleanly, T-418) */
  private readonly readers = new Map<string, CodexServer>();

  constructor(private readonly app: CodexApp) {}

  get(id: string): CodexSession | undefined {
    return this.map.get(id);
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  /** The pty of `id` is spawned with the host listening on `port`: its session, not connected yet. */
  create(id: string, port: number, opts?: CodexSessionOptions): CodexSession {
    const prev = this.map.get(id);
    // a pty started anew for the same session (a chat moved, a restart): the chat goes on with the new connection
    const chat = prev?.chat() ?? null;
    prev?.close();
    const s = new CodexSession(this.app, id, port, opts);
    this.map.set(id, s);
    if (chat) s.bindChat(chat);
    return s;
  }

  /**
   * Starts the conversation of a session just spawned: waits for its app-server, connects, starts or takes up its
   * thread, runs SessionStart, sends the first message. A failure is told to the host (it shows it on the terminal and
   * exits) and rejects.
   */
  async start(id: string, params: ThreadParams, opts: { thread?: string; prompt?: string; onPromptFailed?: () => Promise<void> }): Promise<void> {
    const s = this.map.get(id);
    if (!s) {
      await opts.onPromptFailed?.().catch(() => undefined);
      throw new Error('сессия Codex не создана');
    }
    try {
      if (!(await s.waitReady())) throw new Error('сервер Codex не ответил вовремя');
      await s.connect();
      await s.begin(params, opts);
    } catch (e) {
      await opts.onPromptFailed?.().catch(() => undefined);
      const why = (e as Error).message;
      s.failHost(why);
      throw e;
    }
  }

  /** A pty the holder kept over a restart of the server: connect to its app-server again and follow its thread. */
  async rejoin(id: string, port: number, thread: string | undefined, opts?: CodexSessionOptions): Promise<void> {
    // КР3: recover any interrupted file-rewind journal BEFORE clearing `reload` so files and rollout stay consistent.
    await recoverInterruptedRewind(id, (line) => this.app.log(line));
    // K5: clear any stale reload command left in threadFile if QED restarted mid-rewind so the host resumes cleanly.
    clearStaleReload(hostFiles(id).thread);
    const s = this.create(id, port, opts);
    if (!(await s.waitReady(10_000))) throw new Error('сервер Codex сессии не отвечает');
    await s.connect();
    if (thread) await s.rejoin(thread);
  }

  /** Applies live owner permission tightening to every live Codex session (T-348). */
  tightenAll(): void {
    for (const s of this.map.values()) s.tightenPolicy();
  }

  /**
   * A request to the app-server of a session on Codex connected now: Codex's limits are the login's (T-232), any
   * session's app-server tells them (filtered by `accountId` when given, T-418); null — none is connected.
   */
  limitsRequest(accountId?: string | null): ((method: string, params: unknown) => Promise<unknown>) | null {
    for (const [id, s] of this.map) {
      if (accountId && this.app.info(id)?.account_id !== accountId) continue;
      const rpc = s.rpc;
      // ~1 s as a rule; a stuck one must not hold the hooks of the turn that failed on the limit for long
      if (rpc) return (m, p) => rpc.request(m, p, LIMITS_READ_TIMEOUT_MS);
    }
    return null;
  }

  /** Running subagents of Codex session `id` (0 when none or not connected; T-273). */
  runningAgentCount(id: string): number {
    return this.map.get(id)?.runningAgentCount() ?? 0;
  }

  /** The sleep at Codex's limit began (T-232): every session whose turn failed on the limit waits for its reset. */
  sleepBegan(): void {
    for (const s of this.map.values()) s.sleepBegan();
  }

  /** The session ended (its pty exited) or is removed. */
  close(id: string): void {
    const s = this.map.get(id);
    this.map.delete(id);
    s?.close();
    dropHostFiles(id);
  }

  dispose(): void {
    for (const s of this.map.values()) s.close();
    this.map.clear();
    for (const r of this.readers.values()) r.close(true);
    this.readers.clear();
  }

  /**
   * The hub opens a chat channel (`createJournal`): for `codex:<id>` — the Codex chat of that session; null — not a
   * Codex channel (Claude Code's journal). An ended session (no app-server of its own) reads its thread through a
   * short-lived app-server of the server.
   */
  chatFor(o: JournalChatOptions, info: (id: string) => SessionInfo | undefined): JournalChat | null {
    if (!o.file.startsWith(CODEX_CHAT_PREFIX)) return null;
    const id = o.file.slice(CODEX_CHAT_PREFIX.length);
    const live = this.map.get(id);
    const thread = live?.thread ?? info(id)?.codex_thread ?? null;
    // the session's own app-server while it is connected (the session object may be replaced: looked up each time),
    // else a short-lived one of the server — the threads are on the disk, any app-server reads them
    const accountId = info(id)?.account_id;
    const source = {
      history: (t: string) => {
        const now = this.map.get(id);
        if (now?.rpc) return now.history(t);
        const key = accountId ?? '';
        let reader = this.readers.get(key);
        if (!reader) {
          const env = this.app.accountEnv?.(accountId);
          const extraArgs = env?.CODEX_HOME ? ['-c', 'cli_auth_credentials_store="file"'] : [];
          reader = new CodexServer({ log: (l) => this.app.log(l), version: this.app.version, env, extraArgs });
          this.readers.set(key, reader);
        }
        return readHistoryWithLegacyFallback((m, p) => reader.request(m, p), t, o.cwd);
      },
    };
    const chat = new CodexChat({ ...o, source, thread, ...(live?.model ? { model: live.model } : {}) });
    live?.bindChat(chat);
    return chat;
  }
}
