/** Text helpers: ANSI stripping, one-line preview without markdown, search matching, the «Ждут тебя» rows. */
import type { AwaySession, PastChat, ReviewRun, SessionInfo } from '@shared/api';
import { CHAT_LABEL, SESSION_STATE_LABEL, shorten, taskRef } from '@shared/labels';
import { callsPerson, reviewOf, taskHoldOf, type BoardHolds } from './sessionstate';
import { clock } from './time';

// CSI (ESC [ … final), OSC (ESC ] … BEL|ST), single-char ESC sequences, C0 controls except \t\n\r
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

// one block prefix at the start of a line: quote, heading (`#` + space), bullet (`-`/`*`/`+` + space), `1.` / `1)`, `[ ]` / `[x]`
const BLOCK_PREFIX_RE = /^\s*(?:>|#{1,6}(?=\s|$)|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[[ xX]\](?=\s))\s*/u;
// a fence line (```ts, ~~~) or a thematic break (---, ***, ___): markup only, nothing to read
const MARKUP_LINE_RE = /^\s*(?:```|~~~|([-*_])(?:\s*\1){2,}\s*$)/u;
// a code span: equal runs of backticks around the content
const CODE_SPAN_RE = /(`+)(.*?)\1/gu;
const LINK_RE = /!?\[([^\]]*)\]\([^)]*\)/gu;
const BR_TAG_RE = /<\/?br\s*\/?>/giu;

/**
 * Inline marks off text outside code: links → their text, `<br>` → a space, `**`, `__`, stray backticks.
 * Single `*` / `_` stay (`2 * 3`, `snake_case`).
 */
