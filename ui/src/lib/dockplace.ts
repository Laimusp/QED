/**
 * Where the PC keeps the panel of terminals (T-108, ui/design/sessions.md): under the board, right of it, or nowhere on the
 * board — the sessions only in «Сессии» of the header. Chosen in the settings, kept by this browser; the phone never
 * reads it. Pure functions — the tests run in node.
 */

/** «Снизу» · «Справа» · «Только вкладка». */
export type DockPlace = 'bottom' | 'right' | 'tab';
export const DOCK_PLACES: readonly DockPlace[] = ['bottom', 'right', 'tab'];
/** «Снизу» — as before the choice came: a board that never chose keeps its dock where it was. */
export const DEFAULT_DOCK_PLACE: DockPlace = 'bottom';

/** The place the browser kept (`localStorage`); anything else — the default. */
export function parseDockPlace(raw: string | null | undefined): DockPlace {
  return DOCK_PLACES.find((p) => p === raw) ?? DEFAULT_DOCK_PLACE;
}

/**
 * The right column: no narrower than the task's panel — the chat in its narrow mode (under 560, as on a phone), a
 * terminal of ≈ 45 columns. 600 left a Full HD board 920 beside the task's panel (T-109).
 */
export const DOCK_W_MIN = 400;
/** …and this wide until dragged: the chat's whole column of 760 with air, the board 1760 of 2560 and 1120 of 1920. */
export const DOCK_W_DEFAULT = 800;
/** What the board needs beside it: three columns of 260 (`--col-min`) and the folded «Отменённые» of 40. */
export const BOARD_MIN = 3 * 260 + 40;
/** A narrower window has no room for the board and the right column: the panel goes under the board. */
export const RIGHT_MIN_WINDOW = BOARD_MIN + DOCK_W_MIN;
export const RIGHT_QUERY = `(min-width: ${RIGHT_MIN_WINDOW}px)`;

/** The widest the right column gets in this window: half of it, and never so wide the board's columns do not fit. */
export function dockWidthMax(windowWidth: number): number {
  return Math.max(DOCK_W_MIN, Math.min(Math.floor(windowWidth / 2), windowWidth - BOARD_MIN));
}

/** A width within this window's bounds. */
export function clampDockWidth(width: number, windowWidth: number): number {
  return Math.min(dockWidthMax(windowWidth), Math.max(DOCK_W_MIN, Math.round(width)));
}

/** The width the person dragged (`saved`); none or broken — the default. The window clamps it when drawn. */
export function startDockWidth(saved: string | null): number {
  const w = saved === null ? NaN : Number(saved);
  return Number.isFinite(w) && w >= DOCK_W_MIN ? Math.round(w) : DOCK_W_DEFAULT;
}

/**
 * What the screen shows: `phone` — the phone's own layout (it ignores the place); `sessions` — «Сессии» over the whole
 * screen under the header; else where the panel stands. «Справа» in a window narrower than RIGHT_MIN_WINDOW, and
 * folded (its bar of tabs stays on screen), stands under the board.
 */
export type DockLayout = 'phone' | 'sessions' | DockPlace;

export function dockLayout(place: DockPlace, o: { phone: boolean; sessions: boolean; wide: boolean; open: boolean }): DockLayout {
  if (o.phone) return 'phone';
  if (o.sessions) return 'sessions';
  if (place === 'right' && (!o.wide || !o.open)) return 'bottom';
  return place;
}

/** The task's panel beside the board (`--panel-w`). */
export const PANEL_W = 400;

/**
 * «Справа» leaves the board too narrow for its columns and the task's panel side by side (Full HD: 1920 − 800 = 1120 <
 * 820 + 400): the panel floats over the board, as in a narrow window.
 */
export function panelFloats(layout: DockLayout, windowWidth: number, dockWidth: number): boolean {
  return layout === 'right' && windowWidth - clampDockWidth(dockWidth, windowWidth) < BOARD_MIN + PANEL_W;
}

