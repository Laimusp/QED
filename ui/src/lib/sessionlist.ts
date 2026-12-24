/**
 * The list of «Сессии» (T-108, T-180, ui/design/sessions.md): which rows, in which order and under which heads, by the
 * person's choice of order (`SessionsOrder`) — by state (groups «Ждут тебя», «Второе мнение», «Работают», «Стоят»), by
 * projects (each project's name over its rows, always) or in one run; and how wide the list is. Ctrl+1..9 go by the
 * tabs whatever the order (`SessRow.tab`). Pure: the component passes the store's data in.
 */
import type { AwaySession, MergeWait, ReleaseMode, ReleaseRun, ReviewRun, SessionInfo, SessionOrder, Task } from '@shared/api';
import { LOOSE_HEAD, LOOSE_REF, SESSIONS_GROUP_LABEL, SESSIONS_ORDER_LABEL, type SessionsGroup, type SessionsOrder } from '@shared/labels';
import { awayGroups, homeAt, projectKey } from './projects';
import { orderListFor, sortByOrder } from './sessionorder';
import { reviewOf, shownState, taskHoldOf, type ShownState, type TaskHold } from './sessionstate';

export const SESSIONS_ORDERS = Object.keys(SESSIONS_ORDER_LABEL) as SessionsOrder[];
/** By projects — the list as it was before the choice came. */
export const DEFAULT_SESSIONS_ORDER: SessionsOrder = 'project';

/** The order the browser kept (`localStorage`); anything else — the default. */
export function parseSessionsOrder(raw: string | null | undefined): SessionsOrder {
  return SESSIONS_ORDERS.find((o) => o === raw) ?? DEFAULT_SESSIONS_ORDER;
}

/** The list's width (px), dragged by its right edge: at least a number and ~16 characters of a title… */
export const SESS_W_MIN = 240;
/** …at most a title of ~50 characters in a line… */
export const SESS_W_MAX = 520;
/** …and as it was until dragged. */
export const SESS_W_DEFAULT = 300;
/** The task panel's width in «Сессии» (px), dragged by its left edge: half of its usual 400… */
export const SESS_PANEL_W_MIN = 200;
/** …at most wider than usual (same ceiling as the left list)… */
export const SESS_PANEL_W_MAX = 520;
/** …and as wide as the board's panel until dragged. */
export const SESS_PANEL_W_DEFAULT = 400;
/** What the session in the middle keeps beside both columns: the chat before its narrow mode (560, as on a phone). */
const SESS_CENTER_MIN = 560;
/** Below this window width the panel floats over the session (app.css), so it does not squeeze the middle. */
const SESS_PANEL_FLOAT_BELOW = 1100;
/**
 * What the session in the middle and the task's panel keep beside the list: the chat before its narrow mode (560, as on
 * a phone) and the panel of 400 — 1440 px lets the list grow to 480, 1920 to 520.
 */
const BESIDE_MIN = SESS_CENTER_MIN + SESS_PANEL_W_DEFAULT;

/** The widest the list gets in this window: never so wide the session and its task's panel get squeezed. */
export function sessListWidthMax(windowWidth: number): number {
  return Math.max(SESS_W_MIN, Math.min(SESS_W_MAX, Math.floor(windowWidth - BESIDE_MIN)));
}

/** A width within this window's bounds. */
export function clampSessListWidth(width: number, windowWidth: number): number {
  return Math.min(sessListWidthMax(windowWidth), Math.max(SESS_W_MIN, Math.round(width)));
}

/** The width the person dragged (`saved`); none or broken — the default. The window clamps it when drawn. */
export function startSessListWidth(saved: string | null): number {
  const w = saved === null ? NaN : Number(saved);
  return Number.isFinite(w) && w >= SESS_W_MIN && w <= SESS_W_MAX ? Math.round(w) : SESS_W_DEFAULT;
}

