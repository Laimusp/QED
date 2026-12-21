/**
 * A message of the chat as Claude Code keeps it (T-189). What the board sent and what comes back of it — Claude Code's
 * word that it arrived (UserPromptSubmit), its line in the journal, a row of its rewind list — are compared by
 * `promptKey`. No dependencies: the board imports it too.
 *
 * Claude Code takes invisible characters out of its input before it sends it (2.1.318, read in its code; on by
 * default): controls but tab and line feed, the soft hyphen, zero-width spaces and joiners, marks of direction,
 * variation selectors (U+FE0F after an emoji it keeps), the byte order mark, tags, fillers; CR, VT, FF, NEL and the
 * line and paragraph separators become a line feed; half of a surrogate pair alone — U+FFFD. A text copied from a
 * messenger carries such characters: the journal's text then differs from the board's, and the board kept its own copy
 * dimmed beside the delivered message. The key drops every such character on both sides (those Claude Code keeps by
 * their neighbours too), so the two texts give one key.
 */

/** Half of a surrogate pair alone: Claude Code writes U+FFFD in its place. */
const LONE_SURROGATE_RE = /[\uD800-\uDFFF]/gu;
/** What Claude Code turns into a line feed: CR, VT, FF, NEL, the line and paragraph separators. */
const BREAK_RE = /[\r\v\f\u0085\u2028\u2029]/g;
/**
 * What Claude Code may take out: controls, format characters, the default ignorable ones (zero-width, variation
 * selectors, fillers, tags) and the Brahmi number joiner — a wider set than its own, never narrower.
 */
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{1107F}]/gu;

/**
 * A message as the board's text and Claude Code's are compared: the invisible characters off, every run of whitespace
 * one space, none at the ends; a `!` command without spaces after the `!` (the chat shows Claude Code's `<bash-input>`
 * as `! cmd`, the person may type `!cmd`).
 */
export function promptKey(text: string): string {
  return text
    .replace(LONE_SURROGATE_RE, '\ufffd')
    .replace(BREAK_RE, '\n')
    .replace(INVISIBLE_RE, (c) => (c === '\t' || c === '\n' ? c : ''))
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^! +/, '!');
}
