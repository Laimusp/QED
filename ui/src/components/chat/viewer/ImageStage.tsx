/**
 * A picture in the file viewer (T-309, ui/design/chat-files.md §«Зум»): fitted to the stage, zoomed around the point
 * under the fingers (a pinch), the cursor (the wheel, Ctrl + the wheel, a touchpad's pinch) or the middle («− 100 % +»,
 * Ctrl + / −); a double tap or a double click — in to its pixels and back; zoomed in, a finger or the mouse moves it,
 * never past its edges. A fitted picture: a swipe sideways — the next file, a tap beside it — the viewer closes.
 * The page itself never zooms here: the stage is `touch-action: none`, every gesture is its own.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IcCopy, IcRetry } from '../../../icons2';
import { StageTools, type StageProps } from './stage';
import { useStageKey, useViewer, useZoomControls } from './useZoom';
import { copyPicture, hasTransparency } from './picture';
import {
  clampView,
  fitView,
  isZoomed,
  panView,
  pinchOf,
  rotatedSize,
  swipeAction,
  toggleViewAt,
  wheelFactor,
  zoomPercent,
  zoomViewAt,
  type Size,
  type View,
} from './zoom';

/** A step of «+» / «−» of a picture. */
const STEP = 1.5;
/** Two taps within this — a double tap. */
const DOUBLE_TAP_MS = 300;
/** A finger moved less than this — a tap, not a move. */
const TAP_PX = 10;

interface Pt {
  x: number;
  y: number;
}

