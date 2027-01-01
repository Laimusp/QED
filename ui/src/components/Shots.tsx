/**
 * Pictures attached to a field and not sent yet: the chat's (T-064, ui/design/chat.md §«Картинки в поле») and a new
 * task's (T-094, ui/design/task-images.md). Ctrl+V on a computer or the quiet photo button (T-310) puts thumbnails
 * above/below the text, «×» takes one away; what the server would refuse (kind, count, bytes together) is said at once
 * in one quiet line, and the pictures that fit stay.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactElement, type Ref, type RefObject } from 'react';
import { CHAT_ATTACHMENTS_BYTES_MAX, CHAT_ATTACHMENTS_MAX, CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX, CHAT_IMAGE_TYPES, chatFileKind, type ChatFileKind } from '@shared/api';
import { CHAT_FILE_FORMAT_LABEL, CHAT_FILE_KIND_LABEL } from '@shared/labels';
import { IcArchive, IcAttach, IcClose, IcCopy, IcDatabase, IcFile, IcGlobe, IcImage, IcMusic, IcSlides, IcSpinner, IcTable, IcVideo, type IconProps } from '../icons2';
import { photoMenuPlace } from '../lib/menu';
import { canReadClipboard, isLikelyImageFile, prepareChatAttachments, preparePictures, readClipboardPictures, type PreparedAttachment } from '../lib/pictures';
import { PhotoViewer, type PhotoItem } from './PhotoViewer';
import { fileFormat, fileSizeWords, nameParts, type FileFormat } from './chat/fileview';

/** An attachment pasted/picked and not sent yet: its file, preview blob URL, and kind (`'image'` by default). */
export interface Shot {
  id: string;
  file: File;
  url: string;
  kind?: 'image' | 'file';
}

export function isFileShot(s: Pick<Shot, 'kind'>): boolean {
  return s.kind === 'file';
}

let shotSeq = 0;
/** A thumbnail of `file`: its address lives until `URL.revokeObjectURL` (or the page goes). */
export function newShot(file: File): Shot {
  return { id: `shot:${++shotSeq}`, file, url: URL.createObjectURL(file), kind: 'image' };
}

/** A non-image file attachment chip (T-405): its blob URL supports pre-send preview until revoked. */
export function newFileShot(file: File): Shot {
  return { id: `shot:${++shotSeq}`, file, url: URL.createObjectURL(file), kind: 'file' };
}

export const MB = 1024 * 1024;

/**
 * The pictures of a paste: none when it carries text — Ctrl+V pastes the text then, as in a terminal (cells copied from
 * Excel bring a picture of themselves along); else its image files (a screenshot, «Копировать картинку», a file copied
 * in Explorer).
 */
export function pastedPictures(data: DataTransfer): File[] {
  if (data.getData('text/plain').trim()) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((i) => i.kind === 'file')
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f && isLikelyImageFile(f));
  if (fromItems.length) return fromItems;
  return Array.from(data.files ?? []).filter((f) => isLikelyImageFile(f));
}

/**
 * Any files carried by a clipboard paste in the chat (T-405):
 * - Windows Explorer file copy / screenshots: empty `text/plain` + file items → returns all files;
 * - macOS Finder file copy: `text/plain` equals the filename(s) with no `text/html` → returns all files;
 * - Rich text copies (Excel/Word cells carrying `text/html` + a synthetic `image.png`): returns `[]` so text pastes.
 */
export function pastedAttachments(data: DataTransfer): File[] {
  const fromItems = Array.from(data.items ?? [])
    .filter((i) => i.kind === 'file')
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f);
  const files = fromItems.length ? fromItems : Array.from(data.files ?? []);
  if (!files.length) return [];
  const plain = data.getData('text/plain').trim();
  if (!plain) return files;
  const html = data.getData('text/html').trim();
  if (!html) {
    const lines = plain
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === files.length && lines.every((l, i) => l === files[i]!.name)) return files;
  }
  return [];
}

/** A picture's bytes in base64 — what goes to the server (`images` of the chat's message and of a new task). */
export function toBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('картинка не прочиталась'));
    r.readAsDataURL(file);
  });
}

/** «340 КБ», «2,4 МБ». */
export function sizeWords(bytes: number): string {
  return bytes < MB ? `${Math.max(1, Math.round(bytes / 1024))} КБ` : `${(bytes / MB).toFixed(1).replace('.', ',')} МБ`;
}

