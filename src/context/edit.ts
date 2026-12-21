/**
 * `qed edit T-042 "<текст>"` (or `--stdin`) — a person rewrites the text of a task in the queue (the board's «…» →
 * «Редактировать», SPEC §«Команды CLI»). The new text replaces «Задача», and the card becomes what `qed new` makes of such a text,
 * keeping its number, status, criteria, notes and sessions: the title comes from the first line again (`titleFromText` —
 * so the link search names the task anew, `pickTitle`); what the previous search found is dropped (parent, depends_on,
 * related, tags, reasons, contradictions, its own `builds_on` entries, the kind), `linked: false`, «Связи» rewritten
 * from what is left. What a person chose stays: `builds_on` entries added by hand, a kind chosen by hand, the links of
 * a card no search has linked yet (`editedCard`). Then the link search runs over the new text (`linkTask`, a first
 * search); `--no-ai` leaves it to the caller — the board's server runs it in the background, as for a new task.
 * Only a task in the queue: in work its session holds the card (Claude adds to it with `qed describe`), closed cards
 * are history. Refusals → exit 1 (`ValidationFailure`): stderr — the lines, `--json` — `{ok:false, task, violations}`.
 */
import type { Command } from 'commander';
import fs from 'node:fs';
import { TASK_STATUS_LABEL, shorten, taskRef } from '../shared/labels.js';
import { TASK_ID_RE, normalizeText, textProblems, titleFromText, type Task } from '../shared/schema.js';
import { readTask, taskExists, taskRootFor, textSha, writeTask } from '../shared/store.js';
import { bodyWithLinkView, listRecordsWithMain, listTasksSafe, replaceSection, rootFrom, sectionText, titleLookup, withMainTitles, type TitleOf } from './common.js';
import { LinkError, linkTask, renderLink, type LinkOptions, type LinkOutcome } from './link.js';

export const TASK_SECTION = 'Задача';

/** A refusal by the rules: lines for people, «что не так → что сделать». */
export class EditRefusal extends Error {
  constructor(readonly lines: string[]) {
    super(lines.join('\n'));
  }
}

export interface EditResult {
  /** the folder of the task's card (its worktree when it has one) */
  root: string;
  /** the card after the edit and, when it ran, after the link search */
  task: Task;
  /** the link search: null — not run (`--no-ai`) */
  link: { ok: true; outcome: LinkOutcome } | { ok: false; error: string } | null;
}

export interface EditOptions {
  /** false → no link search (`--no-ai`) */
  ai?: boolean;
  /** `textSha` of the text the edit started from (`--base-sha`): the card's text is another now → refusal */
  baseSha?: string;
  /** test seam of the link search */
  link?: LinkOptions;
}

/** Index of the first `## ` header outside code fences (lines.length — none): a card without «Задача» starts with its text. */
function preambleEnd(lines: string[]): number {
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (!inFence && /^##\s/.test(lines[i])) return i;
  }
  return lines.length;
}

/** The text of «Задача» as the card holds it; a card without the section — the text before its first `## ` ('' — none). */
export function taskTextOf(body: string): string {
  const own = sectionText(body, TASK_SECTION);
  if (own !== null) return own;
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  return lines.slice(0, preambleEnd(lines)).join('\n').trim();
}

/** `body` with «Задача» = `text`; a card without the section gets it on top, in place of the text before its first `## `. */
export function withTaskText(body: string, text: string): string {
  if (sectionText(body, TASK_SECTION) !== null) return replaceSection(body, TASK_SECTION, text);
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const rest = lines.slice(preambleEnd(lines)).join('\n').replace(/^\s+/, '');
  return `## ${TASK_SECTION}\n${text}\n${rest ? `\n${rest}` : ''}`;
}

/** Why the text of `t` may not change now; [] — it may. */
function statusRefusal(t: Task): string[] {
  if (t.status === 'backlog') return [];
  const subject = `${taskRef(t.id, t.title)} ${TASK_STATUS_LABEL[t.status]} — текст меняют, только пока задача в очереди`;
  return [t.status === 'doing' ? `${subject} → дополни описание в её сессии (qed describe ${t.id} --append)` : subject];
}

/**
 * The card of `t` with `text` as its new «Задача» and the title from its first line. A card a search linked loses what
 * that search found — links, tags, reasons, contradictions, its `builds_on` entries, the kind — and is `linked: false`
 * with «Связи» rewritten; the person's choices stay (`builds_on` added by hand, a kind chosen by hand). A card no search
 * has linked keeps its links: a person gave them (`qed new --parent …`), and the next search — a first one — adds to
 * them, as «повторить» does. Pure — nothing is written.
 */
export function editedCard(t: Task, text: string, titleOf: TitleOf): Task {
  const edited: Task = { ...t, title: titleFromText(text), body: withTaskText(t.body, text) };
  if (!t.linked) return edited;
  const manual = (t.builds_on ?? []).filter((b) => b.manual);
  const out: Task = {
    ...edited,
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    link_reasons: undefined,
    link_conflicts: undefined,
    builds_on: manual.length ? manual : undefined,
    linked: false,
    body: bodyWithLinkView(edited.body, { parent: null, depends_on: [], related: [], reasons: {}, conflicts: [], builds_on: manual }, titleOf),
  };
  // the new text is judged as a new task's: the kind the search gave the old one goes too
  if (!t.kind_manual) delete out.kind;
  return out;
}

