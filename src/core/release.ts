/**
 * core: the release of a project after «Готово» (SPEC §«Классы и настройки» «Выкладка», §«Команды CLI» `release`, T-067).
 *
 * `release` of config.yaml says what a closing does after its merge: nothing more (`merge` — «только слияние»), or a
 * command — mostly a script of the project in git — run in the main checkout under the merge lock, so the main
 * checkout does not change under it and two releases never run at once. The script is the project's own: it decides by
 * the files the merge brought (`git diff --name-only $QED_RELEASE_BASE $QED_RELEASE_HEAD`; no base — release
 * everything) what to build, install, push; it names its steps with lines `::step <название>` (the card names the one
 * that broke) and what people must hear with `::note <текст>` (QED's own: «перезапусти QED — сервер менялся»: QED never
 * restarts its server itself). The result is `.qed/release/T-NNN.json` — the card shows it, the server keeps the task's
 * session while it runs or after it failed — and the whole output `.qed/release/T-NNN.log`.
 *
 * Nobody edits the section by hand: `qed release set` writes it (Claude, on the person's words). In a task's worktree
 * the change goes with the task's branch; in the main checkout (a chat) it is committed at once with the script.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { git, headHash, isAncestor, isRepo } from '../shared/git.js';
import { killChild } from '../shared/kill.js';
import { RELEASE_MANUAL_LABEL, RELEASE_MODE_LABEL, RELEASE_STATUS_LABEL, oneLine, releaseSummary, shorten, taskRef } from '../shared/labels.js';
import { CONFIG_FILE, RELEASE_TIMEOUT_SEC, type ReleaseConfig, type ReleaseMode, type ReleaseRun, type ReleaseStatus, nowIso } from '../shared/schema.js';
import { QED_DIR, clearActiveMerge, ensureReleaseDir, listReleases, loadConfig, mainCheckoutOf, readRelease, readTask, releaseLogPath, taskExists, writeRelease, writeReleaseConfig } from '../shared/store.js';
import { TRUST_STEP, trustCommands, untrustedCommands, untrustedLine } from '../shared/trust.js';
import { needsRelease } from '../shared/glob.js';
import { fileList, refuse } from './common.js';
import { commitPaths } from './log.js';
import { LOCK_BUSY, acquireMergeLock, mainBusyReason, mergeLockWaitMs, takeOverMergeLock } from './merge.js';
import { landedCloseRequests, missingReleaseOutcome, readClose, recordReleaseAttempt, siblingRelease, UNKNOWN_RELEASE, type CloseRequest } from './close-request.js';
import { diffBase, isInside, repoInfo } from './repo.js';

/** A line of the script's output naming the step it starts. */
export const STEP_RE = /^::step\s+(.+?)\s*$/;
/** A line of the script's output for people: the closing repeats it, the card shows it. */
export const NOTE_RE = /^::note\s+(.+?)\s*$/;

export const RELEASE_COMMAND_MAX = 500;
export const RELEASE_SUMMARY_MAX = 120;
/** the output lines a failed release prints into the session (the whole output is in the log file) */
const TAIL_LINES = 30;
const NOTES_MAX = 5;
/** the step a script that names none is in */
export const DEFAULT_STEP = 'команда выкладки';

/** Do these files need a release: any of them outside `skip`. */
export { needsRelease };

/** Files of the merge range `base..head`, relative to the project; null when git does not know them. */
function rangeFiles(mainRoot: string, base: string, head: string): string[] | null {
  const r = git(['diff', '--name-only', '--relative', base, head], mainRoot);
  if (r.code !== 0) return null;
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, '/'))
    .filter(Boolean);
}

// ---------- check: what the closing skill reads before the merge -------------------------

export interface ReleaseCheck extends ReleaseConfig {
  /** «Выкладка: …» — what «Готово» does here, one line */
  line: string;
  /** the task's changes: committed on its branch since it left the main branch, plus uncommitted ones */
  files: string[];
  /** they need a release (whatever the mode) */
  needed: boolean;
  /** the closing asks the person what «Готово» does here before the merge: no release section yet, and one is needed */
  ask: boolean;
  /** the task's last release on this PC (a repeated closing after a failed one) */
  last: ReleaseRun | null;
}

/** `qed release [T-NNN]`: the section of `root` (a worktree's — with the branch's change) and, for a task, its files. */
export function checkRelease(root: string, taskId?: string, mainRoot: string = root): ReleaseCheck {
  const cfg = loadConfig(root).release;
  const files = taskId && isRepo(root) ? taskChanges(root) : [];
  const needed = needsRelease(files, cfg.skip);
  return {
    ...cfg,
    line: `выкладка: ${releaseSummary(cfg)}`,
    files,
    needed,
    ask: !!taskId && cfg.mode === 'unset' && needed,
    last: taskId ? readRelease(mainRoot, taskId) : null,
  };
}

