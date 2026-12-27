/**
 * Picture preparation and clipboard reading for chat and new-task inputs (T-310).
 * Phone pickers often deliver huge camera photos (5-20 MB), HEIC/AVIF images, `image/jpg`, or files with an empty
 * MIME type; checking the first bytes matches `src/server/chat/images.ts` (`imageExt`), and browser canvas transcoding
 * shrinks oversized photos or converts decodable formats before upload without touching normal screenshots.
 */
import { CHAT_ATTACHMENTS_MAX, CHAT_IMAGES_MAX, CHAT_IMAGE_TYPES } from '@shared/api';

const MB = 1024 * 1024;
/** Longest edge when downscaling oversized camera photos or converting unsupported image formats. */
export const MAX_IMAGE_EDGE = 2048;
/** JPEG/WebP files above this threshold are downscaled to JPEG so phone uploads stay fast and within the 20 MB cap. */
export const COMPRESS_OVER_BYTES = 2 * MB;
/** PNG screenshots stay lossless up to 4 MB; larger PNGs are downscaled too. */
export const COMPRESS_PNG_OVER_BYTES = 4 * MB;
/** Output JPEG quality when downscaling or converting. */
export const COMPRESS_QUALITY = 0.86;

const PREFERRED_CLIPBOARD_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?)$/i;

/** Normalizes a MIME string (`image/jpg; charset=...` -> `image/jpeg`). */
export function normalizeMime(type: string): string {
  const base = type.split(';', 1)[0].trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

/** True when a pasted file looks like an image even if the platform omitted its MIME type. */
export function isLikelyImageFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = normalizeMime(file.type);
  if (mime.startsWith('image/')) return true;
  return !mime && IMAGE_EXT_RE.test(file.name);
}

/** True when a file looks like a raster photo (excludes SVG so vector markup stays an editable file attachment, T-405). */
export function isLikelyRasterImageFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = normalizeMime(file.type);
  if (mime === 'image/svg+xml' || /\.svg$/i.test(file.name)) return false;
  if (mime.startsWith('image/')) return true;
  return !mime && IMAGE_EXT_RE.test(file.name);
}

/** Matches the server's `imageExt` magic bytes (png, jpeg, gif, webp); null for any other bytes. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/** Builds a `data:` URL for a base64-encoded image by inspecting its magic prefix (T-329: optimistic chat thumbnails). */
export function base64ImageDataUrl(base64: string): string {
  const s = base64.trim();
  const mime = s.startsWith('/9j/')
    ? 'image/jpeg'
    : s.startsWith('R0lGOD')
      ? 'image/gif'
      : s.startsWith('UklGR')
        ? 'image/webp'
        : 'image/png';
  return `data:${mime};base64,${s}`;
}

function extOfMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'image/webp') return 'webp';
  return 'img';
}

function swapExt(name: string, ext: string): string {
  const clean = name.trim();
  if (!clean) return `photo.${ext}`;
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? `${clean.slice(0, dot)}.${ext}` : `${clean}.${ext}`;
}

function withType(file: File, type: string): File {
  if (file.type === type) return file;
  return new File([file], file.name || `photo.${extOfMime(type)}`, { type, lastModified: file.lastModified });
}

export type PictureTranscoder = (file: File, maxEdge: number, quality: number) => Promise<Blob | null>;

/** Decodes `file` in the browser, downscales to `maxEdge`, and encodes as JPEG; returns null if unsupported. */
export async function browserTranscode(file: File, maxEdge = MAX_IMAGE_EDGE, quality = COMPRESS_QUALITY): Promise<Blob | null> {
  if (typeof document === 'undefined') return null;
  let bitmap: ImageBitmap | null = null;
  let img: HTMLImageElement | null = null;
  let objectUrl = '';
  try {
    let w = 0;
    let h = 0;
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        w = bitmap.width;
        h = bitmap.height;
      } catch {
        bitmap = null;
      }
    }
    if (!bitmap) {
      objectUrl = URL.createObjectURL(file);
      img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('decode failed'));
        el.src = objectUrl;
      });
      w = img.naturalWidth;
      h = img.naturalHeight;
    }
    if (w <= 0 || h <= 0) return null;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap ?? img!, 0, 0, tw, th);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality));
    // Release backing store eagerly — mobile Safari caps total active canvas memory.
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  } catch {
    return null;
  } finally {
    bitmap?.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Verifies magic bytes, normalizes MIME, shrinks oversized photos, and converts decodable non-standard formats (such as
 * AVIF/BMP/HEIC on browsers that decode them) to JPEG. Files that cannot be decoded keep a non-supported MIME so
 * `fitShots` refuses them cleanly instead of failing later on the server.
 */
export async function preparePicture(file: File, transcode: PictureTranscoder = browserTranscode): Promise<File> {
  let sniffed: string | null = null;
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    sniffed = sniffImageType(head);
  } catch {
    sniffed = null;
  }

  if (sniffed) {
    const normalized = withType(file, sniffed);
    if (sniffed === 'image/gif') return normalized;
    const threshold = sniffed === 'image/png' ? COMPRESS_PNG_OVER_BYTES : COMPRESS_OVER_BYTES;
    if (normalized.size <= threshold) return normalized;
    const shrunk = await transcode(normalized, MAX_IMAGE_EDGE, COMPRESS_QUALITY);
    if (shrunk && shrunk.size > 0 && shrunk.size < normalized.size) {
      const outType = normalizeMime(shrunk.type || 'image/jpeg');
      if (CHAT_IMAGE_TYPES.includes(outType)) {
        return new File([shrunk], swapExt(normalized.name, extOfMime(outType)), {
          type: outType,
          lastModified: normalized.lastModified,
        });
      }
    }
    return normalized;
  }

  // Bytes are not png/jpeg/gif/webp: try browser decoding (HEIC in Safari, AVIF/BMP in Chrome, etc.)
  const converted = await transcode(file, MAX_IMAGE_EDGE, COMPRESS_QUALITY);
  if (converted && converted.size > 0) {
    const outType = normalizeMime(converted.type || 'image/jpeg');
    if (CHAT_IMAGE_TYPES.includes(outType)) {
      return new File([converted], swapExt(file.name, extOfMime(outType)), {
        type: outType,
        lastModified: file.lastModified,
      });
    }
  }

  // Undecodable: never let a file with bogus supported MIME (e.g. HEIC renamed .jpg) slip past `fitShots`.
  const claimed = normalizeMime(file.type);
  return CHAT_IMAGE_TYPES.includes(claimed) ? withType(file, '') : file;
}

