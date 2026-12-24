/**
 * The phone's choice of sessions (T-135, ui/design/phone-sessions.md): what the strip over a session, the summary under
 * the board and the list of sessions show. Pure: the components pass the store's data in.
 */
import type { AwaySession, ReviewRun, SessionInfo, SessionOrder } from '@shared/api';
import { taskRef } from '@shared/labels';
import { awayGroups, homeAt, type AwayGroup } from './projects';
import { shownState, taskHoldOf, type BoardHolds, type TaskHold } from './sessionstate';
import { plural, waitingRows } from './text';

/** A dot of the strip: the colour of the session's state, as its glyph (`IcState`) has it. */
export type DotTone = 'ok' | 'warn' | 'err' | 'dim' | 'accent' | 'merge' | 'release';

/**
 * The colour of a session's dot: matches its glyph (`IcState`) — running, background and pre-close done green; waiting
 * yellow; limit and crash red; review accent; merge queue / active merge lilac; active release turquoise (T-180, T-365, T-378).
 */
export function dotTone(
  s: (Pick<SessionInfo, 'state' | 'last_ask'> & Partial<Pick<SessionInfo, 'asleep' | 'closing'>>) | undefined,
  run?: ReviewRun | null,
  hold?: TaskHold | null,
): DotTone {
  if (!s) return 'dim';
  switch (shownState(s, run, hold)) {
    case 'release':
      return 'release';
    case 'merge':
    case 'merging':
      return 'merge';
    case 'review':
      return 'accent';
    case 'running':
    case 'background':
    case 'released':
    case 'closed':
      return 'ok';
    case 'waiting':
    case 'needs_input':
      return 'warn';
    case 'limit':
    case 'crashed':
      return 'err';
    default:
      return 'dim';
  }
}

export interface Dot {
  session: string;
  tone: DotTone;
  /** the session on screen */
  on: boolean;
}

/**
 * The tabs the phone's sideways swipe and dots walk through (T-286): only the open session's own section — either the
 * open project's sessions (`loose !== true`) or the chats without a project (`loose === true`), in tab order. No active
 * tab or not among `tabs` — empty.
 */
export function swipeTabs(
  tabs: readonly string[],
  byId: ReadonlyMap<string, Pick<SessionInfo, 'loose'>>,
  active: string | null,
): string[] {
  if (!active || !tabs.includes(active)) return [];
  const loose = byId.get(active)?.loose === true;
  return tabs.filter((id) => (byId.get(id)?.loose === true) === loose);
}

/**
 * Which tab becomes active after closing `closedId` (T-286): on the phone (`preferSection`), a neighbour in the same
 * section (open project vs «Без проекта») first so stopping or finishing a session stays in its section; if that
 * section is now empty, or on the PC, the neighbour in `tabs`.
 */
export function nextTabAfterClose(
  tabs: readonly string[],
  byId: ReadonlyMap<string, Pick<SessionInfo, 'loose'>>,
  closedId: string,
  preferSection: boolean,
): string | null {
  const idx = tabs.indexOf(closedId);
  if (idx < 0) return null;
  if (preferSection) {
    const section = swipeTabs(tabs, byId, closedId);
    const sIdx = section.indexOf(closedId);
    const sRest = section.filter((id) => id !== closedId);
    if (sRest.length) return sRest[Math.min(sIdx, sRest.length - 1)];
  }
  const rest = tabs.filter((id) => id !== closedId);
  return rest[Math.min(idx, rest.length - 1)] ?? null;
}

/** The dots of the open session's section in tab order — the order a sideways swipe follows (T-135, T-286). */
export function sessionDots(
  tabs: readonly string[],
  byId: ReadonlyMap<string, Pick<SessionInfo, 'state' | 'last_ask' | 'task' | 'loose'>>,
  active: string | null,
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): Dot[] {
  return swipeTabs(tabs, byId, active).map((id) => {
    const s = byId.get(id);
    const hold = s ? taskHoldOf(s as SessionInfo, holds) : undefined;
    return { session: id, tone: dotTone(s, s?.task ? reviews?.get(s.task) : undefined, hold), on: id === active };
  });
}

/**
 * How many sessions wait for the person besides the one on screen, every project's (the yellow number of the strip):
 * the one on screen is already looked at.
 */
export function waitingBesides(
  sessions: readonly SessionInfo[],
  away: readonly AwaySession[],
  active: string | null,
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): number {
  return waitingRows(sessions, () => undefined, undefined, away, reviews, holds).filter((r) => r.session !== active).length;
}

/**
 * The session the yellow number leads to: a question first (`needs_input`), then the open project's — no switch of the
 * project when one waits here — then the one waiting longest; never the one on screen. null — none waits.
 */
export function nextWaiting(
  sessions: readonly SessionInfo[],
  away: readonly AwaySession[],
  active: string | null,
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): string | null {
  const rows = waitingRows(sessions, () => undefined, undefined, away, reviews, holds).filter((r) => r.session !== active);
  if (!rows.length) return null;
  // `waitingRows` already puts the questions first and the longest waiting first within each; stable sort keeps that
  const ask = rows[0].state;
  const same = rows.filter((r) => r.state === ask);
  return (same.find((r) => !r.repo) ?? same[0]).session;
}

