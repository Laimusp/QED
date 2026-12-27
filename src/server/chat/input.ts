/**
 * A message from the chat into Claude Code's own input (T-053, SPEC §«Сессии, обработчики, живое состояние» «Чат»): one bracketed paste
 * (`ESC[200~ … ESC[201~`), then after a pause Enter — checked live on 2.1.310 in T-049: one message with every line.
 * The pause grows with the text (Nimbalyst measured it on ConPTY): Claude Code takes a big paste in longer, and an
 * Enter that comes in the middle of it does not send. Messages to one session go one after another: the next one
 * waits until the previous one reached Claude Code. Esc goes at once, out of the queue; a paste is one write, so it
 * never splits one.
 *
 * Before the paste the input is cleared: Ctrl+K ×31 and Ctrl+U ×31 — a write of its own, twice (a draft of up to 31
 * lines, chips of earlier pastes), 30 ms after each. They do nothing to an empty input and do not stop a running turn;
 * without them the message would merge with a draft typed in the terminal. Measured on 2.1.310 (Esc Esc, Ctrl+L,
 * Ctrl+S, Ctrl+C do not clear it): a write of 64 bytes or more Claude Code takes for a paste («Removed 128 invisible
 * characters»), and keys in the same write as a paste are no keys at all — the text then lands on a second line and
 * Enter does not send it; two writes of 62 bytes that reach it together are one of 124 — hence the pause between them.
 *
 * After Enter the message has to show that it arrived within CONFIRM_MS: its UserPromptSubmit (Claude Code sends it on
 * Enter, a message put in its queue too) or its line in the journal (`delivered`). None → Enter once more — on an empty
 * input it does nothing — and a line in the server's journal. A slash command or a `!` command starts no turn, so no
 * word of it comes: it gets no second Enter. Claude Code 2.1.318 takes invisible characters out of the input on Enter
 * (T-189, read in its code); when marks of direction were among them, that Enter sends nothing — it shows the cleaned
 * text and waits for another Enter: the second Enter here sends it. Values a live check of Claude Code may change are
 * here only: the clearing, the line break inside a paste, the pauses, the wait for the word.
 *
 * Pictures (T-064): the paths of their files go as a paste of their own after the text (space between), and Claude
 * Code turns them into `[Image #N]` at the end of the input. Measured on 2.1.310: reading a 3.3 MB png takes it
 * ~150 ms; an Enter that comes meanwhile is lost (the message stays in the input whole), and the second Enter sends it.
 * Text and paths in one paste would split the text into lines at every « /» and « C:\»; the text goes first because a
 * paste that comes while a picture is being read lets an Enter through before the picture lands.
 *
 * Esc (T-079, T-099), read in 2.1.310 and checked live on it: while Claude works every Esc stops the turn at once, with
 * no double press; then Claude Code takes what waits in its queue and starts a turn with it (`dequeue` ~10 ms after the
 * note of the Esc), and the next Esc stops that turn too. An Esc before Claude answered puts the message back into the
 * input (when the input and the queue are empty). On the idle prompt two Esc within 800 ms clear the input (text in
 * it) or open the rewind of the conversation (empty) — the next message would land in that list and Enter would
 * rewind; the Esc that stopped the turn is not the first of such a pair. So an Esc within ESC_DOUBLE_MS of the last
 * one goes only once Claude Code began a turn after it — else it would reach the idle prompt.
 */
