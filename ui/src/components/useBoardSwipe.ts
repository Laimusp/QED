import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { BOARD_TABS, type BoardTab } from '../lib/mobile';
import { motionMs } from '../lib/motion';
import { claimsMove, swipeAxis, swipePos, swipeSpeed, swipeTarget, type SwipeAxis, type SwipeSample } from '../lib/swipe';
import { setBoardTab } from '../store';

/** A click this soon after a swipe is the swipe's own press (a browser that taps after a long move): it opens nothing. */
const CLICK_AFTER_SWIPE_MS = 250;
/** Enough of the finger's way to measure the speed of its last stretch (`lib/swipe.ts` SPEED_WINDOW_MS). */
const MAX_SAMPLES = 32;

interface Gesture {
  pointerId: number;
  el: HTMLElement;
  x0: number;
  y0: number;
  /** x where the swipe began (past the slop): the strip moves from there, without a jump */
  x1: number;
  /** where the strip stood when the swipe began, in columns: it may have been sliding still */
  base: number;
  axis: SwipeAxis;
  width: number;
  samples: SwipeSample[];
}

export interface BoardSwipe {
  /** the board's column section: the tabs and the strip of the columns */
  ref: (el: HTMLElement | null) => (() => void) | void;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onClickCapture: (e: ReactMouseEvent<HTMLElement>) => void;
}

/**
 * The phone's board as a strip of its three columns (ui/design/phone.md §«Вёрстка телефона»). The strip (`.board-track`) and the line under the
 * tabs (`.tab-ink`) stand at the column in view — fractional while a finger drags them; mobile.css slides them between
 * columns. A tab or a swipe changes the tab in the store, and the strip slides there; the columns out of view go back to
 * their tops, so a column is read from its top. Which way a finger goes decides the browser: the board allows only
 * vertical panning, so a gesture that starts vertically scrolls the column and is cancelled here (`lib/swipe.ts`). The
 * touchmoves of a sideways one the board takes from the browser (`claimsMove`): its invisible fling would eat the next
 * tap — on a card, on «Новая задача», anywhere.
 *
 * The two transforms are written here, never by React: the FLIP group measures the cards in each commit, and a strip
 * moved inside a commit would read as every card moving. This hook's layout effect runs after the group's (a parent's
 * effects come after its children's). Not an inherited CSS variable either: a change of one restyles every card under it
 * on every frame of a swipe.
 */
