/**
 * chokidar watcher over `.qed/{tasks,decisions,sessions}` of the main checkout and of every task worktree,
 * `.qed/wt` itself to notice worktrees appearing/disappearing, `.qed/config.yaml` of the main checkout
 * (parallel.mode / ai.* / release take effect without a restart), `.qed/release/` of the main checkout (the state of
 * the releases after closings, T-067) and `.qed/review/` of it (the second opinion, T-072: its `.json` states only).
 * Atomic temp files (`*.tmp-*`) are ignored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import { QED_DIR, configPath, recordsDir, releaseDir, reviewDir, sessionsDir, tasksDir, worktreesDir } from '../shared/store.js';

export type WatchKind = 'task' | 'record' | 'session' | 'worktree' | 'config' | 'release' | 'review' | 'close';
export type WatchEventName = 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';

export interface WatchEvent {
  kind: WatchKind;
  event: WatchEventName;
  /** absolute path of the file (or worktree dir) */
  path: string;
  /** checkout the file belongs to (main root or a worktree) */
  checkout: string;
}

export interface Watcher {
  addCheckout(dir: string): void;
  /**
   * Lets go of a worktree that is about to be removed (a refused start, T-150): its folders are unwatched, and a
   * registration still pending from its `addDir` does not happen — it would recreate `.qed/tasks` etc. while git deletes
   * the folder and keep their handles open. `addCheckout` of the same folder follows it again.
   */
  dropCheckout(dir: string): void;
  close(): Promise<void>;
}

export const WATCH_DEBOUNCE_MS = 150;
/** How often a worktree that appeared in `.qed/wt` is looked at until git has filled it. */
export const WORKTREE_POLL_MS = 100;
/** Past this a worktree is followed as it is: a lock left by hand (`git worktree lock`) must not hide it for good. */
export const WORKTREE_FILL_MAX_MS = 30_000;

/**
 * git is still filling the worktree `dir`: its `.git` file points to the worktree's own git folder, and `git worktree
 * add` keeps a `locked` file there until the checkout is over. A folder without a `.git` file (no worktree of git, a
 * test's) — not filling.
 */
export function worktreeFilling(dir: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, '.git'), 'utf8');
  } catch {
    return false;
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return !!m && fs.existsSync(path.join(path.resolve(dir, m[1]), 'locked'));
}

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function ensureDir(d: string): void {
  try {
    fs.mkdirSync(d, { recursive: true });
  } catch {
    /* read-only checkout: chokidar simply gets nothing from here */
  }
}

