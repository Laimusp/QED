/**
 * A picture in the file viewer (T-309, ui/design/chat-files.md §«Зум»): fitted to the stage, zoomed around the point
 * under the fingers (a pinch), the cursor (the wheel, Ctrl + the wheel, a touchpad's pinch) or the middle («− 100 % +»,
 * Ctrl + / −); a double tap or a double click — in to its pixels and back; zoomed in, a finger or the mouse moves it,
 * never past its edges. A fitted picture: a swipe sideways — the next file, a tap beside it — the viewer closes.
 * The page itself never zooms here: the stage is `touch-action: none`, every gesture is its own.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { StageProps } from './stage';
import { useViewer, useZoomControls } from './useZoom';
import { clampView, fitView, isZoomed, panView, pinchOf, toggleViewAt, wheelFactor, zoomPercent, zoomViewAt, type Size, type View } from './zoom';

/** A step of «+» / «−» of a picture. */
const STEP = 1.5;
/** Two taps within this — a double tap. */
const DOUBLE_TAP_MS = 300;
/** A finger moved less than this — a tap, not a move. */
const TAP_PX = 10;
/** A swipe of a fitted picture this far sideways — the next file. */
const SWIPE_PX = 64;

interface Pt {
  x: number;
  y: number;
}

export default function ImageStage({ file, url, onFail }: StageProps) {
  const { swipe, close } = useViewer();
  const box = useRef<HTMLDivElement>(null);
  const [img, setImg] = useState<Size | null>(null);
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, s: 1 });
  /** the view as the last handler left it: gestures read it between renders */
  const viewRef = useRef(view);
  viewRef.current = view;
  const sized = useRef(false);

  // the stage's size: the picture is refitted when the window turns or resizes (zoom kept only when it was not fitted)
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!img || stage.w <= 0) return;
    // read now, not inside the updater: React runs an updater later, when `sized` is already true
    const first = !sized.current;
    sized.current = true;
    setView((v) => (first || !isZoomed(v, img, stage) ? fitView(img, stage) : clampView(v, img, stage)));
  }, [img, stage]);

  const zoomTo = useCallback(
    (s: number, p?: Pt) => {
      if (!img) return;
      setView((v) => zoomViewAt(v, s, p?.x ?? stage.w / 2, p?.y ?? stage.h / 2, img, stage));
    },
    [img, stage],
  );

  useZoomControls(img ? zoomPercent(view.s) : null, {
    zoomIn: () => zoomTo(viewRef.current.s * STEP),
    zoomOut: () => zoomTo(viewRef.current.s / STEP),
    reset: () => img && setView(fitView(img, stage)),
  });

  // the wheel: a mouse zooms by notches, a touchpad's pinch (ctrlKey) smoothly; a touchpad's two-finger move (no ctrl, deltaX) pans a zoomed picture
  useEffect(() => {
    const el = box.current;
    if (!el || !img) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const p = { x: e.clientX - r.left, y: e.clientY - r.top };
      const v = viewRef.current;
      const pad = !e.ctrlKey && e.deltaMode === 0 && (Math.abs(e.deltaX) > 0 || Math.abs(e.deltaY) < 30) && isZoomed(v, img, stage);
      if (pad) {
        setView(panView(v, -e.deltaX, -e.deltaY, img, stage));
        return;
      }
      setView(zoomViewAt(v, v.s * wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), p.x, p.y, img, stage));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [img, stage]);

  // pointers: one — a move of a zoomed picture (or a swipe, a tap), two — a pinch with a move of its middle
  useEffect(() => {
    const el = box.current;
    if (!el || !img) return;
    const pts = new Map<number, Pt>();
    let pinch: { d: number; mid: Pt; v: View } | null = null;
    let drag: { start: Pt; last: Pt; moved: boolean; onPicture: boolean } | null = null;
    let lastTap: { at: number; p: Pt } | null = null;
    const local = (e: PointerEvent): Pt => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onPicture = (p: Pt) => {
      const v = viewRef.current;
      return p.x >= v.x && p.y >= v.y && p.x <= v.x + img.w * v.s && p.y <= v.y + img.h * v.s;
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const p = local(e);
      pts.set(e.pointerId, p);
      el.setPointerCapture(e.pointerId);
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        const g = pinchOf(a, b);
        pinch = { d: Math.max(g.d, 1), mid: { x: g.x, y: g.y }, v: viewRef.current };
        drag = null;
      } else if (pts.size === 1) {
        drag = { start: p, last: p, moved: false, onPicture: onPicture(p) };
      }
    };
    const move = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      const p = local(e);
      pts.set(e.pointerId, p);
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const g = pinchOf(a, b);
        // the scale about the gesture's first middle, then the move of its middle
        const zoomed = zoomViewAt(pinch.v, pinch.v.s * (g.d / pinch.d), pinch.mid.x, pinch.mid.y, img, stage);
        setView(panView(zoomed, g.x - pinch.mid.x, g.y - pinch.mid.y, img, stage));
        return;
      }
      if (!drag) return;
      if (!drag.moved && Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > TAP_PX) drag.moved = true;
      // the step now: React may run the updater later, when `last` has moved on or the finger is up (drag null)
      const dx = p.x - drag.last.x;
      const dy = p.y - drag.last.y;
      drag.last = p;
      if (drag.moved && isZoomed(viewRef.current, img, stage)) setView((v) => panView(v, dx, dy, img, stage));
    };
    const up = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pinch) {
        if (pts.size < 2) pinch = null;
        // the finger left on the screen goes on moving the picture from where it is
        if (pts.size === 1) {
          const rest = [...pts.values()][0];
          drag = { start: rest, last: rest, moved: true, onPicture: true };
        }
        return;
      }
      const d = drag;
      drag = null;
      if (!d || e.type === 'pointercancel') return;
      const p = local(e);
      const v = viewRef.current;
      if (d.moved) {
        // a fitted picture swiped sideways: the next or the previous file
        const dx = p.x - d.start.x;
        const dy = p.y - d.start.y;
        if (!isZoomed(v, img, stage) && e.pointerType !== 'mouse' && Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) swipe(dx < 0 ? 1 : -1);
        return;
      }
      // a tap: a second one soon after — zoom in or back; one beside the picture — close the viewer
      const now = performance.now();
      if (lastTap && now - lastTap.at < DOUBLE_TAP_MS && Math.hypot(p.x - lastTap.p.x, p.y - lastTap.p.y) < 30) {
        lastTap = null;
        setView(toggleViewAt(v, p.x, p.y, img, stage));
        return;
      }
      lastTap = { at: now, p };
      if (!d.onPicture && !isZoomed(v, img, stage)) {
        const tap = lastTap;
        // wait out a double tap: a second tap would zoom, not close
        setTimeout(() => {
          if (lastTap === tap) close();
        }, DOUBLE_TAP_MS);
      }
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  }, [img, stage, swipe, close]);

  const zoomed = img ? isZoomed(view, img, stage) : false;
  return (
    <div ref={box} className={`fv-img${zoomed ? ' zoomed' : ''}`} aria-label={file.name}>
      <img
        src={url}
        alt={file.name}
        draggable={false}
        onLoad={(e) => setImg({ w: e.currentTarget.naturalWidth || 1, h: e.currentTarget.naturalHeight || 1 })}
        onError={() => onFail()}
        style={
          img
            ? { width: img.w, height: img.h, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`, imageRendering: view.s >= 3 ? 'pixelated' : undefined }
            : { visibility: 'hidden' }
        }
      />
    </div>
  );
}
