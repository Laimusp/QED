/**
 * `qed recover [T-042]` — tasks in `doing` without a record ≠ draft whose last session is ended/crashed
 * (or has no session file): `claude -p --resume <session>` asks the model to write the record — a session that ran on
 * Codex goes on in its own thread, `codex exec resume <thread>` (T-243), one on Antigravity in its conversation, `agy -p
 * --conversation <id>` (T-253);
 * when that yields nothing → `qed draft` + `confidence: low`, `status: provisional`,
 * «восстановлено без сессии <дата>» in «Не проверено». SPEC §«Восстановление».
 */
import type { Command } from 'commander';
import { SECTION, type Task, humanDate, today } from '../shared/schema.js';
import { CONFIDENCE_LABEL, RECORD_FIELD_LABEL, RECORD_STATUS_LABEL, TASK_STATUS_LABEL, oneLine, sessionStateLabel, taskRef } from '../shared/labels.js';
import { listRecordsForTask, loadConfig, readRecord, readTask, recordExists, sessionsForTask, taskExists, writeRecord } from '../shared/store.js';
import path from 'node:path';
import { PACKAGE_ROOT, type RunSelfResult, runSelf } from '../shared/self.js';
import { type ClaudeRunner, parseHeadless, runClaude, spawnErrorText } from './claude.js';
import { agyErrorText, type AgyResumeRunner, parseAgyStream, runAgyResume } from './agy.js';
import { codexError, type CodexResumeRunner, runCodexResume } from './codex.js';
import { type TitleOf, appendToSection, listTasksSafe, noTitles, rootFrom, titleLookup } from './common.js';

export const RESUME_TIMEOUT_MS = 10 * 60_000;

export interface RecoverDeps {
  runner: ClaudeRunner;
  /** a session on Codex (T-243): its thread goes on with `codex exec resume` */
  codexRunner: CodexResumeRunner;
  /** a session on Antigravity (T-253): its conversation goes on with `agy -p --conversation` */
  agyRunner: AgyResumeRunner;
  draft: (root: string, task: string) => RunSelfResult;
  validate: (root: string, record: string) => RunSelfResult;
}

export type RecoverAction = 'skipped' | 'resumed' | 'drafted' | 'failed';

export interface RecoverItem {
  task: string;
  session: string | null;
  action: RecoverAction;
  record?: string;
  detail: string;
}

export function resumePrompt(task: string): string {
  return `Выполни /done для ${task}: напиши запись решения через qed draft и qed validate, не коммить`;
}

/**
 * The same for a thread of Codex (T-243): `codex exec` has no skills of QED (its sessions get them from the server,
 * `skills/extraRoots/set`), so the prompt names the skill's file.
 */
export function codexResumePrompt(task: string): string {
  const skill = path.join(PACKAGE_ROOT, 'skills', 'qed-done', 'SKILL.md');
  return `Выполни навык qed-done (его правила — в файле ${skill}) для ${task}: напиши запись решения через qed draft и qed validate, не коммить`;
}

/** The same for a conversation of Antigravity (T-253): a print run of agy has no slash commands of QED, the skill's file is named. */
export const agyResumePrompt = codexResumePrompt;

const defaultDeps: RecoverDeps = {
  runner: runClaude,
  codexRunner: runCodexResume,
  agyRunner: runAgyResume,
  draft: (root, task) => runSelf(['draft', task], { cwd: root, timeoutMs: 60_000 }),
  validate: (root, record) => runSelf(['validate', record], { cwd: root, timeoutMs: 120_000 }),
};

/** New record ids after an action (or an existing draft that became ≠ draft). */
function appeared(root: string, task: string, before: Map<string, string>): string | null {
  for (const r of listRecordsForTask(root, task)) {
    const prevStatus = before.get(r.id);
    if (prevStatus === undefined) return r.id;
    if (prevStatus === 'draft' && r.status !== 'draft') return r.id;
  }
  return null;
}

/** A session id in a human line: its first block is enough to tell sessions apart (the full id is in `--json`). */
export function shortSession(id: string): string {
  return id.split('-')[0] || id;
}

