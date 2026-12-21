import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EVIDENCE_LABEL } from '@shared/labels';
import { Markdown, type RefResolver } from '../components/Markdown';
import { base64ToBytes, bytesToBase64 } from './bytes';
import {
  firstTextLine,
  inlineText,
  orderSections,
  parseInline,
  parseLine,
  parseMarkdown,
  splitSection,
  splitSections,
  taskDescription,
  type Block,
  type Inline,
} from './markdown';
import { matchesQuery, oneLine, plural, stripAnsi, truncate } from './text';
import { humanDate, relTime, shortDate } from './time';

describe('markdown', () => {
  it('parses headings, lists, checkboxes, code, paragraphs', () => {
    const src = [
      '## Задача',
      'Текст **жирный** и `код`.',
      'вторая строка абзаца',
      '',
      '## Критерии готовности',
      '- [ ] один',
      '- [x] два',
      '- три',
      '1. раз',
      '2. два',
      '```',
      'const a = 1;',
      '```',
      '---',
      '<!-- скрытый комментарий -->',
      '<script>alert(1)</script>',
    ].join('\n');
    const blocks = parseMarkdown(src);
    expect(blocks[0]).toEqual({ t: 'h', level: 2, inline: [{ t: 'text', s: 'Задача' }] });
    // adjacent lines are one paragraph, but each keeps its own line
    expect(blocks[1]).toEqual({
      t: 'p',
      lines: [
        {
          inline: [
            { t: 'text', s: 'Текст ' },
            { t: 'b', s: 'жирный' },
            { t: 'text', s: ' и ' },
            { t: 'code', s: 'код' },
            { t: 'text', s: '.' },
          ],
        },
        { inline: [{ t: 'text', s: 'вторая строка абзаца' }] },
      ],
    });
    expect(blocks[2].t).toBe('h');
    const list = blocks[3];
    expect(list.t).toBe('list');
    if (list.t === 'list') {
      expect(list.ordered).toBe(false);
      expect(list.items.map((i) => i.check)).toEqual([false, true, null]);
    }
    const ordered = blocks[4];
    expect(ordered.t === 'list' && ordered.ordered).toBe(true);
    expect(blocks[5]).toEqual({ t: 'code', text: 'const a = 1;' });
    expect(blocks[6]).toEqual({ t: 'hr' });
    // raw HTML stays text (React escapes it); comments are dropped
    expect(blocks[7]).toEqual({ t: 'p', lines: [{ inline: [{ t: 'text', s: '<script>alert(1)</script>' }] }] });
    expect(JSON.stringify(blocks)).not.toContain('скрытый');
  });

  it('handles empty / malformed input', () => {
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown('\n\n')).toEqual([]);
    expect(parseMarkdown('```\nunclosed')).toEqual([{ t: 'code', text: 'unclosed' }]);
    expect(parseInline('**unclosed')).toEqual([{ t: 'text', s: '**unclosed' }]);
    expect(parseInline('`a``b`')).toEqual([{ t: 'code', s: 'a' }, { t: 'code', s: 'b' }]);
    expect(parseMarkdown('# ')).toEqual([{ t: 'p', lines: [{ inline: [{ t: 'text', s: '#' }] }] }]);
    // empty checkbox from `qed new` skeleton: "- [ ] " (trailing space) and "- [ ]"
    expect(parseMarkdown('- [ ] \n- [ ]')).toEqual([
      { t: 'list', ordered: false, items: [{ check: false, lines: [{ inline: [] }] }, { check: false, lines: [{ inline: [] }] }] },
    ]);
  });

  it('firstTextLine skips headings and takes one line', () => {
    expect(firstTextLine('## Задача\nСделать кэш.\nВторая строка.\n')).toBe('Сделать кэш.');
    expect(firstTextLine('- [ ] T-002 первым')).toBe('T-002 первым');
    expect(firstTextLine('')).toBe('');
  });

  it('CRLF input', () => {
    expect(parseMarkdown('## A\r\n- b\r\n')).toEqual([
      { t: 'h', level: 2, inline: [{ t: 'text', s: 'A' }] },
      { t: 'list', ordered: false, items: [{ check: null, lines: [{ inline: [{ t: 'text', s: 'b' }] }] }] },
    ]);
  });

  it('a line stays a line: notes, list continuations, paragraphs', () => {
    const t = (s: string): Inline => ({ t: 'text', s });
    expect(parseMarkdown('## Заметки\n21.10.2026 14:05 — Договорились: без Redis.\n21.10.2026 14:06 — Факт 1')[1]).toEqual({
      t: 'p',
      lines: [{ inline: [t('21.10.2026 14:05 — Договорились: без Redis.')] }, { inline: [t('21.10.2026 14:06 — Факт 1')] }],
    });
    // an indented continuation is the item's own next line
    expect(parseMarkdown('- первый\n  продолжение')).toEqual([
      { t: 'list', ordered: false, items: [{ check: null, lines: [{ inline: [t('первый')] }, { inline: [t('продолжение')] }] }] },
    ]);
    // …and fills an empty checkbox instead of leaving a blank line above
    expect(parseMarkdown('- [ ]\n  текст')).toEqual([{ t: 'list', ordered: false, items: [{ check: false, lines: [{ inline: [t('текст')] }] }] }]);
    // a blank line still separates paragraphs
    expect(parseMarkdown('a\nb\n\nc').map((b) => (b.t === 'p' ? b.lines.length : 0))).toEqual([2, 1]);
  });

  it('hideEmpty drops headings with nothing under them and checkboxes without text', () => {
    const heads = (bs: Block[]) => bs.flatMap((b) => (b.t === 'h' ? [inlineText(b.inline)] : []));
    // the `qed new` skeleton: only the description survives
    const skeleton = '## Задача\nКэш ответов API\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n';
    expect(heads(parseMarkdown(skeleton))).toEqual(['Задача', 'Связи', 'Критерии готовности', 'Заметки']);
    expect(parseMarkdown(skeleton, { hideEmpty: true })).toEqual([
      { t: 'h', level: 2, inline: [{ t: 'text', s: 'Задача' }] },
      { t: 'p', lines: [{ inline: [{ t: 'text', s: 'Кэш ответов API' }] }] },
    ]);
    // a section whose text sits in its sub-sections stays; an empty sub-section and a section with only a rule go
    expect(heads(parseMarkdown('## Альтернативы\n### Redis\nотвергнута: второй процесс\n### Пусто\n## Шум\n---\n## Решение\nMap', { hideEmpty: true }))).toEqual([
      'Альтернативы',
      'Redis',
      'Решение',
    ]);
    // a checkbox with text stays, the empty one goes; blank code goes
    expect(parseMarkdown('## Критерии\n- [x] один\n- [ ]\n```\n\n```', { hideEmpty: true })).toEqual([
      { t: 'h', level: 2, inline: [{ t: 'text', s: 'Критерии' }] },
      { t: 'list', ordered: false, items: [{ check: true, lines: [{ inline: [{ t: 'text', s: 'один' }] }] }] },
    ]);
    expect(parseMarkdown('## Связи\n\n## Заметки\n- [ ]', { hideEmpty: true })).toEqual([]);
  });

  it('task and record numbers become refs — not inside words, paths, longer tokens or code', () => {
    expect(parseInline('зависит от T-002 и D-2026-10-18-T002-2.')).toEqual([
      { t: 'text', s: 'зависит от ' },
      { t: 'ref', id: 'T-002' },
      { t: 'text', s: ' и ' },
      { t: 'ref', id: 'D-2026-10-18-T002-2' },
      { t: 'text', s: '.' },
    ]);
    expect(parseInline('(T-001), «T-010»: T-1234,D-2026-10-15-T001')).toEqual([
      { t: 'text', s: '(' },
      { t: 'ref', id: 'T-001' },
      { t: 'text', s: '), «' },
      { t: 'ref', id: 'T-010' },
      { t: 'text', s: '»: ' },
      { t: 'ref', id: 'T-1234' },
      { t: 'text', s: ',' },
      { t: 'ref', id: 'D-2026-10-15-T001' },
    ]);
    // headings and list items get them too
    expect(parseMarkdown('### Связь с T-002\n- T-003')).toEqual([
      { t: 'h', level: 3, inline: [{ t: 'text', s: 'Связь с ' }, { t: 'ref', id: 'T-002' }] },
      { t: 'list', ordered: false, items: [{ check: null, lines: [{ inline: [{ t: 'ref', id: 'T-003' }] }] }] },
    ]);
    const refs = (s: string) => parseInline(s).filter((x) => x.t === 'ref');
    for (const s of ['XT-001', 'задачаT-001', 'T-0012a', 'T-001-2', 'T-001.md', 'qed/T-042', 'a.T-001', 'T-01', 't-001', '`T-001`', 'D-2026-10-18-T002.md', 'D-2026-10-18'])
      expect(refs(s), s).toEqual([]);
  });

  it('links: http(s) only, trailing punctuation outside', () => {
    expect(parseInline('см. https://example.com/a_(b).')).toEqual([
      { t: 'text', s: 'см. ' },
      { t: 'link', s: 'https://example.com/a_(b)', href: 'https://example.com/a_(b)' },
      { t: 'text', s: '.' },
    ]);
    expect(parseInline('(https://x.dev/a)')).toEqual([
      { t: 'text', s: '(' },
      { t: 'link', s: 'https://x.dev/a', href: 'https://x.dev/a' },
      { t: 'text', s: ')' },
    ]);
    expect(parseInline('[документация](https://x.dev/p?q=(1)) рядом')).toEqual([
      { t: 'link', s: 'документация', href: 'https://x.dev/p?q=(1)' },
      { t: 'text', s: ' рядом' },
    ]);
    expect(parseInline('HTTP://X.DEV')).toEqual([{ t: 'link', s: 'HTTP://X.DEV', href: 'HTTP://X.DEV' }]);
    for (const s of ['[x](javascript:alert(1))', 'javascript:alert(1)', '[x](JavaScript:alert(1))', '[x](ftp://a.b)', '[x](/local/path)', '[x](data:text/html,<b>)', 'словоhttps://x.dev', 'https://', 'https://.'])
      expect(
        parseInline(s).some((x) => x.t === 'link'),
        s,
      ).toBe(false);
    // a rejected [text](url) stays literal text
    expect(inlineText(parseInline('[x](javascript:alert(1))'))).toBe('[x](javascript:alert(1))');
  });

  it('line labels «отвергнута:» / «опровергло бы:» and evidence lines', () => {
    expect(parseLine('отвергнута: второй процесс')).toEqual({ inline: [{ t: 'label', s: 'отвергнута:' }, { t: 'text', s: ' второй процесс' }] });
    expect(parseLine('Опровергло бы: нагрузка > 1000 rps')).toEqual({
      inline: [{ t: 'label', s: 'Опровергло бы:' }, { t: 'text', s: ' нагрузка > 1000 rps' }],
    });
    expect(parseLine('мы отвергнута: нет').inline.some((x) => x.t === 'label')).toBe(false);

    expect(parseLine('test: npm test → exit 0 · 8 passed')).toEqual({ ev: 'test', inline: [{ t: 'text', s: 'npm test → exit 0 · 8 passed' }] });
    expect(parseLine('code: src/cache.ts:12@HEAD')).toEqual({ ev: 'code', inline: [{ t: 'text', s: 'src/cache.ts:12@HEAD' }] });
    expect(parseLine('doc: https://x.dev/ttl — «TTL в секундах»')).toEqual({
      ev: 'doc',
      inline: [
        { t: 'link', s: 'https://x.dev/ttl', href: 'https://x.dev/ttl' },
        { t: 'text', s: ' — «TTL в секундах»' },
      ],
    });
    // commands stay literal: ** and backticks are not marks inside evidence, numbers are not refs
    expect(parseLine("test: npx vitest 'src/**/a/**/b' `x` T-001 → exit 0")).toEqual({
      ev: 'test',
      inline: [{ t: 'text', s: "npx vitest 'src/**/a/**/b' `x` T-001 → exit 0" }],
    });
    // not evidence: no content, another case, not at the line start
    for (const s of ['test:', 'Test: x', 'см. test: x', 'tests: x']) expect(parseLine(s).ev, s).toBeUndefined();
    // a record's evidence block: every line keeps its kind; the kind is shown by its Russian label
    const [, p, list] = parseMarkdown('## Доказательства\ntest: npm test → exit 0\ncode: src/a.ts:1@HEAD\n\n- doc: docs/a.md — «цитата»');
    expect(p.t === 'p' && p.lines.map((l) => l.ev)).toEqual(['test', 'code']);
    expect(list.t === 'list' && list.items[0].lines[0].ev).toBe('doc');
    expect([EVIDENCE_LABEL.test, EVIDENCE_LABEL.code, EVIDENCE_LABEL.doc]).toEqual(['тест', 'код', 'документ']);
  });
});

