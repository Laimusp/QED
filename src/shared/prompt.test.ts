import { describe, expect, it } from 'vitest';
import { promptKey } from './prompt.js';

describe('promptKey (T-189): a message as Claude Code keeps it', () => {
  it('the invisible characters Claude Code takes out of a paste are out of the key', () => {
    // a mark of direction, zero-width space and joiner, word joiner, soft hyphen, byte order mark, a control, a tag
    const typed = '\u200eЦена\u200b с\u00adкидкой\u2060 -\ufeff 92590\u0007 \u{E0041}ок';
    expect(promptKey(typed)).toBe('Цена скидкой - 92590 ок');
    expect(promptKey(typed)).toBe(promptKey('Цена скидкой - 92590 ок'));
  });

  it('an emoji with its variation selector or joiner kept by Claude Code gives the key of the one without', () => {
    expect(promptKey('‼\ufe0fДоставка 👨\u200d👩')).toBe(promptKey('‼Доставка 👨👩'));
  });

  it('line breaks of any kind are one space; words on two lines stay two words', () => {
    expect(promptKey('a\r\nb\u2028c\u0085d\ve\ff\tg')).toBe('a b c d e f g');
    expect(promptKey('a\nb')).not.toBe(promptKey('ab'));
  });

  it('half of a surrogate pair alone is U+FFFD, as Claude Code writes it', () => {
    expect(promptKey('a\ud800b')).toBe(promptKey('a\ufffdb'));
    expect(promptKey('😀')).toBe('😀');
  });

  it('a `!` command with or without a space after the `!`', () => {
    expect(promptKey('!git status')).toBe(promptKey('! git status'));
    expect(promptKey('  !   ls ')).toBe('!ls');
  });

  it('empty and blank texts give an empty key', () => {
    expect(promptKey('')).toBe('');
    expect(promptKey(' \u200b\n\ufeff ')).toBe('');
  });
});
