/**
 * core: `qed new "<текст>"` (or `--stdin`) — creates a card (backlog, linked:false), writes its criteria (`--criteria`)
 * and the records it builds on (`--builds-on` → `qed use`, subprocess), then the link search: handed to the board
 * server when a session of the board runs the command (env QED_PORT) — as for a task typed on the board — else
 * `qed link <id>` here (subprocess).
 */
import path from 'node:path';
import { DEFAULT_HOST, ROUTES, type LinkTaskRequest, type PatchTaskResponse, type RecentReposResponse } from '../shared/api.js';
import { settledConflicts } from '../shared/basis.js';
import { RELATION_LABEL, TASK_FIELD_LABEL, TASK_KIND_LABEL, conflictMark, shorten, taskRef } from '../shared/labels.js';
import {
  LIMITS,
  RECORD_ID_RE,
  TASK_ID_RE,
  normalizeText,
  recordRelations,
  taskKind,
  textProblems,
  titleFromText,
  type DecisionRecord,
  type Task,
  type TaskKind,
} from '../shared/schema.js';
import { runSelf } from '../shared/self.js';
import { trustDeferred } from '../shared/deferred-trust.js';
import { mskIso, parseStartAt, startAtFull, startAtMs } from '../shared/startat.js';
import { listRecords, loadConfig, newTask, readTask, taskExists } from '../shared/store.js';
import { plural, refuse, type TitleOf } from './common.js';
import { describe as describeTask } from './describe.js';
import { kindProblem, parseKind } from './kind.js';

export const TITLE_MAX = LIMITS.titleChars;

/** The title from the first line of the text — shared with `qed edit` (src/shared/schema.ts). */
export { titleFromText };

export interface NewOptions {
  tags?: string[];
  parent?: string;
  depends?: string[];
  related?: string[];
  /** `--kind` as typed (checked by `parseKind`): the kind chosen by hand, the link search keeps it; absent — the search picks */
  kind?: string;
  /** «Критерии готовности» (`--criteria`, split by `splitCriteria`); absent — the template's empty item */
  criteria?: string[];
  /** records the task builds on (`--builds-on`): bound by `qed use` before the link search, so the search sees them */
  buildsOn?: string[];
  /** the checkout the command was called from (a session's worktree): `qed use` looks for the records there too */
  callerRoot?: string;
  /**
   * `--at` as typed (T-202): the scheduled start in the configured time zone of the board — a deferred task
   * (`parseStartAt` reads it; a time it does not read or one that has passed — a refusal before the card)
   */
  at?: string;
  /** the moment «now» of `--at`, ms (tests); absent — now */
  nowMs?: number;
  /** false → skip `qed link` */
  ai?: boolean;
  json?: boolean;
  /** subprocess timeout for link (default: `ai.link_timeout_sec` + 15 s, so `qed link` hits its own limit first) */
  linkTimeoutMs?: number;
  /** port of the board server to hand the link search to (env QED_PORT, `boardPort`); absent — the search runs here */
  boardPort?: number | null;
}

export interface NewResult {
  task: Task;
  /** null = not attempted (--no-ai) or taken by the board server (`board`) */
  link: { ok: boolean; code: number; stderr: string } | null;
  /** the board server took the link search: its line («ищу связи…» / «связи уже ищутся») */
  board?: string;
  /** a record of `--builds-on` that `qed use` refused: the card stays without it, the line says why */
  warnings?: string[];
}

