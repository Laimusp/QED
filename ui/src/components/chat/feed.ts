/**
 * Pure parts of the chat view (ui/design/chat.md): the feed as the person reads it — tool calls in a row folded into one
 * group, the space between entries by the rhythm of a turn, agents in the order they matter, times and model names
 * in words. No React here: `feed.test.ts` checks it.
 */
import { profileLayoutSwitch, profilePromptMode, profileSendMode, type ChatAgent, type ChatAgentItem, type ChatItem, type ChatToolItem, type ModelOption, type ModelProfile, type Provider, type SessionState } from '@shared/api';
import { toolLabel } from '@shared/labels';
import type { LocalMessage } from '../../chat/types';
import { blankRichText } from '../../lib/markdown';
import { profileModel } from '../../lib/providers';

/** Tool calls in a row fold into one group from this many on: one or two stay rows — a group of two hides as much as it shows. */
export const GROUP_MIN = 3;

export type FeedEntry =
  | { k: 'item'; id: string; item: ChatItem; gap: number }
  | { k: 'tools'; id: string; items: ChatToolItem[]; gap: number }
  /** agents started one after another: one card, a row each */
  | { k: 'agents'; id: string; items: ChatAgentItem[]; gap: number }
  | { k: 'local'; id: string; msg: LocalMessage; gap: number };

/** What an entry is for the rhythm of the feed. */
type Kind = 'user' | 'text' | 'tool' | 'agent' | 'card' | 'note';

function kindOf(it: ChatItem): Kind {
  switch (it.kind) {
    case 'user':
      return 'user';
    case 'text':
      return 'text';
    case 'tool':
      return 'tool';
    case 'agent':
      return 'agent';
    case 'question':
    case 'plan':
      return 'card';
    case 'note':
      return 'note';
  }
}

/**
 * The space above an entry, px (the 4-based scale). A turn is read by rhythm, not by boxes: 32 before the person's
 * message (twice the 16 inside a turn — the turns part at a glance), 16 after it, 12 between Claude's paragraphs and
 * cards, rows of calls close together.
 */
export function gapBefore(prev: Kind | null, cur: Kind): number {
  if (prev === null) return 0;
  if (cur === 'user') return prev === 'user' ? 8 : 32;
  if (prev === 'user') return 16;
  if (cur === 'card' || prev === 'card' || cur === 'note' || prev === 'note') return 16;
  if (cur === 'tool' && prev === 'tool') return 0;
  if (cur === 'agent' && prev === 'agent') return 8;
  // a card of agents breathes as a code block in the text does (12)
  if (cur === 'agent' || prev === 'agent') return 12;
  if (cur === 'text' && prev === 'text') return 12;
  return 8;
}

/**
 * The feed: items oldest first, tool calls in a row (GROUP_MIN and more; a call with files stays its own row) folded into
 * one group, agents in a row — one card of rows, then the local messages. A text with nothing to read (a lone `<br>`)
 * is no entry: the calls around it stay one group.
 */
export function buildFeed(items: readonly ChatItem[], local: readonly LocalMessage[] = []): FeedEntry[] {
  const out: FeedEntry[] = [];
  let prev: Kind | null = null;
  let tools: ChatToolItem[] = [];
  let agents: ChatAgentItem[] = [];
  const add = (e: FeedEntry, kind: Kind) => {
    e.gap = gapBefore(prev, kind);
    out.push(e);
    prev = kind;
  };
  const flushTools = () => {
    if (tools.length >= GROUP_MIN) add({ k: 'tools', id: tools[0].id, items: tools, gap: 0 }, 'tool');
    else for (const it of tools) add({ k: 'item', id: it.id, item: it, gap: 0 }, 'tool');
    tools = [];
  };
  const flushAgents = () => {
    if (agents.length >= 2) add({ k: 'agents', id: agents[0].id, items: agents, gap: 0 }, 'agent');
    else for (const it of agents) add({ k: 'item', id: it.id, item: it, gap: 0 }, 'agent');
    agents = [];
  };
  for (const it of items) {
    if (it.kind === 'text' && blankRichText(it.text) && !it.questions?.length) continue;
    // a call that sent files (SendUserFile, T-221) is a row of its own: folded into a group, its files would be hidden
    if (it.kind === 'tool' && it.files?.length) {
      flushTools();
      flushAgents();
      add({ k: 'item', id: it.id, item: it, gap: 0 }, 'tool');
      continue;
    }
    if (it.kind === 'tool') {
      flushAgents();
      tools.push(it);
      continue;
    }
    if (it.kind === 'agent') {
      flushTools();
      agents.push(it);
      continue;
    }
    flushTools();
    flushAgents();
    add({ k: 'item', id: it.id, item: it, gap: 0 }, kindOf(it));
  }
  flushTools();
  flushAgents();
  for (const m of local) add({ k: 'local', id: `local:${m.id}`, msg: m, gap: 0 }, 'user');
  return out;
}

