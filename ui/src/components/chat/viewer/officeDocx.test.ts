import { describe, expect, it } from 'vitest';
import { blobUrlsIn, isOle, isZip, loadFailure, officeRefusal, readFailure, stripBoardFonts, wordLineHeight, wordLineHeights } from './officeDocx';

const b = (...x: number[]) => Uint8Array.from(x);

describe('проверка файла Word и PowerPoint до разбора', () => {
  it('ZIP, старый формат OLE, пустой и чужой файл', () => {
    expect(isZip(b(0x50, 0x4b, 3, 4, 0))).toBe(true);
    expect(isZip(b(0x50, 0x4b, 5, 6))).toBe(true);
    expect(isZip(b(0x50, 0x4b))).toBe(false);
    const ole = b(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0);
    expect(isOle(ole)).toBe(true);
    expect(officeRefusal(ole, 'word')).toMatch(/старый формат Word/);
    expect(officeRefusal(ole, 'slides')).toMatch(/старый формат PowerPoint/);
    expect(officeRefusal(new Uint8Array(0), 'word')).toBe('файл пустой');
    expect(officeRefusal(new TextEncoder().encode('<html>'), 'word')).toMatch(/не документ Word/);
    expect(officeRefusal(b(0x50, 0x4b, 3, 4), 'slides')).toBeNull();
  });

  it('ошибка библиотеки — по-русски, без её английского текста', () => {
    expect(readFailure(new Error("Can't find end of central directory : is this a zip file ?"), 'word')).toBe('файл повреждён: документ не читается');
    expect(readFailure(new Error('Encrypted zip are not supported'), 'slides')).toMatch(/паролем/);
    expect(readFailure('boom', 'slides')).toMatch(/презентация не разобралась/);
    expect(readFailure(new TypeError('Failed to fetch dynamically imported module: x.js'), 'word')).toMatch(/обнови доску/);
    expect(readFailure(new Error('Unable to preload CSS for /assets/officeDocx-12345678.css'), 'word')).toMatch(/обнови доску/);
  });

  it('файл не скачался: причина сервера как есть, обрыв связи — словами', () => {
    expect(loadFailure(new Error('ответ 404'))).toBe('ответ 404');
    expect(loadFailure(new Error('файла нет в чате'))).toBe('файла нет в чате');
    expect(loadFailure(new TypeError('Failed to fetch'))).toMatch(/связь/);
  });
});

describe('стили документа не трогают доску', () => {
  it('встроенный шрифт с именем шрифта доски убирается, остальные остаются', () => {
    const css = `@font-face { font-family: "Segoe UI"; src: url(blob:http://x/1); }
@font-face { font-family: 'Times New Roman'; src: url(blob:http://x/2); }
@font-face { font-family: Golos Text; src: url(blob:http://x/3); }
.docx p { color: red; }`;
    const out = stripBoardFonts(css);
    expect(out).not.toMatch(/Segoe UI/);
    expect(out).not.toMatch(/Golos Text/);
    expect(out).toMatch(/Times New Roman/);
    expect(out).toMatch(/\.docx p/);
    expect(blobUrlsIn(css)).toEqual(['blob:http://x/1', 'blob:http://x/2', 'blob:http://x/3']);
  });
});

describe('строки документа — как в Word', () => {
  it('голый множитель растёт до строки шрифта, длины и проценты остаются', () => {
    expect(wordLineHeight('1.00')).toBe('1.17');
    expect(wordLineHeight('1.5')).toBe('1.755');
    expect(wordLineHeight('12pt')).toBeNull();
    expect(wordLineHeight('calc(100% + 2pt)')).toBeNull();
    expect(wordLineHeight('')).toBeNull();
    expect(wordLineHeights('.d p{line-height: 1.08; color: red} .x{line-height:12pt;} .y{line-height:2}')).toBe(
      '.d p{line-height: 1.264; color: red} .x{line-height:12pt;} .y{line-height: 2.34}',
    );
  });
});
