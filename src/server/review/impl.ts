/**
 * `qed review T-NNN` (T-072, SPEC §«Команды CLI» server): the second opinion of Codex and Antigravity on the task's changes.
 *
 * - no flag — from a session of the board (env QED_PORT, its board shows this project): `POST /api/tasks/:id/review`
 *   — the server runs it in the background, the line says so, nothing waits; no such board — the review runs here
 *   (the connected models: `HelperRegistry.preflight()`, as the server does).
 * - `--run [--helpers codex,antigravity] [--agy-model <m>] [--skip <id>=<почему>]…` (hidden) — the work itself; the
 *   server starts it in the background, outside the project's queue.
 * - `--stop` — kills the running review's tree; the state says stopped.
 * - `--show [--take]` — for the skill: status, round, the snapshot's hash and folder, per model status, answer and
 *   counts; `--take` marks the answers taken (`delivered`) — the board stops showing «Разобрать».
 * - `--outcome --accepted N --rejected M [--summary "…"]` — Claude's verdict after the analysis.
 * - `--round 2` — the second round after a fixed blocker (once).
 * - `--after` — after the work (T-203, a request in the chat): the board's server orders it while Claude works and starts
 *   it when Claude offers to close the task; there is no such board — refused (nothing would start it later).
 *   `--stop` cancels an order.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../../cli.js';
import {
  DEFAULT_HOST,
  HELPER_IDS,
  ROUTES,
  isHelperId,
  type ErrorResponse,
  type HelperId,
  type RecentReposResponse,
  type ReviewRequest,
} from '../../shared/api.js';
import { HELPER_LABEL, REVIEW_STATUS_LABEL, oneLine, shorten, taskRef } from '../../shared/labels.js';
import { TASK_ID_RE, nowIso, type ReviewRun } from '../../shared/schema.js';
import { readHelperSettings } from '../../shared/settings.js';
import { helperCommand } from '../../shared/self.js';
import { readReview, readTask, requireRepoRoot, reviewFilePath, taskExists, writeReview } from '../../shared/store.js';
import { isoCeilMs, startedBy } from '../../shared/kill.js';
import { killProcess, killProcesses, pidAlive, type ProcessMark } from '../proc.js';
import { killHelperProcesses, runHelperProcess, helperEnv } from './launch.js';
import { MAX_ROUND, duration, helperLine, lockMark, lockPath, requireReviewable, reviewPaths, runReview, summaryLine, taskFileName } from './run.js';
import { ORDER_CANCELLED, endOrder } from './order.js';

export interface ReviewCliOptions {
  run?: boolean;
  stop?: boolean;
  show?: boolean;
  take?: boolean;
  outcome?: boolean;
  accepted?: string;
  rejected?: string;
  summary?: string;
  round?: string;
  /** after the work (T-203): ordered on the board, started when Claude offers to close the task */
  after?: boolean;
  helpers?: string;
  agyModel?: string;
  agyFallback?: string;
  skip?: string[];
  json?: boolean;
  /** `--repo` of the program */
  repo?: string;
}

/** How long `qed review` waits for each answer of the board server: it starts the review and answers at once. */
export const BOARD_TIMEOUT_MS = 30_000;

const print = (json: boolean, lines: string[], data: unknown) => {
  if (json) console.log(JSON.stringify(data, null, 2));
  else for (const l of lines) console.log(l);
};

export async function reviewCommand(task: string, o: ReviewCliOptions): Promise<void> {
  if (!TASK_ID_RE.test(task)) throw new ValidationFailure([`номер задачи «${task}» не вида T-001 → qed review T-001`]);
  const modes = (['run', 'stop', 'show', 'outcome'] as const).filter((k) => o[k]);
  if (modes.length > 1) throw new ValidationFailure([`укажи одно: ${modes.map((m) => `--${m}`).join(', ')} вместе не бывают`]);
  if (o.after && modes.length) throw new ValidationFailure([`--after — только для запуска второго мнения, с --${modes[0]} не бывает`]);
  if (o.after && o.round !== undefined) throw new ValidationFailure(['--after — только первый круг: второй круг запускают сразу (qed review T-001 --round 2)']);
  const root = o.repo ? path.resolve(o.repo) : requireRepoRoot(process.cwd());
  const round = parseRound(o.round);
  const json = !!o.json;
  switch (modes[0]) {
    case 'stop':
      return stopCommand(root, task, json);
    case 'show':
      return showCommand(root, task, json, !!o.take);
    case 'outcome':
      return outcomeCommand(root, task, o, json);
    case 'run':
      return runCommand(root, task, { helpers: parseHelpers(o.helpers), skip: parseSkip(o.skip), agyModel: o.agyModel?.trim() || undefined, agyFallback: o.agyFallback?.trim() || undefined, round }, json);
    default:
      return startCommand(root, task, round, json, !!o.after);
  }
}

