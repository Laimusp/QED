/**
 * Phone and tablet (ui/design/phone.md): what the hidden field and the row of keys type into a terminal, how a finger
 * scrolls it and turns Claude Code's wheel, where Claude Code's input line is, when this board takes the pty's size,
 * the text of a terminal for copying. Pure functions — nothing here touches the DOM at import (the tests run in node).
 */

/** Touch screens: a finger is the program's mouse, the board's hidden field types (xtermjs/xterm.js#3600). */
export const TOUCH_QUERY = '(pointer: coarse)';
/**
 * The phone layout: the board's columns as tabs, the panel, the terminals and the windows take the whole screen. A
 * phone turned sideways too (wide, but a touch screen at most 500 high): the PC's layout leaves its terminal 6 rows.
 * The same query as in styles/mobile.css.
 */
export const PHONE_QUERY = '(max-width: 760px), (pointer: coarse) and (max-height: 500px)';

export function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

// ---------- the phone's board: one column at a time ----------------------------------------------------------------

/** The columns the phone's board shows one at a time, as tabs (ui/design/phone.md §«Вёрстка телефона»); «Отменённые» end the «Готово» tab. */
export const BOARD_TABS = ['backlog', 'doing', 'done'] as const;
export type BoardTab = (typeof BOARD_TABS)[number];
/** A phone opens on the work in progress: its sessions are what the person comes for. */
export const DEFAULT_BOARD_TAB: BoardTab = 'doing';

/** The tab the browser kept (`localStorage`); anything else — the default. */
export function parseBoardTab(raw: string | null | undefined): BoardTab {
  return BOARD_TABS.find((t) => t === raw) ?? DEFAULT_BOARD_TAB;
}

// ---------- keys of the row under the terminal ----------------------------------------------------------------------

export type TermKey = 'esc' | 'tab' | 'shift-tab' | 'up' | 'down' | 'left' | 'right' | 'pgup' | 'pgdn' | 'ctrl-c' | 'backspace' | 'enter';

/** The terminal modes a key depends on (`term.modes` of xterm.js). */
export interface KeyModes {
  /** DECCKM (`CSI ? 1 h`): arrows go as `ESC O A`, not `ESC [ A` */
  applicationCursorKeysMode: boolean;
}

const ARROW: Record<'up' | 'down' | 'right' | 'left', string> = { up: 'A', down: 'B', right: 'C', left: 'D' };

