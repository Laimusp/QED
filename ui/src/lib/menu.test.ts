import { describe, expect, it } from 'vitest';
import {
  PAST_CHATS_MAX_H,
  PHONE_EDGE,
  anchorMenuPlace,
  dropdownMenuPlace,
  menuPlace,
  menuWidth,
  pastChatsPlace,
  photoMenuPlace,
  pointMenuPlace,
  visibleViewport,
  type ColumnBox,
} from './menu';

// numbers of the stand: window 1220×800 with the panel, columns 260 (the box 259 wide, the thin bar 10 px)
const queue: ColumnBox = { left: 0, top: 161, width: 249, height: 318, bar: 10 }; // scrolls: the bar is there
const work: ColumnBox = { left: 260, top: 161, width: 259, height: 328, bar: 0 }; // no bar

/** the span a placed menu takes: right-aligned to «…» (btn.right), slid right by dx */
const span = (btnRight: number, width: number, dx: number) => [btnRight + dx - width, btnRight + dx];

describe('card menu width', () => {
  it('a 260 px column: 241 px with the bar and without it — the room for a bar that may come is kept', () => {
    expect(menuWidth(queue)).toEqual({ min: 241, max: 241, reserve: 0 });
    expect(menuWidth(work)).toEqual({ min: 241, max: 241, reserve: 10 });
  });
  it('a wide column: the menu keeps its own 260…320', () => {
    expect(menuWidth({ width: 466, bar: 0 })).toEqual({ min: 260, max: 320, reserve: 10 });
  });
});

describe('card menu place', () => {
  it('room under «…»: opens down, slid right so it stays off the column edge and off the bar', () => {
    const btn = { top: 189, bottom: 221, right: 0 + 12 + 225 - 8 }; // the top card of a queue with a bar
    const p = menuPlace(queue, btn, { width: 241, height: 68 });
    expect(p).toEqual({ up: false, dx: 16 });
    expect(span(btn.right, 241, p.dx)).toEqual([4, 245]); // inside 4…245 of the visible 0…249
  });

  it('no room under it but room above (the lowest card of a column without a bar): opens up; a bar coming later keeps it inside', () => {
    const btn = { top: 327, bottom: 359, right: 260 + 12 + 235 - 8 };
    const p = menuPlace(work, btn, { width: 241, height: 160 });
    expect(p).toEqual({ up: true, dx: 16 });
    expect(span(btn.right, 241, p.dx)).toEqual([274, 515]); // inside 264…515 of 260…519
    // the bar shows up while the menu is open: cards 235 → 225, «…» moves 10 px left, the menu with it
    expect(span(btn.right - 10, 241, p.dx)).toEqual([264, 505]); // inside 264…505 of 260…509
  });

  it('room on neither side: the side with more room, as high as that room (it scrolls inside)', () => {
    const col: ColumnBox = { left: 0, top: 100, width: 249, height: 200, bar: 10 };
    expect(menuPlace(col, { top: 180, bottom: 212, right: 229 }, { width: 241, height: 160 })).toEqual({ up: false, dx: 16, maxH: 84 });
    expect(menuPlace(col, { top: 200, bottom: 232, right: 229 }, { width: 241, height: 160 })).toEqual({ up: true, dx: 16, maxH: 96 });
  });

  it('a wide column with room on the left: no slide', () => {
    expect(menuPlace({ left: 0, top: 0, width: 466, height: 600, bar: 0 }, { top: 100, bottom: 132, right: 446 }, { width: 300, height: 140 })).toEqual({ up: false, dx: 0 });
  });
});

