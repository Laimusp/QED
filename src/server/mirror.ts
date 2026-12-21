/**
 * TerminalMirror: a headless xterm.js fed with the same pty output as the browser terminals, so that a terminal
 * attached later (page reload, WS reconnect, a second board) gets the exact screen — scrollback, alternate screen,
 * modes, cursor — and not a replay of raw output. A replay cannot work with ConPTY: it sends screen diffs, so the last
 * N KB of them miss everything not redrawn in that window (the input box, the footer) and the mode switches made long
 * ago (alternate screen, mouse, bracketed paste). Parser, options and cell widths match ui/src/terminals.ts.
 */
import serializePkg from '@xterm/addon-serialize';
import graphemesPkg from '@xterm/addon-unicode-graphemes';
import headlessPkg from '@xterm/headless';
import type { ITerminalAddon, Terminal as HeadlessTerminal } from '@xterm/headless';

const { Terminal } = headlessPkg;
const { SerializeAddon } = serializePkg;
const { UnicodeGraphemesAddon } = graphemesPkg;

/** Lines of history a snapshot carries: a reconnect needs the recent part, not megabytes per tab (the UI keeps 5000). */
export const SNAPSHOT_SCROLLBACK_LINES = 1000;
/** A snapshot not ready by then means the parser is stuck: the mirror gives up (the caller uses the raw scrollback). */
export const SNAPSHOT_TIMEOUT_MS = 5_000;

/** The ConPTY hint of the browser terminal (ui/src/terminals.ts, same value): wrapped lines and resizes are parsed alike. */
const WINDOWS_PTY = process.platform === 'win32' ? ({ backend: 'conpty', buildNumber: 26100 } as const) : undefined;

/** SerializeAddon writes the alternate screen after this; see {@link TerminalMirror.serialize}. */
const ALT_SCREEN = '\x1b[?1049h\x1b[H';

export interface MirrorSnapshot {
  text: string;
  /** the size the screen had: the text must be written into a terminal of this size */
  cols: number;
  rows: number;
}

interface CoreInternals {
  coreMouseService?: { activeEncoding?: string };
  coreService?: { isCursorHidden?: boolean };
}

export class TerminalMirror {
  private readonly term: HeadlessTerminal;
  private readonly serializer: InstanceType<typeof SerializeAddon>;
  /** a write or resize threw, or the parser got stuck: snapshots are refused, the terminal is freed */
  private broken = false;
  /** cancels of snapshots still waiting for the parser (dispose must not leave them hanging) */
  private readonly pending = new Set<() => void>();

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, scrollback: SNAPSHOT_SCROLLBACK_LINES, allowProposedApi: true, windowsPty: WINDOWS_PTY });
    // the browser terminal's cell widths (✅ ⚠️ — two cells, as ConPTY lays them out): another count would lay
    // ConPTY's redraws out elsewhere and the snapshot would carry it
    this.term.loadAddon(new UnicodeGraphemesAddon() as unknown as ITerminalAddon);
    this.serializer = new SerializeAddon();
    // the addon is typed against @xterm/xterm; the headless Terminal has the same API it uses
    this.term.loadAddon(this.serializer as unknown as ITerminalAddon);
  }

  get failed(): boolean {
    return this.broken;
  }

  write(chunk: Uint8Array): void {
    if (this.broken) return;
    try {
      this.term.write(chunk);
    } catch {
      this.fail();
    }
  }

  /** Resizes at this point of the stream: output written before was laid out by ConPTY for the old size. */
  resize(cols: number, rows: number): void {
    this.afterQueued(() => this.term.resize(cols, rows));
  }

  /**
   * The screen after everything written so far (resolves once the queued output is parsed; later writes are not in
   * it). Written into a reset terminal of its size it restores buffer, history, alternate screen, modes, cursor.
   * null when the mirror failed. A parser that does not get there in {@link SNAPSHOT_TIMEOUT_MS} is stuck (an
   * exception inside xterm's write queue never reaches us): the mirror fails instead of holding its queue forever.
   */
  snapshot(): Promise<MirrorSnapshot | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (snap: MirrorSnapshot | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(cancel);
        resolve(snap);
      };
      const cancel = (): void => finish(null);
      const timer = setTimeout(() => this.fail(), SNAPSHOT_TIMEOUT_MS);
      timer.unref?.();
      this.pending.add(cancel);
      if (!this.afterQueued(() => finish({ text: this.serialize(), cols: this.term.cols, rows: this.term.rows }), cancel)) cancel();
    });
  }

  /**
   * The visible lines of the screen as plain text (the active buffer — the alternate one under a full-screen program),
   * after everything written so far; trailing spaces cut. What a window of Claude Code closing is read by
   * (chat/window.ts, T-126). null when the mirror failed or its parser is stuck.
   */
  screen(): Promise<string[] | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (lines: string[] | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(cancel);
        resolve(lines);
      };
      const cancel = (): void => finish(null);
      const timer = setTimeout(cancel, SNAPSHOT_TIMEOUT_MS);
      timer.unref?.();
      this.pending.add(cancel);
      const read = (): void => {
        const b = this.term.buffer.active;
        const lines: string[] = [];
        for (let y = 0; y < this.term.rows; y++) lines.push((b.getLine(b.baseY + y)?.translateToString(true) ?? '').trimEnd());
        finish(lines);
      };
      if (!this.afterQueued(read, cancel)) cancel();
    });
  }

  dispose(): void {
    this.broken = true;
    for (const cancel of [...this.pending]) cancel();
    try {
      this.term.dispose();
    } catch {
      /* already gone */
    }
  }

  private fail(): void {
    if (!this.broken) this.dispose();
  }

  /**
   * SerializeAddon's text plus what it gets wrong or leaves out:
   * - before the alternate screen it leaves the pen (colours, bold) of the normal buffer's cursor set, and writes
   *   the alternate screen as if from the default pen: `?1049h` would then fill that screen with the pen's background
   *   and every default cell would inherit it — a reset of the pen first;
   * - the mouse report encoding (SGR — without it the browser sends X10 reports Claude does not expect) and a hidden
   *   cursor, read from xterm internals; when a later version moves them, the snapshot simply lacks these two
   *   (mirror.test.ts notices).
   */
  private serialize(): string {
    const text = this.serializer.serialize({ scrollback: SNAPSHOT_SCROLLBACK_LINES }).replace(ALT_SCREEN, `\x1b[0m${ALT_SCREEN}`);
    const core = (this.term as unknown as { _core?: CoreInternals })._core;
    let modes = '';
    const enc = core?.coreMouseService?.activeEncoding;
    if (enc === 'SGR') modes += '\x1b[?1006h';
    else if (enc === 'SGR_PIXELS') modes += '\x1b[?1016h';
    if (core?.coreService?.isCursorHidden) modes += '\x1b[?25l';
    return text + modes;
  }

  /**
   * Runs `fn` right after the output queued so far is parsed and before anything written later: xterm calls a write
   * callback as soon as its own chunk is parsed. false (and `onFail`) when the mirror is broken.
   */
  private afterQueued(fn: () => void, onFail: () => void = () => undefined): boolean {
    if (this.broken) return false;
    try {
      this.term.write('', () => {
        if (this.broken) return;
        try {
          fn();
        } catch {
          onFail();
          this.fail();
        }
      });
      return true;
    } catch {
      this.fail();
      return false;
    }
  }
}
