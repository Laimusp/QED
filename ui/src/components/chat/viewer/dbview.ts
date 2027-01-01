/** The words of the base viewer (T-309, DbStage.tsx): numbers and pages of rows as Russian writes them. */
import type { ChatFileDbResponse } from '@shared/api';

/** «1 234 567»: groups of a thousand by a thin space, as Russian writes them. */
export function groupNumber(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** The words of a page: «Строки 501–1 000 из 1 234»; a query — «12 строк» or «первые 2 000 строк». */
export function pageWords(d: Pick<ChatFileDbResponse, 'offset' | 'total' | 'rows' | 'table'>, cap: number): string {
  const n = d.rows.length;
  if (d.table === null) {
    if (d.total !== null && d.total > n) return `первые ${groupNumber(n)} строк из ${d.total > cap ? `больше ${groupNumber(cap)}` : groupNumber(d.total)}`;
    return `${groupNumber(n)} ${plural(n, 'строка', 'строки', 'строк')}`;
  }
  if (n === 0) return d.total === 0 ? 'В таблице нет строк' : 'Строк здесь больше нет';
  const range = `${groupNumber(d.offset + 1)}–${groupNumber(d.offset + n)}`;
  return d.total === null ? `Строки ${range}` : `Строки ${range} из ${groupNumber(d.total)}`;
}

export function dbPreview(value: string) {
  if (/^\s*[[{]/.test(value)) {
    try {
      const obj = JSON.parse(value);
      const n = Object.keys(obj).length;
      return Array.isArray(obj) ? `[ ${n} ${plural(n, 'элемент', 'элемента', 'элементов')} ]` : `{ ${n} ${plural(n, 'поле', 'поля', 'полей')} }`;
    } catch {
      /* truncated or ordinary text */
    }
  }
  return null;
}

type Row = ChatFileDbResponse['rows'][number];

export function dbLine(row: Row, sep = '\t') {
  return row
    .map((v) => {
      const s = String(v ?? '');
      return s.includes(sep) || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    })
    .join(sep);
}

export function dbRecord(columns: string[], row: Row) {
  const keys = new Set<string>();
  return Object.fromEntries(
    columns.map((name, i) => {
      let key = name;
      for (let j = 2; keys.has(key); j++) key = name + '_' + j;
      keys.add(key);
      return [key, row[i]];
    }),
  );
}

export function dbMatches(row: Row, text: string) {
  const q = text.toLowerCase();
  return row.some((v) =>
    String(v ?? 'NULL')
      .toLowerCase()
      .includes(q),
  );
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
