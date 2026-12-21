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

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
