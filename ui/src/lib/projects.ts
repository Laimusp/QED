/**
 * Several projects on one board (T-030, ui/design/projects.md): one project on screen; the server's terminals of the others
 * (`AppState.away`) count in «Ждут тебя», «(N) QED» and the sound, put the dot on the project button and fill «Открытые».
 * A project has no colour and no letter — its folder's name is its only mark.
 */
import { PINNED_MAX, PROJECT_NAME_MAX, type AwaySession, type ProjectPrefs, type ProjectsUpdate, type RepoInfo, type ReviewRun, type SessionInfo, type SessionOrder, type SessionState } from '@shared/api';
import { orderListFor, sortByOrder } from './sessionorder';
import { callsPerson, reviewOf, taskHoldOf, type BoardHolds } from './sessionstate';

/**
 * The key a project root compares by: a Windows path (a drive letter or a backslash) without case and with one kind of
 * slash, as the server's `rootKey`; no trailing slash. '' — no project.
 */
export function projectKey(root: string | null | undefined): string {
  if (!root) return '';
  const p = root.replace(/[\\/]+$/, '');
  return /^[A-Za-z]:|\\/.test(root) ? p.replace(/\//g, '\\').toLowerCase() : p;
}

export function sameRoot(a: string | null | undefined, b: string | null | undefined): boolean {
  return projectKey(a) === projectKey(b);
}

const LIVE: readonly SessionState[] = ['starting', 'running', 'waiting', 'background', 'limit', 'needs_input'];
const live = (s: Pick<SessionInfo, 'state'>): boolean => LIVE.includes(s.state);
/** Claude waits for the person there — not only for review, merge queue or active release (T-180, T-365): as «Ждут тебя» counts. */
const waits = (s: SessionInfo | AwaySession, reviews?: ReadonlyMap<string, ReviewRun>, holds?: BoardHolds): boolean =>
  (!!s.task || s.chat === true) && callsPerson(s, reviewOf(s, reviews), taskHoldOf(s, holds));

/**
 * The order of «Открытые»: the projects with live sessions (the open one too) by key. The ones listed already keep their
 * places — the rows never jump while Claude works; a project that has just got a live session goes last (two at once —
 * by their earliest session); one without live sessions leaves. `prev` comes back as it is when nothing changed.
 */
export function orderProjects(prev: readonly string[], repo: Pick<RepoInfo, 'root'> | null, sessions: readonly SessionInfo[], away: readonly AwaySession[]): readonly string[] {
  const first = new Map<string, number>();
  const note = (root: string, started: string): void => {
    const k = projectKey(root);
    const t = Date.parse(started) || 0;
    const cur = first.get(k);
    if (cur === undefined || t < cur) first.set(k, t);
  };
  if (repo) for (const s of sessions) if (live(s) && !s.loose) note(repo.root, s.started);
  for (const a of away) if (live(a) && !a.loose) note(a.repo, a.started);
  const kept = prev.filter((k) => first.has(k));
  const fresh = [...first.keys()].filter((k) => !kept.includes(k)).sort((a, b) => first.get(a)! - first.get(b)!);
  const next = [...kept, ...fresh];
  return next.length === prev.length && next.every((k, i) => k === prev[i]) ? prev : next;
}

/** A row of «Открытые» in the project menu. */
export interface OpenProject {
  root: string;
  name: string;
  /** live sessions there */
  live: number;
  /** of them, where Claude waits for the person (`waiting` / `needs_input`) — as «Ждут тебя» counts */
  waiting: number;
  /** the project on screen */
  current: boolean;
}

/** «Открытые» in `order` (`orderProjects`): the open project from its own sessions, the others from `away`. */
export function openProjects(
  order: readonly string[],
  repo: Pick<RepoInfo, 'root' | 'name'> | null,
  sessions: readonly SessionInfo[],
  away: readonly AwaySession[],
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): OpenProject[] {
  const here = repo ? projectKey(repo.root) : null;
  const out: OpenProject[] = [];
  for (const key of order) {
    if (key === here && repo) {
      const mine = sessions.filter((s) => live(s) && !s.loose);
      if (mine.length) out.push({ root: repo.root, name: repo.name, live: mine.length, waiting: mine.filter((s) => waits(s, reviews, holds)).length, current: true });
      continue;
    }
    const theirs = away.filter((a) => live(a) && projectKey(a.repo) === key);
    if (theirs.length) out.push({ root: theirs[0].repo, name: theirs[0].repo_name, live: theirs.length, waiting: theirs.filter((a) => waits(a)).length, current: false });
  }
  return out;
}

/** Claude waits for the person in another project: the dot on the project button. */
export function waitsElsewhere(away: readonly AwaySession[]): boolean {
  return away.some((a) => waits(a));
}

/** A project of «все проекты» in «Сессии» (T-112): its folder's name and its sessions. */
export interface AwayGroup {
  root: string;
  name: string;
  sessions: AwaySession[];
}

/**
 * The other projects' sessions for «Сессии» with «все проекты» on (T-112): projects in the order of «Открытые»
 * (`orderProjects`; one not there yet — after them), a project's sessions by the time they began. Live ones with a task
 * or a chat only: a session started outside QED has no terminal on the board — its row would lead nowhere.
 */
export function awayGroups(order: readonly string[], away: readonly AwaySession[], sessionOrder?: SessionOrder): AwayGroup[] {
  const by = new Map<string, AwayGroup>();
  for (const a of away) {
    if (!live(a) || (!a.task && a.chat !== true)) continue;
    const k = projectKey(a.repo);
    const g = by.get(k);
    if (g) g.sessions.push(a);
    else by.set(k, { root: a.repo, name: a.repo_name, sessions: [a] });
  }
  for (const g of by.values()) {
    const saved = orderListFor(sessionOrder, g.root);
    g.sessions = sortByOrder(g.sessions, (x) => x.session_id, (x) => x.started, saved);
  }
  const rank = (k: string): number => {
    const i = order.indexOf(k);
    return i < 0 ? order.length : i;
  };
  return [...by.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([, g]) => g);
}

/**
 * Where the open project's tabs go among `groups` (`awayGroups`) with «все проекты» on (T-113): how many other projects
 * come before it in `order`. A switch to another project only swaps which group has the tabs — no project moves. One
 * not in `order` (no live sessions) — last: its first live session puts it last in «Открытые» too, so it stays put.
 */
export function homeAt(order: readonly string[], root: string | null | undefined, groups: readonly Pick<AwayGroup, 'root'>[]): number {
  const i = root ? order.indexOf(projectKey(root)) : -1;
  if (i < 0) return groups.length;
  const n = groups.findIndex((g) => {
    const j = order.indexOf(projectKey(g.root));
    return j < 0 || j > i;
  });
  return n < 0 ? groups.length : n;
}

// ---------- pinned projects and own names (T-076) ----------------------------------------------------------------

export const NO_PREFS: ProjectPrefs = { pinned: [], names: {} };

/** `AppState.projects` as the board keeps it: a server older than T-076 sends none, a broken one — nothing usable. */
export function prefsOf(v: unknown): ProjectPrefs {
  if (!v || typeof v !== 'object') return NO_PREFS;
  const o = v as Partial<ProjectPrefs>;
  const pinned = Array.isArray(o.pinned) ? o.pinned.filter((x): x is string => typeof x === 'string' && !!x) : [];
  const names: Record<string, string> = {};
  if (o.names && typeof o.names === 'object' && !Array.isArray(o.names)) for (const [k, n] of Object.entries(o.names)) if (typeof n === 'string' && n) names[k] = n;
  return { pinned, names };
}

/** The folder's name of a root: the project's name until it gets its own. */
export function folderName(root: string): string {
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || root;
}

/** The project's own name ('' — none). */
export function ownName(prefs: ProjectPrefs, root: string | null | undefined): string {
  const k = projectKey(root);
  if (!k) return '';
  for (const [r, n] of Object.entries(prefs.names)) if (projectKey(r) === k) return n;
  return '';
}

/**
 * What the board calls the project: its own name, else its folder's — as the server names it in `RepoInfo.name` and
 * `AwaySession.repo_name`, but from the board's `projects`, which change at once (`updateProjects`).
 */
export function projectName(prefs: ProjectPrefs, root: string): string {
  return ownName(prefs, root) || folderName(root);
}

export function isPinned(prefs: ProjectPrefs, root: string | null | undefined): boolean {
  const k = projectKey(root);
  return !!k && prefs.pinned.some((r) => projectKey(r) === k);
}

/**
 * The order of projects with pins (T-076): the pinned ones first in the person's order, then `order` («Открытые»)
 * without them — what «Сессии» with «все проекты» goes by (`awayGroups`, `homeAt`). `order` comes back as it is with no pins.
 */
export function withPins(pinned: readonly string[], order: readonly string[]): readonly string[] {
  if (!pinned.length) return order;
  const keys = pinned.map(projectKey);
  return [...keys, ...order.filter((k) => !keys.includes(k))];
}

/** A row of the project menu: a pinned project, one of «Открытые» or of «Недавние». */
export interface MenuProject extends OpenProject {
  /** the folder's name: the name while there is no own one, the hint of the rename field */
  folder: string;
  /** the own name ('' — none) */
  own: string;
  pinned: boolean;
}

export interface ProjectMenu {
  /** the pinned projects in the person's order, live or not */
  pinned: MenuProject[];
  /** projects with live sessions, not pinned, in `order` (`orderProjects`) */
  opened: MenuProject[];
  /** the recent folders that are in neither list, newest first */
  recent: MenuProject[];
}

/** The three parts of the project menu (`ui/design/projects.md`, `ui/design/project-pins.md`): a project is in one of them only. */
export function projectMenu(
  prefs: ProjectPrefs,
  order: readonly string[],
  repo: Pick<RepoInfo, 'root' | 'name'> | null,
  sessions: readonly SessionInfo[],
  away: readonly AwaySession[],
  recent: readonly string[],
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): ProjectMenu {
  const here = repo ? projectKey(repo.root) : '';
  const row = (root: string, base: Omit<OpenProject, 'name'>): MenuProject => ({
    ...base,
    root,
    name: projectName(prefs, root),
    folder: folderName(root),
    own: ownName(prefs, root),
    current: projectKey(root) === here,
    pinned: isPinned(prefs, root),
  });
  const opened = openProjects(order, repo, sessions, away, reviews, holds);
  const live = new Map(opened.map((p) => [projectKey(p.root), p]));
  const pinned = prefs.pinned.map((root) => row(root, live.get(projectKey(root)) ?? { root, live: 0, waiting: 0, current: false }));
  const taken = new Set([...prefs.pinned.map(projectKey), ...live.keys()]);
  return {
    pinned,
    opened: opened.filter((p) => !isPinned(prefs, p.root)).map((p) => row(p.root, p)),
    recent: recent.filter((r) => !taken.has(projectKey(r))).map((r) => row(r, { root: r, live: 0, waiting: 0, current: false })),
  };
}

/** `list` with the item at `from` put at `to` (both clamped); the same array when nothing moves. */
export function moveItem<T>(list: readonly T[], from: number, to: number): readonly T[] {
  const f = Math.max(0, Math.min(list.length - 1, from));
  const t = Math.max(0, Math.min(list.length - 1, to));
  if (f === t || !list.length) return list;
  const out = list.slice();
  const [x] = out.splice(f, 1);
  out.splice(t, 0, x);
  return out;
}

/**
 * The pinned list after pinning `root` (to the end, as the server's PINNED_MAX allows) or unpinning it; `null` — no room
 * left to pin (the person hears why).
 */
export function togglePin(prefs: ProjectPrefs, root: string): string[] | null {
  const k = projectKey(root);
  if (isPinned(prefs, root)) return prefs.pinned.filter((r) => projectKey(r) !== k);
  if (prefs.pinned.length >= PINNED_MAX) return null;
  return [...prefs.pinned, root];
}

/** An own name as the server keeps it: one line, at most PROJECT_NAME_MAX characters; '' — the folder's name. */
export function cleanProjectName(v: string, root: string): string {
  const line = Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, PROJECT_NAME_MAX).join('').trim();
  return line === folderName(root) ? '' : line;
}

/** What the board shows at once while the server keeps the update (the server's own answer replaces it). */
export function applyPrefs(prev: ProjectPrefs, u: ProjectsUpdate): ProjectPrefs {
  let { pinned, names } = prev;
  if (u.pinned) pinned = u.pinned.filter((r, i, a) => a.findIndex((x) => projectKey(x) === projectKey(r)) === i);
  if (u.name) {
    const k = projectKey(u.name.root);
    const n = cleanProjectName(u.name.name ?? '', u.name.root);
    names = Object.fromEntries([...Object.entries(names).filter(([r]) => projectKey(r) !== k), ...(n ? [[u.name.root, n] as const] : [])]);
  }
  return { pinned, names };
}