function parseRound(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ROUND) throw new ValidationFailure([`круг «${v}» — бывает только 2 (второй круг после исправленного блокирующего замечания)`]);
  return n;
}

function parseHelpers(v: string | undefined): HelperId[] {
  if (v === undefined) return [...HELPER_IDS];
  const ids = v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = ids.filter((s) => !isHelperId(s));
  if (bad.length) throw new ValidationFailure([`модели ${bad.join(', ')} нет → бывают: ${HELPER_IDS.join(', ')}`]);
  return ids as HelperId[];
}

function parseSkip(v: string[] | undefined): Partial<Record<HelperId, string>> {
  const out: Partial<Record<HelperId, string>> = {};
  for (const item of v ?? []) {
    const m = /^([a-z]+)=([\s\S]*)$/.exec(item);
    if (!m || !isHelperId(m[1])) throw new ValidationFailure([`--skip ${item}: нужно <модель>=<почему>, модели — ${HELPER_IDS.join(', ')}`]);
    out[m[1]] = oneLine(m[2]) || 'пропущен';
  }
  return out;
}

// ---------- the work ---------------------------------------------------------------------------

interface RunArgs {
  helpers: HelperId[];
  skip: Partial<Record<HelperId, string>>;
  agyModel?: string;
  agyFallback?: string;
  round?: number;
  /** the caller reads the answers from this output (a run without the board): the board must not type `/qed-review` too */
  taken?: boolean;
}

async function runCommand(root: string, task: string, a: RunArgs, json: boolean): Promise<void> {
  const helpers = a.helpers.filter((h) => !a.skip[h]);
  // POSIX: `--stop` sends SIGTERM first — the models run in groups of their own and go with this process
  const onSignal = () => {
    killHelperProcesses();
    process.off('SIGTERM', onSignal);
    process.kill(process.pid, 'SIGTERM'); // the default action now: the process ends as killed
  };
  if (process.platform !== 'win32') process.once('SIGTERM', onSignal);
  try {
    let run = await runReview({ root, task, helpers, skip: a.skip, agyModel: a.agyModel, agyFallback: a.agyFallback, round: a.round, echo: json ? undefined : (l) => console.log(l) });
    if (a.taken && run.status === 'ok') run = writeReview(reviewPaths(root, task).mainRoot, { ...run, delivered: nowIso() });
    if (json) console.log(JSON.stringify({ review: run }, null, 2));
    if (run.status !== 'ok') throw new Error(run.reason ? `второе мнение: ${REVIEW_STATUS_LABEL[run.status]} — ${run.reason}` : `второе мнение: ${REVIEW_STATUS_LABEL[run.status]}`);
  } finally {
    if (process.platform !== 'win32') process.off('SIGTERM', onSignal);
  }
}

/**
 * `qed review T-NNN` without a flag: the board server of this project runs it in the background; no such server — here,
 * with the models the registry calls usable now. `after` (T-203) — the board orders it while Claude works; no board —
 * refused: only the board's server starts an order when the work ends.
 */
async function startCommand(root: string, task: string, round: number | undefined, json: boolean, after = false): Promise<void> {
  const p = reviewPaths(root, task);
  const card = requireReviewable(p.taskRoot, task);
  const ref = taskRef(card.id, card.title);
  const port = boardPort();
  if (port) {
    const board = await reviewOnBoard(port, p.mainRoot, task, round, BOARD_TIMEOUT_MS, after);
    if (board?.status === 'queued') {
      const lines = [
        `второе мнение ${ref} заказано: ${watching(board)} посмотрят, когда ты закончишь работу строкой «Тебе: закрыть задачу — кнопка «Готово»…»`,
        'ответы придут в эту сессию командой /qed-review',
      ];
      print(json, lines, { review: board, board: true });
      return;
    }
    if (board) {
      const lines = [`второе мнение ${ref} идёт на доске: смотрят ${watching(board)}`, ...skippedLines(board), 'ответы придут в эту сессию командой /qed-review'];
      print(json, lines, { review: board, board: true });
      return;
    }
  }
  if (after)
    throw new ValidationFailure([
      `${ref}: второе мнение после работы заказывает доска, а её у этой сессии нет`,
      `→ в конце работы, перед строкой закрытия: qed review ${task}`,
    ]);
  const pre = await localPreflight();
  const ok = pre.filter((x) => x.ok).map((x) => x.id);
  const skip: Partial<Record<HelperId, string>> = {};
  for (const x of pre) if (!x.ok) skip[x.id] = x.reason ?? `${HELPER_LABEL[x.id]}: не готов`;
  const agy = pre.find((x) => x.id === 'antigravity' && x.ok);
  await runCommand(root, task, { helpers: ok, skip, agyModel: agy?.model, agyFallback: agy?.fallback, round, taken: true }, json);
}

