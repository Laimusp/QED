import { useCallback, useRef } from 'react';
import { motionEase, motionMs } from '../lib/motion';
import { swipeTabs } from '../lib/phonesessions';
import { atSideEdge, claimsMove, dockSwipeTarget, swipeAxis, swipePos, swipeSpeed, type SwipeAxis, type SwipeSample } from '../lib/swipe';
import { activateTab, getState, sessionsById } from '../store';
import { terminals } from '../terminals';

/** Enough of the finger's way to measure the speed of its last stretch (`lib/swipe.ts` SPEED_WINDOW_MS). */
const MAX_SAMPLES = 32;

interface Gesture {
  x0: number;
  y0: number;
  /** x where the swipe began (past the slop): the screen moves from there, without a jump */
  x1: number;
  axis: SwipeAxis;
  width: number;
  /** the tabs and the one on screen when the finger came down */
  tabs: string[];
  index: number;
  samples: SwipeSample[];
}

/**
 * A finger swiped sideways over the phone's open terminal or chat goes to the neighbouring session of the same section
 * — the open project's sessions or «Без проекта» (T-122, T-286, ui/design/phone.md §«Вёрстка телефона», «терминалы»):
 * left — the next tab, right — the one before, in tab order; no wrap,
 * past the first or the last the screen follows the finger at `EDGE_RESIST`. It starts anywhere but the side edges
 * (Android's back gesture, `atSideEdge`). Released past a third of the width or flung on a clearly sideways way
 * (`dockSwipeTarget`: stricter than the board's) — the next session comes in from that side as if it lay beside the
 * old one; otherwise the screen goes back.
 * The axis and the thresholds are the board's (`lib/swipe.ts`): a gesture that starts vertically stays the terminal's
 * wheel or the chat's scroll; a sideways one is taken from the browser at once (`claimsMove`, as on the board, T-089).
 *
 * Touch events, in the capture phase on `.dock-body`: the terminal takes the finger in its own touch listeners
 * (terminals.ts, a tap there clicks in Claude Code), so once the gesture is a swipe its moves and its end stop here —
 * the terminal neither scrolls nor clicks. Pointer events would not do: the chat's native scroll cancels them. A press
 * in a field or in something that scrolls sideways itself (a wide code block, a table, the row of plates) stays theirs.
 */
export function useDockSwipe(enabled: boolean): (el: HTMLElement | null) => (() => void) | void {
  const on = useRef(enabled);
  on.current = enabled;
  return useCallback((el: HTMLElement | null) => {
    if (!el) return;
    let g: Gesture | null = null;
    let settle: ReturnType<typeof setTimeout> | null = null;
    /** where the screen stands now (px): the next session comes in from there */
    let at = 0;

    const shift = (px: number, slide: boolean): void => {
      at = px;
      el.style.transition = slide ? `transform ${motionMs('--t-slow')}ms ${motionEase()}` : 'none';
      el.style.transform = px ? `translateX(${px}px)` : '';
    };
    /** the screen back in place, sliding; the inline styles go once it stands */
    const home = (): void => {
      shift(0, true);
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        el.style.transition = '';
        el.style.transform = '';
      }, motionMs('--t-slow') + 40);
    };

    const onStart = (e: TouchEvent): void => {
      if (g?.axis === 'x') home();
      g = null;
      if (!on.current || e.touches.length !== 1) return;
      const { dock, sessions } = getState();
      const tabs = swipeTabs(dock.tabs, sessionsById(sessions), dock.active);
      const index = dock.active ? tabs.indexOf(dock.active) : -1;
      const t = e.touches[0];
      if (tabs.length < 2 || index < 0 || atSideEdge(t.clientX, window.innerWidth) || ownsSideways(e.target, el)) return;
      g = { x0: t.clientX, y0: t.clientY, x1: t.clientX, axis: null, width: el.clientWidth, tabs, index, samples: [] };
    };

    const onMove = (e: TouchEvent): void => {
      if (!g) return;
      if (e.touches.length !== 1) {
        // a second finger: a pinch, not a swipe — the screen goes back
        if (g.axis === 'x') home();
        g = null;
        return;
      }
      const t = e.touches[0];
      const dx = t.clientX - g.x0;
      const dy = t.clientY - g.y0;
      if (!g.axis) {
        const axis = swipeAxis(dx, dy);
        if (!axis) {
          // the page's zoom turns CSS px into the dp of the browser's slop
          const k = window.visualViewport?.scale || 1;
          if (e.cancelable && claimsMove(null, dx * k, dy * k)) e.preventDefault();
          return;
        }
        // vertical: the terminal's wheel, the chat's scroll
        if (axis === 'y') {
          g = null;
          return;
        }
        g.axis = 'x';
        g.x1 = t.clientX;
        if (settle) clearTimeout(settle);
      }
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      g.samples.push([e.timeStamp, t.clientX]);
      if (g.samples.length > MAX_SAMPLES) g.samples.splice(0, g.samples.length - MAX_SAMPLES);
      const pos = swipePos(g.index, t.clientX - g.x1, g.width, g.tabs.length);
      shift((g.index - pos) * g.width, false);
    };

    const onEnd = (e: TouchEvent): void => {
      const d = g;
      if (!d || e.touches.length) return;
      g = null;
      if (d.axis !== 'x') return;
      // the terminal must not take the end of a swipe for a tap
      e.stopPropagation();
      const t = e.changedTouches[0];
      if (t) d.samples.push([e.timeStamp, t.clientX]);
      const dx = t ? t.clientX - d.x0 : 0;
      const dy = t ? t.clientY - d.y0 : 0;
      const to = dockSwipeTarget(d.index, d.tabs.length, dx, dy, swipeSpeed(d.samples), d.width);
      const id = d.tabs[to];
      const cur = getState();
      if (to === d.index || !id || !swipeTabs(cur.dock.tabs, sessionsById(cur.sessions), cur.dock.active).includes(id)) {
        home();
        return;
      }
      // the next session stands beside the old one, as far as the old one went, and slides in
      const from = at;
      activateTab(id);
      // chosen by the person, as a tap on its plate: the pty takes this board's size
      terminals.claimFor(id);
      shift(from + (to > d.index ? d.width : -d.width), false);
      void el.offsetWidth;
      home();
    };

    const onCancel = (): void => {
      if (g?.axis === 'x') home();
      g = null;
    };

    const opts = { capture: true, passive: false } as const;
    el.addEventListener('touchstart', onStart, opts);
    el.addEventListener('touchmove', onMove, opts);
    el.addEventListener('touchend', onEnd, opts);
    el.addEventListener('touchcancel', onCancel, opts);
    return () => {
      el.removeEventListener('touchstart', onStart, opts);
      el.removeEventListener('touchmove', onMove, opts);
      el.removeEventListener('touchend', onEnd, opts);
      el.removeEventListener('touchcancel', onCancel, opts);
      if (settle) clearTimeout(settle);
      el.style.transition = '';
      el.style.transform = '';
    };
  }, []);
}

/** A press the swipe leaves alone: in a field, or in something between it and the screen that scrolls sideways itself. */
function ownsSideways(target: EventTarget | null, root: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .menu, .menu-shield')) return true;
  for (let n: Element | null = target; n && n !== root; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1) {
      const x = getComputedStyle(n).overflowX;
      if (x === 'auto' || x === 'scroll') return true;
    }
  }
  return false;
}