export default function ImageStage({ file, url, onFail }: StageProps) {
  const { swipe, close, many, notify } = useViewer();
  const box = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [original, setOriginal] = useState<Size | null>(null);
  const [transparent, setTransparent] = useState(false);
  const [turns, setTurns] = useState(0);
  const img = useMemo(() => original && rotatedSize(original, turns), [original, turns]);
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, s: 1 });
  /** the view as the last handler left it: gestures read it between renders */
  const viewRef = useRef(view);
  viewRef.current = view;
  const previous = useRef<{ img: Size; stage: Size } | null>(null);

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
    const old = previous.current;
    previous.current = { img, stage };
    setView((v) => (!old || img !== old.img || !isZoomed(v, old.img, old.stage) || !isZoomed(v, img, stage) ? fitView(img, stage) : clampView(v, img, stage)));
  }, [img, stage]);

  const zoomTo = useCallback(
    (s: number, p?: Pt) => {
      if (!img) return;
      setView((v) => zoomViewAt(v, s, p?.x ?? stage.w / 2, p?.y ?? stage.h / 2, img, stage));
    },
    [img, stage],
  );

  const fit = () => img && setView(fitView(img, stage));
  const rotate = (dir: number) => setTurns((t) => (t + dir + 4) % 4);
  const copy = () => {
    if (picture.current) void copyPicture(picture.current).then((ok) => notify?.(ok ? 'Картинка скопирована' : 'Не удалось скопировать картинку'));
  };
  useStageKey((e) => {
    if (!img || e.altKey) return false;
    if (e.ctrlKey || e.metaKey) {
      if (e.code !== 'KeyC' || e.shiftKey) return false;
      if (!e.repeat) copy();
    } else if (e.code === 'KeyR') {
      if (!e.repeat) rotate(e.shiftKey ? -1 : 1);
    } else if (e.shiftKey) return false;
    else if (e.code === 'Digit1' || e.code === 'Numpad1') zoomTo(1);
    else if (e.code === 'Digit0' || e.code === 'Numpad0') fit();
    else return false;
    return true;
  });
  useZoomControls(img ? zoomPercent(view.s) : null, {
    dimensions: original ? `${original.w} × ${original.h}` : undefined,
    actual: () => (viewRef.current.s === 1 ? fit() : zoomTo(1)),
    zoomIn: () => zoomTo(viewRef.current.s * STEP),
    zoomOut: () => zoomTo(viewRef.current.s / STEP),
    reset: fit,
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
      if (!e.ctrlKey && !e.metaKey && e.deltaMode === 0 && e.deltaX && !isZoomed(v, img, stage)) return;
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
    let drag: { start: Pt; last: Pt; moved: boolean; onPicture: boolean; swipe: boolean } | null = null;
    const dialog = el.closest('dialog');
    const follow = (dx = 0, dy = 0) => {
      const down = Math.abs(dx) < dy;
      const fade = down ? Math.min(1, dy / Math.max(1, stage.h * 0.6)) : 0;
      el.style.transform = down ? `translateY(${dy}px) scale(${1 - fade * 0.2})` : many && dx ? `translateX(${dx}px)` : '';
      if (down) dialog?.style.setProperty('--photo-opacity', String(1 - fade * 0.8));
      else dialog?.style.removeProperty('--photo-opacity');
    };
    let lastTap: { at: number; p: Pt } | null = null;
    // Measure before the first finger moves. Drag feedback transforms the box itself.
    let bounds = el.getBoundingClientRect();
    const local = (e: PointerEvent): Pt => ({ x: e.clientX - bounds.left, y: e.clientY - bounds.top });
    const onPicture = (p: Pt) => {
      const v = viewRef.current;
      return p.x >= v.x && p.y >= v.y && p.x <= v.x + img.w * v.s && p.y <= v.y + img.h * v.s;
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (!pts.size) bounds = el.getBoundingClientRect();
      const p = local(e);
      pts.set(e.pointerId, p);
      el.setPointerCapture(e.pointerId);
      if (pts.size === 2) {
        follow();
        lastTap = null;
        const [a, b] = [...pts.values()];
        const g = pinchOf(a, b);
        pinch = { d: Math.max(g.d, 1), mid: { x: g.x, y: g.y }, v: viewRef.current };
        drag = null;
      } else if (pts.size === 1) {
        drag = { start: p, last: p, moved: false, onPicture: onPicture(p), swipe: e.pointerType !== 'mouse' && !isZoomed(viewRef.current, img, stage) };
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
      if (drag.moved && drag.swipe) follow(p.x - drag.start.x, p.y - drag.start.y);
      else if (drag.moved && isZoomed(viewRef.current, img, stage)) setView((v) => panView(v, dx, dy, img, stage));
    };
    const up = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pinch) {
        if (pts.size < 2) pinch = null;
        // the finger left on the screen goes on moving the picture from where it is
        if (pts.size === 1) {
          const rest = [...pts.values()][0];
          drag = { start: rest, last: rest, moved: true, onPicture: true, swipe: false };
        }
        return;
      }
      const d = drag;
      drag = null;
      follow();
      if (!d || e.type === 'pointercancel') return;
      const p = local(e);
      const v = viewRef.current;
      if (d.moved) {
        // a fitted picture swiped sideways: the next or the previous file
        const dx = p.x - d.start.x;
        const dy = p.y - d.start.y;
        const action = d.swipe ? swipeAction(dx, dy) : null;
        if (action === 'close') close();
        else if (action) swipe(action);
        return;
      }
      if (!d.onPicture || !onPicture(p)) {
        lastTap = null;
        if (!d.onPicture && !isZoomed(v, img, stage)) close();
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
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      follow();
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  }, [img, stage, swipe, close, many]);

  const zoomed = img ? isZoomed(view, img, stage) : false;
  return (
    <div ref={box} className={`fv-img${zoomed ? ' zoomed' : ''}`} aria-label={file.name}>
      {original && (
        <StageTools>
          <button type="button" className="btn ghost fv-save" title="Повернуть (R)" aria-label="Повернуть" onClick={() => rotate(1)}>
            <IcRetry size={16} />
            <span className="fv-save-word">Повернуть</span>
          </button>
          <button type="button" className="btn ghost fv-save" title="Копировать картинку (Ctrl+C)" aria-label="Копировать картинку" onClick={copy}>
            <IcCopy size={16} />
            <span className="fv-save-word">Копировать</span>
          </button>
        </StageTools>
      )}
      <img
        ref={picture}
        className={transparent ? 'fv-alpha' : undefined}
        src={url}
        alt={file.name}
        draggable={false}
        onLoad={({ currentTarget: image }) => {
          setOriginal({ w: image.naturalWidth || 1, h: image.naturalHeight || 1 });
          if (/\.(png|webp|svg|avif|gif)$/i.test(file.name) || !file.name.includes('.')) setTransparent(hasTransparency(image));
        }}
        onError={() => onFail()}
        style={
          img && original
            ? {
                width: original.w,
                height: original.h,
                transform: `translate(${view.x + (img.w * view.s) / 2}px, ${view.y + (img.h * view.s) / 2}px) scale(${view.s}) rotate(${turns * 90}deg) translate(-50%, -50%)`,
                imageRendering: view.s >= 3 ? 'pixelated' : undefined,
              }
            : { visibility: 'hidden' }
        }
      />
    </div>
  );
}