const watching = (r: ReviewRun) =>
  r.helpers
    .filter((h) => h.status !== 'skipped')
    .map((h) => HELPER_LABEL[h.id])
    .join(', ') || 'никто';

const skippedLines = (r: ReviewRun) => r.helpers.filter((h) => h.status === 'skipped').map(helperLine);

/** env QED_PORT of a session of the board; null — not set or not a port. */
export function boardPort(v: string | undefined = process.env.QED_PORT): number | null {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

const rootKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * Asks the board server on `port` to run the review: its board must show this project (`GET /api/repos`, as `qed new`
 * checks it). The started review; null — no server there or another project open (the caller runs it itself). A refusal
 * of the server (not in the work, no models, one running) — ValidationFailure with its lines.
 */
export async function reviewOnBoard(port: number, mainRoot: string, task: string, round?: number, timeoutMs = BOARD_TIMEOUT_MS, after = false): Promise<ReviewRun | null> {
  const base = `http://${DEFAULT_HOST}:${port}`;
  let res: Response;
  try {
    const repos = await fetch(`${base}${ROUTES.repos}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (repos.status !== 200) return null;
    const current = ((await repos.json()) as Partial<RecentReposResponse>).current;
    if (typeof current !== 'string' || rootKey(current) !== rootKey(mainRoot)) return null;
    const body: ReviewRequest = { repo: mainRoot, ...(round === 2 ? { round: 2 as const } : {}), ...(after ? { after: true } : {}) };
    res = await fetch(`${base}${ROUTES.tasks}/${encodeURIComponent(task)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  let answer: unknown = null;
  try {
    answer = await res.json();
  } catch {
    answer = null;
  }
  if (res.status === 202 || res.status === 200) {
    const run = answer && typeof answer === 'object' && 'review' in answer ? (answer as { review: ReviewRun }).review : (answer as ReviewRun | null);
    return run && typeof run === 'object' && Array.isArray(run.helpers) ? run : null;
  }
  const e = (answer ?? {}) as Partial<ErrorResponse> & { messages?: string[] };
  const lines = [...(e.error ? [e.error] : []), ...(e.details ?? []), ...(e.messages ?? [])].filter((l) => typeof l === 'string' && l.trim());
  if (res.status === 409 || res.status === 400 || res.status === 404) throw new ValidationFailure(lines.length ? lines : [`доска отказала (код ${res.status})`]);
  throw new Error(lines[0] ?? `сервер доски ответил кодом ${res.status} — второе мнение не запущено`);
}

export interface LocalPreflight {
  id: HelperId;
  ok: boolean;
  reason?: string;
  model?: string;
  fallback?: string;
}

/**
 * The models this PC may run now, without a server: the registry's own check (T-072 helpers, the same the server asks);
 * it fails — the least: connected in the settings and the program starts (`--version`).
 */
export async function localPreflight(): Promise<LocalPreflight[]> {
  try {
    const { HelperRegistry } = await import('../helpers/registry.js');
    const reg = new HelperRegistry({ log: () => undefined, broadcast: () => undefined });
    try {
      return (await reg.preflight()).map((x) => ({
        id: x.id,
        ok: x.ok,
        ...(x.reason ? { reason: x.reason } : {}),
        ...(x.model ? { model: x.model } : {}),
        ...(x.fallback ? { fallback: x.fallback } : {}),
      }));
    } finally {
      reg.dispose();
    }
  } catch {
    const s = readHelperSettings();
    const out: LocalPreflight[] = [];
    for (const id of HELPER_IDS) {
      if (!s[id].enabled) continue;
      const r = await runHelperProcess(id, ['--version'], { cwd: process.cwd(), env: helperEnv(), timeoutMs: 20_000 });
      out.push(r.code === 0 ? { id, ok: true, ...(id === 'antigravity' && s.antigravity.model ? { model: s.antigravity.model } : {}) } : { id, ok: false, reason: `${HELPER_LABEL[id]}: программа не запускается (${helperCommand(id).cmd})` });
    }
    return out;
  }
}

// ---------- stop ------------------------------------------------------------------------------

async function stopCommand(root: string, task: string, json: boolean): Promise<void> {
  const p = reviewPaths(root, task);
  const ref = refOf(p.taskRoot, task);
  const run = await stopReview(p.mainRoot, task);
  if (!run) throw new ValidationFailure([`${ref}: второе мнение сейчас не идёт — останавливать нечего`]);
  print(json, [`второе мнение ${ref}: ${REVIEW_STATUS_LABEL[run.status]}`], { review: run });
}

/**
 * Kills the running review of `task` (its `qed review --run` process with the models — the whole tree) and writes
 * «stopped». null — none is running. A review that ended meanwhile keeps its own state.
 */
export async function stopReview(mainRoot: string, task: string): Promise<ReviewRun | null> {
  const before = readReview(mainRoot, task);
  // an order (T-203): nothing runs yet — cancelled
  if (before?.status === 'queued') return endOrder(mainRoot, task, ORDER_CANCELLED) ?? readReview(mainRoot, task);
  // «running» says only that some process has this pid: a long-dead review's pid may name another program by now —
  // killed is only a process that started by the moment the review's own process wrote down (T-198); an older state
  // without it — the end of the second it started in
  const mark: ProcessMark | null = before?.status === 'running' && before.pid ? { pid: before.pid, at: before.pid_at ?? isoCeilMs(before.started) } : lockMark(mainRoot, task);
  if (!mark) return null;
  const pause = () => new Promise((r) => setTimeout(r, 100));
  if (startedBy(mark)) {
    // POSIX: SIGTERM first — the review takes its models along (they run in groups of their own)
    try {
      process.kill(mark.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
    for (let i = 0; i < 20 && pidAlive(mark.pid); i++) await pause();
  }
  if (await killProcess(mark.pid, mark.at)) for (let i = 0; i < 50 && pidAlive(mark.pid); i++) await pause();
  await killProcesses((before?.helpers ?? []).flatMap((h) => (h.pid && h.pid_at ? [{ pid: h.pid, at: h.pid_at }] : [])));
  const now = readReview(mainRoot, task);
  if (now && now.status !== 'running' && now.status !== 'stopped') return now; // it ended on its own just before
  const reason = 'остановлено человеком';
  const base: ReviewRun = now ?? before ?? { task, status: 'stopped', round: 1, kind: 'code', started: nowIso(), snapshot: '', base: '', helpers: [] };
  const stopped: ReviewRun = {
    ...base,
    status: 'stopped',
    ended: nowIso(),
    reason,
    helpers: base.helpers.map((h) => (h.status === 'running' || h.status === 'waiting' || (h.status === 'stopped' && !h.ended) ? { ...h, status: 'stopped' as const, reason, ended: nowIso() } : h)),
  };
  delete stopped.pid;
  delete stopped.pid_at;
  for (const h of stopped.helpers) {
    delete h.pid;
    delete h.pid_at;
  }
  writeReview(mainRoot, stopped);
  try {
    fs.rmSync(lockPath(mainRoot, task), { force: true });
  } catch {
    /* the next review takes a dead lock over */
  }
  return stopped;
}

// ---------- show / take -----------------------------------------------------------------------

function refOf(taskRoot: string, task: string): string {
  try {
    return taskExists(taskRoot, task) ? taskRef(task, readTask(taskRoot, task).title) : task;
  } catch {
    return task;
  }
}

export interface ReviewShow {
  review: ReviewRun | null;
  /** the folder of the snapshot the models read; null — gone (read its files with `git show <snapshot>:<path>`) */
  snapshot_dir: string | null;
  /** the task they got */
  task_file: string | null;
  /** absolute paths of the answers by model */
  answers: Partial<Record<HelperId, string>>;
  running: boolean;
}

export function showReview(root: string, task: string): ReviewShow {
  const p = reviewPaths(root, task);
  const review = readReview(p.mainRoot, task);
  const answers: Partial<Record<HelperId, string>> = {};
  for (const h of review?.helpers ?? []) if (h.answer) answers[h.id] = reviewFilePath(p.mainRoot, h.answer);
  const taskFile = review ? reviewFilePath(p.mainRoot, taskFileName(task, review.round)) : null;
  return {
    review,
    snapshot_dir: review && fs.existsSync(p.snapshot) ? p.snapshot : null,
    task_file: taskFile && fs.existsSync(taskFile) ? taskFile : null,
    answers,
    running: review?.status === 'running',
  };
}

function showCommand(root: string, task: string, json: boolean, take: boolean): void {
  const p = reviewPaths(root, task);
  let s = showReview(root, task);
  if (take && s.review && s.review.status === 'ok' && !s.review.delivered) {
    writeReview(p.mainRoot, { ...s.review, delivered: nowIso() });
    s = showReview(root, task);
  }
  const ref = refOf(p.taskRoot, task);
  const r = s.review;
  if (!r) {
    print(json, [`второго мнения у ${ref} ещё не было`], s);
    return;
  }
  const lines: string[] = [];
  const when = r.ended ?? r.started;
  lines.push(`второе мнение ${ref}: ${REVIEW_STATUS_LABEL[r.status]} · круг ${r.round} · ${when.slice(11, 16)}${r.status === 'running' ? ` · идёт ${duration(Date.now() - Date.parse(r.started))}` : ''}`);
  if (r.status === 'queued') {
    lines.push(`заказано в ${r.started.slice(11, 16)}: ${watching(r)} посмотрят, когда агент предложит закрыть задачу (отменить — qed review ${task} --stop)`);
    print(json, lines, s);
    return;
  }
  if (r.status !== 'running') lines.push(summaryLine(r));
  if (r.snapshot) lines.push(`снимок: ${r.snapshot} (от ${r.base.slice(0, 12)})`);
  lines.push(s.snapshot_dir ? `папка снимка: ${s.snapshot_dir}` : r.snapshot ? `папки снимка нет — файлы снимка: git show ${r.snapshot.slice(0, 12)}:<путь>` : 'снимка нет');
  if (s.task_file) lines.push(`задание моделям: ${s.task_file}`);
  for (const h of r.helpers) {
    lines.push(helperLine(h));
    if (s.answers[h.id]) lines.push(`  ответ: ${s.answers[h.id]}`);
  }
  if (r.outcome) lines.push(`итог разбора: принято ${r.outcome.accepted}, отклонено ${r.outcome.rejected}${r.outcome.summary ? ` — ${r.outcome.summary}` : ''}`);
  else if (r.status === 'ok') lines.push(`итог разбора не записан (qed review ${task} --outcome --accepted N --rejected M --summary "…")`);
  print(json, lines, s);
}

// ---------- outcome ---------------------------------------------------------------------------

function count(v: string | undefined, what: string): number {
  const n = Number(v);
  if (v === undefined || v.trim() === '' || !Number.isInteger(n) || n < 0) throw new ValidationFailure([`${what}: нужно целое число от 0 (--${what === 'принято' ? 'accepted' : 'rejected'} N)`]);
  return n;
}

function outcomeCommand(root: string, task: string, o: ReviewCliOptions, json: boolean): void {
  const accepted = count(o.accepted, 'принято');
  const rejected = count(o.rejected, 'отклонено');
  const summary = o.summary !== undefined ? shorten(oneLine(o.summary), 300) : '';
  const p = reviewPaths(root, task);
  const ref = refOf(p.taskRoot, task);
  const r = readReview(p.mainRoot, task);
  if (!r) throw new ValidationFailure([`${ref}: второго мнения не было — записывать итог не к чему`]);
  if (r.status === 'running' || r.status === 'queued') throw new ValidationFailure([`${ref}: второе мнение ещё ${r.status === 'queued' ? 'не началось' : 'идёт'} → итог — после ответов`]);
  if (r.status !== 'ok') throw new ValidationFailure([`${ref}: второе мнение без ответов (${REVIEW_STATUS_LABEL[r.status]}) — разбирать нечего`]);
  const next: ReviewRun = { ...r, delivered: r.delivered ?? nowIso(), outcome: { accepted, rejected, at: nowIso(), ...(summary ? { summary } : {}) } };
  writeReview(p.mainRoot, next);
  print(json, [`итог разбора записан: принято ${accepted}, отклонено ${rejected}${summary ? ` — ${summary}` : ''}`], { review: next });
}