function taskChanges(root: string): string[] {
  const base = diffBase(root, repoInfo(root));
  const set = new Set<string>();
  for (const args of [['diff', '--name-only', '--relative', base], ['ls-files', '--others', '--exclude-standard']]) {
    for (const l of git(args, root).stdout.split(/\r?\n/)) if (l.trim()) set.add(l.trim().replace(/\\/g, '/'));
  }
  return [...set].sort();
}

// ---------- set: Claude writes the section on the person's words --------------------------

export interface ReleaseSetInput {
  /** «только слияние» */
  mergeOnly?: boolean;
  command?: string;
  summary?: string;
  skip?: string[];
  timeoutSec?: number;
  /** files committed together with config.yaml in the main checkout (the script) */
  files?: string[];
}

export interface ReleaseSetResult {
  release: ReleaseConfig;
  /** branch — written into the task's worktree, goes with its commit; main — committed now; folder — not git */
  where: 'branch' | 'main' | 'folder';
  /** the commit in the main checkout; null — nothing changed or not committed here */
  commit: string | null;
  lines: string[];
}

export function setRelease(root: string, input: ReleaseSetInput, opts: { json?: boolean } = {}): ReleaseSetResult {
  const json = !!opts.json;
  const cur = loadConfig(root).release;
  const problems: string[] = [];
  if (input.mergeOnly && input.command !== undefined) problems.push('укажи одно: только слияние (--merge-only) или команду выкладки (--command)');
  const mode: ReleaseMode = input.mergeOnly ? 'merge' : 'command';
  const command = oneLine(input.command ?? (cur.mode === 'command' ? cur.command : ''));
  const summary = oneLine(input.summary ?? (cur.mode === mode ? cur.summary : ''));
  const skip = (input.skip ?? cur.skip).map((s) => s.trim()).filter(Boolean);
  const timeout = input.timeoutSec ?? cur.timeout_sec;
  if (mode === 'command') {
    if (!command) problems.push('нет команды выкладки → укажи её (--command "node scripts/release.mjs") или выбери только слияние (--merge-only)');
    else if (command.length > RELEASE_COMMAND_MAX) problems.push(`команда длиннее ${RELEASE_COMMAND_MAX} символов → вынеси шаги в скрипт проекта и укажи его`);
    if (!summary) problems.push('нет описания для доски → одной строкой, что делает выкладка (--summary "сборка, тесты, установка")');
  }
  if (summary.length > RELEASE_SUMMARY_MAX) problems.push(`описание длиннее ${RELEASE_SUMMARY_MAX} символов → сократи до одной короткой строки`);
  if (!Number.isInteger(timeout) || timeout < RELEASE_TIMEOUT_SEC.min || timeout > RELEASE_TIMEOUT_SEC.max)
    problems.push(`время на выкладку — от ${RELEASE_TIMEOUT_SEC.min} до ${RELEASE_TIMEOUT_SEC.max} с: всё закрытие должно уложиться в одну команду Claude Code (10 мин)`);
  const files = (input.files ?? []).map((f) => f.trim().replace(/\\/g, '/')).filter(Boolean);
  for (const f of files) {
    const abs = path.resolve(root, f);
    if (!isInside(abs, root) || !fs.existsSync(abs)) problems.push(`файла ${f} нет в проекте → укажи путь от корня проекта`);
  }
  if (problems.length) refuse(json, problems);

  const info = isRepo(root) ? repoInfo(root) : null;
  const main = !!info && !info.inWorktree;
  let unlock: (() => void) | null = null;
  if (main) {
    unlock = acquireMergeLock(root, mergeLockWaitMs());
    if (!unlock) refuse(json, [`выкладка не изменена: ${LOCK_BUSY} — повтори через минуту`]);
  }
  try {
    if (main) {
      const busy = mainBusyReason(root);
      if (busy) refuse(json, [`выкладка не изменена: ${busy} — сначала закончи там начатое`]);
    }
    const release = writeReleaseConfig(root, { mode, command, summary, skip, timeout_sec: timeout }).release;
    // the release a person asked Claude for on this PC is allowed here: «Готово» runs it without asking again (T-185)
    if (release.mode === 'command') trustCommands(mainCheckoutOf(root), [{ kind: 'release', command: release.command }]);
    const lines = [`выкладка: ${releaseSummary(release)}`];
    if (release.mode === 'command') lines.push(`команда: ${release.command}`);
    if (!info) return { release, where: 'folder', commit: null, lines: [...lines, 'коммит: пропущен — папка не репозиторий git'] };
    if (!main) return { release, where: 'branch', commit: null, lines: [...lines, 'уйдёт в основную папку вместе с веткой задачи'] };
    const paths = [`${QED_DIR}/${CONFIG_FILE}`, ...files];
    const changed = git(['status', '--porcelain', '--untracked-files=all', '--', ...paths], root).stdout.trim();
    if (!changed) return { release, where: 'main', commit: null, lines: [...lines, 'коммит: не нужен — ничего не изменилось'] };
    const hash = commitPaths(root, paths, `qed release: ${shorten(releaseSummary(release), 60)}`);
    return { release, where: 'main', commit: hash, lines: [...lines, `коммит: ${hash.slice(0, 7)}`] };
  } finally {
    unlock?.();
  }
}

