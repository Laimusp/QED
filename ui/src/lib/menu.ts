/**
 * Where the «…» menu of a card opens inside its column (Card.tsx, ui/design/task-kind.md). The column clips what sticks out of
 * it (it scrolls; the first one is also the board's edge), and whatever sticks out below its visible part grows its
 * scroll area: a scroll bar shows up, the cards narrow by its width and jump back when the menu closes. So the menu
 * stays inside the visible part of the column — `client*`, without the bar — and never makes a bar appear.
 */

/** `.menu.sm` of app.css: 260…320 wide. */
export const MENU_MIN = 260;
export const MENU_MAX = 320;
/** Air between a card menu and the edges of its column. */
export const MENU_AIR = 4;
/** «…» ↔ its menu (`top / bottom: calc(100% + 4px)` in app.css). */
export const MENU_GAP = 4;
/**
 * Room kept for the column's scroll bar while it has none: `scrollbar-width: thin` in Chrome on Windows is 10 px. The
 * same menu then fits whether the bar is there or shows up while the menu is open (the cards narrow, «…» moves left).
 */
export const SCROLLBAR = 10;
/**
 * A phone's rounded corners cut what stands on the bottom edge of the screen: it keeps 16 px off it (ui/design/phone.md,
 * «края экрана»). The top corners are under the status bar.
 */
export const PHONE_EDGE = 16;

/** The visible part of a column (`clientLeft/Top/Width/Height` on its box) and the width of the bar it has now. */
export interface ColumnBox {
  left: number;
  top: number;
  width: number;
  height: number;
  bar: number;
}

/** How wide a card menu may be in this column, and the room kept for a bar the column has not got yet. */
export function menuWidth(col: Pick<ColumnBox, 'width' | 'bar'>): { min: number; max: number; reserve: number } {
  const reserve = Math.max(0, SCROLLBAR - col.bar);
  const max = Math.max(0, Math.min(MENU_MAX, col.width - 2 * MENU_AIR - reserve));
  return { min: Math.min(MENU_MIN, max), max, reserve };
}

/**
 * Where the measured menu goes. Up or down: under «…» if it fits there, else above it; fits on neither side — on the
 * side with more room, as high as that room (`maxH`: it scrolls inside). Sideways: right-aligned to «…» and slid right
 * (`dx`) when it would stick out on the left, keeping on the left the same room for a bar that may come.
 */
export function menuPlace(col: ColumnBox, btn: { top: number; bottom: number; right: number }, menu: { width: number; height: number }): { up: boolean; dx: number; maxH?: number } {
  const { reserve } = menuWidth(col);
  const below = col.top + col.height - btn.bottom - MENU_GAP;
  const above = btn.top - col.top - MENU_GAP;
  const dx = Math.max(0, Math.ceil(col.left + MENU_AIR + reserve - (btn.right - menu.width)));
  if (menu.height <= below) return { up: false, dx };
  if (menu.height <= above) return { up: true, dx };
  const up = above > below;
  return { up, dx, maxH: Math.max(0, Math.floor(up ? above : below)) };
}

/**
 * Where the menu of the right mouse button or a touch double-tap goes (CardActions.tsx, RewindPoint.tsx,
 * ui/design/card-menu.md, ui/design/chat-rewind.md): its corner at the pointer, as a menu of the system opens — to the
 * right and down; no room on the right — it opens to the left of the pointer, no room below — above it. Fits on neither
 * side — pressed to the right (bottom) edge of the window, as near to its own place as the window lets; taller than the
 * window — as high as the window and scrolls inside (`maxH`). `view` — the window (`innerWidth/Height`) or
 * `visibleViewport` (`left`/`top` offsets on Safari iOS); `opts.bottomEdge` keeps room off a phone's rounded corners
 * (`PHONE_EDGE`), `opts.offsetY` clears the tapped point, and `opts.centerX` centres the menu around the tap horizontally.
 */
