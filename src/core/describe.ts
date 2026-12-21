/**
 * core: `qed describe T-042` / `qed note T-042` — the only writers of card prose (SPEC §«Карточка задачи»).
 * describe: «Задача» (replace, or --append a paragraph) + «Критерии готовности» (`- [ ] …`, replace or --append).
 * note: a time-stamped paragraph in «Заметки» (appendNote from common.ts).
 * Text comes from --text or --stdin (UTF-8). stdin is the main path for Claude: long multi-line text with
 * quotes and cyrillic is unreliable in argv on Windows. Frontmatter and other sections are preserved;
 * `updated` bumps via writeTask. Allowed in backlog/doing only (done/dropped cards are committed history).
 */
import fs from 'node:fs';
import { START_BASE_RE, normalizeText, textProblems, type Task } from '../shared/schema.js';
import { baseStamp } from './close-bases.js';
import { readTask, writeTask } from '../shared/store.js';
import { appendNote, noteStamp, refuse, sectionSpan, statusPhrase } from './common.js';

/** Text rules of a card section — shared with `qed edit` (src/shared/schema.ts). */
export { normalizeText, noteStamp, textProblems };

export const SECTION_TASK = 'Задача';
export const SECTION_CRITERIA = 'Критерии готовности';
export const SECTION_NOTES = 'Заметки';

/** `- [ ] text` / `- [x] text` (text may be empty → template placeholder) */
const CRITERION_RE = /^-\s*\[( |x|X)\]\s*(.*)$/;
const EMPTY_CRITERION_RE = /^-\s*\[( |x|X)\]\s*$/;
/** leading list / checkbox markers a human may already have typed into a criterion */
const CRITERION_PREFIX_RE = /^(?:[-*+]\s*)?(?:\[( |x|X)\]\s*)?/;

// ---------- text ---------------------------------------------------------------------------

/** `a; b; c` (or one per line) → ['a','b','c']; `- [ ] ` / `- ` prefixes stripped; empties dropped. */
export function splitCriteria(v: string): string[] {
  return normalizeText(v)
    .split(/;|\n/)
    .map((s) => s.trim().replace(CRITERION_PREFIX_RE, '').trim())
    .filter(Boolean);
}

/** Whole stdin as UTF-8 text. Refuses on a TTY (nothing piped) instead of blocking. */
export function readStdinText(): string {
  if (process.stdin.isTTY) throw new Error('--stdin: данных нет (stdin — терминал); передай текст конвейером или heredoc');
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EOF' || code === 'EAGAIN') return '';
    throw e;
  }
}

// ---------- sections (pure) -------------------------------------------------------------------

export type CreateAt = 'top' | 'end' | { before: string };

/** Content lines of `## <title>` (header excluded, trailing blank lines stripped); null when the section is absent. */
export function sectionContent(body: string, title: string): string[] | null {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const span = sectionSpan(lines, title);
  if (!span) return null;
  let end = span.end;
  while (end > span.start + 1 && lines[end - 1].trim() === '') end--;
  return lines.slice(span.start + 1, end);
}

/**
 * Replaces the content of `## <title>` with `content` (creates the section at `createAt` when absent).
 * Other lines are untouched; output is LF with one blank line before the next header and a trailing newline.
 */
export function setSection(body: string, title: string, content: string[], createAt: CreateAt): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const block = [`## ${title}`, ...content];
  const span = sectionSpan(lines, title);
  let out: string[];
  if (span) {
    const tail = lines.slice(span.end);
    out = [...lines.slice(0, span.start), ...block, ...(tail.length ? [''] : []), ...tail];
  } else {
    let at: number;
    if (createAt === 'top') at = 0;
    else if (createAt === 'end') at = lines.length;
    else at = sectionSpan(lines, createAt.before)?.start ?? lines.length;
    const before = lines.slice(0, at);
    const after = lines.slice(at);
    const sep1 = before.length && before[before.length - 1].trim() !== '' ? [''] : [];
    const sep2 = after.length && after[0].trim() !== '' ? [''] : [];
    out = [...before, ...sep1, ...block, ...sep2, ...after];
  }
  return out.join('\n').replace(/^\n+/, '').replace(/\s+$/, '') + '\n';
}

