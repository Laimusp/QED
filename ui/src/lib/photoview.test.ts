import { describe, expect, it } from 'vitest';
import { clampPhotoIndex, messagePhotoItems, resolveMessageImages, stepPhotoIndex } from './photoview';

describe('clampPhotoIndex', () => {
  it('returns -1 for empty lists and clamps out-of-range indices', () => {
    expect(clampPhotoIndex(0, 0)).toBe(-1);
    expect(clampPhotoIndex(-3, 4)).toBe(0);
    expect(clampPhotoIndex(9, 4)).toBe(3);
    expect(clampPhotoIndex(2, 4)).toBe(2);
    expect(clampPhotoIndex(Number.NaN, 3)).toBe(0);
  });
});

describe('stepPhotoIndex', () => {
  it('wraps forward and backward cleanly across the gallery', () => {
    expect(stepPhotoIndex(0, 1, 0)).toBe(-1);
    expect(stepPhotoIndex(0, 1, 1)).toBe(0);
    expect(stepPhotoIndex(0, -1, 3)).toBe(2);
    expect(stepPhotoIndex(2, 1, 3)).toBe(0);
    expect(stepPhotoIndex(1, -1, 3)).toBe(0);
    expect(stepPhotoIndex(1, 5, 3)).toBe(0);
    expect(stepPhotoIndex(1, -5, 3)).toBe(2);
  });
});

describe('resolveMessageImages', () => {
  it('falls back to counter when URLs are absent or all empty', () => {
    expect(resolveMessageImages([], new Set())).toEqual({ showGrid: false, items: [] });
    expect(resolveMessageImages(['', ''], new Set()).showGrid).toBe(false);
  });

  it('keeps grid while at least one image can render and falls back once all fail', () => {
    const urls = ['/api/sessions/s1/image?item=u1&index=0', '/api/sessions/s1/image?item=u1&index=1'];
    const partial = resolveMessageImages(urls, new Set([0]));
    expect(partial.showGrid).toBe(true);
    expect(partial.items).toEqual([
      { index: 0, url: urls[0], broken: true },
      { index: 1, url: urls[1], broken: false },
    ]);
    const allBroken = resolveMessageImages(urls, new Set([0, 1]));
    expect(allBroken.showGrid).toBe(false);
  });
});

describe('messagePhotoItems', () => {
  it('builds stable keys and 1-based Russian captions', () => {
    expect(messagePhotoItems('u1', ['/a', '/b'])).toEqual([
      { key: 'u1:0', url: '/a', label: 'Картинка 1' },
      { key: 'u1:1', url: '/b', label: 'Картинка 2' },
    ]);
  });
});
