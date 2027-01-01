import { describe, expect, it } from 'vitest';
import { chatFileEditable, type ChatFile, type ChatFileKind } from '@shared/api';
import { BLOB_DOWNLOAD_BYTES, PAGE_VIEW_BYTES, PDF_DEVICE_BYTES, TABLE_VIEW_BYTES, fileAction, fileFormat, fileSizeWords, nameParts, opensInProgram, parseTable, shouldBlobDownload } from './fileview';

const file = (name: string, kind: ChatFileKind, size = 100): ChatFile => ({ path: `C:\\out\\${name}`, name, size, kind });

describe('fileAction: what a press on a file does (T-206, T-299, T-309)', () => {
  it('a picture, a video, a sound, a csv/tsv, a workbook, a document, slides, a PDF and an html page — the viewer over the chat, on the PC and a device alike', () => {
    for (const device of [false, true]) {
      const files = [file('a.png', 'image'), file('a.mp4', 'video'), file('a.mp3', 'audio'), file('a.csv', 'table'), file('a.TSV', 'table'), file('a.xlsx', 'table'), file('a.xls', 'table'), file('a.docx', 'doc'), file('a.pptx', 'doc'), file('a.pdf', 'pdf'), file('report.html', 'page')];
      expect(files.map((f) => fileAction(f, device))).toEqual(files.map(() => 'view'));
    }
  });

  it('a sent file of no kind (T-221): a text, a note, a base, an archive, anything — the viewer (a file that is no text says so there, with «Скачать»)', () => {
    for (const device of [false, true])
      expect([file('итог.md', 'file'), file('build.zip', 'file'), file('shop.db', 'file'), file('app.ts', 'file'), file('Dockerfile', 'file'), file('blob.bin', 'file')].map((f) => fileAction(f, device))).toEqual(['view', 'view', 'view', 'view', 'view', 'view']);
  });

  it('an old .doc, .ppt, .rtf the viewer does not draw, a workbook too large for a phone: the PC opens it in its program, a device saves it', () => {
    expect([fileAction(file('a.doc', 'doc'), false), fileAction(file('a.ppt', 'doc'), false), fileAction(file('a.rtf', 'doc'), false)]).toEqual(['program', 'program', 'program']);
    expect([fileAction(file('a.doc', 'doc'), true), fileAction(file('a.odp', 'doc'), true)]).toEqual(['download', 'download']);
    expect(fileAction(file('big.csv', 'table', TABLE_VIEW_BYTES + 1), false)).toBe('program');
    expect(fileAction(file('big.xlsx', 'table', TABLE_VIEW_BYTES + 1), true)).toBe('download');
  });

  it('a huge html page (> PAGE_VIEW_BYTES) — a new tab of the browser; a large PDF — the viewer on the PC, the phone\'s own viewer past PDF_DEVICE_BYTES', () => {
    expect(fileAction(file('huge.html', 'page', PAGE_VIEW_BYTES + 1), true)).toBe('tab');
    expect(fileAction(file('book.pdf', 'pdf', 300 * 1024 * 1024), false)).toBe('view');
    expect(fileAction(file('book.pdf', 'pdf', PDF_DEVICE_BYTES), true)).toBe('view');
    expect(fileAction(file('book.pdf', 'pdf', PDF_DEVICE_BYTES + 1), true)).toBe('tab');
  });

  it('fileFormat: by the extension, the kind of the chat second', () => {
    const fmt = (name: string, kind: ChatFileKind) => fileFormat(file(name, kind));
    expect([fmt('a.png', 'image'), fmt('a.webm', 'video'), fmt('a.xlsm', 'table'), fmt('a.ods', 'table'), fmt('a.docm', 'doc'), fmt('a.ppsx', 'doc'), fmt('a.htm', 'page')]).toEqual(['image', 'video', 'sheet', 'sheet', 'docx', 'pptx', 'html']);
    expect([fmt('README.MD', 'file'), fmt('x.json', 'file'), fmt('.gitignore', 'file'), fmt('x.sqlite3', 'file'), fmt('x.zip', 'file'), fmt('x.weird', 'file')]).toEqual(['markdown', 'text', 'text', 'sqlite', 'zip', 'unknown']);
    expect([fmt('a.doc', 'doc'), fmt('a.ppt', 'doc')]).toEqual([null, null]);
  });

  it('opensInProgram: documents and media on the PC only', () => {
    for (const media of [file('film.mov', 'video'), file('sound.wav', 'audio')]) {
      expect(opensInProgram(media, false)).toBe(true);
      expect(opensInProgram(media, true)).toBe(false);
    }
    expect([opensInProgram(file('a.xlsx', 'table'), false), opensInProgram(file('a.docx', 'doc'), false), opensInProgram(file('a.pdf', 'pdf'), false), opensInProgram(file('a.xlsx', 'table'), true)]).toEqual([true, true, false, false]);
  });

  it('shouldBlobDownload (T-299): devices save files up to BLOB_DOWNLOAD_BYTES via fetch → Blob inside the PWA cookie jar', () => {
    expect(shouldBlobDownload(file('report.html', 'page', 50_000), true)).toBe(true);
    expect(shouldBlobDownload(file('report.html', 'page', BLOB_DOWNLOAD_BYTES), true)).toBe(true);
    expect(shouldBlobDownload(file('movie.mp4', 'video', BLOB_DOWNLOAD_BYTES + 1), true)).toBe(false);
    expect(shouldBlobDownload(file('report.html', 'page', 50_000), false)).toBe(false);
  });
});

