/**
 * Fullscreen viewer for user-attached photos (T-329): shared by the chat composer, sent chat messages, the new-task
 * form (PC bar and phone sheet), and the task panel.
 *
 * Uses a modal `<dialog>` portaled into `document.body` so it renders above overflow-clipping sheets (`NewTaskSheet`,
 * D-2026-12-09-T310) and `content-visibility: auto` feed rows (`FeedList`), cooperates with Mac Esc handling
 * (D-2026-12-18-T319), and reuses the file viewer's `ImageStage` + `useNoPageZoom` (D-2026-12-09-T309) for pinch/wheel
 * zoom, pan, double-tap zoom, swipe navigation on touch devices, and tap-outside dismissal.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChatFile } from '@shared/api';
import { IcChevronLeft, IcChevronRight, IcClose, IcImage, IcMinus, IcPlus } from '../icons2';
import { TOUCH_QUERY } from '../lib/mobile';
import { clampPhotoIndex, stepPhotoIndex, type PhotoItem } from '../lib/photoview';
import ImageStage from './chat/viewer/ImageStage';
import { ViewerContext, typingTarget, useNoPageZoom, type ViewerApi, type ZoomControls } from './chat/viewer/useZoom';
import { useMedia } from './useMedia';

export type { PhotoItem } from '../lib/photoview';

export interface PhotoViewerProps {
  photos: readonly PhotoItem[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  /** touch pointer mode; defaults to the viewport's coarse-pointer media query */
  touch?: boolean;
}

export function PhotoViewer({ photos, index, onIndex, onClose, touch }: PhotoViewerProps) {
  const mediaTouch = useMedia(TOUCH_QUERY);
  const isTouch = touch ?? mediaTouch;
  const safeIndex = clampPhotoIndex(index, photos.length);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (safeIndex < 0) closeRef.current();
  }, [safeIndex]);

  if (safeIndex < 0) return null;
  return createPortal(<PhotoViewerDialog photos={photos} index={safeIndex} onIndex={onIndex} onClose={onClose} touch={isTouch} />, document.body);
}

function PhotoViewerDialog({
  photos,
  index,
  onIndex,
  onClose,
  touch,
}: {
  photos: readonly PhotoItem[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  touch: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const many = photos.length > 1;
  const current = photos[index];
  const [zoom, setZoomState] = useState<ZoomControls | null>(null);
  const zoomRef = useRef<ZoomControls | null>(null);
  zoomRef.current = zoom;

  const go = (step: number) => {
    if (photos.length <= 1) return;
    const next = stepPhotoIndex(index, step, photos.length);
    if (next >= 0 && next !== index) onIndex(next);
  };
  const goRef = useRef(go);
  goRef.current = go;

  const close = useCallback(() => ref.current?.close(), []);
  const viewerApi = useMemo<ViewerApi>(
    () => ({ tools: null, setZoom: setZoomState, swipe: (dir) => goRef.current(dir), touch, close }),
    [touch, close],
  );
  useNoPageZoom(zoomRef);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    // focus the dialog itself so keyboard navigation works immediately without a ring on the first button
    d?.focus();
  }, []);

  useEffect(() => {
    if (!many) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (typingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      goRef.current(e.key === 'ArrowLeft' ? -1 : 1);
    };
    const d = ref.current;
    d?.addEventListener('keydown', onKey);
    return () => d?.removeEventListener('keydown', onKey);
  }, [many]);

  return (
    <dialog
      ref={ref}
      className={`pic-view file-view fv-f-image${touch ? ' touch' : ''}`}
      tabIndex={-1}
      aria-label={many ? `${current.label}, ${index + 1} из ${photos.length}` : current.label}
      // stop React synthetic portal bubbling so interacting with or closing the viewer never leaks into NewTaskSheet / Panel,
      // while letting native keydown (Esc on Mac, App.tsx `onEsc`) bubble to window unhindered
      onClose={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onCancel={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('pv-stage')) ref.current?.close();
      }}
    >
      <div className="pv-head">
        {many ? (
          <span className="pv-count">
            {index + 1} / {photos.length}
          </span>
        ) : (
          <span className="fv-name" title={current.label}>
            {current.label}
          </span>
        )}
        {current.meta && <span className="pv-meta">{current.meta}</span>}
        <span className="spacer" />
        {zoom && !touch && (
          <span className="fv-zoom" role="group" aria-label="Масштаб">
            <button type="button" className="btn icon ghost" onClick={() => zoom.zoomOut()} title="Уменьшить (Ctrl −)" aria-label="Уменьшить">
              <IcMinus size={16} />
            </button>
            <button type="button" className="btn ghost fv-zoom-pct" onClick={() => zoom.reset()} title="Исходный размер (Ctrl 0)">
              {zoom.percent} %
            </button>
            <button type="button" className="btn icon ghost" onClick={() => zoom.zoomIn()} title="Увеличить (Ctrl +)" aria-label="Увеличить">
              <IcPlus size={16} />
            </button>
          </span>
        )}
        {many && touch && (
          <>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(-1)} aria-label="Предыдущая картинка">
              <IcChevronLeft />
            </button>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(1)} aria-label="Следующая картинка">
              <IcChevronRight />
            </button>
          </>
        )}
        <button type="button" className="btn icon ghost pv-btn" onClick={close} title="Закрыть (Esc)" aria-label="Закрыть">
          <IcClose />
        </button>
      </div>
      <div className="pv-stage">
        {many && !touch && (
          <button type="button" className="btn icon ghost pv-btn pv-prev" onClick={() => go(-1)} title="Предыдущая (←)" aria-label="Предыдущая картинка">
            <IcChevronLeft />
          </button>
        )}
        <ViewerContext.Provider value={viewerApi}>
          <PhotoStage key={`${current.key}:${current.url}`} photo={current} />
        </ViewerContext.Provider>
        {many && !touch && (
          <button type="button" className="btn icon ghost pv-btn pv-next" onClick={() => go(1)} title="Следующая (→)" aria-label="Следующая картинка">
            <IcChevronRight />
          </button>
        )}
      </div>
    </dialog>
  );
}

/** One slide on the stage; keyed by `photo.key + url` so load failures reset cleanly when switching photos. */
function PhotoStage({ photo }: { photo: PhotoItem }) {
  const [failed, setFailed] = useState(!photo.url);
  const onFail = useCallback(() => setFailed(true), []);
  const stageFile = useMemo<ChatFile>(() => ({ path: photo.key, name: photo.label, kind: 'image', size: 0 }), [photo.key, photo.label]);
  if (failed) {
    return (
      <div className="fv-fail">
        <IcImage size={24} />
        <div>Картинка не загрузилась</div>
      </div>
    );
  }
  return <ImageStage file={stageFile} url={photo.url} onFail={onFail} />;
}
