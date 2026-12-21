/**
 * Drag-and-drop photo intake for the session chat (T-322, ui/design/chat.md §«Картинки в поле»).
 * Pure classification, overlay state derivation, flicker-free depth tracking, and internal-drag guards — all testable
 * without DOM globals. Shares MIME normalization and image detection rules with `pictures.ts` (T-310) and server caps
 * with `Shots.tsx` (T-064).
 */
import { CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX } from '@shared/api';
import { plural } from '@shared/labels';
import { isLikelyImageFile, normalizeMime } from './pictures';

const MB = 1024 * 1024;
const FORMATS_LIST = 'png, jpeg, gif и webp';
const FORMATS_UPPER = 'PNG, JPEG, GIF, WebP';

/** Lifecycle phase of the chat drag-and-drop overlay. */
export type ChatDropPhase = 'idle' | 'over' | 'dropped';

/** Semantic status of the active drag payload and composer availability. */
export type ChatDropStatus = 'ready' | 'partial' | 'invalid' | 'limit' | 'blocked';

/** Verdict derived from inspecting `DataTransfer` during dragenter/dragover. */
export type DragVerdict = 'ready' | 'partial' | 'invalid';

/** Summary of what the browser exposes about dragged files before drop. */
export interface DragInspection {
  verdict: DragVerdict;
  total: number;
  images: number;
  ambiguous: number;
  unsupported: number;
}

/** Complete view model rendered by `ChatDropOverlay`. */
export interface ChatDropOverlayState {
  phase: ChatDropPhase;
  status: ChatDropStatus;
  /** True when the pointer is over the lower composer region for extra visual focus. */
  overComposer: boolean;
  imageCount: number;
  unsupportedCount: number;
  totalCount: number;
  remaining: number;
  droppedCount: number;
  title: string;
  subtitle: string;
}

/** Ref contract exposed by `Composer` to `ChatView` so drops reuse the exact photo pipeline without extra re-renders. */
export interface ChatDropTarget {
  canAccept: boolean;
  blockedReason: string;
  remaining: number;
  accept: (files: readonly File[], fallbackWhy?: string) => Promise<{ added: number; why: string }>;
  refuse: (why: string) => void;
}

/** Minimal DataTransferItem shape for testability without DOM globals. */
export interface DragItemLike {
  readonly kind: string;
  readonly type: string;
  getAsFile?: () => File | null;
  webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
}

/** Minimal DataTransfer shape for testability without DOM globals. */
export interface DragDataLike {
  readonly types?: ArrayLike<string>;
  readonly items?: ArrayLike<DragItemLike>;
  readonly files?: ArrayLike<File>;
}