describe('Markdown component (static render)', () => {
  const html = (text: string, props: { refs?: RefResolver; hideEmpty?: boolean } = {}) => renderToStaticMarkup(createElement(Markdown, { text, ...props }));

  it('lines, calm headings, labels, evidence with its kind', () => {
    const out = html('## Альтернативы\n### Redis\nотвергнута: второй процесс\nопровергло бы: второй воркер\n\n## Доказательства\ntest: npm test → exit 0');
    expect(out).toContain('<h2>Альтернативы</h2><h3>Redis</h3>');
    expect(out).toContain('<p><span class="ln"><b class="lbl">отвергнута:</b> второй процесс</span><span class="ln"><b class="lbl">опровергло бы:</b> второй воркер</span></p>');
    expect(out).toContain('<span class="ln ev"><span class="ev-k">тест</span><span class="ev-v">npm test → exit 0</span></span>');
  });

  it('only http(s) becomes <a>, with target and rel; raw HTML is escaped', () => {
    const out = html('[a](javascript:alert(1)) https://ok.dev/p <img src=x onerror=alert(1)>');
    expect(out).toContain('<a href="https://ok.dev/p" target="_blank" rel="noopener noreferrer">https://ok.dev/p</a>');
    expect(out).not.toMatch(/href="(?!https:\/\/)/);
    expect(out).toContain('[a](javascript:alert(1))');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out).not.toContain('<img');
  });

  it('numbers: a link with the name in the tooltip when the resolver knows them, plain text otherwise', () => {
    const refs: RefResolver = (id) => (id === 'T-002' ? { title: 'Кэш ответов API — в работе', onOpen: () => {} } : null);
    expect(html('зависит от T-002 и T-009', { refs })).toContain('<button type="button" class="linklike" title="Кэш ответов API — в работе">T-002</button> и T-009');
    expect(html('зависит от T-002')).not.toContain('<button');
  });

  it('hideEmpty renders nothing for an empty skeleton; by default an empty text shows the placeholder', () => {
    expect(html('## Связи\n\n## Критерии готовности\n- [ ] ', { hideEmpty: true })).toBe('');
    expect(html('## Критерии готовности\n- [ ] ')).toContain('class="check"');
    expect(html('')).toBe('<div class="md dim">пусто</div>');
  });
});