// ---------- run: after the merge -----------------------------------------------------------

export interface ReleaseOutcome {
  /** a run's status, or the mode when the project has no release to run */
  status: ReleaseStatus | 'merge' | 'unset';
  run: ReleaseRun | null;
  /** the whole output of the command; null — nothing ran */
  log: string | null;
  /** failed: the last lines of the output */
  tail: string[];
  lines: string[];
  warnings: string[];
}

export interface RunReleaseOptions {
  /** Board recovered a checked merge after a restart; only reconcile/release this exact move. */
  recover?: string;
  /** HEAD of the main checkout before the merge; '' — unknown: the script releases everything */
  base: string;
  /** `base` as given: a release of the task that failed earlier does not widen the range to its own base */
  exactBase?: boolean;
  /** a line as it happens (the step the script starts) — the human output of the command */
  echo?: (line: string) => void;
  /** how long to wait for another command of QED writing into the main checkout (default 60 s) */
  lockWaitMs?: number;
  /** the time limit in ms instead of `timeout_sec` (tests) */
  timeoutMs?: number;
  /**
   * a release asked for by name (`qed release run T-NNN`, «повтори выкладку»): it runs even when the person said
   * «закрой без выкладки» earlier; the release after a merge (`qed done`, the board's queue) keeps those words
   */
  ignoreAsked?: boolean;
  /**
   * the other tasks of a batch merged together with this one (T-161, `qed merge`): one release for all of them, its
   * result written to each — a task whose person said «закрой без выкладки» keeps those words and is not counted
   */
  also?: string[];
}

/** The words of `qed done --no-release` on the card's chip. */
export const SKIP_ASKED = 'закрыто без выкладки — так сказали';

/** What the project has instead of a release: no state file, one line. */
function noRelease(mode: 'merge' | 'unset'): ReleaseOutcome {
  return { status: mode, run: null, log: null, tail: [], lines: [`выкладка: ${RELEASE_MODE_LABEL[mode]}`], warnings: [] };
}

function finished(mainRoot: string, run: ReleaseRun, lines: string[], warnings: string[] = [], tail: string[] = [], log: string | null = null): ReleaseOutcome {
  writeRelease(mainRoot, run);
  return { status: run.status, run, log, tail, lines, warnings };
}

/** The merge `base..HEAD` needs no release (files of `release.skip` only): the record of that, and its line. */
function notNeeded(mainRoot: string, taskId: string, cfg: ReleaseConfig, base: string): ReleaseOutcome | null {
  const head = headHash(mainRoot) ?? '';
  const files = base && head ? rangeFiles(mainRoot, base, head) : null;
  if (!files || needsRelease(files, cfg.skip)) return null;
  const step = files.length ? `изменились только ${fileList(files)}` : 'слияние не принесло изменений';
  const now = nowIso();
  return finished(mainRoot, { task: taskId, status: 'skipped', started: now, ended: now, base, head, step }, [`выкладка: не нужна — ${step}`]);
}

/** «Закрой без выкладки» as the card keeps it: `asked`, the person's words in `step`. */
function skippedAsked(mainRoot: string, taskId: string, base: string, why: string, line: string): ReleaseOutcome {
  const now = nowIso();
  const run: ReleaseRun = { task: taskId, status: 'skipped', started: now, ended: now, base, head: headHash(mainRoot) ?? '', step: why, asked: true };
  return finished(mainRoot, run, [line]);
}

/**
 * `qed done --no-release` («закрой без выкладки») after the merge: the card says «без выкладки» — unless the merge needs
 * no release anyway (an analysis, documents: the card says nothing then); a project without a release command — one line.
 */