export async function createTask(root: string, text: string, opts: NewOptions = {}): Promise<NewResult> {
  const json = !!opts.json;
  const body = normalizeText(text);
  if (!body) refuse(json, ['текст задачи пустой — напиши, что нужно сделать']);
  const bad: string[] = [...textProblems(body)];
  const check = (ids: string[], kind: 'parent' | 'depends_on' | 'related', flag: string) => {
    for (const id of ids) {
      if (!TASK_ID_RE.test(id)) bad.push(`${RELATION_LABEL[kind]}: «${id}» — не номер задачи вида T-042 (флаг ${flag})`);
      else if (!taskExists(root, id)) bad.push(`${RELATION_LABEL[kind]}: задача ${id} не найдена (флаг ${flag})`);
    }
  };
  const parent = opts.parent?.trim() || null;
  const depends = opts.depends ?? [];
  const related = opts.related ?? [];
  if (parent) check([parent], 'parent', '--parent');
  check(depends, 'depends_on', '--depends');
  check(related, 'related', '--related');
  if (related.length > LIMITS.maxRelated)
    bad.push(`${RELATION_LABEL.related}: ${plural(related.length, 'задача', 'задачи', 'задач')}, а можно не больше ${LIMITS.maxRelated} (флаг --related)`);
  let kind: TaskKind | undefined;
  if (opts.kind !== undefined) {
    kind = parseKind(opts.kind) ?? undefined;
    if (!kind) bad.push(`${kindProblem(opts.kind)} (флаг --kind)`);
  }
  const criteria = opts.criteria;
  if (criteria !== undefined && !criteria.length) bad.push('критерии пустые (ожидалось --criteria "a; b; c")');
  for (const c of criteria ?? []) if (/^#{1,2}\s/.test(c)) bad.push(`критерий «${c.slice(0, 40)}»: не начинай с заголовка # (флаг --criteria)`);
  let startAt: string | undefined;
  if (opts.at !== undefined) {
    const when = parseStartAt(opts.at, opts.nowMs ?? Date.now());
    if (when.ok) startAt = mskIso(when.at);
    else bad.push(`${when.why} (флаг --at)`);
  }
  const buildsOn = [...new Set(opts.buildsOn ?? [])];
  for (const d of buildsOn) if (!RECORD_ID_RE.test(d)) bad.push(`${RELATION_LABEL.builds_on}: «${d}» — не номер записи вида D-2026-10-21-T042 (флаг --builds-on)`);
  if (buildsOn.length > LIMITS.maxBuildsOn)
    bad.push(`${RELATION_LABEL.builds_on}: ${plural(buildsOn.length, 'запись', 'записи', 'записей')}, а можно не больше ${LIMITS.maxBuildsOn} (флаг --builds-on)`);
  if (bad.length) refuse(json, bad);

  let task = newTask(root, { title: titleFromText(body), text: body, tags: opts.tags ?? [], parent, depends_on: depends, related, kind, start_at: startAt });
  if (startAt) trustDeferred(root, task.id, startAt);
  if (criteria?.length) task = describeTask(root, task.id, { criteria, json }).task;
  // the records go in before the link search starts: it gets them in its request and keeps them (`manual`)
  const warnings: string[] = [];
  const caller = opts.callerRoot ?? root;
  for (const d of buildsOn) {
    const r = runSelf(['use', task.id, d, '--repo', caller], { cwd: caller });
    if (r.code === 0) continue;
    const why = firstLine(r.stderr);
    warnings.push(why ? `связь с записью не записана: ${why}` : `связь с записью ${d} не записана: код выхода ${r.code}`);
  }
  if (buildsOn.length) task = readTask(root, task.id);

  let link: NewResult['link'] = null;
  let board: string | undefined;
  if (opts.ai !== false) {
    if (opts.boardPort) board = (await linkOnBoard(opts.boardPort, root, task.id)) ?? undefined;
    if (!board) {
      const r = runSelf(['link', task.id], { cwd: root, timeoutMs: opts.linkTimeoutMs ?? linkTimeoutMs(root) });
      link = { ok: r.code === 0, code: r.code, stderr: r.stderr.trim() };
      task = readTask(root, task.id);
    }
  }
  return { task, link, ...(board ? { board } : {}), ...(warnings.length ? { warnings } : {}) };
}

function firstLine(s: string): string | undefined {
  return s.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
}

/** The board server's port from env QED_PORT (the board starts its sessions with it); null — not set or not a port. */
export function boardPort(v: string | undefined = process.env.QED_PORT): number | null {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/** How long `qed new` waits for each answer of the board server: it takes the search at once and answers. */
export const BOARD_TIMEOUT_MS = 5_000;

const rootKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * Hands the link search of a new card to the board server, as for a task typed on the board: the card says «ищу
 * связи…» on every board, the title and links come over WS. First the project open on the board is checked (`GET
 * /api/repos` — a server of any version answers it), then `POST /api/tasks/:id/link` with this project's root (the
 * server checks it once more). The server's line, or null — no server on `port`, another project open there, or any
 * refusal: then the caller searches by itself.
 */
export async function linkOnBoard(port: number, root: string, id: string, timeoutMs = BOARD_TIMEOUT_MS): Promise<string | null> {
  const base = `http://${DEFAULT_HOST}:${port}`;
  try {
    const repos = await fetch(`${base}${ROUTES.repos}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (repos.status !== 200) return null;
    const current = ((await repos.json()) as Partial<RecentReposResponse>).current;
    if (typeof current !== 'string' || rootKey(current) !== rootKey(root)) return null;
    const res = await fetch(`${base}${ROUTES.tasks}/${encodeURIComponent(id)}/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: root } satisfies LinkTaskRequest),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return null;
    const answer = (await res.json()) as Partial<PatchTaskResponse>;
    return (Array.isArray(answer.messages) ? answer.messages.find((l) => typeof l === 'string' && l.trim()) : undefined) ?? 'ищу связи…';
  } catch {
    return null;
  }
}

/**
 * What a deferred task says of itself (T-202) — after `qed new --at` and `qed defer`: when it starts and that nobody
 * will be there to answer its session, so the card has to hold all it needs. [] — an ordinary task.
 */