describe('task sections', () => {
  const body = (task: string) => `## Задача\n${task}\n\n## Связи\n- parent T-001\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;

  it('splitSection returns the section content and the body without it', () => {
    const s = splitSection(body('Текст.\n<!-- hint -->'), 'задача');
    expect(s.found).toBe(true);
    expect(s.content).toBe('Текст.');
    expect(s.rest).toBe('## Связи\n- parent T-001\n\n## Критерии готовности\n- [ ] \n\n## Заметки');
    expect(splitSection('нет секций', 'Задача')).toEqual({ found: false, content: '', rest: 'нет секций' });
    // a `## Задача` line inside a fence is code, not a heading; CRLF bodies work
    expect(splitSection('## Заметки\r\n```\r\n## Задача\r\n```\r\n## Задача\r\nx\r\n', 'Задача').content).toBe('x');
    // last section of the body
    expect(splitSection('## Связи\n\n## Задача\nпоследняя', 'Задача')).toEqual({ found: true, content: 'последняя', rest: '## Связи' });
  });

  it('taskDescription: title-only card has none; text after the title line is the description', () => {
    expect(taskDescription(body('Кэш ответов API'), 'Кэш ответов API')).toBe('');
    expect(taskDescription(body('  кэш   ответов  api '), 'Кэш ответов API')).toBe(''); // whitespace / case
    expect(taskDescription(body(''), 'Кэш')).toBe('');
    expect(taskDescription(body('<!-- что сделать -->'), 'Кэш')).toBe('');
    expect(taskDescription(body('Кэш ответов API\nДержать 60 с, ключ = URL.'), 'Кэш ответов API')).toBe('Держать 60 с, ключ = URL.');
    expect(taskDescription(body('Ответы кэшировать на 60 секунд.'), 'Кэш ответов API')).toBe('Ответы кэшировать на 60 секунд.');
    // description that starts with a short title is still a description
    expect(taskDescription(body('Кэш ответов API должен жить 60 с.'), 'Кэш ответов API')).toBe('Кэш ответов API должен жить 60 с.');
    // the marks qed new drops from the end of a title and a «…» after it do not make the line a description
    expect(taskDescription(body('Кэш ответов API.'), 'Кэш ответов API')).toBe('');
    expect(taskDescription(body('Кэш ответов API —\nДержать 60 с.'), 'Кэш ответов API…')).toBe('Держать 60 с.');
    expect(taskDescription('без секций', 'x')).toBe('');
  });

  it('taskDescription: a long line the title was cut from is the whole text, not the title (T-082)', () => {
    // T-079: dictated text in one line, the title is qed new's 60-char cut of it → the panel showed «описания нет»
    const dictated =
      'Проблема с управлением чата. Кнопка остановить почему-то не реагирует адекватно. Иногда происходит баг, что я могу что-то отправить, несколько раз нажать кнопку отмена, и стирается прошлое отправленное сообщение.';
    const cut = 'Проблема с управлением чата. Кнопка остановить почему-то не';
    expect(taskDescription(body(dictated), cut)).toBe(dictated);
    expect(taskDescription(body(`${dictated}\nВторой абзац.`), cut)).toBe(`${dictated}\nВторой абзац.`);
    // a cut with «…» (the mock, older tools) too
    expect(taskDescription(body(dictated), dictated.slice(0, 77) + '…')).toBe(dictated);
    // the AI renamed the task → the whole text, first line included
    expect(taskDescription(body(dictated), 'Починить кнопку остановки в чате')).toBe(dictated);
  });
});