/** What a key of the row sends to the pty — the same bytes xterm.js sends for the key on a keyboard. */
export function keySequence(key: TermKey, modes: KeyModes): string {
  switch (key) {
    case 'esc':
      return '\x1b';
    case 'tab':
      return '\t';
    case 'shift-tab':
      return '\x1b[Z';
    case 'pgup':
      return '\x1b[5~';
    case 'pgdn':
      return '\x1b[6~';
    case 'ctrl-c':
      return '\x03';
    case 'backspace':
      return '\x7f';
    case 'enter':
      return '\r';
    default:
      return (modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + ARROW[key];
  }
}

/** Keys that repeat while held, as on a keyboard: erasing, moving and paging. */
export const REPEAT_KEYS: ReadonlySet<TermKey> = new Set<TermKey>(['backspace', 'up', 'down', 'left', 'right', 'pgup', 'pgdn']);
/** A held key starts repeating after this long… */
export const REPEAT_DELAY_MS = 400;
/** …then repeats this often. */
export const REPEAT_MS = 60;

// ---------- the hidden field types straight into Claude Code's input (typing.ts) ------------------------------------

/** Grapheme clusters: Claude Code's ⌫ erases one — a letter with its accent, an emoji with its skin tone. */
const graphemes: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function clusters(s: string): string[] {
  return graphemes ? Array.from(graphemes.segment(s), (g) => g.segment) : Array.from(s);
}

/**
 * What turns `before` (the text already typed into the program) into `after` (the field's text now): erase `erase`
 * characters before the cursor, then type `text`. The common start stays; characters are grapheme clusters.
 */
export function typedDiff(before: string, after: string): { erase: number; text: string } {
  if (before === after) return { erase: 0, text: '' };
  const a = clusters(before);
  const b = clusters(after);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return { erase: a.length - same, text: b.slice(same).join('') };
}

/** New text as the terminal must get it: line breaks as LF, no control characters — they would run as keys. */
export function typedText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

/** The bytes for a change of the field from `before` to `after`: ⌫ (DEL) per erased character, then the new text. */
export function typedBytes(before: string, after: string): string {
  const d = typedDiff(before, after);
  return '\x7f'.repeat(d.erase) + typedText(d.text);
}

// ---------- Claude Code's input line: a tap there opens the keyboard ------------------------------------------------

/**
 * A border of Claude Code's input: a line of `─` across the screen — the session's name may sit in it
 * (`──── T-043 Терминал… ─`) — or a rounded frame of older versions (`╭───╮`, `╰───╯`).
 */
export function isRule(line: string): boolean {
  return /^[─╭╰]──[\s\S]*[─╮╯]$/.test(line.trim());
}

/**
 * Is `row` in Claude Code's input — between the borders around the cursor's row? Claude Code keeps the terminal's
 * cursor in its input (seen 24.10: `❯ ` at the cursor, `─` rows above and below). Rows are absolute (history
 * included), `first`…`last` — the screen, `line(y)` — the text of row y. No border on either side on the screen
 * (another program, the input not shown) — only the cursor's own row counts.
 */
export function inInputLine(line: (y: number) => string, first: number, last: number, cursor: number, row: number): boolean {
  if (cursor < first || cursor > last || row < first || row > last || isRule(line(cursor))) return false;
  let top = -1;
  for (let y = cursor - 1; y >= first && top < 0; y--) if (isRule(line(y))) top = y;
  let bottom = -1;
  for (let y = cursor + 1; y <= last && bottom < 0; y++) if (isRule(line(y))) bottom = y;
  return top < 0 || bottom < 0 ? row === cursor : row > top && row < bottom;
}

// ---------- a finger turns Claude Code's wheel ----------------------------------------------------------------------

/** A wheel report: −1 — towards older lines (the wheel up), 1 — towards newer ones (down). */
export type WheelDir = -1 | 1;

/** Our last report this long ago or more: Claude Code saw a pause over its 500 ms, with room for the network. */
export const WHEEL_PAUSE_MS = 700;
/** At most this many rows in one message: the rest waits for the next move. */
export const WHEEL_MAX_ROWS = 60;

/**
 * The wheel reports, sent in one message, that scroll Claude Code by `rows` rows (positive — towards newer lines).
 * Claude Code turns a report into rows by time (its decay curve, 2.1.309–2.1.319): within 5 ms after a report of the
 * same direction — 1 row; after a turn or a pause over 500 ms — a turn's T = max(2, CLAUDE_CODE_SCROLL_SPEED) rows;
 * 5–80 ms after the last — it speeds up to 36 rows; 80–500 ms — up to 3. One report per finger move would race ahead
 * of the finger, and the network shifts the gaps between messages anyway; the reports of one message arrive together.
 * So a message holds two turns of T rows that cancel each other out, and a report per row — exactly `rows`, whatever
 * the gaps and whatever T. Every message leaves Claude Code turned towards newer lines, so the next one starts with a
 * turn towards older lines:
 * - older: a turn older, a report per row, a turn back newer;
 * - newer: a turn older, a turn newer, a report per row.
 * No turn goes towards the end of the conversation before the rows that lead away from it: a report that reaches the
 * end sticks Claude Code there and drops what the message had moved so far — a drag from the bottom jumped T + 1 rows,
 * and every change of direction overshot by T (T-208, checked on a live 2.1.319). The price is at the start of the
 * conversation: the turn older stops there, the turn back leaves T rows (Claude Code's banner) above the screen.
 * `last` = −1 (Claude Code turned older last, within the pause) — no message of this kind leaves it: a turn newer first.
 */
export function wheelReports(rows: number, last: WheelDir | 0, sinceLast: number): WheelDir[] {
  const n = Math.min(Math.trunc(Math.abs(rows)), WHEEL_MAX_ROWS);
  if (!n) return [];
  const dir: WheelDir = rows > 0 ? 1 : -1;
  const each: WheelDir[] = Array.from({ length: n }, () => dir);
  if (last === -1 && sinceLast < WHEEL_PAUSE_MS) return dir === 1 ? [1, ...each] : [1, -1, ...each];
  return dir === -1 ? [-1, ...each, 1] : [-1, 1, ...each];
}

// ---------- the pty's size: «who types, that one's size» ----------------------------------------------------------

export interface Size {
  cols: number;
  rows: number;
}

/**
 * The pty has one size for every board. This board must send its own before typing when its terminal has a usable
 * size and the pty — as far as the board knows (`SessionInfo.cols/rows`, or what it sent last) — has another one.
 */
export function needsClaim(own: Size, server: Size | null): boolean {
  if (own.cols < 2 || own.rows < 2) return false;
  return !server || server.cols !== own.cols || server.rows !== own.rows;
}

/**
 * Does this terminal send its size now? Only one that is open (it has fitted its box), and only when the person acts:
 * types (`force` — the size must be right before the keys), or its size changes / the board comes back while the
 * person is at it (`inUse`: the page visible and focused). Never in answer to the server — a `session` with another
 * board's size only updates `server`: two boards would pull the size back and forth.
 */
export function shouldClaim(o: { opened: boolean; force: boolean; inUse: boolean; own: Size; server: Size | null }): boolean {
  if (!o.opened || (!o.force && !o.inUse)) return false;
  return needsClaim(o.own, o.server);
}

/**
 * Does the terminal take the size its box fits (T-235)? Not under 2 rows or columns — a box squeezed to a sliver in
 * passing (a layout being redone, a dock dragged to its edge): xterm would cut the alternate screen of a full-screen
 * program down to the cursor's row, and the sliver never reaches the pty (`needsClaim`), so the program draws nothing
 * anew — back in its box, the terminal showed Codex's input line alone.
 */
export function fitsBox(dims: Size): boolean {
  return dims.cols >= 2 && dims.rows >= 2;
}

/**
 * The terminal took its own size and the pty did not follow it (the person is not at this board, T-235): xterm laid the
 * program's screen out anew — the alternate screen cut from above or padded below — and the program does not draw for
 * a size its pty does not have (Codex at its prompt draws nothing at all). `stale` — the screen on view is such a
 * layout; `refetch` — the terminal is back at the pty's size with it: the board asks the server for its screen again
 * (the mirror there holds it as the program drew it). The pty's size unknown — nothing to compare with: left as it was.
 */
export function afterOwnSize(o: { own: Size; server: Size | null; stale: boolean }): { stale: boolean; refetch: boolean } {
  if (!o.server) return { stale: o.stale, refetch: false };
  if (o.server.cols !== o.own.cols || o.server.rows !== o.own.rows) return { stale: true, refetch: false };
  return { stale: false, refetch: o.stale };
}

/** Focus reports xterm.js sends by itself (`CSI I` / `CSI O`, when the program asked for them): not typing. */
export function isFocusReport(data: string): boolean {
  return data === '\x1b[I' || data === '\x1b[O';
}

/**
 * How long after a key, a paste or a press in the terminal its data still counts as typed by the person — not an
 * answer xterm.js gives a program's query (cursor position, colours, device attributes), which must not take the size.
 */
export const TYPED_WINDOW_MS = 1000;

export function typedRecently(at: number, now: number): boolean {
  return now >= at && now - at < TYPED_WINDOW_MS;
}

/**
 * The server runs on Windows when its paths are `C:\…` or `\\host\…`: its terminals are ConPTY whatever device shows
 * them (xterm.js then keeps rows the pty repaints instead of pulling history into view on a taller size).
 */
export function isWindowsPath(p: string | null | undefined): boolean {
  return !!p && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

// ---------- the text of a terminal («Текст») ----------------------------------------------------------------------

export interface BufferLineLike {
  readonly isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
}
export interface BufferLike {
  readonly length: number;
  getLine(y: number): BufferLineLike | undefined;
}

/** How much of the history the «Текст» window shows. */
export const TEXT_LINES = 500;

/**
 * The last `max` lines of a terminal buffer as text: a row the terminal wrapped joins the line it continues (copying
 * gives the line as the program printed it), the empty screen below the last line goes.
 */
export function bufferText(buf: BufferLike, max = TEXT_LINES): string {
  const lines: string[] = [];
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    if (!line) continue;
    // a row the next one continues keeps its trailing spaces: they are inside the line
    const s = line.translateToString(!buf.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += s;
    else lines.push(s);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.slice(-max).join('\n');
}

// ---------- a finger scrolls --------------------------------------------------------------------------------------

/** A finger that moved less than this (px) before lifting taps; further — it drags. */
export const TAP_SLOP = 10;
/** A finger held longer than this (ms) taps nothing. */
export const TAP_MAX_MS = 500;

/** The speed is measured over the last this many ms of the move. */
const VELOCITY_WINDOW_MS = 100;
/** A finger that stood still this long before lifting throws nothing. */
const STOP_MS = 80;
/** A slower release (px/ms) does not fling. */
export const FLING_MIN = 0.3;
/** Each 16 ms of a fling keeps this share of the speed. */
const FRICTION = 0.95;
/** A fling stops below this speed, px/ms. */
const FLING_STOP = 0.02;

/**
 * Finger → rows: of the terminal's history or of Claude Code's wheel, both go by whole rows. The distance moved is
 * counted in pixels and handed out in rows, the remainder waits for the next move. Positive rows — towards newer lines
 * (the finger went up). After the finger lifts fast, the rows keep coming and slow down (`fling`, one call a frame).
 */
export class TouchScroller {
  private y = 0;
  private rest = 0;
  private samples: Array<{ y: number; t: number }> = [];

  start(y: number, t: number): void {
    this.y = y;
    this.rest = 0;
    this.samples = [{ y, t }];
  }

  /** Rows to scroll for a move of the finger to `y`; `cell` — the height of a row, px. */
  move(y: number, t: number, cell: number): number {
    this.rest += this.y - y;
    this.y = y;
    this.samples.push({ y, t });
    while (this.samples.length > 2 && t - this.samples[0].t > VELOCITY_WINDOW_MS) this.samples.shift();
    return this.take(cell);
  }

  /** Speed at release, px/ms (positive — towards newer lines); 0 when the finger stopped before lifting. */
  release(t: number): number {
    const s = this.samples;
    if (s.length < 2) return 0;
    const first = s[0];
    const last = s[s.length - 1];
    if (t - last.t > STOP_MS) return 0;
    const dt = last.t - first.t;
    return dt > 0 ? (first.y - last.y) / dt : 0;
  }

  /** One frame of a fling at speed `v` px/ms over `dt` ms: the rows to scroll and the slowed speed (0 — it stopped). */
  fling(v: number, dt: number, cell: number): { rows: number; v: number } {
    this.rest += v * dt;
    const next = v * Math.pow(FRICTION, dt / 16);
    return { rows: this.take(cell), v: Math.abs(next) < FLING_STOP ? 0 : next };
  }

  private take(cell: number): number {
    if (!(cell > 0)) return 0;
    const n = Math.trunc(this.rest / cell);
    this.rest -= n * cell;
    return n;
  }
}