function plainInline(s: string): string {
  return s.replace(LINK_RE, '$1').replace(BR_TAG_RE, ' ').replace(/\*\*|__|`/g, '');
}

/** Markdown marks off one line; code spans keep their content as is (`__init__.py`, `**` in a glob). */
function plainLine(line: string): string {
  let s = line;
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(BLOCK_PREFIX_RE, ''); // nested: «> - [ ] текст»
  }
  let out = '';
  let last = 0;
  for (const m of s.matchAll(CODE_SPAN_RE)) {
    out += plainInline(s.slice(last, m.index)) + m[2];
    last = m.index + m[0].length;
  }
  return out + plainInline(s.slice(last));
}

/**
 * One visual line of Claude's message (card, «Ждут тебя»): ANSI and markdown marks off (`**`, `__`, backticks,
 * leading `- ` / `* ` / `#` / `>` / `1. `, fences, links → text), whitespace collapsed, truncated with an ellipsis.
 */
export function oneLine(s: string | undefined | null, max = 160): string {
  if (!s) return '';
  const t = stripAnsi(s)
    .split(/\r\n?|\n/)
    .filter((l) => !MARKUP_LINE_RE.test(l))
    .map(plainLine)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length <= max) return t;
  return t.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/**
 * A refusal about a task for a toast: the server's text already starts with the task («T-003 «…» не опирается на …») —
 * as it is; otherwise after `prefix` («T-003 «…» · отвязка записи: …»). The number must stand alone: T-100 is not T-1000.
 */
export function refusalText(text: string, taskId: string, prefix: string): string {
  const named = text.startsWith(taskId) && !/[\w-]/.test(text.charAt(taskId.length));
  return named ? text : `${prefix}: ${text}`;
}

/**
 * A toast's text as a title and a body (ui/design/notifications.md): the first line up to its first «: » outside «…» and (…) — the
 * event or the subject: «Задача закрыта» / «T-002 «…»», «T-003 «…» · правка текста» / what the server said; the rest of
 * the line and the other lines are the body. No such colon — the first line is the title, the other lines the body.
 */
export function toastParts(message: string): { title: string; body: string } {
  const [first = '', ...more] = message.split(/\r?\n/);
  const rest = more.join('\n').trim();
  let depth = 0;
  for (let i = 0; i < first.length; i++) {
    const c = first[i];
    if (c === '«' || c === '(') depth++;
    else if (c === '»' || c === ')') depth = Math.max(0, depth - 1);
    else if (c === ':' && depth === 0 && first[i + 1] === ' ') {
      const title = first.slice(0, i).trim();
      const body = [first.slice(i + 2).trim(), rest].filter(Boolean).join('\n');
      if (title && body) return { title, body };
    }
  }
  return { title: first.trim(), body: rest };
}

// a task or a record number standing alone: T-100 is not T-1000, «QT-1» is not T-1
const REF_RE = /(^|[^\w-])(D-\d{4}-\d{2}-\d{2}-T\d+|T-\d+)(?![\w-])/g;

/** The text cut at task and record numbers (`ref: true`) — they are set in mono, as everywhere on the board. */
export function refParts(s: string): Array<{ text: string; ref: boolean }> {
  const out: Array<{ text: string; ref: boolean }> = [];
  let last = 0;
  for (const m of s.matchAll(REF_RE)) {
    const at = m.index + m[1].length;
    if (at > last) out.push({ text: s.slice(last, at), ref: false });
    out.push({ text: m[2], ref: true });
    last = at + m[2].length;
  }
  if (last < s.length) out.push({ text: s.slice(last), ref: false });
  return out;
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/** Russian plural: plural(3, ['решение', 'решения', 'решений']) → «3 решения» */
export function plural(n: number, forms: [string, string, string]): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  const f = a > 10 && a < 20 ? forms[2] : b > 1 && b < 5 ? forms[1] : b === 1 ? forms[0] : forms[2];
  return `${n} ${f}`;
}

export interface Searchable {
  id: string;
  title: string;
  tags: string[];
}

/** Every whitespace-separated term must match id, title or a tag (case-insensitive substring). */
export function matchesQuery(query: string, item: Searchable): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${item.id} ${item.title} ${item.tags.join(' ')}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

// the labels Claude starts its ask line with (`extractAsk` in src/shared/schema.ts keeps them in `last_ask`)
const ASK_LABEL_RE = /^(?:тебе|нужно от тебя|нужен ответ|вопрос)\s*:\s*/iu;

/** `last_ask` as one line without its «Тебе:» / «Нужно от тебя:» / «Нужен ответ:» / «Вопрос:» label; '' = no ask. */
export function askText(ask: string | undefined | null): string {
  return oneLine(ask, Infinity).replace(ASK_LABEL_RE, '');
}

/** A chat without a task opened from the board (`SessionInfo.chat`) — not yet tied to a task by `/qed-task` in it. */
export function isChat(s: Pick<SessionInfo, 'task' | 'chat'> | null | undefined): boolean {
  return !!s && !s.task && s.chat === true;
}

/**
 * «Чат «Устройство сервера»»: a chat is told apart by the name Claude Code gave it (T-060); none yet — by the time it
 * was opened, «Чат 21:40» (another day — «Чат 21.10 21:40»).
 */
export function chatTitle(s: Pick<SessionInfo, 'started' | 'chat_title'>, now?: number): string {
  if (s.chat_title) return `${CHAT_LABEL} «${shorten(s.chat_title, 48)}»`;
  const at = clock(s.started, now);
  return at ? `${CHAT_LABEL} ${at}` : CHAT_LABEL;
}

/** A row of «Прошлые чаты» (T-060): the chat's name as Claude Code gave it, else «Чат 21:40» — the time it began. */
export function pastChatName(c: Pick<PastChat, 'title' | 'started'>, now?: number): string {
  return c.title || chatTitle({ started: c.started }, now);
}

/** A board newer than its server (the interface was swapped, the server not restarted): the list's route is not there yet. */
export const PAST_CHATS_OLD_SERVER = 'Сервер старой версии не знает прошлых чатов → перезапусти QED.';

/** Why «Прошлые чаты» did not load, as the list shows it: a 404 «маршрут … не найден» is a server from before T-060. */
export function pastChatsError(status: number | null, message: string): string {
  if (status === 404 && /маршрут/i.test(message)) return PAST_CHATS_OLD_SERVER;
  return `Список чатов не загрузился: ${message}`;
}

/** The rows the search of «Прошлые чаты» leaves: every word of the query in the name, in any case and order. */
export function filterPastChats<T extends Pick<PastChat, 'title' | 'started'>>(chats: readonly T[], query: string): T[] {
  const words = query.toLocaleLowerCase('ru').split(/\s+/).filter(Boolean);
  if (!words.length) return [...chats];
  return chats.filter((c) => {
    const name = pastChatName(c).toLocaleLowerCase('ru');
    return words.every((w) => name.includes(w));
  });
}

export type WaitingState = 'waiting' | 'needs_input';
export interface WaitingRow {
  session: string;
  /** null — a chat without a task */
  task: string | null;
  state: WaitingState;
  /** «T-002 «Кэш ответов API»», a chat — «Чат 21:40»; another project's — its name first: «shop-api · T-004 «…»» */
  ref: string;
  /** what Claude waits for (`last_ask` without its label), else the state label */
  ask: string;
  /** another project's session (`AppState.away`): the root a click goes to first; absent — the open project's */
  repo?: string;
}

// a session started outside QED without a task has no terminal on the board: a row for it would lead nowhere; one that
// waits only for its second opinion, merge queue or active release calls nobody (T-180, T-365) — `reviews`/`holds`:
// the open project's, another project's session carries its own
const waits = (s: SessionInfo | AwaySession, reviews?: ReadonlyMap<string, ReviewRun>, holds?: BoardHolds): s is SessionInfo & { state: WaitingState } =>
  (!!s.task || isChat(s)) && callsPerson(s, reviewOf(s, reviews), taskHoldOf(s, holds));
const at = (iso: string) => Date.parse(iso) || 0;

/**
 * How many sessions wait for the user — of the open project and of the others (`away`): the N of «Ждут тебя · N» and of
 * the number on the app's taskbar button.
 */
export function waitingCount(
  sessions: readonly SessionInfo[],
  away: readonly AwaySession[] = [],
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): number {
  let n = 0;
  for (const s of sessions) if (waits(s, reviews, holds)) n++;
  for (const s of away) if (waits(s)) n++;
  return n;
}

/**
 * Sessions that wait for the user (header «Ждут тебя · N»), every project's together: `needs_input` first, then the ones
 * waiting longest. A row of another project (`away`) names it first and carries its root (`repo`); the open project's
 * row has no name — no name is «here».
 */
export function waitingRows(
  sessions: readonly SessionInfo[],
  titleOf: (task: string) => string | undefined,
  now?: number,
  away: readonly AwaySession[] = [],
  reviews?: ReadonlyMap<string, ReviewRun>,
  holds?: BoardHolds,
): WaitingRow[] {
  const rows: Array<{ s: SessionInfo & { state: WaitingState }; ref: string; repo?: string }> = [];
  for (const s of sessions) if (waits(s, reviews, holds)) rows.push({ s, ref: s.task ? taskRef(s.task, titleOf(s.task)) : chatTitle(s, now) });
  for (const a of away) if (waits(a)) rows.push({ s: a, ref: `${a.repo_name} · ${a.task ? taskRef(a.task, a.title || undefined) : chatTitle(a, now)}`, repo: a.repo });
  return rows
    .sort(({ s: a }, { s: b }) => (a.state !== b.state ? (a.state === 'needs_input' ? -1 : 1) : at(a.updated) - at(b.updated)))
    .map(({ s, ref, repo }) => ({
      session: s.session_id,
      task: s.task,
      state: s.state,
      ref,
      ask: askText(s.last_ask) || SESSION_STATE_LABEL[s.state],
      ...(repo ? { repo } : {}),
    }));
}
