/**
 * shared: the lock for QED's writes into the main checkout and the commit of QED's own files there (SPEC §«Параллельная работа»).
 *
 * `<git common dir>/qed-merge.lock` orders what changes git of the main checkout: two closings merge one after another,
 * a release runs with nothing moving under it, `qed accept`, `qed log` and the commands that write cards commit in
 * between. It lived in core/merge.ts; T-204 moved it here, since the card commands of context/ (`qed use`, `qed link`,
 * `qed edit`) commit under it too — core/merge.ts re-exports it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gitCommitOptions, git, type GitResult } from './git.js';
import { taskRef } from './labels.js';
import { QED_DIR, TASKS_DIR, mainCheckoutOf } from './store.js';

const LOCK_RE = /index\.lock/;
const LOCK_RETRIES = 20;
const LOCK_WAIT_MS = 250;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** git that waits (≤ 5 s) while another process — a session working in the main folder — holds `.git/index.lock`. */
export function gitPatient(args: string[], cwd: string): GitResult {
  let r = git(args, cwd);
  for (let i = 0; i < LOCK_RETRIES && r.code !== 0 && LOCK_RE.test(r.stderr); i++) {
    sleep(LOCK_WAIT_MS);
    r = git(args, cwd);
  }
  return r;
}



function hasRef(cwd: string, ref: string): boolean {
  return git(['rev-parse', '-q', '--verify', ref], cwd).code === 0;
}

function gitPath(cwd: string, name: string): string {
  return path.resolve(cwd, git(['rev-parse', '--git-path', name], cwd).stdout.trim());
}

/** «в основной папке …» / «основная папка не на ветке»; a task's worktree has its own words. */
export const MAIN_PLACE = { in: 'в основной папке', is: 'основная папка' };

const BUSY_PATHS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'HEAD'] as const;

/**
 * Why the main checkout must not be touched now, in words; null when it is on a branch and idle. Somebody's merge in
 * progress would otherwise be taken for ours: aborted, or committed under the task's name.
 */