/**
 * A feed shown anew builds its newest entries only (T-080): all of a chat's entries (up to 200 items) cost a phone up to
 * 1–2 s on every switch of tabs, while the screen shows the last few. The older ones come by MORE_ENTRIES as the person
 * scrolls up — before any older page is asked of the server.
 */
export const FIRST_ENTRIES = 40;
export const MORE_ENTRIES = 40;

/** The oldest entry a feed shown anew builds: null — all of them (they are few). */
export function firstShown(entries: readonly FeedEntry[], count = FIRST_ENTRIES): string | null {
  return entries.length > count ? entries[entries.length - count].id : null;
}

/**
 * Where the built part of a feed starts: at the entry `first` (null — the start). Gone from the feed (the chat dropped
 * its oldest items, two rows folded into a group) — as many entries stay built as were (`count`). The entry that waits
 * for the person (`focus`: Claude's question or plan) is always in it.
 */
export function windowStart(entries: readonly FeedEntry[], first: string | null, count: number, focus?: string): number {
  let start = first === null ? 0 : entries.findIndex((e) => e.id === first);
  if (start < 0) start = Math.max(0, entries.length - Math.max(count, FIRST_ENTRIES));
  if (focus && start > 0) {
    const f = entries.findIndex((e) => e.id === focus);
    if (f >= 0 && f < start) start = f;
  }
  return start;
}

/** The oldest entry to build after one more step up from `start`: null — all of them. */
export function revealFrom(entries: readonly FeedEntry[], start: number, step = MORE_ENTRIES): string | null {
  const next = start - step;
  return next > 0 ? entries[next].id : null;
}

export interface ToolsSummary {
  count: number;
  /** distinct `toolLabel`s in the order they came, at most 3 */
  labels: string[];
  /** more distinct labels than shown */
  more: boolean;
  errors: number;
  /** the call in progress (the last one that runs) */
  running: ChatToolItem | null;
}

export function summarizeTools(items: readonly ChatToolItem[]): ToolsSummary {
  const all: string[] = [];
  let errors = 0;
  let running: ChatToolItem | null = null;
  for (const it of items) {
    const l = toolLabel(it.name);
    if (!all.includes(l)) all.push(l);
    if (it.status === 'error') errors++;
    if (it.status === 'running') running = it;
  }
  return { count: items.length, labels: all.slice(0, 3), more: all.length > 3, errors, running };
}

// ---------- agents ------------------------------------------------------------------------------------------------

/** The agent of an Agent call: by the id the journal gave it, else by the call that started it. */
export function agentOf(item: ChatAgentItem, agents: readonly ChatAgent[]): ChatAgent | undefined {
  return agents.find((a) => (item.agent ? a.id === item.agent : false)) ?? agents.find((a) => a.tool_use !== '' && a.tool_use === item.id);
}

/** An agent of the list with its depth: a nested agent stands under the one that started it. */
export interface AgentRow {
  agent: ChatAgent;
  depth: number;
}

const time = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * The list of agents in the order that matters: working ones first (the longest working on top — it does not jump while
 * others start), then the rest, the latest to end first; a nested agent right under its parent.
 */
export function agentRows(agents: readonly ChatAgent[]): AgentRow[] {
  const ids = new Set(agents.map((a) => a.id));
  const rank = (s: ChatAgent['state']) => (s === 'needs_input' ? 0 : s === 'running' ? 1 : 2);
  const order = (a: ChatAgent, b: ChatAgent) => {
    const ra = rank(a.state);
    const rb = rank(b.state);
    if (ra !== rb) return ra - rb;
    if (ra < 2) return time(a.started) - time(b.started);
    return time(b.ended ?? b.started) - time(a.ended ?? a.started);
  };
  const children = new Map<string, ChatAgent[]>();
  const roots: ChatAgent[] = [];
  for (const a of agents) {
    if (a.parent && ids.has(a.parent) && a.parent !== a.id) {
      const list = children.get(a.parent) ?? [];
      list.push(a);
      children.set(a.parent, list);
    } else roots.push(a);
  }
  const out: AgentRow[] = [];
  const seen = new Set<string>();
  const walk = (a: ChatAgent, depth: number) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push({ agent: a, depth });
    for (const c of (children.get(a.id) ?? []).sort(order)) walk(c, Math.min(depth + 1, 3));
  };
  for (const a of roots.sort(order)) walk(a, 0);
  // a loop of parents (never in a sane journal) still shows everyone
  for (const a of agents) walk(a, 0);
  return out;
}