export function skipRelease(mainRoot: string, taskId: string, base: string, why: string = SKIP_ASKED): ReleaseOutcome {
  try {
    const cfg = loadConfig(mainRoot).release;
    if (cfg.mode !== 'command') return noRelease(cfg.mode);
    return notNeeded(mainRoot, taskId, cfg, base) ?? skippedAsked(mainRoot, taskId, base, why, `выкладка: ${RELEASE_STATUS_LABEL.skipped} — ${why}`);
  } finally {
    clearActiveMerge(mainRoot);
  }
}

/**
 * `qed done --no-release` whose branch did not merge now (it waits for the board's queue, a conflict, failed checks):
 * the words are kept in the task's release state, so the merge that comes later — the queue's, a repeated closing —
 * does not release it either (T-138). null — the project has no release command: nothing to keep.
 */
export function keepSkip(mainRoot: string, taskId: string, why: string = SKIP_ASKED): ReleaseOutcome | null {
  if (loadConfig(mainRoot).release.mode !== 'command') return null;
  return skippedAsked(mainRoot, taskId, '', why, `выкладка: ${RELEASE_STATUS_LABEL.skipped} — ${why}; когда ветку вольют, выкладки тоже не будет`);
}

// ---------- «уже залил»: the project went out by hand (T-192) ------------------------------

/** The words of `qed done --already-released` and `qed release manual` in the closing's lines. */
export const MANUAL_SAID = `${RELEASE_MANUAL_LABEL} — так сказали; команда выкладки не запускалась`;

/** «Уже залил» as the card keeps it: ok with `manual`, nothing ran. */
function releasedByHand(mainRoot: string, taskId: string, base: string, line: string): ReleaseOutcome {
  const now = nowIso();
  const run: ReleaseRun = { task: taskId, status: 'ok', started: now, ended: now, base, head: headHash(mainRoot) ?? '', manual: true };
  return finished(mainRoot, run, [line]);
}

/**
 * `qed done --already-released` after the merge («уже залил»): the project already went out by hand — the release
 * command does not run, the card says «выложено вручную». A merge that needs no release anyway (an analysis) — the
 * card says nothing, as without the words; a project without a release command — one line.
 */
export function manualRelease(mainRoot: string, taskId: string, base: string): ReleaseOutcome {
  try {
    const cfg = loadConfig(mainRoot).release;
    if (cfg.mode !== 'command') return noRelease(cfg.mode);
    return notNeeded(mainRoot, taskId, cfg, base) ?? releasedByHand(mainRoot, taskId, base, `выкладка: ${MANUAL_SAID}`);
  } finally {
    clearActiveMerge(mainRoot);
  }
}

/**
 * `qed done --already-released` whose branch did not merge now (the board's queue, a conflict, failed checks): kept as
 * `keepSkip` keeps «закрой без выкладки» — the merge that comes later does not release it. null — no release command.
 */
export function keepManual(mainRoot: string, taskId: string): ReleaseOutcome | null {
  if (loadConfig(mainRoot).release.mode !== 'command') return null;
  return releasedByHand(mainRoot, taskId, '', `выкладка: ${MANUAL_SAID}; когда ветку вольют, выкладки тоже не будет`);
}

/**
 * `qed release manual T-NNN`: a closed, merged task whose project went out by hand after its closing — the release
 * failed or waits for «Разрешить», and the person (or Claude on the person's words) ran it past QED. The card stops
 * saying «влито, не выложено», the session of the task is let go, and «Разрешить» does not release it a second time.
 * Under the merge lock: a release of the board that is going finishes first and does not overwrite the words.
 */
export function markManual(mainRoot: string, taskId: string, json: boolean): ReleaseOutcome {
  const cfg = loadConfig(mainRoot).release;
  if (cfg.mode !== 'command') return noRelease(cfg.mode);
  const unlock = acquireMergeLock(mainRoot, mergeLockWaitMs());
  if (!unlock) refuse(json, [`выкладка не отмечена: ${LOCK_BUSY} — повтори через минуту`]);
  try {
    const last = readRelease(mainRoot, taskId);
    if (last?.status === 'running') refuse(json, [`выкладка ${taskRef(taskId, titleIn(mainRoot, taskId))} идёт сейчас → дождись её итога`]);
    // the release command got there first (the board after «Разрешить»): the card already says so, with the script's notes
    if (last?.status === 'ok' && !last.manual) {
      const line = `выкладка: ${RELEASE_STATUS_LABEL.ok} командой выкладки — отмечать не нужно`;
      return { status: 'ok', run: last, log: null, tail: [], lines: [line], warnings: [] };
    }
    return releasedByHand(mainRoot, taskId, last?.base ?? '', `выкладка: ${MANUAL_SAID}`);
  } finally {
    unlock();
  }
}

/**
 * The release of the task's merge: `base..HEAD` of the main checkout needs one (files outside `skip`) → the command
 * runs there under the merge lock, its state in `.qed/release/T-NNN.json`. A release of the task that failed earlier
 * widens the range to its base: a fix merged later must not hide what the first merge brought.
 */