/** The agent a session ran on and where its conversation goes on (T-243, T-253); absent — Claude Code. */
interface DrivenRun {
  /** `codex` — `codex_thread`; `antigravity` — `agy_session` (agy's conversation) */
  agent: 'codex' | 'antigravity';
  /** the thread or conversation; undefined — none was written */
  conversation?: string;
  /** the model and level it ran on (Antigravity: a print run takes them again) */
  model?: string;
  effort?: string;
}

function drivenOf(f: { agent?: string; codex_thread?: string; agy_session?: string; agy_model?: string; agy_effort?: string }): DrivenRun | undefined {
  if (f.agent === 'codex') return { agent: 'codex', conversation: f.codex_thread };
  if (f.agent === 'antigravity') return { agent: 'antigravity', conversation: f.agy_session, model: f.agy_model, effort: f.agy_effort };
  return undefined;
}

/**
 * Eligibility: doing, no record ≠ draft, last session ended/crashed or absent; `driven` — that session ran on Codex
 * (T-241) or Antigravity (T-253), with the conversation it went on with.
 */
function eligibility(root: string, t: Task): { ok: boolean; session: string | null; why: string; driven?: DrivenRun } {
  if (t.status !== 'doing') return { ok: false, session: null, why: `задача ${TASK_STATUS_LABEL[t.status]} — восстанавливать нечего` };
  const done = listRecordsForTask(root, t.id).find((r) => r.status !== 'draft');
  if (done) return { ok: false, session: null, why: `уже есть запись ${taskRef(done.id, done.title)} (${RECORD_STATUS_LABEL[done.status]})` };
  const files = sessionsForTask(root, t.id);
  const last = files[0];
  if (last) {
    const s = shortSession(last.session_id);
    const driven = drivenOf(last);
    if (last.state === 'ended') return { ok: true, session: last.session_id, why: `сессия ${s} закончилась`, driven };
    if (last.state === 'crashed') return { ok: true, session: last.session_id, why: `процесс сессии ${s} упал`, driven };
    return { ok: false, session: last.session_id, why: `сессия ${s} ещё идёт — ${sessionStateLabel(last) ?? last.state}` };
  }
  const fromCard = t.sessions[t.sessions.length - 1] ?? null;
  return { ok: true, session: fromCard, why: fromCard ? `файла сессии ${shortSession(fromCard)} нет` : 'сессий не было' };
}

/** «D-… «выбор»»; the number alone when the record does not parse. */
function recordRef(root: string, id: string): string {
  try {
    return taskRef(id, readRecord(root, id).title);
  } catch {
    return id;
  }
}

/** First line of a subprocess output, for a detail. */
function firstLine(s: string, max: number): string {
  return oneLine(s.trim().split(/\r?\n/)[0] ?? '').slice(0, max);
}

function fallbackDraft(root: string, task: string, deps: RecoverDeps, reason: string): RecoverItem {
  const before = new Map(listRecordsForTask(root, task).map((r) => [r.id, r.status]));
  const d = deps.draft(root, task);
  if (d.code !== 0) {
    const said = firstLine(d.stderr || d.stdout, 200);
    return { task, session: null, action: 'failed', detail: `${reason}; черновик не создан: qed draft вышел с кодом ${d.code}${said ? `: ${said}` : ''}` };
  }
  let id = appeared(root, task, before);
  if (!id) {
    const m = /D-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?/.exec(d.stdout);
    if (m && recordExists(root, m[0])) id = m[0];
  }
  if (!id) return { task, session: null, action: 'failed', detail: `${reason}; qed draft не создал запись` };
  const r = readRecord(root, id);
  writeRecord(root, {
    ...r,
    confidence: 'low',
    status: 'provisional',
    body: appendToSection(r.body, SECTION.unverified, `восстановлено без сессии ${humanDate(today())}`),
  });
  const marks = `${RECORD_STATUS_LABEL.provisional}, ${RECORD_FIELD_LABEL.confidence} ${CONFIDENCE_LABEL.low}`;
  return { task, session: null, action: 'drafted', record: id, detail: `${reason}; создан черновик ${id} (${marks}) — допиши его и проверь (qed validate)` };
}