export function mainBusyReason(mainRoot: string, where: { in: string; is: string } = MAIN_PLACE): string | null {
  const batch = git(['rev-parse', ...BUSY_PATHS.flatMap((p) => ['--git-path', p])], mainRoot);
  const resolved = batch.code === 0 ? batch.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  if (resolved.length === BUSY_PATHS.length) {
    const [mergeHead, cherryHead, revertHead, rebaseMerge, rebaseApply, bisectLog, headFile] = resolved.map((p) => path.resolve(mainRoot, p));
    if (fs.existsSync(mergeHead) && hasRef(mainRoot, 'MERGE_HEAD')) return `${where.in} не закончено другое слияние`;
    if (fs.existsSync(cherryHead) && hasRef(mainRoot, 'CHERRY_PICK_HEAD')) return `${where.in} не закончен перенос коммита (cherry-pick)`;
    if (fs.existsSync(revertHead) && hasRef(mainRoot, 'REVERT_HEAD')) return `${where.in} не закончена отмена коммита (revert)`;
    if (fs.existsSync(rebaseMerge) || fs.existsSync(rebaseApply)) return `${where.in} не закончено перебазирование (rebase)`;
    if (fs.existsSync(bisectLog)) return `${where.in} идёт поиск коммита (bisect)`;
    if (git(['ls-files', '-u', '--', ':/'], mainRoot).stdout.trim()) return `${where.in} есть неразрешённый конфликт`;
    // last: rebase and bisect detach HEAD too, their own words say more
    let onBranch = false;
    try {
      const headText = fs.readFileSync(headFile, 'utf8').trim();
      onBranch = headText.startsWith('ref: ') && !headText.includes('.invalid');
    } catch {
      onBranch = false;
    }
    if (!onBranch && git(['symbolic-ref', '-q', 'HEAD'], mainRoot).code !== 0) return `${where.is} не на ветке (отсоединённый HEAD)`;
    return null;
  }
  // Fallback when git rev-parse output was unexpected (e.g. non-standard paths with newlines)
  if (hasRef(mainRoot, 'MERGE_HEAD')) return `${where.in} не закончено другое слияние`;
  if (hasRef(mainRoot, 'CHERRY_PICK_HEAD')) return `${where.in} не закончен перенос коммита (cherry-pick)`;
  if (hasRef(mainRoot, 'REVERT_HEAD')) return `${where.in} не закончена отмена коммита (revert)`;
  if (fs.existsSync(gitPath(mainRoot, 'rebase-merge')) || fs.existsSync(gitPath(mainRoot, 'rebase-apply'))) return `${where.in} не закончено перебазирование (rebase)`;
  if (fs.existsSync(gitPath(mainRoot, 'BISECT_LOG'))) return `${where.in} идёт поиск коммита (bisect)`;
  if (git(['ls-files', '-u', '--', ':/'], mainRoot).stdout.trim()) return `${where.in} есть неразрешённый конфликт`;
  if (git(['symbolic-ref', '-q', 'HEAD'], mainRoot).code !== 0) return `${where.is} не на ветке (отсоединённый HEAD)`;
  return null;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A lock older than this is stale whoever holds it (a killed `qed done` cannot remove its lock). */
const MERGE_LOCK_STALE_MS = 10 * 60_000;
/** An empty or unreadable lock is the moment between its creation and its content — stale only when it is older. */
const MERGE_LOCK_UNREADABLE_STALE_MS = 5_000;

/** A breaker that died holding the break guard leaves it: older than this, the guard itself is stale. */
const BREAK_GUARD_STALE_MS = 30_000;
const TAKEN_CODES = ['EEXIST', 'EPERM', 'EACCES', 'EBUSY']; // Windows: a file being deleted answers EPERM/EACCES/EBUSY

/** Locks this process holds now (path → depth and content): the lock is re-entrant within one process. */
const heldLocks = new Map<string, { depth: number; mine: string }>();

function lockPath(mainRoot: string): string {
  return path.join(path.resolve(mainRoot, git(['rev-parse', '--git-common-dir'], mainRoot).stdout.trim()), 'qed-merge.lock');
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Creates `file` with `content` when it does not exist; false when it is taken. */
function createExclusive(file: string, content: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (e) {
    if (TAKEN_CODES.includes((e as NodeJS.ErrnoException).code ?? '')) return false;
    throw e;
  }
  try {
    fs.writeSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** The last word of a lock a merge left to the release after it (T-162, {@link handOffMergeLock}). */
const HANDOFF_MARK = 'handoff';
/** How long a lock left to the release waits for it to take it over: the board's server starts it right away. */
export const HANDOFF_WINDOW_MS = 2 * 60_000;

/**
 * Lock content: «pid taken-at token [held-until [handoff]]». `held-until` — a holder that announced a long hold (the
 * release after a merge, `holdMs`): until then, and a minute after, it is not stale, and closings waiting for it wait
 * that long. `handoff` — the merge that took it has ended and left it to the release that follows in another process
 * (`qed done --defer-release`, the board's server): its pid is dead by then, the lock stands until `held-until` all the same.
 */
function lockFields(content: string): { pid: number; at: number; token: string; until: number; handoff: boolean } {
  const [pid, at, token = '', until, mark] = content.trim().split(/\s+/);
  const u = Number(until);
  return { pid: Number(pid), at: Number(at), token, until: Number.isFinite(u) && u > 0 ? u : 0, handoff: mark === HANDOFF_MARK };
}

function lockIsStale(lock: string, content: string): boolean {
  const { pid, at, until, handoff } = lockFields(content);
  // left to a release: nobody holds it but the hand-off window — once that is over, the release did not come
  if (handoff) return Date.now() > until;
  if (Number.isInteger(pid) && pid > 0 && Number.isFinite(at)) return !pidAlive(pid) || Date.now() - at > Math.max(MERGE_LOCK_STALE_MS, until - at + 60_000);
  try {
    return Date.now() - fs.statSync(lock).mtimeMs > MERGE_LOCK_UNREADABLE_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes a stale lock whose content is still `seen`. Only one breaker at a time (the guard file `<lock>.break`); under
 * the guard the lock can only be our stale one or gone — nobody creates a lock while the file exists — so a fresh lock
 * is never deleted. True when the lock is gone.
 */
function breakLock(lock: string, seen: string): boolean {
  const guard = `${lock}.break`;
  if (!createExclusive(guard, `${process.pid} ${Date.now()}`)) {
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > BREAK_GUARD_STALE_MS) fs.rmSync(guard, { force: true });
    } catch {
      /* gone or busy */
    }
    return false;
  }
  try {
    if (readOrNull(lock) !== seen) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(guard, { force: true });
    } catch {
      /* the next breaker removes it as stale */
    }
  }
}

/**
 * Takes `<git common dir>/qed-merge.lock` — the lock for QED's writes into the main checkout: two closings merge one
 * after another, a closing in the main checkout never commits in the middle of a merge, «Принять» never commits in the
 * middle of either, and the main checkout does not change under a release (`holdMs` — how long the holder means to
 * keep it: a closing waiting meanwhile waits for it instead of giving up after `waitMs`). Re-entrant within the process.
 * Waits up to `waitMs`; returns the release, or null when it stayed taken.
 */
export function acquireMergeLock(mainRoot: string, waitMs: number, o: { holdMs?: number; waitHolds?: boolean } = {}): (() => void) | null {
  const lock = lockPath(mainRoot);
  const held = heldLocks.get(lock);
  if (held) {
    held.depth++;
    // the release after a merge in the same process (T-162): the lock it re-enters announces the release's time
    if (o.holdMs) announceHold(lock, held, o.holdMs);
  } else {
    const now = Date.now();
    const mine = `${process.pid} ${now} ${randomToken()}${o.holdMs ? ` ${now + o.holdMs}` : ''}`;
    const deadline = now + waitMs;
    for (;;) {
      if (createExclusive(lock, mine)) break;
      const seen = readOrNull(lock);
      if (seen !== null && lockIsStale(lock, seen) && breakLock(lock, seen)) continue;
      // a holder that announced a long hold (a release) is waited for until its hold ends — unless the caller has
      // somewhere else to wait (a merge goes into the board's queue instead, T-117)
      const until = seen === null || o.waitHolds === false ? 0 : lockFields(seen).until;
      if (Date.now() >= Math.max(deadline, until ? until + 5_000 : 0)) return null;
      sleep(seen === null ? 20 : LOCK_WAIT_MS);
    }
    heldLocks.set(lock, { depth: 1, mine });
  }
  return releaser(lock);
}

function randomToken(): string {
  return Math.random().toString(36).slice(2) || '0';
}

/** The release of one hold of the lock: the last one removes the file — while it still says it is ours. */
function releaser(lock: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const h = heldLocks.get(lock);
    if (!h) return;
    if (--h.depth > 0) return;
    heldLocks.delete(lock);
    if (readOrNull(lock) === h.mine) {
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        /* busy: it is stale now (dead pid) for the next taker */
      }
    }
  };
}

/** A held lock announces it is held `holdMs` more from now (never less than it said): waiting closings wait that long. */
function announceHold(lock: string, held: { mine: string }, holdMs: number): void {
  const f = lockFields(held.mine);
  const until = Math.max(f.until, Date.now() + holdMs);
  if (until === f.until) return;
  const mine = `${f.pid} ${f.at} ${f.token} ${until}`;
  try {
    if (readOrNull(lock) !== held.mine) return;
    fs.writeFileSync(lock, mine);
    held.mine = mine;
  } catch {
    /* the hold is not announced: waiting closings give up after their own wait, as before */
  }
}

/**
 * Runs `fn` holding the break guard (`<lock>.break`): meanwhile no lock is broken, and none is created where the lock
 * file is. null — the guard stayed taken for ~2 s.
 */
function underBreakGuard<T>(lock: string, fn: () => T): T | null {
  const guard = `${lock}.break`;
  for (let i = 0; !createExclusive(guard, `${process.pid} ${Date.now()}`); i++) {
    if (i >= 100) return null;
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > BREAK_GUARD_STALE_MS) fs.rmSync(guard, { force: true });
    } catch {
      /* gone or busy */
    }
    sleep(20);
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(guard, { force: true });
    } catch {
      /* the next breaker removes it as stale */
    }
  }
}

