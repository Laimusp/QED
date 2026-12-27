import { describe, expect, it, vi } from 'vitest';
import { STASH_MAX, StashStore, isStashKey, stashPreview, type StashedEntry } from './stash';

const key = (over: Partial<Parameters<typeof isStashKey>[0]> = {}) => ({
  key: 's',
  code: 'KeyS',
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  isComposing: false,
  ...over,
});

const shot = (id: string) => ({ id, file: {} as File, url: `blob:${id}` });

describe('isStashKey (T-285)', () => {
  it('matches Ctrl+S on English and Russian layouts, and falls back to key when code is absent', () => {
    expect(isStashKey(key())).toBe(true);
    expect(isStashKey(key({ key: 'S' }))).toBe(true);
    expect(isStashKey(key({ key: 'ы', code: 'KeyS' }))).toBe(true);
    expect(isStashKey(key({ key: 'Ы', code: 'KeyS' }))).toBe(true);
    expect(isStashKey(key({ key: 's', code: '' }))).toBe(true);
    expect(isStashKey(key({ key: 'S', code: undefined }))).toBe(true);
  });

  it('rejects plain keys, extra modifiers, other letters and IME composition', () => {
    expect(isStashKey(key({ ctrlKey: false }))).toBe(false);
    expect(isStashKey(key({ shiftKey: true }))).toBe(false);
    expect(isStashKey(key({ altKey: true }))).toBe(false);
    expect(isStashKey(key({ metaKey: true }))).toBe(false);
    expect(isStashKey(key({ key: 'a', code: 'KeyA' }))).toBe(false);
    expect(isStashKey(key({ isComposing: true }))).toBe(false);
    expect(isStashKey(key({ keyCode: 229 }))).toBe(false);
  });
});

describe('StashStore (T-285)', () => {
  it('stashes text with caret and pictures, isolates sessions, and restores LIFO', () => {
    const store = new StashStore<{ id: string; url: string }>();
    expect(store.peek('s1')).toBeNull();
    expect(store.push('s1', { text: '   \n\t ', shots: [] })).toBe(false);

    expect(store.push('s1', { text: 'первый черновик', shots: [shot('1')], caret: { start: 6, end: 6 } })).toBe(true);
    expect(store.push('s2', { text: 'другая сессия', shots: [] })).toBe(true);
    expect(store.push('s1', { text: 'второй черновик', shots: [] })).toBe(true);

    expect(store.peek('s1')).toEqual({ entry: { text: 'второй черновик', shots: [] }, count: 2 });
    expect(store.peek('s2')).toEqual({ entry: { text: 'другая сессия', shots: [] }, count: 1 });
    // referentially stable snapshot for useSyncExternalStore when unchanged
    expect(store.peek('s1')).toBe(store.peek('s1'));

    expect(store.pop('s1')).toEqual({ text: 'второй черновик', shots: [] });
    expect(store.peek('s1')?.count).toBe(1);
    expect(store.pop('s1')).toEqual({ text: 'первый черновик', shots: [shot('1')], caret: { start: 6, end: 6 } });
    expect(store.peek('s1')).toBeNull();
    expect(store.pop('s1')).toBeUndefined();
    // other session untouched
    expect(store.peek('s2')?.entry.text).toBe('другая сессия');
  });

  it('allows stashing pictures without text and tracks hasShots for live sessions', () => {
    const store = new StashStore<{ id: string; url: string }>();
    expect(store.push('s1', { text: '', shots: [shot('a')] })).toBe(true);
    expect(store.hasShots()).toBe(true);
    expect(store.hasShots(new Set(['s1']))).toBe(true);
    expect(store.hasShots(new Set(['s2']))).toBe(false);
    expect(store.pop('s1')?.shots).toEqual([shot('a')]);
    expect(store.hasShots()).toBe(false);
  });

  it('swap restores the top entry and parks current field content without loss; with empty field acts like pop', () => {
    const store = new StashStore<{ id: string; url: string }>();
    expect(store.swap('s1', { text: 'x', shots: [] })).toBeUndefined();

    store.push('s1', { text: 'исходный', shots: [shot('a')] });
    const restored = store.swap('s1', { text: 'текущий', shots: [shot('b')], caret: { start: 3, end: 7 } });
    expect(restored).toEqual({ text: 'исходный', shots: [shot('a')] });
    expect(store.peek('s1')).toEqual({ entry: { text: 'текущий', shots: [shot('b')], caret: { start: 3, end: 7 } }, count: 1 });

    const back = store.swap('s1', { text: '  ', shots: [] });
    expect(back).toEqual({ text: 'текущий', shots: [shot('b')], caret: { start: 3, end: 7 } });
    expect(store.peek('s1')).toBeNull();
  });

  it('caps stack depth at STASH_MAX and disposes evicted, dropped, and forgotten entries', () => {
    const disposed: StashedEntry<{ id: string; url: string }>[] = [];
    const store = new StashStore<{ id: string; url: string }>((entry) => disposed.push(entry));
    for (let i = 0; i < STASH_MAX + 2; i++) {
      store.push('s1', { text: `m${i}`, shots: [shot(`p${i}`)] });
    }
    expect(store.peek('s1')?.count).toBe(STASH_MAX);
    expect(disposed.map((d) => d.text)).toEqual(['m0', 'm1']);

    store.drop('s1');
    expect(disposed.at(-1)?.text).toBe(`m${STASH_MAX + 1}`);
    expect(store.peek('s1')?.entry.text).toBe(`m${STASH_MAX}`);

    store.forget('s1');
    expect(store.peek('s1')).toBeNull();
    expect(store.sessions()).toEqual([]);
    expect(disposed).toHaveLength(STASH_MAX + 2);
  });

  it('notifies only subscribers of the changed session and supports unsubscribe', () => {
    const store = new StashStore();
    const fn1 = vi.fn();
    const fn2 = vi.fn();
    const off1 = store.subscribe('s1', fn1);
    store.subscribe('s2', fn2);

    store.push('s1', { text: 'привет', shots: [] });
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).not.toHaveBeenCalled();

    off1();
    store.pop('s1');
    expect(fn1).toHaveBeenCalledTimes(1);
  });

  it('serializes text stashes across board reload and ignores malformed snapshots or existing sessions', () => {
    const before = new StashStore<{ id: string; url: string }>();
    before.push('s1', { text: 'первый', shots: [], caret: { start: 2, end: 4 } });
    before.push('s1', { text: '', shots: [shot('img-only')] });
    before.push('s1', { text: 'второй', shots: [] });

    const snap = before.forReload();
    expect(snap).toEqual([['s1', [{ text: 'первый', caret: { start: 2, end: 4 } }, { text: 'второй' }]]]);

    const after = new StashStore();
    after.push('keep', { text: 'новее', shots: [] });
    after.restore([...snap, ['keep', [{ text: 'старее' }]], ['bad', 'nope'], ['empty', [{ text: '   ' }]]]);

    expect(after.peek('s1')?.count).toBe(2);
    expect(after.pop('s1')).toEqual({ text: 'второй', shots: [] });
    expect(after.pop('s1')).toEqual({ text: 'первый', shots: [], caret: { start: 2, end: 4 } });
    expect(after.peek('keep')?.entry.text).toBe('новее');
    expect(after.peek('bad')).toBeNull();
    expect(after.peek('empty')).toBeNull();
  });
});