export function editTask(callerRoot: string, taskId: string, raw: string, o: EditOptions = {}): EditResult {
  const id = taskId.trim();
  if (!TASK_ID_RE.test(id)) throw new EditRefusal([`задача ${shorten(id, 40)} не найдена`]);
  const root = taskRootFor(callerRoot, id);
  if (!taskExists(root, id)) throw new EditRefusal([`задача ${id} не найдена`]);
  const t = readTask(root, id);
  const byStatus = statusRefusal(t);
  if (byStatus.length) throw new EditRefusal(byStatus);
  // the edit was made over another text: saving it would wipe out what was written meanwhile
  if (o.baseSha !== undefined && textSha(taskTextOf(t.body)) !== o.baseSha.toLowerCase())
    throw new EditRefusal([`${taskRef(t.id, t.title)}: текст задачи изменили, пока его правили → открой правку заново`]);
  const text = normalizeText(raw);
  if (!text) throw new EditRefusal(['текст задачи пустой — напиши, что нужно сделать']);
  const problems = textProblems(text);
  if (problems.length) throw new EditRefusal(problems);
  if (normalizeText(taskTextOf(t.body)) === text) throw new EditRefusal([`${taskRef(t.id, t.title)}: текст не изменился — сохранять нечего`]);

  const titleOf = withMainTitles(root, titleLookup(listTasksSafe(root).tasks, listRecordsWithMain(root).records));
  const saved = writeTask(root, editedCard(t, text, titleOf));
  if (o.ai === false) return { root, task: saved, link: null };
  try {
    const outcome = linkTask(root, id, o.link);
    return { root, task: readTask(root, id), link: { ok: true, outcome } };
  } catch (e) {
    if (!(e instanceof LinkError)) throw e;
    // the text is written: a failed search leaves `linked: false`, the board offers to repeat it
    return { root, task: readTask(root, id), link: { ok: false, error: e.message } };
  }
}

/** Lines for people: the edited card first, then what the link search found (as `qed link` prints it). */
export function renderEdit(r: EditResult, titleOf: TitleOf): { lines: string[]; warnings: string[] } {
  const lines = [`${taskRef(r.task.id, r.task.title)}: текст изменён`];
  const warnings: string[] = [];
  if (r.link === null) lines.push('поиск связей: не запускался (флаг --no-ai)');
  else if (r.link.ok) lines.push(...renderLink(r.link.outcome, titleOf));
  else warnings.push(`связи не определены: ${shorten(r.link.error, 160)} (повторить — qed link ${r.task.id})`);
  return { lines, warnings };
}

/** Whole stdin as UTF-8 text. Refuses on a TTY (nothing piped) instead of blocking. */
function readStdinText(): string {
  if (process.stdin.isTTY) throw new Error('--stdin: данных нет (stdin — терминал); передай текст конвейером или heredoc');
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EOF' || code === 'EAGAIN') return '';
    throw e;
  }
}

export async function editCommand(program: Command, task: string, text: string | undefined, opts: { stdin?: boolean; ai: boolean; baseSha?: string; json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const json = !!opts.json;
  function refuse(lines: string[]): never {
    if (json) process.stdout.write(JSON.stringify({ ok: false, task, violations: lines }) + '\n');
    throw new ValidationFailure(lines);
  }
  if (text !== undefined && opts.stdin) refuse(['новый текст — один: аргументом или через --stdin']);
  if (text === undefined && !opts.stdin) refuse(['нечего записывать: передай новый текст аргументом или через --stdin']);
  if (opts.baseSha !== undefined && !/^[0-9a-f]{64}$/i.test(opts.baseSha)) throw new Error(`--base-sha: «${shorten(opts.baseSha, 40)}» — не sha256 (64 шестнадцатеричных знака)`);
  let r: EditResult;
  try {
    r = editTask(rootFrom(program), task, opts.stdin ? readStdinText() : text!, { ai: opts.ai, baseSha: opts.baseSha });
  } catch (e) {
    if (e instanceof EditRefusal) refuse(e.lines);
    throw e;
  }
  // the card in git at once in the main checkout (T-204): an uncommitted one would hold a branch that touches it
  const { commitTaskCard } = await import('../shared/mainlock.js');
  commitTaskCard(r.root, r.task.id, r.task.title, 'текст задачи');
  const titleOf = withMainTitles(r.root, titleLookup(listTasksSafe(r.root).tasks, listRecordsWithMain(r.root).records));
  const { lines, warnings } = renderEdit(r, titleOf);
  if (json) process.stdout.write(JSON.stringify({ ok: true, task: r.task, link: r.link }) + '\n');
  else for (const l of lines) process.stdout.write(l + '\n');
  for (const w of warnings) process.stderr.write(w + '\n');
}