export async function runRelease(mainRoot: string, taskId: string, o: RunReleaseOptions): Promise<ReleaseOutcome> {
  const cfg = loadConfig(mainRoot).release;
  if (cfg.mode !== 'command') {
    clearActiveMerge(mainRoot);
    return noRelease(cfg.mode);
  }
  const unlock = acquireMergeLock(mainRoot, o.lockWaitMs ?? mergeLockWaitMs(), { holdMs: releaseHoldMs(cfg) });
  if (!unlock) {
    clearActiveMerge(mainRoot);
    if (o.recover || readClose(mainRoot, taskId)?.move) throw new Error(LOCK_BUSY); // the process that took the hand-off may still be releasing
    const now = nowIso();
    const run: ReleaseRun = { task: taskId, status: 'failed', step: DEFAULT_STEP, reason: LOCK_BUSY, started: now, ended: now, base: o.base, head: headHash(mainRoot) ?? '' };
    return finished(mainRoot, run, [failedLine(run)], [failedWarning(mainRoot, run)]);
  }
  try {
    return await releaseLocked(mainRoot, taskId, o, cfg);
  } finally {
    clearActiveMerge(mainRoot);
    unlock();
  }
}

function requestedMode(said: CloseRequest['release'], receipt: ReleaseRun | null) {
  if (said) return said;
  if (receipt?.status === 'skipped' && receipt.asked) return 'skip';
  if (receipt?.status === 'ok' && receipt.manual) return 'manual';
  return 'auto';
}

