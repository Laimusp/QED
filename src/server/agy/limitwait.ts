/**
 * The turns of a session on Antigravity at the sleep at its limit (T-252, the same order as Codex's, T-232 —
 * codex/session.ts): while the gate of Antigravity's limit holds (`AgyApp.sleepHold`, app.ts), no turn starts —
 *   - a message of the person waits as a queued row in the chat (its prompt hook ran when it was sent, as Claude Code's
 *     runs next to its gate) and goes once they wake, in its order;
 *   - the going on after a block of the Stop waits, with the block's words;
 *   - a turn that failed on the limit (`limitStopped`: the numbers are read at once, `AgyApp.limitHit`) goes on by itself
 *     once the limit is back: a turn without the person's message whose words tell the model why (AGY_LIMIT_BACK_NOTE).
 * The turn under way is never stopped: Esc would cut it on a half-done step, and agy ends a turn on the quota itself.
 * Esc with nothing under way calls off what waits (the messages go back into the field); a new conversation or a rewind
 * drops what would go on by itself.
 *
 * The session (agy/session.ts, T-250) owns the ACP: this class only decides when, and calls its host — `deliver` (the
 * prompt as the session built it), `goOn` (a prompt of QED's context alone: ACP has no inject and no turn without
 * input, the context goes as a block in front of the next `session/prompt`), `stopped` (the Stop of a turn that never
 * started). `run` keeps them in the session's own order of work.
 */
import { randomUUID } from 'node:crypto';
import type { ChatUserItem } from '../../shared/api.js';
import { extractAttachedFiles } from '../chat/uploads.js';

/** The model reads it before the turn that goes on after a turn failed on Antigravity's limit. */
export const AGY_LIMIT_BACK_NOTE = 'QED: лимит Antigravity снова есть. Прошлый ход прервался на лимите — продолжи работу с того места, где остановился.';
/** The id of the chat's row of a message held at Antigravity's limit. */
export const AGY_WAIT_ROW_PREFIX = 'agy-wait:';

/** What the waits need of the session. */
export interface AgyLimitWaitHost {
  /** the session's id (QED's, the pty's) */
  id: string;
  /**
   * The gate of Antigravity's limit (`AgyApp.sleepHold`): asleep — a place at it, `respond` is called once they wake
   * (the board says «спит до сброса лимита» on the session meanwhile); awake or no gate — null.
   */
  hold?(id: string, respond: () => void): { drop(): void } | null;
  /** the numbers read now, past the cache (`AgyApp.limitHit`) */
  hit?(): Promise<void>;
  /** a turn of the session runs now */
  active(): boolean;
  /** the chat's row of a held message (`ChatUserItem` with `queued`) */
  putRow(item: ChatUserItem): void;
  /** the row goes: delivered (`back` false) or called off — its text back into the field (`back` true) */
  dropRow(id: string, back: boolean): void;
  /** a held message goes as the session built it; `note` — QED's words the model reads first (null — none) */
  deliver(payload: unknown, note: string | null): Promise<void>;
  /** a turn without the person's message: `note` — the words the model reads (null — the session's own «продолжай») */
  goOn(note: string | null): Promise<void>;
  /** the Stop of a turn that never started (Esc called off the held messages): the session waits for the person again */
  stopped(): Promise<void>;
  /** the turn that failed on the limit goes on: «кончился лимит» → «Antigravity работает» */
  resumed(): void;
  /** in the session's own order of work (its queue of hooks and prompts); `'user'` = parked user messages, `'auto'` = limit/stop continuation */
  run(fn: () => Promise<unknown>, kind?: 'user' | 'auto'): void;
  /** delivery failed after waking (e.g. selected model unavailable): record a clear error note and restore waiting state (T-363) */
  onDeliverFailed?(why: string): void;
  /** limit sleep ended with a parked hidden system wake or after draining parked messages idle (T-391) */
  onWakeIdle?(): void;
  log(line: string): void;
}

interface Parked {
  payload: unknown;
  row: string;
}

interface Draining {
  row: string;
  started: boolean;
  cancelled: boolean;
}