/**
 * Entries of the history the phone keeps in front of the board's own (boot.ts `watchBack`): 0 — nothing open; 1 — a
 * layer (Back closes every layer at once, T-122) or the list or a menu alone; 2 — the list of sessions over a layer
 * (the session on screen) or a menu over the list; 3 — a menu over the list over a layer (T-325: Back closes only the
 * menu first, then the list, then the session).
 */
export function backEntries(layer: boolean, list: boolean, menu = false): 0 | 1 | 2 | 3 {
  const base = layer || (!list && menu);
  return ((base ? 1 : 0) + (list ? 1 : 0) + (list && menu ? 1 : 0)) as 0 | 1 | 2 | 3;
}

/**
 * What the «×» of a row of the list does (T-149, T-197): `stop` — Claude stops once the person confirms it in the row
 * itself, then the tab closes; `close` — the session already ended, its tab just closes; null — no «×».
 * Every session among the open project's tabs has one, a task's as a chat's, in any state — as every tab of the PC has
 * its «×». Another project's row has none, as on «Сессии» of the PC: its tab is that project's.
 */
export type RowEnd = 'stop' | 'close' | null;

export function rowEnd(live: boolean, own: boolean): RowEnd {
  if (!own) return null;
  return live ? 'stop' : 'close';
}

/** «Чат «Кэш»» → «чат «Кэш»»: the chat's name after a verb («Остановить чат «Кэш»»). */
export const afterVerb = (chatName: string): string => chatName.charAt(0).toLowerCase() + chatName.slice(1);

/**
 * The session after a verb: a chat by its name («чат «Кэш»», «чат 21:40»), a task's by its number and title («сессию
 * T-002 «Кэш ответов API»»; a card gone — the number alone). `name` — what the row shows: the chat's name or the task's title.
 */
export const rowWho = (s: Pick<SessionInfo, 'task'>, name: string): string => (s.task ? `сессию ${taskRef(s.task, name)}` : afterVerb(name));

/** «Остановить чат «Кэш ответов»?», «Остановить сессию T-002 «Кэш»?» — the question of the confirm row. */
export const stopQuestion = (s: Pick<SessionInfo, 'task'>, name: string): string => `Остановить ${rowWho(s, name)}?`;

/** Under the question: what stays after the stop and how to go on — a chat from «Прошлые чаты», a task from its card (T-075). */
export const stopNote = (s: Pick<SessionInfo, 'task'>): string =>
  s.task ? 'Задача останется в работе — «Открыть сессию» на карточке продолжит разговор' : 'Разговор останется в «Прошлых чатах» — его можно продолжить';

/** «5 сессий», «1 сессия»: the open project's sessions in the summary under the board. */
export const sessionsText = (n: number): string => (n ? plural(n, ['сессия', 'сессии', 'сессий']) : 'Сессии');

/** «2 ждут», «1 ждёт»: the sessions that wait for the person, every project's. */
export const waitingText = (n: number): string => plural(n, ['ждёт', 'ждут', 'ждут']);

/** One group of the list of sessions. */
export type PickGroup =
  /** the open project's tabs; `name` — its name over them when other projects' groups are shown too */
  | { kind: 'here'; name: string | null }
  /** «Все проекты» on: another project's live sessions under its name (T-112) */
  | { kind: 'away'; group: AwayGroup }
  /** «Все проекты» off: the sessions of the other projects that wait for the person — seen without the switch */
  | { kind: 'waiting'; sessions: AwaySession[] };

/**
 * The groups of the list of sessions. «Все проекты» on — as «Сессии» of the PC (T-112, T-113): every project with live
 * sessions in the order of «Открытые», the open one in its place with its name. Off — the open project's tabs, then the
 * other projects' sessions that wait for the person (a question first, as «Ждут тебя»), if any.
 */
export function pickGroups(
  all: boolean,
  order: readonly string[],
  away: readonly AwaySession[],
  root: string | null,
  here: string | null,
  sessionOrder?: SessionOrder,
): PickGroup[] {
  if (all) {
    const groups = awayGroups(order, away, sessionOrder);
    const at = homeAt(order, root, groups);
    return [
      ...groups.slice(0, at).map((group): PickGroup => ({ kind: 'away', group })),
      { kind: 'here', name: here },
      ...groups.slice(at).map((group): PickGroup => ({ kind: 'away', group })),
    ];
  }
  // `away` holds the other projects only; a row of «Ждут тебя» has a task or is a chat of the board
  const byId = new Map(away.map((a) => [a.session_id, a]));
  const waiting = waitingRows([], () => undefined, undefined, away)
    .map((r) => byId.get(r.session))
    .filter((a): a is AwaySession => !!a);
  return waiting.length ? [{ kind: 'here', name: null }, { kind: 'waiting', sessions: waiting }] : [{ kind: 'here', name: null }];
}