async function releaseLocked(mainRoot: string, taskId: string, o: RunReleaseOptions, cfg: ReleaseConfig): Promise<ReleaseOutcome> {
  const last = readRelease(mainRoot, taskId);
  const head0 = headHash(mainRoot) ?? '';
  const started = nowIso();
  const batch = [taskId, ...new Set((o.also ?? []).filter((t) => t !== taskId))];
  const target = o.recover || readClose(mainRoot, taskId)?.move?.commit;
  if (o.recover && (!/^[a-f0-9]{40,64}$/.test(o.recover) || !isAncestor(mainRoot, o.recover, head0))) throw new Error('проверенного результата нет в основной ветке');
  if (!o.ignoreAsked) {
    for (const t of batch) {
      const found = siblingRelease(mainRoot, readClose(mainRoot, t), readRelease(mainRoot, t));
      if (found) {
        writeRelease(mainRoot, { ...found, task: t });
        copyLog(releaseLogPath(mainRoot, found.task), releaseLogPath(mainRoot, t));
      }
    }
    if (batch.some((t) => !readRelease(mainRoot, t) && missingReleaseOutcome(mainRoot, t))) throw new Error(UNKNOWN_RELEASE);
    const earlier = batch.map((t) => readRelease(mainRoot, t)).find((l) => {
      if (!l?.head || l.asked || l.manual) return false;
      const covers = target ? isAncestor(mainRoot, target, l.head) : l.base === o.base && l.head === head0;
      return covers && (l.status === 'ok' || l.status === 'skipped' || l.status === 'running' || (l.status === 'failed' && (!!o.recover || !l.ended)));
    });
    if (earlier) {
      // A batch interrupted between writing its receipts: copy its known outcome, never issue the command twice.
      for (const t of batch) {
        if (t === earlier.task) continue;
        const existing = readRelease(mainRoot, t);
        const said = readClose(mainRoot, t)?.release;
        if (said === 'skip') { skippedAsked(mainRoot, t, o.base, SKIP_ASKED, SKIP_ASKED); continue; }
        if (said === 'manual') { releasedByHand(mainRoot, t, o.base, MANUAL_SAID); continue; }
        if (existing?.asked || existing?.manual || (existing?.ended && existing.head === earlier.head)) continue;
        writeRelease(mainRoot, { ...earlier, task: t });
      }
      const message = earlier.status === 'failed' ? earlier.reason || 'итог выкладки неизвестен, проверь его перед повтором' : 'итог выкладки уже записан';
      return { status: earlier.status, run: earlier, lines: [message], warnings: earlier.status === 'failed' ? [failedWarning(mainRoot, earlier)] : [], tail: [], log: null };
    }
  }
  // Two separate CLI closings may both have moved main before the board restarted. The command runs on the
  // current checkout, so one invocation must span both ranges and record its outcome for both requests.
  const pendingBases: Array<{ base: string }> = [];
  if (target && !o.ignoreAsked && batch.some((t) => requestedMode(readClose(mainRoot, t)?.release, readRelease(mainRoot, t)) === 'auto')) {
    for (const r of landedCloseRequests(mainRoot, head0, batch)) {
      const receipt = readRelease(mainRoot, r.task);
      if (!receipt && missingReleaseOutcome(mainRoot, r.task)) throw new Error(UNKNOWN_RELEASE);
      if (receipt?.head && isAncestor(mainRoot, r.commit, receipt.head)) {
        if (receipt.status === 'running' || (receipt.status === 'failed' && !receipt.ended)) throw new Error(UNKNOWN_RELEASE);
        continue;
      }
      batch.push(r.task);
      if (requestedMode(r.release, receipt) === 'auto') pendingBases.push({ base: r.base });
    }
  }
  // the failed releases of other tasks whose merges are in what goes out now: not out yet — the range takes them in,
  // and a release that passes counts for them too (T-204: a branch waited in the queue while its code was on the server)
  const behind = failedBehind(mainRoot, head0, batch);
  const base = widenedBase(mainRoot, !o.exactBase && last?.status === 'failed' ? last.base : o.base, [...pendingBases, ...behind]);
  const none = notNeeded(mainRoot, taskId, cfg, base);
  if (none) {
    for (const t of batch.slice(1)) notNeeded(mainRoot, t, cfg, base);
    return none;
  }
  // «закрой без выкладки» or «уже залил» said before the branch merged: the merge that came later keeps the words
  const kept: ReleaseOutcome[] = [];
  const wanting = batch.filter((t) => {
    const l = t === taskId ? last : readRelease(mainRoot, t);
    if (o.ignoreAsked) return true;
    const mode = requestedMode(readClose(mainRoot, t)?.release, l);
    if (mode === 'skip') {
      const why = l?.step ?? SKIP_ASKED;
      kept.push(skippedAsked(mainRoot, t, base, why, `выкладка: ${RELEASE_STATUS_LABEL.skipped} — ${why}`));
      return false;
    }
    if (mode === 'manual') {
      kept.push(releasedByHand(mainRoot, t, base, `выкладка: ${MANUAL_SAID}`));
      return false;
    }
    return true;
  });
  if (!wanting.length) return kept[0];
  const primary = wanting[0];
  const others = wanting.slice(1);
  /** the run of the batch: each other task gets the same, under its own number, with the same output */
  const ended = (run: ReleaseRun, lines: string[], warnings: string[] = [], tail: string[] = [], log: string | null = null): ReleaseOutcome => {
    for (const t of others) {
      writeRelease(mainRoot, { ...run, task: t });
      if (log) copyLog(log, releaseLogPath(mainRoot, t));
    }
    const shared = others.length ? [`выкладка — общая для пачки: ${wanting.map((t) => taskRef(t, titleIn(mainRoot, t))).join(', ')}`] : [];
    const covered = run.status === 'ok' ? coverBehind(mainRoot, behind, run, log) : [];
    return finished(mainRoot, run, [...lines, ...shared, ...covered], warnings, tail, log);
  };
  const fail = (reason: string, step = DEFAULT_STEP): ReleaseOutcome => {
    const run: ReleaseRun = { task: primary, status: 'failed', started, ended: nowIso(), base, head: head0, step, reason };
    return ended(run, [failedLine(run)], [failedWarning(mainRoot, run)]);
  };
  // a command of config.yaml the person has not allowed on this PC never runs (T-185): «не выложено» at its own step,
  // and the board runs the release again once the command is allowed
  const unsure = untrustedCommands(mainRoot, [{ kind: 'release', command: cfg.command }]);
  if (unsure.length) return fail(untrustedLine(unsure), TRUST_STEP);
  const busy = mainBusyReason(mainRoot);
  if (busy) return fail(busy);
  const head = headHash(mainRoot) ?? head0;
  for (const t of wanting) writeRelease(mainRoot, { task: t, status: 'running', started, pid: process.pid, base, head });
  clearActiveMerge(mainRoot);
  recordReleaseAttempt(mainRoot, wanting, head, base, started);
  o.echo?.(`выкладка: ${releaseSummary(cfg)}`);
  const t0 = Date.now();
  const r = await execRelease(mainRoot, primary, cfg, { base, head }, o.echo, o.timeoutMs ?? cfg.timeout_sec * 1000);
  const run: ReleaseRun = { task: primary, status: r.ok ? 'ok' : 'failed', started, ended: nowIso(), base, head, ...(r.code !== null ? { code: r.code } : {}) };
  if (r.notes.length) run.notes = r.notes;
  if (r.ok) {
    const lines = [`выкладка: ${RELEASE_STATUS_LABEL.ok} за ${seconds(Date.now() - t0)}`, ...r.notes.map((n) => `выкладка: ${n}`)];
    return ended(run, lines, [], [], r.log);
  }
  run.step = r.step;
  run.reason = r.reason;
  const lines = [failedLine(run), ...r.notes.map((n) => `выкладка: ${n}`)];
  if (r.tail.length) lines.push('последние строки вывода выкладки:', ...r.tail.map((l) => `  ${l}`));
  return ended(run, lines, [failedWarning(mainRoot, run)], r.tail, r.log);
}

