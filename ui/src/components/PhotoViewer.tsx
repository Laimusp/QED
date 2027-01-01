/**
 * Fullscreen viewer for user-attached photos (T-329): shared by the chat composer, sent chat messages, the new-task
 * form (PC bar and phone sheet), and the task panel.
 *
 * Uses a modal `<dialog>` portaled into `document.body` so it renders above overflow-clipping sheets (`NewTaskSheet`,
 * D-2026-12-09-T310) and `content-visibility: auto` feed rows (`FeedList`), cooperates with Mac Esc handling
 * (D-2026-12-18-T319), and reuses the file viewer's `ImageStage` + `useNoPageZoom` (D-2026-12-09-T309) for pinch/wheel
 * zoom, pan, double-tap zoom, swipe navigation on touch devices, and tap-outside dismissal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChatFile } from '@shared/api';
import { IcImage } from '../icons2';
import { TOUCH_QUERY } from '../lib/mobile';
import { clampPhotoIndex, type PhotoItem } from '../lib/photoview';
import ImageStage from './chat/viewer/ImageStage';
import { ViewerDialog } from './chat/viewer/ViewerDialog';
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
  const current = photos[safeIndex];
  return createPortal(
    <ViewerDialog
      photo
      name={current.label}
      meta={current.meta}
      format="image"
      url={current.url}
      touch={isTouch}
      index={safeIndex}
      count={photos.length}
      onIndex={onIndex}
      onClose={onClose}
      neighbour={(i) => ({ url: photos[i].url, format: 'image' })}
    >
      <PhotoStage key={`${current.key}:${current.url}`} photo={current} />
    </ViewerDialog>,
    document.body,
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
