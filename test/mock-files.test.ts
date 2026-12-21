import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

const sample = (name: string) => new URL('../ui/mock/files/' + name, import.meta.url);

describe('демонстрационные документы доски', () => {
  it.each([
    ['Итоги квартала.docx', 'word/document.xml'],
    ['Кэш — итоги.pptx', 'ppt/presentation.xml'],
    ['Замеры кэша.xlsx', 'xl/workbook.xml'],
    ['Архив отчёта.zip', 'отчёт/данные/замеры.csv'],
  ])('%s — только содержимое примера, без авторов, миниатюр и внешних связей', async (file, part) => {
    const zip = await JSZip.loadAsync(readFileSync(sample(file)), { checkCRC32: true });
    expect(zip.file(part)).toBeTruthy();
    for (const entry of Object.values(zip.files)) {
      expect(entry.name).not.toMatch(/^(?:docProps|customXml)\//i);
      expect(entry.date.toISOString()).toBe('2000-01-01T00:00:00.000Z');
      if (entry.name.endsWith('.png')) {
        const image = await entry.async('nodebuffer');
        const chunks: string[] = [];
        for (let i = 8; i < image.length; i += 12 + image.readUInt32BE(i)) {
          chunks.push(image.toString('ascii', i + 4, i + 8));
        }
        // The generated chart needs neither text chunks nor an EXIF block.
        expect(chunks.join(' ')).toMatch(/^IHDR (?:IDAT )+IEND$/);
        continue;
      }
      const body = await entry.async('string');
      expect(body).not.toMatch(/(?:docProps|customXml)\/|TargetMode="External"|<dc:creator|lastModifiedBy|[A-Z]:[\\/](?!\/)/i);
    }
  });

  it('пять страниц PDF без свойств автора, указатели ведут к объектам', () => {
    const data = readFileSync(sample('Отчёт кэша.pdf'), 'latin1');
    expect(data).not.toMatch(/\/(?:Info|Author|Metadata|CreationDate)\b/);
    expect(data.match(/\/Type \/Page\b/g)).toHaveLength(5);
    const offset = Number(/startxref\s+(\d+)/.exec(data)?.[1]);
    expect(data.slice(offset)).toMatch(/^xref\n0 14\n/);
    const refs = [...data.slice(offset).matchAll(/^(\d{10}) 00000 n/gm)];
    expect(refs).toHaveLength(13);
    refs.forEach(([, at], i) => expect(data.startsWith(`${i + 1} 0 obj\n`, Number(at))).toBe(true));
  });

  it('в SQLite только учебные клиенты, есть несколько страниц заказов', () => {
    const db = new DatabaseSync(fileURLToPath(sample('магазин.db')), { readOnly: true });
    try {
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(db.prepare('SELECT name, city FROM clients ORDER BY id').all()).toEqual(
        [1, 2, 3].map((id) => ({ name: `Клиент ${id}`, city: `Город ${id}` })),
      );
      expect(db.prepare('SELECT count(*) AS n FROM orders JOIN clients ON client = name').get()).toEqual({ n: 1234 });
    } finally {
      db.close();
    }
  });
});