/** What the pictures go with: the limits are the same, the words name it. */
export type ShotsFor = 'message' | 'task';

const LIMIT_WORDS: Record<ShotsFor, { count: string; bytes: string }> = {
  message: { count: `В одном сообщении — до ${CHAT_IMAGES_MAX} картинок`, bytes: `Картинки одного сообщения — до ${CHAT_IMAGES_BYTES_MAX / MB} МБ вместе` },
  task: { count: `К одной задаче — до ${CHAT_IMAGES_MAX} картинок`, bytes: `Картинки одной задачи — до ${CHAT_IMAGES_BYTES_MAX / MB} МБ вместе` },
};

/**
 * `files` after `shots` within the server's limits (CHAT_IMAGE_TYPES, CHAT_IMAGES_MAX, CHAT_IMAGES_BYTES_MAX): those
 * that fit go in, in order; `why` — the last refusal in words ('' — every one went in).
 */
export function fitShots(shots: readonly Shot[], files: readonly File[], what: ShotsFor, make: (f: File) => Shot = newShot): { next: Shot[]; why: string } {
  let next = [...shots];
  let bytes = next.reduce((n, s) => n + s.file.size, 0);
  let why = '';
  for (const f of files) {
    if (!CHAT_IMAGE_TYPES.includes(f.type)) {
      why = `Картинку ${f.type.replace(/^image\//, '') || 'этого вида'} не вставить — подходят png, jpeg, gif и webp`;
      continue;
    }
    if (next.length >= CHAT_IMAGES_MAX) {
      why = LIMIT_WORDS[what].count;
      break;
    }
    if (bytes + f.size > CHAT_IMAGES_BYTES_MAX) {
      why = LIMIT_WORDS[what].bytes;
      break;
    }
    bytes += f.size;
    next = [...next, make(f)];
  }
  return { next, why };
}

/**
 * Fits mixed chat attachments (images + any files, T-405) within the combined count (`CHAT_ATTACHMENTS_MAX`),
 * image-only byte cap (`CHAT_IMAGES_BYTES_MAX`), and combined byte cap (`CHAT_ATTACHMENTS_BYTES_MAX`).
 */
export function fitAttachments(
  shots: readonly Shot[],
  items: readonly PreparedAttachment[],
  makeImage: (f: File) => Shot = newShot,
  makeFile: (f: File) => Shot = newFileShot,
): { next: Shot[]; why: string; addedImages: number; addedFiles: number } {
  let next = [...shots];
  let totalBytes = next.reduce((n, s) => n + s.file.size, 0);
  let imageBytes = next.reduce((n, s) => n + (isFileShot(s) ? 0 : s.file.size), 0);
  let why = '';
  let addedImages = 0;
  let addedFiles = 0;
  for (const item of items) {
    if (next.length >= CHAT_ATTACHMENTS_MAX) {
      why = `В одном сообщении — до ${CHAT_ATTACHMENTS_MAX} вложений`;
      break;
    }
    const kind: 'image' | 'file' = item.kind === 'image' && CHAT_IMAGE_TYPES.includes(item.file.type) ? 'image' : 'file';
    if (kind === 'image' && imageBytes + item.file.size > CHAT_IMAGES_BYTES_MAX) {
      why = `Картинки одного сообщения — до ${CHAT_IMAGES_BYTES_MAX / MB} МБ вместе`;
      break;
    }
    if (totalBytes + item.file.size > CHAT_ATTACHMENTS_BYTES_MAX) {
      why = `Вложения одного сообщения — до ${CHAT_ATTACHMENTS_BYTES_MAX / MB} МБ вместе`;
      break;
    }
    totalBytes += item.file.size;
    if (kind === 'image') {
      imageBytes += item.file.size;
      addedImages++;
      next = [...next, makeImage(item.file)];
    } else {
      addedFiles++;
      next = [...next, makeFile(item.file)];
    }
  }
  return { next, why, addedImages, addedFiles };
}

/**
 * Chat attachment hook supporting any files + native images via file picker, mobile photo picker, clipboard, or drop (T-405).
 */
