/**
 * The answer of Claude a closed task keeps on its card (T-066, SPEC §«Карточка задачи», §«Сессии, обработчики, живое состояние»): the hook remembers, per session, what
 * Claude answered to the work the person asked for (`.qed/sessions/answers/<session_id>.json`); `qed done` writes the
 * one `pickAnswer` chooses into «## Ответ Claude» of the card before its commit — the session and its journal may be
 * gone by the time the person looks for what Claude said there (how to use the new thing, where it is).
 *
 * A work is everything from a prompt of the person to their next one: the turns Claude Code begins itself (background
 * work reporting back, a message of another session — an envelope `<task-notification>`, `<agent-message …>`…) go on
 * with it — Claude often writes the report there, once its agents are back. Of a work its longest answer with the
 * closing line counts, else its longest answer: a report beats «агент вернулся, дописывать нечего» after it and «жду
 * агентов, пишут код…» before it. A one-line note («Замер ещё идёт…», «Завёл T-072, закрываю») is no answer: one line
 * of words, unless it carries the closing line of a finished work («Тебе: закрыть задачу — …», skill qed-task).
 * The closing is no work: `/qed-done`, or a turn that runs it by the
 * person's words («закрой задачу» — the skill qed-done, `qed draft`…, seen in the transcript); its words come after
 * `qed done` read the answer anyway, but a question on the way (how to roll out) would not. Between works the newest
 * wins (T-140): the person goes on after the report until the result suits them, and the card keeps that last result.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ANSWER_SECTION } from './labels.js';
import { sessionsDir, writeFileAtomic } from './store.js';

/** The card section with the answer (SPEC §«Карточка задачи»): after «Заметки», written by `qed done` and `qed answer`. */
export { ANSWER_SECTION };
/** An answer longer than this is cut on the card (a report is a few thousand characters). */
export const ANSWER_MAX_CHARS = 20_000;

/** what began the work under way: a prompt of the person, or the closing (its answers do not count) */
export type AnswerTurn = 'user' | 'other';

export interface AnswerEntry {
  text: string;
  /** ISO time with milliseconds: two answers of one second still have an order */
  at: string;
}

/** `.qed/sessions/answers/<session_id>.json` — not in git, like the session files; gone with the worktree. */
export interface AnswerFile {
  session_id: string;
  task: string;
  turn: AnswerTurn;
  /** the work under way: its longest answer, its longest answer with the closing line */
  work?: { any?: AnswerEntry; closing?: AnswerEntry };
  /** the answer of the newest work that had one: its `closing`, else its `any` (a one-line note does not count) */
  last?: AnswerEntry;
  /** a file written before T-140: the longest answer with the closing line of the newest work that had one — read only */
  closing?: AnswerEntry;
}

export const answersDir = (root: string) => path.join(sessionsDir(root), 'answers');
export const answerPath = (root: string, sessionId: string) => path.join(answersDir(root), `${sessionId}.json`);

// ---------- turns and answers (pure) ----------------------------------------------------

/**
 * A turn Claude Code began itself: its prompt is an envelope — or a message of a teammate session under its line
 * «Another Claude session sent a message:» (`src/server/chat/parse.ts`); pasted text of the person (`<pasted_content …>`) is theirs.
 */
const OWN_TURN_RE = /^\s*(?:Another Claude session sent a message:|<(?!pasted_content\b)[a-z][\w-]*[\s>])/i;
/** The closing of the task: the skill qed-done by its command (the board's «Готово» types `/qed-done T-042`). */
const CLOSING_COMMAND_RE = /^\s*\/(?:qed-)?done(?![\w-])/i;

/** What a prompt begins: a work of the person (`user`), the closing (`other`), or nothing new — Claude Code's own turn (`same`). */
export function turnOf(prompt: string): AnswerTurn | 'same' {
  if (OWN_TURN_RE.test(prompt)) return 'same';
  return CLOSING_COMMAND_RE.test(prompt) ? 'other' : 'user';
}

