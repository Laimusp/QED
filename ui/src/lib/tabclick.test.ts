import { describe, expect, it } from 'vitest';
import { tabPairs } from './tabclick';

const OPEN = (id: string) => ({ open: id, swallow: true });
const PASS = { open: null, swallow: false };
const SWALLOW = { open: null, swallow: true };

describe('tabPairs: a double click on a tab belongs to the tab its first press hit', () => {
  it('two presses on one tab open its panel at the second press, which nobody else gets', () => {
    const press = tabPairs();
    expect(press(0, 1, 's1')).toEqual(PASS);
    expect(press(0, 2, 's1')).toEqual(OPEN('s1'));
  });

  it('the first press moved the strip: the second one lands on the terminal, «×» or another tab — still the first tab', () => {
    const press = tabPairs();
    press(0, 1, 's1');
    expect(press(0, 2, null)).toEqual(OPEN('s1'));
    press(0, 1, 's1');
    expect(press(0, 2, 's2')).toEqual(OPEN('s1'));
  });

  it('a pair that began off a tab body (on «×», in the terminal) is no double click on the tab the second press hit', () => {
    const press = tabPairs();
    expect(press(0, 1, null)).toEqual(PASS);
    expect(press(0, 2, 's2')).toEqual(PASS);
  });

  it('a third press of the run opens nothing more but is swallowed; the next run starts over', () => {
    const press = tabPairs();
    press(0, 1, 's1');
    press(0, 2, 's1');
    expect(press(0, 3, null)).toEqual(SWALLOW);
    expect(press(0, 1, 's2')).toEqual(PASS);
    expect(press(0, 2, 's2')).toEqual(OPEN('s2'));
  });

  it('only the left button: another button breaks the pair', () => {
    const press = tabPairs();
    expect(press(2, 1, 's1')).toEqual(PASS);
    expect(press(2, 2, 's1')).toEqual(PASS);
    press(0, 1, 's1');
    press(2, 1, 's1');
    expect(press(0, 2, 's1')).toEqual(PASS);
  });
});
