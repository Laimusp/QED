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
import { DRAFT_PASTES_CHARS_MAX, DRAFT_TEXT_MAX, type ClientMessage, type DraftPaste, type ServerMessage } from '@shared/api';
import { pruneOrphanPastes, reconcileRemoteDraft } from './pastes';

const EMPTY_PASTES: DraftPaste[] = [];

function samePastes(a: readonly DraftPaste[], b: readonly DraftPaste[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.index !== y.index || x.token !== y.token || x.name !== y.name || x.text !== y.text) return false;
  }
  return true;
}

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
  /** pasted TXT attachments kept alongside each session's draft text (T-406) */
  private readonly pastesMap = new Map<string, DraftPaste[]>();
  /** typed here since the last send */
  private readonly dirty = new Set<string>();
  /** sends whose `draft-ack` has not come yet */
  private readonly inflight = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly listeners = new Map<string, Set<(text: string, pastes: DraftPaste[]) => void>>();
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

  pastes(session: string): DraftPaste[] {
    return this.pastesMap.get(session) ?? EMPTY_PASTES;
  }

  /** True if any session (optionally limited to `live`) holds pastes too large to serialize into `sessionStorage`. */
  hasLargePastes(live?: ReadonlySet<string>): boolean {
    for (const [id, list] of this.pastesMap) {
      if (live && !live.has(id)) continue;
      const chars = list.reduce((n, p) => n + p.text.length, 0);
      if (chars > DRAFT_PASTES_CHARS_MAX) return true;
    }
    return false;
  }

  /** Text and pastes known to this tab, and edits the next connection must still send. */
  forReload(): { texts: [string, string][]; pastes?: [string, DraftPaste[]][]; pending: string[] } {
    const savedPastes: [string, DraftPaste[]][] = [];
    for (const [id, list] of this.pastesMap) {
      if (!list.length) continue;
      const chars = list.reduce((n, p) => n + p.text.length, 0);
      if (chars <= DRAFT_PASTES_CHARS_MAX) savedPastes.push([id, list.map((p) => ({ ...p }))]);
    }
    return {
      texts: [...this.texts],
      ...(savedPastes.length ? { pastes: savedPastes } : {}),
      pending: [...new Set([...this.dirty, ...this.inflight.keys()])],
    };
  }

  restore(snapshot: ReturnType<DraftSync['forReload']>): void {
    for (const [id, text] of snapshot.texts) if (!this.texts.has(id)) this.texts.set(id, text);
    if (Array.isArray(snapshot.pastes)) {
      for (const [id, list] of snapshot.pastes) {
        if (!this.pastesMap.has(id) && Array.isArray(list) && list.length) {
          const kept = pruneOrphanPastes(this.text(id), list).kept;
          if (kept.length) this.pastesMap.set(id, kept);
        }
      }
    }
    for (const id of snapshot.pending) this.dirty.add(id);
  }

  /** The field changed: typed, emptied by a send, a paste added/removed, a message put back. */
  edit(session: string, text: string, pastes?: readonly DraftPaste[]): void {
    if (text) this.texts.set(session, text);
    else this.texts.delete(session);
    const nextPastes = pastes !== undefined ? pruneOrphanPastes(text, pastes).kept : pruneOrphanPastes(text, this.pastes(session)).kept;
    if (nextPastes.length) this.pastesMap.set(session, nextPastes);
    else this.pastesMap.delete(session);
    if (!this.on) return;
    this.dirty.add(session);
    if (!this.timers.has(session)) this.timers.set(session, this.timer.set(() => this.flush(session), DRAFT_SEND_MS));
  }

  /** The text (and pasted attachments) of another board for the field of `session`; returns the unsubscribe. */
  listen(session: string, fn: (text: string, pastes: DraftPaste[]) => void): () => void {
    let set = this.listeners.get(session);
    if (!set) this.listeners.set(session, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.listeners.get(session) === set) this.listeners.delete(session);
    };
  }

  receive(msg: DraftMessage): void {
    if (msg.type === 'drafts') this.snapshot(msg.on, msg.drafts, msg.draftPastes);
    else if (msg.type === 'draft') {
      if (this.on && !this.busy(msg.session)) {
        const added = !this.remote.has(msg.session);
        this.remote.add(msg.session);
        this.apply(msg.session, msg.text, msg.pastes);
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
    this.pastesMap.delete(session);
    this.dirty.delete(session);
    this.inflight.delete(session);
    this.remote.delete(session);
    const h = this.timers.get(session);
    if (h !== undefined) this.timer.clear(h);
    this.timers.delete(session);
    for (const fn of this.forgetListeners) fn(session);
  }

  /** On connect, and to every board when the setting is switched. */
  private snapshot(on: boolean, drafts: Record<string, string>, draftPastes?: Record<string, DraftPaste[]>): void {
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
    for (const [s, text] of Object.entries(drafts)) {
      if (!this.dirty.has(s)) this.apply(s, text, draftPastes ? (draftPastes[s] ?? []) : undefined);
    }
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
    const pastes = this.pastes(session);
    const totalChars = text.length + pastes.reduce((n, p) => n + p.text.length, 0);
    // too long to share: stays dirty, so no other board's text replaces it
    if (text.length > DRAFT_TEXT_MAX || totalChars > DRAFT_PASTES_CHARS_MAX) return;
    const msg: ClientMessage = pastes.length ? { type: 'draft', session, text, pastes } : { type: 'draft', session, text };
    if (!this.send(msg)) return;
    this.dirty.delete(session);
    this.inflight.set(session, (this.inflight.get(session) ?? 0) + 1);
  }

  private busy(session: string): boolean {
    return this.dirty.has(session) || this.inflight.has(session);
  }

  private apply(session: string, text: string, remotePastes?: readonly DraftPaste[]): void {
    const curPastes = this.pastes(session);
    const nextPastes = reconcileRemoteDraft(text, remotePastes, curPastes);
    if (this.text(session) === text && samePastes(curPastes, nextPastes)) return;
    if (text) this.texts.set(session, text);
    else this.texts.delete(session);
    if (nextPastes.length) this.pastesMap.set(session, nextPastes);
    else this.pastesMap.delete(session);
    for (const fn of this.listeners.get(session) ?? []) fn(text, nextPastes);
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