/** Locks this process keeps past their last holder (lock path → its release): the release of the project takes them (T-162). */
const keptLocks = new Map<string, () => void>();

/**
 * Called while holding the merge lock of `mainRoot` right after a merge into it: the lock stays taken when its holder
 * lets go — the project's release follows the merge, and no other closing may move the main checkout in between
 * (T-162). It ends with {@link letGoKeptMergeLocks} (the release ran in this process, or none follows), or goes to the
 * process that releases with {@link handOffMergeLock}. Not held — nothing.
 */
export function keepMergeLock(mainRoot: string): void {
  const lock = lockPath(mainRoot);
  if (keptLocks.has(lock) || !heldLocks.has(lock)) return;
  const unlock = acquireMergeLock(mainRoot, 0); // re-entrant: one hold more
  if (unlock) keptLocks.set(lock, unlock);
}

/** Lets go of every lock {@link keepMergeLock} kept in this process. */
export function letGoKeptMergeLocks(): void {
  const all = [...keptLocks.values()];
  keptLocks.clear();
  for (const unlock of all) unlock();
}

/**
 * The lock {@link keepMergeLock} kept for `mainRoot`, left to the release another process runs next (the board's server
 * after `qed done --defer-release` / `qed merge`: `qed release run --lock <token>`): the file stays, marked `handoff` for
 * `windowMs` — closings meanwhile find it taken, a release that never comes leaves it stale after the window —, and
 * this process forgets it. Returns the token that takes it over ({@link takeOverMergeLock}); null — no lock was kept here.
 */
