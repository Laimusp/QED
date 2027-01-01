import { describe, expect, it } from 'vitest';
import { pdfFailWords } from './pdffail';

const ex = (name: string, message = '', extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name }, extra);

describe('почему PDF не открылся', () => {
  it('остановленная загрузка — не отказ', () => {
    expect(pdfFailWords(ex('AbortException', 'TextLayer task cancelled.'))).toBeNull();
    expect(pdfFailWords(new Error('Loading aborted'))).toBeNull();
    expect(pdfFailWords(new Error('Worker was destroyed'))).toBeNull();
  });

  it('пароль, пустой и битый файл', () => {
    expect(pdfFailWords(ex('PasswordException', 'No password given', { code: 1 }))).toBe('файл защищён паролем');
    expect(pdfFailWords(ex('InvalidPDFException', 'The PDF file is empty, i.e. its size is zero bytes.'))).toBe('файл пустой');
    expect(pdfFailWords(ex('InvalidPDFException', 'Invalid PDF structure.'))).toBe('файл повреждён или это не PDF');
    expect(pdfFailWords(ex('UnknownErrorException', 'Invalid PDF structure.'))).toBe('файл повреждён или это не PDF');
  });

  it('ответы сервера по коду', () => {
    expect(pdfFailWords(ex('ResponseException', 'Unexpected server response (404)', { status: 404, missing: true }))).toBe('файла уже нет на диске');
    expect(pdfFailWords(ex('ResponseException', '', { status: 403 }))).toBe('нет доступа к файлу — обнови доску');
    expect(pdfFailWords(ex('ResponseException', '', { status: 416 }))).toBe('файл изменился, пока открывался — открой его ещё раз');
    expect(pdfFailWords(ex('ResponseException', '', { status: 500 }))).toBe('сервер ответил 500');
    expect(pdfFailWords(ex('ResponseException', '', { status: 0 }))).toBe('нет связи с доской');
  });

  it('сеть: Chrome, Safari, Firefox', () => {
    expect(pdfFailWords(new TypeError('Failed to fetch'))).toBe('нет связи с доской');
    expect(pdfFailWords(ex('UnknownErrorException', 'Load failed'))).toBe('нет связи с доской');
    expect(pdfFailWords(new TypeError('NetworkError when attempting to fetch resource.'))).toBe('нет связи с доской');
  });

  it('просмотрщик не запустился или не загрузился', () => {
    expect(pdfFailWords(new Error('Setting up fake worker failed: "x".'))).toBe('просмотр PDF не запустился в этом браузере — скачай файл');
    expect(pdfFailWords(new TypeError('Failed to fetch dynamically imported module: /assets/pdf-1.js'))).toBe('просмотр PDF не загрузился — обнови доску');
    expect(pdfFailWords(new TypeError('Importing a module script failed.'))).toBe('просмотр PDF не загрузился — обнови доску');
    expect(pdfFailWords(new Error('Unable to preload CSS for /assets/PdfStage-12345678.css'))).toBe('просмотр PDF не загрузился — обнови доску');
  });

  it('прочее — коротко, одной строкой; не ошибка вовсе — тоже слова', () => {
    const long = pdfFailWords(new Error(`bad\n\n${'x'.repeat(500)}`))!;
    expect(long.startsWith('PDF не открылся: bad x')).toBe(true);
    expect(long.length).toBeLessThanOrEqual('PDF не открылся: '.length + 120);
    expect(pdfFailWords(new Error(''))).toBe('PDF не открылся');
    expect(pdfFailWords('строка')).toBe('PDF не открылся: строка');
    expect(pdfFailWords(null)).toBe('PDF не открылся: null');
    expect(pdfFailWords(undefined)).toBe('PDF не открылся: undefined');
  });
});
