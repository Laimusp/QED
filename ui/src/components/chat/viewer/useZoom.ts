/**
 * Zoom in the file viewer (T-309, ui/design/chat-files.md §«Зум»): the viewer and its stage meet here.
 * - `ViewerContext` — what the viewer gives a stage: the slot of the head for the stage's own buttons, the zoom the head's
 *   «− 100 % +» and Ctrl + / Ctrl − / Ctrl 0 drive, a swipe to the next file, a finger or a mouse.
 * - `useNoPageZoom` — while the viewer is open, Ctrl + the wheel, a pinch of a touchpad, Ctrl + / − / 0 and a pinch on an
 *   iPhone zoom the file, never the whole board.
 * - `useDocZoom` — a document's zoom (a scroller whose content the stage lays out at zoom `z`): a pinch and Ctrl + the
 *   wheel show a live scale and lay the content out anew once the gesture ends, the point under the finger staying put.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { DOC_MAX, DOC_MIN, clamp, pinchOf, stepZoom, wheelFactor, zoomPercent } from './zoom';

/** What the head shows and Ctrl + / − / 0 call: the stage's own zoom. */
export interface ZoomControls {
  /** «125 %» */
  percent: number;
  zoomIn(): void;
  zoomOut(): void;
  /** back to the stage's own size (fitted picture, a page by the width of the screen) */
  reset(): void;
  /** Pictures only. The percentage toggles actual pixels / fit, Ctrl+0 always fits. */
  actual?(): void;
  dimensions?: string;
}

export interface ViewerApi {
  /** where a stage puts its own buttons (save, edit, sheets…): the head of the viewer; null — before it is mounted */
  tools: HTMLElement | null;
  /** the stage's zoom for the head and the keys; null — the stage does not zoom (a video, a sound) */
  setZoom(z: ZoomControls | null): void;
  /** a swipe over a fitted picture: to the next (1) or the previous (−1) file of the answer */
  swipe(dir: 1 | -1): void;
  /** a finger: no hover, targets of 40–44 */
  touch: boolean;
  /** closes the viewer (a tap beside a picture) */
  close(): void;
  many?: boolean;
  stageKey?: RefObject<((e: KeyboardEvent) => boolean) | null>;
  status?: HTMLElement | null;
  notify?(text: string): void;
  help?(): void;
}

export const ViewerContext = createContext<ViewerApi>({ tools: null, setZoom: () => {}, swipe: () => {}, touch: false, close: () => {} });
export const useViewer = (): ViewerApi => useContext(ViewerContext);

/** One active stage, even when focus is on the dialog or a button in its header. */
export function useStageKey(handle: (e: KeyboardEvent) => boolean): void {
  const { stageKey } = useViewer();
  useLayoutEffect(() => {
    if (!stageKey) return;
    stageKey.current = handle;
    return () => {
      if (stageKey.current === handle) stageKey.current = null;
    };
  }, [stageKey, handle]);
}

/**
 * Registers the stage's zoom with the viewer while it is mounted. The handlers are read through a ref: a new closure on
 * each render costs the head no re-render, only `percent` does.
 */
export function useZoomControls(percent: number | null, handlers: Omit<ZoomControls, 'percent'>): void {
  const { setZoom } = useViewer();
  const ref = useRef(handlers);
  ref.current = handlers;
  const { dimensions } = handlers;
  useEffect(() => {
    if (percent === null) {
      setZoom(null);
      return;
    }
    setZoom({
      percent,
      dimensions,
      actual: dimensions ? () => ref.current.actual?.() : undefined,
      zoomIn: () => ref.current.zoomIn(),
      zoomOut: () => ref.current.zoomOut(),
      reset: () => ref.current.reset(),
    });
  }, [percent, dimensions, setZoom]);
  useEffect(() => () => setZoom(null), [setZoom]);
}

/** Whether a key went to a field the person types in (there + and − are letters). */
export function typingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return (
    t.isContentEditable ||
    t instanceof HTMLTextAreaElement ||
    (t instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'submit'].includes(t.type)) ||
    t instanceof HTMLSelectElement
  );
}

/**
 * While the viewer is open: the browser's own zoom of the page is never the answer. Ctrl (⌘) + the wheel and a touchpad's
 * pinch (a wheel with ctrlKey) — the stage under the cursor zooms itself (its own listener), the page does not; Ctrl + /
 * − / 0 (and + / − alone outside a field) — the stage's zoom; a pinch of Safari on an iPhone (`gesturestart`) — refused
 * (the stage's touch handlers zoom the file).
 */