export class AgyLimitWait {
  private wait: { drop(): void } | null = null;
  /** the last turn failed on the limit: it goes on by itself once they wake */
  private limitStop = false;
  /** the going on after a Stop's block waits; its words */
  private stopGoOn: { note: string | null } | null = null;
  /** a hidden QED system wake deferred into limit sleep: notifies `onWakeIdle` when limit wakes without setting `goOn` (T-391) */
  private systemWake = false;
  private parked: Parked[] = [];
  /** parked user messages handed to `host.run` after wake, tracked until delivery finishes or Esc cancels them (В15) */
  private draining: Draining[] = [];
  private closed = false;

  constructor(private readonly host: AgyLimitWaitHost) {}

  /** The session has its place at the gate: a new turn is not to start now. */
  get waiting(): boolean {
    return this.wait !== null;
  }

  /** Something goes by itself once they wake: a failed turn, a Stop's going on, a parked system wake, or a held/draining message. */
  get pending(): boolean {
    return this.limitStop || this.stopGoOn !== null || this.systemWake || this.hasParked;
  }

  /** Actively sleeping at the limit gate or holding/delivering queued user messages / Stop continuation (excludes bare `limitStop` when auto-sleep is off). */
  get held(): boolean {
    return this.wait !== null || this.stopGoOn !== null || this.hasParked;
  }

  /** Queued user messages waiting for the limit to reset or currently draining after wake (В15). */
  get hasParked(): boolean {
    return this.parked.length > 0 || this.draining.some((d) => !d.cancelled);
  }

  /**
   * Asleep at Antigravity's limit — the session takes its place at the gate (once); true — the turn is not to start now.
   * A turn under way takes the message in itself (a second `session/prompt` joins it): the caller asks only with none.
   */
  park(): boolean {
    if (this.closed) return false;
    if (this.wait) return true;
    const h = this.host.hold?.(this.host.id, () => this.woke()) ?? null;
    this.wait = h;
    return h !== null;
  }

  /**
   * A message of the person while asleep (after `park` and its prompt hook): a queued row in the chat, it goes once
   * they wake. false — they woke meanwhile: the caller sends it now.
   */
  holdMessage(text: string, payload: unknown, images = 0): boolean {
    if (!this.wait || this.closed) return false;
    const row = `${AGY_WAIT_ROW_PREFIX}${randomUUID()}`;
    this.parked.push({ payload, row });
    const extracted = extractAttachedFiles(text);
    const item: ChatUserItem = {
      kind: 'user',
      id: row,
      at: new Date().toISOString(),
      text: extracted.text,
      queued: true,
      ...(!extracted.files.length && extracted.text.trim().startsWith('/') ? { command: true } : {}),
      ...(images ? { images } : {}),
      ...(extracted.files.length ? { files: extracted.files } : {}),
    };
    this.host.putRow(item);
    return true;
  }

  /** The going on after a block of the Stop (`note` — its words): true — asleep, it waits for the reset. */
  parkGoOn(note: string | null): boolean {
    if (!this.park()) return false;
    this.stopGoOn = { note };
    return true;
  }

  /** Parks a hidden QED system wake at the limit gate without creating a user row or setting `goOn` (T-391). */
  parkSystemWake(): boolean {
    if (!this.park()) return false;
    this.systemWake = true;
    return true;
  }

  /**
   * The turn failed on Antigravity's limit: the numbers are read now; asleep on them — it goes on once the limit is
   * back. Not asleep (no window at the cap: a quota of a model of its own, the setting off) — it stays «кончился
   * лимит»: no reset to wait for.
   */
  async limitStopped(): Promise<void> {
    this.limitStop = true;
    await this.host.hit?.().catch(() => undefined);
    if (this.limitStop && !this.host.active()) this.park();
  }

  /** The gate fell asleep (app.ts): a turn that failed on the limit before waits for its reset. */
  sleepBegan(): void {
    if (this.closed || this.host.active() || this.wait || !this.limitStop) return;
    this.park();
  }

  /** A turn of its own started (the terminal's, ours): the one that failed on the limit does not go on by itself. */
  turnStarted(): void {
    this.limitStop = false;
    this.leaveIfIdle();
  }

  /** The conversation was rewound: the turn that failed on the limit may be gone with it — nothing goes on by itself. */
  rewound(): void {
    this.limitStop = false;
    this.stopGoOn = null;
    this.systemWake = false;
    this.leaveIfIdle();
  }