export function useBoardSwipe(tab: BoardTab): BoardSwipe {
  const index = BOARD_TABS.indexOf(tab);
  const indexRef = useRef(index);
  indexRef.current = index;
  const node = useRef<HTMLElement | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const swipedAt = useRef(-Infinity);

  // a touchmove of the finger the board follows; the pointer events of the same move came first, so the axis is current
  // (a scroll has already cancelled the gesture). The page's zoom turns CSS px into the dp of the browser's slop
  const onTouchMove = useCallback((e: TouchEvent) => {
    const g = gesture.current;
    if (!g || !e.cancelable || e.touches.length !== 1) return;
    const t = e.touches[0];
    const k = window.visualViewport?.scale || 1;
    if (claimsMove(g.axis, (t.clientX - g.x0) * k, (t.clientY - g.y0) * k)) e.preventDefault();
  }, []);
  // the section appears (the phone layout, the board view): the strip stands on the tab at once.
  // The touchmoves are listened to here, not in React (React listens to them passively and could not take one), and on
  // the board's root, not on the section: the root also holds the flights layer (FlipGroup's `.flights`, fixed over the
  // whole screen), and Chrome maps the screen under it by the root's touch-action without the section's listener —
  // every touch on the board then comes uncancelable (checked in Chrome 155: with the layer hidden the section's
  // listener works, with the listener on the root — too)
  const ref = useCallback(
    (el: HTMLElement | null) => {
      node.current = el;
      if (!el) return;
      place(el, indexRef.current, false);
      const root = el.closest<HTMLElement>('.board') ?? el;
      root.addEventListener('touchmove', onTouchMove, { passive: false });
      return () => {
        root.removeEventListener('touchmove', onTouchMove);
        if (node.current === el) node.current = null;
      };
    },
    [onTouchMove],
  );
  // the tab changed (a tap, a swipe, a new task): the strip slides there; afterwards the others go back to their tops
  useLayoutEffect(() => {
    const el = node.current;
    if (!el) return;
    place(el, index, true);
    const t = setTimeout(() => rewind(el), motionMs('--t-slow') + 40);
    return () => clearTimeout(t);
  }, [index]);
  useEffect(() => () => stop.current?.(), []);

  const finish = (g: Gesture, ev: PointerEvent | null) => {
    stop.current?.();
    if (g.axis !== 'x') return;
    g.el.classList.remove('swiping');
    swipedAt.current = performance.now();
    const from = indexRef.current;
    let to = from;
    if (ev) {
      g.samples.push([ev.timeStamp, ev.clientX]);
      to = swipeTarget(from, BOARD_TABS.length, ev.clientX - g.x0, swipeSpeed(g.samples), g.width);
    }
    // another tab — the layout effect slides the strip there; the same — back to it
    if (to !== from) setBoardTab(BOARD_TABS[to]);
    else place(g.el, from, true);
  };

  const begin = (g: Gesture, ev: PointerEvent) => {
    g.axis = 'x';
    g.x1 = ev.clientX;
    g.base = pagerNow(g.el, indexRef.current);
    g.el.classList.add('swiping');
    setPager(g.el, g.base);
    // the neighbours come in from their tops
    rewind(g.el);
    // an open menu belongs to the column it was opened in: it closes, as on Esc (every menu listens to it on the page)
    if (document.querySelector('.menu')) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    const cur = gesture.current;
    if (cur) {
      // a second finger: a pinch, not a swipe — the strip goes back
      if (e.pointerId !== cur.pointerId) finish(cur, null);
      return;
    }
    // a finger (a mouse keeps the tabs; a pen is a finger here); not inside a menu
    if (e.pointerType === 'mouse' || !e.isPrimary || (e.target as Element).closest('.menu')) return;
    const el = e.currentTarget;
    const g: Gesture = { pointerId: e.pointerId, el, x0: e.clientX, y0: e.clientY, x1: e.clientX, base: indexRef.current, axis: null, width: el.clientWidth, samples: [] };
    gesture.current = g;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      if (!g.axis) {
        const axis = swipeAxis(ev.clientX - g.x0, ev.clientY - g.y0);
        if (!axis) return;
        // vertical: the column scrolls, the browser cancels this pointer
        if (axis === 'y') return stop.current?.();
        begin(g, ev);
      }
      g.samples.push([ev.timeStamp, ev.clientX]);
      if (g.samples.length > MAX_SAMPLES) g.samples.splice(0, g.samples.length - MAX_SAMPLES);
      setPager(g.el, swipePos(g.base, ev.clientX - g.x1, g.width, BOARD_TABS.length));
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId === g.pointerId) finish(g, ev);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId === g.pointerId) finish(g, null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    stop.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      stop.current = null;
      if (gesture.current === g) gesture.current = null;
    };
  };

  const onClickCapture = (e: ReactMouseEvent<HTMLElement>) => {
    if (performance.now() - swipedAt.current < CLICK_AFTER_SWIPE_MS) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return { ref, onPointerDown, onClickCapture };
}

/** The strip and the line under the tabs at column `pos` (each moves by its own width: a column, a tab). */
function setPager(el: HTMLElement, pos: number): void {
  const track = el.querySelector<HTMLElement>('.board-track');
  const ink = el.querySelector<HTMLElement>('.tab-ink');
  if (track) track.style.transform = `translateX(${-pos * 100}%)`;
  if (ink) ink.style.transform = `translateX(${pos * 100}%)`;
}

/** The strip on column `pos`: sliding there, or at once (the layout is laid out in place before the slide comes back). */
function place(el: HTMLElement, pos: number, slide: boolean): void {
  if (slide) {
    setPager(el, pos);
    return;
  }
  el.classList.add('pager-still');
  setPager(el, pos);
  void el.offsetWidth;
  el.classList.remove('pager-still');
}

/** Where the strip stands now, in columns — mid-slide too (its computed transform); `fallback` if it cannot be read. */
function pagerNow(el: HTMLElement, fallback: number): number {
  const track = el.querySelector<HTMLElement>('.board-track');
  if (!track || !track.clientWidth) return fallback;
  try {
    return -new DOMMatrixReadOnly(getComputedStyle(track).transform).m41 / track.clientWidth;
  } catch {
    return fallback;
  }
}

/** The columns out of view go back to their tops: a column is read from its top (ui/design/phone.md §«Вёрстка телефона»). */
function rewind(el: HTMLElement): void {
  for (const body of el.querySelectorAll<HTMLElement>('.board-track > .col-body[inert]')) if (body.scrollTop) body.scrollTop = 0;
}