export function useNoPageZoom(zoom: RefObject<ZoomControls | null>): void {
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.defaultPrevented || e.isComposing || e.altKey || (!mod && typingTarget(e.target))) return;
      const z = zoom.current;
      const k = e.key;
      const plus = k === '+' || k === '=' || e.code === 'NumpadAdd';
      const minus = k === '-' || k === '_' || e.code === 'NumpadSubtract';
      const zero = mod && (k === '0' || e.code === 'Numpad0');
      if (!plus && !minus && !zero) return;
      if (!mod && e.shiftKey && k !== '+') return;
      e.preventDefault();
      if (!z) return;
      if (plus) z.zoomIn();
      else if (minus) z.zoomOut();
      else z.reset();
    };
    const onGesture = (e: Event) => e.preventDefault();
    document.addEventListener('wheel', onWheel, { passive: false, capture: true });
    document.addEventListener('keydown', onKey, { capture: true });
    document.addEventListener('gesturestart', onGesture, { passive: false });
    document.addEventListener('gesturechange', onGesture, { passive: false });
    return () => {
      document.removeEventListener('wheel', onWheel, { capture: true });
      document.removeEventListener('keydown', onKey, { capture: true });
      document.removeEventListener('gesturestart', onGesture);
      document.removeEventListener('gesturechange', onGesture);
    };
  }, [zoom]);
}

export interface DocZoom {
  /** the zoom the stage lays its content out at (1 — its own size) */
  zoom: number;
  /** sets it from the stage itself (a button of its own), the point at the middle of the scroller staying put */
  setZoom(z: number): void;
}

export interface DocZoomOptions {
  min?: number;
  max?: number;
  /** what «100 %» of the head and Ctrl 0 go back to; default 1 */
  initial?: number;
  /** no zoom at all yet (the content is loading): the head shows no «− 100 % +» */
  disabled?: boolean;
}

/**
 * The zoom of a document stage. `scroller` — the element that scrolls; `content` — the one the stage lays out at
 * `zoom` (it gets a live `transform` during a gesture, nothing else). After a new zoom is laid out, the scroller is moved
 * so the point of the content under the finger, the cursor or the middle stays under it.
 */