/** The widest the task panel gets in «Сессии»: leaves the list and the session in the middle their room. */
export function sessPanelWidthMax(windowWidth: number, listWidth = SESS_W_DEFAULT): number {
  if (windowWidth < SESS_PANEL_FLOAT_BELOW) return Math.max(SESS_PANEL_W_MIN, Math.min(SESS_PANEL_W_MAX, Math.floor(windowWidth - 24)));
  const left = clampSessListWidth(listWidth, windowWidth);
  return Math.max(SESS_PANEL_W_MIN, Math.min(SESS_PANEL_W_MAX, Math.floor(windowWidth - left - SESS_CENTER_MIN)));
}

/** A task panel width within this window's bounds. */
export function clampSessPanelWidth(width: number, windowWidth: number, listWidth = SESS_W_DEFAULT): number {
  return Math.min(sessPanelWidthMax(windowWidth, listWidth), Math.max(SESS_PANEL_W_MIN, Math.round(width)));
}

/** The task panel width the person dragged (`saved`); none or broken — the default. The window clamps it when drawn. */
export function startSessPanelWidth(saved: string | null): number {
  const w = saved === null ? NaN : Number(saved);
  return Number.isFinite(w) && w >= SESS_PANEL_W_MIN && w <= SESS_PANEL_W_MAX ? Math.round(w) : SESS_PANEL_W_DEFAULT;
}

/** A row of the list: a tab of the open project or a live session of another one («все проекты»). */
export interface SessRow {
  id: string;
  /** the open project's tab: its place among the tabs (Ctrl+N is N − 1) — the row has ×; null — another project's */
  tab: number | null;
  /** undefined — a tab whose session the board no longer knows */
  session: SessionInfo | undefined;
  /** another project's session — its row leads there first (`goToSession`); null — the open project's */
  away: AwaySession | null;
  /** the project's name and root; a chat without a project (T-200) — «без проекта» and '' */
  project: string;
  root: string;
  /** a chat without a project (T-200, `SessionInfo.loose`): under «Без проекта», below the projects */
  loose: boolean;
  /** the task's title ('' — a chat, or no card) */
  title: string;
  /** its task is an analysis: «А» after the number */
  analysis: boolean;
  /** its task's second opinion (the open project's from `reviews`, another one's with the session) */
  review: ReviewRun | undefined;
  /** its task's merge/release hold context (T-365) */
  hold?: TaskHold;
  live: boolean;
  /** what its glyph shows; null — no session */
  shown: ShownState | null;
  /**
   * its move waits for Claude (T-205, `SessionInfo.move`): the place's name (`loose` — out of every project), and
   * whether the row already stands under that place's head (by projects, the place in the list) — else it names it
   */
  move?: { name: string; loose: boolean; shown: boolean };
}

/** A head and its rows. */
export interface SessBlock {
  key: string;
  /** over the rows: a project's name, a group's name; null — none (one run) */
  head: string | null;
  /** the head's tooltip (a project's root) */
  headTitle?: string;
  /** a group's number of rows (by state) */
  count?: number;
  /** The open project remains a drop target even without tabs. */
  home?: boolean;
  /**
   * by projects (T-200): a chat dropped on the block goes there — a project's root, null — «Без проекта»; undefined —
   * no place to drop (by state, in one run)
   */
  drop?: string | null;
  rows: SessRow[];
}

export interface SessionListInput {
  order: SessionsOrder;
  /** «все проекты» on: the other projects' live sessions are listed too */
  all: boolean;
  tabs: readonly string[];
  sessions: ReadonlyMap<string, SessionInfo>;
  tasks: ReadonlyMap<string, Pick<Task, 'title' | 'kind'> & Partial<Pick<Task, 'status' | 'merge'>>>;
  reviews: ReadonlyMap<string, ReviewRun>;
  mergeWaits?: ReadonlyMap<string, MergeWait>;
  releases?: ReadonlyMap<string, ReleaseRun>;
  merging?: ReadonlyMap<string, string>;
  releaseMode?: ReleaseMode | null;
  away: readonly AwaySession[];
  /** the order of the projects (`withPins` over «Открытые») */
  projects: readonly string[];
  repo: { root: string; name: string } | null;
  isLive: (s: SessionInfo) => boolean;
  /** a chat is being dragged (T-200): «Без проекта» stands at the bottom even with no rows — the place to drop it out of a project */
  looseDrop?: boolean;
  /** manual session order per group from the server (T-324); omitted — keeps tab/started order */
  sessionOrder?: SessionOrder;
}

