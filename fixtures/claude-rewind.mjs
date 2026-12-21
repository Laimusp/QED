/**
 * Claude Code's rewind as the chat's server drives it (src/server/chat/rewind.ts) — a model of its screen, laid out as
 * the live screens of 2.1.312 in the full-screen interface show it (T-078, 100 × 30): the prompt between two lines, the
 * list of the person's messages under «Rewind» (two at a time, «↑ N more» / «↓ N more», the cursor `❯` starting on
 * «(current)»), the confirmation with numbered choices (more when files changed), «Nothing to rewind to yet.». Keys:
 * Ctrl+K / Ctrl+U clear the input, two Esc within 800 ms on the empty input open the list (with text — clear it), ↑/↓,
 * Enter, a digit; other text goes into the input. What happened is in `restored`, `summarized`, `keys`.
 */
const LINE = '─';
export const OPTIONS_FILES = ['Restore code and conversation', 'Restore conversation', 'Restore code', 'Summarize from here', 'Summarize up to here', 'Never mind'];
export const OPTIONS = ['Restore conversation', 'Summarize from here', 'Summarize up to here', 'Never mind'];

export class RewindScreen {
  /**
   * @param {string[]} messages the person's messages as Claude Code's list shows them, oldest first
   * @param {{ files?: boolean, checkpoints?: boolean, cols?: number, now?: () => number, frozen?: boolean }} o
   *   `files` — files changed since (more choices); `checkpoints: false` — Enter on a message rewinds at once;
   *   `frozen` — the screen never changes (a terminal that does not answer)
   */
  constructor(messages, o = {}) {
    this.messages = [...messages];
    this.files = !!o.files;
    this.checkpoints = o.checkpoints !== false;
    this.cols = o.cols ?? 100;
    this.now = o.now ?? Date.now;
    this.frozen = !!o.frozen;
    this.input = '';
    /** prompt | list | confirm | nothing */
    this.mode = 'prompt';
    this.cursor = 0;
    this.choice = 0;
    this.lastEsc = -Infinity;
    /** { index, code } of the rewind made */
    this.restored = null;
    this.summarized = false;
    /** every write as it came */
    this.keys = [];
  }

  write(data) {
    this.keys.push(data);
    if (this.frozen) return true;
    let rest = data;
    while (rest) {
      const seq = /^(\x1b\[A|\x1b\[B|\x1b\[200~|\x1b\[201~|\x1b|\r|\x0b|\x15)/.exec(rest);
      const k = seq ? seq[1] : rest[0];
      rest = rest.slice(k.length);
      this.key(k);
    }
    return true;
  }

  key(k) {
    if (k === '\x1b[200~' || k === '\x1b[201~') return;
    if (k === '\x0b' || k === '\x15') {
      if (this.mode === 'prompt') this.input = '';
      return;
    }
    if (k === '\x1b') return this.esc();
    if (k === '\x1b[A') return this.move(-1);
    if (k === '\x1b[B') return this.move(1);
    if (k === '\r') return this.enter();
    if (this.mode === 'confirm' && /^\d$/.test(k)) return this.pick(Number(k) - 1);
    if (this.mode === 'prompt') this.input += k;
  }

  esc() {
    if (this.mode === 'list' || this.mode === 'nothing') {
      this.mode = 'prompt';
      return;
    }
    if (this.mode === 'confirm') {
      this.mode = 'list';
      return;
    }
    const now = this.now();
    if (now - this.lastEsc < 800) {
      this.lastEsc = -Infinity;
      if (this.input) this.input = '';
      else if (!this.messages.length) this.mode = 'nothing';
      else {
        this.mode = 'list';
        this.cursor = this.messages.length;
      }
      return;
    }
    this.lastEsc = now;
  }

  move(d) {
    if (this.mode === 'list') this.cursor = Math.max(0, Math.min(this.messages.length, this.cursor + d));
    else if (this.mode === 'confirm') this.choice = Math.max(0, Math.min(this.options().length - 1, this.choice + d));
  }

  enter() {
    if (this.mode === 'list') {
      if (this.cursor === this.messages.length) this.mode = 'prompt';
      else if (!this.checkpoints) this.restore(false);
      else {
        this.mode = 'confirm';
        this.choice = 0;
      }
    } else if (this.mode === 'confirm') this.pick(this.choice);
  }

  options() {
    return this.files ? OPTIONS_FILES : OPTIONS;
  }

  pick(i) {
    const o = this.options()[i];
    if (!o) return;
    if (o === 'Never mind') this.mode = 'list';
    else if (o.startsWith('Summarize')) {
      this.summarized = true;
      this.mode = 'prompt';
    } else if (o === 'Restore code') {
      this.restored = { index: this.cursor, code: true, conversation: false };
      this.mode = 'prompt';
    } else this.restore(o === 'Restore code and conversation');
  }

  restore(code) {
    this.restored = { index: this.cursor, code, conversation: true };
    this.input = this.messages[this.cursor];
    this.messages = this.messages.slice(0, this.cursor);
    this.mode = 'prompt';
  }

  /** a row of the list: cut to the width as Claude Code cuts it */
  row(text) {
    const max = this.cols - 14;
    const one = text.replace(/\s+/g, ' ');
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }

  /** the visible lines, as the server's mirror gives them */
  lines() {
    const out = [' ▐▛███▛█   Claude Code v2.1.312', '▝▜██████▀  Haiku 5.5 · Claude Max', ' ▝▝   ▝▝   ~\\qed · /rc'];
    for (const m of this.messages) out.push(`❯ ${this.row(m)}`, '● Ок', '');
    if (this.mode === 'prompt') {
      out.push(LINE.repeat(this.cols), `❯ ${this.input}`, LINE.repeat(this.cols), '  ⏸ plan mode on (shift+tab to cycle)');
      return out;
    }
    out.push('▔'.repeat(this.cols), ' Rewind');
    if (this.mode === 'nothing') {
      out.push(' Nothing to rewind to yet.');
      return out;
    }
    if (this.mode === 'confirm') {
      out.push(' Confirm you want to restore to the point before you sent this message:', ` │ ${this.row(this.messages[this.cursor])}`, ' │ (12s ago)', ' This message and everything after it will be removed.');
      this.options().forEach((o, i) => out.push(`${i === this.choice ? ' ❯ ' : '   '}${i + 1}. ${o}`));
      return out;
    }
    out.push(' Restore the code and/or conversation to the point before…');
    // two rows in sight, the cursor's among them
    const rows = [...this.messages, '(current)'];
    const first = Math.max(0, Math.min(this.cursor - 1, rows.length - 2));
    if (first > 0) out.push(`   ↑ ${first} more`);
    for (let i = first; i < Math.min(rows.length, first + 2); i++) {
      out.push(`${i === this.cursor ? ' ❯ ' : '   '}${this.row(rows[i])}`);
      if (i < this.messages.length) out.push(this.files ? '   t1.txt +1 -1' : '   No code changes');
    }
    const below = rows.length - (first + 2);
    if (below > 0) out.push(`   ↓ ${below} more`);
    out.push(' Enter to continue · Esc to cancel');
    return out;
  }
}