export function deferredLines(t: Pick<Task, 'start_at'>): string[] {
  const at = startAtMs(t.start_at);
  if (at === null) return [];
  return [
    `${TASK_FIELD_LABEL.start_at}: ${startAtFull(at)} — доска запустит её сама, пока QED включён`,
    'её сессия ничего не спросит: всё нужное для работы — в тексте задачи и критериях',
  ];
}

/** `qed link` stops itself after `ai.link_timeout_sec`; the subprocess limit sits above it (broken config → its default). */
function linkTimeoutMs(root: string): number {
  let sec = 240;
  try {
    sec = loadConfig(root).ai.link_timeout_sec;
  } catch {
    /* config.yaml unreadable: `qed link` fails on it too and reports why */
  }
  return (Math.max(1, sec) + 15) * 1000;
}

/**
 * «зависит от T-002 «Кэш ответов API»; входит в и зависит от T-007 «…»; связана с T-001 «…»», '' without links.
 * Order as in the card's «Связи» (plan §4): dependencies → parent → related; kinds of one id joined with « и »
 * in the order «входит в», «зависит от», «связана с».
 */
export function describeLinks(t: Task, titleOf: TitleOf = () => undefined): string {
  const ids = [...new Set([...t.depends_on.filter((d) => d !== t.parent), ...(t.parent ? [t.parent] : []), ...t.related])];
  return ids
    .map((id) => {
      const kinds = [
        t.parent === id ? RELATION_LABEL.parent : '',
        t.depends_on.includes(id) ? RELATION_LABEL.depends_on : '',
        t.related.includes(id) ? RELATION_LABEL.related : '',
      ].filter(Boolean);
      return `${kinds.join(' и ')} ${taskRef(id, titleOf(id))}`;
    })
    .join('; ');
}

/**
 * Human output of `qed new`: the card first, its kind when it is an analysis (chosen by hand or by the search), its
 * links, the records it builds on, contradictions, tags, where the link search went; a record `qed use` refused and a
 * failed link search go to stderr.
 */
/** The records `newOutput` tells a settled conflict by (the main checkout's); [] when the folder does not read. */
export function outputRecords(root: string): DecisionRecord[] {
  try {
    return listRecords(root);
  } catch {
    return [];
  }
}

export function newOutput(r: NewResult, titleOf: TitleOf = () => undefined, records: readonly DecisionRecord[] = []): { lines: string[]; warnings: string[] } {
  const t = r.task;
  const lines = [`создана ${taskRef(t.id, t.title)}`];
  const warnings: string[] = [...(r.warnings ?? [])];
  lines.push(...deferredLines(t));
  if (taskKind(t) === 'analysis') lines.push(`${TASK_FIELD_LABEL.kind}: ${TASK_KIND_LABEL.analysis}`);
  const links = describeLinks(t, titleOf);
  const buildsOn = t.builds_on ?? [];
  const conflicts = t.link_conflicts ?? [];
  // «связей нет» is claimed only after a search that found nothing at all — records count, as in the card's «Связи»;
  // with --no-ai or a failed search only what the card has is shown
  if (links) lines.push(`связи: ${links}`);
  else if (r.link?.ok && !buildsOn.length && !conflicts.length) lines.push('связи: нет');
  if (buildsOn.length) lines.push(`${RELATION_LABEL.builds_on}: ${buildsOn.map((b) => taskRef(b.decision, titleOf(b.decision))).join(', ')}`);
  // what the disputed point stands on, or that a record the task builds on has settled it already (T-177)
  const settled = conflicts.length ? settledConflicts(t, new Map(records.map((x) => [x.id, recordRelations(x)]))) : {};
  for (const c of conflicts) {
    const mark = conflictMark(c, Object.hasOwn(settled, c.decision) ? settled[c.decision] : undefined, titleOf);
    lines.push(`${RELATION_LABEL.conflict} ${taskRef(c.decision, titleOf(c.decision))}${mark ? ` · ${mark}` : ''}${c.reason ? `: ${c.reason}` : ''}`);
  }
  if (t.tags.length) lines.push(`теги: ${t.tags.join(', ')}`);
  if (r.board) lines.push('поиск связей идёт на доске: название, вид и связи появятся на карточке');
  else if (r.link === null) lines.push('поиск связей: не запускался (флаг --no-ai)');
  else if (!r.link.ok) {
    const why = r.link.stderr.split(/\r?\n/).find((l) => l.trim()) ?? (r.link.code < 0 ? 'поиск связей прерван' : `код выхода ${r.link.code}`);
    warnings.push(`связи не определены: ${shorten(why, 160)} (повторить — qed link ${t.id})`);
  }
  return { lines, warnings };
}