export interface SessionList {
  blocks: SessBlock[];
  /** other projects' rows without a project's head over them (by state, in one run): each row names its project */
  named: boolean;
}

/** Which group of «по состоянию» a row goes to. */
export function groupOf(shown: ShownState | null): SessionsGroup {
  switch (shown) {
    case 'waiting':
    case 'needs_input':
      return 'calls';
    case 'review':
      return 'review';
    case 'starting':
    case 'running':
    case 'background':
    case 'merge':
    case 'merging':
    case 'release':
    case 'released':
    case 'closed':
      return 'work';
    default:
      // stopped at the limit or asleep till its reset, ended, crashed, no session
      return 'still';
  }
}

const GROUPS = Object.keys(SESSIONS_GROUP_LABEL) as SessionsGroup[];

function tabRow(id: string, tab: number, i: SessionListInput): SessRow {
  const s = i.sessions.get(id);
  const t = s?.task ? i.tasks.get(s.task) : undefined;
  const live = !!s && i.isLive(s);
  const review = s ? reviewOf(s, i.reviews) : undefined;
  const hold = s
    ? taskHoldOf(s, { tasks: i.tasks, mergeWaits: i.mergeWaits, releases: i.releases, merging: i.merging, releaseMode: i.releaseMode })
    : undefined;
  const shown = !s ? null : live ? shownState(s, review, hold) : s.state === 'crashed' ? 'crashed' : s.state === 'ended' ? 'ended' : null;
  const loose = s?.loose === true;
  return {
    id,
    tab,
    session: s,
    away: null,
    project: loose ? LOOSE_REF : (i.repo?.name ?? ''),
    root: loose ? '' : (i.repo?.root ?? ''),
    loose,
    title: t?.title ?? '',
    analysis: t?.kind === 'analysis',
    review,
    ...(hold ? { hold } : {}),
    live,
    shown,
    ...moveOf(s, live),
  };
}

function awayRow(a: AwaySession): SessRow {
  const hold = taskHoldOf(a);
  return {
    id: a.session_id,
    tab: null,
    session: a,
    away: a,
    project: a.repo_name,
    root: a.repo,
    loose: false,
    title: a.title,
    analysis: a.kind === 'analysis',
    review: a.review,
    ...(hold ? { hold } : {}),
    live: true,
    shown: shownState(a, a.review, hold),
    ...moveOf(a, true),
  };
}

/** A live chat's move that waits for Claude (T-205): the place it goes, not under its head yet. */
function moveOf(s: SessionInfo | undefined, live: boolean): Pick<SessRow, 'move'> {
  return s?.move && live ? { move: { name: s.move.name, loose: s.move.to === null, shown: false } } : {};
}

/** Stable block key for a project across `home` ↔ `away` switches so React keeps its DOM nodes and headings in place. */
function projectBlockKey(root: string | null | undefined): string {
  return `proj:${projectKey(root)}`;
}

/** The key of the block a chat whose move waits for Claude stands in (T-205): «Без проекта», the open project, another one. */
function moveKey(r: SessRow, home: string, repo: SessionListInput['repo']): string | undefined {
  const to = r.move && r.session?.move ? r.session.move.to : undefined;
  if (to === undefined) return undefined;
  if (to === null) return 'loose';
  return repo && projectKey(to) === projectKey(repo.root) ? home : projectBlockKey(to);
}

/**
 * Chats whose move waits for Claude stand in their new place at once (T-205): the row goes to that block — when the
 * list has it (another project with «все проекты» off has none: the row stays and names the place).
 */
