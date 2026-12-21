import { describe, expect, it } from 'vitest';
import { LINE_BREAK, isLineBreakKey } from './keys';

const key = (o: Partial<Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing'>>) => ({
  key: 'Enter',
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  isComposing: false,
  ...o,
});

describe('isLineBreakKey', () => {
  it('Ctrl+Enter and Shift+Enter break the line, LF like Ctrl+Enter in Windows Terminal', () => {
    expect(isLineBreakKey(key({ ctrlKey: true }))).toBe(true);
    expect(isLineBreakKey(key({ shiftKey: true }))).toBe(true);
    expect(isLineBreakKey(key({ ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(LINE_BREAK).toBe('\n');
  });

  it('plain Enter sends the message; Alt+Enter is left to xterm (ESC CR, a line break already)', () => {
    expect(isLineBreakKey(key({}))).toBe(false);
    expect(isLineBreakKey(key({ altKey: true }))).toBe(false);
    expect(isLineBreakKey(key({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isLineBreakKey(key({ ctrlKey: true, metaKey: true }))).toBe(false);
  });

  it('other keys and IME composition are not touched', () => {
    expect(isLineBreakKey(key({ key: 'j', ctrlKey: true }))).toBe(false);
    expect(isLineBreakKey(key({ key: 'Process', ctrlKey: true }))).toBe(false);
    expect(isLineBreakKey(key({ ctrlKey: true, isComposing: true }))).toBe(false);
  });
});
