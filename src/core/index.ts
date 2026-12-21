/**
 * core: `qed index` — regenerates `.qed/INDEX.md`, the table of contents of the project's decisions (SPEC §«Команды CLI», §«Память»):
 *   <date> · <task> «<task title>» · <id> «<title>» — <first line of «Решение»>[ · <marks>]
 * marks: «заменена → D-…» (a later record supersedes it), «пункт пересмотрен в D-…» (a later record names it in
 * «Пересматривает»), «временная», «отклонена», «черновик»; and a line per work outside tasks (`qed log`, `.qed/log.md`):
 *   <date> · вне задач — <text>[ · файлы: …]
 * The record's id is the first D-id of its line: `qed link` picks record lines by that regex and hands them to the model.
 * No git: the index is read by every session start, rebuilt by `qed done` and after merges.
 * The same pass writes «## Пересмотрено» into the records later ones revise (`syncRevisions`) — derived from the
 * «Пересматривает» of the newer records, so a merge that took one side's copy gets both back on the next rebuild.
 */
import fs from 'node:fs';
import path from 'node:path';
import { OUTSIDE_TASKS_LABEL, RECORD_STATUS_LABEL, oneLine, shorten } from '../shared/labels.js';
import {
  type DecisionRecord,
  LIMITS,
  RECORD_ID_RE,
  type RecordStatus,
  SECTION,
  TASK_ID_RE,
  findSection,
  humanDate,
  nonEmptyLines,
  parseSections,
  revisionsIn,
  today,
} from '../shared/schema.js';
import { QED_DIR, RECORDS_DIR, indexPath, listRecords, qedDir, readTask, taskExists, taskRootFor, writeFileAtomic } from '../shared/store.js';

export const INDEX_HEADER = '# QED — записи решений';
/** The second line of INDEX.md: how to read it. No record id in it — `qed link` takes every line with one for a record. */
export const INDEX_ABOUT =
  'Строка — одно решение: дата · задача · запись — что выбрали и что следует. Пометки «заменена → …» и «пункт пересмотрен в …» ведут к записи, которая действует сейчас. ' +
  'Запись целиком — .qed/decisions/<номер записи>.md. Строки «вне задач» — работа без задачи (qed log) и выводы закрытых чатов «из чата «…»» (qed chat-notes).';

/** `.qed/log.md`: work done outside tasks, a line each (`qed log`). */
export const LOG_FILE = 'log.md';
export const LOG_REL = `${QED_DIR}/${LOG_FILE}`;
export const logPath = (root: string) => path.join(qedDir(root), LOG_FILE);
/** What a line of work outside tasks says instead of a task. */
export const OUTSIDE_TASKS = OUTSIDE_TASKS_LABEL;
/** The task title in an index line is cut to this: the line is read in one glance, the record title says the choice. */
const TASK_TITLE_CHARS = 40;

export interface IndexEntry {
  id: string;
  task: string;
  /** '' — the card is gone or does not read */
  task_title: string;
  date: string;
  title: string;
  class: number;
  status: RecordStatus;
  /** the first line of «Решение», at most LIMITS.decisionLineChars */
  decision: string;
  /** records that name this one in `supersedes` (drafts and rejected ones replace nothing) */
  replaced_by: string[];
  /** records that name this one in «Пересматривает» */
  revised_in: string[];
  files: string[];
}

export interface LogEntry {
  date: string;
  text: string;
  files: string[];
}

const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}) · (.+?)(?: · файлы: (.+))?$/u;

/** Lines of `.qed/log.md`; a line that does not read is skipped (the file is plain text a person may touch). */
export function readLog(root: string): LogEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(logPath(root), 'utf8');
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = LOG_LINE_RE.exec(raw.trim());
    if (m) out.push({ date: m[1], text: m[2].trim(), files: m[3] ? m[3].split(',').map((f) => f.trim()).filter(Boolean) : [] });
  }
  return out;
}

export function formatLogEntry(e: LogEntry): string {
  return `${e.date} · ${oneLine(e.text)}${e.files.length ? ` · файлы: ${e.files.join(', ')}` : ''}`;
}

/** Records that act on others: not drafts, not rejected. */
function acting(r: DecisionRecord): boolean {
  return r.status !== 'draft' && r.status !== 'rejected';
}