export function pointMenuPlace(
  view: { width: number; height: number; top?: number; left?: number },
  at: { x: number; y: number },
  menu: { width: number; height: number },
  opts?: { bottomEdge?: number; offsetY?: number; centerX?: boolean },
): { left: number; top: number; up: boolean; maxH?: number } {
  const vx = view.left ?? 0;
  const vy = view.top ?? 0;
  const bottomEdge = opts?.bottomEdge ?? MENU_AIR;
  const offsetY = opts?.offsetY ?? 0;
  const minLeft = vx + MENU_AIR;
  const maxLeft = Math.max(minLeft, vx + view.width - MENU_AIR - menu.width);
  let left: number;
  if (opts?.centerX) {
    left = Math.max(minLeft, Math.min(Math.round(at.x - menu.width / 2), maxLeft));
  } else if (at.x + menu.width <= vx + view.width - MENU_AIR) {
    left = Math.max(minLeft, at.x);
  } else if (at.x - menu.width >= minLeft) {
    left = at.x - menu.width;
  } else {
    left = maxLeft;
  }
  const ceiling = vy + MENU_AIR;
  const floor = vy + view.height - bottomEdge;
  if (menu.height > floor - ceiling) return { left, top: ceiling, up: false, maxH: Math.max(0, floor - ceiling) };
  const below = Math.max(ceiling, at.y + offsetY);
  if (below + menu.height <= floor) return { left, top: below, up: false };
  const above = at.y - offsetY - menu.height;
  if (above >= ceiling) return { left, top: above, up: true };
  return { left, top: Math.max(ceiling, floor - menu.height), up: false };
}

/**
 * Where the same menu goes when anchored to a right-edge button on a phone (CardActions.tsx «…», PhoneSessions.tsx
 * «+ Чат» T-325, ui/design/card-menu.md, ui/design/phone-sessions.md): right-aligned to `btn.right`; opens below then
 * above by default (or above then below when `opts.preferUp` is true, e.g. bottom buttons and `SessionPicker` footer);
 * fits on neither side — pressed to the floor, the whole list in view; taller than the viewport — scrolls inside
 * (`maxH`). Respects `PHONE_EDGE` at the bottom and optional `visualViewport` offsets (`top`, `left`) for Safari on iOS.
 */
export function anchorMenuPlace(
  view: { width: number; height: number; top?: number; left?: number },
  btn: { top: number; bottom: number; right: number },
  menu: { width: number; height: number },
  opts?: { preferUp?: boolean },
): { left: number; top: number; up: boolean; maxH?: number } {
  const vx = view.left ?? 0;
  const vy = view.top ?? 0;
  const minLeft = vx + MENU_AIR;
  const maxLeft = Math.max(minLeft, vx + view.width - MENU_AIR - menu.width);
  const left = Math.max(minLeft, Math.min(btn.right - menu.width, maxLeft));
  const ceiling = vy + MENU_AIR;
  const floor = vy + view.height - PHONE_EDGE;
  const preferUp = opts?.preferUp === true;
  if (menu.height > floor - ceiling) return { left, top: ceiling, up: preferUp, maxH: Math.max(0, floor - ceiling) };
  if (preferUp) {
    if (btn.top - MENU_GAP - menu.height >= ceiling) return { left, top: btn.top - MENU_GAP - menu.height, up: true };
    if (btn.bottom + MENU_GAP + menu.height <= floor) return { left, top: btn.bottom + MENU_GAP, up: false };
    return { left, top: Math.max(ceiling, floor - menu.height), up: true };
  }
  if (btn.bottom + MENU_GAP + menu.height <= floor) return { left, top: btn.bottom + MENU_GAP, up: false };
  if (btn.top - MENU_GAP - menu.height >= ceiling) return { left, top: btn.top - MENU_GAP - menu.height, up: true };
  return { left, top: Math.max(ceiling, floor - menu.height), up: false };
}

/**
 * Visible viewport box for fixed phone popups: follows `visualViewport` (Safari on iOS keeps the layout viewport under
 * the keyboard / toolbar and shifts `offsetTop`, matching `--app-h`/`--app-top` in `boot.ts`); under pinch-zoom keeps
 * the layout window.
 */