describe('menu at the pointer', () => {
  const view = { width: 1440, height: 900 };
  const menu = { width: 300, height: 400 };

  it('room right and down: its corner at the pointer', () => {
    expect(pointMenuPlace(view, { x: 200, y: 150 }, menu)).toEqual({ left: 200, top: 150, up: false });
  });

  it('near the right edge: to the left of the pointer; near the bottom: above it', () => {
    expect(pointMenuPlace(view, { x: 1300, y: 700 }, menu)).toEqual({ left: 1000, top: 300, up: true });
  });

  it('fits neither below nor above: pressed to the bottom edge, inside the window', () => {
    expect(pointMenuPlace({ width: 1440, height: 600 }, { x: 200, y: 350 }, menu)).toEqual({ left: 200, top: 196, up: false });
  });

  it('no room on either side of the pointer: pressed to the right edge, inside the window', () => {
    expect(pointMenuPlace({ width: 500, height: 900 }, { x: 250, y: 100 }, menu)).toEqual({ left: 196, top: 100, up: false });
    expect(pointMenuPlace({ width: 320, height: 900 }, { x: 250, y: 100 }, menu)).toEqual({ left: 16, top: 100, up: false });
  });

  it('taller than the window: as high as the window, scrolls inside', () => {
    expect(pointMenuPlace({ width: 1440, height: 300 }, { x: 200, y: 150 }, menu)).toEqual({ left: 200, top: 4, up: false, maxH: 292 });
  });

  it('touch double-tap (T-355): centres around tap, offsets vertically, respects PHONE_EDGE and visualViewport', () => {
    const phone = { left: 0, top: 0, width: 390, height: 844 };
    const small = { width: 300, height: 80 };
    const opts = { bottomEdge: PHONE_EDGE, offsetY: 8, centerX: true };
    // centre tap: centred horizontally, opens 8 px below tap
    expect(pointMenuPlace(phone, { x: 195, y: 300 }, small, opts)).toEqual({ left: 45, top: 308, up: false });
    // tap near left edge: clamped 4 px from left
    expect(pointMenuPlace(phone, { x: 40, y: 300 }, small, opts)).toEqual({ left: 4, top: 308, up: false });
    // tap near right edge (user bubble): clamped 4 px from right
    expect(pointMenuPlace(phone, { x: 350, y: 300 }, small, opts)).toEqual({ left: 86, top: 308, up: false });
    // tap near bottom (inside PHONE_EDGE = 16): flips 8 px above tap
    expect(pointMenuPlace(phone, { x: 195, y: 760 }, small, opts)).toEqual({ left: 45, top: 672, up: true });
    // Safari iOS shifted visualViewport
    const safari = { left: 0, top: 120, width: 390, height: 420 };
    expect(pointMenuPlace(safari, { x: 195, y: 480 }, small, opts)).toEqual({ left: 45, top: 392, up: true });
    expect(pointMenuPlace(safari, { x: 195, y: 130 }, small, opts)).toEqual({ left: 45, top: 138, up: false });
  });
});

describe('menu under «…» (a phone)', () => {
  // a phone 393×851: «…» 32 px at the right of a card, 12 px from the screen's edge
  const phone = { width: 393, height: 851 };
  const menu = { width: 300, height: 520 };
  const btn = (top: number) => ({ top, bottom: top + 32, right: 381 });

  it('room under «…»: right-aligned to it, under it', () => {
    expect(anchorMenuPlace(phone, btn(150), menu)).toEqual({ left: 81, top: 186, up: false });
  });

  it('no room under it: above it, not over «…»', () => {
    expect(anchorMenuPlace(phone, btn(700), menu)).toEqual({ left: 81, top: 176, up: true });
  });

  it('room under it only within the 16 px kept off the rounded bottom corners: not there — pressed 16 px off the bottom', () => {
    // under «…» it would end at 322 + 4 + 520 = 846 of 851
    expect(anchorMenuPlace(phone, btn(290), menu)).toEqual({ left: 81, top: 315, up: false });
  });

  it('room on neither side: pressed to the bottom edge, 16 px off it, the whole list in view', () => {
    expect(anchorMenuPlace(phone, btn(400), menu)).toEqual({ left: 81, top: 315, up: false });
  });

  it('«…» further left than the menu is wide: kept 4 px off the left edge', () => {
    expect(anchorMenuPlace(phone, { top: 150, bottom: 182, right: 200 }, menu)).toEqual({ left: 4, top: 186, up: false });
  });

  it('taller than the screen: as high as the screen, scrolls inside', () => {
    expect(anchorMenuPlace({ width: 393, height: 400 }, btn(150), menu)).toEqual({ left: 81, top: 4, up: false, maxH: 380 });
  });
});

describe('photo menu over left button (T-310)', () => {
  const phone = { width: 390, height: 844 };
  const menu = { width: 220, height: 100 };

  it('opens above the button aligned to its left edge when room exists (phone sheet above keyboard)', () => {
    expect(photoMenuPlace(phone, { left: 18, top: 420, bottom: 460 }, menu)).toEqual({ left: 18, top: 316, up: true });
  });

  it('flips below the button when near the top of the screen (top task bar on a tablet)', () => {
    expect(photoMenuPlace({ width: 1024, height: 768 }, { left: 900, top: 60, bottom: 92 }, menu)).toEqual({ left: 800, top: 96, up: false });
  });

  it('respects visualViewport offsetTop on iOS Safari when keyboard shifts the viewport', () => {
    expect(photoMenuPlace({ left: 0, top: 100, width: 390, height: 400 }, { left: 18, top: 160, bottom: 200 }, menu)).toEqual({ left: 18, top: 204, up: false });
  });
});

