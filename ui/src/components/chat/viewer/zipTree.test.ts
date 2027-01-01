import { describe, expect, it } from 'vitest';
import type { ZipEntryInfo } from './zipIndex';
import {
  buildZipTree,
  bytesWord,
  cannotOpen,
  filesWord,
  initialOpen,
  innerView,
  visibleRows,
  zipDate,
  zipSummary,
  zipListing,
  ZIP_OPEN_BYTES,
} from './zipTree';

const entry = (path: string, size = 10, more: Partial<ZipEntryInfo> = {}): ZipEntryInfo => ({
  path,
  name: path,
  dir: path.endsWith('/'),
  size,
  packed: Math.ceil(size / 2),
  encrypted: false,
  method: 8,
  mtime: null,
  offset: 0,
  rawName: new Uint8Array(0),
  utf8: true,
  ...more,
});

it('searches closed folders beyond the display cap and pages only through previews', () => {
  const tree = buildZipTree([...Array.from({ length: 2050 }, (_, i) => entry(i + '.txt')), entry('Б/Я.md'), entry('Б/x.bin')]);
  const result = zipListing(tree, new Set(), 'б/', 'name', false);
  expect(result.rows.map((n) => n.path)).toEqual(['Б/x.bin', 'Б/Я.md']);
  expect(result.files.map((n) => n.path)).toEqual(['Б/Я.md']);
  expect(zipListing(tree, new Set(), '2049', 'name', true).rows[0].name).toBe('2049.txt');
});

describe('дерево архива', () => {
  const entries = [
    entry('отчёт/README.md', 26),
    entry('отчёт/данные/замеры.csv', 8),
    entry('отчёт/картинки/график.png', 1698),
    entry('отчёт/скрипт.py', 12),
    entry('корень.txt', 5),
  ];

  it('папки из путей, папки сначала, сортировка как у человека', () => {
    const root = buildZipTree([...entries, entry('отчёт/файл 10.txt'), entry('отчёт/файл 2.txt')]);
    expect(root.files).toBe(7);
    expect(root.children.map((c) => c.name)).toEqual(['отчёт', 'корень.txt']);
    const rep = root.children[0];
    expect(rep.kind).toBe('dir');
    if (rep.kind !== 'dir') return;
    expect(rep.children.map((c) => c.name)).toEqual(['данные', 'картинки', 'README.md', 'скрипт.py', 'файл 2.txt', 'файл 10.txt']);
    expect(rep.size).toBe(26 + 8 + 1698 + 12 + 20);
    expect(rep.depth).toBe(0);
  });

  it('пустые части пути и точки не дают пустых папок; запись папки даёт дату', () => {
    const root = buildZipTree([entry('/a//b/./c.txt'), entry('a/', 0, { mtime: 5 }), entry('/')]);
    expect(root.children.map((c) => c.name)).toEqual(['a']);
    const a = root.children[0];
    expect(a.kind === 'dir' && a.entry?.mtime).toBe(5);
    expect(visibleRows(root, new Set(['a', 'a/b'])).rows.map((r) => r.path)).toEqual(['a', 'a/b', 'a/b/c.txt']);
  });

  it('видимые строки: закрытая папка прячет содержимое; предел строк', () => {
    const root = buildZipTree(entries);
    expect(visibleRows(root, new Set()).rows.map((r) => r.name)).toEqual(['отчёт', 'корень.txt']);
    const open = initialOpen(root);
    expect(open.has('отчёт/данные')).toBe(true);
    const all = visibleRows(root, open);
    expect(all.rows.length).toBe(8);
    const cut = visibleRows(root, open, 3);
    expect(cut.rows.length).toBe(3);
    expect(cut.more).toBe(5);
  });

  it('большой архив: открыта только цепочка одиноких верхних папок', () => {
    const many = Array.from({ length: 300 }, (_, i) => entry(`проект/src/f${i}.ts`));
    const root = buildZipTree(many);
    expect([...initialOpen(root)]).toEqual(['проект', 'проект/src']);
  });

  it('пустой архив — пустое дерево', () => {
    const root = buildZipTree([]);
    expect(root.files).toBe(0);
    expect(visibleRows(root, new Set()).rows).toEqual([]);
    expect(zipSummary(root, [])).toBe('0 файлов · 0 Б');
  });
});

describe('слова списка', () => {
  it('файлы по-русски', () => {
    expect([1, 2, 5, 11, 12, 14, 21, 22, 25, 101, 111].map(filesWord)).toEqual([
      '1 файл',
      '2 файла',
      '5 файлов',
      '11 файлов',
      '12 файлов',
      '14 файлов',
      '21 файл',
      '22 файла',
      '25 файлов',
      '101 файл',
      '111 файлов',
    ]);
  });

  it('размеры', () => {
    expect(bytesWord(0)).toBe('0 Б');
    expect(bytesWord(1023)).toBe('1023 Б');
    expect(bytesWord(1100)).toBe('1 КБ');
    expect(bytesWord(3.4 * 1024 * 1024)).toBe('3,4 МБ');
    expect(bytesWord(2 * 1024 * 1024)).toBe('2 МБ');
  });

  it('сводка с паролем', () => {
    const e = [entry('a.txt', 2048, { encrypted: true }), entry('b.txt', 1024)];
    expect(zipSummary(buildZipTree(e), e)).toBe('2 файла · 3 КБ · 1 под паролем');
    const all = [entry('a.txt', 10, { encrypted: true })];
    expect(zipSummary(buildZipTree(all), all)).toBe('1 файл · 10 Б · все под паролем');
  });

  it('дата', () => {
    expect(zipDate(new Date(2026, 11, 9, 7, 5).getTime())).toBe('09.12.2026 07:05');
    expect(zipDate(null)).toBe('');
  });
});

describe('файл внутри архива', () => {
  it('что показывается прямо тут', () => {
    expect(innerView(entry('a/график.PNG'))).toBe('image');
    expect(innerView(entry('схема.svg'))).toBe('image');
    expect(innerView(entry('скрипт.py'))).toBe('text');
    expect(innerView(entry('Dockerfile'))).toBe('text');
    expect(innerView(entry('отчёт.pdf'))).toBe('pdf');
    expect(innerView(entry('итоги.docx'))).toBe('docx');
    expect(innerView(entry('слайды.pptx'))).toBe('pptx');
    expect(innerView(entry('заметка.MD'))).toBe('text');
    expect(innerView(entry('отчёт.HTM'))).toBe('html');
    expect(innerView(entry('a.tsv'))).toBe('sheet');
    expect(innerView(entry('v.webm'))).toBe('video');
    expect(innerView(entry('a.ogg'))).toBe('audio');
    expect(innerView(entry('программа.exe'))).toBe('none');
    expect(innerView(entry('вложенный.zip'))).toBe('none');
  });

  it('защита: пароль, чужое сжатие, слишком большой распакованный размер', () => {
    expect(cannotOpen(entry('a', 10))).toBeNull();
    expect(cannotOpen(entry('a', 10, { encrypted: true }))).toMatch(/паролем/);
    expect(cannotOpen(entry('a', 10, { method: 12 }))).toMatch(/сжат/);
    expect(cannotOpen(entry('a', ZIP_OPEN_BYTES + 1))).toMatch(/больше 20 МБ/);
    expect(cannotOpen(entry('a', ZIP_OPEN_BYTES))).toBeNull();
  });
});
