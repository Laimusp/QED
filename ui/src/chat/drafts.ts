/**
 * The drafts of the chat field (T-148, ui/design/draft-sync.md; SPEC §«HTTP/WS API» «Черновики поля чата»): what was
 * typed and not sent, by session, for the life of the page — and while the server's `draft_sync` is on (WS `drafts`),
 * the same text on every board. The field writes here on each change; the text goes to the server at most once per
 * DRAFT_SEND_MS while the person types, and at once when the page is hidden.
 *
 * Every board ends on the server's last text: another board's text comes into the field only while this board has
 * nothing of its own on the way — nothing typed since its last send, and every send acknowledged (`draft-ack`). A
 * `draft` that comes before the ack reached the server before this board's own text, so it is older and is skipped.
 * A connection that drops loses its acks: what was in flight goes again with the next connection's `drafts`, and wins
 * over the server's copy (it is what the person typed last here). A text longer than DRAFT_TEXT_MAX stays on its board
 * and is never overwritten from another one.
 */
import { DRAFT_TEXT_MAX, type ClientMessage, type ServerMessage } from '@shared/api';

/** While the person types, the draft goes at most this often. */
export const DRAFT_SEND_MS = 400;

export type DraftMessage = Extract<ServerMessage, { type: 'drafts' | 'draft' | 'draft-ack' }>;

export function isDraftMessage(msg: ServerMessage): msg is DraftMessage {
  return msg.type === 'drafts' || msg.type === 'draft' || msg.type === 'draft-ack';
}

export interface DraftTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: DraftTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class DraftSync {
  private readonly texts = new Map<string, string>();
  /** typed here since the last send */
  private readonly dirty = new Set<string>();
  /** sends whose `draft-ack` has not come yet */
  private readonly inflight = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly listeners = new Map<string, Set<(text: string) => void>>();
  private readonly forgetListeners = new Set<(session: string) => void>();
  /** T-321: sessions whose draft came from the server on this sync (snapshot or broadcast, including `''`) */
  private readonly remote = new Set<string>();
  /** T-321: true once a `drafts` snapshot arrived on the current connection */
  private hasSnapshot = false;
  private readonly syncSubs = new Set<() => void>();
  private syncVer = 0;
  private on = false;

  /** `send` — true when the message went (the connection is open). */
  constructor(
    private readonly send: (msg: ClientMessage) => boolean,
    private readonly timer: DraftTimers = realTimers,
  ) {}

  /** The server said the sync is on. */
  get enabled(): boolean {
    return this.on;
  }

  /** True once the server delivered a `drafts` snapshot on the current connection (T-321). */
  get synced(): boolean {
    return this.hasSnapshot;
  }

  /** True if the server sent a draft entry for `session` (even `''`) while sync is on (T-321). */
  hasRemote(session: string): boolean {
    return this.remote.has(session);
  }

  /** Subscribes to changes in sync readiness or remote-draft presence (`useSyncExternalStore`, T-321). */
  readonly subscribeSync = (fn: () => void): (() => void) => {
    this.syncSubs.add(fn);
    return () => this.syncSubs.delete(fn);
  };

  readonly syncVersion = (): number => this.syncVer;

  text(session: string): string {
    return this.texts.get(session) ?? '';
  }

  /** Text known to this tab, and edits the next connection must still send. */
  forReload(): { texts: [string, string][]; pending: string[] } {
    return { texts: [...this.texts], pending: [...new Set([...this.dirty, ...this.inflight.keys()])] };
  }

  restore(snapshot: ReturnType<DraftSync['forReload']>): void {
    for (const [id, text] of snapshot.texts) if (!this.texts.has(id)) this.texts.set(id, text);
    for (const id of snapshot.pending) this.dirty.add(id);
  }

  /** The field changed: typed, emptied by a send, a message put back. */
  edit(session: string, text: string): void {
    if (text) this.texts.set(session, text);
    else this.texts.delete(session);
    if (!this.on) return;
    this.dirty.add(session);
    if (!this.timers.has(session)) this.timers.set(session, this.timer.set(() => this.flush(session), DRAFT_SEND_MS));
  }