describe('anchorMenuPlace preferUp & visualViewport (T-325 phone «+ Чат»)', () => {
  const phone = { width: 390, height: 844 };
  const menu = { width: 260, height: 180 };

  it('opens above bottom «+ Чат» right-aligned to the button', () => {
    expect(anchorMenuPlace(phone, { top: 788, bottom: 828, right: 374 }, menu, { preferUp: true })).toEqual({ left: 114, top: 604, up: true });
  });

  it('opens above «+ Чат» in top-dropped SessionPicker when room exists above, else flips below', () => {
    expect(anchorMenuPlace(phone, { top: 264, bottom: 304, right: 374 }, menu, { preferUp: true })).toEqual({ left: 114, top: 80, up: true });
    expect(anchorMenuPlace(phone, { top: 150, bottom: 190, right: 374 }, menu, { preferUp: true })).toEqual({ left: 114, top: 194, up: false });
  });

  it('respects Safari iOS visualViewport offsetTop and height with PHONE_EDGE', () => {
    const safariView = { left: 0, top: 120, width: 390, height: 420 };
    // above button: 260 - 4 - 180 = 76 < ceiling (124) → flips below at 304 (304 + 180 = 484 <= floor 524)
    expect(anchorMenuPlace(safariView, { top: 260, bottom: 300, right: 374 }, menu, { preferUp: true })).toEqual({ left: 114, top: 304, up: false });
    // bottom of shifted viewport: opens above inside shifted viewport
    expect(anchorMenuPlace(safariView, { top: 480, bottom: 520, right: 374 }, menu, { preferUp: true })).toEqual({ left: 114, top: 296, up: true });
  });

  it('visibleViewport follows visualViewport unless pinch-zoomed or absent', () => {
    expect(visibleViewport({ innerWidth: 390, innerHeight: 844, visualViewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 80, scale: 1 } })).toEqual({
      left: 0,
      top: 80,
      width: 390,
      height: 500,
    });
    expect(visibleViewport({ innerWidth: 390, innerHeight: 844, visualViewport: { width: 195, height: 422, offsetLeft: 40, offsetTop: 50, scale: 2 } })).toEqual({
      left: 0,
      top: 0,
      width: 390,
      height: 844,
    });
    expect(visibleViewport({ innerWidth: 390, innerHeight: 844 })).toEqual({ left: 0, top: 0, width: 390, height: 844 });
  });
});

describe('T-381: portaled PC dropdown menus in «Сессии» and dock', () => {
  it('dropdownMenuPlace opens below left-aligned across narrow «Сессии» edge and clamps to viewport', () => {
    const view = { width: 1440, height: 900 };
    const menu = { width: 224, height: 170 };
    // narrow 240 px SessionList: button at x=88, menu extends across x=240 into dock-main without clipping
    expect(dropdownMenuPlace(view, { left: 88, top: 56, bottom: 88 }, menu)).toEqual({ left: 88, top: 92, up: false });
    // near right edge of viewport: clamped inside MENU_AIR = 4
    expect(dropdownMenuPlace(view, { left: 1300, top: 56, bottom: 88 }, menu)).toEqual({ left: 1212, top: 92, up: false });
    // near bottom edge: flips upward above trigger
    expect(dropdownMenuPlace(view, { left: 88, top: 820, bottom: 852 }, menu)).toEqual({ left: 88, top: 646, up: true });
    // very short viewport: picks side with more room and scrolls with maxH
    expect(dropdownMenuPlace({ width: 1440, height: 220 }, { left: 88, top: 56, bottom: 88 }, menu)).toEqual({
      left: 88,
      top: 92,
      up: false,
      maxH: 124,
    });
    expect(dropdownMenuPlace({ width: 1440, height: 220 }, { left: 88, top: 160, bottom: 192 }, menu)).toEqual({
      left: 88,
      top: 4,
      up: true,
      maxH: 152,
    });
  });

  it('pastChatsPlace opens down from «Сессии», up from bottom dock, and clamps left in right dock', () => {
    const view = { width: 1440, height: 900 };
    // «Сессии» top header (300 px list): button near right edge at x=260, opens downward over dock-main
    expect(pastChatsPlace(view, { left: 260, top: 56, bottom: 88 })).toEqual({
      left: 260,
      down: true,
      top: 94,
      room: PAST_CHATS_MAX_H,
    });
    // bottom dock bar: opens upward anchored by bottom so async loading grows up without jumping
    expect(pastChatsPlace(view, { left: 410, top: 856, bottom: 888 })).toEqual({
      left: 410,
      down: false,
      bottom: 50,
      room: PAST_CHATS_MAX_H,
    });
    // right-side dock near viewport right edge: clamped 16 px inside right edge
    expect(pastChatsPlace(view, { left: 1120, top: 56, bottom: 88 })).toEqual({
      left: 1004,
      down: true,
      top: 94,
      room: PAST_CHATS_MAX_H,
    });
    // short window: caps room to free height with 160 px floor
    expect(pastChatsPlace({ width: 1440, height: 400 }, { left: 260, top: 56, bottom: 88 })).toEqual({
      left: 260,
      down: true,
      top: 94,
      room: 294,
    });
  });
});
