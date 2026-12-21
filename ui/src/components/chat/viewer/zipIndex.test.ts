import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { crc32, decodeName, dosTime, pickNameEncoding, readZipIndex, russianScore, ZipError } from './zipIndex';

/** One stored file of a hand-made archive: its name's raw bytes, its content, flags and extra fields of its own. */
interface RawFile {
  name: Uint8Array;
  data: Uint8Array;
  flags?: number;
  extra?: Uint8Array;
  date?: number;
  time?: number;
}

/** A ZIP of stored files, written byte by byte (no UTF-8 flag unless asked): what an old Windows archiver makes. */
function makeZip(files: RawFile[], prefix = new Uint8Array(0)): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  // offsets count from the start of the archive itself (an archiver glued after an .exe does not move them)
  let offset = 0;
  for (const f of files) {
    const extra = f.extra ?? new Uint8Array(0);
    const crc = crc32(f.data);
    const lh = new Uint8Array(30 + f.name.length + extra.length + f.data.length);
    const l = new DataView(lh.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, f.flags ?? 0, true);
    l.setUint16(8, 0, true);
    l.setUint16(10, f.time ?? 0, true);
    l.setUint16(12, f.date ?? 0, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, f.data.length, true);
    l.setUint32(22, f.data.length, true);
    l.setUint16(26, f.name.length, true);
    l.setUint16(28, extra.length, true);
    lh.set(f.name, 30);
    lh.set(extra, 30 + f.name.length);
    lh.set(f.data, 30 + f.name.length + extra.length);
    const ch = new Uint8Array(46 + f.name.length + extra.length);
    const c = new DataView(ch.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, f.flags ?? 0, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, f.time ?? 0, true);
    c.setUint16(14, f.date ?? 0, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, f.data.length, true);
    c.setUint32(24, f.data.length, true);
    c.setUint16(28, f.name.length, true);
    c.setUint16(30, extra.length, true);
    c.setUint32(42, offset, true);
    ch.set(f.name, 46);
    ch.set(extra, 46 + f.name.length);
    locals.push(lh);
    centrals.push(ch);
    offset += lh.length;
  }
  const cdSize = centrals.reduce((s, x) => s + x.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true);
  e.setUint32(16, offset, true);
  const all = [prefix, ...locals, ...centrals, end];
  const out = new Uint8Array(all.reduce((s, x) => s + x.length, 0));
  let p = 0;
  for (const x of all) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

const cp866 = (s: string): Uint8Array =>
  Uint8Array.from(
    [...s].map((ch) => {
      const c = ch.codePointAt(0) as number;
      if (c < 0x80) return c;
      if (c >= 0x410 && c <= 0x42f) return 0x80 + (c - 0x410);
      if (c >= 0x430 && c <= 0x43f) return 0xa0 + (c - 0x430);
      if (c >= 0x440 && c <= 0x44f) return 0xe0 + (c - 0x440);
      if (c === 0x451) return 0xf1;
      if (c === 0x401) return 0xf0;
      throw new Error(`no cp866 for ${ch}`);
    }),
  );
const cp1251 = (s: string): Uint8Array =>
  Uint8Array.from(
    [...s].map((ch) => {
      const c = ch.codePointAt(0) as number;
      if (c < 0x80) return c;
      if (c >= 0x410 && c <= 0x44f) return 0xc0 + (c - 0x410);
      if (c === 0x451) return 0xb8;
      if (c === 0x401) return 0xa8;
      throw new Error(`no cp1251 for ${ch}`);
    }),
  );
const bytes = (s: string) => new TextEncoder().encode(s);

