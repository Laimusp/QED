/** Inspect each edit made while resolving a merge in the coordinates of git's own remerge.
 * Diff3 supplies the (possibly virtual) common base and both parents in each conflict block.
 * Outside the markers, the same tree already contains both sides' clean edits. */
import { createHash } from 'node:crypto';
import { git, gitOk } from '../shared/git.js';

export interface ResolutionCase {
  key: string;
  file: string;
  parents: string[];
  base: string[];
  ours: string[];
  theirs: string[];
  /** Half-open coordinates in the exact proposed result, for showing and testing this replacement. */
  start: number;
  result: string[];
  lines: string[];
  structural?: boolean;
}

interface Span { start: number; end: number }
interface Edit extends Span { count: number }
interface Block extends Span { base: string[]; ours: string[]; theirs: string[] }

/** Git's object identity includes type and mode (missing, empty blob and gitlink are distinct). */
function entriesMap(top: string, rev: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!files.length) return out;
  const raw = gitOk(['ls-tree', '-z', rev, '--', ...files.map((f) => `:(literal)${f}`)], top);
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab > 0) out.set(rec.slice(tab + 1), rec.slice(0, tab));
  }
  return out;
}

function splitBlobLines(text: string): string[] {
  // Keep the terminator with the line: equality includes the final newline and indentation.
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Reads blob lines directly by OID parsed from an `ls-tree` entry (`<mode> blob <oid>`), avoiding a second `ls-tree`. */
function blobLinesByEntry(top: string, entryStr: string, file: string): string[] {
  if (!entryStr) return [];
  const oid = entryStr.split(' ')[2];
  if (!oid) return [];
  const blob = git(['cat-file', 'blob', oid], top);
  if (blob.code !== 0) throw new Error(blob.stderr || `не прочитан ${file}`);
  return splitBlobLines(blob.stdout);
}

export function blobLines(top: string, rev: string, file: string): string[] {
  const r = git(['ls-tree', '-z', rev, '--', `:(literal)${file}`], top);
  if (r.code !== 0) throw new Error(r.stderr);
  if (!r.stdout) return [];
  const blob = git(['cat-file', 'blob', `${rev}:${file}`], top);
  if (blob.code !== 0) throw new Error(blob.stderr || `не прочитан ${file}`);
  return splitBlobLines(blob.stdout);
}

function edits(top: string, a: string, b: string, file: string): Edit[] {
  const diff = gitOk(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-indent-heuristic', '-U0', a, b, '--', `:(literal)${file}`], top);
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
    const n = Number(m[2] ?? 1);
    const start = Number(m[1]) - (n ? 1 : 0);
    return { start, end: start + n, count: Number(m[4] ?? 1) };
  });
}

function blocks(lines: string[], p1: string, p2: string): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(<{7,}) (.*)$/.exec(lines[i].trimEnd());
    if (!open || open[2] !== p1) continue;
    const size = open[1].length;
    const start = i++;
    const ours: string[] = [], base: string[] = [], theirs: string[] = [];
    let part = ours;
    for (; i < lines.length; i++) {
      const s = lines[i].trimEnd();
      if (s.startsWith('|'.repeat(size) + ' ')) part = base;
      else if (s === '='.repeat(size)) part = theirs;
      else if (s === '>'.repeat(size) + ' ' + p2) break;
      else part.push(lines[i]);
    }
    if (i === lines.length || part !== theirs) throw new Error('git вернул неполный участок конфликта');
    out.push({ start, end: i + 1, ours, base, theirs });
  }
  return out;
}

/** The interval bounded by the same unchanged lines in another version. A hunk straddling a bound is included whole. */
function mapped(span: Span, changes: Edit[]): Span {
  let before = 0, through = 0;
  for (const e of changes) {
    const delta = e.count - (e.end - e.start);
    if (e.end <= span.start && e.start < span.start) before += delta;
    else if (e.start < span.start) before += e.start - span.start;
    if (e.start < span.end || (e.start === e.end && e.start === span.end)) through += delta + Math.max(0, e.end - span.end);
  }
  return { start: span.start + before, end: span.end + through };
}

const join = (s: string[]) => s.join('');
const tokens = (s: string) => s.match(/[\p{L}\p{N}_$]+|\s+|[^\s]/gu) ?? [];

/** Exact composition of two disjoint edits in the base (e.g. renaming a call and adding its argument).
 * Punctuation, whitespace, order and repeated tokens all participate. */
function singleEdit(base: string[], side: string[]) {
  let start = 0, suffix = 0;
  while (start < base.length && start < side.length && base[start] === side[start]) start++;
  while (suffix < base.length - start && suffix < side.length - start && base[base.length - 1 - suffix] === side[side.length - 1 - suffix]) suffix++;
  return { start, end: base.length - suffix, put: side.slice(start, side.length - suffix) };
}