/** The first line of «Решение», one line, at most LIMITS.decisionLineChars; '' — none written. */
export function decisionLine(r: DecisionRecord): string {
  const sec = findSection(parseSections(r.body), SECTION.decision);
  const first = sec ? nonEmptyLines(sec.content)[0] ?? '' : '';
  return first ? shorten(first, LIMITS.decisionLineChars) : '';
}

/** id → ids of the records that supersede / revise it, oldest first. */
function laterOnes(records: readonly DecisionRecord[]): { replaced: Map<string, string[]>; revised: Map<string, string[]> } {
  const replaced = new Map<string, string[]>();
  const revised = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, key: string, id: string) => {
    const list = m.get(key) ?? [];
    if (!list.includes(id) && key !== id) m.set(key, [...list, id]);
  };
  const order = [...records].filter(acting).sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? -1 : 1));
  for (const r of order) {
    for (const old of r.supersedes) add(replaced, old, r.id);
    for (const rev of revisionsIn(r.body)) add(revised, rev.id, r.id);
  }
  return { replaced, revised };
}

/** The title of a task from its live card (`taskRootFor`); '' when it is gone or does not read. */
function taskTitleIn(root: string): (id: string) => string {
  const cache = new Map<string, string>();
  return (id) => {
    let t = cache.get(id);
    if (t === undefined) {
      t = '';
      try {
        const where = TASK_ID_RE.test(id) ? taskRootFor(root, id) : null;
        if (where && taskExists(where, id)) t = readTask(where, id).title;
      } catch {
        /* an unreadable card: the number alone */
      }
      cache.set(id, t);
    }
    return t;
  };
}

/** Marks after the first line of «Решение»: what the reader must know before trusting the line. */
function marks(e: IndexEntry): string[] {
  const out: string[] = [];
  if (e.status === 'superseded' || e.replaced_by.length) out.push(e.replaced_by.length ? `${RECORD_STATUS_LABEL.superseded} → ${e.replaced_by.join(', ')}` : RECORD_STATUS_LABEL.superseded);
  if (e.revised_in.length) out.push(`пункт пересмотрен в ${e.revised_in.join(', ')}`);
  if (e.status === 'provisional' || e.status === 'rejected' || e.status === 'draft') out.push(RECORD_STATUS_LABEL[e.status]);
  return out;
}

/** One line even for a multi-line YAML title: a broken line would drop out of the D-id filter in `qed link`. */
export function formatIndexLine(e: IndexEntry): string {
  const task = e.task_title ? `${e.task} «${shorten(e.task_title, TASK_TITLE_CHARS)}»` : e.task;
  const decision = e.decision ? ` — ${e.decision}` : '';
  return [`${e.date} · ${task} · ${e.id} «${oneLine(e.title)}»${decision}`, ...marks(e)].join(' · ');
}

export function formatOutsideLine(e: LogEntry): string {
  return `${e.date} · ${OUTSIDE_TASKS} — ${oneLine(e.text)}${e.files.length ? ` · файлы: ${e.files.join(', ')}` : ''}`;
}

/** Entries of `records` (the records of `root` by default), newest first: date ↓, then id ↓ (newer -n suffix first). */
export function buildIndex(root: string, records: DecisionRecord[] = listRecords(root)): IndexEntry[] {
  const { replaced, revised } = laterOnes(records);
  const titleOf = taskTitleIn(root);
  const entries = records.map<IndexEntry>((r) => ({
    id: r.id,
    task: r.task,
    task_title: titleOf(r.task),
    date: r.date,
    title: r.title,
    class: r.class,
    status: r.status,
    decision: decisionLine(r),
    replaced_by: replaced.get(r.id) ?? [],
    revised_in: revised.get(r.id) ?? [],
    files: r.files,
  }));
  entries.sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.date < b.date ? 1 : -1));
  return entries;
}

/** Record lines and lines of work outside tasks, by date ↓ (on one day the records first). */
export function renderIndex(entries: IndexEntry[], log: LogEntry[] = []): string {
  const rows = [
    ...entries.map((e) => ({ date: e.date, line: formatIndexLine(e) })),
    ...[...log].reverse().map((e) => ({ date: e.date, line: formatOutsideLine(e) })),
  ];
  // stable: records keep their order, the newest log line of a day first
  rows.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
  const lines = [INDEX_HEADER, ''];
  if (rows.length) lines.push(INDEX_ABOUT, '', ...rows.map((r) => r.line));
  return lines.join('\n').replace(/\s+$/, '') + '\n';
}

