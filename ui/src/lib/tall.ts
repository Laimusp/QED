/**
 * Claude Code's agents panel in a short terminal (ui/design/agents.md, D-2026-10-24-T042). Its full-screen mode gives the
 * bottom of the screen — the input, the line «⏵⏵ bypass permissions on …», the agents panel — at most half the rows
 * and cuts the rest from below, the panel first. While the session has agents, the board gives the pty more rows than
 * it shows and shows the bottom of the screen: that half then fits in the rows on view, only the top of the
 * conversation is cut. A dialog in place of the input (a question of Claude, /config) takes up to the whole screen:
 * then the pty gets the rows on view again.
 */

/**
 * Rows of the bottom of Claude Code's screen besides one per agent (2.1.310, measured): a gap, the input frame (3),
 * the status line (an empty one is a row too), the line «⏵⏵ bypass permissions on …», a gap, «● main» — 8, and one
 * spare for a second line of input.
 */
export const BOTTOM_ROWS = 9;
/** The panel lists at most this many agents; the rest are one row «↓ N more» (Claude Code 2.1.309, `MQ`). */
export const PANEL_AGENTS = 5;

/**
 * Rows for the pty with `visible` rows on screen and `agents` rows in Claude Code's panel:
 * P = min(2R, max(R, 2·(9 + min(N, 5) + [N > 5]))) — Claude Code gives its bottom ⌊P/2⌋ ≤ R rows, so the bottom fits
 * on screen; R when there are no agents or the rows on view are enough.
 */
export function tallRows(visible: number, agents: number): number {
  if (!(agents > 0) || !(visible >= 2)) return visible;
  const bottom = BOTTOM_ROWS + Math.min(agents, PANEL_AGENTS) + (agents > PANEL_AGENTS ? 1 : 0);
  return Math.min(2 * visible, Math.max(visible, 2 * bottom));
}

/**
 * A rule of Claude Code's input frame (U+2500 end to end): at most one label between spaces — the session's name, the
 * agent's task in its view, «History 3/10» (Claude Code 2.1.310 keeps the first and last cell a `─`).
 */
const FRAME_RULE_RE = /^─+(?: [^─]* )?─+$/u;
/**
 * The first row of the input: its prompt (`❯`; `>` in a terminal without Unicode; `!` of a command) and U+00A0 — only
 * the input writes the prompt so; a picked item of a dialog, an echo in the conversation, a row of the agents panel
 * have a plain space after `❯`. Alone: the NBSP trimmed away.
 */
const PROMPT_ROW_RE = /^[❯>!](?:\xA0|$)/u;
/** Characters a terminal gives two cells: CJK, Hangul, wide emoji. */
const WIDE_RE =
  /[\u{1100}-\u{115F}\u{2E80}-\u{303E}\u{3041}-\u{33FF}\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{A000}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}\u{1F300}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;

function cells(s: string): number {
  let n = 0;
  for (const ch of s) n += WIDE_RE.test(ch) ? 2 : 1;
  return n;
}

const text = (row: unknown): string => (typeof row === 'string' ? row : '');

/** A rule of the input frame across ≥ 90 % of the screen: a remnant of a wider screen, a box inside a message — no. */
export function isFrameRule(row: unknown, cols: number): boolean {
  const t = text(row).replace(/ +$/, '');
  return t.startsWith('─') && t.endsWith('─') && FRAME_RULE_RE.test(t) && cells(t) >= Math.max(8, Math.ceil(cols * 0.9));
}

/**
 * The frame whose top rule is row `t`: the prompt row under it, then rows of the input — indented by two or empty —
 * down to the bottom rule or to the screen's edge (an input taller than the rows left for it).
 */
function frameAt(lines: readonly unknown[], cols: number, t: number): boolean {
  if (!isFrameRule(lines[t], cols) || !PROMPT_ROW_RE.test(text(lines[t + 1]))) return false;
  for (let b = t + 2; b < lines.length; b++) {
    const row = text(lines[b]);
    if (isFrameRule(row, cols)) return true;
    if (!row.startsWith('  ') && row.trim() !== '') return false;
  }
  return true;
}

/**
 * Is Claude Code's own input at the bottom of the screen and nothing over it (`lines` — every row of the screen, top to
 * bottom; `cols` — its width)? The frame's top rule is on the bottom half — Claude Code keeps it there. A dialog — a
 * question of Claude, /config, /model, /tasks, a permission, «Background this session?» — takes the frame's place;
 * a list of `/` commands or `@` files over the input fills the row above the frame from the left (otherwise empty, or
 * only Claude Code's note at its right end, `◐ medium · /effort`): on a taller screen the top of either would be cut.
 * Checked on 200 screens of Claude Code 2.1.309–2.1.310 from the analysis T-042 (a sample — `fixtures/screens`): every
 * plain screen — yes, every dialog — no; a redraw after a resize may show either for up to 23 ms.
 */
export function inputFrameShown(lines: readonly unknown[], cols: number): boolean {
  if (!Array.isArray(lines) || !(cols > 0)) return false;
  const rows = lines.length;
  for (let t = rows - 2; t >= Math.max(1, rows - Math.floor(rows / 2)); t--) {
    if (!frameAt(lines, cols, t)) continue;
    const over = text(lines[t - 1]);
    const lead = over.search(/\S/);
    return lead < 0 || lead >= cols / 2;
  }
  return false;
}