export function countCriteria(lines: string[] | null): number {
  return (lines ?? []).filter((l) => CRITERION_RE.test(l.trim()) && !EMPTY_CRITERION_RE.test(l.trim())).length;
}

export function countLines(lines: string[] | null): number {
  return (lines ?? []).filter((l) => l.trim() !== '').length;
}

// ---------- commands ----------------------------------------------------------------------------

function assertWritable(task: Task, json: boolean): void {
  if (task.status === 'done' || task.status === 'dropped') {
    refuse(json, [`${statusPhrase(task)} — карточку можно менять, только пока задача в очереди или в работе`]);
  }
}

export interface DescribeOptions {
  /** description text (already read from --text or stdin); undefined = leave «Задача» as is */
  text?: string;
  /** criteria items; undefined = leave «Критерии готовности» as is */
  criteria?: string[];
  append?: boolean;
  json?: boolean;
}

export interface DescribeResult {
  task: Task;
  /** non-empty lines in «Задача» after the write */
  lines: number;
  /** `- [ ] …` items in «Критерии готовности» after the write */
  criteria: number;
}

export function describe(root: string, id: string, o: DescribeOptions = {}): DescribeResult {
  const json = !!o.json;
  const task = readTask(root, id);
  assertWritable(task, json);
  const text = o.text === undefined ? undefined : normalizeText(o.text);
  if (text === undefined && o.criteria === undefined) refuse(json, ['нечего записывать: укажи --text или --stdin (описание) и/или --criteria "a; b; c"']);
  const bad: string[] = [];
  if (text !== undefined && !text) bad.push('текст описания пустой');
  if (text) bad.push(...textProblems(text));
  if (o.criteria !== undefined && o.criteria.length === 0) bad.push('критерии пустые (ожидалось --criteria "a; b; c")');
  for (const c of o.criteria ?? []) if (/^#{1,2}\s/.test(c)) bad.push(`критерий «${c.slice(0, 40)}»: не начинай с заголовка #`);
  if (bad.length) refuse(json, bad);

  let body = task.body;
  if (text) {
    const prev = o.append ? sectionContent(body, SECTION_TASK) ?? [] : [];
    const fresh = text.split('\n');
    body = setSection(body, SECTION_TASK, prev.length ? [...prev, '', ...fresh] : fresh, 'top');
  }
  if (o.criteria) {
    const prev = o.append ? (sectionContent(body, SECTION_CRITERIA) ?? []).filter((l) => !EMPTY_CRITERION_RE.test(l.trim())) : [];
    body = setSection(body, SECTION_CRITERIA, [...prev, ...o.criteria.map((c) => `- [ ] ${c}`)], { before: SECTION_NOTES });
  }
  const saved = writeTask(root, { ...task, body });
  return { task: saved, lines: countLines(sectionContent(saved.body, SECTION_TASK)), criteria: countCriteria(sectionContent(saved.body, SECTION_CRITERIA)) };
}

export interface NoteResult {
  task: Task;
  /** the paragraph as written (first line carries the stamp) */
  note: string;
  lines: number;
}

export function note(root: string, id: string, text: string, o: { json?: boolean; now?: Date } = {}): NoteResult {
  const json = !!o.json;
  const task = readTask(root, id);
  assertWritable(task, json);
  const t = normalizeText(text);
  if (!t) refuse(json, ['текст заметки пустой']);
  const problems = textProblems(t);
  if (problems.length) refuse(json, problems);
  const bases = new Set([...t.matchAll(START_BASE_RE)].map((m) => m[1]));
  const paragraph = `${noteStamp(o.now)} — ${t}${[...bases].map((base) => baseStamp(root, id, base)).join('')}`;
  const saved = writeTask(root, { ...task, body: appendNote(task.body, paragraph) });
  return { task: saved, note: paragraph, lines: t.split('\n').filter((l) => l.trim()).length };
}
