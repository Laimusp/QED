/**
 * A file edit as lines «было / стало» (ui/design/chat.md): Edit gives the text it replaced and the text it put, not a
 * patch — the lines both share stay plain, the rest are marked. Longest common subsequence of lines; a long run of
 * unchanged lines folds to «N строк без изменений».
 */

export type DiffLine = { op: ' ' | '-' | '+'; text: string };
export type DiffRow = DiffLine | { op: '…'; count: number };

/** Above this many cells (lines × lines) the edit is shown as «all removed, all added» — no quadratic work. */
const MAX_CELLS = 250_000;

const split = (s: string): string[] => (s === '' ? [] : s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n'));

export function lineDiff(removed: string, added: string): DiffLine[] {
  const a = split(removed);
  const b = split(added);
  // the common head and tail first: an edit usually changes the middle
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const mid: DiffLine[] = [];
  if (am.length * bm.length > MAX_CELLS) {
    for (const t of am) mid.push({ op: '-', text: t });
    for (const t of bm) mid.push({ op: '+', text: t });
  } else {
    // lcs[i][j] — the longest common run of am[i..] and bm[j..]
    const n = am.length;
    const m = bm.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = am[i] === bm[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        mid.push({ op: ' ', text: am[i] });
        i++;
        j++;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) mid.push({ op: '-', text: am[i++] });
      else mid.push({ op: '+', text: bm[j++] });
    }
    while (i < n) mid.push({ op: '-', text: am[i++] });
    while (j < m) mid.push({ op: '+', text: bm[j++] });
  }
  return [...a.slice(0, head).map((text): DiffLine => ({ op: ' ', text })), ...mid, ...a.slice(a.length - tail).map((text): DiffLine => ({ op: ' ', text }))];
}

export function diffStat(lines: readonly DiffLine[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.op === '+') add++;
    else if (l.op === '-') del++;
  }
  return { add, del };
}

/** Unchanged runs longer than 2 × `keep` + 1 keep `keep` lines at each edge and fold the middle. */
export function foldUnchanged(lines: readonly DiffLine[], keep = 3): DiffRow[] {
  const out: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].op !== ' ') {
      out.push(lines[i++]);
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j].op === ' ') j++;
    const run = lines.slice(i, j);
    const first = i === 0;
    const last = j === lines.length;
    const lead = first ? 0 : keep;
    const trail = last ? 0 : keep;
    if (run.length > lead + trail + 1) {
      out.push(...run.slice(0, lead), { op: '…', count: run.length - lead - trail }, ...run.slice(run.length - trail));
    } else out.push(...run);
    i = j;
  }
  return out;
}