const FENCE_RE = /^\s*```/;
/** «Тебе: закрыть задачу — …» (skill qed-task, a finished work), «… закрыть анализ — …» (the end of an analysis). */
const CLOSING_LINE_RE = /^тебе\s*:.*закрыть\s+(?:задачу|анализ)/iu;

/** A line without its markdown marks: heading / list / quote prefixes, `**`, `__`, backticks. */
function plain(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/u, '')
    .replace(/\*\*|__|`/g, '')
    .trim();
}

/** Lines of `text` outside fenced code, with their index. */
function proseLines(lines: string[]): number[] {
  const out: number[] = [];
  let inFence = false;
  lines.forEach((l, i) => {
    if (FENCE_RE.test(l)) inFence = !inFence;
    else if (!inFence) out.push(i);
  });
  return out;
}

export function hasClosingLine(text: string): boolean {
  const lines = text.split(/\r?\n/);
  return proseLines(lines).some((i) => CLOSING_LINE_RE.test(plain(lines[i])));
}

const fresh = (sessionId: string, task: string): AnswerFile => ({ session_id: sessionId, task, turn: 'user' });

/** The prompt of a turn: the person's one starts a work, the closing one a work that does not count; null — nothing changes. */
export function answerOnPrompt(prev: AnswerFile | null, sessionId: string, task: string, prompt: string): AnswerFile | null {
  const turn = turnOf(prompt);
  if (turn === 'same') return null;
  const base = prev && prev.task === task ? prev : fresh(sessionId, task);
  return { ...base, session_id: sessionId, turn, work: {} };
}

const longer = (a: AnswerEntry | undefined, b: AnswerEntry): AnswerEntry => (a && a.text.length > b.text.length ? a : b);

/**
 * An answer, not a note between steps: two lines of words outside fenced code, or one with the closing line. A note is
 * one line («Жду отчёт агента; следом — …», «Замер ещё идёт», «Завёл T-072, закрываю анализ»); the closing line alone
 * leaves the card nothing (`answerForCard` drops it).
 */
export function isAnswer(text: string): boolean {
  const lines = text.split(/\r?\n/);
  let words = 0;
  let closing = false;
  for (const i of proseLines(lines)) {
    const l = plain(lines[i]);
    if (!l) continue;
    if (CLOSING_LINE_RE.test(l)) closing = true;
    else words++;
  }
  return words > 1 || (words === 1 && closing);
}

/**
 * The Stop that ends a turn of a work the person began (a file without one — the session is older than the hook — counts
 * as theirs): its message joins the work when it is an answer (`isAnswer`), and the work is the newest — its answer
 * (`last`) is the task's. `closing` — this turn runs the closing by the person's words (the skill qed-done, `qed draft`…):
 * the work turns into the closing, which does not count, and keeps the answer it had. null — nothing to keep.
 */
export function answerOnStop(
  prev: AnswerFile | null,
  sessionId: string,
  task: string,
  message: string,
  o: { at?: string; closing?: boolean } = {},
): AnswerFile | null {
  const base = prev && prev.task === task ? prev : fresh(sessionId, task);
  if (base.turn !== 'user') return null;
  if (o.closing) return { ...base, session_id: sessionId, turn: 'other', work: {} };
  if (!message.trim() || !isAnswer(message)) return null;
  const entry: AnswerEntry = { text: message, at: o.at ?? new Date().toISOString() };
  const was = base.work ?? {};
  const work: NonNullable<AnswerFile['work']> = { any: longer(was.any, entry) };
  const closing = hasClosingLine(message) ? longer(was.closing, entry) : was.closing;
  if (closing) work.closing = closing;
  // of the work: its longest report with the closing line — a long «агенты пишут код…» before it does not hide it
  const last = work.closing ?? work.any;
  if (work.any === was.any && work.closing === was.closing && last === base.last) return null;
  return { ...base, session_id: sessionId, work, last };
}

const newest = (xs: AnswerEntry[]): AnswerEntry | null => xs.reduce<AnswerEntry | null>((a, b) => (!a || b.at > a.at ? b : a), null);

/**
 * The task's answer from its sessions' files: the newest work's — across sessions too (T-140: the result the person
 * went on to, not the first report with the closing line); a file before T-140 with no `last` gives its `closing`.
 * null — none.
 */