// ---------- «Пересмотрено» in revised records ----------------------------------------------

const REVISED_HEAD = `## ${SECTION.revised}`;
const FM_SPLIT_RE = /^(﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/;

/** The lines «Пересмотрено» of `old` must have: one per later record revising it, oldest first. */
export function revisedLines(old: DecisionRecord, records: readonly DecisionRecord[]): string[] {
  const out: string[] = [];
  const later = records
    .filter((r) => r.id !== old.id && acting(r))
    .sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? -1 : 1));
  for (const r of later) {
    const rev = revisionsIn(r.body).find((x) => x.id === old.id);
    if (!rev) continue;
    const what = rev.text || decisionLine(r) || 'подробности — в этой записи';
    out.push(`- ${humanDate(r.date)} ${r.id} «${oneLine(r.title)}»: ${what}`);
  }
  return out;
}

/**
 * `body` with «## Пересмотрено» holding exactly `lines`: the section is replaced up to the next `## ` (outside fenced
 * code), or appended at the end.
 */
export function withRevisedSection(body: string, lines: string[]): string {
  const rows = body.split(/\r?\n/);
  let inFence = false;
  let start = -1;
  let end = rows.length;
  for (let i = 0; i < rows.length; i++) {
    if (/^\s*```/.test(rows[i])) inFence = !inFence;
    if (inFence || !/^##\s+/.test(rows[i])) continue;
    if (start >= 0) {
      end = i;
      break;
    }
    if (rows[i].trim().toLowerCase() === REVISED_HEAD.toLowerCase()) start = i;
  }
  const block = [REVISED_HEAD, ...lines];
  if (start < 0) return `${body.replace(/\s+$/, '')}\n\n${block.join('\n')}\n`;
  const after = rows.slice(end);
  return [...rows.slice(0, start), ...block, ...(after.length ? ['', ...after] : [])].join('\n').replace(/\s+$/, '') + '\n';
}

/**
 * Writes «## Пересмотрено» into each record of `root` that later records revise (SPEC §«Запись решения»): the record's frontmatter
 * stays byte for byte, only its body changes. A record nothing revises keeps whatever it has. Returns the changed
 * files, repo-relative (`.qed/decisions/<id>.md`).
 */
export function syncRevisions(root: string, records: readonly DecisionRecord[]): string[] {
  const changed: string[] = [];
  for (const old of records) {
    if (!RECORD_ID_RE.test(old.id) || !old.path) continue;
    const lines = revisedLines(old, records);
    if (!lines.length) continue;
    const sec = findSection(parseSections(old.body), SECTION.revised);
    const have = sec ? nonEmptyLines(sec.content) : [];
    if (have.length === lines.length && have.every((l, i) => l === lines[i])) continue;
    const text = fs.readFileSync(old.path, 'utf8');
    const m = FM_SPLIT_RE.exec(text);
    if (!m) continue;
    writeFileAtomic(old.path, m[1] + withRevisedSection(m[2], lines).replace(/^\s+/, ''));
    changed.push(`${QED_DIR}/${RECORDS_DIR}/${path.basename(old.path)}`);
  }
  return changed;
}

export interface IndexResult {
  path: string;
  entries: IndexEntry[];
  log: LogEntry[];
  /** records whose «Пересмотрено» this pass rewrote, repo-relative */
  revised: string[];
}

/** Writes «Пересмотрено» into revised records, then INDEX.md; returns the entries. */
export function writeIndex(root: string): IndexResult {
  let records = listRecords(root);
  const revised = syncRevisions(root, records);
  if (revised.length) records = listRecords(root);
  const entries = buildIndex(root, records);
  const log = readLog(root);
  const p = indexPath(root);
  writeFileAtomic(p, renderIndex(entries, log));
  return { path: p, entries, log, revised };
}

/** `qed log`: a line of work outside tasks, dated today; the text one line. */
export function logEntry(text: string, files: string[] = [], date = today()): LogEntry {
  return { date, text: oneLine(text), files: files.map((f) => f.replace(/\\/g, '/').trim()).filter(Boolean) };
}
