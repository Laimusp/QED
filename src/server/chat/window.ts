/**
 * A window of Claude Code in the terminal closed (T-126): read off the session's screen — the server's mirror of its
 * terminal — not off the journal. Checked live on 2.1.316 with `"tui": "fullscreen"` (fixtures/chat/live/screen-*.txt):
 * while a window waits for the person (a permission of the conversation or of an agent, a question, the plan) Claude
 * Code shows no input box; within 80 ms of the answer (Enter, a digit, Esc) the box is back — a rule, the prompt line
 * `❯`, a rule — while the journal tells it only with the call's result (a command of minutes — minutes later) or, for an
 * agent's window, with no step of the conversation at all. Nothing else tells it: no hook fires on an answer given in
 * the window (PermissionDenied — only for auto mode), Claude Code's Notification comes ~6 s after a window that nobody
 * touched and only while it is open.
 *
 * The rule: the box missing from the screen means a window is open; the box seen after that, twice in a row, means it
 * closed. Seen open first — a window just asked for may not be drawn yet (the PermissionRequest hook and the drawing
 * come together) and the box of before would read as an answer; twice — not a frame in the middle of a redraw.
 */

/** A rule of Claude Code's input box: a line of `─` from the first column (a window's own rules are indented or `╌`). */
const RULE_RE = /^─{10,}\s*$/;
/** The prompt line of the box: `❯` (bash mode — `!`) and a space, not a numbered choice of a window (`❯ 1. Yes`). */
const PROMPT_RE = /^[❯>!](?:\s|$)/;
const CHOICE_RE = /^[❯>]\s*\d+\.\s/;

/**
 * Claude Code's input box is on the screen `lines`: the last two rules of the screen, the prompt line right under the
 * first of them (the box is the lowest part with rules; under it — the mode line, the agents).
 */
export function promptShown(lines: readonly string[]): boolean {
  const rules: number[] = [];
  lines.forEach((l, i) => RULE_RE.test(l) && rules.push(i));
  if (rules.length < 2) return false;
  const top = rules[rules.length - 2];
  const line = lines[top + 1] ?? '';
  return top + 1 < rules[rules.length - 1] && PROMPT_RE.test(line) && !CHOICE_RE.test(line);
}

/** After output, the screen is read this much later: one read for a burst of a redraw. */
export const WINDOW_LOOK_MS = 100;
/** The box seen: read again this much later before the window counts as closed. */
export const WINDOW_CONFIRM_MS = 150;

export interface WindowIo {
  /** the visible lines of the session's screen; null — no live process or no mirror */
  screen(id: string): Promise<string[] | null>;
  /** the window of session `id` closed: its box was seen twice, the first time at `at` (ms) */
  closed(id: string, at: number): void;
  lookMs?: number;
  confirmMs?: number;
}

interface Watched {
  /** a window was seen open since the watch began (or since the last close) */
  open: boolean;
  timer?: NodeJS.Timeout;
  /** a look is under way; `again` — output came meanwhile, one more look after it */
  busy: boolean;
  again: boolean;
}

/**
 * The sessions whose window the server waits to close (`needs_input`): each is looked at after its output and once
 * when the watch begins. `closed` is told once per window: then the session has to be seen with a window again.
 */
export class WindowWatch {
  private readonly watched = new Map<string, Watched>();
  private readonly lookMs: number;
  private readonly confirmMs: number;

  constructor(private readonly io: WindowIo) {
    this.lookMs = io.lookMs ?? WINDOW_LOOK_MS;
    this.confirmMs = io.confirmMs ?? WINDOW_CONFIRM_MS;
  }

  /** Begins to watch session `id` (it is `needs_input` now); a session watched already goes on as it was. */
  watch(id: string): void {
    if (this.watched.has(id)) return;
    this.watched.set(id, { open: false, busy: false, again: false });
    this.poke(id);
  }

  /** Stops watching session `id` (it left `needs_input`, its process exited). */
  forget(id: string): void {
    const w = this.watched.get(id);
    if (!w) return;
    if (w.timer) clearTimeout(w.timer);
    this.watched.delete(id);
  }

  /** The session's terminal printed something: a watched one is looked at shortly. */
  poke(id: string): void {
    const w = this.watched.get(id);
    if (!w) return;
    if (w.busy) {
      w.again = true;
      return;
    }
    if (w.timer) return;
    w.timer = setTimeout(() => {
      w.timer = undefined;
      void this.look(id, w);
    }, this.lookMs);
    w.timer.unref?.();
  }

  stop(): void {
    for (const id of [...this.watched.keys()]) this.forget(id);
  }

  private async read(id: string): Promise<string[] | null> {
    try {
      return await this.io.screen(id);
    } catch {
      return null;
    }
  }

  private async look(id: string, w: Watched): Promise<void> {
    w.busy = true;
    try {
      const lines = await this.read(id);
      if (this.watched.get(id) !== w || !lines) return;
      if (!promptShown(lines)) {
        w.open = true;
        return;
      }
      if (!w.open) return;
      const at = Date.now();
      await new Promise((r) => setTimeout(r, this.confirmMs));
      const again = await this.read(id);
      if (this.watched.get(id) !== w || !again) return;
      if (!promptShown(again)) return; // a frame of a redraw: the window is there
      w.open = false;
      this.io.closed(id, at);
    } finally {
      w.busy = false;
      if (w.again && this.watched.get(id) === w) {
        w.again = false;
        this.poke(id);
      }
    }
  }
}
