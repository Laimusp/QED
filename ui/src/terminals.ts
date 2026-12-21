/**
 * Terminal manager: one xterm instance per session, living outside React.
 * Hosts are children of the dock body (`setRoot`); inactive hosts are display:none so buffers survive tab switches.
 * Bytes in (term / term-scrollback) → term.write(Uint8Array); keystrokes out → WS input; fit → WS resize.
 * GPU renderer (WebGL) with the DOM renderer as fallback: a lost GPU context switches at once (the addon itself would
 * keep the picture frozen up to 3 s), WebGL is retried later; a closed terminal frees its context right away.
 * The pty has one size for every board (a phone, the PC): the board that types takes it (`claim`, ui/design/phone.md).
 * Touch screens: a finger is the program's mouse — a tap clicks, a drag turns the wheel; a tap on Claude Code's input
 * line (or the keyboard button under the terminal) opens the keyboard on a hidden field that types into it (typing.ts).
 * While Claude Code shows agents under its input, the pty gets more rows than the box shows and the box shows the
 * bottom of the screen — the agents panel fits (`lib/tall.ts`, ui/design/agents.md).
 */
import { FitAddon } from '@xterm/addon-fit';
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type IDisposable, type IModes, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ws } from './api';
import { report } from './diag';
import { writeInPieces } from './lib/pieces';
import { kChars, note } from './lib/trail';
import { appWindowKey, isAppWindow } from './lib/appwindow';
import { LINE_BREAK, isLineBreakKey } from './lib/keys';
import {
  FLING_MIN,
  TAP_MAX_MS,
  TAP_SLOP,
  TEXT_LINES,
  TOUCH_QUERY,
  TouchScroller,
  WHEEL_MAX_ROWS,
  afterOwnSize,
  bufferText,
  fitsBox,
  inInputLine,
  isFocusReport,
  matches,
  shouldClaim,
  typedRecently,
  wheelReports,
  type Size,
  type WheelDir,
} from './lib/mobile';
import { inputFrameShown, tallRows } from './lib/tall';
import { DirectInput } from './typing';

interface Entry {
  id: string;
  term: Terminal;
  fit: FitAddon;
  host: HTMLDivElement;
  /** the box xterm opens in (`.term-clip`): FitAddon measures it, and it cuts the top of a taller screen (`cut`) */
  clip: HTMLDivElement;
  opened: boolean;
  /** intent: keep attached across reconnects */
  attached: boolean;
  disposers: IDisposable[];
  /** the terminal's own size (what it fits) */
  cols: number;
  rows: number;
  /** the pty's size as far as this board knows: what the server reported (`session` / `state`) or what it sent last */
  server: Size | null;
  /** when this board last sent the pty its size (performance.now): the program draws anew for it (`tap`) */
  claimedAt: number;
  /** touch screen: a finger is the mouse (setupTouch); xterm takes no keys and no focus, the hidden field types */
  touch: boolean;
  /** touch screen: the hidden field that types straight into Claude Code's input (typing.ts) */
  direct: DirectInput | null;
  /** a tap or a move of the finger is being reported: xterm's reports of it gather here and go as one message */
  batch: string[] | null;
  /** the program shows the terminal's cursor (DECTCEM): Claude Code keeps it in its input */
  cursorShown: boolean;
  /** the last wheel report sent (0 — none yet) and when (performance.now): `wheelReports` doses by them */
  wheelDir: WheelDir | 0;
  wheelAt: number;
  /** when the person last pressed a key, pasted or pressed the mouse in this terminal (performance.now) */
  typedAt: number;
  /** the GPU renderer and its canvas while they work; null → xterm's DOM renderer */
  gl: WebglAddon | null;
  glCanvas: HTMLCanvasElement | null;
  /** true when creating/loading WebglAddon threw (environment has no WebGL2) */
  glUnavailable: boolean;
  /** GPU contexts this terminal lost: WebGL is retried {@link WEBGL_RETRIES} times, then the DOM renderer stays */
  glLosses: number;
  glRetry: ReturnType<typeof setTimeout> | null;
  /** a snapshot is being parsed: answers xterm gives to queries in it must not reach Claude as typed input */
  replaying: boolean;
  /** rows of Claude Code's agents panel, as the server tells them (`SessionInfo.agent_rows`); 0 — none */
  agents: number;
  /** Claude Code's input is at the bottom of the screen — no dialog in its place, no list over it (`inputFrameShown`) */
  frame: boolean;
  /** looks in a row that saw the screen otherwise than `frame`: it must stay so (a redraw shows another picture a moment) */
  frameFlips: number;
  /** the next look at the screen for the frame, after output (`lookForFrame`) */
  frameTimer: ReturnType<typeof setTimeout> | null;
  /** rows of the terminal above the box: the top of a taller screen it does not show (0 — the whole screen on view) */
  cut: number;
  /** the terminal changes size for the agents panel (`fitNow`): a pty that held its size follows it at once */
  switching: boolean;
  /**
   * the screen on view is xterm's own layout of the program's screen for a size the pty did not take (`afterOwnSize`,
   * T-235): back at the pty's size, the server's snapshot replaces it
   */
  stale: boolean;
  /** dedicated host container outside the dock (e.g. `<LiveAgentLayer>` «Терминал», T-302) */
  mountRoot?: HTMLElement | null;
  mountRo?: ResizeObserver | null;
}

const WEBGL_RETRIES = 3;
const WEBGL_RETRY_MS = 30_000;
/** A tap this soon after the pty took this terminal's size clicks nothing: the screen may still be the old one. */
const REDRAW_MS = 400;
/** While Claude Code shows agents, the screen is looked at for its input frame this long after output, at most. */
const FRAME_LOOK_MS = 200;
/**
 * Looks in a row that must see the input come or go before the pty changes for it: a redraw after a resize shows the
 * old picture or an empty screen for up to 23 ms (measured), and a look may fall on it.
 */
const FRAME_LOOKS = 2;