import { promptKey } from '../../shared/prompt.js';
import { ChatRefusal } from './asks.js';
import { stripAttachedFiles } from './uploads.js';

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';
/** A line break inside the paste: what xterm.js sends when text is pasted into a terminal (CRLF and LF → CR). */
export const PASTE_NEWLINE = '\r';
/** Keys that clear Claude Code's input: Ctrl+K ×31, then Ctrl+U ×31 — 62 bytes, a write of its own (64+ is a paste). */
export const CLEAR_INPUT = '\x0b'.repeat(31) + '\x15'.repeat(31);
/** How many such writes go before a paste: a draft of up to 31 lines. */
export const CLEAR_WRITES = 2;
/** The pause after each clearing write: two written in one go reach Claude Code as one write of 124 bytes. */
export const CLEAR_PAUSE_MS = 30;
export const ENTER = '\r';
export const ESC = '\x1b';
/** The pause between the paste and Enter: 400 ms (live check), +50 ms per KB, at most 1.5 s. */
export const ENTER_DELAY_MIN_MS = 400;
export const ENTER_DELAY_PER_KB_MS = 50;
export const ENTER_DELAY_MAX_MS = 1_500;
/** How long after Enter the word that the message arrived is waited for before Enter goes once more. */
export const CONFIRM_MS = 1_500;
/** Extra wait after the second Enter before firing the bounded delivery fallback (~2 s total after first Enter, T-390). */
export const DELIVERY_FALLBACK_EXTRA_MS = 500;
/** Outcome of Claude Code chat delivery confirmation (T-390). */
export type ChatDeliveryOutcome = 'confirmed' | 'fallback' | 'failed';
/** The pause between the paths of pictures and Enter: 400 ms (a 3.3 MB png is read in ~150 ms), +100 ms per MB, at most 3 s. */
export const IMAGE_DELAY_MIN_MS = 400;
export const IMAGE_DELAY_PER_MB_MS = 100;
export const IMAGE_DELAY_MAX_MS = 3_000;
/**
 * Within this long of the last Esc of a session the next one goes only after Claude Code began a turn (T-099): more than
 * its 800 ms of a double press on the idle prompt.
 */
export const ESC_DOUBLE_MS = 1_000;

/**
 * What became of an Esc: `sent` — written (`sending`: a message of the chat was on its way then — Claude Code's input
 * held it); `again` — another Esc of the session waits for a turn, this one is that one; `idle` — Claude stopped with
 * the last Esc and began no turn since, or the session stopped working meanwhile: nothing to stop, nothing written;
 * `dead` — the session has no live process.
 */
export type EscResult = { outcome: 'sent'; sending: boolean } | { outcome: 'again' | 'idle' | 'dead' };

/** The session takes no input: its process is not running (any more). */
export const SEND_NOT_LIVE = 'сессия не принимает сообщения: процесс агента не запущен или уже вышел';
/** A window of Claude Code is open in the terminal (`needs_input`): a paste and Enter would go into it. */
export const SEND_WINDOW_OPEN = 'Claude Code показывает окно в терминале — ответь там (кнопка «Терминал»)';

export function enterDelayMs(chars: number): number {
  return Math.min(ENTER_DELAY_MAX_MS, ENTER_DELAY_MIN_MS + Math.ceil(chars / 1024) * ENTER_DELAY_PER_KB_MS);
}

/** The pause after the paths of pictures of `bytes` together. */
export function imageDelayMs(bytes: number): number {
  return Math.min(IMAGE_DELAY_MAX_MS, IMAGE_DELAY_MIN_MS + Math.ceil(bytes / (1024 * 1024)) * IMAGE_DELAY_PER_MB_MS);
}

/** The files of the pictures of a message: their absolute paths and their bytes together. */
export interface Pictures {
  paths: readonly string[];
  bytes: number;
}
const NO_PICTURES: Pictures = { paths: [], bytes: 0 };

/**
 * The text as it goes inside the paste: the paste's own markers and control characters taken out (a text copied from a
 * terminal may carry them, and one `ESC[201~` would end the paste early and turn the rest into keys), line breaks as
 * the terminal sends them, no line break at the end.
 */
export function pasteText(text: string): string {
  return text
    .split(PASTE_START)
    .join('')
    .split(PASTE_END)
    .join('')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/[\r\n]+$/, '')
    .replace(/\r?\n/g, PASTE_NEWLINE);
}

/**
 * A message as the word of its arrival is compared: Claude Code's wrapper of a long paste (`<pasted_content id="…">`)
 * and the marks of pictures (`[Image #1]`) taken off, then as Claude Code keeps it (`promptKey`: without the invisible
 * characters it takes out, whitespace collapsed) — its prompt and its journal line carry the text so (T-189).
 */
