/**
 * Second opinion (T-072, D-2026-10-26-T070): `qed review T-NNN --run` — the snapshot, the task file, Codex,
 * Antigravity and Claude (T-241) in parallel, the state `.qed/review/T-NNN.json` of the main checkout and the answers next to it.
 *
 * One review of a task at a time: `.qed/review/T-NNN.lock` is made without replacing (its pid dead — taken over). The
 * state says «running» with this process's pid from the first moment: «Остановить» (`--stop`) kills its tree, a server
 * going down mid-run leaves a dead pid — read as stopped (store.ts). The models queue across processes (slots.ts); each
 * one's failure is its own line, the other one goes on; the review is ok when at least one answered. After each model the
 * project is looked at again (`projectSignature`): changed → the answer is marked `touched`.
 *
 * Rounds: a new review is round 1 and replaces the last one; `--round 2` — once, after round 1 has answers and
 * Claude's outcome (a blocker was fixed): its task carries round 1's findings and that outcome; a third — refused.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../../cli.js';
import type { HelperId } from '../../shared/api.js';
import { HELPER_IDS, REVIEW_TIMEOUT_MS } from '../../shared/api.js';
import { HELPER_LABEL, REVIEW_HELPER_STATUS_LABEL, REVIEW_STATUS_LABEL, oneLine, plural, shorten, taskRef } from '../../shared/labels.js';
import { findSection, nowIso, parseSections, taskKind, type ReviewHelperRun, type ReviewRun, type Task } from '../../shared/schema.js';
import {
  QED_DIR,
  createFileExclusive,
  ensureReviewDir,
  mainCheckoutOf,
  readRecord,
  readReview,
  readTask,
  recordExists,
  reviewDir,
  reviewFilePath,
  taskExists,
  taskRootFor,
  writeFileAtomic,
  writeReview,
} from '../../shared/store.js';
import { git, isRepo } from '../../shared/git.js';
import { readHelperSettings } from '../../shared/settings.js';
import { withoutCallerProvider } from '../../shared/callerenv.js';
import { isoCeilMs } from '../../shared/kill.js';
import { pidAlive, type ProcessMark } from '../proc.js';
import { CAPACITY_RE, countsLine, emptyCounts, failureKind, failureReason, lastWords, parseAnswer } from './answer.js';
import {
  AGY_NO_LOG_FLAG_RE,
  AGY_PROMPT,
  AGY_PROMPT_AGAIN,
  agyArgs,
  agyEnv,
  claudeReviewArgs,
  claudeReviewEnv,
  codexArgs,
  codexEventsReader,
  codexMcpServers,
  helperEnv,
  parseAgyOutput,
  parseClaudeOutput,
  runHelperProcess,
  watchAgyLog,
  type AgyLogSeen,
  type ProcResult,
} from './launch.js';
import { DIFF_FILE, DIFF_INLINE_MAX, TASK_FILE, buildTask, type PastRound, type RecordForTask } from './prompt.js';
import { acquireSlot } from './slots.js';
import {
  SnapshotError,
  exportTree,
  mainBranchOf,
  outDir,
  projectSignature,
  reviewSource,
  snapshotDiff,
  snapshotDir,
  snapshotStat,
  sweepSnapshots,
  type ReviewSource,
  type ReviewSourceKind,
} from './snapshot.js';

/** One round, a second one only after a fixed blocker — never a third. */
export const MAX_ROUND = 2;
/** agy's transient «Google is still checking the account»: tries with these pauses. */
const ELIGIBILITY_WAITS_MS = [5_000, 10_000];
/** A retry of agy needs at least this much of its time left. */
const RETRY_MIN_MS = 60_000;
/**
 * agy tries a request Google refused for want of capacity (503) up to 9 times over ~3 min. From this try of one request
 * the model is taken as overloaded and the run is cut (T-218; agy logs of 06–10.11.2026: of 3 runs of tries that
 * reached the 6th, one got through, at the 9th; the ones that stopped short of it got through by the 6th).
 */
export const AGY_BUSY_AT_ATTEMPT = 6;
/** The fallback model is started only with at least this much of the time left. */
const FALLBACK_MIN_MS = 5 * 60_000;

export interface RunReviewInput {
  /** any checkout of the project (`--repo`): the main one or the task's worktree */
  root: string;
  task: string;
  /** the models to run (connected and usable); the others — `skip` */
  helpers: HelperId[];
  /** models not run, with why (one line each) */
  skip?: Partial<Record<HelperId, string>>;
  /** Antigravity's model (`--model`); absent — agy's own default */
  agyModel?: string;
  /** Antigravity's model when Google has no capacity for `agyModel` (T-218); absent — the review gives up on it */
  agyFallback?: string;
  /** 2 — the second round; absent or 1 — a new review */
  round?: number;
  /** a line for a person as it happens (the command's text output) */
  echo?: (line: string) => void;
  /** time limits instead of REVIEW_TIMEOUT_MS (tests) */
  timeoutMs?: Partial<Record<HelperId, number>>;
  /** env of the models (default process.env, then without QED_*) */
  env?: NodeJS.ProcessEnv;
}