/**
 * The releases of other tasks (not `skip`) that failed and whose merge is in `head` (the main checkout now): their
 * changes did not go out — a later release takes them (T-204). A release of the project failed earlier for a reason in
 * somebody else's branch («на сервере коммиты, которых нет в main»: a branch released by hand waited in the queue).
 */
function failedBehind(mainRoot: string, head: string, skip: readonly string[]): ReleaseRun[] {
  if (!head) return [];
  return listReleases(mainRoot).filter((r) => r.status === 'failed' && !!r.ended && !skip.includes(r.task) && !!r.head && isAncestor(mainRoot, r.head, head));
}

/** `base` widened to the oldest base of `behind`: their changes count as not out; an unknown base ('') — everything. */
function widenedBase(mainRoot: string, base: string, behind: ReadonlyArray<Pick<ReleaseRun, 'base'>>): string {
  let out = base;
  for (const r of behind) {
    if (!out) break;
    if (!r.base) out = '';
    else if (r.base !== out && isAncestor(mainRoot, r.base, out)) out = r.base;
  }
  return out;
}

/**
 * A release that passed took the merges of `behind` out with its own: each of them is ok now, by this one (`by`),
 * its output under their numbers too. The lines of the closing name them.
 */
function coverBehind(mainRoot: string, behind: readonly ReleaseRun[], run: ReleaseRun, log: string | null): string[] {
  if (!behind.length) return [];
  const byTitle = titleIn(mainRoot, run.task);
  for (const r of behind) {
    const cur = readRelease(mainRoot, r.task);
    // released meanwhile some other way (`qed release manual`, its own repeat): that stays
    if (cur?.status !== 'failed') continue;
    writeRelease(mainRoot, { ...run, task: r.task, by: run.task, ...(byTitle ? { by_title: byTitle } : {}) });
    if (log) copyLog(log, releaseLogPath(mainRoot, r.task));
  }
  const refs = behind.map((r) => taskRef(r.task, titleIn(mainRoot, r.task))).join(', ');
  return [`выкладка: заодно выложены ${refs} — их прежняя выкладка не прошла`];
}

/** How long a release holds the merge lock at most: its time limit and half a minute to write its result. */
function releaseHoldMs(cfg: ReleaseConfig): number {
  return cfg.timeout_sec * 1000 + 30_000;
}

/**
 * `qed release run --lock <token>`: the merge lock the merge before this release left to it (`qed done --defer-release
 * --keep-lock`, `qed merge --keep-lock` — the board's server, T-162), taken over with the release's time; the release
 * then re-enters it, and no other closing got in between. null — the hand-off is gone: the release takes the lock as usual.
 */
export function takeOverForRelease(mainRoot: string, token: string): (() => void) | null {
  return takeOverMergeLock(mainRoot, token, releaseHoldMs(loadConfig(mainRoot).release));
}

/** The title of a task in the main checkout; undefined — no card there. */
function titleIn(mainRoot: string, id: string): string | undefined {
  try {
    return taskExists(mainRoot, id) ? readTask(mainRoot, id).title : undefined;
  } catch {
    return undefined;
  }
}

/** The output of the batch's release under another task's number too: its card opens the same log. */
function copyLog(from: string, to: string): void {
  try {
    fs.copyFileSync(from, to);
  } catch {
    /* the card says what happened; the output stays under the first task's number */
  }
}

