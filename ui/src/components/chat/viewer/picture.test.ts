import { afterEach, expect, it, vi } from 'vitest';
import { copyPicture, hasTransparency } from './picture';
import { fitView, rotatedSize, swipeAction, zoomViewAt } from './zoom';

afterEach(() => vi.unstubAllGlobals());

it('fits the rotated bounds, with exact actual pixels and no enlargement for small pictures', () => {
  const dim = { w: 1800, h: 800 },
    screen = { w: 400, h: 600 };
  const rotated = rotatedSize(dim, -1);
  expect(rotated).toEqual({ w: 800, h: 1800 });
  expect(rotatedSize(dim, 2)).toEqual(dim);
  const initial = fitView(rotated, screen);
  expect(initial.s).toBeCloseTo(1 / 3);
  const actual = zoomViewAt(initial, 1, 200, 300, rotated, screen);
  expect(actual.s).toBe(1);
  expect(actual.x).toBeCloseTo(-200);
  expect(actual.y).toBeCloseTo(-600);
  expect(fitView({ w: 300, h: 100 }, screen).s).toBe(1);
});

it('ignores short, diagonal and upward drags', () => {
  expect([swipeAction(5, 100), swipeAction(80, 5), swipeAction(-80, 0)]).toEqual(['close', -1, 1]);
  for (const [x, y] of [
    [5, 5],
    [30, -120],
    [100, 110],
  ])
    expect(swipeAction(x, y)).toBeNull();
});

it('samples alpha, offers a PNG promise synchronously and releases both backing stores', async () => {
  const image = { naturalWidth: 200, naturalHeight: 100 } as HTMLImageElement;
  const getImageData = vi.fn(() => ({ data: [0, 0, 0, 255, 0, 0, 0, 128] }));
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ getImageData, drawImage: vi.fn() }),
    toBlob: (cb: BlobCallback) => cb(new Blob([], { type: 'image/png' })),
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  expect(hasTransparency(image)).toBe(true);
  expect(getImageData).toHaveBeenCalledWith(0, 0, 48, 48);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  vi.stubGlobal(
    'ClipboardItem',
    class {
      constructor(public data: Record<string, Promise<Blob>>) {}
    },
  );
  const write = vi.fn(async ([item]) => {
    expect((await item.data['image/png']).type).toBe('image/png');
  });
  vi.stubGlobal('navigator', { clipboard: { write } });
  const result = copyPicture(image);
  expect(write).toHaveBeenCalledOnce();
  expect(await result).toBe(true);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
});