export interface ReviewPaths {
  mainRoot: string;
  taskRoot: string;
  snapshot: string;
  out: string;
}

export function reviewPaths(root: string, task: string): ReviewPaths {
  const mainRoot = mainCheckoutOf(root);
  return { mainRoot, taskRoot: taskRootFor(mainRoot, task), snapshot: snapshotDir(mainRoot, task), out: outDir(mainRoot, task) };
}

export const lockPath = (mainRoot: string, task: string) => reviewFilePath(mainRoot, `${task}.lock`);
export const taskFileName = (task: string, round: number) => `${task}.r${round}.task.md`;
export const answerName = (task: string, round: number, id: HelperId) => `${task}.r${round}.${id}.md`;
export const logName = (task: string, round: number, id: HelperId) => `${task}.r${round}.${id}.log`;

/** «3 мин» / «40 с». */
export function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : `${Math.round(s / 60)} мин`;
}

function readCard(taskRoot: string, task: string): Task {
  if (!taskExists(taskRoot, task)) throw new ValidationFailure([`задачи ${task} нет в этом проекте → проверь номер`]);
  try {
    return readTask(taskRoot, task);
  } catch (e) {
    throw new ValidationFailure([`карточка ${task} не читается: ${oneLine((e as Error).message)} → поправь её шапку`]);
  }
}

/** The task's card as the review needs it: in the work («doing»). */
export function requireReviewable(taskRoot: string, task: string): Task {
  const card = readCard(taskRoot, task);
  const ref = taskRef(card.id, card.title);
  if (card.status !== 'doing') throw new ValidationFailure([`${ref}: не в работе → второе мнение — только у задачи в работе`]);
  if (!isRepo(taskRoot)) throw new ValidationFailure([`${ref}: папка проекта не в git → второму мнению нужен git: из него снимается копия правок`]);
  return card;
}

// ---------- the lock -------------------------------------------------------------------------

interface LockFile {
  pid: number;
  at: string;
  /** ms: a moment `pid` surely was the holder — it wrote the lock itself (T-198); absent in older locks */
  pid_at?: number;
}

function readLock(file: string): LockFile | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockFile>;
    return typeof v.pid === 'number' ? { pid: v.pid, at: String(v.at ?? ''), ...(typeof v.pid_at === 'number' && Number.isFinite(v.pid_at) ? { pid_at: v.pid_at } : {}) } : null;
  } catch {
    return null;
  }
}

/** The pid of the review that holds the task's lock now; null — nobody (a lock of a dead process is a leftover). */
export function lockHolder(mainRoot: string, task: string): number | null {
  return lockMark(mainRoot, task)?.pid ?? null;
}

/**
 * The holder of the task's lock with the moment it surely ran (T-198): the lock's `pid_at`, an older lock — the end of
 * the second it was written in. null — nobody holds it.
 */
export function lockMark(mainRoot: string, task: string): ProcessMark | null {
  const l = readLock(lockPath(mainRoot, task));
  return l && pidAlive(l.pid) ? { pid: l.pid, at: l.pid_at ?? isoCeilMs(l.at) } : null;
}

