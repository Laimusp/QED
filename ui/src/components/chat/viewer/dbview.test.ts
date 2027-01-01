import { expect, it } from 'vitest';
import { dbLine, dbPreview, dbMatches, dbRecord } from './dbview';

it('filters Cyrillic, distinguishes JSON from truncated text and escapes tabular values', () => {
  expect(dbMatches([null, 'Чай'], 'ча')).toBe(true);
  expect(dbPreview('{"n":1}')).toBe('{ 1 поле }');
  expect(dbPreview('[1,2…')).toBeNull();
  expect(dbLine(['x"y', 'a,b', 'c\nd'], ',')).toBe('"x""y","a,b","c\nd"');
  expect(dbRecord(['a', 'a'], [null, ''])).toEqual({ a: null, a_2: '' });
});
