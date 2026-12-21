import { describe, expect, it } from 'vitest';
import { countInvisible, splitInvisible } from './invisible';

const RUN = '\u200b\u200c\u200d\u2060\u2061\u2062\u2063';
const SAMPLE = `Раздел ${RUN}А — примеры`;

describe('invisible characters (T-151)', () => {
  it('counts zero-width spaces and joiners, the word joiner, invisible operators, direction marks, BOM, soft hyphen, tags', () => {
    expect(countInvisible(SAMPLE)).toBe(7);
    expect(countInvisible('a\u200eb\u202ec\u2066d\ufeffe\u00adf')).toBe(5);
    // a tag character is two UTF-16 units and one character
    expect(countInvisible('флаг\u{E0041}\u{E0042}\u{E007F}')).toBe(3);
  });

  it('does not count what is seen: spaces of any width, emoji presentation selectors, plain text', () => {
    expect(countInvisible('Win11\u2009x64 а\u202fможно\u00a0ещё')).toBe(0);
    expect(countInvisible('❤\ufe0f ✔\ufe0e')).toBe(0);
    expect(countInvisible('')).toBe(0);
  });

  it('cuts a text into runs that join back to it, invisible ones marked', () => {
    const pieces = splitInvisible(SAMPLE);
    expect(pieces).toEqual([
      { text: 'Раздел ', hidden: false },
      { text: RUN, hidden: true },
      { text: 'А — примеры', hidden: false },
    ]);
    const mixed = `\u200bначало\n\u{E0041}\u{E007F}\r\nконец\u2060`;
    expect(splitInvisible(mixed).map((p) => p.text).join('')).toBe(mixed);
    expect(splitInvisible(mixed).filter((p) => p.hidden)).toHaveLength(3);
    expect(splitInvisible('без них')).toEqual([{ text: 'без них', hidden: false }]);
    expect(splitInvisible('')).toEqual([]);
  });

  it('past the most marks the rest is one plain piece, the text whole', () => {
    const text = 'а\u200b'.repeat(10);
    const pieces = splitInvisible(text, 3);
    expect(pieces.filter((p) => p.hidden)).toHaveLength(3);
    expect(pieces.map((p) => p.text).join('')).toBe(text);
    expect(pieces.at(-1)).toEqual({ text: text.slice(6), hidden: false });
  });
});