/** Minimal DOMRect shape for boundary checks on dragleave. */
export interface RectLike {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export const IDLE_DROP_OVERLAY: ChatDropOverlayState = {
  phase: 'idle',
  status: 'ready',
  overComposer: false,
  imageCount: 0,
  unsupportedCount: 0,
  totalCount: 0,
  remaining: CHAT_IMAGES_MAX,
  droppedCount: 0,
  title: '',
  subtitle: '',
};

/** True when a file name carries an explicit extension (`report.pdf` -> true, `screenshot` -> false, `.env` -> false). */
export function hasFileExtension(name: string): boolean {
  const clean = name.trim();
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1;
}

/**
 * True when a drag event carries OS files rather than a text selection, link, or internal DOM element.
 * Mirrors `carriesFiles` in `promptfile.ts`, plus a fallback to `items`/`files` for synthetic events.
 */
export function hasFilePayload(data: DragDataLike | null | undefined): boolean {
  if (!data) return false;
  if (data.types && Array.from(data.types).includes('Files')) return true;
  if (data.items && Array.from(data.items).some((i) => i.kind === 'file')) return true;
  if (data.files && data.files.length > 0) return true;
  return false;
}

/** True while the board's own pointer-driven card or session drag is in flight (`Board.tsx`, `SessionList.tsx`). */
export function isBoardDragActive(bodyClassList?: Pick<DOMTokenList, 'contains'> | null): boolean {
  const list = bodyClassList ?? (typeof document !== 'undefined' ? document.body?.classList : null);
  return !!list && (list.contains('card-drag') || list.contains('proj-drag'));
}

/**
 * Tracks native HTML5 drags that originated inside this document (selected text, links, images on the page).
 * External OS file drags never fire `dragstart` inside the page, so this blocks any accidental in-page drag even if a
 * browser populates synthetic `Files` data for a dragged `<img>`.
 */
let internalDragCount = 0;
let internalDragActive = false;
let internalDragCleanup: (() => void) | null = null;

function ensureInternalDragListeners(): void {
  if (internalDragCleanup || typeof window === 'undefined' || typeof document === 'undefined') return;
  const onStart = () => {
    internalDragActive = true;
  };
  const onEnd = () => {
    internalDragActive = false;
  };
  document.addEventListener('dragstart', onStart, true);
  window.addEventListener('dragend', onEnd, true);
  window.addEventListener('drop', onEnd, true);
  window.addEventListener('blur', onEnd);
  internalDragCleanup = () => {
    document.removeEventListener('dragstart', onStart, true);
    window.removeEventListener('dragend', onEnd, true);
    window.removeEventListener('drop', onEnd, true);
    window.removeEventListener('blur', onEnd);
    internalDragActive = false;
    internalDragCleanup = null;
  };
}

/** Subscribes to in-page `dragstart` tracking while a mounted `ChatView` listens for external file drops. */
export function retainInternalDragGuard(): () => void {
  internalDragCount += 1;
  ensureInternalDragListeners();
  return () => {
    internalDragCount = Math.max(0, internalDragCount - 1);
    if (internalDragCount === 0) internalDragCleanup?.();
  };
}

/** True when a native HTML5 drag started inside this browser window. */
export function isInternalDragActive(): boolean {
  return internalDragActive;
}

/** Classifies files exposed by `DataTransfer` during `dragenter`/`dragover` (before `drop` grants file bytes). */
export function inspectDragTransfer(data: DragDataLike | null | undefined): DragInspection {
  if (!data) return { verdict: 'ready', total: 0, images: 0, ambiguous: 0, unsupported: 0 };
  const fileItems = Array.from(data.items ?? []).filter((i) => i.kind === 'file');
  const rawFiles = Array.from(data.files ?? []);

  let images = 0;
  let ambiguous = 0;
  let unsupported = 0;

  if (fileItems.length > 0) {
    for (let idx = 0; idx < fileItems.length; idx++) {
      const item = fileItems[idx]!;
      const mime = normalizeMime(item.type || '');
      if (mime.startsWith('image/')) {
        images++;
      } else if (!mime) {
        const companion = rawFiles[idx];
        if (companion?.name) {
          if (isLikelyImageFile({ type: '', name: companion.name })) images++;
          else if (hasFileExtension(companion.name)) unsupported++;
          else ambiguous++;
        } else {
          ambiguous++;
        }
      } else {
        unsupported++;
      }
    }
  } else if (rawFiles.length > 0) {
    for (const file of rawFiles) {
      const mime = normalizeMime(file.type || '');
      if (mime.startsWith('image/')) images++;
      else if (!mime) {
        if (isLikelyImageFile({ type: '', name: file.name })) images++;
        else if (hasFileExtension(file.name)) unsupported++;
        else ambiguous++;
      } else {
        unsupported++;
      }
    }
  }

  const total = images + ambiguous + unsupported;
  let verdict: DragVerdict = 'ready';
  if (total > 0 && images === 0 && ambiguous === 0) verdict = 'invalid';
  else if (images > 0 && unsupported > 0) verdict = 'partial';
  return { verdict, total, images, ambiguous, unsupported };
}

/**
 * Extracts dropped `File` objects synchronously from `DataTransfer` (browsers clear it after the event returns).
 * Separates dropped directories when `webkitGetAsEntry` exposes them so users receive a clear refusal instead of a
 * broken zero-byte read.
 */
export function extractDroppedFiles(data: DragDataLike | null | undefined): { files: File[]; directoryCount: number } {
  if (!data) return { files: [], directoryCount: 0 };
  const items = Array.from(data.items ?? []).filter((i) => i.kind === 'file');
  if (items.length > 0) {
    const files: File[] = [];
    let directoryCount = 0;
    for (const item of items) {
      let isDir = false;
      try {
        isDir = !!item.webkitGetAsEntry?.()?.isDirectory;
      } catch {
        isDir = false;
      }
      if (isDir) {
        directoryCount++;
        continue;
      }
      const f = item.getAsFile?.();
      if (f) files.push(f);
    }
    if (files.length > 0 || directoryCount > 0) return { files, directoryCount };
  }
  return { files: Array.from(data.files ?? []), directoryCount: 0 };
}

export interface PartitionedDrop {
  /** Files sent through `preparePictures` + `fitShots` (images or extensionless files needing magic-byte sniffing). */
  candidates: File[];
  /** Definitely non-image files filtered out immediately so we can explain why cleanly. */
  rejected: File[];
  directoryCount: number;
  /** Human-readable refusal or partial-skip note (empty when every file is an image candidate). */
  why: string;
}

/** Splits dropped files into image candidates and non-image rejections with concise Russian feedback. */
export function partitionDroppedFiles(files: readonly File[], directoryCount = 0): PartitionedDrop {
  const candidates: File[] = [];
  const rejected: File[] = [];
  for (const file of files) {
    const mime = normalizeMime(file.type || '');
    if (mime.startsWith('image/')) {
      candidates.push(file);
    } else if (!mime && (isLikelyImageFile(file) || !hasFileExtension(file.name))) {
      candidates.push(file);
    } else {
      rejected.push(file);
    }
  }

  let why = '';
  const skipped = rejected.length + directoryCount;
  if (candidates.length === 0) {
    if (rejected.length === 0 && directoryCount > 0) {
      why = directoryCount === 1
        ? `Папку не прикрепить — перетащи сами картинки (${FORMATS_LIST})`
        : `Папки не прикрепить — перетащи сами картинки (${FORMATS_LIST})`;
    } else if (rejected.length === 1 && directoryCount === 0) {
      const name = rejected[0]!.name.trim();
      why = name
        ? `Файл «${name}» не вставить — подходят ${FORMATS_LIST}`
        : `Этот файл не вставить — подходят ${FORMATS_LIST}`;
    } else if (skipped > 0) {
      why = `Эти файлы (${skipped}) не вставить — подходят ${FORMATS_LIST}`;
    }
  } else if (skipped > 0) {
    why = `${plural(skipped, ['Пропущен', 'Пропущено', 'Пропущено'])} ${skipped} ${plural(skipped, ['неподходящий файл', 'неподходящих файла', 'неподходящих файлов'])} — подходят ${FORMATS_LIST}`;
  }

  return { candidates, rejected, directoryCount, why };
}

/** Appropriate `dataTransfer.dropEffect` for the overlay status so the OS cursor matches the drop zone. */
export function dropEffectForStatus(status: ChatDropStatus): 'copy' | 'none' {
  return status === 'ready' || status === 'partial' ? 'copy' : 'none';
}

/** Derives the full overlay view model from the drag phase, file inspection, and composer availability. */
export function buildDropOverlayState(opts: {
  phase: ChatDropPhase;
  inspection: DragInspection;
  canAccept: boolean;
  blockedReason?: string;
  remaining: number;
  overComposer: boolean;
  droppedCount?: number;
}): ChatDropOverlayState {
  const { phase, inspection, canAccept, blockedReason = '', remaining, overComposer, droppedCount = 0 } = opts;
  const safeRemaining = Math.max(0, Math.min(CHAT_IMAGES_MAX, remaining));

  if (phase === 'idle') {
    return { ...IDLE_DROP_OVERLAY, remaining: safeRemaining };
  }

  if (phase === 'dropped') {
    const n = Math.max(1, droppedCount);
    return {
      phase: 'dropped',
      status: 'ready',
      overComposer: true,
      imageCount: n,
      unsupportedCount: 0,
      totalCount: n,
      remaining: safeRemaining,
      droppedCount: n,
      title: n === 1 ? 'Фото прикреплено' : `Прикреплено ${n} фото`,
      subtitle: 'Можно добавить текст или сразу отправить',
    };
  }

  let status: ChatDropStatus = 'ready';
  if (!canAccept) status = 'blocked';
  else if (inspection.verdict === 'invalid') status = 'invalid';
  else if (safeRemaining <= 0) status = 'limit';
  else if (inspection.verdict === 'partial') status = 'partial';

  const maxMb = Math.round(CHAT_IMAGES_BYTES_MAX / MB);
  let title = 'Отпусти, чтобы прикрепить фото';
  let subtitle = safeRemaining < CHAT_IMAGES_MAX
    ? `${FORMATS_UPPER} · можно добавить ещё ${safeRemaining}`
    : `${FORMATS_UPPER} · до ${CHAT_IMAGES_MAX} фото, ${maxMb} МБ`;

  if (status === 'blocked') {
    title = 'Сейчас фото не прикрепить';
    subtitle = blockedReason || 'Чат сейчас не принимает сообщения';
  } else if (status === 'invalid') {
    title = 'Подходят только изображения';
    subtitle = `Можно прикрепить ${FORMATS_UPPER}`;
  } else if (status === 'limit') {
    title = `В сообщении уже ${CHAT_IMAGES_MAX} фото`;
    subtitle = 'Убери лишние миниатюры в поле, чтобы добавить новые';
  } else if (status === 'partial') {
    const take = Math.min(inspection.images, safeRemaining);
    title = take === 1 ? 'Отпусти — прикрепится 1 фото' : `Отпусти — прикрепятся ${take} фото`;
    const skip = inspection.unsupported;
    subtitle = `${skip} ${plural(skip, ['неподходящий файл пропустим', 'неподходящих файла пропустим', 'неподходящих файлов пропустим'])}`;
  } else if (inspection.images > 1 && inspection.ambiguous === 0) {
    if (inspection.images > safeRemaining) {
      title = `Прикрепятся первые ${safeRemaining} из ${inspection.images} фото`;
      subtitle = `В одном сообщении — до ${CHAT_IMAGES_MAX} картинок`;
    } else {
      title = `Отпусти, чтобы прикрепить ${inspection.images} фото`;
      subtitle = overComposer ? 'Прикрепятся прямо к сообщению' : `${FORMATS_UPPER} · до ${CHAT_IMAGES_MAX} фото, ${maxMb} МБ`;
    }
  } else if (overComposer) {
    subtitle = safeRemaining < CHAT_IMAGES_MAX
      ? `Прикрепится к сообщению · ещё до ${safeRemaining} фото`
      : 'Прикрепится прямо к сообщению внизу';
  }

  return {
    phase: 'over',
    status,
    overComposer,
    imageCount: inspection.images,
    unsupportedCount: inspection.unsupported,
    totalCount: inspection.total,
    remaining: safeRemaining,
    droppedCount: 0,
    title,
    subtitle,
  };
}

/**
 * Computes the next nested drag depth on `dragenter`/`dragleave` without flickering over child elements.
 * - `relatedInside === true`: cursor moved to a descendant inside the chat container (never drops to 0).
 * - `relatedInside === false`: browser explicitly reported leaving to an element outside the container (resets to 0).
 * - `relatedInside === null`: `relatedTarget` was null (left the window or unsupported) -> decrement, or reset to 0
 *   when pointer coordinates already lie outside the container box.
 */
export function nextDragDepth(
  depth: number,
  kind: 'enter' | 'leave',
  relatedInside: boolean | null = null,
  pointOutside = false,
): number {
  if (kind === 'enter') return Math.max(0, depth) + 1;
  if (relatedInside === true) return Math.max(1, depth - 1);
  if (relatedInside === false || pointOutside) return 0;
  return Math.max(0, depth - 1);
}

/** True when a dragleave event's client coordinates already sit outside the container rect (or are 0,0 at window exit). */
export function isPointOutsideRect(clientX: number, clientY: number, rect: RectLike): boolean {
  if (clientX === 0 && clientY === 0) return true;
  return clientX <= rect.left || clientX >= rect.right || clientY <= rect.top || clientY >= rect.bottom;
}

/** Shallow value equality for overlay view models so rapid `dragover` ticks skip redundant React renders. */
export function sameDropOverlayState(a: ChatDropOverlayState, b: ChatDropOverlayState): boolean {
  return (
    a.phase === b.phase &&
    a.status === b.status &&
    a.overComposer === b.overComposer &&
    a.imageCount === b.imageCount &&
    a.unsupportedCount === b.unsupportedCount &&
    a.totalCount === b.totalCount &&
    a.remaining === b.remaining &&
    a.droppedCount === b.droppedCount &&
    a.title === b.title &&
    a.subtitle === b.subtitle
  );
}