describe('stashPreview (T-285)', () => {
  it('formats single-line preview, pluralizes pictures, and shows count when stacked', () => {
    const one = stashPreview({ entry: { text: 'Первая строка\n\n  вторая   строка', shots: [] }, count: 1 });
    expect(one.label).toBe('Отложено');
    expect(one.preview).toBe('Первая строка вторая строка');
    expect(one.title).toContain('Вернуть в поле (Ctrl+S)');

    const withPics = stashPreview({ entry: { text: 'Глянь сюда', shots: [shot('1'), shot('2')] }, count: 2 }, true);
    expect(withPics.label).toBe('Отложено · 2');
    expect(withPics.preview).toBe('Глянь сюда · 2 картинки');
    expect(withPics.title).toContain('Поменять с текстом в поле');

    const onlyPics = stashPreview({ entry: { text: '', shots: [shot('1'), shot('2'), shot('3'), shot('4'), shot('5')] }, count: 1 });
    expect(onlyPics.preview).toBe('5 картинок');

    const fileShot = (id: string) => ({ id, file: {} as File, url: `blob:${id}`, kind: 'file' as const });
    const onlyFiles = stashPreview({ entry: { text: '', shots: [fileShot('a'), fileShot('b')] }, count: 1 });
    expect(onlyFiles.preview).toBe('2 файла');

    const mixed = stashPreview({ entry: { text: 'Проверь', shots: [shot('1'), fileShot('a'), fileShot('b')] }, count: 1 });
    expect(mixed.preview).toBe('Проверь · 3 вложения');

    const withPastes = stashPreview({
      entry: {
        text: 'Разбери [Файл 1]',
        shots: [],
        pastes: [{ id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'длинный текст' }],
      },
      count: 1,
    });
    expect(withPastes.preview).toBe('Разбери [Файл 1] · 1 текстовый файл');
  });

  it('T-406: preserves pastes on push/pop/swap and across board reload snapshots', () => {
    const p1 = { id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'содержимое файла' };
    const before = new StashStore<{ id: string; url: string }>();
    expect(before.push('s1', { text: 'Смотри [Файл 1]', shots: [], pastes: [p1], caret: { start: 15, end: 15 } })).toBe(true);
    expect(before.peek('s1')?.entry.pastes).toEqual([p1]);

    const snap = before.forReload();
    const after = new StashStore<{ id: string; url: string }>();
    after.restore(snap);
    expect(after.pop('s1')).toEqual({ text: 'Смотри [Файл 1]', shots: [], pastes: [p1], caret: { start: 15, end: 15 } });
  });
});
