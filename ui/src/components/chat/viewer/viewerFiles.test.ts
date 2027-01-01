import { afterEach, expect, it, vi } from 'vitest';
import { BLOB_DOWNLOAD_BYTES } from '../fileview';
import { preload, shareFile } from './viewerFiles';

afterEach(() => vi.unstubAllGlobals());

it('requests only the media prefix, aborts on navigation and never runs adjacent HTML', () => {
  const request = vi.fn(async (_url: string, _init: RequestInit) => new Response('media'));
  vi.stubGlobal('fetch', request);
  preload({ url: '/example.html', format: 'html' });
  preload({ url: 'blob:local', format: 'audio' });
  const cancel = preload({ url: '/sample.webm', format: 'video' });
  expect(request).toHaveBeenCalledOnce();
  const [, init] = request.mock.calls[0];
  expect(init.headers).toEqual({ range: 'bytes=0-262143' });
  cancel();
  expect(init.signal?.aborted).toBe(true);
});

it('shares bytes, never the source URL, and falls back only when necessary', async () => {
  const download = vi.fn();
  const share = vi.fn(async (_data: ShareData) => {});
  const fetch = vi.fn(async () => new Response('abc', { headers: { 'Content-Type': 'image/png' } }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('navigator', { share });
  await shareFile('/image', 'photo.png', 3, download);
  const data = share.mock.calls[0][0];
  expect(data.url).toBeUndefined();
  expect(data.files?.[0].name).toBe('photo.png');
  expect(await data.files?.[0].text()).toBe('abc');
  share.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
  await shareFile('/image', 'photo.png', 3, download);
  expect(download).not.toHaveBeenCalled();
  await shareFile('/video', 'movie.mov', BLOB_DOWNLOAD_BYTES + 1, download);
  vi.stubGlobal('navigator', {});
  await shareFile('/image', 'photo.png', 3, download);
  expect(download).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
});