  /** Esc of the chat: cancels parked/draining messages; returns true when no active turn needed cancelling. */
  interrupt(): boolean {
    if (this.host.active()) {
      // A woken first message may already be running while a second parked message is still queued to drain: cancel the queued ones too (В15).
      const queued = this.draining.filter((d) => !d.started && !d.cancelled);
      for (const d of queued) {
        d.cancelled = true;
        this.host.dropRow(d.row, true);
      }
      this.draining = this.draining.filter((d) => !d.cancelled);
      return false;
    }
    if (!this.wait && !this.draining.some((d) => !d.cancelled)) return false;
    this.callOff(true);
    return true;
  }

  /** A new conversation: nothing of the old one goes on; held messages are dropped without going back. */
  reset(): void {
    this.callOff(false);
  }

  close(): void {
    this.closed = true;
    this.wait?.drop();
    this.wait = null;
    for (const d of this.draining) d.cancelled = true;
    this.draining = [];
  }

  /**
   * They woke (the reset, «Разбудить сейчас», the setting off): the held messages go in their order — the first one
   * with the note of the failed turn; none — a turn without input: the going on of the failed turn and of a Stop's block.
   */
  private woke(): void {
    this.wait = null;
    if (this.closed) return;
    const goOn = this.limitStop;
    const stop = this.stopGoOn;
    const wake = this.systemWake;
    const parked = this.parked;
    this.limitStop = false;
    this.stopGoOn = null;
    this.systemWake = false;
    this.parked = [];
    const note = [goOn ? AGY_LIMIT_BACK_NOTE : null, stop?.note ?? null].filter((x): x is string => !!x).join('\n\n') || null;
    if (parked.length) {
      parked.forEach((m, i) => {
        const entry: Draining = { row: m.row, started: false, cancelled: false };
        this.draining.push(entry);
        this.host.run(async () => {
          try {
            if (entry.cancelled || this.closed) return;
            entry.started = true;
            try {
              await this.host.deliver(m.payload, i === 0 ? note : null);
              this.host.dropRow(m.row, false);
            } catch (e: unknown) {
              const why = (e as Error).message;
              this.host.log(`сессия ${this.host.id}: сообщение после сна у лимита не отправлено: ${why}`);
              this.host.dropRow(m.row, true);
              this.host.onDeliverFailed?.(why);
            }
          } finally {
            const idx = this.draining.indexOf(entry);
            if (idx >= 0) this.draining.splice(idx, 1);
            if (this.draining.length === 0 && !this.closed && !this.host.active() && !this.wait) {
              this.host.onWakeIdle?.();
            }
          }
        }, 'user');
      });
      return;
    }
    if (!goOn && !stop) {
      if (wake) {
        this.host.run(async () => {
          if (!this.closed && !this.host.active() && !this.wait) this.host.onWakeIdle?.();
        }, 'auto');
      }
      return;
    }
    this.host.run(async () => {
      if (this.host.active()) return;
      if (goOn) this.host.resumed();
      await this.host.goOn(note).catch((e: unknown) => {
        const why = (e as Error).message;
        this.host.log(`сессия ${this.host.id}: ход после сна у лимита не начат: ${why}`);
        this.host.onDeliverFailed?.(why);
      });
    }, 'auto');
  }

  /** Nothing of the session waits for the limit any more: it leaves the gate (the board no longer says it sleeps). */
  private leaveIfIdle(): void {
    if (!this.wait || this.pending) return;
    this.wait.drop();
    this.wait = null;
  }

  /** Nothing waits any more: the held rows go — back into the field with Esc, and their turn ends as a stopped one. */
  private callOff(back: boolean): void {
    this.wait?.drop();
    this.wait = null;
    this.limitStop = false;
    this.stopGoOn = null;
    this.systemWake = false;
    const parked = this.parked;
    this.parked = [];
    const draining = this.draining.splice(0);
    let droppedDraining = 0;
    for (const d of draining) {
      d.cancelled = true;
      if (!d.started) {
        this.host.dropRow(d.row, back);
        droppedDraining++;
      }
    }
    for (const m of parked) this.host.dropRow(m.row, back);
    if (back && (parked.length || droppedDraining > 0)) this.host.run(() => this.host.stopped(), 'auto');
  }
}