describe('record sections', () => {
  it('splitSections: file order, text before the first heading, comments and fences', () => {
    const body = 'вступление\n## Проблема\nЛимит API.\n<!-- подсказка\n## не заголовок -->\n## Доказательства\n```\n## в коде\n```\n\n## Не проверено\n<!-- по строке -->\n';
    expect(splitSections(body)).toEqual([
      { title: null, content: 'вступление' },
      { title: 'Проблема', content: 'Лимит API.' },
      { title: 'Доказательства', content: '```\n## в коде\n```' },
      { title: 'Не проверено', content: '' },
    ]);
    expect(splitSections('')).toEqual([]);
    expect(splitSections('## A\r\nx\r\n## B')).toEqual([
      { title: 'A', content: 'x' },
      { title: 'B', content: '' },
    ]);
  });

  it('orderSections: reading order, a former title shown as the current one, unknown sections kept after', () => {
    const order = [['Проблема'], ['Альтернативы'], ['Что опровергнет решение'], ['Эксперимент', 'Спайк'], ['Доказательства'], ['Не проверено']];
    const body = '## Доказательства\ntest: a → exit 0\n## Контекст\nк\n## спайк\nпрогон\n## Проблема\nп\n## Не проверено\nн';
    expect(orderSections(splitSections(body), order).map((s) => `${s.title}: ${s.content}`)).toEqual([
      'Проблема: п',
      'Эксперимент: прогон',
      'Доказательства: test: a → exit 0',
      'Не проверено: н',
      'Контекст: к',
    ]);
    // the text before the first heading leads; a title met twice keeps both
    expect(orderSections(splitSections('x\n## Проблема\n1\n## Проблема\n2'), order).map((s) => s.content)).toEqual(['x', '1', '2']);
  });
});