function takeLock(mainRoot: string, task: string, ref: string): () => void {
  ensureReviewDir(mainRoot);
  const file = lockPath(mainRoot, task);
  const body = JSON.stringify({ pid: process.pid, at: nowIso(), pid_at: Date.now() } satisfies LockFile);
  for (let i = 0; i < 2; i++) {
    if (createFileExclusive(file, body)) return () => dropLock(file);
    const l = readLock(file);
    if (l && pidAlive(l.pid)) break;
    const aside = `${file}.stale-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(file, aside);
      fs.rmSync(aside, { force: true });
    } catch {
      /* another review took it over meanwhile: the next try tells */
    }
  }
  throw new ValidationFailure([`${ref}: второе мнение уже идёт → дождись его или останови (qed review ${task} --stop)`]);
}

function dropLock(file: string): void {
  const l = readLock(file);
  if (l && l.pid === process.pid) fs.rmSync(file, { force: true });
}

// ---------- the run --------------------------------------------------------------------------

/** The «Решение» of each record the task builds on: from its checkout, else the main one (merged after the fork). */
function recordsOf(card: Task, taskRoot: string, mainRoot: string): RecordForTask[] {
  const out: RecordForTask[] = [];
  for (const b of card.builds_on ?? []) {
    for (const where of [taskRoot, mainRoot]) {
      try {
        if (!recordExists(where, b.decision)) continue;
        const r = readRecord(where, b.decision);
        out.push({ id: r.id, title: r.title, decision: findSection(parseSections(r.body), 'Решение')?.content.trim() ?? '' });
        break;
      } catch {
        /* unreadable here: the other checkout, else left out */
      }
    }
  }
  return out;
}

/** Round 1 as round 2's task tells it: the findings of each model that answered, and Claude's outcome. */
function pastRound(mainRoot: string, prev: ReviewRun): PastRound {
  const findings: PastRound['findings'] = [];
  for (const h of prev.helpers) {
    if (!h.answer) continue;
    let text = '';
    try {
      text = fs.readFileSync(reviewFilePath(mainRoot, h.answer), 'utf8');
    } catch {
      continue;
    }
    findings.push({ helper: HELPER_LABEL[h.id], lines: parseAnswer(text).findings });
  }
  return { round: prev.round, findings, accepted: prev.outcome?.accepted ?? 0, rejected: prev.outcome?.rejected ?? 0, summary: prev.outcome?.summary ?? '' };
}

/** What round this run is, or the refusal. */
function roundOf(asked: number | undefined, prev: ReviewRun | null, task: string, ref: string): number {
  if (asked === undefined || asked === 1) return 1;
  if (!Number.isInteger(asked) || asked < 1) throw new ValidationFailure([`круг «${asked}» — бывает только 2 → qed review ${task} --round 2`]);
  if (asked > MAX_ROUND || (prev && prev.round >= MAX_ROUND)) throw new ValidationFailure([`${ref}: третьего круга нет — после второго замечания разбирает агент сам`]);
  if (!prev || prev.status !== 'ok') throw new ValidationFailure([`${ref}: второй круг — только после первого с ответами → сначала второе мнение (qed review ${task})`]);
  if (!prev.outcome) throw new ValidationFailure([`${ref}: итог первого круга не записан → сначала qed review ${task} --outcome --accepted N --rejected M`]);
  return asked;
}

/** The old answers of the task: a new review (round 1) clears every round, round 2 its own files. */
function clearAnswers(mainRoot: string, task: string, round: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(reviewDir(mainRoot));
  } catch {
    return;
  }
  const re = round === 1 ? new RegExp(`^${task}\\.r\\d+\\.`) : new RegExp(`^${task}\\.r${round}\\.`);
  for (const n of names) if (re.test(n)) fs.rmSync(path.join(reviewDir(mainRoot), n), { force: true });
}

function versionOf(id: HelperId, env: NodeJS.ProcessEnv): Promise<string> {
  return runHelperProcess(id, ['--version'], { cwd: process.cwd(), env, timeoutMs: 20_000 }).then((r) => {
    const m = /(\d+\.\d+(?:\.\d+)?(?:[-+.\w]*)?)/.exec(`${r.stdout}\n${r.stderr}`);
    return r.code === 0 && m ? m[1] : '';
  });
}

/**
 * The review of `i.task`: refusals (not in the work, no model, one running, a third round) throw ValidationFailure
 * before anything is written; a failure of the snapshot — Error after the state says why. Resolves to the final state.
 */
export async function runReview(i: RunReviewInput): Promise<ReviewRun> {
  const echo = i.echo ?? (() => undefined);
  const p = reviewPaths(i.root, i.task);
  const card = requireReviewable(p.taskRoot, i.task);
  const ref = taskRef(card.id, card.title);
  const skip = i.skip ?? {};
  const helpers = HELPER_IDS.filter((h) => i.helpers.includes(h));
  if (!helpers.length)
    throw new ValidationFailure([
      `${ref}: второе мнение не запущено — нет подключённых моделей → подключи Codex, Antigravity или Claude в настройках доски («Второе мнение»)`,
      ...Object.values(skip).filter((s): s is string => !!s),
    ]);
  const prevRun = readReview(p.mainRoot, i.task);
  if (prevRun?.status === 'running') throw new ValidationFailure([`${ref}: второе мнение уже идёт → дождись его или останови (qed review ${i.task} --stop)`]);
  const round = roundOf(i.round, prevRun, i.task, ref);
  const unlock = takeLock(p.mainRoot, i.task, ref);
  try {
    return await runLocked(i, p, card, ref, round, prevRun, helpers, skip, echo);
  } finally {
    unlock();
  }
}

async function runLocked(
  i: RunReviewInput,
  p: ReviewPaths,
  card: Task,
  ref: string,
  round: number,
  prev: ReviewRun | null,
  helpers: HelperId[],
  skip: Partial<Record<HelperId, string>>,
  echo: (line: string) => void,
): Promise<ReviewRun> {
  const kind = taskKind(card) === 'analysis' ? 'analysis' : 'code';
  const started = nowIso();
  const run: ReviewRun = {
    task: i.task,
    status: 'running',
    round,
    kind,
    started,
    pid: process.pid,
    // this process itself, alive: a process under its pid that starts later is another one
    pid_at: Date.now(),
    snapshot: '',
    base: '',
    helpers: HELPER_IDS.filter((h) => helpers.includes(h) || skip[h]).map((id): ReviewHelperRun =>
      helpers.includes(id) ? { id, status: 'waiting' } : { id, status: 'skipped', reason: shorten(skip[id] ?? '', 200) },
    ),
  };
  const save = () => writeReview(p.mainRoot, run);
  const failed = (e: unknown) => {
    clearAnswers(p.mainRoot, i.task, round);
    const why = e instanceof SnapshotError ? e.message : oneLine((e as Error).message);
    return finishRun(run, save, 'failed', `снимок правок не снят: ${shorten(why, 160)}`, echo, p);
  };

  // what the models would read, before anything is written (T-115): the task's own changes, from where its code is by
  // git; none — the models are not run and the last review stays as it was
  let src: ReviewSource;
  let stat = '';
  try {
    src = reviewSource(p.mainRoot, i.task);
    if (kind === 'code') stat = snapshotStat(src.cwd, src.base, src.tree);
  } catch (e) {
    return failed(e);
  }
  if (kind === 'code' && !stat.trim()) throw new ValidationFailure([`${ref}: второе мнение не запущено — ${noChangesWhy(src, p.mainRoot)}`]);

  clearAnswers(p.mainRoot, i.task, round);
  save();
  echo(`второе мнение ${ref}: круг ${round}, смотрят ${helpers.map((h) => HELPER_LABEL[h]).join(', ')}`);
  for (const h of run.helpers) if (h.status === 'skipped') echo(helperLine(h));
  try {
    sweepSnapshots(p.mainRoot, i.task);
  } catch {
    /* a folder of another task left for the next time */
  }

  let taskText: string;
  try {
    exportTree(src.cwd, src.tree, p.snapshot);
    run.snapshot = src.tree;
    run.base = src.base;
    taskText = writeTaskFiles(p, card, run, prev, src, stat);
  } catch (e) {
    return failed(e);
  }
  save();
  echo(`снимок правок: ${run.snapshot.slice(0, 12)} · ${SOURCE_WORDS[src.kind]} · ${p.snapshot}`);

  const env = i.env ?? process.env;
  let lastSig = projectSignature(src.cwd, p.mainRoot);
  const checkTouched = (h: ReviewHelperRun) => {
    let sig: string;
    try {
      sig = projectSignature(src.cwd, p.mainRoot);
    } catch {
      return;
    }
    if (sig === lastSig) return;
    lastSig = sig;
    h.touched = true;
    const note = `${HELPER_LABEL[h.id]}: пока смотрел, менялись файлы проекта, ветки или stash → сверь git status: если правил не ты, это модель`;
    h.reason = h.reason ? `${h.reason}; ${note}` : note;
  };

  await Promise.all(
    run.helpers
      .filter((h) => h.status === 'waiting')
      .map(async (h) => {
        let release: (() => void) | null = null;
        try {
          release = await acquireSlot(h.id, { task: i.task, env, onWait: () => echo(`${HELPER_LABEL[h.id]}: ${REVIEW_HELPER_STATUS_LABEL.waiting}`) });
          h.status = 'running';
          h.started = nowIso();
          if (h.id === 'antigravity' && i.agyModel) h.model = i.agyModel;
          save();
          const version = await versionOf(h.id, helperEnv(env)).catch(() => '');
          if (version) h.version = version;
          const limit = i.timeoutMs?.[h.id] ?? REVIEW_TIMEOUT_MS[h.id];
          const r =
            h.id === 'codex'
              ? await runCodex(p, run, h, taskText, limit, env, save)
              : h.id === 'claude'
                ? await runClaude(p, run, h, taskText, limit, env, save)
                : await runAgy(p, run, h, { model: i.agyModel, fallback: i.agyFallback }, limit, env, save);
          Object.assign(h, r);
        } catch (e) {
          h.status = 'failed';
          h.reason = failureReason(h.id, 'other', shorten(oneLine((e as Error).message), 120));
        } finally {
          release?.();
        }
        delete h.pid;
        delete h.pid_at;
        h.ended = nowIso();
        checkTouched(h);
        save();
        echo(helperLine(h));
      }),
  );

  const ok = run.helpers.some((h) => h.status === 'ok');
  return finishRun(run, save, ok ? 'ok' : 'failed', ok ? undefined : 'ни одна модель не ответила', echo, p);
}

function finishRun(run: ReviewRun, save: () => void, status: 'ok' | 'failed', reason: string | undefined, echo: (l: string) => void, p: ReviewPaths): ReviewRun {
  run.status = status;
  run.ended = nowIso();
  delete run.pid;
  delete run.pid_at;
  if (reason) run.reason = reason;
  for (const h of run.helpers)
    if (h.status === 'waiting' || h.status === 'running') {
      h.status = 'failed';
      h.reason = reason ?? 'не запущен';
      delete h.pid;
      delete h.pid_at;
    }
  save();
  echo(summaryLine(run));
  for (const h of run.helpers) if (h.answer) echo(`ответ ${HELPER_LABEL[h.id]}: ${reviewFilePath(p.mainRoot, h.answer)}`);
  return run;
}

/** «Codex: ответил за 3 мин — 2 серьёзных, 5 мелких» / «Antigravity: не ответил — …». */
export function helperLine(h: ReviewHelperRun): string {
  const name = HELPER_LABEL[h.id];
  const took = h.started && h.ended ? ` за ${duration(Date.parse(h.ended) - Date.parse(h.started))}` : '';
  if (h.status === 'ok') {
    const what = h.counts ? countsLine(h.counts) : 'ответ без итога';
    const notes = [
      SWITCHED_RE.exec(h.reason ?? '')?.[0] ?? '',
      h.touched ? 'менялись файлы проекта — ответ под сомнением' : '',
      h.reason?.includes('неполный') ? 'ответ неполный — кончилось время' : '',
    ].filter(Boolean);
    return `${name}: ${REVIEW_HELPER_STATUS_LABEL.ok}${took} — ${what}${notes.length ? ` (${notes.join('; ')})` : ''}`;
  }
  const why = h.reason ? ` — ${h.reason.startsWith(`${name}:`) ? h.reason.slice(name.length + 1).trim() : h.reason}` : '';
  return `${name}: ${REVIEW_HELPER_STATUS_LABEL[h.status]}${why}`;
}

/** «второе мнение: ответили — 1 блокирующее, 2 серьёзных» / «… ответа нет — ни одна модель не ответила». */
export function summaryLine(run: ReviewRun): string {
  if (run.status !== 'ok') return `второе мнение: ${REVIEW_STATUS_LABEL[run.status]}${run.reason ? ` — ${run.reason}` : ''}`;
  const total = emptyCounts();
  let any = false;
  for (const h of run.helpers)
    if (h.status === 'ok' && h.counts) {
      any = true;
      for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += h.counts[k];
    }
  return `второе мнение: ${REVIEW_STATUS_LABEL.ok} — ${any ? countsLine(total) : 'ответ без итога'}`;
}

/** «рабочая копия задачи» — where the snapshot came from, for the command's output. */
const SOURCE_WORDS: Record<ReviewSourceKind, string> = {
  worktree: 'рабочая копия задачи',
  branch: 'ветка задачи',
  start: 'основная папка от старта задачи',
  head: 'основная папка от последнего коммита',
};

/** Why there is nothing to review (the task's diff is empty), in words, with what to do. */
function noChangesWhy(src: ReviewSource, mainRoot: string): string {
  const main = mainBranchOf(mainRoot) || 'основную ветку';
  if (src.kind === 'branch') {
    const merged = src.branch ? git(['merge-base', '--is-ancestor', src.branch, 'HEAD'], mainRoot).code === 0 : false;
    return merged ? `ветка ${src.branch} уже влита в ${main}: правок задачи сверх неё нет` : `на ветке ${src.branch} нет правок от точки ответвления → сначала внеси правки`;
  }
  if (src.kind === 'worktree')
    return `в рабочей копии задачи нет правок от точки ответвления${src.branch ? ` ветки ${src.branch}` : ''}: ни коммитов, ни незакоммиченных файлов → сначала внеси правки`;
  if (src.kind === 'start') return 'в основной папке с начала задачи ничего не менялось, а правки, лежавшие там до неё, не её → сначала внеси правки';
  return 'в основной папке нет незакоммиченных правок и коммитов задачи → сначала внеси правки';
}

/** `.qed-review.md` (and a long diff's file) at the root of the snapshot, its copy in `.qed/review/`; the task's text. */
function writeTaskFiles(p: ReviewPaths, card: Task, run: ReviewRun, prev: ReviewRun | null, src: ReviewSource, stat: string): string {
  const records = recordsOf(card, p.taskRoot, p.mainRoot);
  const mainBranch = mainBranchOf(p.mainRoot);
  const source = { kind: src.kind, branch: src.branch };
  const past = run.round > 1 && prev ? pastRound(p.mainRoot, prev) : null;
  let text: string;
  if (run.kind === 'analysis') {
    const rel = `${QED_DIR}/analysis/${card.id}.md`;
    let analysis = '';
    // the snapshot's copy; a worktree without `.qed/` (made by hand) has none — the card's folder has it
    for (const dir of [p.snapshot, p.taskRoot])
      try {
        analysis = fs.readFileSync(path.join(dir, rel), 'utf8');
        break;
      } catch {
        /* no write-up: the card and the code are what there is */
      }
    text = buildTask({ task: card, kind: 'analysis', round: run.round, base: run.base, tree: run.snapshot, mainBranch, source, records, analysis, analysisPath: rel, past });
  } else {
    const diff = stat.trim() ? snapshotDiff(src.cwd, run.base, run.snapshot) : '';
    const diffInFile = diff.length > DIFF_INLINE_MAX;
    if (diffInFile) fs.writeFileSync(path.join(p.snapshot, DIFF_FILE), diff, 'utf8');
    text = buildTask({ task: card, kind: 'code', round: run.round, base: run.base, tree: run.snapshot, mainBranch, source, records, diff, stat, diffInFile, past });
  }
  fs.writeFileSync(path.join(p.snapshot, TASK_FILE), text, 'utf8');
  writeFileAtomic(reviewFilePath(p.mainRoot, taskFileName(card.id, run.round)), text);
  return text;
}

type HelperOutcome = Partial<ReviewHelperRun>;

function failedOutcome(id: HelperId, r: ProcResult, limitMs: number, extra = ''): HelperOutcome {
  if (r.timedOut) return { status: 'failed', reason: `${HELPER_LABEL[id]}: не ответил за ${duration(limitMs)} — остановлен` };
  const text = `${r.spawnError ?? ''}\n${extra}\n${r.stderr}\n${r.stdout}`;
  if (r.spawnError) return { status: 'failed', reason: failureReason(id, 'missing') };
  return { status: 'failed', reason: failureReason(id, failureKind(text), lastWords(`${extra}\n${r.stderr}`) || (r.code !== null ? `код выхода ${r.code}` : '')) };
}

/** An answer as the state keeps it: the file in `.qed/review/`, the counts when the answer has its ВЕРДИКТ line. */
function answered(p: ReviewPaths, run: ReviewRun, id: HelperId, text: string): HelperOutcome {
  const name = answerName(run.task, run.round, id);
  writeFileAtomic(reviewFilePath(p.mainRoot, name), text.endsWith('\n') ? text : `${text}\n`);
  const parsed = parseAnswer(text);
  const out: HelperOutcome = { status: 'ok', answer: name };
  if (parsed.counts) out.counts = parsed.counts;
  return out;
}

async function runCodex(p: ReviewPaths, run: ReviewRun, h: ReviewHelperRun, taskText: string, limitMs: number, env: NodeJS.ProcessEnv, save: () => void): Promise<HelperOutcome> {
  const cenv = helperEnv(env);
  const mcp = codexMcpServers(cenv);
  fs.mkdirSync(p.out, { recursive: true });
  const answerAbs = path.join(p.out, `codex.r${run.round}.md`);
  fs.rmSync(answerAbs, { force: true });
  const rel = path.relative(p.snapshot, answerAbs).replace(/\\/g, '/');
  const log = fs.openSync(reviewFilePath(p.mainRoot, logName(run.task, run.round, 'codex')), 'w');
  const events = codexEventsReader();
  let r: ProcResult;
  try {
    // read-only unless the person switched full access on in «Настройки» → «Второе мнение» (T-185); its model and level (T-243)
    const cs = readHelperSettings().codex;
    if (cs.model) h.model = cs.model;
    r = await runHelperProcess('codex', codexArgs(rel, mcp, cs.full_access, { model: cs.model, effort: cs.effort }), {
      cwd: p.snapshot,
      env: cenv,
      input: taskText,
      timeoutMs: limitMs,
      onPid: (pid) => {
        h.pid = pid;
        // its parent holds it now: the pid is its until Node sees the exit
        h.pid_at = Date.now();
        save();
      },
      onLine: (line) => {
        fs.writeSync(log, `${line}\n`);
        events.take(line);
      },
    });
    if (r.stderr) fs.writeSync(log, `\n--- stderr ---\n${r.stderr}\n`);
  } finally {
    fs.closeSync(log);
  }
  let text = '';
  try {
    text = fs.readFileSync(answerAbs, 'utf8').trim();
  } catch {
    text = events.result().lastMessage.trim();
  }
  if (text && !r.timedOut) return answered(p, run, 'codex', text);
  if (!r.timedOut && !r.spawnError && r.code === 0) return { status: 'failed', reason: `${HELPER_LABEL.codex}: ответа нет` };
  return failedOutcome('codex', r, limitMs, events.result().error);
}

/**
 * Claude (T-241): a clean `claude -p` in the snapshot, the task through stdin, only reading (launch.ts). The environment
 * without QED_* and the caller's provider (its address must not take the subscription's token), QED's hooks off.
 */
async function runClaude(p: ReviewPaths, run: ReviewRun, h: ReviewHelperRun, taskText: string, limitMs: number, env: NodeJS.ProcessEnv, save: () => void): Promise<HelperOutcome> {
  const { model, effort } = readHelperSettings().claude;
  const cenv = helperEnv(withoutCallerProvider(env), { QED_HOOK_SKIP: '1', ...claudeReviewEnv(effort) });
  if (model) h.model = model;
  const log = fs.openSync(reviewFilePath(p.mainRoot, logName(run.task, run.round, 'claude')), 'w');
  let r: ProcResult;
  try {
    r = await runHelperProcess('claude', claudeReviewArgs(model, effort), {
      cwd: p.snapshot,
      env: cenv,
      input: taskText,
      timeoutMs: limitMs,
      onPid: (pid) => {
        h.pid = pid;
        h.pid_at = Date.now();
        save();
      },
      onLine: (line) => fs.writeSync(log, `${line}\n`),
    });
    if (r.stderr) fs.writeSync(log, `\n--- stderr ---\n${r.stderr}\n`);
  } finally {
    fs.closeSync(log);
  }
  const out = parseClaudeOutput(r.stdout);
  const text = out?.result.trim() ?? '';
  if (out && !out.isError && text && !r.timedOut) return answered(p, run, 'claude', text);
  if (out && !out.isError && !text && !r.timedOut) return { status: 'failed', reason: `${HELPER_LABEL.claude}: ответа нет` };
  return failedOutcome('claude', r, limitMs, out?.isError ? text : '');
}

// ---------- Antigravity: its failures in words (T-218) ----------------------------------------------

const AG = HELPER_LABEL.antigravity;
const PICK_MODEL = 'выбери другую модель в настройках («Второе мнение»)';

/** «gemini-3.8-flash-high перегружена у Google — ответила gemini-4-argon-high» — the note of an answer of the fallback. */
const switchedNote = (busy: readonly string[], to: string) => `${busy.join(', ')} перегружена у Google — ответила ${to}`;
const SWITCHED_RE = /\S+ перегружена у Google — ответила \S+/;

/** Google had no capacity for the models tried (503). */
function busyReason(busy: readonly string[]): string {
  if (busy.length > 1) return `${AG}: у Google нет мощностей ни для ${busy[0]}, ни для запасной ${busy[1]} (ответ 503) → повтори позже`;
  return `${AG}: у Google нет мощностей для ${busy[0]} (ответ 503) → повтори позже или ${PICK_MODEL}`;
}

/** «; Google 6 раз отвечал «нет мощностей» (503)» — the refusals agy retried on the way; '' — none. */
const busyNote = (n: number) => (n ? `; Google ${n} ${plural(n, ['раз', 'раза', 'раз'])} отвечал «нет мощностей» (503)` : '');

/**
 * agy's print limit fired with no answer: the model did not finish in time. Its steps wait on Google: on 12.11.2026 the
 * first answer to «ответь OK» took 67–157 s on gemini-3.8-flash, 7–10 s on gemini-4 — the model is the lever.
 */
function slowReason(ms: number, model: string | undefined, busy: readonly string[], busyTries: number): string {
  const who = busy.length && model ? `запасная ${model}` : 'модель';
  return `${AG}: не ответил за ${duration(ms)} — ${who} не успела закончить${busyNote(busyTries)} → ${PICK_MODEL} или повтори позже`;
}

const NO_LOG: AgyLogSeen = { busy: 0, attempt: 0, lines: [] };

/**
 * agy on the snapshot until an answer in the format or a reason: Google with no capacity for the model (503, its own log
 * says so as it retries — cut at the try AGY_BUSY_AT_ATTEMPT, or agy gives up itself) → the fallback model once, if
 * there is time; agy's own error (exit 0 with `status: "ERROR"`) → that error as the reason, no retry; a plan or nothing
 * → once more with plainer words.
 */
async function runAgy(
  p: ReviewPaths,
  run: ReviewRun,
  h: ReviewHelperRun,
  models: { model?: string; fallback?: string },
  limitMs: number,
  env: NodeJS.ProcessEnv,
  save: () => void,
): Promise<HelperOutcome> {
  const deadline = Date.now() + limitMs;
  const logFile = reviewFilePath(p.mainRoot, logName(run.task, run.round, 'antigravity'));
  fs.writeFileSync(logFile, '', 'utf8');
  fs.mkdirSync(p.out, { recursive: true });
  let model = models.model;
  let prompt = AGY_PROMPT;
  let retried = false;
  let eligibility = 0;
  let lastText = '';
  let denied = false;
  let tries = 0;
  let withLog = true;
  /** the models Google had no capacity for, in their order */
  const busy: string[] = [];
  /** what agy said last and did not get to the point: kept for Claude next to the reason */
  const keepText = (o: HelperOutcome): HelperOutcome => {
    if (!lastText) return o;
    const name = answerName(run.task, run.round, 'antigravity');
    writeFileAtomic(reviewFilePath(p.mainRoot, name), `${lastText}\n`);
    return { ...o, answer: name };
  };
  for (;;) {
    const left = deadline - Date.now();
    const agyLog = path.join(p.out, `agy.r${run.round}.${++tries}.log`);
    fs.rmSync(agyLog, { force: true });
    const cut = new AbortController();
    const watch = withLog ? watchAgyLog(agyLog, { busyAt: AGY_BUSY_AT_ATTEMPT, onBusy: () => cut.abort() }) : null;
    let seen = NO_LOG;
    let r: ProcResult;
    try {
      r = await runHelperProcess('antigravity', agyArgs(prompt, model, left, withLog ? path.relative(p.snapshot, agyLog).replace(/\\/g, '/') : undefined), {
        cwd: p.snapshot,
        // anew before each start: a retry minutes later would find agy's update check due again (a window, T-114)
        env: agyEnv(env),
        timeoutMs: left,
        signal: cut.signal,
        onPid: (pid) => {
          h.pid = pid;
          // its parent holds it now: the pid is its until Node sees the exit
          h.pid_at = Date.now();
          save();
        },
      });
    } finally {
      seen = watch?.stop() ?? NO_LOG;
    }
    const head = [prompt === AGY_PROMPT ? 'запуск' : 'повтор', model ?? '', `код ${r.code ?? '—'}`, duration(r.ms), r.aborted ? 'остановлен: у Google нет мощностей' : ''].filter(Boolean).join(' · ');
    const journal = seen.lines.length ? `--- журнал agy ---\n${seen.lines.join('\n')}\n` : '';
    fs.appendFileSync(logFile, `--- ${head} ---\n${r.stdout}\n--- stderr ---\n${r.stderr}\n${journal}`, 'utf8');
    if (withLog && !r.aborted && !r.timedOut && AGY_NO_LOG_FLAG_RE.test(`${r.stderr}\n${r.stdout}`)) {
      withLog = false; // an agy without --log-file: the same run without it
      continue;
    }
    const out = parseAgyOutput(r.stdout, r.stderr);
    const text = out.response.trim();
    if (text) lastText = text;
    denied = !text && out.denied.length > 0;
    if (text && parseAnswer(text).formatted) {
      const res = answered(p, run, 'antigravity', text);
      const notes = [busy.length && model ? switchedNote(busy, model) : '', out.partial ? 'ответ неполный — кончилось время' : ''].filter(Boolean);
      if (notes.length) res.reason = `${AG}: ${notes.join('; ')}`;
      return res;
    }
    // no capacity at Google: cut by its log, or agy gave up itself (not when its print limit ended a turn that went on)
    const overloaded = !!r.aborted || (!r.timedOut && out.finished !== 'print_timeout' && CAPACITY_RE.test(`${out.error}\n${r.stderr}`));
    if (overloaded) {
      busy.push(model ?? 'модели по умолчанию');
      const next = models.fallback;
      if (next && !busy.includes(next) && deadline - Date.now() > FALLBACK_MIN_MS) {
        model = next;
        h.model = next;
        save();
        prompt = AGY_PROMPT;
        retried = false;
        continue;
      }
      return keepText({ status: 'failed', reason: busyReason(busy) });
    }
    if (r.spawnError) return failedOutcome('antigravity', r, limitMs);
    if (r.timedOut) {
      const f = failedOutcome('antigravity', r, limitMs);
      return keepText({ ...f, reason: `${f.reason}${busyNote(seen.busy)}` });
    }
    if (out.finished === 'print_timeout') return keepText({ status: 'failed', reason: slowReason(r.ms, model, busy, seen.busy) });
    const kind = failureKind(`${r.stderr}\n${out.error}\n${r.code !== 0 ? r.stdout : ''}`);
    if (kind === 'eligibility' && eligibility < ELIGIBILITY_WAITS_MS.length && deadline - Date.now() > RETRY_MIN_MS) {
      await new Promise((res) => setTimeout(res, ELIGIBILITY_WAITS_MS[eligibility++]));
      continue;
    }
    // agy said what went wrong (it exits 0 then too): that is the reason — plainer words would not help
    if (!text && (out.error || out.status === 'ERROR'))
      return keepText({ status: 'failed', reason: failureReason('antigravity', kind, shorten(oneLine(out.error), 120) || lastWords(r.stderr) || (r.code !== null ? `код выхода ${r.code}` : '')) });
    if (r.code !== 0 && !text) return failedOutcome('antigravity', r, limitMs);
    // a plan (or nothing) instead of the findings: once more with plainer words, then no answer
    if (!retried && deadline - Date.now() > RETRY_MIN_MS) {
      retried = true;
      prompt = AGY_PROMPT_AGAIN;
      continue;
    }
    const what = lastText ? 'вернул план вместо замечаний' : denied ? 'взялся за команду терминала, а в режиме плана она запрещена' : 'вернул пустой ответ';
    return keepText({ status: 'failed', reason: `${AG}: ответа нет — ${what}` });
  }
}
