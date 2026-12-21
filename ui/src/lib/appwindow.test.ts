import { describe, expect, it, vi } from 'vitest';
import { appWindowKey, dismissDialog, displayMode, isAppMode, macEscape, type KeyFacts } from './appwindow';

const LETTER: Record<string, number> = { W: 87, N: 78, T: 84, J: 74, C: 67 };
/** a key event as Chrome on Windows gives it: `code` — the physical key, `keyCode` — the virtual key */
const ev = (key: string, o: Partial<KeyFacts> = {}): KeyFacts => {
  const letter = /^[a-z]$/i.test(key) ? key.toUpperCase() : null;
  return {
    type: 'keydown',
    key,
    code: letter ? `Key${letter}` : key === 'Alt' ? 'AltLeft' : key,
    keyCode: letter ? (LETTER[letter] ?? letter.charCodeAt(0)) : key === 'Alt' ? 18 : key === 'F4' ? 115 : 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: key === 'Alt' && (o.type ?? 'keydown') === 'keydown',
    metaKey: false,
    isComposing: false,
    ...o,
  };
};
const APP = true;
const TAB = false;

describe('Esc on the Mac (T-319)', () => {
  it('only a plain key press, independent of display-mode', () => {
    expect(macEscape(ev('Escape'), true)).toBe(true);
    expect(macEscape(ev('Escape'), false)).toBe(false);
    expect(macEscape(ev('Enter'), true)).toBe(false);
    for (const o of [{ type: 'keyup' }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      expect(macEscape(ev('Escape', o), true)).toBe(false);
    }
  });

  it('cancels the browser key and requests dismissal exactly once, respecting a veto', () => {
    const key = new Event('keydown', { cancelable: true });
    const dialog = { open: true, requestClose: vi.fn(), close: vi.fn() };
    dismissDialog(key, dialog as unknown as HTMLDialogElement);
    expect(key.defaultPrevented).toBe(true);
    expect(dialog.requestClose).toHaveBeenCalledOnce();
    expect(dialog.close).not.toHaveBeenCalled();
  });

  it('on older Safari cancel can still keep the dialog open, and close restores focus otherwise', () => {
    const dialog = Object.assign(new EventTarget(), { open: true, close: vi.fn() });
    dialog.addEventListener('cancel', (e) => e.preventDefault(), { once: true });
    const press = () => dismissDialog(new Event('keydown', { cancelable: true }), dialog as unknown as HTMLDialogElement);
    press();
    expect(dialog.close).not.toHaveBeenCalled();
    press();
    expect(dialog.close).toHaveBeenCalledOnce();
  });
});

describe('appWindowKey: the browser shortcuts of an app window', () => {
  it('a browser tab keeps every key as it was', () => {
    for (const e of [ev('w', { ctrlKey: true }), ev('W', { ctrlKey: true, shiftKey: true }), ev('Alt'), ev('Alt', { type: 'keyup' }), ev('F4', { altKey: true })]) {
      expect(appWindowKey(e, false, TAB)).toBe('pass');
      expect(appWindowKey(e, true, TAB)).toBe('pass');
    }
  });

  it('Ctrl+W / Ctrl+N / Ctrl+T: cancelled outside the terminal, left to xterm (^W ^N ^T to Claude Code) inside it', () => {
    for (const k of ['w', 'n', 't']) {
      expect(appWindowKey(ev(k, { ctrlKey: true }), false, APP)).toBe('block');
      expect(appWindowKey(ev(k, { ctrlKey: true }), true, APP)).toBe('pass');
    }
  });

  it('Ctrl+Shift+W / N / T: cancelled anywhere — xterm leaves them to the browser', () => {
    for (const k of ['W', 'N', 'T']) {
      expect(appWindowKey(ev(k, { ctrlKey: true, shiftKey: true }), false, APP)).toBe('block');
      expect(appWindowKey(ev(k, { ctrlKey: true, shiftKey: true }), true, APP)).toBe('block');
    }
  });

  it('a lone Alt is cancelled on press and on release, anywhere; Alt with Ctrl/Shift (AltGr, the layout switch) is not', () => {
    expect(appWindowKey(ev('Alt'), false, APP)).toBe('block');
    expect(appWindowKey(ev('Alt', { type: 'keyup' }), false, APP)).toBe('block');
    expect(appWindowKey(ev('Alt'), true, APP)).toBe('block');
    expect(appWindowKey(ev('Alt', { type: 'keyup' }), true, APP)).toBe('block');
    expect(appWindowKey(ev('Alt', { ctrlKey: true }), false, APP)).toBe('pass');
    expect(appWindowKey(ev('Alt', { shiftKey: true }), false, APP)).toBe('pass');
    expect(appWindowKey(ev('AltGraph', { ctrlKey: true, altKey: true }), false, APP)).toBe('pass');
  });

  it('Alt+F4 belongs to the browser (it closes the window): xterm must let it go; its key-up and Ctrl+Alt+F4 are untouched', () => {
    expect(appWindowKey(ev('F4', { altKey: true }), true, APP)).toBe('browser');
    expect(appWindowKey(ev('F4', { altKey: true }), false, APP)).toBe('browser');
    expect(appWindowKey(ev('F4', { altKey: true, type: 'keyup' }), true, APP)).toBe('pass');
    expect(appWindowKey(ev('F4', { altKey: true, ctrlKey: true }), true, APP)).toBe('pass');
    expect(appWindowKey(ev('F4'), true, APP)).toBe('pass');
  });

  it("the board's own and the terminal's keys stay theirs", () => {
    expect(appWindowKey(ev('j', { ctrlKey: true }), false, APP)).toBe('pass'); // the dock
    expect(appWindowKey(ev('c', { ctrlKey: true }), true, APP)).toBe('pass'); // ^C
    expect(appWindowKey(ev('C', { ctrlKey: true, shiftKey: true }), true, APP)).toBe('pass'); // copy
    expect(appWindowKey(ev('w'), false, APP)).toBe('pass'); // typing
    expect(appWindowKey(ev('w', { ctrlKey: true, altKey: true }), false, APP)).toBe('pass');
    expect(appWindowKey(ev('w', { ctrlKey: true, type: 'keyup' }), false, APP)).toBe('pass');
    expect(appWindowKey(ev('Enter', { ctrlKey: true }), true, APP)).toBe('pass');
  });

  it('a layout other than Latin: the physical key and the virtual key both count (Russian Ц is W)', () => {
    expect(appWindowKey(ev('ц', { ctrlKey: true, code: 'KeyW', keyCode: 87 }), false, APP)).toBe('block');
    // Dvorak: the virtual key W sits elsewhere — Chrome's shortcut follows the virtual key
    expect(appWindowKey(ev('w', { ctrlKey: true, code: 'Comma', keyCode: 87 }), false, APP)).toBe('block');
  });

  it('nothing during IME composition', () => {
    expect(appWindowKey(ev('Alt', { isComposing: true }), false, APP)).toBe('pass');
    expect(appWindowKey(ev('w', { ctrlKey: true, isComposing: true }), false, APP)).toBe('pass');
  });
});

describe('the app window by display-mode', () => {
  const only = (mode: string) => (q: string) => ({ matches: q === `(display-mode: ${mode})` });

  it('standalone (the installed app, chrome --app=), minimal-ui and window-controls-overlay are app windows; a tab is not', () => {
    expect(displayMode(only('standalone'))).toBe('standalone');
    expect(displayMode(only('minimal-ui'))).toBe('minimal-ui');
    expect(displayMode(only('window-controls-overlay'))).toBe('window-controls-overlay');
    expect(displayMode(only('browser'))).toBe('browser');
    expect(displayMode(undefined)).toBe('browser');
    for (const m of ['standalone', 'minimal-ui', 'window-controls-overlay'] as const) expect(isAppMode(m, false)).toBe(true);
    expect(isAppMode('browser', true)).toBe(false);
  });

  it('fullscreen keeps what the window was before it: an app window stays one, a tab stays a tab', () => {
    expect(displayMode(only('fullscreen'))).toBe('fullscreen');
    expect(isAppMode('fullscreen', true)).toBe(true);
    expect(isAppMode('fullscreen', false)).toBe(false);
  });
});
