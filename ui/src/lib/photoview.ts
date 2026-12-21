/**
 * Pure helpers for the unified fullscreen photo viewer and attached-photo thumbnail strips (T-329).
 */

/** One photo shown in `PhotoViewer`. */
export interface PhotoItem {
  /** stable unique key (remounts the stage cleanly when switching slides) */
  key: string;
  /** image source URL (`blob:`, `data:`, `/api/tasks/…`, `/api/sessions/…/image`) */
  url: string;
  /** accessible label (shown in the header for a single photo; `aria-label` / `alt` always) */
  label: string;
  /** optional quiet metadata shown beside the title or counter (e.g. file size «340 КБ») */
  meta?: string;
}

/** Clamps `index` into `0..count-1`; returns `-1` when the list is empty. */
export function clampPhotoIndex(index: number, count: number): number {
  if (count <= 0) return -1;
  if (!Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.floor(index), count - 1);
}

/** Steps `index` by `step` with wrap-around across `0..count-1`; returns `-1` when empty. */
export function stepPhotoIndex(index: number, step: number, count: number): number {
  if (count <= 0) return -1;
  const base = clampPhotoIndex(index, count);
  return (((base + step) % count) + count) % count;
}

export interface MessageThumb {
  index: number;
  url: string;
  broken: boolean;
}

/**
 * Decides whether a sent chat message renders clickable photo thumbnails or falls back to the quiet «▣ N картинки»
 * counter (T-329): falls back when there are no URLs (older server / showcase default) or when every thumbnail failed.
 */
export function resolveMessageImages(urls: readonly string[], broken: ReadonlySet<number>): { showGrid: boolean; items: MessageThumb[] } {
  if (!urls.length) return { showGrid: false, items: [] };
  const items: MessageThumb[] = urls.map((url, index) => ({
    index,
    url,
    broken: !url || broken.has(index),
  }));
  const showGrid = items.some((it) => !it.broken);
  return { showGrid, items };
}

/** Builds `PhotoItem[]` for a chat message's attached pictures (1-based captions matching the thumbnail strip). */
export function messagePhotoItems(keyPrefix: string, urls: readonly string[]): PhotoItem[] {
  return urls.map((url, i) => ({
    key: `${keyPrefix}:${i}`,
    url,
    label: `Картинка ${i + 1}`,
  }));
}