export function pickAnswer(files: readonly AnswerFile[]): AnswerEntry | null {
  return newest(files.flatMap((f) => (f.last ? [f.last] : []))) ?? newest(files.flatMap((f) => (f.closing ? [f.closing] : [])));
}

/**
 * The answer as the card keeps it: without the closing line (the task is closed), `#` / `##` headings made `###` (a
 * `## ` line would start a section of the card), a fence left open closed, at most `ANSWER_MAX_CHARS`; '' — nothing.
 */
export function answerForCard(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const prose = new Set(proseLines(lines));
  let fences = 0;
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (FENCE_RE.test(l)) fences++;
    if (!prose.has(i)) return void out.push(l);
    if (CLOSING_LINE_RE.test(plain(l))) return;
    out.push(l.replace(/^#{1,2}(?=\s)/, '###'));
  });
  if (fences % 2) out.push('```');
  let body = out.join('\n').trim();
  if (body.length > ANSWER_MAX_CHARS) body = cutAnswer(body);
  return body;
}

/** Whole lines up to the limit and « …»; a fence the cut leaves open is closed. */
function cutAnswer(body: string): string {
  const kept: string[] = [];
  let size = 0;
  for (const l of body.split('\n')) {
    if (size + l.length + 1 > ANSWER_MAX_CHARS - 2) break;
    kept.push(l);
    size += l.length + 1;
  }
  if (kept.filter((l) => FENCE_RE.test(l)).length % 2) kept.push('```');
  return `${kept.join('\n').trimEnd()} …`;
}

/** Start and end (exclusive) of `## <title>` in `lines`, outside fenced code; null — no such section. */
function sectionSpan(lines: string[], title: string): [number, number] | null {
  const want = title.trim().toLowerCase();
  let start = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_RE.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const h2 = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (!h2) continue;
    if (start >= 0) return [start, i];
    if (h2[1].trim().toLowerCase() === want) start = i;
  }
  return start >= 0 ? [start, lines.length] : null;
}

/** The card body with «## Ответ Claude» = `answer` (replaced, or appended at the end). */
export function withAnswerSection(body: string, answer: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const block = [`## ${ANSWER_SECTION}`, ...answer.split('\n'), ''];
  const span = sectionSpan(lines, ANSWER_SECTION);
  if (!span) {
    const base = lines.join('\n').replace(/\s+$/, '');
    return `${base ? `${base}\n\n` : ''}${block.join('\n')}`;
  }
  return [...lines.slice(0, span[0]), ...block, ...lines.slice(span[1])].join('\n');
}

/** The content of «## Ответ Claude» of a card body (its `###` parts too); null — none. */
export function answerOf(body: string): string | null {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const span = sectionSpan(lines, ANSWER_SECTION);
  const text = span ? lines.slice(span[0] + 1, span[1]).join('\n').trim() : '';
  return text || null;
}

// ---------- files ---------------------------------------------------------------------------

export function readAnswer(root: string, sessionId: string): AnswerFile | null {
  try {
    return JSON.parse(fs.readFileSync(answerPath(root, sessionId), 'utf8')) as AnswerFile;
  } catch {
    return null;
  }
}

export function writeAnswer(root: string, a: AnswerFile): void {
  writeFileAtomic(answerPath(root, a.session_id), JSON.stringify(a, null, 2));
}

/** Answer files of `task` in the checkout `root`; unreadable ones are skipped. */
export function listAnswers(root: string, task: string): AnswerFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(answersDir(root));
  } catch {
    return [];
  }
  const out: AnswerFile[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const a = JSON.parse(fs.readFileSync(path.join(answersDir(root), n), 'utf8')) as AnswerFile;
      if (a && a.task === task) out.push(a);
    } catch {
      /* a file being written or broken: not this answer */
    }
  }
  return out;
}

/** What the card of `task` is to keep: the picked answer as the card keeps it; null — no answer. */
export function taskAnswer(root: string, task: string): string | null {
  const a = pickAnswer(listAnswers(root, task));
  const text = a ? answerForCard(a.text) : '';
  return text || null;
}