export function handOffMergeLock(mainRoot: string, windowMs = HANDOFF_WINDOW_MS): string | null {
  const lock = lockPath(mainRoot);
  const h = heldLocks.get(lock);
  if (!keptLocks.has(lock) || !h) return null;
  const token = randomToken();
  const now = Date.now();
  try {
    if (readOrNull(lock) !== h.mine) return null;
    fs.writeFileSync(lock, `${process.pid} ${now} ${token} ${now + windowMs} ${HANDOFF_MARK}`);
  } catch {
    return null;
  }
  // the file no longer says it is this process's: no release here removes it
  keptLocks.delete(lock);
  heldLocks.delete(lock);
  return token;
}

/**
 * Takes over the lock a merge left with {@link handOffMergeLock}: the file still marked `handoff` with `token` → it is
 * this process's now, announced for `holdMs` (the release's time); re-entrant afterwards, as any lock of the process.
 * null — the hand-off is gone (ran out and somebody broke it, or no such token): take the lock the usual way.
 */
export function takeOverMergeLock(mainRoot: string, token: string, holdMs: number): (() => void) | null {
  if (!token) return null;
  const lock = lockPath(mainRoot);
  if (heldLocks.has(lock)) return null;
  const mine = underBreakGuard(lock, () => {
    const seen = readOrNull(lock);
    if (seen === null) return null;
    const f = lockFields(seen);
    if (!f.handoff || f.token !== token) return null;
    const now = Date.now();
    const content = `${process.pid} ${now} ${randomToken()}${holdMs > 0 ? ` ${now + holdMs}` : ''}`;
    try {
      fs.writeFileSync(lock, content);
    } catch {
      return null;
    }
    return content;
  });
  if (!mine) return null;
  heldLocks.set(lock, { depth: 1, mine });
  return releaser(lock);
}

/** Runs `fn` holding the merge lock (see {@link acquireMergeLock}); null when the lock stayed taken. */
export function withMergeLock<T>(mainRoot: string, waitMs: number, fn: () => T, o: { waitHolds?: boolean } = {}): T | null {
  const release = acquireMergeLock(mainRoot, waitMs, o);
  if (!release) return null;
  try {
    return fn();
  } finally {
    release();
  }
}

