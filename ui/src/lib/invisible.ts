/**
 * Invisible characters of a text (T-151, ui/design/settings.md §«Модели со своими инструкциями»): the ones a text
 * field keeps in its value but draws with no width — zero-width spaces and joiners, the word joiner and the invisible
 * operators, direction marks and embeddings, the byte-order mark, tag characters, variation selectors, the soft hyphen.
 * A pasted value can contain invisible runs between visible words. Mark their positions and show the total.
 *
 * The set is Unicode's Default_Ignorable_Code_Point less U+FE0E / U+FE0F — the text / emoji presentation selectors
 * every colored emoji carries: they change how a visible character looks, they hide nothing.
 */

/** One invisible character (a code point: a tag character is two UTF-16 units). */
const INVISIBLE = /(?![\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}/u;
const INVISIBLE_ALL = new RegExp(INVISIBLE.source, 'gu');
/** A run of them, or a run of the rest */
const RUNS = new RegExp(`(?:${INVISIBLE.source})+|(?:(?!${INVISIBLE.source})[^])+`, 'gu');

/** How many invisible characters `text` has — code points, as a person counts characters. */
export function countInvisible(text: string): number {
  return text.match(INVISIBLE_ALL)?.length ?? 0;
}

/** A piece of a text: a run of invisible characters (`hidden`) or of the rest. */
export interface TextPiece {
  text: string;
  hidden: boolean;
}

/**
 * `text` cut into runs, in order, joining back to `text`. At most `maxMarks` hidden runs: past them the rest is one
 * plain piece — a text of 100 000 characters, every other one invisible, would else be 50 000 marks to draw.
 */
export function splitInvisible(text: string, maxMarks = 2000): TextPiece[] {
  const out: TextPiece[] = [];
  let marks = 0;
  for (const m of text.matchAll(RUNS)) {
    const run = m[0];
    if (marks >= maxMarks) {
      out.push({ text: text.slice(m.index), hidden: false });
      break;
    }
    const hidden = INVISIBLE.test(run);
    if (hidden) marks += 1;
    out.push({ text: run, hidden });
  }
  return out;
}