export function useDocZoom(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, o: DocZoomOptions = {}): DocZoom {
  const min = o.min ?? DOC_MIN;
  const max = o.max ?? DOC_MAX;
  const initial = o.initial ?? 1;
  const [zoom, setZ] = useState(initial);
  const zRef = useRef(zoom);
  zRef.current = zoom;
  /** the point to keep: in the client's coordinates and in the content's (px of the old layout) */
  const anchor = useRef<{ cx: number; cy: number; px: number; py: number; ratio: number } | null>(null);
  /** a gesture going on: its live factor over `zoom` and where it is centred */
  const live = useRef<{ ratio: number; cx: number; cy: number } | null>(null);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);

  const preview = useCallback(() => {
    const c = content.current;
    const g = live.current;
    if (!c) return;
    if (!g) {
      c.style.transform = '';
      c.style.transformOrigin = '';
      return;
    }
    const r = c.getBoundingClientRect();
    // the transform of a moment ago is in the rect: its origin is at the same point, so the point unscaled is
    const scaleNow = parseScale(c.style.transform);
    const ox = (g.cx - r.left) / scaleNow;
    const oy = (g.cy - r.top) / scaleNow;
    c.style.transformOrigin = `${ox}px ${oy}px`;
    c.style.transform = `scale(${g.ratio})`;
  }, [content]);

  /** lays the content out at `to`, the client point (cx, cy) staying over the same spot of it */
  const commit = useCallback(
    (to: number, cx: number, cy: number) => {
      const c = content.current;
      const from = zRef.current;
      const next = clamp(to, min, max);
      live.current = null;
      if (!c) {
        setZ(next);
        return;
      }
      if (Math.abs(next - from) < 1e-4) {
        c.style.transform = '';
        c.style.transformOrigin = '';
        return;
      }
      // the content's point under (cx, cy), in px of the layout at `from`: a live scale s about origin O puts a point p
      // at rect.left + p·s (the rect is the scaled one) — so p = (cx − rect.left) / s. The live scale stays on until the
      // new layout is in (the layout effect below): no frame of the old size without it
      const r = c.getBoundingClientRect();
      const s = parseScale(c.style.transform);
      anchor.current = { cx, cy, px: (cx - r.left) / s, py: (cy - r.top) / s, ratio: next / from };
      setZ(next);
    },
    [content, min, max],
  );

  useLayoutEffect(() => {
    const a = anchor.current;
    const c = content.current;
    const sc = scroller.current;
    anchor.current = null;
    if (c && !live.current) {
      c.style.transform = '';
      c.style.transformOrigin = '';
    }
    if (!a || !c || !sc) return;
    const r = c.getBoundingClientRect();
    sc.scrollLeft += r.left + a.px * a.ratio - a.cx;
    sc.scrollTop += r.top + a.py * a.ratio - a.cy;
  }, [zoom, content, scroller]);

  const middle = useCallback((): { x: number; y: number } => {
    const sc = scroller.current;
    if (!sc) return { x: 0, y: 0 };
    const r = sc.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 200) };
  }, [scroller]);

  // Ctrl + the wheel (and a touchpad's pinch): a live scale while the wheel turns, laid out 180 ms after it stops
  useEffect(() => {
    const sc = scroller.current;
    if (!sc || o.disabled) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const g = live.current ?? { ratio: 1, cx: e.clientX, cy: e.clientY };
      const ratio = clamp(g.ratio * wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), min / zRef.current, max / zRef.current);
      live.current = { ratio, cx: g.cx, cy: g.cy };
      preview();
      if (idle.current) clearTimeout(idle.current);
      idle.current = setTimeout(() => {
        const l = live.current;
        if (l) commit(zRef.current * l.ratio, l.cx, l.cy);
      }, 180);
    };
    sc.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      sc.removeEventListener('wheel', onWheel);
      if (idle.current) clearTimeout(idle.current);
    };
  }, [scroller, o.disabled, min, max, preview, commit]);

  // two fingers: the browser's pinch of the page is off (touch-action: pan-x pan-y on the stage, preventDefault here)
  useEffect(() => {
    const sc = scroller.current;
    if (!sc || o.disabled) return;
    let start: { d: number; x: number; y: number } | null = null;
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      const p = pinchOf(touchXY(e.touches[0]), touchXY(e.touches[1]));
      if (p.d < 8) return;
      start = p;
      live.current = { ratio: 1, cx: p.x, cy: p.y };
    };
    const onMove = (e: TouchEvent) => {
      if (!start || e.touches.length !== 2) return;
      e.preventDefault();
      const p = pinchOf(touchXY(e.touches[0]), touchXY(e.touches[1]));
      live.current = { ratio: clamp(p.d / start.d, min / zRef.current, max / zRef.current), cx: start.x, cy: start.y };
      preview();
    };
    const onEnd = (e: TouchEvent) => {
      if (!start || e.touches.length >= 2) return;
      const l = live.current;
      start = null;
      if (l) commit(zRef.current * l.ratio, l.cx, l.cy);
    };
    sc.addEventListener('touchstart', onStart, { passive: true });
    sc.addEventListener('touchmove', onMove, { passive: false });
    sc.addEventListener('touchend', onEnd);
    sc.addEventListener('touchcancel', onEnd);
    return () => {
      sc.removeEventListener('touchstart', onStart);
      sc.removeEventListener('touchmove', onMove);
      sc.removeEventListener('touchend', onEnd);
      sc.removeEventListener('touchcancel', onEnd);
    };
  }, [scroller, o.disabled, min, max, preview, commit]);

  const setZoom = useCallback(
    (z: number) => {
      const m = middle();
      commit(z, m.x, m.y);
    },
    [commit, middle],
  );

  useZoomControls(o.disabled ? null : zoomPercent(zoom), {
    zoomIn: () => setZoom(stepZoom(zRef.current, 1)),
    zoomOut: () => setZoom(stepZoom(zRef.current, -1)),
    reset: () => setZoom(initial),
  });

  return { zoom, setZoom };
}

function touchXY(t: Touch): { x: number; y: number } {
  return { x: t.clientX, y: t.clientY };
}

/** The factor of `scale(f)` in an inline transform; 1 — none. */
function parseScale(transform: string): number {
  const m = /scale\(([-\d.e]+)\)/.exec(transform);
  const s = m ? Number(m[1]) : 1;
  return Number.isFinite(s) && s > 0 ? s : 1;
}
