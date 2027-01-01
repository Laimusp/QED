import { inlineText, parseNote, type Block } from '../../../lib/markdown';
import type { Run } from '../highlight';

export function noteOutline(source: string) {
  const blocks = parseNote(source);
  const anchors = new Map<Block, string>();
  const used = new Set<string>();
  const items: { id: string; title: string; line: number; level: number }[] = [];
  for (const b of blocks) {
    if (b.t !== 'h') continue;
    const title = inlineText(b.inline);
    const slug =
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .trim()
        .replace(/\s+/g, '-') || 'раздел';
    let id = slug;
    for (let n = 1; used.has(id); n++) id = slug + '-' + n;
    used.add(id);
    anchors.set(b, id);
    items.push({ id, title, line: b.srcLine!, level: b.level });
  }
  return { blocks, anchors, items };
}

export function toggleNote(source: string, index: number) {
  const lines = source.split('\n');
  if (lines[index] !== undefined)
    lines[index] = lines[index].replace(/^([\s>]*[-+*]\s+\[)([ xX])\]/, (_, before, mark) => before + (mark === ' ' ? 'x' : ' ') + ']');
  return lines.join('\n');
}

export function editKey(value: string, a: number, b: number, key: string, shift: boolean) {
  const start = value.slice(0, a).lastIndexOf('\n') + 1;
  const indent = /^[ \t]*/.exec(value.slice(start, a))![0];
  if (key === 'Enter' || (!shift && a === b)) {
    const insert = key === 'Enter' ? '\n' + indent : '\t';
    return { text: value.slice(0, a) + insert + value.slice(b), start: a + insert.length, end: a + insert.length };
  }
  const end = value.indexOf('\n', b > a ? b - 1 : b);
  const old = value.slice(start, end < 0 ? undefined : end);
  const next = shift ? old.replace(/^(?:\t| {1,4})/gm, '') : old.replace(/^/gm, '\t');
  const first = next.split('\n', 1)[0].length - old.split('\n', 1)[0].length;
  return {
    text: value.slice(0, start) + next + value.slice(start + old.length),
    start: Math.max(start, a + first),
    end: Math.max(start, b + next.length - old.length),
  };
}

export type TextRow = { value: string; line: number; path?: string; branch?: boolean };

/** Validate with the native parser, but render the original tokens. Reserializing
 * JS objects would round long IDs, reorder integer keys and lose duplicate fields. */
export function jsonRows(source: string, stream: boolean, folded: ReadonlySet<string>): TextRow[] | null {
  const rows: TextRow[] = [];
  const render = (text: string, root: string) => {
    JSON.parse(text);
    const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
    const take = () => tokens.exec(text)![0];
    let token = take();
    const visit = (path: string, depth: number, key: string, hide: boolean) => {
      if (rows.length >= 100000 || depth > 100) throw Error();
      const prefix = '  '.repeat(depth);
      const add = (value: string, branch = false) => {
        if (!hide) rows.push({ value: prefix + value, line: rows.length + 1, path, branch });
      };
      const first = token;
      token = tokens.exec(text)?.[0] ?? '';
      if (first !== '[' && first !== '{') {
        add(key + first + (token === ',' ? ',' : ''));
        return;
      }
      const array = first === '[';
      const end = array ? ']' : '}';
      const collapse = folded.has(path);
      let count = 0;
      if (token !== end && !collapse) add(key + first, true);
      while (token !== end) {
        let field = '';
        let child = path + '[' + count + ']';
        if (!array) {
          field = token + ': ';
          const name: string = JSON.parse(token);
          child = /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name) ? (path ? path + '.' : '') + name : path + '[' + token + ']';
          take(); // colon
          token = take();
        }
        visit(child, depth + 1, field, hide || collapse);
        count++;
        if (token === ',') token = take();
      }
      token = tokens.exec(text)?.[0] ?? '';
      const opening = !count ? key + first : collapse ? key + first + '… ' + count + ' ' : '';
      add(opening + end + (token === ',' ? ',' : ''), collapse && count > 0);
    };
    visit(root, 0, '', false);
  };
  try {
    if (stream)
      source.split('\n').forEach((line, i) => {
        if (line.trim()) render(line, '[' + i + ']');
      });
    else render(source, '');
    return rows;
  } catch {
    return null;
  }
}

export function lineRuns(runs: Run[]) {
  const rows: Run[][] = [[]];
  for (const run of runs) {
    run.s.split('\n').forEach((s, i) => {
      if (i) rows.push([]);
      if (s) rows[rows.length - 1].push({ s, t: run.t });
    });
  }
  return rows;
}

export function textHits(rows: TextRow[], needle: string) {
  const hits: { row: number; at: number }[] = [];
  if (needle) {
    const re = new RegExp(needle.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&'), 'gi');
    for (let row = 0; row < rows.length; row++) {
      for (const match of rows[row].value.matchAll(re)) hits.push({ row, at: match.index });
    }
  }
  return hits;
}
