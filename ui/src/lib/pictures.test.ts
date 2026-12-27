import { describe, expect, it, vi } from 'vitest';
import {
  COMPRESS_OVER_BYTES,
  COMPRESS_PNG_OVER_BYTES,
  base64ImageDataUrl,
  isLikelyImageFile,
  isLikelyRasterImageFile,
  normalizeMime,
  prepareChatAttachments,
  preparePicture,
  preparePictures,
  readClipboardPictures,
  sniffImageType,
  type ClipboardItemLike,
} from './pictures';

const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG_HEAD = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const GIF_HEAD = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
const WEBP_HEAD = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const HEIC_HEAD = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

function makeFile(head: Uint8Array, totalSize: number, name: string, type: string): File {
  const buf = new Uint8Array(Math.max(head.length, totalSize));
  buf.set(head);
  return new File([buf], name, { type });
}

describe('sniffImageType & MIME helpers', () => {
  it('sniffs png, jpeg, gif and webp by magic bytes and rejects others', () => {
    expect(sniffImageType(PNG_HEAD)).toBe('image/png');
    expect(sniffImageType(JPEG_HEAD)).toBe('image/jpeg');
    expect(sniffImageType(GIF_HEAD)).toBe('image/gif');
    expect(sniffImageType(WEBP_HEAD)).toBe('image/webp');
    expect(sniffImageType(HEIC_HEAD)).toBeNull();
    expect(sniffImageType(new Uint8Array([1, 2]))).toBeNull();
  });

  it('normalizes image/jpg and MIME parameters', () => {
    expect(normalizeMime('image/jpg')).toBe('image/jpeg');
    expect(normalizeMime('IMAGE/PNG; charset=binary')).toBe('image/png');
  });

  it('recognizes image files by MIME or image extension when MIME is empty', () => {
    expect(isLikelyImageFile({ type: 'image/png', name: 'a' })).toBe(true);
    expect(isLikelyImageFile({ type: '', name: 'IMG_001.HEIC' })).toBe(true);
    expect(isLikelyImageFile({ type: '', name: 'notes.txt' })).toBe(false);
  });

  it('builds data URLs with the right MIME from base64 magic prefixes', () => {
    expect(base64ImageDataUrl('iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(base64ImageDataUrl('/9j/4AAQ')).toBe('data:image/jpeg;base64,/9j/4AAQ');
    expect(base64ImageDataUrl('R0lGODlh')).toBe('data:image/gif;base64,R0lGODlh');
    expect(base64ImageDataUrl('UklGRh4=')).toBe('data:image/webp;base64,UklGRh4=');
  });
});

describe('preparePicture & preparePictures', () => {
  it('keeps normal PNG/JPEG/WebP untouched and fixes empty or image/jpg MIME from bytes', async () => {
    const transcode = vi.fn();
    const emptyMimePng = makeFile(PNG_HEAD, 1024, 'shot', '');
    const outPng = await preparePicture(emptyMimePng, transcode);
    expect(outPng.type).toBe('image/png');
    expect(outPng.size).toBe(1024);

    const jpgAlias = makeFile(JPEG_HEAD, 2048, 'pic.jpg', 'image/jpg');
    const outJpg = await preparePicture(jpgAlias, transcode);
    expect(outJpg.type).toBe('image/jpeg');
    expect(transcode).not.toHaveBeenCalled();
  });

  it('downscales oversized JPEG camera photos and oversized PNGs when transcoding shrinks them', async () => {
    const smallJpeg = new Blob([JPEG_HEAD, new Uint8Array(400)], { type: 'image/jpeg' });
    const transcode = vi.fn().mockResolvedValue(smallJpeg);

    const bigPhoto = makeFile(JPEG_HEAD, COMPRESS_OVER_BYTES + 1024, 'IMG_42.jpg', 'image/jpeg');
    const out = await preparePicture(bigPhoto, transcode);
    expect(transcode).toHaveBeenCalledTimes(1);
    expect(out.type).toBe('image/jpeg');
    expect(out.size).toBe(smallJpeg.size);

    const bigPng = makeFile(PNG_HEAD, COMPRESS_PNG_OVER_BYTES + 1024, 'screen.png', 'image/png');
    const outPng = await preparePicture(bigPng, transcode);
    expect(transcode).toHaveBeenCalledTimes(2);
    expect(outPng.type).toBe('image/jpeg');
    expect(outPng.name).toBe('screen.jpg');
  });

  it('never re-encodes animated GIFs even above threshold', async () => {
    const transcode = vi.fn();
    const bigGif = makeFile(GIF_HEAD, COMPRESS_OVER_BYTES + 1024, 'anim.gif', 'image/gif');
    const out = await preparePicture(bigGif, transcode);
    expect(out.type).toBe('image/gif');
    expect(out.size).toBe(bigGif.size);
    expect(transcode).not.toHaveBeenCalled();
  });

  it('converts decodable non-standard formats (HEIC/AVIF) to JPEG and rejects undecodable fakes', async () => {
    const convertedBlob = new Blob([JPEG_HEAD, new Uint8Array(200)], { type: 'image/jpeg' });
    const heic = makeFile(HEIC_HEAD, 1000, 'IMG_1.heic', 'image/heic');
    const converted = await preparePicture(heic, async () => convertedBlob);
    expect(converted.type).toBe('image/jpeg');
    expect(converted.name).toBe('IMG_1.jpg');

    // Undecodable HEIC keeps image/heic so fitShots names the format in its refusal
    const refusedHeic = await preparePicture(heic, async () => null);
    expect(refusedHeic.type).toBe('image/heic');

    // Undecodable file claiming image/jpeg gets type cleared so it cannot slip past fitShots to the server
    const fakeJpg = makeFile(HEIC_HEAD, 1000, 'broken.jpg', 'image/jpeg');
    const refusedFake = await preparePicture(fakeJpg, async () => null);
    expect(refusedFake.type).toBe('');
  });

  it('stops preparing once remaining + 1 valid images are ready so huge selections stay fast', async () => {
    const transcode = vi.fn().mockResolvedValue(null);
    const files = Array.from({ length: 12 }, (_, i) => makeFile(PNG_HEAD, 128, `p${i}.png`, 'image/png'));
    const out = await preparePictures(files, 2, transcode);
    expect(out).toHaveLength(3);
  });
});

describe('readClipboardPictures', () => {
  const item = (map: Record<string, Blob>): ClipboardItemLike => ({
    types: Object.keys(map),
    getType: async (t) => map[t],
  });

  it('prefers png/jpeg/webp/gif even when HTML/plain text is also present on the clipboard item', async () => {
    const pngBlob = new Blob([PNG_HEAD], { type: 'image/png' });
    const res = await readClipboardPictures(async () => [
      item({
        'text/plain': new Blob(['https://example.com/pic.png'], { type: 'text/plain' }),
        'text/html': new Blob(['<img src="x">'], { type: 'text/html' }),
        'image/png': pngBlob,
      }),
    ]);
    expect(res.why).toBe('');
    expect(res.files).toHaveLength(1);
    expect(res.files[0].type).toBe('image/png');
  });

  it('reports when clipboard has no images', async () => {
    const res = await readClipboardPictures(async () => [item({ 'text/plain': new Blob(['hello'], { type: 'text/plain' }) })]);
    expect(res.files).toEqual([]);
    expect(res.why).toBe('В буфере обмена нет картинки');
  });

  it('distinguishes permission refusal from generic read failures', async () => {
    const denied = await readClipboardPictures(async () => {
      throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    });
    expect(denied.files).toEqual([]);
    expect(denied.why).toContain('Нет доступа к буферу');

    const failed = await readClipboardPictures(async () => {
      throw new Error('boom');
    });
    expect(failed.files).toEqual([]);
    expect(failed.why).toContain('Не удалось прочитать буфер');
  });
});

describe('isLikelyRasterImageFile & prepareChatAttachments (T-405)', () => {
  it('excludes SVG from raster images and keeps it as a file attachment without transcoding', async () => {
    expect(isLikelyRasterImageFile({ type: 'image/svg+xml', name: 'icon.svg' })).toBe(false);
    expect(isLikelyRasterImageFile({ type: '', name: 'diagram.SVG' })).toBe(false);
    expect(isLikelyRasterImageFile({ type: 'image/png', name: 'a.png' })).toBe(true);

    const transcode = vi.fn();
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'logo.svg', { type: 'image/svg+xml' });
    const html = new File(['<h1>Report</h1>'], 'report.html', { type: 'text/html' });
    const png = makeFile(PNG_HEAD, 256, 'shot.png', 'image/png');
    const out = await prepareChatAttachments([png, svg, html], 8, transcode);
    expect(out.map((x) => [x.file.name, x.kind])).toEqual([
      ['shot.png', 'image'],
      ['logo.svg', 'file'],
      ['report.html', 'file'],
    ]);
    expect(transcode).not.toHaveBeenCalled();
  });

  it('transcodes decodable HEIC to native image and falls back to file when browser cannot decode it', async () => {
    const heic = makeFile(HEIC_HEAD, 1000, 'IMG_1.heic', 'image/heic');
    const jpegBlob = new Blob([JPEG_HEAD, new Uint8Array(128)], { type: 'image/jpeg' });
    const [ok] = await prepareChatAttachments([heic], 8, async () => jpegBlob);
    expect(ok.kind).toBe('image');
    expect(ok.file.type).toBe('image/jpeg');

    const [fallback] = await prepareChatAttachments([heic], 8, async () => null);
    expect(fallback.kind).toBe('file');
    expect(fallback.file).toBe(heic);
  });
});