export function messageKey(text: string): string {
  const cleaned = stripAttachedFiles(text.replace(/<\/?pasted_content\b[^>]*>/g, ' ').replace(/\[Image #\d+\]/g, ' '));
  return promptKey(cleaned);
}

/** A word of arrival is of this message: the same text, or (a long one) the same start. */
function sameMessage(heard: string, key: string): boolean {
  const k = messageKey(heard);
  return k === key || (key.length >= 100 && k.slice(0, 100) === key.slice(0, 100));
}

/** A slash command (`/model opus`) or a `!` command starts no turn: no word of its arrival comes. */
function startsNoTurn(text: string): boolean {
  return /^\s*[/!]/.test(text);
}

/**
 * The queue of messages per session over `write` (the pty manager's: false — the session has no live process).
 * `check` tells whether the session takes input right now (null — it does, else the refusal): asked before the
 * clearing, before the paste, before Enter and before a second Enter — a window that opened meanwhile gets no key.
 */
export class ChatInput {
  private readonly queues = new Map<string, Promise<void>>();
  /** the message of each session waiting for the word that it arrived */
  private readonly waiting = new Map<string, { key: string; heard(): void }>();
  /** when each session's last Esc went (ms) */
  private readonly escAt = new Map<string, number>();
  /** sessions whose Esc waits for Claude Code to begin a turn */
  private readonly escWaits = new Set<string>();

  constructor(
    private readonly write: (session: string, data: string) => boolean,
    private readonly delay: (chars: number) => number = enterDelayMs,
    private readonly log: (line: string) => void = () => {},
    private readonly imageDelay: (bytes: number) => number = imageDelayMs,
    private readonly now: () => number = () => Date.now(),
    private readonly confirmMs: number = CONFIRM_MS,
    private readonly fallbackExtraMs: number = DELIVERY_FALLBACK_EXTRA_MS,
  ) {}

  /**
   * Clears the input, pastes `text` (then the paths of `pictures`) and presses Enter once the messages before it
   * arrived. Settles when Enter is out; rejects with ChatRefusal (409) when the session takes no input. The wait for its
   * arrival goes on in the queue and reports `'confirmed'`, `'fallback'`, or `'failed'` to `onDelivery` once.
   */
  send(
    session: string,
    text: string,
    check: () => string | null,
    pictures: Pictures = NO_PICTURES,
    onTurn?: () => void,
    onDelivery?: (outcome: ChatDeliveryOutcome) => void,
  ): Promise<void> {
    const before = this.queues.get(session) ?? Promise.resolve();
    let entered!: () => void;
    const out = new Promise<void>((resolve) => (entered = resolve));
    // `onTurn` — its turn came (the messages before it arrived): what belongs to this message is set now (T-314)
    const run = before.then(() => {
      onTurn?.();
      return this.deliver(session, text, check, entered, pictures, onDelivery);
    });
    const tail = run.catch(() => undefined);
    this.queues.set(session, tail);
    void tail.then(() => {
      if (this.queues.get(session) === tail) this.queues.delete(session);
    });
    return Promise.race([out, run]);
  }

  /**
   * A message of `session` reached Claude Code: its UserPromptSubmit, or its line in the journal (a person's message or
   * one put in the queue). `text` — its prompt: another message's word does not count. Returns true when a waiting send matched.
   */
  delivered(session: string, text?: string): boolean {
    const w = this.waiting.get(session);
    if (!w || (text !== undefined && !sameMessage(text, w.key))) return false;
    this.waiting.delete(session);
    w.heard();
    return true;
  }

  /**
   * Esc: stops Claude's turn. Within ESC_DOUBLE_MS of the last Esc it waits, till that time is over, for `began(since,
   * until)` — Claude Code began a turn after the last Esc (took a message from its queue): then it goes, else nothing
   * goes (`idle`). `working` is asked right before the write: false — the session stopped working (`idle`).
   */
  async esc(session: string, began: (since: number, until: number) => Promise<boolean>, working: () => boolean = () => true): Promise<EscResult> {
    if (this.escWaits.has(session)) return { outcome: 'again' };
    const last = this.escAt.get(session);
    const now = this.now();
    if (last !== undefined && now - last >= 0 && now - last < ESC_DOUBLE_MS) {
      this.escWaits.add(session);
      let go = false;
      try {
        go = await began(last, last + ESC_DOUBLE_MS);
      } catch {
        go = false;
      } finally {
        this.escWaits.delete(session);
      }
      if (!go) return { outcome: 'idle' };
    }
    if (!working()) return { outcome: 'idle' };
    const sending = this.busy(session);
    if (!this.write(session, ESC)) return { outcome: 'dead' };
    const at = this.now();
    for (const [s, t] of this.escAt) if (at - t >= ESC_DOUBLE_MS) this.escAt.delete(s);
    this.escAt.set(session, at);
    return { outcome: 'sent', sending };
  }

  /**
   * Runs `fn` in the session's queue (the rewind of the chat, T-078): after the messages before it went, before those
   * sent meanwhile — keys of both never mix in the terminal.
   */
  exclusive<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const before = this.queues.get(session) ?? Promise.resolve();
    const run = before.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(session, tail);
    void tail.then(() => {
      if (this.queues.get(session) === tail) this.queues.delete(session);
    });
    return run;
  }

  /** Messages of `session` waiting, being sent or waiting for the word that they arrived (or a rewind running). */
  busy(session: string): boolean {
    return this.queues.has(session);
  }

  /**
   * The clearing (a pause after each write), the paste of the text and its pause, the paste of the pictures' paths and
   * theirs, Enter; then the wait for the word of arrival.
   */
  private async deliver(
    session: string,
    text: string,
    check: () => string | null,
    entered: () => void,
    pictures: Pictures,
    onDelivery?: (outcome: ChatDeliveryOutcome) => void,
  ): Promise<void> {
    let settled = false;
    const finishDelivery = (outcome: ChatDeliveryOutcome) => {
      if (settled) return;
      settled = true;
      onDelivery?.(outcome);
    };
    try {
      const body = pasteText(text);
      for (let i = 0; i < CLEAR_WRITES; i++) {
        this.ready(check);
        if (!this.write(session, CLEAR_INPUT)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await sleep(CLEAR_PAUSE_MS);
      }
      if (body || !pictures.paths.length) {
        this.ready(check);
        if (!this.write(session, `${PASTE_START}${body}${PASTE_END}`)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await sleep(this.delay(body.length));
      }
      if (pictures.paths.length) {
        this.ready(check);
        if (!this.write(session, `${PASTE_START}${pictures.paths.map(pasteText).join(' ')}${PASTE_END}`)) throw new ChatRefusal(409, SEND_NOT_LIVE);
        await sleep(this.imageDelay(pictures.bytes));
      }
      this.ready(check);
      if (!this.write(session, ENTER)) throw new ChatRefusal(409, SEND_NOT_LIVE);
      entered();
      if (startsNoTurn(body)) return;
      const key = messageKey(body.replace(/\r/g, '\n'));
      if (await this.heard(session, key, this.confirmMs)) {
        finishDelivery('confirmed');
        return;
      }
      // no word: the Enter did not take (the text stays in the input) — once more; nothing into a window or a dead process
      if (check() !== null) return;
      if (!this.write(session, ENTER)) return;
      this.log(`чат: сообщение не дошло до Claude Code за ${this.confirmMs / 1000} с после Enter — Enter нажат ещё раз`);
      if (onDelivery) {
        if (await this.heard(session, key, this.fallbackExtraMs)) {
          finishDelivery('confirmed');
          return;
        }
        if (check() === null) finishDelivery('fallback');
      }
    } finally {
      finishDelivery('failed');
    }
  }

  /** Waits `timeoutMs` for the word that the message arrived (`delivered`); false — none came. */
  private heard(session: string, key: string, timeoutMs = this.confirmMs): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const w = {
        key,
        heard: () => {
          clearTimeout(timer);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        if (this.waiting.get(session) === w) this.waiting.delete(session);
        resolve(false);
      }, timeoutMs);
      this.waiting.set(session, w);
    });
  }

  private ready(check: () => string | null): void {
    const refused = check();
    if (refused) throw new ChatRefusal(409, refused);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