function seconds(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${s % 60} с`;
}

function failedLine(run: ReleaseRun): string {
  return `выкладка: ${RELEASE_STATUS_LABEL.failed} — шаг «${run.step ?? DEFAULT_STEP}»: ${run.reason ?? 'причина не известна'}`;
}

function failedWarning(mainRoot: string, run: ReleaseRun): string {
  if (run.step === TRUST_STEP) return `ветка влита, но проект не выложен: ${run.reason ?? 'команда выкладки не разрешена'} — выкладка запустится сама после «Разрешить»`;
  const log = releaseLogPath(mainRoot, run.task);
  const where = fs.existsSync(log) ? `; вывод целиком — ${log}` : '';
  return `ветка влита, но проект не выложен: шаг «${run.step ?? DEFAULT_STEP}» — ${run.reason ?? 'причина не известна'} → почини и повтори (qed release run ${run.task}${where})`;
}

interface ExecResult {
  ok: boolean;
  code: number | null;
  step: string;
  reason: string;
  notes: string[];
  tail: string[];
  log: string;
}

function execRelease(mainRoot: string, taskId: string, cfg: ReleaseConfig, range: { base: string; head: string }, echo: ((line: string) => void) | undefined, limitMs: number): Promise<ExecResult> {
  ensureReleaseDir(mainRoot);
  const logFile = releaseLogPath(mainRoot, taskId);
  const fd = fs.openSync(logFile, 'w');
  let step = DEFAULT_STEP;
  const notes: string[] = [];
  const tail: string[] = [];
  /** the last line of stderr: a failure names itself there; stdout's last line may arrive later through its own pipe */
  let lastErr = '';
  const take = (raw: string, err: boolean): void => {
    const line = raw.replace(/\r$/, '');
    fs.writeSync(fd, `${line}\n`);
    const s = STEP_RE.exec(line);
    if (s) {
      step = shorten(oneLine(s[1]), 80);
      echo?.(`выкладка, шаг: ${step}`);
      return;
    }
    const n = NOTE_RE.exec(line);
    if (n) {
      if (notes.length < NOTES_MAX) notes.push(shorten(oneLine(n[1]), 160));
      return;
    }
    if (!line.trim()) return;
    if (err) lastErr = line;
    tail.push(line);
    if (tail.length > TAIL_LINES) tail.shift();
  };
  return new Promise<ExecResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QED_TASK: taskId,
      QED_RELEASE_BASE: range.base,
      QED_RELEASE_HEAD: range.head,
      QED_RELEASE_ROOT: mainRoot,
      // a Python script prints UTF-8 like everything else (Windows hands it the console's code page)
      PYTHONIOENCODING: 'utf-8:backslashreplace',
    };
    delete env.CLAUDE_CODE_SESSION_ID;
    let settledOnce = false;
    const end = (r: Omit<ExecResult, 'step' | 'notes' | 'tail' | 'log'>): void => {
      if (settledOnce) return;
      settledOnce = true;
      clearTimeout(timer);
      flush();
      fs.closeSync(fd);
      resolve({ ...r, step, notes, tail, log: logFile });
    };
    const outBuf = { rest: '', err: false };
    const errBuf = { rest: '', err: true };
    const feed = (b: { rest: string; err: boolean }, chunk: string): void => {
      const parts = (b.rest + chunk).split('\n');
      b.rest = parts.pop() ?? '';
      for (const p of parts) take(p, b.err);
    };
    /** the last lines without a line break */
    const flush = (): void => {
      for (const b of [outBuf, errBuf]) {
        if (b.rest) take(b.rest, b.err);
        b.rest = '';
      }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // with its children: a shell's build tools outlive the shell otherwise
      killChild(child);
    }, limitMs);
    try {
      child = spawn(cfg.command, {
        cwd: mainRoot,
        env,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX: its own process group, so a timeout kills the build tools with the shell
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      end({ ok: false, code: null, reason: `команда не запустилась: ${shorten(oneLine((e as Error).message), 140)}` });
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => feed(outBuf, d));
    child.stderr?.on('data', (d: string) => feed(errBuf, d));
    child.on('error', (e) => end({ ok: false, code: null, reason: `команда не запустилась: ${shorten(oneLine(e.message), 140)}` }));
    child.on('close', (code) => {
      if (timedOut) return end({ ok: false, code, reason: `не уложилась в ${cfg.timeout_sec} с — остановлена` });
      if (code === 0) return end({ ok: true, code, reason: '' });
      flush();
      const last = shorten(oneLine(lastErr || tail[tail.length - 1] || ''), 140);
      end({ ok: false, code, reason: last ? `${last} (код выхода ${code ?? '—'})` : `код выхода ${code ?? '—'}` });
    });
  });
}

// ---------- the main card: a release runs for a closed, merged task -------------------------

/**
 * Refuses a release of a task whose closing has not reached the main checkout. `notClosed` — what to do instead when
 * the task is not closed there (in work, or its branch waits for the merge): by default, close it.
 */
export function assertReleasable(mainRoot: string, taskId: string, json: boolean, notClosed?: string): void {
  if (!taskExists(mainRoot, taskId)) refuse(json, [`задачи ${taskId} нет в основной папке проекта → выкладка идёт после слияния её ветки`]);
  const t = readTask(mainRoot, taskId);
  if (t.status !== 'done')
    refuse(json, [`${taskRef(t.id, t.title)} ещё не закрыта в основной папке → ${notClosed ?? `выкладка идёт после закрытия и слияния (/qed-done ${taskId})`}`]);
}
