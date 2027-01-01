import { expect, it } from 'vitest';
import { highlight } from '../highlight';
import { editKey, jsonRows, lineRuns, noteOutline, textHits, toggleNote } from './textview';

it('deduplicates anchors and keeps source lines through comments, code and nested lists', () => {
  const s = '# Часть 1\n<!--\n-->\n~~~\n- [ ] пример\n~~~\n- [ ] дело\n  - [x] шаг\n# Часть 1';
  const note = noteOutline(s);
  expect(note.items.map((x) => x.id)).toEqual(['часть-1', 'часть-1-1']);
  const list = note.blocks.find((b) => b.t === 'list')!;
  expect(list.items[0].srcLine).toBe(6);
  expect(toggleNote(s, 6)).toBe(s.replace(' ] дело', 'x] дело'));
  expect(toggleNote(s, 7)).toBe(s.replace('x] шаг', ' ] шаг'));
});
it('keeps raw text and paths in JSON Lines, including keys with dots', () => {
  const s = '{"users":[{"name":"Sam"}]}\n{"a.b":null}';
  const rows = jsonRows(s, true, new Set())!;
  expect(rows.map((r) => r.path)).toContain('[0].users[0].name');
  expect(rows.map((r) => r.path)).toContain('[1]["a.b"]');
  expect(jsonRows(s, true, new Set(['[0].users']))?.length).toBeLessThan(rows.length);
  expect(jsonRows('{', false, new Set())).toBeNull();
});
it('preserves long IDs, numeric spelling, field order and repeated keys in the formatted view', () => {
  const raw = '{"2":9007199254740993,"1":[1.00,-0,1e400,{},[]],"2":{"name":"x,\\":}"}}';
  const lines = jsonRows(raw, false, new Set())!;
  expect(
    lines
      .map((r) => r.value)
      .join('')
      .replace(/\s/g, ''),
  ).toEqual(raw);
  expect(jsonRows('[{"x":[]},2]', false, new Set(['[0]']))!.map((r) => r.value)).toEqual(['[', '  {… 1 },', '  2', ']']);
});
it('matches search text literally and preserves every log character', () => {
  const s = '12:00:00 ERROR [a]\nWARN INFO DEBUG';
  const runs = highlight(s, 'log');
  expect(runs.map((r) => r.s).join('')).toBe(s);
  expect(runs.find((r) => r.s === 'ERROR')?.t).toBe('kw');
  expect(lineRuns(runs)).toHaveLength(2);
  expect(textHits([{ line: 1, value: '[A] a [a]' }], '[a]')).toEqual([
    { row: 0, at: 0 },
    { row: 0, at: 6 },
  ]);
});
it('indents a newline and outdents a selection', () => {
  expect(editKey('  foo', 5, 5, 'Enter', false).text).toBe('  foo\n  ');
  expect(editKey('  foo\n\tbar', 0, 10, 'Tab', true).text).toBe('foo\nbar');
});
