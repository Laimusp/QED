/**
 * Ctrl+Enter / Shift+Enter in a terminal = line break. QED sends LF for them: Claude Code reads LF as Ctrl+J, its
 * «new line», and Windows Terminal delivers Ctrl+Enter exactly so (its conhost turns the key into LF). xterm.js would
 * send a bare CR for both (Keyboard.ts looks only at Alt) — Claude Code takes that for Enter and sends the message.
 * Not during IME composition: there Enter belongs to the input method.
 */
export function isLineBreakKey(ev: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing'>): boolean {
  return ev.key === 'Enter' && (ev.ctrlKey || ev.shiftKey) && !ev.altKey && !ev.metaKey && !ev.isComposing;
}

/** What the terminal sends for {@link isLineBreakKey}. */
export const LINE_BREAK = '\n';