/** Bindings identify a named import by its source, exported name and local alias, or a class field by
 * its complete declaration. Additional declarations from a later main commit can coexist at this site. */
function declarations(rows: string[]): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const raw of rows) {
    const line = raw.trim();
    if (!line || /^\/\*\*.*\*\/$/.test(line)) continue;
    const imports = /^import (type )?\{([^{}]+)\} from (['"])([^'"]+)\3;$/.exec(line);
    if (imports) {
      for (const spec of imports[2].split(',')) {
        const m = /^(type )?([\w$]+)(?: as ([\w$]+))?$/.exec(spec.trim());
        if (!m || out.has(m[3] || m[2])) return null;
        out.set(m[3] || m[2], JSON.stringify([imports[4], m[2], !!(imports[1] || m[1])]));
      }
    } else {
      const field = /^(?:(?:private|protected|public) (?:readonly )?|const )([\w$]+)\s*[:=][^{};]*;$/.exec(line);
      if (!field || out.has(field[1])) return null;
      const init = line.indexOf('=');
      if (init >= 0 && !/^(?:true|false|null|undefined|-?\d+(?:\.\d+)?|'[^'\\]*'|"[^"\\]*");$/.test(line.slice(init + 1).trim())) return null;
      out.set(field[1], line);
    }
  }
  return out;
}

function combinedDeclarations(w: Pick<Block, 'base' | 'ours' | 'theirs'>, result: string[]): boolean {
  const [base, a, b, actual] = [w.base, w.ours, w.theirs, result].map(declarations);
  if (!base || !a || !b || !actual || (!a.size && !b.size)) return false;
  for (const key of new Set([...base.keys(), ...a.keys(), ...b.keys()])) {
    const old = base.get(key), left = a.get(key), right = b.get(key);
    if (left !== right && left !== old && right !== old) return false;
    if (actual.get(key) !== (left === old ? right : left)) return false;
  }
  return true;
}

function mechanical(file: string, w: Pick<Block, 'base' | 'ours' | 'theirs'>, result: string[]): boolean {
  const [base, a, b, actual] = [w.base, w.ours, w.theirs, result].map(join);
  if (combinedDeclarations(w, result)) return true;
  if (a === b || b === base) return a === actual;
  if (a === base) return b === actual;
  if (a && b && (a + b === actual || b + a === actual)) {
    // Appending two assignments to the same variable keeps both lines but overwrites the first value.
    const prose = /\.(?:txt|md|rst)$/i.test(file) && /^[\p{L}\p{N}\s.,!?-]+$/u.test(actual);
    // Two standalone identifier reads also stay complete statements across the newline in JavaScript.
    const references = /\.[cm]?[jt]sx?$/i.test(file) && result.every((row) =>
      /^\s*[$A-Za-z_][\w$]*;?\s*$/.test(row) &&
      !/\b(?:as|async|await|break|case|catch|class|const|continue|debugger|declare|default|delete|do|else|enum|export|extends|finally|for|from|function|if|implements|import|in|instanceof|interface|let|module|namespace|new|of|return|static|super|switch|throw|try|type|typeof|using|var|void|while|with|yield)\b/.test(row));
    if (prose || references || declarations(result)?.size) return true;
  }
  const composes = (old: string[], left: string[], right: string[]) => {
    const [l, r] = [singleEdit(old, left), singleEdit(old, right)].sort((x, y) => x.start - y.start || x.end - y.end);
    if (l.end > r.start || (l.start === r.start && l.end === r.end)) return false;
    // A comment marker, scope or control-flow change can disable the other edit even at different offsets.
    const scope = /[{}`#]|\/\/|\/\*|\*\/|\b(?:if|else|for|while|return|throw|break|continue|try|catch|finally)\b/;
    if ([l, r].some((e) => scope.test(old.slice(e.start, e.end).join('')) || scope.test(e.put.join('')))) return false;
    return [...old.slice(0, l.start), ...l.put, ...old.slice(l.end, r.start), ...r.put, ...old.slice(r.end)].join('') === actual;
  };
  return composes(w.base, w.ours, w.theirs) || composes(tokens(base), tokens(a), tokens(b));
}

function regions(changes: Edit[], conflicts: Block[]): Span[] {
  const parts = [...conflicts, ...changes].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Span[] = [];
  for (const p of parts) {
    const last = out.at(-1);
    if (last && p.start <= last.end) last.end = Math.max(last.end, p.end);
    else out.push({ start: p.start, end: p.end });
  }
  return out;
}

function project(lines: string[], span: Span, conflicts: Block[], which: 'base' | 'ours' | 'theirs'): string[] {
  const out: string[] = [];
  let at = span.start;
  for (const b of conflicts) {
    if (b.start < span.start || b.end > span.end) continue;
    out.push(...lines.slice(at, b.start), ...b[which]);
    at = b.end;
  }
  return [...out, ...lines.slice(at, span.end)];
}

/** Rows missing at this site, with multiplicity. Excerpts explain the suspicion; they never authorize a merge. */
function examples(source: string[], result: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of result) left.set(line, (left.get(line) ?? 0) + 1);
  return source.filter((line) => {
    const count = left.get(line) ?? 0;
    if (!count) return !!line.trim();
    left.set(line, count - 1);
    return false;
  }).map((line) => line.trim());
}

export function resolutionCases(top: string, from: string, tip: string, final: string, skip: (file: string) => boolean): ResolutionCase[] {
  const out: ResolutionCase[] = [];
  const merges = gitOk(['rev-list', '--merges', `${from}..${tip}`], top);
  for (const row of merges.split('\n').filter(Boolean)) {
    // rev-list with a range can simplify parents; get the actual parents from the commit.
    const commit = row.split(' ')[0];
    const parents = gitOk(['show', '-s', '--format=%P', commit], top).split(' ');
    if (parents.length !== 2) throw new Error(`нужна проверка слияния ${commit.slice(0, 12)} с ${parents.length} родителями`);
    const [p1, p2] = parents;
    const auto = git(['-c', 'merge.conflictStyle=diff3', 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', p1, p2], top);
    if (auto.code !== 0 && auto.code !== 1) throw new Error(auto.stderr || 'git не смог восстановить слияние');
    const [tree, ...conflicted] = auto.stdout.split('\0');
    const files = [...new Set(conflicted.filter((p) => p && !skip(p)))];
    if (!files.length) continue;
    const revEntries = [p1, p2, tree, final].map((rev) => entriesMap(top, rev, files));
    for (const file of files) {
      const entries = revEntries.map((m) => m.get(file) ?? '');
      const regular = entries.every((e) => e.startsWith('100644 blob ') || e.startsWith('100755 blob '));
      const input = regular ? blobLinesByEntry(top, entries[2], file) : [];
      const fin = regular ? (entries[3] === entries[2] ? input : blobLinesByEntry(top, entries[3], file)) : [];
      const conflicts = regular && ![...input, ...fin].some((l) => /[\u0000\uFFFD]/u.test(l)) ? blocks(input, p1, p2) : [];
      if (!conflicts.length || entries[0].slice(0, 6) !== entries[1].slice(0, 6) || entries[3].slice(0, 6) !== entries[0].slice(0, 6)) {
        if (entries[0] === entries[1] && entries[0] === entries[3]) continue;
        const key = createHash('sha256').update(JSON.stringify([file, parents, entries])).digest('hex');
        const describe = (e: string) => [e || 'файл отсутствует'];
        out.push({ key, file, parents, structural: true, start: 0, base: describe(entries[2]), ours: describe(entries[0]), theirs: describe(entries[1]),
          result: describe(entries[3]), lines: ['стороны различаются содержимым, путём или правами файла'] });
        continue;
      }
      const diff = edits(top, tree, commit, file);
      const lastDiff = edits(top, tree, final, file);
      // A cleanly merged line can come from just one parent. Compare it to the clean integration,
      // and show the actual two source ranges in the receipt when the resolution replaced it.
      let sides: Array<{ rows: string[]; changes: Edit[] }> | undefined;
      for (const range of regions(diff, conflicts)) {
        const base = project(input, range, conflicts, 'base');
        let ours = project(input, range, conflicts, 'ours');
        let theirs = project(input, range, conflicts, 'theirs');
        const now = mapped(range, lastDiff);
        const result = fin.slice(now.start, now.end);
        if (mechanical(file, { base, ours, theirs }, result)) continue;
        if (!conflicts.some((b) => b.start < range.end && b.end > range.start)) {
          sides ??= parents.map((p, idx) => ({ rows: blobLinesByEntry(top, entries[idx], file), changes: edits(top, tree, p, file) }));
          [ours, theirs] = sides.map(({ rows, changes }) => {
            const source = mapped(range, changes);
            return rows.slice(source.start, source.end);
          });
        }
        const key = createHash('sha256').update(JSON.stringify([file, parents, range, base, ours, theirs, result,
          fin.slice(Math.max(0, now.start - 2), now.start), fin.slice(now.end, now.end + 2)])).digest('hex');
        const lines = [...new Set([...examples(ours, result), ...examples(theirs, result)])];
        out.push({ key, file, parents, base, ours, theirs, start: now.start, result, lines: (lines.length ? lines : ['изменился порядок или условие выполнения']).slice(0, 5) });
      }
    }
  }
  return out;
}