export function visibleViewport(
  win: { innerWidth: number; innerHeight: number; visualViewport?: { width: number; height: number; offsetLeft: number; offsetTop: number; scale: number } | null },
): { left: number; top: number; width: number; height: number } {
  const vv = win.visualViewport;
  if (!vv || vv.scale > 1.01) return { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
  return { left: Math.max(0, Math.round(vv.offsetLeft)), top: Math.max(0, Math.round(vv.offsetTop)), width: Math.round(vv.width), height: Math.round(vv.height) };
}

/**
 * Where a compact popup menu anchored to a left-edge button goes (T-310, photo menu in the phone sheet and task bar):
 * left-aligned to `btn.left`, above the button if it fits (sheet sits at the bottom above the keyboard), else under it
 * (top bar on a tablet); kept inside the visible viewport (`topOffset`, `view.height - PHONE_EDGE`).
 */
export function photoMenuPlace(
  view: { width: number; height: number; top?: number; left?: number },
  btn: { left: number; top: number; bottom: number },
  menu: { width: number; height: number },
): { left: number; top: number; up: boolean; maxH?: number } {
  const vx = view.left ?? 0;
  const vy = view.top ?? 0;
  const minLeft = vx + MENU_AIR;
  const maxLeft = Math.max(minLeft, vx + view.width - MENU_AIR - menu.width);
  const left = Math.max(minLeft, Math.min(btn.left, maxLeft));
  const ceiling = vy + MENU_AIR;
  const floor = vy + view.height - PHONE_EDGE;
  if (menu.height > floor - ceiling) return { left, top: ceiling, up: true, maxH: Math.max(0, floor - ceiling) };
  if (btn.top - MENU_GAP - menu.height >= ceiling) return { left, top: btn.top - MENU_GAP - menu.height, up: true };
  if (btn.bottom + MENU_GAP + menu.height <= floor) return { left, top: btn.bottom + MENU_GAP, up: false };
  return { left, top: Math.max(ceiling, floor - menu.height), up: true };
}

/**
 * Where a fixed left-aligned dropdown menu opens on PC (SessionList `SessionsOrderButton`, T-381): left-aligned to
 * `btn.left`, below `btn` by `MENU_GAP` if it fits, else above (`up: true`); fits on neither side — on the side with
 * more room and scrolls inside (`maxH`). Clamped horizontally inside `MENU_AIR` of the viewport edges so narrow
 * columns (`SESS_W_MIN`) and portaled menus stay inside the window.
 */
export function dropdownMenuPlace(
  view: { width: number; height: number },
  btn: { left: number; top: number; bottom: number },
  menu: { width: number; height: number },
): { left: number; top: number; up: boolean; maxH?: number } {
  const maxLeft = Math.max(MENU_AIR, view.width - MENU_AIR - menu.width);
  const left = Math.max(MENU_AIR, Math.min(Math.round(btn.left), maxLeft));
  const below = Math.floor(view.height - btn.bottom - MENU_GAP - MENU_AIR);
  const above = Math.floor(btn.top - MENU_GAP - MENU_AIR);
  if (menu.height <= below) return { left, top: Math.round(btn.bottom + MENU_GAP), up: false };
  if (menu.height <= above) return { left, top: Math.round(btn.top - MENU_GAP - menu.height), up: true };
  if (above > below) return { left, top: MENU_AIR, up: true, maxH: Math.max(0, above) };
  return { left, top: Math.round(btn.bottom + MENU_GAP), up: false, maxH: Math.max(0, below) };
}

/** «Прошлые чаты» PC popup size and viewport clearance (app.css `.menu.past-chats`, PastChats.tsx). */
export const PAST_CHATS_WIDTH = 420;
export const PAST_CHATS_MAX_H = 520;
const PAST_CHATS_EDGE = 12;
const PAST_CHATS_SIDE = 16;
const PAST_CHATS_GAP = 6;

/**
 * Where the PC «Прошлые чаты» popup opens when portaled into `document.body` (PastChats.tsx, T-060, T-381):
 * left-aligned to its trigger and clamped inside the window so right-side docks never clip it; vertically towards the
 * larger free side — down from a top bar (`top`), up from a bottom bar (`bottom`, so height changes while loading or
 * filtering grow upward without shifting the anchor edge).
 */
export function pastChatsPlace(
  view: { width: number; height: number },
  anchor: { left: number; top: number; bottom: number },
): { left: number; down: boolean; top?: number; bottom?: number; room: number } {
  const width = Math.min(PAST_CHATS_WIDTH, Math.max(0, view.width - 2 * PAST_CHATS_SIDE));
  const maxLeft = Math.max(PAST_CHATS_SIDE, view.width - PAST_CHATS_SIDE - width);
  const left = Math.max(PAST_CHATS_SIDE, Math.min(Math.round(anchor.left), maxLeft));
  const above = Math.floor(anchor.top - PAST_CHATS_GAP - PAST_CHATS_EDGE);
  const below = Math.floor(view.height - anchor.bottom - PAST_CHATS_GAP - PAST_CHATS_EDGE);
  const down = above < below;
  const room = Math.max(160, Math.min(PAST_CHATS_MAX_H, down ? below : above));
  return down
    ? { left, down: true, top: Math.round(anchor.bottom + PAST_CHATS_GAP), room }
    : { left, down: false, bottom: Math.round(view.height - anchor.top + PAST_CHATS_GAP), room };
}