describe('time', () => {
  const now = Date.parse('2026-10-21T12:00:00+03:00');
  it('relative labels', () => {
    expect(relTime('2026-10-21T11:59:30+03:00', now)).toBe('только что');
    expect(relTime('2026-10-21T11:58:00+03:00', now)).toBe('2 мин');
    expect(relTime('2026-10-21T09:00:00+03:00', now)).toBe('3 ч');
    expect(relTime('2026-10-19T12:00:00+03:00', now)).toBe('2 дн');
    expect(relTime('2026-10-01T12:00:00+03:00', now)).toBe('01.10');
    expect(relTime('2026-10-21T12:00:10+03:00', now)).toBe('только что'); // clock skew → not negative
    expect(relTime('garbage', now)).toBe('');
    expect(relTime(undefined, now)).toBe('');
  });
  it('dates', () => {
    expect(humanDate('2026-10-15')).toBe('15.10.2026');
    expect(shortDate('2026-10-15T10:00:00+03:00')).toBe('15.10');
    expect(humanDate('x')).toBe('x');
  });
});

/** reference encoder independent of lib/bytes (btoa over a binary string) */
const b64of = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));

describe('bytes', () => {
  it('base64 round trip with multi-byte utf-8', () => {
    const text = 'привет, мир — ✓ ●';
    const bytes = new TextEncoder().encode(text);
    const b64 = b64of(bytes);
    const back = base64ToBytes(b64);
    expect(Array.from(back)).toEqual(Array.from(bytes));
    expect(new TextDecoder().decode(back)).toBe(text);
    expect(bytesToBase64(back)).toBe(b64);
  });
  it('empty', () => {
    expect(base64ToBytes('').length).toBe(0);
    expect(bytesToBase64(new Uint8Array(0))).toBe('');
  });
  it('split utf-8 sequence survives as bytes (decoder with stream joins them)', () => {
    const bytes = new TextEncoder().encode('ё'); // 2 bytes
    const a = b64of(bytes.subarray(0, 1));
    const b = b64of(bytes.subarray(1));
    const dec = new TextDecoder();
    const s = dec.decode(base64ToBytes(a), { stream: true }) + dec.decode(base64ToBytes(b), { stream: true });
    expect(s).toBe('ё');
  });
});

