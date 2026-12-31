/**
 * The rewind of the conversation from the chat (T-078, T-212): which messages it goes back to, whether Claude changed
 * files after one, the double Esc that opens it — as in Claude Code; the items of Claude's a right click rewinds to.
 */
import type { ChatItem, ChatUserItem } from '@shared/api';
import { toolLabel } from '@shared/labels';
import type { FeedEntry } from './feed';

/** Claude Code's window of a double press: two Esc within this long (2.1.312). */
export const REWIND_ESC_MS = 800;

/** Interactive controls inside a feed entry whose taps run their own action and never trigger a touch double-tap rewind (T-355). */
export const TOUCH_REWIND_SKIP = 'button, a, input, textarea, select, label, [role="button"], [contenteditable=""], [contenteditable="true"]';

/** Subtitle for «Откатить разговор» in the model menu: Esc Esc on desktop, double-tap in the feed on touch screens (T-355). */
export function rewindMenuHint(touch: boolean): string {
  return touch
    ? 'Выбрать сообщение — оно и всё после него уйдут; к любому — двойное касание'
    : 'Выбрать сообщение — оно и всё после него уйдут; Esc Esc в пустом поле';
}

/** Resolves the rewindable item for a feed entry (or a `[data-rw]` row inside a tool/agent group); null if not rewindable. */
export function rewindEntryItem(
  entry: FeedEntry | undefined,
  rowId: string | undefined,
  opts?: { turns?: boolean; items?: readonly ChatItem[] },
): ChatItem | null {
  if (!entry || entry.k === 'local') return null;
  const item = entry.k === 'item' ? entry.item : (entry.items.find((i) => i.id === rowId) ?? entry.items[entry.items.length - 1]);
  return item && canRewindTo(item, opts) ? item : null;
}

/** Rows belonging to the current conversation (everything strictly after the latest `clear` / «Новый разговор» note, M1). */
export function currentConversation(items: readonly ChatItem[]): readonly ChatItem[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'note' && it.note === 'clear') return items.slice(i + 1);
  }
  return items;
}

/** The person's messages the conversation can go back to, oldest first: those in the current conversation, not queued. */
export function rewindRows(items: readonly ChatItem[]): ChatUserItem[] {
  return currentConversation(items).filter((i): i is ChatUserItem => i.kind === 'user' && !i.queued);
}

/**
 * An item the conversation can be rewound to (T-212, T-326): the person's message (not one still queued) — to before
 * it; an item of the agent — a text, a call, an agent, a question, the plan — to it, all after it goes. Not: a note
 * (the board's own lines, compaction/interruption marks), the text being printed (not persisted yet), or rows before
 * the latest «Новый разговор» when `opts.items` is passed (M1). A session whose agent rewinds whole turns only
 * (`turns` — `AGENT_CAPS.rewind` 'turns') — to before the person's message only.
 */
export function canRewindTo(item: ChatItem, opts?: { turns?: boolean; items?: readonly ChatItem[] } | number): boolean {
  // `opts` is an object: `items.filter(canRewindTo)` passes an index there
  if (typeof opts === 'object' && opts?.items && !currentConversation(opts.items).some((i) => i.id === item.id)) {
    return false;
  }
  if (typeof opts === 'object' && opts?.turns) return item.kind === 'user' && !item.queued;
  switch (item.kind) {
    case 'user':
      return !item.queued;
    case 'text':
      return !item.live;
    case 'tool':
    case 'agent':
    case 'question':
    case 'plan':
      return true;
    default:
      return false;
  }
}

/** An item of the agent: the rewind keeps it and drops what came after it (the person's message goes itself). */
export const isClaudeItem = (item: ChatItem): boolean => item.kind !== 'user';

/** The words a rewind's confirmation quotes for an item: its text, the call, the agent's task, the question, the plan. */
export function rewindQuote(item: ChatItem, who = 'Claude'): string {
  switch (item.kind) {
    case 'user':
      return item.peer ? `От ${item.peer.from_label}: ${item.text}` : item.text;
    case 'text':
      // markdown read as plain words: its marks of bold and code are noise in a three-line quote
      return item.text.replace(/\*\*|__|`/g, '');
    case 'tool':
      return `${toolLabel(item.name)}: ${item.title}`;
    case 'agent':
      return `Агент: ${item.description}`;
    case 'question':
      return item.questions[0]?.question ?? `Вопрос ${who}`;
    case 'plan':
      return `План ${who}`;
    case 'note':
      return item.text;
  }
}

/**
 * A rewind can start now (T-078): Claude waits for the person — not while it works or starts, a window of Claude Code
 * or a question or the plan waits, a stop is on its way, the session is over or takes no message.
 */
export function rewindOpen(o: { state: string; canSend: boolean; pending: boolean; stopping: boolean }): boolean {
  const over = o.state === 'ended' || o.state === 'crashed';
  return !over && o.state !== 'needs_input' && o.canSend && !o.pending && o.state !== 'running' && o.state !== 'starting' && !o.stopping;
}

/** Claude's tools that write files: what Claude Code's «Restore code» brings back. */
const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Base call id of a multi-file tool row (`<callId>:<n>`, Codex `fileChange` / agy `edit_file`); null for single rows (V12). */
function baseCallId(item: ChatItem): string | null {
  if (item.kind !== 'tool') return null;
  const m = /^(.+):\d+$/.exec(item.id);
  return m ? m[1] : null;
}

/**
 * Claude changed files after message `id` (an edit, a new file) — its rewind can bring them back too. A session on
 * Codex (T-233) or Antigravity (T-254) the same: its edits come as `Edit` / `Write` with their diffs, the server undoes
 * them by those (`AGENT_CAPS.rewind_files` 'diffs'). Sibling rows `<baseId>:<n>` of the SAME multi-file edit are kept
 * together as one atomic step and do not count as "files after" (V12).
 */
export function filesAfter(items: readonly ChatItem[], id: string): boolean {
  const at = items.findIndex((i) => i.id === id);
  if (at < 0) return false;
  const base = baseCallId(items[at]);
  return items
    .slice(at + 1)
    .some((i) => i.kind === 'tool' && (WRITES.has(i.name) || !!i.diff) && i.status !== 'error' && (!base || baseCallId(i) !== base));
}

/** Commands ran after message `id`: what they changed in files no rewind brings back (T-233) — the window says so. */
export function commandsAfter(items: readonly ChatItem[], id: string): boolean {
  const at = items.findIndex((i) => i.id === id);
  if (at < 0) return false;
  const base = baseCallId(items[at]);
  return items.slice(at + 1).some((i) => i.kind === 'tool' && i.name === 'Bash' && (!base || baseCallId(i) !== base));
}

/** The second of two Esc within REWIND_ESC_MS: true once per such pair. */
export class EscPair {
  private last = -Infinity;
  press(now: number): boolean {
    if (now - this.last < REWIND_ESC_MS && now >= this.last) {
      this.last = -Infinity;
      return true;
    }
    this.last = now;
    return false;
  }
  reset(): void {
    this.last = -Infinity;
  }
}
