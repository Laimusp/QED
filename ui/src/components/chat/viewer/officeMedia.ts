/**
 * Pictures and links of an office file made safe for the board's page (T-309). A `blob:` URL belongs to the board's
 * origin: opened by itself («Открыть картинку в новой вкладке») an SVG or an HTML under it runs its scripts with the
 * board's rights. So a picture is shown under a type checked by its bytes — a raster type for a raster picture, an SVG
 * as a `data:` URL (an opaque origin, and Chrome refuses to open one as a page), anything else as plain bytes. A link of
 * the file keeps only an address of the web or the mail, or a jump inside the document. No DOM here.
 */

/** What the first bytes of a picture are: its raster type, `image/svg+xml`, or null — nothing a page may show. */
export function sniffImage(head: Uint8Array): string | null {
  const b = head;
  const at = (i: number, ...xs: number[]) => b.length >= i + xs.length && xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x42, 0x4d) && b.length >= 14) return 'image/bmp';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x61, 0x76, 0x69, 0x66) || at(8, 0x61, 0x76, 0x69, 0x73))) return 'image/avif';
  if (at(0, 0x00, 0x00, 0x01, 0x00)) return 'image/x-icon';
  if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff';
  if (looksSvg(b)) return 'image/svg+xml';
  return null;
}

/** An SVG: text (UTF-8, a BOM allowed) whose first tag, past a declaration and comments, is `<svg`. */
function looksSvg(b: Uint8Array): boolean {
  const text = new TextDecoder('utf-8').decode(b.subarray(0, Math.min(b.length, 2048))).replace(/^﻿/, '');
  const m = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.exec(text);
  return m !== null;
}

/** Bytes → base64 (no Node Buffer in the page; chunks keep `String.fromCharCode` under its argument limit). */
export function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** An SVG picture as a `data:` URL: drawn by `<img>`, never a page of the board's origin. */
export function svgDataUrl(bytes: Uint8Array): string {
  return `data:image/svg+xml;base64,${base64(bytes)}`;
}

/** How a picture of a file is put in the page: a `blob:` of this type, or a `data:` URL (an SVG). */
export type ImagePlan = { kind: 'blob'; type: string } | { kind: 'data' };

/** By the picture's bytes: a raster — a `blob:` of its own type; an SVG — `data:`; anything else — bytes nobody renders. */
export function imagePlan(head: Uint8Array): ImagePlan {
  const t = sniffImage(head);
  if (t === 'image/svg+xml') return { kind: 'data' };
  return { kind: 'blob', type: t ?? 'application/octet-stream' };
}

/** What a link of a document does in the board: opens a site or a letter in a new tab, jumps inside, or nothing. */
export type LinkAction = { kind: 'external'; href: string } | { kind: 'anchor'; id: string } | { kind: 'drop' };

/**
 * A link's address from the file → what the board lets it do. Only `http:`, `https:`, `mailto:` go out; `#name` jumps to
 * a bookmark of the document; everything else — `javascript:`, `data:`, `vbscript:`, `file:`, a relative path (it would
 * open a page of the board), an empty address (it reloads the board) — is no link. Tabs, line breaks and control
 * characters are dropped first, as the browser's URL parser drops them («java\tscript:» is `javascript:`).
 */
export function linkAction(raw: string | null | undefined): LinkAction {
  if (!raw) return { kind: 'drop' };
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (s.startsWith('#')) {
    const id = s.slice(1);
    return id ? { kind: 'anchor', id: safeDecode(id) } : { kind: 'drop' };
  }
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (!m) return { kind: 'drop' };
  const scheme = m[1].toLowerCase();
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return { kind: 'drop' };
  // a web address needs a host: «https:foo» would be read against the board
  if (scheme !== 'mailto' && !/^[a-z]+:\/\/[^/\\?#\s]/i.test(s)) return { kind: 'drop' };
  return { kind: 'external', href: s };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Elements a document's page never needs: a frame, an object, a script would run or load beside the board. */
export const UNSAFE_ELEMENTS = 'iframe, frame, frameset, object, embed, script, base, form, meta, link';

/** How much a Word or PowerPoint file may unpack to, by its table of contents: in all, and one part. */
export const UNPACK_TOTAL_MAX = 300 * 1024 * 1024;
export const UNPACK_PART_MAX = 150 * 1024 * 1024;

/** The sizes the archive states, unpacked: over 300 МБ in all or 150 МБ in one part → refused before any unpacking. */
export function unpackRefusal(sizes: readonly number[], kind: 'word' | 'slides'): string | null {
  let total = 0;
  let big = false;
  for (const s of sizes) {
    total += Math.max(0, s);
    if (s > UNPACK_PART_MAX) big = true;
  }
  if (total <= UNPACK_TOTAL_MAX && !big) return null;
  return kind === 'word' ? 'документ распаковывается больше чем в 300 МБ — открой его в программе' : 'презентация распаковывается больше чем в 300 МБ — открой её в программе';
}

/** Runs `job` over `items`, at most `limit` at a time (the pictures of a deck: not all unpacked at once). */
export async function eachLimited<T>(items: readonly T[], limit: number, job: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await job(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}