describe('text', () => {
  it('strips ANSI and collapses to one line', () => {
    const s = '\x1b[32mтесты\x1b[0m зелёные,\n\tжду\r\n\x1b]0;title\x07 тебя';
    expect(stripAnsi(s)).toBe('тесты зелёные,\n\tжду\r\n тебя');
    expect(oneLine(s)).toBe('тесты зелёные, жду тебя');
    expect(oneLine('a'.repeat(200), 10)).toBe('aaaaaaaaa…');
    expect(oneLine(undefined)).toBe('');
    expect(oneLine('раз<br>два <BR/> `<br>`')).toBe('раз два <br>');
    expect(oneLine('<br>')).toBe('');
    expect(truncate('abc', 3)).toBe('abc');
    expect(truncate('abcd', 3)).toBe('ab…');
  });
  it('russian plural', () => {
    const f: [string, string, string] = ['решение', 'решения', 'решений'];
    expect([1, 2, 5, 11, 21, 22, 25, 111].map((n) => plural(n, f))).toEqual([
      '1 решение', '2 решения', '5 решений', '11 решений', '21 решение', '22 решения', '25 решений', '111 решений',
    ]);
  });
  it('search matches id/title/tags, all terms', () => {
    const item = { id: 'T-042', title: 'Кэш ответов API', tags: ['cache', 'api'] };
    expect(matchesQuery('', item)).toBe(true);
    expect(matchesQuery('t-042', item)).toBe(true);
    expect(matchesQuery('кэш api', item)).toBe(true);
    expect(matchesQuery('cache', item)).toBe(true);
    expect(matchesQuery('redis', item)).toBe(false);
    expect(matchesQuery('кэш redis', item)).toBe(false);
  });
});
