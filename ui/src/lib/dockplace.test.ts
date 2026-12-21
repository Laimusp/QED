import { describe, expect, it } from 'vitest';
import {
  BOARD_MIN,
  DOCK_W_DEFAULT,
  DOCK_W_MIN,
  RIGHT_MIN_WINDOW,
  clampDockWidth,
  dockLayout,
  dockWidthMax,
  neighbourTab,
  newChatHint,
  panelFloats,
  parseDockPlace,
  sessionOnScreen,
  shortcutOf,
  startDockWidth,
} from './dockplace';

describe('the place of the panel', () => {
  it('reads the kept place; anything else — «Снизу», as before the choice', () => {
    expect(parseDockPlace('right')).toBe('right');
    expect(parseDockPlace('tab')).toBe('tab');
    expect(parseDockPlace(null)).toBe('bottom');
    expect(parseDockPlace('left')).toBe('bottom');
  });

  it('«Справа» needs the board’s columns and the narrowest column: 1220', () => {
    expect(BOARD_MIN).toBe(820);
    expect(RIGHT_MIN_WINDOW).toBe(1220);
    const at = (place: 'bottom' | 'right' | 'tab', wide: boolean, open = true) => dockLayout(place, { phone: false, sessions: false, wide, open });
    expect(at('right', true)).toBe('right');
    expect(at('right', false)).toBe('bottom');
    // folded: its bar of tabs stays on screen under the board
    expect(at('right', true, false)).toBe('bottom');
    expect(at('tab', true)).toBe('tab');
    expect(at('bottom', true)).toBe('bottom');
  });

  it('the phone keeps its own layout; «Сессии» covers every place', () => {
    expect(dockLayout('tab', { phone: true, sessions: true, wide: true, open: true })).toBe('phone');
    expect(dockLayout('right', { phone: false, sessions: true, wide: true, open: false })).toBe('sessions');
  });
});

describe('the width of the right column', () => {
  it('800 until dragged; a broken or too narrow saved width — the default', () => {
    expect(startDockWidth(null)).toBe(DOCK_W_DEFAULT);
    expect(startDockWidth('abc')).toBe(DOCK_W_DEFAULT);
    expect(startDockWidth('300')).toBe(DOCK_W_DEFAULT);
    expect(startDockWidth('912.4')).toBe(912);
  });

  it('400 … half the window, and the board’s 820 always left', () => {
    expect(DOCK_W_MIN).toBe(400);
    expect(dockWidthMax(2560)).toBe(1280);
    expect(dockWidthMax(1920)).toBe(960);
    expect(dockWidthMax(1500)).toBe(680);
    expect(dockWidthMax(1220)).toBe(DOCK_W_MIN);
    expect(clampDockWidth(800, 2560)).toBe(800);
    expect(clampDockWidth(2000, 1920)).toBe(960);
    expect(clampDockWidth(100, 1920)).toBe(DOCK_W_MIN);
    expect(clampDockWidth(450, 1920)).toBe(450);
    expect(clampDockWidth(800, 1500)).toBe(680);
  });

  it('on Full HD the task’s panel floats over the board; on QHD it stands beside it', () => {
    expect(panelFloats('right', 1920, 800)).toBe(true);
    expect(panelFloats('right', 2560, 800)).toBe(false);
    // the column dragged wide on QHD: 2560 − 1280 = 1280 ≥ 1220
    expect(panelFloats('right', 2560, 2000)).toBe(false);
    // narrowed to the edge on Full HD: 1920 − 400 = 1520 ≥ 1220 — the panel beside, the board 1120 holds «Отменённые» open
    expect(panelFloats('right', 1920, 400)).toBe(false);
    expect(panelFloats('bottom', 1920, 800)).toBe(false);
  });
});

describe('the session on screen', () => {
  const base = { active: 's1', open: true, place: 'bottom' as const, sessions: false, phone: false };
  it('the panel open — its active session; folded — none', () => {
    expect(sessionOnScreen(base)).toBe('s1');
    expect(sessionOnScreen({ ...base, open: false })).toBe(null);
    expect(sessionOnScreen({ ...base, active: null })).toBe(null);
  });
  it('«Только вкладка»: none on the board, the active one in «Сессии» (folded or not)', () => {
    expect(sessionOnScreen({ ...base, place: 'tab' })).toBe(null);
    expect(sessionOnScreen({ ...base, place: 'tab', sessions: true, open: false })).toBe('s1');
  });
  it('the phone: its open panel, whatever the place', () => {
    expect(sessionOnScreen({ ...base, place: 'tab', phone: true })).toBe('s1');
    expect(sessionOnScreen({ ...base, sessions: true, phone: true, open: false })).toBe(null);
  });
});