describe('the words of a file’s button', () => {
  it('nameParts: the extension apart, so the ellipsis never eats it', () => {
    expect(nameParts('Итоги квартала.xlsx')).toEqual({ stem: 'Итоги квартала', ext: '.xlsx' });
    expect(nameParts('archive.tar.gz')).toEqual({ stem: 'archive.tar', ext: '.gz' });
    expect(nameParts('.hidden')).toEqual({ stem: '.hidden', ext: '' });
    expect(nameParts('README')).toEqual({ stem: 'README', ext: '' });
  });

  it('fileSizeWords: bytes, КБ, МБ, ГБ with a comma', () => {
    expect([0, 512, 2048, 24 * 1024, 3.4 * 1024 * 1024, 5 * 1024 * 1024, 1.25 * 1024 ** 3].map(fileSizeWords)).toEqual(['0 Б', '512 Б', '2 КБ', '24 КБ', '3,4 МБ', '5 МБ', '1,3 ГБ']);
  });
});

describe('parseTable: a csv or tsv into rows', () => {
  it('quotes hold the separator, a line break and a doubled quote; CRLF; a BOM and the last empty line are no rows', () => {
    const csv = '\uFEFFимя,сумма,примечание\r\n"Иванов, И.",100,"сказал ""да"""\r\n"две\nстроки",200,\r\n';
    expect(parseTable(csv, false)).toEqual({
      rows: [
        ['имя', 'сумма', 'примечание'],
        ['Иванов, И.', '100', 'сказал "да"'],
        ['две\nстроки', '200', ''],
      ],
      total: 3,
    });
  });

  it('Excel of a Russian Windows: `;` when the first line has more of them; tsv — tabs', () => {
    expect(parseTable('a;b;c\n1,5;2;3', false).rows).toEqual([
      ['a', 'b', 'c'],
      ['1,5', '2', '3'],
    ]);
    expect(parseTable('a\tb,c\n1\t2', true).rows).toEqual([
      ['a', 'b,c'],
      ['1', '2'],
    ]);
  });

  it('the first `max` rows, and how many there are in all; empty lines between rows are skipped', () => {
    const text = Array.from({ length: 50 }, (_, i) => `${i},x`).join('\n\n');
    const t = parseTable(text, false, 10);
    expect(t.rows).toHaveLength(10);
    expect(t.rows[9]).toEqual(['9', 'x']);
    expect(t.total).toBe(50);
    expect(parseTable('', false)).toEqual({ rows: [], total: 0 });
  });
});

describe('chatFileEditable (T-309): what the board saves back', () => {
  it('a text, code, csv, tsv, a workbook xlsx or xlsm — yes; xls, xlsb, ods, docx, pdf, a base, a picture — no', () => {
    const yes = ['a.md', 'a.TXT', 'a.ts', 'a.json', '.gitignore', 'Dockerfile', 'a.csv', 'a.tsv', 'a.xlsx', 'a.XLSM'];
    const no = ['a.xls', 'a.xlsb', 'a.ods', 'a.docx', 'a.pdf', 'a.db', 'a.png', 'a.zip', 'a'];
    expect(yes.filter((n) => !chatFileEditable(n))).toEqual([]);
    expect(no.filter((n) => chatFileEditable(n))).toEqual([]);
  });
});

describe('explicitly attached TXT files (T-350)', () => {
  it('opens empty, ~1.15 MB and >4 MB TXT in viewer on PC and device, downloads via Blob up to 25 MB, never launches in PC program', () => {
    for (const size of [0, 1_206_000, 6 * 1024 * 1024]) {
      const f = { path: '/tmp/Отчёт с пробелами.txt', name: 'Отчёт с пробелами.txt', size, kind: 'file' as const };
      expect(fileFormat(f)).toBe('text');
      expect(fileAction(f, false)).toBe('view');
      expect(fileAction(f, true)).toBe('view');
      expect(opensInProgram(f, false)).toBe(false);
      expect(shouldBlobDownload(f, true)).toBe(true);
    }
  });
});