export function useChatAttach({
  shotsNow,
  onShots,
  onWhy,
  onMenuClose,
}: {
  shotsNow: RefObject<readonly Shot[]>;
  onShots: (next: Shot[]) => void;
  onWhy: (why: string) => void;
  onMenuClose?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [readingClipboard, setReadingClipboard] = useState(false);
  const pendingRef = useRef(0);
  const readingRef = useRef(false);
  const mounted = useRef(true);
  const callbacks = useRef({ onShots, onWhy, onMenuClose });
  callbacks.current = { onShots, onWhy, onMenuClose };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const addFiles = async (files: readonly File[], fallbackWhy = ''): Promise<{ added: number; addedImages: number; addedFiles: number; why: string }> => {
    if (!files.length) return { added: 0, addedImages: 0, addedFiles: 0, why: fallbackWhy };
    pendingRef.current++;
    setPreparing(true);
    try {
      const remaining = Math.max(0, CHAT_ATTACHMENTS_MAX - shotsNow.current.length);
      const ready = await prepareChatAttachments(files, remaining);
      if (!mounted.current) return { added: 0, addedImages: 0, addedFiles: 0, why: '' };
      const { next, why, addedImages, addedFiles } = fitAttachments(shotsNow.current, ready);
      const added = addedImages + addedFiles;
      const note = why || fallbackWhy;
      callbacks.current.onShots(next);
      callbacks.current.onWhy(note);
      return { added, addedImages, addedFiles, why: note };
    } finally {
      pendingRef.current = Math.max(0, pendingRef.current - 1);
      if (mounted.current && pendingRef.current === 0) setPreparing(false);
    }
  };

  const pickFiles = () => {
    callbacks.current.onMenuClose?.();
    inputRef.current?.click();
  };

  const pickPhotos = () => {
    callbacks.current.onMenuClose?.();
    photoInputRef.current?.click();
  };

  const pasteClipboard = () => {
    if (readingRef.current) return;
    readingRef.current = true;
    setReadingClipboard(true);
    void readClipboardPictures().then((res) => {
      readingRef.current = false;
      if (!mounted.current) return;
      setReadingClipboard(false);
      callbacks.current.onMenuClose?.();
      if (res.files.length) void addFiles(res.files);
      else callbacks.current.onWhy(res.why);
    });
  };

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    if (files.length) void addFiles(files);
  };

  return {
    inputRef,
    photoInputRef,
    busy: preparing || readingClipboard,
    readingClipboard,
    addFiles,
    pickFiles,
    pickPhotos,
    pasteClipboard,
    onInputChange,
  };
}