function placeMoves(blocks: SessBlock[], home: string, repo: SessionListInput['repo']): void {
  for (const b of blocks) {
    for (const r of [...b.rows]) {
      const key = moveKey(r, home, repo);
      if (key === undefined || key === b.key) continue;
      const dest = blocks.find((x) => x.key === key);
      if (!dest) continue;
      b.rows = b.rows.filter((x) => x !== r);
      dest.rows.push({ ...r, move: { ...r.move!, shown: true } });
    }
  }
}

/** The second line of a chat whose move waits for its agent (T-205): where it goes, once it answers; `who` — «Claude», «Codex». */
export function moveWaitText(m: NonNullable<SessRow['move']>, who = 'Claude'): string {
  if (m.shown) return `перенесётся, когда ${who} ответит`;
  return m.loose ? `станет чатом без проекта, когда ${who} ответит` : `перенесётся в ${m.name}, когда ${who} ответит`;
}

/** A row that may be dragged onto another project (T-200): a chat without a task the board knows. */
export const movableRow = (r: SessRow): boolean => !!r.session && !r.session.task;

/**
 * The blocks of the list. By projects: every project with live sessions in the order of «Открытые» (T-112), the open
 * one in its place with its tabs (T-113), each under its name — the open one's too, «все проекты» off or on (T-180);
 * the chats without a project (T-200) last, under «Без проекта» — while there are any, or while a chat is dragged. By
 * state and in one run: the same rows in the same sequence, under the groups' names (an empty group has none) or
 * under none.
 */
export function sessionBlocks(i: SessionListInput): SessionList {
  const groups = i.all ? awayGroups(i.projects, i.away, i.sessionOrder) : [];
  const at = i.all ? homeAt(i.projects, i.repo?.root, groups) : 0;
  // a tab keeps its place among the tabs (Ctrl+N) whichever block it goes to
  const tabs = i.tabs.map((id, n) => tabRow(id, n, i));
  const home: SessBlock = {
    key: projectBlockKey(i.repo?.root),
    head: i.repo?.name ?? 'этот проект',
    headTitle: i.repo?.root,
    home: true,
    ...(i.repo ? { drop: i.repo.root } : {}),
    rows: tabs.filter((r) => !r.loose),
  };
  const loose: SessBlock = { key: 'loose', head: LOOSE_HEAD, drop: null, rows: tabs.filter((r) => r.loose) };
  const awayBlock = (g: (typeof groups)[number]): SessBlock => ({ key: projectBlockKey(g.root), head: g.name, headTitle: g.root, drop: g.root, rows: g.sessions.map(awayRow) });
  const all = [...groups.slice(0, at).map(awayBlock), home, ...groups.slice(at).map(awayBlock), loose];
  if (i.order === 'project') placeMoves(all, home.key, i.repo);
  if (i.sessionOrder) {
    for (const b of all) {
      if (b.drop === undefined || b.rows.length <= 1) continue;
      const saved = orderListFor(i.sessionOrder, b.drop);
      if (saved.length) b.rows = sortByOrder(b.rows, (r) => r.id, (r) => r.session?.started, saved);
    }
  }
  const byProject = all.filter((b) => b !== loose || b.rows.length || i.looseDrop);
  if (i.order === 'project') return { blocks: byProject, named: false };
  const rows = byProject.flatMap((b) => b.rows);
  // another project's rows among them (or no project's): without a project's head over them, each row names its project
  const named = rows.some((r) => r.away !== null || r.loose);
  if (i.order === 'flat') return { blocks: rows.length ? [{ key: 'all', head: null, rows }] : [], named };
  const blocks: SessBlock[] = [];
  for (const g of GROUPS) {
    const mine = rows.filter((r) => groupOf(r.shown) === g);
    if (mine.length) blocks.push({ key: `group:${g}`, head: SESSIONS_GROUP_LABEL[g], count: mine.length, rows: mine });
  }
  return { blocks, named };
}