/**
 * Cascadia Mono: installed on the PC; Android and the Mac take the web font of tokens.css («Cascadia Mono Web»).
 * Never «Courier New»: Android draws it as the thin Cutive Mono with no Cyrillic (ui/design/phone.md §«Терминал на сенсорном экране»).
 */
const FONT = '"Cascadia Mono", "Cascadia Mono Web", "JetBrains Mono", Consolas, monospace';
/** How long a terminal waits for the web font before it opens with what there is. */
const FONT_WAIT_MS = 3000;

/**
 * xterm measures the cell and draws its glyphs (the GPU atlas) with the font it finds at `open` and never looks again:
 * a terminal opens once the web font is in, or after FONT_WAIT_MS — the font that comes later is then applied to the
 * open terminals (`fontArrived`). The PC loads it too (from itself): its installed Cascadia Mono goes first anyway.
 */
let fontOpen = typeof document === 'undefined' || !document.fonts;
const fontReady: Promise<void> = fontOpen
  ? Promise.resolve()
  : new Promise<void>((resolve) => {
      const open = (): void => {
        fontOpen = true;
        resolve();
      };
      const timer = setTimeout(open, FONT_WAIT_MS);
      document.fonts.load('14px "Cascadia Mono Web"', 'Aa Яя').then(
        () => {
          clearTimeout(timer);
          if (fontOpen) terminals.fontArrived();
          open();
        },
        () => {
          clearTimeout(timer);
          open();
        },
      );
    });

function cssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Theme from tokens.css (--term-*), read at terminal creation. */
export function readTheme(): ITheme {
  return {
    background: cssVar('--term-bg', '#161513'),
    foreground: cssVar('--term-fg', '#d8d4cf'),
    cursor: cssVar('--term-cursor', '#ededed'),
    cursorAccent: cssVar('--term-bg', '#161513'),
    selectionBackground: cssVar('--term-selection', 'rgba(88,166,255,0.28)'),
    black: cssVar('--term-black', '#22201e'),
    red: cssVar('--term-red', '#f47067'),
    green: cssVar('--term-green', '#57ab5a'),
    yellow: cssVar('--term-yellow', '#c69026'),
    blue: cssVar('--term-blue', '#539bf5'),
    magenta: cssVar('--term-magenta', '#b083f0'),
    cyan: cssVar('--term-cyan', '#39c5cf'),
    white: cssVar('--term-white', '#909399'),
    brightBlack: cssVar('--term-bright-black', '#636e7b'),
    brightRed: cssVar('--term-bright-red', '#ff938a'),
    brightGreen: cssVar('--term-bright-green', '#6bc46d'),
    brightYellow: cssVar('--term-bright-yellow', '#daaa3f'),
    brightBlue: cssVar('--term-bright-blue', '#6cb6ff'),
    brightMagenta: cssVar('--term-bright-magenta', '#dcbdfb'),
    brightCyan: cssVar('--term-bright-cyan', '#56d4dd'),
    brightWhite: cssVar('--term-bright-white', '#ededed'),
  };
}

const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);

/** The person is at this board right now: its page is visible and has the focus. */
function inUse(): boolean {
  return typeof document === 'undefined' || (document.visibilityState === 'visible' && document.hasFocus());
}

export interface TerminalEvents {
  /** user focused/interacted with a terminal (used to clear attention) */
  onActivity?: (id: string) => void;
  /** false — the session is over: its terminal sends nothing (keys, focus reports), there is nobody to read them */
  canInput?: (id: string) => boolean;
  /**
   * The session's pty is ConPTY: the server runs on Windows (boot.ts reads it from the session's folder). Undefined —
   * not known: this browser's own system decides, as before. A phone or a Mac showing the PC's session needs true.
   */
  conpty?: (id: string) => boolean | undefined;
  /** rows of the session's agents panel the board knows of (`SessionInfo.agent_rows`): for a terminal opened later */
  agents?: (id: string) => number | undefined;
}

class TerminalManager {
  private root: HTMLElement | null = null;
  private entries = new Map<string, Entry>();
  private active: string | null = null;
  private fitTimer: ReturnType<typeof setTimeout> | null = null;
  private ro: ResizeObserver | null = null;
  events: TerminalEvents = {};

  /** Called from the dock body ref. Re-parents all hosts into the new root. */
  setRoot(el: HTMLElement | null): void {
    if (el === this.root) return;
    this.ro?.disconnect();
    this.ro = null;
    this.root = el;
    if (!el) {
      for (const e of this.entries.values()) this.releaseWebgl(e);
      return;
    }
    for (const e of this.entries.values()) {
      if (!e.mountRoot) el.appendChild(e.host);
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.scheduleFit());
      this.ro.observe(el);
    }
    this.show(this.active);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** For the stall journal (diag.ts, T-208): terminals made, drawn (opened) and drawn by WebGL. */
  stats(): { made: number; opened: number; gl: number } {
    let opened = 0;
    let gl = 0;
    for (const e of this.entries.values()) {
      if (e.opened) opened++;
      if (e.gl) gl++;
    }
    return { made: this.entries.size, opened, gl };
  }

  ids(): string[] {
    return [...this.entries.keys()];
  }

  /** The size the terminal shows (a new session starts at it): without the rows cut off for the agents panel. */
  dims(id: string | null): { cols: number; rows: number } | null {
    const e = id ? this.entries.get(id) : null;
    return e ? { cols: e.cols, rows: e.rows - e.cut } : null;
  }

  /** Creates the terminal (if needed) and attaches to the session stream. */
  open(id: string): void {
    let e = this.entries.get(id);
    if (!e) {
      e = this.create(id);
      this.entries.set(id, e);
      this.root?.appendChild(e.host);
    }
    if (!e.attached) {
      e.attached = true;
      ws.send({ type: 'attach', session: id });
    }
  }