/** Hidden inputs for chat attachments: all files (desktop & mobile «Файлы») + photos (mobile «Фото», T-405). */
export function AttachInput({
  inputRef,
  photoInputRef,
  onChange,
}: {
  inputRef: Ref<HTMLInputElement>;
  photoInputRef?: Ref<HTMLInputElement>;
  onChange: (e: ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <>
      <input ref={inputRef} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={onChange} />
      {photoInputRef && <input ref={photoInputRef} type="file" accept="image/*" multiple hidden tabIndex={-1} aria-hidden="true" onChange={onChange} />}
    </>
  );
}

/** Quiet icon-only attach button for the chat composer (T-405): opens file picker on desktop, menu on touch. */
export function AttachButton({
  btnRef,
  open = false,
  busy = false,
  disabled = false,
  hasMenu = false,
  className = '',
  onClick,
}: {
  btnRef?: Ref<HTMLButtonElement>;
  open?: boolean;
  busy?: boolean;
  disabled?: boolean;
  hasMenu?: boolean;
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      ref={btnRef}
      type="button"
      className={`cmp-btn pic${open ? ' on' : ''}${className ? ` ${className}` : ''}`}
      title="Прикрепить файлы"
      aria-label="Прикрепить файлы"
      aria-haspopup={hasMenu ? 'menu' : undefined}
      aria-expanded={hasMenu ? open : undefined}
      disabled={disabled || busy}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {busy ? <IcSpinner size={16} className="spin" /> : <IcAttach size={18} />}
    </button>
  );
}

/** Compact mobile attachment menu: pick any file, pick from photo library, or paste image from clipboard (T-405). */
export function AttachMenuItems({
  reading = false,
  showClipboard = false,
  onPickFiles,
  onPickPhotos,
  onPasteClipboard,
}: {
  reading?: boolean;
  showClipboard?: boolean;
  onPickFiles: () => void;
  onPickPhotos: () => void;
  onPasteClipboard: () => void;
}) {
  return (
    <>
      <button type="button" role="menuitem" className="item" disabled={reading} onClick={onPickFiles}>
        <IcAttach size={16} />
        <span className="main">
          <span>Выбрать файлы</span>
        </span>
      </button>
      <button type="button" role="menuitem" className="item" disabled={reading} onClick={onPickPhotos}>
        <IcImage size={16} />
        <span className="main">
          <span>Выбрать фото</span>
        </span>
      </button>
      {showClipboard && (
        <button type="button" role="menuitem" className="item" disabled={reading} onClick={onPasteClipboard}>
          {reading ? <IcSpinner size={16} className="spin" /> : <IcCopy size={16} />}
          <span className="main">
            <span>Вставить из буфера</span>
          </span>
        </button>
      )}
    </>
  );
}

/**
 * Shared state and handlers for attaching photos via file picker, clipboard button, or paste (T-310).
 * Keeps `<input type="file">` mounted outside conditional menus so choosing from the OS picker always delivers `change`,
 * and runs `preparePictures` (byte sniff, oversized camera compression, decodable format conversion) before `fitShots`.
 */
export function usePhotoAttach({
  shotsNow,
  onShots,
  onWhy,
  what,
  onMenuClose,
}: {
  shotsNow: RefObject<readonly Shot[]>;
  onShots: (next: Shot[]) => void;
  onWhy: (why: string) => void;
  what: ShotsFor;
  onMenuClose?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [readingClipboard, setReadingClipboard] = useState(false);
  const pendingRef = useRef(0);
  const readingRef = useRef(false);
  const mounted = useRef(true);
  const callbacks = useRef({ onShots, onWhy, onMenuClose });
  callbacks.current = { onShots, onWhy, onMenuClose };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const addFiles = async (files: readonly File[], fallbackWhy = ''): Promise<{ added: number; why: string }> => {
    if (!files.length) return { added: 0, why: fallbackWhy };
    pendingRef.current++;
    setPreparing(true);
    try {
      const remaining = Math.max(0, CHAT_IMAGES_MAX - shotsNow.current.length);
      const ready = await preparePictures(files, remaining);
      if (!mounted.current) return { added: 0, why: '' };
      const before = shotsNow.current.length;
      const { next, why } = fitShots(shotsNow.current, ready, what);
      const added = Math.max(0, next.length - before);
      const note = why || fallbackWhy;
      callbacks.current.onShots(next);
      callbacks.current.onWhy(note);
      return { added, why: note };
    } finally {
      pendingRef.current = Math.max(0, pendingRef.current - 1);
      if (mounted.current && pendingRef.current === 0) setPreparing(false);
    }
  };

  /** Opens the OS file/photo picker synchronously inside a user tap so mobile Safari/Chrome allow it. */
  const pickFiles = () => {
    callbacks.current.onMenuClose?.();
    inputRef.current?.click();
  };

  /** Reads clipboard images synchronously from a user tap; keeps the menu mounted while the OS prompt/callout is open. */
  const pasteClipboard = () => {
    if (readingRef.current) return;
    readingRef.current = true;
    setReadingClipboard(true);
    void readClipboardPictures().then((res) => {
      readingRef.current = false;
      if (!mounted.current) return;
      setReadingClipboard(false);
      callbacks.current.onMenuClose?.();
      if (res.files.length) void addFiles(res.files);
      else callbacks.current.onWhy(res.why);
    });
  };

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    if (files.length) void addFiles(files);
  };

  return {
    inputRef,
    busy: preparing || readingClipboard,
    readingClipboard,
    addFiles,
    pickFiles,
    pasteClipboard,
    onInputChange,
  };
}

/** Hidden multi-image file input kept mounted in the field's parent container. */
export function PhotoInput({ inputRef, onChange }: { inputRef: Ref<HTMLInputElement>; onChange: (e: ChangeEvent<HTMLInputElement>) => void }) {
  return <input ref={inputRef} type="file" accept="image/*" multiple hidden tabIndex={-1} aria-hidden="true" onChange={onChange} />;
}

/** True when tapping the photo button should open the 2-item menu (touch device with HTTPS Clipboard API). */
export function usePhotoMenuMode(touch: boolean): boolean {
  return touch && canReadClipboard();
}

/**
 * Quiet icon-only photo button (T-310): exact visual twin of `MicButton` (18 px, fg-2, no frame/fill), placed on the
 * left on phones so thumbs never mis-tap the microphone or Send on the right.
 */
export function PhotoButton({
  btnRef,
  open = false,
  busy = false,
  disabled = false,
  hasMenu = false,
  className = '',
  onClick,
}: {
  btnRef?: Ref<HTMLButtonElement>;
  open?: boolean;
  busy?: boolean;
  disabled?: boolean;
  hasMenu?: boolean;
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      ref={btnRef}
      type="button"
      className={`cmp-btn pic${open ? ' on' : ''}${className ? ` ${className}` : ''}`}
      title="Добавить фото"
      aria-label="Добавить фото"
      aria-haspopup={hasMenu ? 'menu' : undefined}
      aria-expanded={hasMenu ? open : undefined}
      disabled={disabled || busy}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {busy ? <IcSpinner size={16} className="spin" /> : <IcImage size={18} />}
    </button>
  );
}

/** The two compact rows of the touch photo menu: pick from gallery/files or read from the system clipboard. */
export function PhotoMenuItems({
  reading = false,
  onPickFiles,
  onPasteClipboard,
}: {
  reading?: boolean;
  onPickFiles: () => void;
  onPasteClipboard: () => void;
}) {
  return (
    <>
      <button type="button" role="menuitem" className="item" disabled={reading} onClick={onPickFiles}>
        <IcImage size={16} />
        <span className="main">
          <span>Выбрать фото</span>
        </span>
      </button>
      <button type="button" role="menuitem" className="item" disabled={reading} onClick={onPasteClipboard}>
        {reading ? <IcSpinner size={16} className="spin" /> : <IcCopy size={16} />}
        <span className="main">
          <span>Вставить из буфера</span>
        </span>
      </button>
    </>
  );
}

/**
 * Fixed-positioned photo menu anchored to a trigger button (T-310): rendered outside `overflow: hidden/auto` boxes
 * (inside `<dialog>` of `NewTaskSheet` as a sibling of `.modal-box`, or in `TaskInput` on touch tablets) so it is never
 * clipped and always fits above the keyboard.
 */
export function PhotoPopupMenu({
  open,
  trigger,
  reading = false,
  onPickFiles,
  onPasteClipboard,
  onClose,
}: {
  open: boolean;
  trigger: RefObject<HTMLElement | null>;
  reading?: boolean;
  onPickFiles: () => void;
  onPasteClipboard: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<ReturnType<typeof photoMenuPlace> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const readingRef = useRef(reading);
  readingRef.current = reading;

  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const m = menuRef.current;
    const btn = trigger.current;
    if (!m || !btn) return;
    const measure = () => {
      const rect = btn.getBoundingClientRect();
      const vv = window.visualViewport;
      const view = {
        left: vv?.offsetLeft ?? 0,
        top: vv?.offsetTop ?? 0,
        width: vv?.width ?? window.innerWidth,
        height: vv?.height ?? window.innerHeight,
      };
      const size = { width: m.offsetWidth, height: m.scrollHeight + m.offsetHeight - m.clientHeight };
      setPlace(photoMenuPlace(view, { left: rect.left, top: rect.top, bottom: rect.bottom }, size));
    };
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('scroll', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [open, trigger]);

  useEffect(() => {
    if (!open) return;
    const inside = (t: EventTarget | null) => t instanceof Node && (!!menuRef.current?.contains(t) || !!trigger.current?.contains(t));
    const onDown = (e: PointerEvent) => {
      if (readingRef.current) return;
      if (!inside(e.target)) onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (readingRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (!step || !inside(document.activeElement)) return;
      e.preventDefault();
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('.item:not(:disabled)') ?? [])];
      if (!items.length) return;
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = i < 0 ? (step > 0 ? 0 : items.length - 1) : (i + step + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, trigger]);

  if (!open) return null;
  return (
    <div
      ref={menuRef}
      className={`menu sm ctx-menu pic-menu${place?.up ? ' up' : ''}`}
      role="menu"
      aria-label="Добавить фото"
      style={{
        left: place?.left ?? 0,
        top: place?.top ?? 0,
        ...(place?.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}),
        ...(place ? {} : { visibility: 'hidden' }),
      }}
    >
      <PhotoMenuItems reading={reading} onPickFiles={onPickFiles} onPasteClipboard={onPasteClipboard} />
    </div>
  );
}

const CHIP_KIND_ICON: Record<ChatFileKind, (p: IconProps) => ReactElement> = {
  image: IcImage,
  video: IcVideo,
  audio: IcMusic,
  table: IcTable,
  doc: IcFile,
  pdf: IcFile,
  page: IcGlobe,
  file: IcFile,
};

const CHIP_FORMAT_ICON: Partial<Record<FileFormat, (p: IconProps) => ReactElement>> = {
  pptx: IcSlides,
  sqlite: IcDatabase,
  zip: IcArchive,
};

function chipFileMeta(file: File): { kind: ChatFileKind; format: FileFormat | null; label: string } {
  const kind = chatFileKind(file.name);
  const format = fileFormat({ kind, name: file.name });
  const label = kind !== 'file' ? CHAT_FILE_KIND_LABEL[kind] : (CHAT_FILE_FORMAT_LABEL[format ?? ''] ?? CHAT_FILE_KIND_LABEL.file);
  return { kind, format, label };
}

/**
 * The thumbnails and file chips above the text: pressing a photo thumbnail opens it fullscreen with navigation across
 * all attached photos (T-329); pressing a file chip invokes `onPreviewFile` to open the built-in viewer (T-405);
 * pressing «×» removes an item. Anything that cannot go — one quiet line why.
 */
export function Shots({
  shots,
  why,
  onDrop,
  onPreviewFile,
  touch = false,
  className = '',
}: {
  shots: readonly Shot[];
  why: string;
  onDrop: (id: string) => void;
  onPreviewFile?: (shot: Shot, allFiles: readonly Shot[]) => void;
  touch?: boolean;
  className?: string;
}) {
  const [shown, setShown] = useState<number | null>(null);
  const imageShots = useMemo(() => shots.filter((s) => !isFileShot(s)), [shots]);
  const fileShots = useMemo(() => shots.filter(isFileShot), [shots]);
  const photos = useMemo<PhotoItem[]>(
    () => imageShots.map((s, i) => ({ key: s.id, url: s.url, label: s.file.name || `Картинка ${i + 1}`, meta: sizeWords(s.file.size) })),
    [imageShots],
  );
  useEffect(() => {
    if (shown !== null && imageShots.length === 0) setShown(null);
  }, [shown, imageShots.length]);

  let imgIdx = 0;
  return (
    <div className={`cmp-shots${touch ? ' touch' : ''}${className ? ` ${className}` : ''}`}>
      {shots.map((s) => {
        if (isFileShot(s)) {
          const { kind, format, label } = chipFileMeta(s.file);
          const Icon = (format && CHIP_FORMAT_ICON[format]) || CHIP_KIND_ICON[kind];
          const { stem, ext } = nameParts(s.file.name);
          const meta = `${label} · ${fileSizeWords(s.file.size)}`;
          return (
            <div key={s.id} className="cmp-shot cmp-file">
              <button
                type="button"
                className="cmp-file-open"
                title={onPreviewFile ? `${s.file.name} · ${meta} — открыть` : `${s.file.name} · ${meta}`}
                aria-label={`Открыть файл ${s.file.name}`}
                onClick={() => onPreviewFile?.(s, fileShots)}
              >
                <span className={`cf-face k-${kind}`} aria-hidden="true">
                  <Icon size={20} />
                </span>
                <span className="cf-text">
                  <span className="cf-name">
                    <span className="cf-stem">{stem}</span>
                    {ext && <span className="cf-ext">{ext}</span>}
                  </span>
                  <span className="cf-meta">{meta}</span>
                </span>
              </button>
              <button
                type="button"
                className="cmp-shot-x"
                title="Убрать файл"
                aria-label={`Убрать файл ${s.file.name}`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  onDrop(s.id);
                }}
              >
                <span>
                  <IcClose size={16} />
                </span>
              </button>
            </div>
          );
        }
        const i = imgIdx++;
        return (
          <div key={s.id} className="cmp-shot">
            <button
              type="button"
              className="cmp-shot-open"
              title={`Картинка ${i + 1} · ${sizeWords(s.file.size)} — открыть`}
              aria-label={`Открыть картинку ${i + 1}`}
              onClick={() => setShown(i)}
            >
              <img src={s.url} alt="" draggable={false} />
            </button>
            <button
              type="button"
              className="cmp-shot-x"
              title="Убрать картинку"
              aria-label={`Убрать картинку ${i + 1}`}
              // the text keeps the focus (and a phone's keyboard stays open)
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                onDrop(s.id);
              }}
            >
              <span>
                <IcClose size={16} />
              </span>
            </button>
          </div>
        );
      })}
      {why && (
        <span className="cmp-shots-why" role="status">
          {why}
        </span>
      )}
      {shown !== null && photos.length > 0 && <PhotoViewer photos={photos} index={Math.min(shown, photos.length - 1)} onIndex={setShown} onClose={() => setShown(null)} touch={touch} />}
    </div>
  );
}