/**
 * The session whose chat or terminal is in front of the person: «Сессии» shows its active one; the panel — while open;
 * «Только вкладка» shows none on the board and the graph.
 */
export function sessionOnScreen(o: { active: string | null; open: boolean; place: DockPlace; sessions: boolean; phone: boolean }): string | null {
  if (!o.active) return null;
  if (o.phone) return o.open ? o.active : null;
  if (o.sessions) return o.active;
  return o.place !== 'tab' && o.open ? o.active : null;
}

/** The tab `step` places from the active one, round the ends (Ctrl+PgUp −1, Ctrl+PgDn +1); none open — null. */
export function neighbourTab(tabs: readonly string[], active: string | null, step: number): string | null {
  if (!tabs.length) return null;
  const i = active ? tabs.indexOf(active) : -1;
  if (i < 0) return tabs[step > 0 ? 0 : tabs.length - 1];
  return tabs[(((i + step) % tabs.length) + tabs.length) % tabs.length];
}

/** The board's own keys, caught on the window before xterm and the chat's field (App.tsx). */
export type Shortcut =
  | { kind: 'tab'; index: number }
  | { kind: 'neighbour'; step: 1 | -1 }
  | { kind: 'dock' }
  | { kind: 'sessions' }
  /** a new chat: `other` — Ctrl+W, the other kind than Ctrl+Q and «+» (T-214, `newChatHint`) */
  | { kind: 'chat'; other: boolean };

type Keys = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>;

/**
 * Which shortcut a keydown is; null — none of the board's. Ctrl+J stays Claude Code's in the terminal (a new line);
 * Ctrl+Tab — the board's even there: xterm sends it as a plain Tab, Claude Code cannot tell them apart. Ctrl+Q — a new
 * chat without a task (T-152): the key next to Tab, for the left hand alone; Claude Code has no Ctrl+Q (2.1.316,
 * https://code.claude.com/docs/en/interactive-mode), nor has Chrome on Windows. The physical key (`code`): on the Russian layout
 * the letter is «й». Ctrl+W — a new chat of the other kind (T-214): the key next to Q under the same hand, which holds
 * Ctrl with the palm; it opens the chat where it belongs at once, no move after. The board takes it in the terminal too
 * (Claude Code's «delete back to whitespace» is gone there; Ctrl+Backspace deletes a word). It works where the page gets
 * the key first — the app window (lib/appwindow.ts): in a browser tab Chrome closes the tab before the page sees it.
 */
export function shortcutOf(e: Keys, inTerminal: boolean): Shortcut | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.shiftKey) return e.code === 'KeyF' ? { kind: 'sessions' } : null;
  if (/^Digit[1-9]$/.test(e.code)) return { kind: 'tab', index: Number(e.code.slice(5)) - 1 };
  if (e.code === 'Tab') return { kind: 'sessions' };
  if (e.code === 'KeyQ') return { kind: 'chat', other: false };
  if (e.code === 'KeyW') return { kind: 'chat', other: true };
  if (e.code === 'PageUp') return { kind: 'neighbour', step: -1 };
  if (e.code === 'PageDown') return { kind: 'neighbour', step: 1 };
  if (e.code === 'Backquote' || (e.code === 'KeyJ' && !inTerminal)) return { kind: 'dock' };
  return null;
}

/**
 * The «+» of a new chat and its keys by the setting «Ctrl+Q и «+» открывают чат» (`BoardSettings.chat_loose`, T-200,
 * T-214): `loose` — Ctrl+Q and «+» open a chat without a project. Ctrl+W opens the other kind: in the open project while
 * it is on, without a project while it is off. `label` — the button's name, `title` — its hint: the name and both keys.
 */
export function newChatHint(loose: boolean): { label: string; title: string } {
  const label = loose ? 'Новый чат без проекта' : 'Новый чат без задачи';
  return { label, title: `${label} (Ctrl+Q)\n${loose ? 'В проекте' : 'Без проекта'} — Ctrl+W` };
}
