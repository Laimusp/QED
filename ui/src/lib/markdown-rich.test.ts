// `rich` markdown — Claude's text in the chat (T-053): tables, quotes, nested lists, the fence's language, italics.
// Without `rich` the tree stays exactly as before (lib.test.ts holds those cases).
import { describe, expect, it } from 'vitest';
import { blankRichText, parseInline, parseMarkdown, splitRow, type Inline } from './markdown';

const t = (s: string): Inline => ({ t: 'text', s });
const rich = (src: string) => parseMarkdown(src, { rich: true });

describe('rich markdown', () => {
  it('a GFM table: head, alignment, rows padded to the head, inline marks in cells', () => {
    const src = ['| Жалоба | Сейчас | В чате |', '|---|:-:|--:|', '| сдвиг | `pty` один | **свой** вид |', '| шрифт |'].join('\n');
    expect(rich(src)).toEqual([
      {
        t: 'table',
        align: [null, 'center', 'right'],
        head: [[t('Жалоба')], [t('Сейчас')], [t('В чате')]],
        rows: [
          [[t('сдвиг')], [{ t: 'code', s: 'pty' }, t(' один')], [{ t: 'b', s: 'свой' }, t(' вид')]],
          [[t('шрифт')], [], []],
        ],
      },
    ]);
  });

  it('a pipe inside backticks or escaped does not split a cell; a bare --- is a rule, not a table', () => {
    expect(splitRow('| `a|b` | c \\| d |')).toEqual(['`a|b`', 'c | d']);
    expect(rich('текст | с чертой\n---').map((b) => b.t)).toEqual(['p', 'hr']);
    // the head and the delimiter disagree on the columns: no table
    expect(rich('| a | b |\n|---|').map((b) => b.t)).toEqual(['p']);
  });

  it('the fence keeps its language; an unclosed fence takes the rest', () => {
    expect(rich('```ts\nconst a = 1;\n```')).toEqual([{ t: 'code', text: 'const a = 1;', lang: 'ts' }]);
    expect(rich('```\nx')).toEqual([{ t: 'code', text: 'x' }]);
  });

  it('nested items and a code block under a step; the numbering goes on after a break', () => {
    const src = ['1. Собери:', '   ```bash', '   npm run build', '', '   npm test', '   ```', '2. Проверь', '   - на ПК', '   - на телефоне', '', 'Абзац', '', '3. Выкати'].join('\n');
    const blocks = rich(src);
    expect(blocks[0]).toEqual({
      t: 'list',
      ordered: true,
      items: [
        { check: null, lines: [{ inline: [t('Собери:')] }], sub: [{ t: 'code', text: 'npm run build\n\nnpm test', lang: 'bash' }] },
        {
          check: null,
          lines: [{ inline: [t('Проверь')] }],
          sub: [
            {
              t: 'list',
              ordered: false,
              items: [
                { check: null, lines: [{ inline: [t('на ПК')] }] },
                { check: null, lines: [{ inline: [t('на телефоне')] }] },
              ],
            },
          ],
        },
      ],
    });
    expect(blocks[1]).toEqual({ t: 'p', lines: [{ inline: [t('Абзац')] }] });
    expect(blocks[2]).toEqual({ t: 'list', ordered: true, start: 3, items: [{ check: null, lines: [{ inline: [t('Выкати')] }] }] });
  });

  it('plain indented lines stay the item own lines; a blank line between items keeps one list', () => {
    expect(rich('- первый\n  продолжение\n\n- второй')).toEqual([
      {
        t: 'list',
        ordered: false,
        items: [
          { check: null, lines: [{ inline: [t('первый')] }, { inline: [t('продолжение')] }] },
          { check: null, lines: [{ inline: [t('второй')] }] },
        ],
      },
    ]);
  });

  it('a quote parses its own blocks; headings down to ###### become level 4', () => {
    expect(rich('> **Важно:** так\n> - пункт\nпосле')).toEqual([
      {
        t: 'quote',
        blocks: [
          { t: 'p', lines: [{ inline: [{ t: 'b', s: 'Важно:' }, t(' так')] }] },
          { t: 'list', ordered: false, items: [{ check: null, lines: [{ inline: [t('пункт')] }] }] },
        ],
      },
      { t: 'p', lines: [{ inline: [t('после')] }] },
    ]);
    expect(rich('###### мелкий')).toEqual([{ t: 'h', level: 4, inline: [t('мелкий')] }]);
  });

  it('italics and strike-through hug their text; snake_case, 2 * 3 and globs stay as they are', () => {
    expect(parseInline('это *важно* и _тоже_, а ~~это~~ нет', false, true)).toEqual([
      t('это '),
      { t: 'em', s: 'важно' },
      t(' и '),
      { t: 'em', s: 'тоже' },
      t(', а '),
      { t: 'del', s: 'это' },
      t(' нет'),
    ]);
    expect(parseInline('snake_case_name и 2 * 3 * 4', false, true)).toEqual([t('snake_case_name и 2 * 3 * 4')]);
    expect(parseInline('src/**/*.ts', false, true)).toEqual([t('src/**/*.ts')]);
    expect(parseInline('***очень***', false, true)).toEqual([{ t: 'b', s: 'очень' }]);
    // without `rich` nothing changes
    expect(parseInline('это *важно*')).toEqual([t('это *важно*')]);
  });

  it('no evidence lines and labels in Claude text: «code:» is just a word there', () => {
    expect(rich('code: src/app.ts')).toEqual([{ t: 'p', lines: [{ inline: [t('code: src/app.ts')] }] }]);
    expect(parseMarkdown('code: src/app.ts')[0]).toMatchObject({ t: 'p', lines: [{ ev: 'code' }] });
  });

  it('a picture is a link to it; a file or another scheme is never a link: its text, the address in the tooltip', () => {
    expect(parseInline('![схема](https://e.x/a.png)', false, true)).toEqual([{ t: 'link', s: 'схема', href: 'https://e.x/a.png' }]);
    expect(parseInline('см. [app.ts](src/app.ts#L42) и [вот](https://e.x)', false, true)).toEqual([
      t('см. '),
      { t: 'path', s: 'app.ts', title: 'src/app.ts#L42' },
      t(' и '),
      { t: 'link', s: 'вот', href: 'https://e.x' },
    ]);
    expect(parseInline('![x](javascript:alert(1))', false, true)).toEqual([{ t: 'path', s: 'x', title: 'javascript:alert(1)' }]);
    expect(parseInline('[](src/a.ts)', false, true)).toEqual([t('[](src/a.ts)')]);
    // without `rich` a non-http link stays raw text, as before
    expect(parseInline('[app.ts](src/app.ts)')).toEqual([t('[app.ts](src/app.ts)')]);
  });
  it('<br> in Claude text is a break: never at the edges, never twice, literal inside code (T-069)', () => {
    const br: Inline = { t: 'br' };
    expect(parseInline('раз <br> два<BR/>три<br />`<br>`', false, true)).toEqual([t('раз'), br, t('два'), br, t('три'), br, { t: 'code', s: '<br>' }]);
    expect(parseInline('<br>раз<br><br> <br>два<br>', false, true)).toEqual([t('раз'), br, t('два')]);
    expect(parseInline('**жирно**</br>дальше', false, true)).toEqual([{ t: 'b', s: 'жирно' }, br, t('дальше')]);
    // a table cell keeps its break; a cell of nothing but <br> is empty
    expect(rich('| a | b |\n|---|---|\n| раз<br>два | <br> |')).toEqual([
      { t: 'table', align: [null, null], head: [[t('a')], [t('b')]], rows: [[[t('раз'), br, t('два')], []]] },
    ]);
    // without `rich` raw HTML stays text, as before
    expect(parseInline('раз<br>два')).toEqual([t('раз<br>два')]);
  });

  it('a line of nothing but <br> is a blank line; a text of it alone has nothing to show (T-069)', () => {
    expect(rich('<br>')).toEqual([]);
    expect(rich('  <br/> <br>\n\n<br>')).toEqual([]);
    expect(rich('раз\n<br>\nдва')).toEqual([
      { t: 'p', lines: [{ inline: [t('раз')] }] },
      { t: 'p', lines: [{ inline: [t('два')] }] },
    ]);
    // inside a fence — even under a list item — it is code
    expect(rich('```html\n<br>\n```')).toEqual([{ t: 'code', text: '<br>', lang: 'html' }]);
    expect(rich('1. шаг\n   ```html\n   <br>\n   ```')[0]).toMatchObject({ t: 'list', items: [{ sub: [{ t: 'code', text: '<br>', lang: 'html' }] }] });
    expect(['', ' \n', '<br>', ' <BR/>\n<br />\n', '<!-- x --><br>'].map(blankRichText)).toEqual([true, true, true, true, true]);
    expect(['раз<br>', '`<br>`', '<b>', '<br> .'].map(blankRichText)).toEqual([false, false, false, false]);
  });
});