  /** Shows one host (display) and hides the rest; opens xterm lazily on first show and frees WebGL on hidden tabs. */
  show(id: string | null): void {
    this.active = id;
    for (const [k, e] of this.entries) {
      if (e.mountRoot) continue;
      const visible = k === id;
      e.host.style.display = visible ? 'block' : 'none';
      if (!visible) this.releaseWebgl(e);
    }
    const e = id ? this.entries.get(id) : null;
    if (!e || e.mountRoot || !this.root) return;
    this.reveal(e);
  }

  /** Mounts a session's terminal into a dedicated container (e.g. `<LiveAgentLayer>` «Терминал», T-302) and attaches to its pty. */
  mount(id: string, container: HTMLElement): void {
    this.open(id);
    const e = this.entries.get(id);
    if (!e) return;
    e.mountRo?.disconnect();
    e.mountRo = null;
    e.mountRoot = container;
    container.appendChild(e.host);
    e.host.style.display = 'block';
    if (typeof ResizeObserver !== 'undefined') {
      e.mountRo = new ResizeObserver(() => this.reveal(e));
      e.mountRo.observe(container);
    }
    this.reveal(e);
  }

  /** Unmounts and closes a terminal previously attached to a dedicated container via {@link mount}. */
  unmount(id: string, container?: HTMLElement): void {
    const e = this.entries.get(id);
    if (!e) return;
    if (container && e.mountRoot !== container) return;
    this.close(id);
  }

  private reveal(e: Entry): void {
    if (!e.opened) {
      if (e.host.offsetWidth === 0) return; // dock collapsed: open when it becomes visible (ResizeObserver → fit → show)
      if (!fontOpen) {
        // the web font first: xterm takes the cell and the glyphs from the font it finds at open
        void fontReady.then(() => {
          if (e.mountRoot) this.reveal(e);
          else this.show(this.active);
        });
        return;
      }
      e.term.open(e.clip);
      e.opened = true;
      if (e.touch) this.setupTouch(e);
    }
    if (e.host.offsetWidth > 0 && !e.gl && !e.glUnavailable && e.glLosses <= WEBGL_RETRIES) this.tryWebgl(e);
    this.fitNow(e);
    // a touch screen types through the hidden field: the focus stays where it is (and the on-screen keyboard with it)
    if (!e.touch) e.term.focus();
  }

  focusActive(): void {
    const e = this.active ? this.entries.get(this.active) : null;
    if (e && !e.touch) e.term.focus();
  }

  /**
   * The keyboard button under the terminal: the on-screen keyboard opens on the session's hidden field (typing.ts), the
   * letters go after Claude Code's cursor wherever it is. false — the session has no open terminal on a touch screen.
   */
  openKeyboard(id: string): boolean {
    const d = this.entries.get(id)?.direct;
    if (!d) return false;
    d.open();
    return true;
  }

  /** The keyboard button again: the hidden field lets go of the focus, and the on-screen keyboard goes. */
  closeKeyboard(id: string): void {
    this.entries.get(id)?.direct?.close();
  }

  /** The on-screen keyboard types into the session's hidden field: it has the focus. */
  typing(id: string): boolean {
    return this.entries.get(id)?.direct?.focused ?? false;
  }

  /**
   * Sends keystrokes to the session's pty as if typed (UI buttons, the phone's keys → terminal): the pty takes this
   * terminal's size first, and the terminal comes back to its last line from the history (xterm does so only for keys
   * typed into it). false when the WS is down.
   */
  input(id: string, data: string): boolean {
    const e = this.entries.get(id);
    if (e) {
      this.claim(e, true);
      e.term.scrollToBottom();
      // typed past the hidden field: Claude Code's text before its cursor is no longer the field's own
      e.direct?.reset();
    }
    return ws.send({ type: 'input', session: id, data });
  }

  /** The web font came after the terminals opened without it: they measure the cell and draw their glyphs anew. */
  fontArrived(): void {
    for (const e of this.entries.values()) {
      if (!e.opened) continue;
      // xterm measures again only when the option changes: the same list, written another way
      e.term.options.fontFamily = e.term.options.fontFamily === FONT ? `${FONT}, monospace` : FONT;
    }
    this.scheduleFit();
  }

  /** The terminal modes of the session (bracketed paste, application cursor keys); null — no terminal. */
  modes(id: string): IModes | null {
    return this.entries.get(id)?.term.modes ?? null;
  }

  /** The last `max` lines of the session's screen and history as text (the «Текст» window). */
  text(id: string, max = TEXT_LINES): string {
    const e = this.entries.get(id);
    return e ? bufferText(e.term.buffer.active, max) : '';
  }

  /** The pty's size as the server reports it (`session`, `state`): another board may have taken it. */
  noteSize(id: string, cols: number, rows: number): void {
    const e = this.entries.get(id);
    if (e && cols >= 2 && rows >= 2) e.server = { cols, rows };
  }

  /**
   * Rows of Claude Code's agents panel as the server tells them (`SessionInfo.agent_rows`; absent — 0): the terminal on
   * screen gets a taller pty for them, or its own size back (ui/design/agents.md). A hidden one changes when it is shown.
   */
  noteAgents(id: string, rows: number | undefined): void {
    const e = this.entries.get(id);
    const n = typeof rows === 'number' && Number.isInteger(rows) && rows > 0 ? rows : 0;
    if (!e || n === e.agents) return;
    e.agents = n;
    // the screen as it is now: the next output may be a while (Claude Code waits for the person)
    e.frame = n > 0 && this.frameShown(e);
    e.frameFlips = 0;
    this.refit(e);
  }

  /** The person chose this terminal (its tab): the pty takes its size. */
  claimFor(id: string): void {
    const e = this.entries.get(id);
    if (e) this.claim(e, true);
  }

  /** The person is back at this board (focus, visible again): the terminal on screen takes the pty's size. */
  claimActive(): void {
    const e = this.active ? this.entries.get(this.active) : null;
    if (e && !e.mountRoot) this.claim(e, false);
    for (const m of this.entries.values()) {
      if (m.mountRoot && m.host.offsetWidth > 0) this.claim(m, false);
    }
  }

