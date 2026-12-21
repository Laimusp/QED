import { describe, expect, it } from 'vitest';
import { stem } from './stem.js';

describe('stem (Snowball Russian)', () => {
  it('gives the forms of a word one stem, as Snowball does', () => {
    const cases: Array<[string, string]> = [
      ['переключение', 'переключен'],
      ['переключения', 'переключен'],
      ['переключился', 'переключ'],
      ['переключаюсь', 'переключа'],
      ['задача', 'задач'],
      ['задачами', 'задач'],
      ['строкой', 'строк'],
      ['кэшем', 'кэш'],
      ['оглавления', 'оглавлен'],
      ['решений', 'решен'],
      ['опирается', 'опира'],
      ['опирался', 'опира'],
      ['красивейший', 'красив'],
      ['длинный', 'длин'],
      ['возможность', 'возможн'],
      ['найденных', 'найден'],
    ];
    for (const [w, s] of cases) expect([w, stem(w)]).toEqual([w, s]);
  });

  it('leaves a word without Cyrillic letters, or without a vowel to start the stem, as it is', () => {
    expect(stem('markdown')).toBe('markdown');
    expect(stem('ui')).toBe('ui');
    expect(stem('вв')).toBe('вв');
  });
});