describe('Ctrl+PgUp / Ctrl+PgDn', () => {
  it('the neighbour round the ends; none active — the first or the last', () => {
    expect(neighbourTab(['a', 'b', 'c'], 'b', 1)).toBe('c');
    expect(neighbourTab(['a', 'b', 'c'], 'c', 1)).toBe('a');
    expect(neighbourTab(['a', 'b', 'c'], 'a', -1)).toBe('c');
    expect(neighbourTab(['a', 'b', 'c'], null, 1)).toBe('a');
    expect(neighbourTab(['a', 'b', 'c'], 'gone', -1)).toBe('c');
    expect(neighbourTab([], 'a', 1)).toBe(null);
  });
});

describe('the board’s keys', () => {
  const key = (code: string, mods: Partial<Record<'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey', boolean>> = {}) => ({
    code,
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...mods,
  });
  it('Ctrl+Tab and Ctrl+Shift+F — «Сессии», in the terminal too', () => {
    expect(shortcutOf(key('Tab'), true)).toEqual({ kind: 'sessions' });
    expect(shortcutOf(key('KeyF', { shiftKey: true }), true)).toEqual({ kind: 'sessions' });
    // Ctrl+Shift+Tab stays as it is
    expect(shortcutOf(key('Tab', { shiftKey: true }), false)).toBe(null);
  });
  it('Ctrl+1..9, Ctrl+PgUp / Ctrl+PgDn — sessions', () => {
    expect(shortcutOf(key('Digit3'), true)).toEqual({ kind: 'tab', index: 2 });
    expect(shortcutOf(key('PageUp'), true)).toEqual({ kind: 'neighbour', step: -1 });
    expect(shortcutOf(key('PageDown'), false)).toEqual({ kind: 'neighbour', step: 1 });
  });
  it('Ctrl+J folds the panel except in the terminal (Claude Code’s new line); Ctrl+` everywhere', () => {
    expect(shortcutOf(key('KeyJ'), false)).toEqual({ kind: 'dock' });
    expect(shortcutOf(key('KeyJ'), true)).toBe(null);
    expect(shortcutOf(key('Backquote'), true)).toEqual({ kind: 'dock' });
  });
  it('Ctrl+Q — a new chat (T-152), in the terminal too, by the physical key whatever the layout', () => {
    expect(shortcutOf(key('KeyQ'), false)).toEqual({ kind: 'chat', other: false });
    expect(shortcutOf(key('KeyQ'), true)).toEqual({ kind: 'chat', other: false });
    expect(shortcutOf(key('KeyQ', { ctrlKey: false }), false)).toBe(null);
  });
  it('Ctrl+W — a chat of the other kind (T-214), in the terminal too, by the physical key («ц» on the Russian layout)', () => {
    expect(shortcutOf(key('KeyW'), false)).toEqual({ kind: 'chat', other: true });
    expect(shortcutOf(key('KeyW'), true)).toEqual({ kind: 'chat', other: true });
    expect(shortcutOf(key('KeyW', { ctrlKey: false }), false)).toBe(null);
    expect(shortcutOf(key('KeyW', { altKey: true }), false)).toBe(null);
    // Ctrl+Shift+W stays the app window's guard (lib/appwindow.ts), Ctrl+Shift+Q is nothing
    expect(shortcutOf(key('KeyW', { shiftKey: true }), false)).toBe(null);
    expect(shortcutOf(key('KeyQ', { shiftKey: true }), false)).toBe(null);
    expect(shortcutOf(key('KeyF', { shiftKey: true }), true)).toEqual({ kind: 'sessions' });
  });
  it('«+» names the chat it opens and both keys (T-214)', () => {
    expect(newChatHint(true)).toEqual({ label: 'Новый чат без проекта', title: 'Новый чат без проекта (Ctrl+Q)\nВ проекте — Ctrl+W' });
    expect(newChatHint(false)).toEqual({ label: 'Новый чат без задачи', title: 'Новый чат без задачи (Ctrl+Q)\nБез проекта — Ctrl+W' });
  });
  it('without Ctrl, or with Alt — none of the board’s', () => {
    expect(shortcutOf(key('Tab', { ctrlKey: false }), false)).toBe(null);
    expect(shortcutOf(key('Tab', { altKey: true }), false)).toBe(null);
    expect(shortcutOf(key('KeyC'), false)).toBe(null);
  });
});