  /**
   * «Who types, that one's size»: the pty has one size for every board, and a terminal of another size shows its output
   * wrapped wrong. This terminal sends its own size when the pty (as far as the board knows) has another one — before
   * the person types (`force`), or when its size changes or the board comes back while the person is at it. Never in
   * answer to the server: two boards would pull the size back and forth. True — the size went now (the program draws
   * anew for it).
   */
  private claim(e: Entry, force: boolean): boolean {
    const own = { cols: e.cols, rows: e.rows };
    if (!shouldClaim({ opened: e.opened, force, inUse: force || inUse(), own, server: e.server })) return false;
    if (!ws.send({ type: 'resize', session: e.id, cols: own.cols, rows: own.rows })) return false;
    e.server = own;
    e.claimedAt = performance.now();
    // the program draws its screen anew for this size
    e.stale = false;
    return true;
  }

  /**
   * The terminal took its own size and the pty kept its own (T-235, `afterOwnSize`): the screen on view is xterm's
   * layout of the program's, which the program will not redraw; back at the pty's size, the server's snapshot replaces
   * it — a re-attach, as after a reconnect (frames that come meanwhile are wiped with it).
   */
  private ownSize(e: Entry): void {
    const next = afterOwnSize({ own: { cols: e.cols, rows: e.rows }, server: e.server, stale: e.stale });
    e.stale = next.stale;
    if (next.refetch && e.attached) ws.send({ type: 'attach', session: e.id });
  }

  close(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    e.mountRo?.disconnect();
    e.mountRo = null;
    e.mountRoot = null;
    ws.send({ type: 'detach', session: id });
    if (e.glRetry) clearTimeout(e.glRetry);
    e.glRetry = null;
    if (e.frameTimer) clearTimeout(e.frameTimer);
    e.frameTimer = null;
    // the browser frees a context only when the canvas is garbage-collected: closed terminals would pile them up to
    // its limit (~16), and past it the oldest context is taken — maybe from a live terminal
    const canvas = e.glCanvas;
    e.gl = null;
    e.glCanvas = null;
    for (const d of e.disposers) d.dispose();
    e.term.dispose();
    e.host.remove();
    loseContext(canvas);
    this.entries.delete(id);
    if (this.active === id) this.active = null;
  }

  write(id: string, bytes: Uint8Array): void {
    const e = this.entries.get(id);
    // a burst of a redraw in pieces: the frames go on between them (lib/pieces.ts, T-208)
    if (e && bytes.length) writeInPieces(e.term, bytes);
  }

  /**
   * Screen after (re)attach — the server's snapshot, taken at `cols`×`rows`: replaces everything, so a reconnect does
   * not duplicate output. The reset goes into the write queue (CAN ends a sequence left open, RIS resets), not
   * term.reset(): chunks still queued for this terminal would be parsed after an immediate reset, under the snapshot.
   * The snapshot is laid out at its own size (a fresh terminal is 80×24 until its first fit), then the terminal fits
   * its box: another size reaches the pty and ConPTY redraws for it.
   */
  scrollback(id: string, bytes: Uint8Array, cols?: number, rows?: number): void {
    const e = this.entries.get(id);
    if (!e) return;
    e.replaying = true;
    // the server's screen as the program drew it: nothing of xterm's own layout stays
    e.stale = false;
    const at = performance.now();
    const done = (): void => {
      note(`term:snapshot ${kChars(bytes.length)}`, performance.now() - at, at);
      e.replaying = false;
      // the snapshot is the screen now: a pty made tall for the agents panel stays so, no shrink and grow again
      e.frame = e.agents > 0 && this.frameShown(e);
      e.frameFlips = 0;
      this.fitNow(e);
    };
    try {
      e.term.write('\x18\x1bc', () => {
        if (cols && rows && cols >= 2 && rows >= 2 && (cols !== e.term.cols || rows !== e.term.rows)) e.term.resize(cols, rows);
      });
      // the history of the screen is ~100 KB: in pieces, not one task of the main thread (lib/pieces.ts)
      writeInPieces(e.term, bytes, done);
    } catch {
      done(); // the write queue is over its limit: never leave input muted
    }
  }

  /**
   * After a WS reconnect: re-attach every open terminal; its size goes to the pty when the person is at this board
   * (the phone back from the pocket) — a board reconnecting by itself leaves the size to the one who types.
   */
  reattachAll(): void {
    for (const e of this.entries.values()) {
      if (!e.attached) continue;
      ws.send({ type: 'attach', session: e.id });
      this.claim(e, false);
      // letters typed into the dead connection are lost: what Claude Code's input holds is not the field's any more
      e.direct?.reset();
    }
  }

  /**
   * The session runs again under the same id (`revived`): an attached terminal attaches anew — the server's snapshot of
   * the new process replaces the ended screen (frames that came before it are wiped with it), live frames follow.
   */
  reattach(id: string): void {
    const e = this.entries.get(id);
    if (!e?.attached) return;
    ws.send({ type: 'attach', session: id });
    this.claim(e, false);
    e.direct?.reset();
  }