export function agentCounts(agents: readonly ChatAgent[]): { needsInput: number; running: number; ended: number } {
  const needsInput = agents.filter((a) => a.state === 'needs_input').length;
  const running = agents.filter((a) => a.state === 'running').length;
  return { needsInput, running, ended: agents.length - running - needsInput };
}

// ---------- time --------------------------------------------------------------------------------------------------

/** «45 с», «2 мин 10 с», «1 ч 5 мин»: how long a call, an agent or a turn took or runs. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} мин ${s % 60} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
}

/** ms since an ISO moment (0 for a moment not given or in the future — another clock). */
export function since(iso: string | undefined, now: number): number {
  const t = time(iso);
  return t ? Math.max(0, now - t) : 0;
}

/** How long an agent works or worked. */
export function agentTime(a: ChatAgent, now: number): number {
  const start = time(a.started);
  if (!start) return 0;
  const end = a.state === 'running' || a.state === 'needs_input' ? now : time(a.ended) || now;
  return Math.max(0, end - start);
}

// ---------- the model -------------------------------------------------------------------------------------------

/** `claude-opus-5-5` → «Opus 5.5», `claude-haiku-4-5-20251001` → «Haiku 4.5»: a model the list does not know. */
function prettyModel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** The option of Claude Code's list the journal's model is: its alias or its full id. `default` is never it. */
export function modelOption(id: string | undefined, models: readonly ModelOption[] | undefined): ModelOption | undefined {
  if (!id || !models) return undefined;
  const real = models.filter((m) => m.value !== 'default');
  return real.find((m) => m.value === id) ?? real.find((m) => m.resolved === id);
}

/** The model as a person names it: Claude Code's own name («Opus 5.5»), else made from the id; '' — not known yet. */
export function modelName(id: string | undefined, models: readonly ModelOption[] | undefined): string {
  if (!id) return '';
  return modelOption(id, models)?.name ?? prettyModel(id);
}

/** Is `option` the model the session runs now (the same version, by alias or full id)? */
export function isCurrentModel(option: ModelOption, id: string | undefined): boolean {
  if (!id || option.value === 'default') return false;
  return option.value === id || (option.resolved !== '' && option.resolved === id);
}

/** What the field's chip names (T-081): the session's model profile, else its model; a profile not known here — the model. */
export function chipName(profile: string | undefined, profiles: readonly ModelProfile[] | undefined, id: string | undefined, models: readonly ModelOption[] | undefined): string {
  const p = profile ? profiles?.find((x) => x.id === profile) : undefined;
  return p?.name ?? modelName(id, models);
}

/**
 * The line under a profile in the menu: its model (a provider's — with the provider's name, T-134), and that it brings
 * instructions of its own.
 */
export function profileWords(p: ModelProfile, models: readonly ModelOption[] | undefined, providers?: readonly Provider[]): string {
  let name: string;
  if (p.provider) {
    const own = profileModel(p, models, providers);
    name = own.provider ? `${own.model} · ${own.provider}` : own.model;
  } else name = p.model === 'default' ? 'по умолчанию' : (models?.find((m) => m.value === p.model)?.name ?? prettyModel(p.model));
  const parts = [name];
  if (p.prompt.trim()) {
    const mode = profilePromptMode(p);
    if (mode === 'chat') parts.push('инструкции в чат');
    else if (mode === 'both') parts.push('в фоне и в чат');
    else parts.push('свои инструкции');
  }
  if (profileLayoutSwitch(p)) parts.push('смена раскладки');
  if (profileSendMode(p) === 'file') parts.push('через файл');
  return parts.join(' · ');
}

/**
 * A profile changes by a restart of Claude Code (T-081): while Claude waits for the person — no turn is cut; and while
 * the Claude Code of a chat without a task starts and this board has sent it nothing (T-152) — the person picks the
 * model right after «Новый чат», the restart loses nothing. A task's session starts with its first message
 * (`/qed-task`): the server refuses there.
 */
export function profileSwitchable(state: SessionState, chat = false, sent = false): boolean {
  if (state === 'starting') return chat && !sent;
  return state === 'waiting' || state === 'limit';
}

/**
 * Nothing said in a chat without a task yet (T-152): a plain model goes by a new launch of its Claude Code with
 * `--model` — `/model` would save it as Claude Code's default for every new session (2.1.316).
 */
export function chatBlank(task: string | null, items: readonly { kind: string }[], sent: boolean): boolean {
  return !task && !sent && !items.some((x) => x.kind === 'user');
}

// ---------- the person's message ------------------------------------------------------------------------------

/** What Enter does in the field: send on a mouse device, a new line on a touch screen (the button sends there). */
export function enterSends(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; isComposing: boolean }, touch: boolean): boolean {
  if (e.key !== 'Enter' || e.isComposing) return false;
  if (touch) return false;
  return !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
}