/**
 * Prepares picked/pasted files one by one (avoiding mobile OOM on multi-photo camera picks). Stops once enough valid
 * images exist to fill `remaining` plus one extra so `fitShots` still reports the count limit without wasting work.
 */
export async function preparePictures(
  files: readonly File[],
  remaining: number = CHAT_IMAGES_MAX,
  transcode: PictureTranscoder = browserTranscode,
): Promise<File[]> {
  const out: File[] = [];
  const cap = Math.max(0, remaining);
  const maxWork = Math.max(cap + 1, CHAT_IMAGES_MAX * 3);
  let valid = 0;
  for (let i = 0; i < files.length && i < maxWork; i++) {
    const ready = await preparePicture(files[i], transcode);
    out.push(ready);
    if (CHAT_IMAGE_TYPES.includes(ready.type)) {
      valid++;
      if (valid > cap) break;
    }
  }
  return out;
}

/** A prepared chat attachment: native raster image (sent as photo) or general file (saved to disk, T-405). */
export interface PreparedAttachment {
  file: File;
  kind: 'image' | 'file';
}

/**
 * Prepares any picked, dropped, or pasted files for a chat message (T-405):
 * - PNG/JPEG/GIF/WebP (by magic bytes) are normalized & oversized photos compressed, staying native `'image'`;
 * - Decodable raster formats (HEIC on Safari, AVIF/BMP/TIFF) convert to JPEG `'image'`; if undecodable, fall back to
 *   `'file'` instead of refusing;
 * - SVG and all non-image files (HTML, PDF, DOCX, XLSX, code, archives, media…) stay untouched as `'file'`.
 */
export async function prepareChatAttachments(
  files: readonly File[],
  remaining: number = CHAT_ATTACHMENTS_MAX,
  transcode: PictureTranscoder = browserTranscode,
): Promise<PreparedAttachment[]> {
  const out: PreparedAttachment[] = [];
  const cap = Math.max(0, remaining);
  const maxWork = Math.min(files.length, Math.max(cap + 1, CHAT_ATTACHMENTS_MAX * 3));
  for (let i = 0; i < maxWork; i++) {
    const file = files[i]!;
    if (normalizeMime(file.type) === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
      out.push({ file, kind: 'file' });
    } else {
      let sniffed: string | null = null;
      try {
        const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        sniffed = sniffImageType(head);
      } catch {
        sniffed = null;
      }
      if (sniffed || isLikelyRasterImageFile(file)) {
        const ready = await preparePicture(file, transcode);
        if (CHAT_IMAGE_TYPES.includes(ready.type)) out.push({ file: ready, kind: 'image' });
        else out.push({ file, kind: 'file' });
      } else {
        out.push({ file, kind: 'file' });
      }
    }
    if (out.length > cap) break;
  }
  return out;
}

/** Minimal ClipboardItem shape for testability without DOM globals. */
export interface ClipboardItemLike {
  readonly types: readonly string[];
  getType(type: string): Promise<Blob>;
}

/** True when the browser exposes async `navigator.clipboard.read()` (requires HTTPS / localhost). */
export function canReadClipboard(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function';
}

function pickClipboardImageType(types: readonly string[]): string | null {
  for (const preferred of PREFERRED_CLIPBOARD_TYPES) {
    const hit = types.find((t) => normalizeMime(t) === preferred);
    if (hit) return hit;
  }
  return types.find((t) => normalizeMime(t).startsWith('image/')) ?? null;
}

/**
 * Reads image files from the system clipboard via the Async Clipboard API. Always called synchronously from a user tap
 * so Android Chrome and iOS Safari preserve user activation and show the native Paste callout when needed.
 */
export async function readClipboardPictures(
  read: () => Promise<readonly ClipboardItemLike[]> = () => navigator.clipboard.read(),
): Promise<{ files: File[]; why: string }> {
  try {
    const items = await read();
    const files: File[] = [];
    for (const item of items) {
      const type = pickClipboardImageType(item.types);
      if (!type) continue;
      const blob = await item.getType(type);
      const mime = normalizeMime(blob.type || type);
      files.push(new File([blob], `clipboard-${files.length + 1}.${extOfMime(mime)}`, { type: mime }));
    }
    if (!files.length) return { files: [], why: 'В буфере обмена нет картинки' };
    return { files, why: '' };
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return { files: [], why: 'Нет доступа к буферу — разреши вставку или выбери фото' };
    }
    return { files: [], why: 'Не удалось прочитать буфер — выбери фото из галереи' };
  }
}