  /** Debounced fit of the active terminal (dock resize, window resize, the panel's place, «Сессии»). */
  scheduleFit(): void {
    if (this.fitTimer) clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => {
      this.fitTimer = null;
      const e = this.active ? this.entries.get(this.active) : null;
      if (e && !e.mountRoot) {
        if (!e.opened) this.show(e.id);
        else {
          if (e.host.offsetWidth > 0 && !e.gl && !e.glUnavailable && e.glLosses <= WEBGL_RETRIES) this.tryWebgl(e);
          this.fitNow(e);
        }
      }
      for (const m of this.entries.values()) {
        if (!m.mountRoot || m.host.offsetWidth === 0) continue;
        if (!m.opened) this.reveal(m);
        else {
          if (!m.gl && !m.glUnavailable && m.glLosses <= WEBGL_RETRIES) this.tryWebgl(m);
          this.fitNow(m);
        }
      }
    }, 100);
  }

  /**
   * The terminal fits its box: the rows the box shows, or more while Claude Code shows agents under its input
   * (`ptyRows`) — then the box shows the bottom rows and cuts the top (`setCut`). `switching` — the change is for the
   * agents panel, not for the box: a pty that held this terminal's size follows at once (`onResize`).
   */
  private fitNow(e: Entry, switching = false): void {
    if (!e.opened || e.host.offsetWidth === 0 || e.host.offsetHeight === 0) return;
    e.switching = switching;
    try {
      const dims = e.fit.proposeDimensions();
      // a box squeezed to a sliver: the terminal keeps its size, the screen stays whole (`fitsBox`, T-235)
      if (dims && Number.isFinite(dims.cols) && Number.isFinite(dims.rows) && fitsBox(dims)) {
        const rows = this.ptyRows(e, dims.rows);
        if (rows === dims.rows) e.fit.fit();
        else if (e.term.cols !== dims.cols || e.term.rows !== rows) e.term.resize(dims.cols, rows);
        this.setCut(e, e.term.rows - dims.rows);
      }
    } catch {
      /* measuring during layout thrash */
    } finally {
      e.switching = false;
    }
    e.term.refresh(0, Math.max(0, e.term.rows - 1));
  }

  /** The agents panel came, went or got another number of rows: the terminal on screen fits anew. */
  private refit(e: Entry): void {
    if ((this.active === e.id || !!e.mountRoot) && e.opened) this.fitNow(e, true);
  }

  /**
   * Rows for the pty when the box shows `visible`: more only while Claude Code shows agents (`agents`) on its own
   * full-screen (the alternate screen) with its input at the bottom (`frame`) — a dialog in its place takes up to the
   * whole screen, its top must not be cut; and only for a session that takes input (an ended one draws nothing).
   */
  private ptyRows(e: Entry, visible: number): number {
    if (!e.agents || !e.frame || e.term.buffer.active.type !== 'alternate' || this.events.canInput?.(e.id) === false) return visible;
    return tallRows(visible, e.agents);
  }

  /**
   * `rows` rows of the terminal stay above the box: xterm moves up by them (`.term-clip.cut`), the box shows the bottom
   * of the screen. The rest of the box's height below the last row stays empty, as without the cut.
   */
  private setCut(e: Entry, rows: number): void {
    const n = Math.max(0, rows);
    e.cut = n;
    e.clip.classList.toggle('cut', n > 0);
    if (n > 0) e.clip.style.setProperty('--term-cut', `${-n * cellHeight(e)}px`);
    else e.clip.style.removeProperty('--term-cut');
  }

  /** Claude Code's own input at the bottom of the whole screen now, nothing over it (`inputFrameShown`). */
  private frameShown(e: Entry): boolean {
    const buf = e.term.buffer.active;
    if (buf.type !== 'alternate') return false;
    const lines: string[] = [];
    for (let y = 0; y < e.term.rows; y++) lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '');
    return inputFrameShown(lines, e.term.cols);
  }

  /**
   * A look at the screen after output while Claude Code shows agents: the input came back (a dialog or a list closed) —
   * the pty grows; it went (a dialog opened) — the pty gets the box's rows again. Either only after FRAME_LOOKS looks in
   * a row say so: the next look comes by itself, output or not.
   */
  private lookForFrame(e: Entry): void {
    e.frameTimer = null;
    if (!e.agents || this.entries.get(e.id) !== e) return;
    if (this.frameShown(e) === e.frame) {
      e.frameFlips = 0;
      return;
    }
    if (++e.frameFlips < FRAME_LOOKS) {
      e.frameTimer = setTimeout(() => this.lookForFrame(e), FRAME_LOOK_MS);
      return;
    }
    e.frameFlips = 0;
    e.frame = !e.frame;
    this.refit(e);
  }

  /**
   * A touch screen (ui/design/phone.md §«Терминал на сенсорном экране»). xterm.js 6 knows no touch: the finger becomes the program's mouse. Claude Code in
   * its full-screen mode asks for every mouse event: a tap is a click in the cell under the finger — it picks a menu
   * item or an answer, opens a tool's output, puts its cursor there; a tap on its input line also opens the keyboard
   * on the hidden field (typing.ts). A drag turns the wheel at the finger (Claude Code scrolls the list under it),
   * with a fling after a fast release at the finger's last point. A program without the mouse: a drag scrolls the
   * history, on the alternate screen it sends arrows (as xterm does for a wheel); a tap clicks nothing. Two fingers are
   * left to the page (zoom). xterm's own textarea never takes the focus — it would take the keyboard from the hidden
   * field (and Android keyboards double letters typed into it, xtermjs/xterm.js#3600).
   */
  private setupTouch(e: Entry): void {
    const ta = e.term.textarea;
    if (ta) {
      ta.setAttribute('inputmode', 'none');
      ta.readOnly = true;
      ta.tabIndex = -1;
      // xterm focuses it on every press of the mouse, the finger's included: the focus and the keyboard stay put
      ta.focus = () => undefined;
    }
    e.direct = new DirectInput(e.host, (data) => this.typeDirect(e, data), () => e.term.modes);
    const el = e.host;
    const scroller = new TouchScroller();
    let frame = 0;
    /** where and when the finger came down; null — no finger, or more than one */
    let down: { x: number; y: number; t: number } | null = null;
    let dragging = false;
    /** the finger's last point: a fling turns the wheel there (an event without one would report NaN) */
    let at = { x: 0, y: 0 };
    const stop = (): void => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    };
    const cell = (): number => {
      const h = this.screen(e)?.clientHeight ?? 0;
      return h > 0 && e.term.rows > 0 ? h / e.term.rows : 20;
    };
    const listen = <K extends keyof HTMLElementEventMap>(type: K, fn: (ev: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions): void => {
      el.addEventListener(type, fn, opts);
      e.disposers.push({ dispose: () => el.removeEventListener(type, fn, opts) });
    };
    listen(
      'touchstart',
      (ev) => {
        stop();
        this.events.onActivity?.(e.id);
        if (ev.touches.length !== 1) {
          down = null;
          dragging = false;
          return;
        }
        // no mouse events follow: xterm would start a selection on them, the board sends its own
        ev.preventDefault();
        const t = ev.touches[0];
        down = { x: t.clientX, y: t.clientY, t: ev.timeStamp };
        at = { x: t.clientX, y: t.clientY };
        dragging = false;
        scroller.start(t.clientY, ev.timeStamp);
      },
      { passive: false },
    );
    listen(
      'touchmove',
      (ev) => {
        if (ev.touches.length !== 1 || !down) return;
        ev.preventDefault();
        const t = ev.touches[0];
        at = { x: t.clientX, y: t.clientY };
        if (!dragging && Math.hypot(t.clientX - down.x, t.clientY - down.y) < TAP_SLOP) return;
        dragging = true;
        this.scroll(e, scroller.move(t.clientY, ev.timeStamp, cell()), at.x, at.y);
      },
      { passive: false },
    );
    listen(
      'touchend',
      (ev) => {
        if (ev.touches.length || !down) return;
        const d = down;
        down = null;
        if (!dragging) {
          if (ev.timeStamp - d.t < TAP_MAX_MS) this.tap(e, d.x, d.y);
          return;
        }
        dragging = false;
        let v = scroller.release(ev.timeStamp);
        if (Math.abs(v) < FLING_MIN) return;
        const { x, y } = at;
        let last = performance.now();
        const step = (now: number): void => {
          const r = scroller.fling(v, Math.min(64, Math.max(0, now - last)), cell());
          last = now;
          v = r.v;
          if (r.rows) this.scroll(e, r.rows, x, y);
          frame = v && this.entries.get(e.id) === e ? requestAnimationFrame(step) : 0;
        };
        frame = requestAnimationFrame(step);
      },
      { passive: true },
    );
    listen(
      'touchcancel',
      () => {
        down = null;
        dragging = false;
      },
      { passive: true },
    );
    e.disposers.push(
      { dispose: stop },
      {
        dispose: () => {
          e.direct?.dispose();
          e.direct = null;
        },
      },
    );
  }

  /**
   * A tap at (x, y): a click there when the program takes the mouse; on Claude Code's input line the keyboard opens on
   * the hidden field too, after the click has put Claude Code's cursor under the finger.
   */
  private tap(e: Entry, x: number, y: number): void {
    if (this.events.canInput?.(e.id) === false) return;
    // the pty had another board's size: it takes this terminal's now (or took it a moment ago — the page got the focus
    // with this touch) and Claude Code draws anew. A click on the old picture could pick another item: the person taps
    // again on the new one
    if (this.claim(e, true) || performance.now() - e.claimedAt < REDRAW_MS) return;
    const row = this.rowAt(e, y);
    if (row === null) return;
    const buf = e.term.buffer.active;
    const top = buf.viewportY;
    const input = e.cursorShown && inInputLine((r) => buf.getLine(r)?.translateToString(true) ?? '', top, top + e.term.rows - 1, buf.baseY + buf.cursorY, top + row);
    if (e.term.modes.mouseTrackingMode !== 'none') {
      this.batch(e, () => {
        // over the cell first: a program that follows the pointer sees it there before the press
        this.mouse(e, 'mousemove', x, y);
        this.mouse(e, 'mousedown', x, y);
        this.mouse(e, 'mouseup', x, y);
      });
    }
    if (input) e.direct?.open();
  }

  /**
   * A finger's scroll of `rows` rows (positive — towards newer lines) at (x, y). The program takes the wheel: reports
   * dosed against Claude Code's speed-up (`wheelReports`) — it scrolls the list under the finger. Otherwise the
   * alternate screen gets arrows from xterm (no history there), the main screen scrolls its history.
   */
  private scroll(e: Entry, rows: number, x: number, y: number): void {
    if (!rows) return;
    const live = this.events.canInput?.(e.id) !== false;
    const mode = e.term.modes.mouseTrackingMode;
    if (live && (mode === 'vt200' || mode === 'drag' || mode === 'any')) {
      const now = performance.now();
      const dirs = wheelReports(rows, e.wheelDir, now - e.wheelAt);
      if (!dirs.length) return;
      this.batch(e, () => {
        for (const d of dirs) this.wheel(e, d, x, y);
      });
      e.wheelDir = dirs[dirs.length - 1];
      e.wheelAt = now;
      return;
    }
    if (live && e.term.buffer.active.type === 'alternate') {
      const dir: WheelDir = rows > 0 ? 1 : -1;
      const n = Math.min(Math.abs(rows), WHEEL_MAX_ROWS);
      this.batch(e, () => {
        for (let i = 0; i < n; i++) this.wheel(e, dir, x, y);
      });
      return;
    }
    e.term.scrollLines(rows);
  }

  /** Runs `fn` (mouse events for xterm) and sends what xterm reported for them in one message: they arrive together. */
  private batch(e: Entry, fn: () => void): void {
    const out: string[] = [];
    e.batch = out;
    try {
      fn();
    } finally {
      e.batch = null;
    }
    if (!out.length) return;
    this.claim(e, true);
    ws.send({ type: 'input', session: e.id, data: out.join('') });
    this.events.onActivity?.(e.id);
  }

  /** A mouse event at (x, y) for xterm: it reports it in the program's protocol (`isTrusted` is not checked). */
  private mouse(e: Entry, type: 'mousemove' | 'mousedown' | 'mouseup', x: number, y: number): void {
    this.screen(e)?.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, buttons: type === 'mousedown' ? 1 : 0 }),
    );
  }

  /** One notch of the wheel at (x, y): one report (or one arrow) from xterm. */
  private wheel(e: Entry, dir: WheelDir, x: number, y: number): void {
    this.screen(e)?.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, deltaY: dir, deltaMode: WheelEvent.DOM_DELTA_LINE }),
    );
  }

  /** The screen row (0…rows−1) under the viewport point `y`; null — the terminal is not laid out. */
  private rowAt(e: Entry, y: number): number | null {
    const r = this.screen(e)?.getBoundingClientRect();
    if (!r || r.height <= 0 || e.term.rows < 1) return null;
    return Math.min(e.term.rows - 1, Math.max(0, Math.floor(((y - r.top) / r.height) * e.term.rows)));
  }

  private screen(e: Entry): HTMLElement | null {
    return e.term.element?.querySelector<HTMLElement>('.xterm-screen') ?? null;
  }

  /** What the hidden field types (typing.ts): as `input`, but the field keeps its own text. */
  private typeDirect(e: Entry, data: string): boolean {
    if (this.events.canInput?.(e.id) === false) return false;
    this.claim(e, true);
    e.term.scrollToBottom();
    if (!ws.send({ type: 'input', session: e.id, data })) return false;
    this.events.onActivity?.(e.id);
    return true;
  }

  private tryWebgl(e: Entry): void {
    if (e.gl || e.glUnavailable) return;
    try {
      const gl = new WebglAddon();
      // the addon's own signal, 3 s after the loss: only when the capture listener (create) did not see it
      gl.onContextLoss(() => this.dropWebgl(e, gl));
      const before = new Set(e.host.querySelectorAll('canvas'));
      e.term.loadAddon(gl);
      e.gl = gl;
      // the addon adds two canvases: a 2D one for links (first in the DOM) and the WebGL one; getContext of the type
      // a canvas already has returns that context, of another type — null
      e.glCanvas = [...e.host.querySelectorAll('canvas')].find((c) => !before.has(c) && c.getContext('webgl2') !== null) ?? null;
    } catch {
      e.glUnavailable = true; // no WebGL: stay on the DOM renderer
    }
  }

  /**
   * Intentionally frees the WebGL2 context of a hidden terminal tab so browsers do not exhaust their context pool
   * (~8–16 contexts) across many open tabs. Nulls `e.gl` first so our `webglcontextlost` capture listener does not
   * count an intentional release as a GPU failure.
   */
  private releaseWebgl(e: Entry): void {
    if (e.glRetry) {
      clearTimeout(e.glRetry);
      e.glRetry = null;
    }
    const gl = e.gl;
    const canvas = e.glCanvas;
    if (!gl && !canvas) return;
    e.gl = null;
    e.glCanvas = null;
    try {
      gl?.dispose();
    } catch {
      /* already disposed */
    }
    loseContext(canvas);
  }

  /**
   * The GPU context of `e` is lost (driver reset, GPU process restart, too many contexts): hand the terminal to the
   * DOM renderer now — the addon would wait up to 3 s for the context with a frozen picture — and try WebGL again
   * later. Each loss goes to the stall journal.
   */
  private dropWebgl(e: Entry, gl: WebglAddon): void {
    if (e.gl !== gl) return;
    e.gl = null;
    e.glCanvas = null;
    try {
      gl.dispose();
    } catch {
      /* already gone */
    }
    e.term.refresh(0, Math.max(0, e.term.rows - 1));
    e.glLosses++;
    report({ kind: 'webgl-lost', session: e.id });
    if (e.glLosses > WEBGL_RETRIES || e.glRetry) return;
    e.glRetry = setTimeout(() => {
      e.glRetry = null;
      if (this.entries.get(e.id) === e && e.opened && this.active === e.id && e.host.offsetWidth > 0) this.tryWebgl(e);
    }, WEBGL_RETRY_MS);
  }

  private create(id: string): Entry {
    const host = document.createElement('div');
    host.className = 'term-host';
    host.style.display = 'none';
    const clip = document.createElement('div');
    clip.className = 'term-clip';
    host.appendChild(clip);
    // ConPTY is the server's, not this browser's: a phone or a Mac showing the PC's session keeps its rules too
    const conpty = this.events.conpty?.(id) ?? isWindows;
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: 14,
      lineHeight: 1.45,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 5000,
      theme: readTheme(),
      allowTransparency: false,
      minimumContrastRatio: 1,
      windowsPty: conpty ? { backend: 'conpty', buildNumber: 26100 } : undefined,
      // the cell widths below go through xterm's proposed `unicode` API
      allowProposedApi: true,
    });
    // Cell widths as ConPTY and Claude Code count them (the server's mirror counts alike, src/server/mirror.ts): ✅ ❌ 🔥
    // and ⚠️ (with U+FE0F) take two cells. With xterm's own Unicode 6 they took one: ConPTY redraws part of a line by
    // absolute column and skips unchanged cells, so on such a line its letters landed a cell off and stale ones stayed
    // in place of spaces — words ran together.
    term.loadAddon(new UnicodeGraphemesAddon());
    const fit = new FitAddon();
    term.loadAddon(fit);
    const entry: Entry = {
      id,
      term,
      fit,
      host,
      clip,
      opened: false,
      attached: false,
      disposers: [],
      cols: term.cols,
      rows: term.rows,
      server: null,
      claimedAt: -Infinity,
      touch: matches(TOUCH_QUERY),
      direct: null,
      batch: null,
      cursorShown: true,
      wheelDir: 0,
      wheelAt: -Infinity,
      typedAt: -Infinity,
      gl: null,
      glCanvas: null,
      glUnavailable: false,
      glLosses: 0,
      glRetry: null,
      replaying: false,
      // the server told them before this terminal opened; its screen comes with the snapshot (`scrollback`)
      agents: Math.max(0, Math.floor(this.events.agents?.(id) ?? 0)),
      frame: false,
      frameFlips: 0,
      frameTimer: null,
      cut: 0,
      switching: false,
      stale: false,
    };
    entry.disposers.push(
      term.onData((data) => {
        if (entry.replaying || this.events.canInput?.(id) === false) return;
        // the reports of one tap or one move of a finger go together (`batch`)
        if (entry.batch) {
          entry.batch.push(data);
          return;
        }
        // typed by the person — not a focus report, not xterm's answer to a query of the program: the pty takes this
        // terminal's size first. On a touch screen xterm types nothing (the board's fields do, `input`/`typeDirect`)
        if (!entry.touch && !isFocusReport(data) && typedRecently(entry.typedAt, performance.now())) this.claim(entry, true);
        ws.send({ type: 'input', session: id, data });
        this.events.onActivity?.(id);
      }),
      term.onResize(({ cols, rows }) => {
        // a dock squeezed to a sliver fits 1 row: the server refuses sizes under 2 with an error notice. `fitNow` keeps
        // the size then (`fitsBox`); a sliver from elsewhere has cut the screen all the same — the server's comes back
        // with the size (T-235)
        if (cols < 2 || rows < 2) {
          if (!entry.replaying) entry.stale = true;
          return;
        }
        if (cols === entry.cols && rows === entry.rows) {
          if (!entry.replaying) this.ownSize(entry);
          return;
        }
        // the pty had this terminal's size, and the size changes for the agents panel: the pty follows it now, whether
        // the person is at this board or not — nobody else holds the size, and Claude Code must draw for the new one
        const follow = entry.switching && entry.server?.cols === entry.cols && entry.server?.rows === entry.rows;
        entry.cols = cols;
        entry.rows = rows;
        // the size of a snapshot being laid out is the pty's own: nothing to tell the server
        if (entry.replaying) entry.server = { cols, rows };
        else if (!this.claim(entry, follow)) this.ownSize(entry);
      }),
      // while Claude Code shows agents: after its output, a look whether its input or a dialog is at the bottom
      term.onWriteParsed(() => {
        if (entry.agents > 0 && !entry.frameTimer) entry.frameTimer = setTimeout(() => this.lookForFrame(entry), FRAME_LOOK_MS);
      }),
    );
    if (entry.touch) {
      // whether the program shows the cursor (DECTCEM): a tap opens the keyboard only on an input that has it
      const cursor =
        (shown: boolean) =>
        (params: (number | number[])[]): boolean => {
          if (params.includes(25)) entry.cursorShown = shown;
          return false; // xterm's own handler runs too
        };
      entry.disposers.push(
        term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, cursor(true)),
        term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, cursor(false)),
        // a reset (a snapshot starts with one) shows the cursor again
        term.parser.registerEscHandler({ final: 'c' }, () => {
          entry.cursorShown = true;
          return false;
        }),
      );
    }
    // what counts as typed by the person (`typedRecently`): keys, a paste, an input method or dictation (`input` with
    // no key), a press of the mouse
    const typed = (): void => {
      entry.typedAt = performance.now();
    };
    for (const type of ['keydown', 'input', 'paste', 'compositionend', 'mousedown']) host.addEventListener(type, typed, true);
    term.attachCustomKeyEventHandler((ev) => {
      // the board in its own window: Alt+F4 must close it — xterm would send ESC[1;3S and cancel the key, and there the
      // page decides (lib/appwindow.ts); a browser tab takes Alt+F4 before the page, nothing to change there
      if (appWindowKey(ev, true, isAppWindow()) === 'browser') return false;
      // Ctrl+Enter / Shift+Enter → line break (lib/keys.ts). Cancelling the keydown also keeps the browser from the
      // keypress on which xterm would send a second CR for Shift+Enter (= line break, then the message is sent)
      if (isLineBreakKey(ev)) {
        if (ev.type === 'keydown') {
          ev.preventDefault();
          term.input(LINE_BREAK);
        }
        return ev.type === 'keyup';
      }
      if (ev.type !== 'keydown') return true;
      const ctrl = ev.ctrlKey && !ev.altKey && !ev.metaKey;
      if (!ctrl) return true;
      // paste: let the browser fire `paste` on xterm's textarea (xterm would otherwise send ^V)
      if (ev.code === 'KeyV') return false;
      // copy selection with Ctrl+Shift+C (plain Ctrl+C stays ^C for the pty)
      if (ev.shiftKey && ev.code === 'KeyC' && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection());
        ev.preventDefault();
        return false;
      }
      // app shortcuts handled on window (Ctrl+1..9 and Ctrl+PgUp/PgDn sessions, Ctrl+` the panel, Ctrl+Tab and
      // Ctrl+Shift+F «Сессии»; App.tsx, lib/dockplace.ts)
      if (/^Digit[1-9]$/.test(ev.code) && !ev.shiftKey) return false;
      if (ev.code === 'Backquote') return false;
      if (ev.shiftKey && ev.code === 'KeyF') return false;
      if (!ev.shiftKey && (ev.code === 'Tab' || ev.code === 'PageUp' || ev.code === 'PageDown')) return false;
      return true;
    });
    host.addEventListener('mousedown', () => this.events.onActivity?.(id));
    // `webglcontextlost` does not bubble, but the capture phase passes the host first: switch renderers before the
    // addon's own listener starts its 3 s wait (it is removed with the addon and never runs). Only the WebGL
    // renderer's canvas can lose a WebGL context in here.
    host.addEventListener(
      'webglcontextlost',
      () => {
        if (entry.gl) this.dropWebgl(entry, entry.gl);
      },
      true,
    );
    return entry;
  }
}

/**
 * The height of a row in CSS px: what FitAddon divides the box by (the renderer's cell — xterm's private API, as in
 * FitAddon itself); before the renderer measured it — the screen's height per row.
 */
function cellHeight(e: Entry): number {
  const core = (e.term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } } })._core;
  const h = core?._renderService?.dimensions?.css?.cell?.height;
  if (typeof h === 'number' && h > 0) return h;
  const screen = e.term.element?.querySelector<HTMLElement>('.xterm-screen');
  return screen && e.term.rows > 0 && screen.clientHeight > 0 ? screen.clientHeight / e.term.rows : 0;
}

/** Frees the context of a closed terminal's WebGL canvas now, not at garbage collection. */
function loseContext(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  try {
    (canvas.getContext('webgl2') as WebGL2RenderingContext | null)?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    /* lost already */
  }
}

export const terminals = new TerminalManager();
