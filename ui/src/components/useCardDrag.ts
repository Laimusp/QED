import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { TaskStatus } from '@shared/api';
import { toBox } from '../lib/motion';
import { cancelCardClick } from './Card';
import type { FlipGroup } from './FlipGroup';

/** Movement (px) after which a press on a card becomes a drag; below it the press stays a click / double click. */
export const DRAG_THRESHOLD = 6;

/** What the board renders while a card is in the air. */
export interface DragView {
  id: string;
  from: TaskStatus;
  /** column under the pointer; null = outside the columns (header, dock, panel) */
  over: TaskStatus | null;
  /** card height: the drop slot takes the same room */
  h: number;
}

export interface CardDragOptions {
  flip: RefObject<FlipGroup | null>;
  /** status a card may be dragged from; null = it cannot move (done, dropped, an action in flight) */
  draggable: (id: string) => TaskStatus | null;
  /**
   * The card was released over `to` (null: cancelled or outside the columns). Called inside the React commit that
   * settles the card, so optimistic state set here lands in the same frame; the returned function (the request)
   * runs right after that commit.
   */
  onDrop: (id: string, from: TaskStatus, to: TaskStatus | null) => (() => void) | void;
  /** the pointer entered another column */
  onEnter?: (col: HTMLElement, id: string, from: TaskStatus, to: TaskStatus) => void;
}

interface Session {
  id: string;
  from: TaskStatus;
  pointerId: number;
  root: HTMLElement;
  card: HTMLElement;
  x0: number;
  y0: number;
  x: number;
  y: number;
  ghost: HTMLElement | null;
  raf: number;
  over: TaskStatus | null;
}

/**
 * Pointer-driven drag of board cards (ui/design/motion.md). Native HTML5 drag is not used: its drag image is a translucent
 * bitmap the page cannot lift, tilt or settle. The ghost is a clone in a fixed layer moved by `transform` once per
 * frame (no transition — it must not trail the cursor); the board only re-renders when the column under the pointer
 * changes. On release the FLIP group flies the real card from the ghost's spot to its slot.
 */
export function useCardDrag(opts: CardDragOptions): { drag: DragView | null; onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void } {
  const [drag, setDrag] = useState<DragView | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const session = useRef<Session | null>(null);
  const teardown = useRef<(() => void) | null>(null);
  useEffect(() => () => teardown.current?.(), []);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    // mouse and pen only: on touch a press-and-move must keep scrolling the column
    if (e.button !== 0 || e.pointerType === 'touch' || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || session.current) return;
    const target = e.target as Element;
    if (target.closest('button, a, input, textarea, select, .menu')) return;
    const card = target.closest<HTMLElement>('.card[data-id]');
    if (!card || !e.currentTarget.contains(card)) return;
    const id = card.dataset.id!;
    const from = optsRef.current.draggable(id);
    if (!from) return;
    const s: Session = { id, from, pointerId: e.pointerId, root: e.currentTarget, card, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, ghost: null, raf: 0, over: from };
    session.current = s;

    const begin = () => {
      const r = card.getBoundingClientRect();
      s.ghost = makeGhost(card, r);
      document.body.classList.add('card-drag');
      window.getSelection()?.removeAllRanges();
      cancelCardClick(); // a click 220 ms ago must not open the panel mid-drag
      setDrag({ id, from, over: from, h: r.height });
    };
    const place = () => {
      if (!s.ghost) return;
      s.ghost.style.transform = `translate3d(${s.x - s.x0}px, ${s.y - s.y0}px, 0)`;
      const col = columnAt(s.root, s.x, s.y);
      const over = (col?.dataset.status as TaskStatus | undefined) ?? null;
      if (over === s.over) return;
      s.over = over;
      setDrag((d) => (d ? { ...d, over } : d));
      if (col && over && over !== from) optsRef.current.onEnter?.(col, id, from, over);
    };
    const frame = () => {
      s.raf = 0;
      place();
    };
    const finish = (cancelled: boolean) => {
      if (session.current !== s) return;
      if (s.raf) cancelAnimationFrame(s.raf);
      s.raf = 0;
      const out: { after?: (() => void) | void } = {};
      if (s.ghost) {
        if (!cancelled) place(); // the release point decides, not the last painted frame
        const ghostBox = toBox(s.ghost.getBoundingClientRect());
        const to = cancelled || s.over === from ? null : s.over;
        // one synchronous commit: the slot goes, the card takes its place (or returns home) and the FLIP group
        // starts the flight from the ghost; the ghost is removed in the same task, so no frame shows both or neither
        flushSync(() => {
          optsRef.current.flip.current?.prime(id, ghostBox, true);
          setDrag(null);
          out.after = optsRef.current.onDrop(id, from, to);
        });
        swallowClick();
      }
      cleanup();
      out.after?.();
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return;
      if (!(ev.buttons & 1)) return finish(true); // released outside the window
      s.x = ev.clientX;
      s.y = ev.clientY;
      if (!s.ghost) {
        if (Math.hypot(s.x - s.x0, s.y - s.y0) < DRAG_THRESHOLD) return;
        begin();
      }
      if (!s.raf) s.raf = requestAnimationFrame(frame);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return;
      s.x = ev.clientX;
      s.y = ev.clientY;
      finish(false);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId === s.pointerId) finish(true);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !s.ghost) return;
      ev.preventDefault();
      ev.stopPropagation(); // the app's Esc would also close the panel
      finish(true);
      swallowClickAfterRelease(s.pointerId); // the button is still down: its release must not click the card
    };
    const blur = () => {
      const held = !!s.ghost;
      finish(true);
      if (held) swallowClickAfterRelease(s.pointerId);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', blur);
      if (s.raf) cancelAnimationFrame(s.raf);
      s.ghost?.remove();
      s.ghost = null;
      document.body.classList.remove('card-drag');
      if (session.current === s) session.current = null;
      if (teardown.current === cleanup) teardown.current = null;
    };
    teardown.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', blur);
  };

  return { drag, onPointerDown };
}

/** The lifted copy that follows the pointer (`.drag-ghost` > `.card.dragging`). */
function makeGhost(card: HTMLElement, r: DOMRect): HTMLElement {
  const ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  const clone = card.cloneNode(true) as HTMLElement;
  clone.removeAttribute('data-id');
  clone.removeAttribute('tabindex');
  clone.removeAttribute('title');
  clone.classList.add('dragging');
  ghost.appendChild(clone);
  document.body.appendChild(ghost);
  return ghost;
}

/** The board column under a viewport point (the ghost and the flights ignore the pointer). */
function columnAt(root: HTMLElement, x: number, y: number): HTMLElement | null {
  const col = document.elementFromPoint(x, y)?.closest<HTMLElement>('.col[data-status]') ?? null;
  return col && root.contains(col) ? col : null;
}

/** The click that ends a drag (pointerup over the card it started on) must not select it. */
function swallowClick(): void {
  const stop = (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0);
}

/**
 * A drag cancelled while the button is still held (Esc, window blur): the eventual release would click the card under
 * it. Swallow that click; give up on the next press (a new gesture), so a lost release never eats a real click.
 */
function swallowClickAfterRelease(pointerId: number): void {
  const done = () => {
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', up, true);
    window.removeEventListener('pointerdown', done, true);
  };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    done();
    swallowClick();
  };
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('pointerdown', done, true);
}