export function startWatcher(root: string, onEvent: (e: WatchEvent) => void, log: (line: string) => void = () => {}, onReady?: () => void): Watcher {
  // norm(dir) → {kind, checkout, the dir as watched}
  const dirs = new Map<string, { kind: WatchKind; checkout: string; dir: string }>();
  // worktrees let go of before their removal (norm): their late `addDir` registers nothing
  const dropped = new Set<string>();
  /** closed: a worktree still waited for (up to 30 s) is not followed any more */
  let closed = false;
  const wtDir = worktreesDir(root);
  const cfg = configPath(root);
  const cfgKey = norm(cfg);
  ensureDir(sessionsDir(root));
  ensureDir(wtDir);

  const watcher: FSWatcher = watch([], {
    ignoreInitial: true,
    depth: 0,
    persistent: true,
    ignored: (p: string) => /\.tmp-/.test(path.basename(p)),
    awaitWriteFinish: { stabilityThreshold: WATCH_DEBOUNCE_MS, pollInterval: 50 },
  });
  watcher.once('ready', () => { if (!closed) onReady?.(); });

  const register = (checkout: string): void => {
    const add: string[] = [];
    for (const [kind, dir] of [
      ['task', tasksDir(checkout)],
      ['record', recordsDir(checkout)],
      ['session', sessionsDir(checkout)],
    ] as Array<[WatchKind, string]>) {
      ensureDir(dir);
      if (!fs.existsSync(dir)) continue;
      dirs.set(norm(dir), { kind, checkout, dir });
      add.push(dir);
    }
    if (add.length) watcher.add(add);
  };

  /** Unwatches the folders of the worktree `checkout` (never the main checkout's). */
  const forget = (checkout: string): void => {
    const key = norm(checkout);
    if (key === norm(root)) return;
    const gone: string[] = [];
    for (const [k, v] of dirs)
      if (v.kind !== 'worktree' && norm(v.checkout) === key) {
        dirs.delete(k);
        gone.push(v.dir);
      }
    if (gone.length) watcher.unwatch(gone);
  };

  register(root);
  const close = path.join(sessionsDir(root), 'close');
  ensureDir(close);
  if (fs.existsSync(close)) {
    dirs.set(norm(close), { kind: 'close', checkout: root, dir: close });
    watcher.add(close);
  }
  // the releases run in the main checkout only: its own folder, made now so a first release is seen
  const rel = releaseDir(root);
  ensureDir(rel);
  if (fs.existsSync(rel)) {
    dirs.set(norm(rel), { kind: 'release', checkout: root, dir: rel });
    watcher.add(rel);
  }
  // the second opinion runs for the main checkout too (T-072): its states, not its answers and task files
  const rev = reviewDir(root);
  ensureDir(rev);
  if (fs.existsSync(rev)) {
    dirs.set(norm(rev), { kind: 'review', checkout: root, dir: rev });
    watcher.add(rev);
  }
  if (fs.existsSync(cfg)) watcher.add(cfg);
  dirs.set(norm(wtDir), { kind: 'worktree', checkout: root, dir: wtDir });
  if (fs.existsSync(wtDir)) {
    watcher.add(wtDir);
    for (const name of fs.readdirSync(wtDir)) {
      const wt = path.join(wtDir, name);
      if (fs.existsSync(path.join(wt, QED_DIR))) register(wt);
    }
  }

  watcher.on('all', (event, p) => {
    const abs = path.resolve(p);
    if (norm(abs) === cfgKey) {
      if (event === 'add' || event === 'change' || event === 'unlink') onEvent({ kind: 'config', event, path: abs, checkout: root });
      return;
    }
    const parent = norm(path.dirname(abs));
    const hit = dirs.get(parent);
    if (!hit) return;
    if (hit.kind === 'worktree') {
      if (event !== 'addDir' && event !== 'unlinkDir') return;
      if (event === 'addDir') {
        // a fresh `git worktree add` fills the dir for a second or more; register when `.qed/` is there and git is over
        // — unless the worktree was let go of meanwhile (its start refused, the folder on its way out). Followed while it
        // was filled, its cards and records came as an add event each (T-213: 137–400 of them), and each read the card
        // in every checkout: the server stood 1–3.5 s at each new session. Its event — the full state with what git
        // wrote meanwhile — comes once it is followed: one state of a filled worktree, not one of a half-filled one and
        // another after it (each ~1 MB to every board, the phone's among them).
        const tryRegister = (attempt: number) => {
          if (closed || dropped.has(norm(abs))) return;
          const late = attempt * WORKTREE_POLL_MS >= WORKTREE_FILL_MAX_MS;
          if (fs.existsSync(path.join(abs, QED_DIR)) && (late || !worktreeFilling(abs))) {
            register(abs);
            onEvent({ kind: 'worktree', event: 'addDir', path: abs, checkout: root });
          } else if (!late) setTimeout(() => tryRegister(attempt + 1), WORKTREE_POLL_MS);
        };
        tryRegister(0);
        return;
      }
      // the worktree is gone: its watches go too; a worktree made again in its place is a new one
      forget(abs);
      dropped.delete(norm(abs));
      onEvent({ kind: 'worktree', event: event as WatchEventName, path: abs, checkout: root });
      return;
    }
    if (event === 'addDir' || event === 'unlinkDir') return;
    const ext = path.extname(abs).toLowerCase();
    const json = hit.kind === 'session' || hit.kind === 'release' || hit.kind === 'review' || hit.kind === 'close';
    if (json ? ext !== '.json' : ext !== '.md') return;
    onEvent({ kind: hit.kind, event: event as WatchEventName, path: abs, checkout: hit.checkout });
  });
  watcher.on('error', (e) => log(`слежение за файлами: ${(e as Error).message}`));

  return {
    addCheckout: (dir) => {
      dropped.delete(norm(dir));
      register(dir);
    },
    dropCheckout: (dir) => {
      if (norm(dir) === norm(root)) return;
      dropped.add(norm(dir));
      forget(dir);
    },
    close: () => {
      closed = true;
      return watcher.close();
    },
  };
}
