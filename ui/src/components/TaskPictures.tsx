/**
 * The pictures of a task in its panel (T-094, T-329, ui/design/task-images.md): the ones pasted into the field of the
 * new task. A row of thumbnails under «N картинки»; a press opens the unified fullscreen viewer (`PhotoViewer`) with
 * zoom, buttons, ← → keys, and swipe on touch screens. The files come from the server
 * (`GET /api/tasks/:id/images/:name`), the PC board and the devices alike.
 */
import { useMemo, useState } from 'react';
import { taskImageUrl } from '@shared/api';
import { TOUCH_QUERY } from '../lib/mobile';
import { plural } from '../lib/text';
import { useStore } from '../store';
import { PhotoViewer, type PhotoItem } from './PhotoViewer';
import { useMedia } from './useMedia';

const NO_PICTURES: readonly string[] = [];

export function TaskPictures({ task }: { task: string }) {
  const files = useStore((s) => s.images.get(task)) ?? NO_PICTURES;
  const touch = useMedia(TOUCH_QUERY);
  const [shown, setShown] = useState<number | null>(null);
  const photos = useMemo<PhotoItem[]>(
    () => files.map((f, i) => ({ key: f, url: taskImageUrl(task, f), label: `Картинка ${i + 1}` })),
    [task, files],
  );
  if (!files.length) return null;
  return (
    <div className="task-pics">
      <div className="section-label">{plural(files.length, ['картинка', 'картинки', 'картинок'])}</div>
      <div className="pics-row">
        {files.map((f, i) => (
          <button key={f} type="button" className="pic" onClick={() => setShown(i)} title={`Картинка ${i + 1} — открыть`} aria-label={`Открыть картинку ${i + 1}`}>
            <img src={taskImageUrl(task, f)} alt="" loading="lazy" draggable={false} />
          </button>
        ))}
      </div>
      {shown !== null && photos.length > 0 && <PhotoViewer photos={photos} index={shown} onIndex={setShown} onClose={() => setShown(null)} touch={touch} />}
    </div>
  );
}