export function recoverTask(root: string, t: Task, deps: RecoverDeps): RecoverItem {
  const e = eligibility(root, t);
  if (!e.ok) return { task: t.id, session: e.session, action: 'skipped', detail: e.why };
  if (!e.session) return fallbackDraft(root, t.id, deps, 'сессий не было — возобновлять нечего');
  // a conversation of Codex lives in Codex's own files: `claude --resume` would not find it (T-241) — Codex goes on with its thread
  if (e.driven?.agent === 'codex') {
    const thread = e.driven.conversation;
    return thread ? resumeCodex(root, t, e.session, thread, deps) : fallbackDraft(root, t.id, deps, `сессия ${shortSession(e.session)} шла на Codex, а её разговора Codex не записано — возобновлять нечего`);
  }
  // so does one of Antigravity (T-253): agy goes on with its conversation in the main sessions' profile
  if (e.driven?.agent === 'antigravity') {
    const d = e.driven;
    return d.conversation ? resumeAgy(root, t, e.session, d, deps) : fallbackDraft(root, t.id, deps, `сессия ${shortSession(e.session)} шла на Antigravity, а её разговора Antigravity не записано — возобновлять нечего`);
  }

  const before = new Map(listRecordsForTask(root, t.id).map((r) => [r.id, r.status]));
  // model/effort from config.ai; the effort also in CLAUDE_CODE_EFFORT_LEVEL, as in `qed link`: Claude Code ranks the
  // variable above `--effort`, so one pinned in the user's environment would win over the flag
  const { ai } = loadConfig(root);
  const r = deps.runner({
    cwd: root,
    timeoutMs: RESUME_TIMEOUT_MS,
    prompt: resumePrompt(t.id),
    args: ['--resume', e.session, '--output-format', 'json', ...(ai.model ? ['--model', ai.model] : []), ...(ai.effort ? ['--effort', ai.effort] : [])],
    env: ai.effort ? { CLAUDE_CODE_EFFORT_LEVEL: ai.effort } : undefined,
  });
  const parsed = parseHeadless(r.stdout);
  const s = shortSession(e.session);
  const id = appeared(root, t.id, before);
  if (id) {
    const v = deps.validate(root, id);
    const said = firstLine(v.stderr || v.stdout, 160);
    const vText = v.code === 0 ? 'проверка: нарушений нет' : `проверка не прошла (код ${v.code})${said ? `: ${said}` : ''}`;
    return { task: t.id, session: e.session, action: 'resumed', record: id, detail: `сессия ${s} возобновлена, запись ${recordRef(root, id)}; ${vText}` };
  }
  const why = r.timedOut
    ? `возобновлённая сессия ${s} не ответила за ${RESUME_TIMEOUT_MS / 60_000} мин`
    : r.spawnError
      ? `Claude не запустился: ${spawnErrorText(r.spawnError)}`
      : r.code !== 0
        ? `возобновление сессии ${s}: Claude вышел с кодом ${r.code}${parsed?.text ? ` (${oneLine(parsed.text).slice(0, 120)})` : ''}`
        : `сессия ${s} возобновлена, но запись не появилась`;
  return { ...fallbackDraft(root, t.id, deps, why), session: e.session };
}

/**
 * A session on Codex (T-243): its thread goes on in the task's folder and writes the record, as `claude --resume` does
 * for a session of Claude Code. Model and level — Codex's own: the thread keeps the ones it ran with.
 */
function resumeCodex(root: string, t: Task, session: string, thread: string, deps: RecoverDeps): RecoverItem {
  const before = new Map(listRecordsForTask(root, t.id).map((r) => [r.id, r.status]));
  const r = deps.codexRunner({ cwd: root, thread, prompt: codexResumePrompt(t.id), timeoutMs: RESUME_TIMEOUT_MS, model: '', effort: '' });
  const s = shortSession(session);
  const id = appeared(root, t.id, before);
  if (id) {
    const v = deps.validate(root, id);
    const said = firstLine(v.stderr || v.stdout, 160);
    const vText = v.code === 0 ? 'проверка: нарушений нет' : `проверка не прошла (код ${v.code})${said ? `: ${said}` : ''}`;
    return { task: t.id, session, action: 'resumed', record: id, detail: `разговор Codex сессии ${s} возобновлён, запись ${recordRef(root, id)}; ${vText}` };
  }
  const said = oneLine(codexError(r.stderr)).slice(0, 120);
  const why = r.timedOut
    ? `возобновлённый разговор Codex сессии ${s} не ответил за ${RESUME_TIMEOUT_MS / 60_000} мин`
    : r.spawnError
      ? `Codex не запустился: ${spawnErrorText(r.spawnError, 'codex')}`
      : r.code !== 0
        ? `возобновление разговора Codex сессии ${s}: Codex вышел с кодом ${r.code}${said ? ` (${said})` : ''}`
        : `разговор Codex сессии ${s} возобновлён, но запись не появилась`;
  return { ...fallbackDraft(root, t.id, deps, why), session };
}