describe('оглавление ZIP', () => {
  it('JSZip: имена в UTF-8, размеры, папки, сжатие', async () => {
    const z = new JSZip();
    z.file('отчёт/README.md', '# Итоги\n'.repeat(200));
    z.file('отчёт/данные/замеры.csv', 'a;b\n1;2\n');
    z.folder('пустая');
    const buf = await z.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const { entries } = readZipIndex(buf);
    const files = entries.filter((e) => !e.dir);
    expect(files.map((e) => e.path).sort()).toEqual(['отчёт/README.md', 'отчёт/данные/замеры.csv']);
    const readme = files.find((e) => e.path.endsWith('README.md'));
    expect(readme?.size).toBe('# Итоги\n'.repeat(200).length + 'Итоги'.length * 200); // Cyrillic letters are 2 bytes in UTF-8
    expect(readme?.packed).toBeLessThan(readme?.size ?? 0);
    expect(readme?.method).toBe(8);
    expect(readme?.utf8).toBe(true);
    expect(entries.some((e) => e.dir && e.path === 'пустая/')).toBe(true);
  });

  it('cp866 (Проводник русской Windows) без флага UTF-8 — читается как русский', () => {
    const buf = makeZip([
      { name: cp866('Отчёт за квартал.docx'), data: bytes('x') },
      { name: cp866('сводка\\итоги.txt'), data: bytes('yy') },
    ]);
    const idx = readZipIndex(buf);
    expect(idx.encoding).toBe('ibm866');
    expect(idx.entries.map((e) => e.path)).toEqual(['Отчёт за квартал.docx', 'сводка/итоги.txt']);
    // the name as decoded keeps its backslash: JSZip keys the file by it
    expect(idx.entries[1].name).toBe('сводка\\итоги.txt');
  });

  it('Windows-1251 без флага — тоже русский', () => {
    const idx = readZipIndex(
      makeZip([
        { name: cp1251('отчёт.txt'), data: bytes('x') },
        { name: cp1251('Итоги года.xlsx'), data: bytes('x') },
      ]),
    );
    expect(idx.encoding).toBe('windows-1251');
    expect(idx.entries.map((e) => e.path)).toEqual(['отчёт.txt', 'Итоги года.xlsx']);
  });

  it('UTF-8 без флага (архиватор забыл сказать) — UTF-8', () => {
    const idx = readZipIndex(makeZip([{ name: bytes('заметки.md'), data: bytes('x') }]));
    expect(idx.encoding).toBe('utf-8');
    expect(idx.entries[0].path).toBe('заметки.md');
  });

  it('имя UTF-8 из доп. поля 0x7075 берётся, только если CRC совпал со старым именем', () => {
    const raw = cp866('файл.txt');
    const good = bytes('файл-юникод.txt');
    const field = (crc: number) => {
      const b = new Uint8Array(4 + 5 + good.length);
      const v = new DataView(b.buffer);
      v.setUint16(0, 0x7075, true);
      v.setUint16(2, 5 + good.length, true);
      b[4] = 1;
      v.setUint32(5, crc, true);
      b.set(good, 9);
      return b;
    };
    const ok = readZipIndex(makeZip([{ name: raw, data: bytes('x'), extra: field(crc32(raw)) }]));
    expect(ok.entries[0].path).toBe('файл-юникод.txt');
    expect(ok.entries[0].utf8).toBe(true);
    const stale = readZipIndex(makeZip([{ name: raw, data: bytes('x'), extra: field(crc32(raw) ^ 1) }]));
    expect(stale.entries[0].path).toBe('файл.txt');
  });

  it('под паролем: флаг виден, список читается (JSZip такой архив не открывает)', async () => {
    const buf = makeZip([{ name: bytes('secret.txt'), data: bytes('xxxxxxxxxxxx'), flags: 1 }]);
    expect(readZipIndex(buf).entries[0].encrypted).toBe(true);
    await expect(JSZip.loadAsync(buf)).rejects.toThrow(/Encrypted/);
  });

  it('архив, приклеенный к началу файла (самораспаковка), читается', () => {
    const buf = makeZip([{ name: bytes('a.txt'), data: bytes('hello') }], new Uint8Array(1000).fill(7));
    const idx = readZipIndex(buf);
    expect(idx.entries[0].path).toBe('a.txt');
    expect(idx.entries[0].offset).toBe(1000);
  });

  it('дата MS-DOS: настенные часы архиватора', () => {
    const date = ((2026 - 1980) << 9) | (12 << 5) | 9;
    const time = (14 << 11) | (5 << 5) | 10;
    const d = new Date(dosTime(date, time) as number);
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]).toEqual([2026, 12, 9, 14, 5, 20]);
    expect(dosTime(0, 0)).toBeNull();
    const idx = readZipIndex(makeZip([{ name: bytes('a'), data: bytes('a'), date, time }]));
    expect(new Date(idx.entries[0].mtime as number).getDate()).toBe(9);
  });

  it('не архив и битый архив — понятная ошибка, без падения', () => {
    expect(() => readZipIndex(bytes('просто текст'))).toThrow(ZipError);
    try {
      readZipIndex(bytes('просто текст'));
    } catch (e) {
      expect((e as ZipError).kind).toBe('not-zip');
    }
    const buf = makeZip([{ name: bytes('a.txt'), data: bytes('hello') }]);
    const cut = buf.slice(0, buf.length - 10);
    expect(() => readZipIndex(cut)).toThrow(ZipError);
    expect(() => readZipIndex(new Uint8Array(0))).toThrow(ZipError);
    // a directory that points past the file
    const bad = buf.slice();
    new DataView(bad.buffer).setUint32(bad.length - 6, 999999, true);
    expect(() => readZipIndex(bad)).toThrow(ZipError);
  });
});

describe('кодировка имён', () => {
  it('русский текст в верной кодировке набирает больше очков', () => {
    const b = cp866('отчёт');
    expect(russianScore(new TextDecoder('ibm866').decode(b))).toBeGreaterThan(russianScore(new TextDecoder('windows-1251').decode(b)));
    const w = cp1251('отчёт');
    expect(russianScore(new TextDecoder('windows-1251').decode(w))).toBeGreaterThan(russianScore(new TextDecoder('ibm866').decode(w)));
  });

  it('только латиница — cp866 по умолчанию, имена те же', () => {
    expect(pickNameEncoding([bytes('readme.txt')])).toBe('ibm866');
    expect(decodeName(bytes('readme.txt'), 'ibm866')).toBe('readme.txt');
  });

  it('заглавные имена тоже различаются', () => {
    expect(pickNameEncoding([cp866('ОТЧЁТ.TXT'), cp866('СВОДКА.DOC')])).toBe('ibm866');
    expect(pickNameEncoding([cp1251('ОТЧЁТ.TXT'), cp1251('СВОДКА.DOC')])).toBe('windows-1251');
  });

  it('JSZip с тем же декодером даёт те же имена (по ним достаётся файл)', async () => {
    const buf = makeZip([{ name: cp866('папка\\файл.txt'), data: bytes('содержимое') }]);
    const idx = readZipIndex(buf);
    const z = await JSZip.loadAsync(buf, {
      decodeFileName: (b) => decodeName(b instanceof Uint8Array ? b : Uint8Array.from(b as unknown as number[]), idx.encoding),
    });
    const f = z.file(idx.entries[0].name);
    expect(f).not.toBeNull();
    expect(await f?.async('string')).toBe('содержимое');
  });
});