  /** The text of another board for the field of `session`; returns the unsubscribe. */
  listen(session: string, fn: (text: string) => void): () => void {
    let set = this.listeners.get(session);
    if (!set) this.listeners.set(session, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.listeners.get(session) === set) this.listeners.delete(session);
    };
  }

  receive(msg: DraftMessage): void {
    if (msg.type === 'drafts') this.snapshot(msg.on, msg.drafts);
    else if (msg.type === 'draft') {
      if (this.on && !this.busy(msg.session)) {
        const added = !this.remote.has(msg.session);
        this.remote.add(msg.session);
        this.apply(msg.session, msg.text);
        if (added) this.notifySync();
      }
    } else {
      const left = (this.inflight.get(msg.session) ?? 0) - 1;
      if (left > 0) this.inflight.set(msg.session, left);
      else this.inflight.delete(msg.session);
    }
  }

  /** The connection dropped: its acks never come — what was in flight counts as typed and goes with the next `drafts`. */
  disconnected(): void {
    for (const s of this.inflight.keys()) this.dirty.add(s);
    this.inflight.clear();
    this.clearTimers();
    if (this.hasSnapshot) {
      this.hasSnapshot = false;
      this.notifySync();
    }
  }

  /** The page is being hidden (a phone switching apps freezes it): what waits for its turn goes now. */
  flushAll(): void {
    for (const s of [...this.timers.keys()]) this.flush(s);
  }

  /** Called whenever a session is forgotten (`forget`): lets composer drop pictures and last-sent blobs. */
  onForget(fn: (session: string) => void): () => void {
    this.forgetListeners.add(fn);
    return () => {
      this.forgetListeners.delete(fn);
    };
  }

  /** The session is gone. */
  forget(session: string): void {
    this.texts.delete(session);
    this.dirty.delete(session);
    this.inflight.delete(session);
    this.remote.delete(session);
    const h = this.timers.get(session);
    if (h !== undefined) this.timer.clear(h);
    this.timers.delete(session);
    for (const fn of this.forgetListeners) fn(session);
  }

  /** On connect, and to every board when the setting is switched. */
  private snapshot(on: boolean, drafts: Record<string, string>): void {
    const was = this.on;
    this.on = on;
    this.hasSnapshot = true;
    if (!on) {
      this.remote.clear();
      this.dirty.clear();
      this.inflight.clear();
      this.clearTimers();
      this.notifySync();
      return;
    }
    this.remote.clear();
    for (const s of Object.keys(drafts)) this.remote.add(s);
    // a new connection or the sync just switched on: no ack of before comes any more
    for (const s of this.inflight.keys()) this.dirty.add(s);
    this.inflight.clear();
    for (const [s, text] of Object.entries(drafts)) if (!this.dirty.has(s)) this.apply(s, text);
    // switched on just now: this board's texts the server does not have go to the others
    if (!was) for (const s of this.texts.keys()) if (!(s in drafts)) this.dirty.add(s);
    for (const s of [...this.dirty]) this.flush(s);
    this.notifySync();
  }

  private flush(session: string): void {
    const h = this.timers.get(session);
    if (h !== undefined) this.timer.clear(h);
    this.timers.delete(session);
    if (!this.on || !this.dirty.has(session)) return;
    const text = this.text(session);
    // too long to share: stays dirty, so no other board's text replaces it
    if (text.length > DRAFT_TEXT_MAX) return;
    if (!this.send({ type: 'draft', session, text })) return;
    this.dirty.delete(session);
    this.inflight.set(session, (this.inflight.get(session) ?? 0) + 1);
  }

  private busy(session: string): boolean {
    return this.dirty.has(session) || this.inflight.has(session);
  }

  private apply(session: string, text: string): void {
    if (this.text(session) === text) return;
    if (text) this.texts.set(session, text);
    else this.texts.delete(session);
    for (const fn of this.listeners.get(session) ?? []) fn(text);
  }

  private clearTimers(): void {
    for (const h of this.timers.values()) this.timer.clear(h);
    this.timers.clear();
  }

  private notifySync(): void {
    this.syncVer++;
    for (const fn of this.syncSubs) fn();
  }
}