/** How long a closing waits for another one writing into the main checkout: 60 s (env QED_MERGE_LOCK_WAIT_MS — for tests). */
export function mergeLockWaitMs(): number {
  const v = Number(process.env.QED_MERGE_LOCK_WAIT_MS);
  return process.env.QED_MERGE_LOCK_WAIT_MS && Number.isFinite(v) && v >= 0 ? v : 60_000;
}
export const LOCK_BUSY = 'основную папку сейчас меняет другая команда QED';

/** How long a command that wrote QED's files waits for the lock to commit them: a merge or release holds it longer — they stay as they are. */
export const QED_WRITE_LOCK_WAIT_MS = 2_000;

/** Why {@link commitQedWrite} left the files uncommitted. */
export type QedWriteSkip = 'worktree' | 'not-git' | 'unchanged' | 'locked' | 'busy' | 'git';

export interface QedWriteCommit {
  /** the commit with the files; null — left uncommitted (`skipped` says why) */
  commit: string | null;
  skipped?: QedWriteSkip;
  /** git's own words when it refused (`skipped: git`) */
  error?: string;
}

function lines(s: string): string[] {
  return s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * QED wrote `paths` (relative to `root`, the QED root) in the main checkout: they are committed at once — these paths
 * only, whatever else is staged, without the project's hooks (T-204). Nobody else commits QED's files there: a card
 * left uncommitted by `qed drop` held a merge of another task's branch for five hours (regression 07.11.2026).
 * Left as they are, for the merge to settle by rule (core/merge.ts): in a worktree (the task's closing commits there),
 * outside git or before the first commit, unchanged against HEAD or ignored by the project, the lock held by a merge or
 * a release (not waited for: their checks take minutes), the main checkout in another git operation. Never throws.
 */
export function commitQedWrite(root: string, paths: readonly string[], message: string): QedWriteCommit {
  const skip = (skipped: QedWriteSkip, error?: string): QedWriteCommit => ({ commit: null, skipped, ...(error ? { error } : {}) });
  try {
    if (path.resolve(mainCheckoutOf(root)) !== path.resolve(root)) return skip('worktree');
    const dirs = git(['rev-parse', '--git-dir', '--git-common-dir'], root);
    if (dirs.code !== 0) return skip('not-git');
    const [own, common] = lines(dirs.stdout);
    // a git worktree of another layout (made by hand, with `.qed/` from its commit): its branch is not the main one
    if (!own || !common || path.resolve(root, own) !== path.resolve(root, common)) return skip('worktree');
    if (!hasRef(root, 'HEAD')) return skip('not-git');
    const files = [...new Set(paths.map((p) => p.replace(/\\/g, '/')))].filter((p) => p && fs.existsSync(path.join(root, ...p.split('/'))));
    if (!files.length) return skip('unchanged');
    const st = git(['-c', 'core.quotePath=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--', ...files], root);
    if (st.code !== 0) return skip('git', lines(st.stderr)[0]);
    if (!st.stdout.trim()) return skip('unchanged');
    const unlock = acquireMergeLock(root, QED_WRITE_LOCK_WAIT_MS, { waitHolds: false });
    if (!unlock) return skip('locked');
    try {
      if (mainBusyReason(root)) return skip('busy');
      const add = gitPatient(['add', '--', ...files], root);
      if (add.code !== 0) return skip('git', lines(`${add.stderr}\n${add.stdout}`)[0]);
      const c = gitPatient(['commit', ...gitCommitOptions(), '--quiet', '-m', message, '--', ...files], root);
      if (c.code !== 0) return skip('git', lines(`${c.stderr}\n${c.stdout}`)[0]);
      return { commit: git(['rev-parse', 'HEAD'], root).stdout.trim() || null };
    } finally {
      unlock();
    }
  } catch (e) {
    return skip('git', (e as Error).message);
  }
}

/**
 * The card of `taskId` QED just wrote in `root` (where it is live, `taskRootFor`): committed at once in the main checkout
 * as «T-042 «…»: <what>» — {@link commitQedWrite}; in a task's worktree nothing.
 */
export function commitTaskCard(root: string, taskId: string, title: string | null | undefined, what: string): QedWriteCommit {
  return commitQedWrite(root, [`${QED_DIR}/${TASKS_DIR}/${taskId}.md`], `${taskRef(taskId, title)}: ${what}`);
}