/**
 * A session on Antigravity (T-253): its conversation goes on in the task's folder (`agy -p --conversation`) and writes
 * the record, on the model and level the session ran with.
 */
function resumeAgy(root: string, t: Task, session: string, d: DrivenRun, deps: RecoverDeps): RecoverItem {
  const before = new Map(listRecordsForTask(root, t.id).map((r) => [r.id, r.status]));
  const r = deps.agyRunner({ cwd: root, conversation: d.conversation!, prompt: agyResumePrompt(t.id), timeoutMs: RESUME_TIMEOUT_MS, model: d.model ?? '', effort: d.effort ?? '' });
  const s = shortSession(session);
  const id = appeared(root, t.id, before);
  if (id) {
    const v = deps.validate(root, id);
    const said = firstLine(v.stderr || v.stdout, 160);
    const vText = v.code === 0 ? 'проверка: нарушений нет' : `проверка не прошла (код ${v.code})${said ? `: ${said}` : ''}`;
    return { task: t.id, session, action: 'resumed', record: id, detail: `разговор Antigravity сессии ${s} возобновлён, запись ${recordRef(root, id)}; ${vText}` };
  }
  // agy exits 0 on a failed turn too: the status of its result says it
  const res = parseAgyStream(r.stdout);
  const said = oneLine((res && res.status !== 'SUCCESS' ? res.error : '') || agyErrorText(r.stderr)).slice(0, 120);
  const why = r.timedOut
    ? `возобновлённый разговор Antigravity сессии ${s} не ответил за ${RESUME_TIMEOUT_MS / 60_000} мин`
    : r.spawnError
      ? `Antigravity не запустился: ${spawnErrorText(r.spawnError, 'antigravity')}`
      : r.code !== 0 || said
        ? `возобновление разговора Antigravity сессии ${s}: agy ${r.code !== 0 ? `вышел с кодом ${r.code}` : 'вернул ошибку'}${said ? ` (${said})` : ''}`
        : `разговор Antigravity сессии ${s} возобновлён, но запись не появилась`;
  return { ...fallbackDraft(root, t.id, deps, why), session };
}

export function recoverTasks(root: string, opts: { task?: string; deps?: Partial<RecoverDeps> } = {}): RecoverItem[] {
  const deps: RecoverDeps = { ...defaultDeps, ...opts.deps };
  let tasks: Task[];
  if (opts.task) {
    if (!taskExists(root, opts.task)) throw new Error(`задача ${opts.task} не найдена`);
    tasks = [readTask(root, opts.task)];
  } else {
    tasks = listTasksSafe(root).tasks.filter((t) => t.status === 'doing');
  }
  return tasks.map((t) => recoverTask(root, t, deps));
}

export function renderRecover(items: RecoverItem[], titleOf: TitleOf = noTitles): string[] {
  if (!items.length) return [`нет задач ${TASK_STATUS_LABEL.doing} — восстанавливать нечего`];
  return items.map((x) => {
    const ref = taskRef(x.task, titleOf(x.task));
    switch (x.action) {
      case 'skipped':
        return `${ref}: пропуск — ${x.detail}`;
      case 'resumed':
        return `${ref}: ${x.detail}`;
      case 'drafted':
        return `${ref}: ${x.detail}`;
      case 'failed':
        return `${ref}: восстановление не удалось — ${x.detail}`;
    }
  });
}

export async function recoverCommand(program: Command, task: string | undefined, opts: { json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = rootFrom(program);
  if (task && !taskExists(root, task)) throw new ValidationFailure([`задача ${task} не найдена`]);
  const items = recoverTasks(root, { task });
  const failed = items.some((x) => x.action === 'failed');
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + '\n');
    if (failed) throw new ValidationFailure([]);
    return;
  }
  const lines = renderRecover(items, titleLookup(listTasksSafe(root).tasks));
  if (failed) throw new ValidationFailure(lines);
  process.stdout.write(lines.join('\n') + '\n');
}
