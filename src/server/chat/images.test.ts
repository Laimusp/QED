/**
 * The pictures of the chat (T-064): what a body may carry (decodeImages), the kind by the first bytes, the files the
 * server writes and the clearing of old ones.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX } from '../../shared/api.js';
import { ChatRefusal } from './asks.js';
import { ChatImages, IMAGE_KEEP_MS, PRUNE_EVERY_MS, decodeImages, imageExt } from './images.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = Buffer.from('GIF89a\x01\x00', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1')]);
const b64 = (b: Buffer) => b.toString('base64');

describe('imageExt: the kind by the first bytes', () => {
  it('png, jpeg, gif, webp; anything else — none', () => {
    expect(imageExt(PNG)).toBe('png');
    expect(imageExt(JPG)).toBe('jpg');
    expect(imageExt(GIF)).toBe('gif');
    expect(imageExt(Buffer.from('GIF87a', 'latin1'))).toBe('gif');
    expect(imageExt(WEBP)).toBe('webp');
    expect(imageExt(Buffer.from('BM\x00\x00', 'latin1'))).toBeNull();
    expect(imageExt(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(imageExt(Buffer.alloc(0))).toBeNull();
    expect(imageExt(PNG.subarray(0, 7))).toBeNull();
  });
});

describe('decodeImages: the pictures of a request body', () => {
  it('absent — none; a list of base64 — the bytes in order', () => {
    expect(decodeImages(undefined)).toEqual([]);
    expect(decodeImages([b64(PNG), b64(JPG)])).toEqual([PNG, JPG]);
  });
  it('not a list of strings, too many, too big, not a picture → 400 with the reason', () => {
    const refusal = (v: unknown) => {
      try {
        decodeImages(v);
      } catch (e) {
        expect(e).toBeInstanceOf(ChatRefusal);
        expect((e as ChatRefusal).status).toBe(400);
        return (e as ChatRefusal).message;
      }
      throw new Error('no refusal');
    };
    expect(refusal('abc')).toMatch(/список строк base64/);
    expect(refusal([1])).toMatch(/список строк base64/);
    expect(refusal(Array(CHAT_IMAGES_MAX + 1).fill(b64(PNG)))).toBe(`картинок больше ${CHAT_IMAGES_MAX} — отправь их частями`);
    const half = Buffer.concat([PNG, Buffer.alloc(CHAT_IMAGES_BYTES_MAX / 2)]);
    expect(refusal([b64(half), b64(half)])).toBe('картинки вместе больше 20 МБ — отправь их частями');
    expect(refusal([b64(PNG), b64(Buffer.from('BM\x00\x00', 'latin1'))])).toBe('картинка 2: это не png, jpeg, gif или webp');
    expect(refusal([`data:image/png;base64,${b64(PNG)}`])).toMatch(/картинка 1/);
  });
});

describe('ChatImages: the files', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-images-test-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes each picture with the extension of its kind into the folder of its session: absolute paths, in order', async () => {
    const images = new ChatImages(dir);
    const paths = await images.save('sess-1', [PNG, JPG, WEBP]);
    expect(paths).toHaveLength(3);
    expect(paths.map((p) => path.extname(p))).toEqual(['.png', '.jpg', '.webp']);
    for (const p of paths) {
      expect(path.isAbsolute(p)).toBe(true);
      expect(path.dirname(p)).toBe(path.join(dir, 'sess-1'));
      // Claude Code splits a paste of paths at « /» and « C:\»: a path has no spaces of its own here
      expect(path.basename(p)).not.toMatch(/\s/);
    }
    expect(fs.readFileSync(paths[1])).toEqual(JPG);
    expect(await images.save('sess-1', [])).toEqual([]);
  });

  it('an odd session id makes no path outside the folder', async () => {
    const [p] = await new ChatImages(dir).save('..\\..\\x/y', [PNG]);
    expect(path.dirname(path.dirname(p))).toBe(dir);
  });

  it('files older than a week go when new pictures come, at most once an hour; folders left empty go too', async () => {
    let now = Date.parse('2026-10-25T12:00:00Z');
    const logs: string[] = [];
    const images = new ChatImages(dir, () => now, (l) => void logs.push(l));
    const [old] = await images.save('a', [PNG]);
    const [keep] = await images.save('b', [PNG]);
    const week = new Date(now - IMAGE_KEEP_MS - 1000);
    fs.utimesSync(old, week, week);
    // the first save looked already: the next look is an hour later
    await images.save('c', [PNG]);
    expect(fs.existsSync(old)).toBe(true);
    now += PRUNE_EVERY_MS;
    await images.save('c', [PNG]);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'a'))).toBe(false);
    expect(fs.existsSync(keep)).toBe(true);
    expect(logs).toEqual(['чат: убраны картинки старше 7 дней — 1']);
  });

  it('saves of one session go one after another: both land', async () => {
    const images = new ChatImages(dir);
    const [a, b] = await Promise.all([images.save('s', [PNG]), images.save('s', [GIF])]);
    expect(fs.readFileSync(a[0])).toEqual(PNG);
    expect(fs.readFileSync(b[0])).toEqual(GIF);
    expect(a[0]).not.toBe(b[0]);
  });
});
