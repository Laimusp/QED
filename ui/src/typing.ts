/**
 * Typing straight into Claude Code's input on a touch screen (ui/design/phone.md §«Ввод на телефоне»): a tap on its input line or the
 * keyboard button under the terminal opens the keyboard on this hidden field. Typed into xterm.js, Android keyboards
 * double and lose letters (xtermjs/xterm.js#3600): xterm works the letters out of key and composition events. The
 * field leaves that to the browser and keeps only its own text: after each change it types the difference from what it
 * typed before — ⌫ for each character that went, then the new ones (`typedBytes`). Letters go at once, while the
 * keyboard still composes the word; a suggestion, a correction or a voice phrase rewritten on the fly turn into ⌫ and
 * letters. Claude Code's text right before its cursor is then the field's text: whatever else moves that cursor or
 * changes the input — a tap in the terminal, a key of the row, Enter — starts the field empty (`reset`).
 */
import { LINE_BREAK } from './lib/keys';
import { keySequence, typedBytes, type KeyModes, type TermKey } from './lib/mobile';

/** The page grew back by this much (px) at the same width while the field had the focus: the keyboard went away. */
const KEYBOARD_GONE_PX = 120;
/**
 * The page still settles this long after the focus came (or after its last change in that time): a keyboard that went
 * with the previous focus may give the page its height back only now — no one puts a keyboard away that fast.
 */
const KEYBOARD_SETTLE_MS = 600;

/** Keys of a hardware keyboard (a tablet) that go to Claude Code as they are: the field has no use for them. */
const KEYS: Record<string, TermKey> = {
  Escape: 'esc',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  PageUp: 'pgup',
  PageDown: 'pgdn',
};

export class DirectInput {
  readonly el: HTMLTextAreaElement;
  /** what the field has typed since it was last emptied: Claude Code's text right before its cursor */
  private sent = '';
  private readonly off: Array<() => void> = [];

  /**
   * `type` sends keystrokes to the session (false — they did not go: no connection, the session is over);
   * `modes` — the terminal modes the keys depend on.
   */
  constructor(
    host: HTMLElement,
    private readonly type: (data: string) => boolean,
    private readonly modes: () => KeyModes,
  ) {
    const el = document.createElement('textarea');
    el.className = 'term-direct';
    el.rows = 1;
    el.tabIndex = -1;
    el.autocomplete = 'off';
    el.setAttribute('autocapitalize', 'sentences');
    el.setAttribute('enterkeyhint', 'send');
    el.setAttribute('aria-label', 'Набор в строку терминала');
    host.appendChild(el);
    this.el = el;
    this.on('beforeinput', (ev) => {
      // Enter of an on-screen keyboard while it composes a word comes as a line break of the text, with no key event
      if (ev.inputType === 'insertLineBreak' || ev.inputType === 'insertParagraph') {
        ev.preventDefault();
        this.enter('\r', false);
      }
    });
    this.on('input', (ev) => {
      // the keyboard put its line break in all the same (not cancelable while composing): it is Enter, not text
      if (ev instanceof InputEvent && (ev.inputType === 'insertLineBreak' || ev.inputType === 'insertParagraph')) this.enter('\r', true);
      else this.sync();
    });
    this.on('compositionend', () => this.sync());
    this.on('keydown', (ev) => this.key(ev));
    // the focus went elsewhere (the keyboard button, «Текст», another tab): what comes next is not known here
    this.on('blur', () => this.reset());
    this.watchKeyboard();
  }

  /** The field has the focus: the on-screen keyboard types into it. */
  get focused(): boolean {
    return document.activeElement === this.el;
  }

  /** The keyboard opens on the field, empty: Claude Code's cursor may have just moved (a tap was a click there). */
  open(): void {
    this.reset();
    // a focused field whose keyboard was put away (Back) does not bring it back on focus(): leave it first
    if (this.focused) this.el.blur();
    this.el.focus({ preventScroll: true });
  }

  /** The field lets go of the focus: the on-screen keyboard goes. */
  close(): void {
    if (this.focused) this.el.blur();
  }

  /** Forget what was typed: the next letters go after Claude Code's cursor wherever it is now. */
  reset(): void {
    this.el.value = '';
    this.sent = '';
  }

  dispose(): void {
    for (const f of this.off) f();
    this.off.length = 0;
    this.el.remove();
  }

  /** Types the field's change since the last time. Not sent — `sent` stays: the next change carries this one too. */
  private sync(): void {
    const now = this.el.value;
    const data = typedBytes(this.sent, now);
    if (!data || this.type(data)) this.sent = now;
  }

  /** Enter (`\r`) or a line break of Claude Code's input (LF): what the field holds goes first, then the field empties. */
  private enter(seq: string, typedBreak: boolean): void {
    if (typedBreak) {
      const el = this.el;
      const at = el.selectionStart ?? el.value.length;
      if (at > 0 && el.value[at - 1] === '\n') el.value = el.value.slice(0, at - 1) + el.value.slice(at);
    }
    this.sync();
    if (this.type(seq)) this.reset();
  }

  private key(ev: KeyboardEvent): void {
    // the keyboard composes a word: its text comes as `input`
    if (ev.isComposing || ev.keyCode === 229) return;
    let seq: string | null = null;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      this.enter(ev.shiftKey || ev.ctrlKey ? LINE_BREAK : '\r', false);
      return;
    }
    if (ev.key === 'Backspace') {
      // the field erases its own text (`input` → ⌫); an empty one has nothing left: ⌫ goes on into Claude Code's text
      if (this.el.value) return;
      seq = '\x7f';
    } else if (ev.key === 'Tab') {
      seq = keySequence(ev.shiftKey ? 'shift-tab' : 'tab', this.modes());
    } else if (KEYS[ev.key]) {
      seq = keySequence(KEYS[ev.key], this.modes());
    } else if (ev.ctrlKey && !ev.altKey && !ev.metaKey && /^[a-z]$/i.test(ev.key) && ev.key.toLowerCase() !== 'v') {
      // Ctrl+C and the rest as control characters; Ctrl+V pastes into the field
      seq = String.fromCharCode(ev.key.toUpperCase().charCodeAt(0) - 64);
    }
    if (seq === null) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.sync();
    if (this.type(seq)) this.reset();
  }

  /**
   * Android puts the keyboard away (Back, the keyboard's own key) and leaves the focus in the field: the keyboard button
   * would show it open, and its next tap would only take the focus. Chrome gives the page the keyboard's height back
   * then (`interactive-widget=resizes-content`): the page grew by a keyboard at the same width — the field lets go. A
   * turn of the phone changes the width and is no keyboard; Safari keeps the page under its keyboard and takes the
   * focus away itself.
   */
  private watchKeyboard(): void {
    let low = 0;
    let width = 0;
    let since = 0;
    const start = (): void => {
      low = window.innerHeight;
      width = window.innerWidth;
      since = performance.now();
    };
    const resize = (): void => {
      if (!this.focused) return;
      if (window.innerWidth !== width || performance.now() - since < KEYBOARD_SETTLE_MS) return start();
      low = Math.min(low, window.innerHeight);
      if (window.innerHeight - low >= KEYBOARD_GONE_PX) this.el.blur();
    };
    this.on('focus', start);
    window.addEventListener('resize', resize);
    this.off.push(() => window.removeEventListener('resize', resize));
  }

  private on<K extends keyof HTMLElementEventMap>(type: K, fn: (ev: HTMLElementEventMap[K]) => void): void {
    this.el.addEventListener(type, fn);
    this.off.push(() => this.el.removeEventListener(type, fn));
  }
}
