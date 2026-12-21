/**
 * The board in a window of its own — the installed app (PWA) or `chrome --app=` — instead of a browser tab (ui/design/app-window.md).
 *
 * Such a window reserves no keys («In Apps mode, no keys are reserved», chromium browser_command_controller.cc): every
 * key reaches the page first, and what the page does not cancel the browser runs — Ctrl+W closes the window, Ctrl+N and
 * Ctrl+T open a browser window, Ctrl+Shift+W closes the window, Ctrl+Shift+N opens an incognito one, Ctrl+Shift+T
 * reopens a closed tab, a lone Alt (press and release) moves the focus to the window's «⋮» menu and the next keys go
 * there. In a tab the browser takes those shortcuts before the page. Esc on a Mac is handled in both kinds of window.
 */
import { deviceOs } from '../remote/device';

// The Mac's green window button is independent of the page's Fullscreen API and of how QED was opened.
export const MAC = typeof navigator !== 'undefined' && deviceOs({ ua: navigator.userAgent, touch: navigator.maxTouchPoints }) === 'Mac';

export function macEscape(e: KeyFacts, mac = MAC): boolean {
  return mac && e.type === 'keydown' && e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
}

/** Cancelling Esc also cancels the browser's own dismissal of a modal. Keep its cancel veto and focus restoration. */
export function dismissDialog(e: Event, dialog: HTMLDialogElement): void {
  e.preventDefault();
  if (!dialog.open) return;
  if (typeof dialog.requestClose === 'function') dialog.requestClose();
  // Safari 16 has showModal and close but no requestClose.
  else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
}

/** `display-mode` of a window without tabs: the installed app (any display it asks for) and `chrome --app=` (standalone). */
export const APP_DISPLAY_MODES = ['standalone', 'minimal-ui', 'window-controls-overlay'] as const;
export type DisplayMode = (typeof APP_DISPLAY_MODES)[number] | 'fullscreen' | 'browser';

type Matcher = (query: string) => { matches: boolean };

/** One MediaQueryList per query: its `matches` follows the window, and a key press reads it without parsing the query again. */
const lists = new Map<string, MediaQueryList>();
const liveMatch: ((query: string) => MediaQueryList) | undefined =
  typeof matchMedia === 'function'
    ? (query) => {
        let l = lists.get(query);
        if (!l) lists.set(query, (l = matchMedia(query)));
        return l;
      }
    : undefined;

/** The window's display mode now (the `display-mode` media query); 'browser' without matchMedia (tests, old engines). */
export function displayMode(match: Matcher | undefined = liveMatch): DisplayMode {
  if (!match) return 'browser';
  for (const mode of ['fullscreen', ...APP_DISPLAY_MODES] as const) if (match(`(display-mode: ${mode})`).matches) return mode;
  return 'browser';
}

/**
 * An app window or not. Fullscreen (F11) reports `fullscreen` in an app window and in a tab alike, and Chrome then hands
 * the keys to the page in both — so a fullscreen window stays what it was before (`before`): an app window keeps its
 * keys, a tab stays a tab (Alt+F4 let through there could close every tab of the browser window).
 */
export function isAppMode(mode: DisplayMode, before: boolean): boolean {
  return mode === 'fullscreen' ? before : (APP_DISPLAY_MODES as readonly string[]).includes(mode);
}

/** whether the window was an app window the last time it was not fullscreen */
let appBefore = false;

/** The board is in an app window now. Asked at each key: a tab can move into an app window and back. */
export function isAppWindow(): boolean {
  const mode = displayMode();
  const app = isAppMode(mode, appBefore);
  if (mode !== 'fullscreen') appBefore = app;
  return app;
}

/** Follows the display mode from the start (the last mode before F11 decides what a fullscreen window is). */
export function watchDisplayMode(): () => void {
  isAppWindow();
  if (!liveMatch) return () => {};
  const watched = [...APP_DISPLAY_MODES, 'fullscreen'].map((mode) => liveMatch(`(display-mode: ${mode})`));
  const update = (): void => void isAppWindow();
  for (const l of watched) l.addEventListener('change', update);
  return () => {
    for (const l of watched) l.removeEventListener('change', update);
  };
}

/**
 * What a key gets in an app window:
 * - `block` — the page cancels it (preventDefault): the browser would close the window, open another one or take the focus;
 * - `browser` — the browser's: xterm must not take it (the terminal's key handler lets it go);
 * - `pass` — as everywhere.
 */
export type AppKey = 'block' | 'browser' | 'pass';
export type KeyFacts = Pick<KeyboardEvent, 'type' | 'key' | 'code' | 'keyCode' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing'>;

/**
 * The letter of a key as Chrome's shortcuts see it on Windows (the virtual key: `keyCode`) and as the board's own
 * shortcuts do (the physical key: `code`) — either one: on Russian and English layouts they agree, on others (Dvorak)
 * a shortcut of the browser must not slip through.
 */
function letterIs(ev: KeyFacts, letter: string): boolean {
  return ev.code === `Key${letter}` || ev.keyCode === letter.charCodeAt(0);
}

/** The decision for one key event; `inTerminal` — the focus is in a terminal (xterm). Outside an app window — always `pass`. */
export function appWindowKey(ev: KeyFacts, inTerminal: boolean, appWindow: boolean): AppKey {
  if (!appWindow || ev.isComposing) return 'pass';
  const { ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta } = ev;
  const keydown = ev.type === 'keydown';
  // Alt+F4 closes the window; in the terminal xterm would send it as ESC[1;3S and cancel it
  if (keydown && alt && !ctrl && !shift && !meta && ev.key === 'F4') return 'browser';
  // a lone Alt: its press and its release would move the focus to the «⋮» menu; Alt with another key stays as it is
  // (Alt+F4 closes the window, Alt+Tab is Windows'); the press of Alt itself has `altKey`, its release does not
  if (ev.key === 'Alt' && !ctrl && !shift && !meta) return keydown || ev.type === 'keyup' ? 'block' : 'pass';
  if (!keydown || !ctrl || alt || meta) return 'pass';
  if (!letterIs(ev, 'W') && !letterIs(ev, 'N') && !letterIs(ev, 'T')) return 'pass';
  // Ctrl+Shift+W closes the window, Ctrl+Shift+N opens an incognito window, Ctrl+Shift+T a closed tab — anywhere:
  // xterm sends nothing for them and leaves them to the browser
  if (shift) return 'block';
  // Ctrl+W / Ctrl+N / Ctrl+T: in the terminal xterm sends them to Claude Code (^W ^N ^T) and cancels them itself (on the
  // PC Ctrl+W never gets there: the board's shortcut takes it first — a new chat, lib/dockplace.ts, T-214);
  // elsewhere the browser would close the window or open another one
  return inTerminal ? 'pass' : 'block';
}
