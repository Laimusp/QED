/**
 * The chat of a board's session on Antigravity (T-250): what `ChatHub` (chat/hub.ts) reads instead of Claude Code's
 * journal (`JournalChat`, chat/types.ts). The conversation is built from the session's journal (journal.ts) — the
 * messages between `agy acp` and the server as the host wrote them — read and then followed as the file grows, the
 * same way for a live session, after a restart of the server and for an ended one. A read is asked at once by the
 * session on every message it gets (`poke`), so the chat does not wait for the next look.
 *
 * What makes the rows (`AgyConversation`):
 * - the server's `session/prompt` → the person's message (QED's `<qed-context>` parts taken out; a prompt QED sent with
 *   nothing of the person — a Stop's going on, the context of a hook — shows nothing); while a `session/load` replays the
 *   history, `user_message_chunk` → the person's message;
 * - `agent_message_chunk` → the text being written (`append`), whole once something else comes;
 * - `agent_thought_chunk` → a row of the thought (`Thinking`, folded: its text opens on a click);
 * - `tool_call` / `tool_call_update` → the row of the call (items.ts), `ask_question` → a question card the board answers,
 *   `invoke_subagent` → an agent row and an agent in the list — its steps, its state and its answer from agy's own files
 *   of the subagent (subagents.ts: ACP closes the spawn at once and tells nothing more of it, T-271);
 * - the answer to a prompt → the end of the turn: «Остановлено» after Esc, «Ошибка Antigravity: …» (failure.ts), the
 *   tokens of the model;
 * - a successful `session/load` → one complete snapshot, including the terminal's turns. The visible history stays in
 *   place until the replay finishes. Opening and closing the terminal themselves are not chat messages.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { ChatAgent, ChatAgentState, ChatFile, ChatItem, ChatJournalState, ChatOp, ChatQuestionItem, ChatTextItem, ChatToolItem, ChatUsage, ChatUserItem, TokenCount } from '../../shared/api.js';
import { shorten, toolLabel } from '../../shared/labels.js';
import { findFiles } from '../chat/files.js';
import { imagePayload } from '../chat/images.js';
import { isRawPeerEnvelope, preservePeerEnvelopeOrClip } from '../../shared/peer.js';
import { CHAT_MESSAGE_MAX, TITLE_MAX, clip, personText } from '../chat/parse.js';
import { extractAttachedFiles } from '../chat/uploads.js';
import { MAX_LINE_BYTES } from '../chat/tail.js';
import type { JournalChat, JournalChatOptions, UserImageBytes } from '../chat/types.js';
import { agyFailure } from './failure.js';
import { askQuestions, callStatus, isAskText, isObj, mapCall, mergeCall, num, str, type AgyCall } from './items.js';
import { readJournal, stripQedContext, type AgyEntry, type AgyEntryLoc } from './journal.js';
import { AgySubagentReader, CHILD_LINK_MS, type AgyChild } from './subagents.js';

type Obj = Record<string, unknown>;

/** The note of a stopped turn and of a new conversation: the same words as Claude Code's and Codex's chats. */
export const INTERRUPTED_TEXT = 'Остановлено';
export const NEW_CONVERSATION_TEXT = 'Новый разговор';
/** The name of a thought's row (`CHAT_TOOL_LABEL.Thinking`). */
export const THOUGHT_TOOL = 'Thinking';

/** Prompts QED marked (host `mark`): the answer to a question, a prompt with nothing of the person to show. */
interface PromptMark {
  /** the card of the question this prompt answers, its answers */
  ask?: string;
  answers?: Record<string, string>;
  /** shows no row of the person */
  hidden?: boolean;
  /** hidden QED subagent system wake: never absorbs an open `ask_question` card (T-391) */
  systemWake?: boolean;
}

/** The rows in order, changed the way `ChatOp`s change them (a new row goes at the end). */
class Store {
  private readonly order: string[] = [];
  private readonly map = new Map<string, ChatItem>();
  private cache: ChatItem[] | null = null;

  get(id: string): ChatItem | undefined {
    return this.map.get(id);
  }

  get size(): number {
    return this.order.length;
  }

  list(): readonly ChatItem[] {
    this.cache ??= this.order.map((id) => this.map.get(id)!);
    return this.cache;
  }

  last(): ChatItem | undefined {
    const id = this.order.at(-1);
    return id ? this.map.get(id) : undefined;
  }

  put(item: ChatItem, ops: ChatOp[] | null): void {
    const was = this.map.get(item.id);
    if (was && JSON.stringify(was) === JSON.stringify(item)) return;
    if (!was) this.order.push(item.id);
    this.map.set(item.id, item);
    this.cache = null;
    ops?.push({ op: 'put', item });
  }

  del(id: string, ops: ChatOp[] | null): void {
    if (!this.map.delete(id)) return;
    const at = this.order.lastIndexOf(id);
    if (at >= 0) this.order.splice(at, 1);
    this.cache = null;
    ops?.push({ op: 'del', id });
  }

  append(id: string, text: string, ops: ChatOp[] | null): boolean {
    const was = this.map.get(id);
    if (was?.kind !== 'text' || !was.live) return false;
    this.map.set(id, { ...was, text: was.text + text });
    this.cache = null;
    ops?.push({ op: 'append', id, text });
    return true;
  }
}

/** Whitespace-normalized comparison for matching live/terminal rows with ACP `session/load` replayed rows. */
function sameReplayedText(a: string, b: string): boolean {
  return a === b || a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
}

function sameReplayedUser(prev: ChatUserItem, text: string, files: readonly ChatFile[]): boolean {
  if (!sameReplayedText(prev.text, text)) return false;
  const prevFiles = prev.files ?? [];
  if (prevFiles.length !== files.length) return false;
  if (files.length && !files.every((f, i) => prevFiles[i].path === f.path)) return false;
  return text !== '' || files.length > 0 || (prev.images ?? 0) > 0;
}

function normReplayed(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function isStableToolRow(item: ChatItem): boolean {
  return item.kind === 'agent' || item.kind === 'question' || (item.kind === 'tool' && item.name !== THOUGHT_TOOL && !item.id.startsWith('plan:'));
}

/** Compares assistant response items between two user turns (stable toolCallIds + normalized text/thought/plan segments, К1). */
function sameTurnBody(prev: readonly ChatItem[], cur: readonly ChatItem[]): boolean {
  const sig = (list: readonly ChatItem[]) => {
    const anchors: string[] = [];
    const textSegs: string[] = [];
    const thoughtSegs: string[] = [];
    const planSegs: string[] = [];
    let texts: string[] = [];
    let thoughts: string[] = [];
    let plans: string[] = [];
    const flush = () => {
      textSegs.push(normReplayed(texts.join(' ')));
      thoughtSegs.push(normReplayed(thoughts.join(' ')));
      planSegs.push(normReplayed(plans.join(' ')));
      texts = [];
      thoughts = [];
      plans = [];
    };
    for (const item of list) {
      if (item.kind === 'note' || item.kind === 'user') continue;
      if (isStableToolRow(item)) {
        flush();
        anchors.push(`${item.kind}:${item.id}`);
      } else if (item.kind === 'text') {
        if (item.text.trim()) texts.push(item.text);
      } else if (item.kind === 'tool' && item.name === THOUGHT_TOOL) {
        const t = (item.detail || item.title).trim();
        if (t) thoughts.push(t);
      } else if (item.kind === 'plan') {
        if (item.plan.trim()) plans.push(item.plan);
      } else if (item.kind === 'tool' && item.id.startsWith('plan:')) {
        const p = (item.detail || item.title).trim();
        if (p) plans.push(p);
      }
    }
    flush();
    return { anchors, textSegs, thoughtSegs, planSegs };
  };
  const a = sig(prev);
  const b = sig(cur);
  if (a.anchors.length !== b.anchors.length || a.anchors.some((x, i) => x !== b.anchors[i])) return false;
  if (a.textSegs.some((x, i) => x !== b.textSegs[i])) return false;
  if (a.thoughtSegs.some((x, i) => x !== b.thoughtSegs[i])) return false;
  if (a.planSegs.some((x, i) => x !== b.planSegs[i])) return false;
  return true;
}

/** ACP assigns no ids to speech, thoughts, or plan snapshots. Their position within a person's turn survives new chunk boundaries. */
function* replayRows(items: readonly ChatItem[]): IterableIterator<[string, ChatItem]> {
  let user = '';
  let texts = 0;
  let thoughts = 0;
  let plans = 0;
  for (const item of items) {
    let key = `id:${item.id}`;
    if (item.kind === 'user') {
      user = item.id;
      texts = thoughts = plans = 0;
    } else if (item.kind === 'text') key = `text:${user}:${texts++}`;
    else if (item.kind === 'tool' && item.name === THOUGHT_TOOL) key = `thought:${user}:${thoughts++}`;
    else if (item.kind === 'tool' && item.id.startsWith('plan:')) key = `plan:${user}:${plans++}`;
    yield [key, item];
  }
}

/** Parses QED's board-formatted question answer text (session.ts `answer`) back into question → answer pairs; null when ordinary user prose. */
function parseBoardAnswer(text: string, questions: readonly ChatQuestionItem['questions'][number][]): Record<string, string> | null {
  if (!questions.length) return null;
  if (questions.length === 1) {
    const prefix = `Мой ответ на вопрос «${questions[0].question}» — `;
    if (!text.startsWith(prefix)) return null;
    const ans = text.slice(prefix.length).trim();
    return { [questions[0].question]: ans === 'без ответа' ? '' : ans };
  }
  if (!text.startsWith('Мои ответы на вопросы:\n')) return null;
  const lines = text.slice('Мои ответы на вопросы:\n'.length).split('\n');
  if (lines.length !== questions.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    const prefix = `«${questions[i].question}» — `;
    if (!lines[i].startsWith(prefix)) return null;
    const ans = lines[i].slice(prefix.length).trim();
    out[questions[i].question] = ans === 'без ответа' ? '' : ans;
  }
  return out;
}

interface AgentRec {
  agent: ChatAgent;
  /** the rows of its own session (agy tells a subagent's steps as updates of another session [гипотеза]) */
  store: Store;
  calls: Map<string, AgyCall>;
  /** followed in agy's files (`diskAgents`): its state is the files', not its spawn's call */
  disk?: boolean;
  /** its conversation in agy's files, once found ('' — given up: the spawn's call told its end) */
  child?: string;
  /** ms the spawn was seen: no child found within `CHILD_LINK_MS` — the spawn's call tells its end */
  seenMs?: number;
  /** the parent's turn was stopped or its conversation closed after the spawn: agy stopped it too */
  halted?: boolean;
}

/** An agent's row follows the agent, as Claude's Agent call does (conversation.ts `agentState`). */
function agentRowStatus(state: ChatAgentState): ChatToolItem['status'] {
  return state === 'running' ? 'running' : state === 'done' ? 'ok' : 'error';
}

const orderOf = (a: AgentRec) => (a.agent as ChatAgent & { order?: number }).order ?? 0;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The person's text of a prompt's parts: QED's parts taken out; pictures counted; `<qed-files>` extracted when present. */
export function promptText(parts: unknown): { text: string; images: number; files?: ChatFile[] } {
  const list = Array.isArray(parts) ? parts.filter(isObj) : [];
  const text = list
    .filter((p) => p.type === 'text')
    .map((p) => stripQedContext(str(p.text)))
    .filter((t) => t.trim())
    .join('\n');
  const images = list.filter((p) => p.type === 'image').length;
  if (isRawPeerEnvelope(text.trim())) return { text: text.trim(), images };
  const extracted = extractAttachedFiles(personText(text));
  return extracted.files.length ? { text: extracted.text, images, files: extracted.files } : { text: extracted.text, images };
}

/** ACP's tokens of a turn (`usage` of the prompt's answer) → the chat's: agy's input counts no cached part (total = input + cached + output). */
export function usageCount(u: unknown): Omit<TokenCount, 'requests'> | null {
  if (!isObj(u)) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const c = { input: n(u.inputTokens), output: n(u.outputTokens), cache_read: n(u.cachedReadTokens), cache_write: n(u.cachedWriteTokens) };
  return c.input + c.output + c.cache_read + c.cache_write > 0 ? c : null;
}

/**
 * The model of the session as agy names it now: from `session/new`'s `models` (`currentModelId`, `gemini-4-neon-high`)
 * and the config options (`model` — the family, `thought_level` — the level) of its answers and `config_option_update`.
 */
export class ModelState {
  private family = '';
  private level = '';
  private current = '';
  private readonly ids = new Set<string>();

  reset(): void {
    this.family = this.level = this.current = '';
    this.ids.clear();
  }

  fromSession(result: Obj): void {
    const models = isObj(result.models) ? result.models : {};
    if (Array.isArray(models.availableModels)) {
      this.ids.clear();
      for (const m of models.availableModels) if (isObj(m) && str(m.modelId)) this.ids.add(str(m.modelId));
    }
    if (str(models.currentModelId)) this.current = str(models.currentModelId);
    this.fromOptions(result.configOptions);
  }

  fromOptions(options: unknown): void {
    for (const o of Array.isArray(options) ? options.filter(isObj) : []) {
      if (o.id === 'model' && str(o.currentValue)) this.family = str(o.currentValue);
      if (o.id === 'thought_level' && typeof o.currentValue === 'string') this.level = o.currentValue;
    }
    if (this.family) {
      const full = this.level ? `${this.family}-${this.level}` : this.family;
      this.current = this.ids.has(full) || !this.ids.size ? full : this.family;
    }
  }

  /** agy lists this whole id (`gemini-3.8-flash-low`) */
  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** `session/set_model` took `id` (its family and level): agy's own word comes with its `config_option_update` */
  chosen(family: string, level: string, id: string): void {
    this.family = family;
    this.level = level;
    this.current = id;
  }

  /** `gemini-4-neon-high`; '' — not told yet */
  id(): string {
    return this.current;
  }

  /** the whole ids agy offers (`availableModels` of `session/new`): the families and their levels (T-251); [] — not told */
  available(): string[] {
    return [...this.ids];
  }

  /** the family (`gemini-4-neon`) and the level (`high`) as the options name them; '' — not told */
  parts(): { family: string; level: string } {
    return { family: this.family, level: this.level };
  }
}

/** The conversation of a session as its journal tells it: entries in → changes of the rows out. */
export class AgyConversation {
  private store = new Store();
  private readonly cwd: string;
  private readonly findText: (text: string, cwd: string) => ChatFile[];
  private readonly resolveText?: (raw: string, atIso?: string) => string;
  main: string | null = null;
  /** ACP streams history before it acknowledges load. An interrupted or refused load publishes none of it. */
  private load: { id: string; session: string; updates: Array<{ entry: AgyEntry; loc?: AgyEntryLoc }> } | null = null;
  /** user item id → journal byte span(s) holding its embedded base64 images (T-329) */
  private readonly imageSources = new Map<string, { kind: 'prompt'; loc: AgyEntryLoc } | { kind: 'chunks'; locs: AgyEntryLoc[] }>();
  /** Only set while applying a completed replay. Existing messages retain their identity only along the matching prefix. */
  private prevUsers: ReadonlyArray<{ item: ChatUserItem; absorbedAsk: boolean; body: ChatItem[] }> | null = null;
  private replayUserIdx = 0;
  private replayDiverged = false;
  private replayLastPrev: { item: ChatUserItem; absorbedAsk: boolean; body: ChatItem[] } | null = null;
  private replayLastUserStoreIdx = -1;
  /** Expected image count of the matched `prevUser` currently being replayed (`null` when not constrained by a prior row). */
  private userRowExpectedImages: number | null = null;
  /** User row ids whose chunk image locs were already reset during the current `session/load` replay (T-329). */
  private replayChunkReset: Set<string> | null = null;
  private askGen = 0;
  private localNoteN = 0;
  private loads = 0;
  private loadUpdates = 0;
  private readonly requests = new Map<string, { method: string; sessionId: string; seq: number; t: number }>();
  /** prompts sent and not answered yet: the turn runs while there is one */
  readonly pending = new Map<string, { seq: number; t: number }>();
  private readonly calls = new Map<string, AgyCall>();
  private readonly callRows = new Map<string, string[]>();
  /** the row text is appended to now; a thought's row */
  private textRow: string | null = null;
  private readonly textSteps = new Map<number, string>();
  private readonly thoughtSteps = new Map<number, { id: string; text: string }>();
  private replayStep?: number;

  private clearStepRows(): void {
    this.textSteps.clear();
    this.thoughtSteps.clear();
    this.replayStep = undefined;
  }
  private thoughtRow: { id: string; text: string } | null = null;
  /** the person's message being replayed (`user_message_chunk`s of one message) */
  private userRow: string | null = null;
  /** the open question: its card */
  private ask: ChatQuestionItem | null = null;
  /** rewind `keptNote` anchored to the conversation tail so subsequent `session/load` of the same state keeps it (T-326) */
  private tailNote: { item: ChatItem; session: string; anchor: string } | null = null;
  private readonly marks = new Map<string, PromptMark>();
  private readonly agentsMap = new Map<string, AgentRec>();
  private agentOrder = 0;
  readonly models = new ModelState();
  private readonly spent = new Map<string, TokenCount>();
  private title = '';
  private commands: Array<{ name: string; description: string; hint: string }> = [];
  private mode: string | undefined;
  /** ms the newest turn began */
  turnStart = 0;
  /** the last whole text of the model in the newest turn ('' — none yet) */
  private lastText = '';
  /** something changed the rows as a whole (a load replays the history): the hub gets a snapshot */
  resetNeeded = false;
  /** agents whose view changed in this batch */
  private readonly changedAgents = new Set<string>();
  /**
   * The subagents are followed in agy's files (the chat reads them, `applyChildren`): a spawn's call that ends at once
   * with nothing in it does not end its agent, nor does the end of the parent's turn.
   */
  readonly diskAgents: boolean;

  constructor(o: { cwd: string; files?: (text: string, cwd: string) => ChatFile[]; diskAgents?: boolean; resolveText?: (raw: string, atIso?: string) => string }) {
    this.cwd = o.cwd;
    this.findText = o.files ?? findFiles;
    this.diskAgents = o.diskAgents === true;
    this.resolveText = o.resolveText;
  }

  items(): readonly ChatItem[] {
    return this.store.list();
  }

  /** Number of completed `session/load` history replacements applied from the journal (В16). */
  loadCount(): number {
    return this.loads;
  }

  /** Number of `session/update` entries carried by the latest completed `session/load` (В16). */
  lastLoadUpdates(): number {
    return this.loadUpdates;
  }

  agents(): ChatAgent[] {
    return [...this.agentsMap.values()].map((a) => a.agent);
  }

  agentRows(id: string): ChatItem[] | null {
    const a = this.agentsMap.get(id);
    return a ? [...a.store.list()] : null;
  }

  sessionTitle(): string {
    return this.title;
  }

  slashCommands(): ReadonlyArray<{ name: string; description: string; hint: string }> {
    return this.commands;
  }

  modeName(): string | undefined {
    return this.mode;
  }

  usage(): ChatUsage | undefined {
    const out: ChatUsage = {};
    for (const [model, t] of this.spent) if (t.requests) out[model] = { ...t };
    return Object.keys(out).length ? out : undefined;
  }

  /** the open question's card in the current conversation; null — none waits */
  openAsk(): ChatQuestionItem | null {
    if (!this.ask || !this.ask.ask) return null;
    const list = this.store.list();
    const from = this.currentStart(list);
    for (let i = from; i < list.length; i++) {
      if (list[i].id === this.ask.id && list[i].kind === 'question' && (list[i] as ChatQuestionItem).ask) return list[i] as ChatQuestionItem;
    }
    return null;
  }

  /** the model's last whole text of the newest turn */
  answer(): string {
    return this.lastText;
  }

  /** Journal byte span(s) of embedded images for user item `id` (T-329). */
  imageSource(id: string): { kind: 'prompt'; loc: AgyEntryLoc } | { kind: 'chunks'; locs: AgyEntryLoc[] } | undefined {
    return this.imageSources.get(id);
  }

  /** One entry of the journal: what it changes goes into `ops` (null — a read before the chat is live). */
  apply(e: AgyEntry, ops: ChatOp[] | null, loc?: AgyEntryLoc): void {
    const m = e.m;
    if (e.d === 'e') {
      this.event(e, ops);
      return;
    }
    const method = str(m.method);
    const id = m.id === undefined || m.id === null ? '' : String(m.id);
    if (method && id && (e.d === 'c' || e.d === 'h')) {
      this.request(e, method, id, isObj(m.params) ? m.params : {}, ops, loc);
      return;
    }
    if (method === 'session/update' && e.d === 'a') {
      if (this.load) this.load.updates.push({ entry: e, loc });
      else this.update(e, isObj(m.params) ? m.params : {}, ops, loc);
      return;
    }
    if (!method && id && (m.result !== undefined || m.error !== undefined)) this.response(e, id, m, ops);
  }

  // ---------- the server's requests -------------------------------------------------------------------------

  private request(e: AgyEntry, method: string, id: string, p: Obj, ops: ChatOp[] | null, loc?: AgyEntryLoc): void {
    const sessionId = str(p.sessionId);
    this.requests.set(id, { method, sessionId, seq: e.s, t: e.t });
    if (this.requests.size > 2_000) this.requests.delete(this.requests.keys().next().value!);
    if (method === 'session/load' && sessionId) {
      this.load = { id, session: sessionId, updates: [] };
      return;
    }
    if (method === 'session/close') {
      // agy stops the subagents of a conversation it closes (T-262)
      this.haltAgents(e.t);
      return;
    }
    if (method === 'session/prompt') {
      // A steer is visible immediately. The same planner step can still finish above it.
      if (!p.shared || !this.pending.size) this.closeText(ops);
      this.userRow = null;
      this.userRowExpectedImages = null;
      this.tailNote = null;
      this.pending.set(id, { seq: e.s, t: e.t });
      this.turnStart = e.t;
      this.lastText = '';
      const mark = this.marks.get(id);
      const { text, images, files = [] } = promptText(p.prompt);
      if (this.ask && this.ask.ask && !p.shared && !mark?.systemWake) {
        // the open question: answered by this prompt (the board's answer, or the person's own words instead)
        const answers = mark?.answers ?? (text ? { [this.ask.questions[0]?.question ?? '']: text } : {});
        const card: ChatQuestionItem = { ...this.ask, answers };
        delete card.ask;
        this.ask = card;
        this.store.put(card, ops);
        if (mark?.ask) return;
      }
      if (mark?.hidden || mark?.ask || (!text && !images && !files.length)) return;
      const u: ChatUserItem = { kind: 'user', id: `u:${e.s}`, at: iso(e.t), text: preservePeerEnvelopeOrClip(text, CHAT_MESSAGE_MAX, clip) };
      if (!files.length && text.startsWith('/')) u.command = true;
      if (images) {
        u.images = images;
        if (loc) this.imageSources.set(u.id, { kind: 'prompt', loc });
      }
      if (files.length) u.files = files;
      this.store.put(u, ops);
    }
  }

  private addUsage(raw: unknown): void {
    const usage = usageCount(raw);
    if (usage) {
      const model = this.models.id() || 'antigravity';
      const c = this.spent.get(model) ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };
      c.input += usage.input;
      c.output += usage.output;
      c.cache_read += usage.cache_read;
      c.cache_write += usage.cache_write;
      c.requests += 1;
      this.spent.set(model, c);
      this.metaUsage = true;
    }
  }

  private response(e: AgyEntry, id: string, m: Obj, ops: ChatOp[] | null): void {
    const req = this.requests.get(id);
    if (!req) return;
    this.requests.delete(id);
    const result = isObj(m.result) ? m.result : {};
    if (req.method === 'session/new' && !m.error) {
      const sid = str(result.sessionId);
      if (sid && this.main && sid !== this.main) {
        this.closeText(ops);
        this.userRow = null;
        this.userRowExpectedImages = null;
        this.thoughtRow = null;
        this.clearStepRows();
        this.tailNote = null;
        if (this.ask && this.ask.ask) {
          // Switching to a new conversation via /clear closes any unanswered question card from the previous conversation (В11).
          const closed: ChatQuestionItem = { ...this.ask };
          delete closed.ask;
          if (!closed.answers) closed.declined = true;
          this.store.put(closed, ops);
        }
        this.ask = null;
        if (this.store.size) {
          this.store.put({ kind: 'note', id: `clear:${sid}`, at: iso(e.t), note: 'clear', text: NEW_CONVERSATION_TEXT }, ops);
        }
      }
      if (sid) this.main = sid;
      this.models.fromSession(result);
      this.metaModel = true;
      return;
    }
    if (req.method === 'session/load' || req.method === 'session/resume') {
      if (req.method === 'session/load' && this.load?.id === id) {
        if (!m.error) this.replaceHistory(this.load, ops);
        this.load = null;
      }
      if (!m.error) {
        if (req.method === 'session/resume' && req.sessionId) this.main = req.sessionId;
        this.models.fromSession(result);
        this.metaModel = true;
      }
      return;
    }
    if (req.method === 'session/set_config_option' && !m.error) {
      this.models.fromOptions(result.configOptions);
      this.metaModel = true;
      return;
    }
    if (req.method !== 'session/prompt') return;
    this.pending.delete(id);
    this.addUsage(result.usage);
    if (m.error) {
      if (!this.pending.size) this.closeText(ops);
      const f = agyFailure(m.error);
      this.store.put({ kind: 'note', id: `error:${id}`, at: iso(e.t), note: 'error', text: f.text }, ops);
      if (!this.pending.size) this.endTurn('failed', ops);
      return;
    }
    const stop = str(result.stopReason);
    // a prompt that went into the turn under way: the first one ends at once (`end_turn`, no usage), the turn goes on
    if (this.pending.size) return;
    this.closeText(ops);
    if (stop === 'cancelled') {
      this.store.put({ kind: 'note', id: `interrupted:${id}`, at: iso(e.t), note: 'interrupted', text: INTERRUPTED_TEXT }, ops);
      this.endTurn('stopped', ops);
      return;
    }
    if (stop && stop !== 'end_turn') {
      const f = agyFailure({ stopReason: stop });
      this.store.put({ kind: 'note', id: `stop:${id}`, at: iso(e.t), note: 'error', text: f.text }, ops);
    }
    this.endTurn('done', ops);
  }

  /** model / usage told since the last batch (the chat sends a meta op) */
  metaModel = false;
  metaUsage = false;

  /** The turn ended: calls of it still «running» are not any more (Esc, an error); agents of it take its end. */
  private endTurn(how: 'done' | 'stopped' | 'failed', ops: ChatOp[] | null): void {
    if (how !== 'done') {
      for (const [cid, c] of this.calls) {
        if (callStatus(c.status) !== 'running') continue;
        this.calls.set(cid, { ...c, status: 'failed' });
        for (const rid of this.callRows.get(cid) ?? []) {
          const row = this.store.get(rid);
          if (row && (row.kind === 'tool' || row.kind === 'agent') && row.status === 'running') this.store.put({ ...row, status: 'error' }, ops);
        }
      }
    }
    if (how === 'stopped') this.haltAgents(Date.now());
    for (const a of this.agentsMap.values()) {
      // a subagent of agy's files works on past its parent's turn: its files tell its end
      if (a.agent.state !== 'running' || a.disk) continue;
      const s: ChatAgentState = how === 'done' ? 'done' : how === 'stopped' ? 'stopped' : 'failed';
      this.setAgent(a, { state: s, ended: iso(Date.now()) });
    }
  }

  /** The parent's turn was stopped (Esc) or agy closed or lost the conversation: its subagents stop too (T-262). */
  private haltAgents(atMs: number): void {
    for (const a of this.agentsMap.values()) {
      if (!a.disk || a.agent.state !== 'running') continue;
      a.halted = true;
      this.setAgent(a, { state: 'stopped', ended: iso(atMs) });
      this.renderAgentRow(a, null);
    }
  }

  /** Disk agents not yet ended or not yet found in agy's files: the chat reads the files while there are some. */
  agentsToFollow(): boolean {
    for (const a of this.agentsMap.values()) if (a.disk && (a.agent.state === 'running' || a.child === undefined)) return true;
    return false;
  }

  /** Settled disk agents not halted by Esc/close/exit: rechecked rarely in case one resumes (slow retry or send_message). */
  agentsToRecheck(): boolean {
    for (const a of this.agentsMap.values()) if (a.disk && !a.halted) return true;
    return false;
  }

  /**
   * What agy's files tell of the subagents now (subagents.ts): each child to its agent — by the spawn's call it names,
   * else the oldest agent not found yet — its state, steps, last word, answer and its own rows; an agent whose child
   * did not show in `CHILD_LINK_MS` takes its spawn's end. `ops` gets the rows of the agents that changed.
   */
  applyChildren(kids: readonly AgyChild[], nowMs: number, ops: ChatOp[] | null): void {
    const disk = [...this.agentsMap.values()].filter((a) => a.disk).sort((x, y) => orderOf(x) - orderOf(y));
    const used = new Set<AgentRec>();
    // by the conversation found before, then by the spawn's call the child names, then the oldest not found yet
    const pairs: Array<[AgyChild, AgentRec]> = [];
    const rest: AgyChild[] = [];
    for (const k of kids) {
      const a = disk.find((x) => x.child === k.conversation) ?? disk.find((x) => !used.has(x) && !x.child && x.agent.id === k.call);
      if (a && !used.has(a)) {
        used.add(a);
        pairs.push([k, a]);
      } else rest.push(k);
    }
    for (const k of rest) {
      // a child whose inbox already names another spawn's call never steals an unlinked spawn
      if (k.call) continue;
      const a = disk.find((x) => !used.has(x) && !x.child && !kids.some((o) => o.call === x.agent.id));
      if (!a) continue;
      used.add(a);
      pairs.push([k, a]);
    }
    for (const [k, a] of pairs) {
      a.child = k.conversation;
      const state: ChatAgentState = k.state === 'done' ? 'done' : a.halted ? 'stopped' : k.state === 'failed' ? 'failed' : 'running';
      const patch: Partial<ChatAgent> = { state, steps: k.steps };
      if (k.role || k.type) patch.type = k.role || k.type;
      if (k.last) patch.last = k.last;
      if (k.result.trim()) patch.result = k.result;
      if (state !== 'running') patch.ended = state === 'stopped' && a.agent.ended ? a.agent.ended : iso(k.ended ?? nowMs);
      if (!a.agent.description && k.task) patch.description = k.task;
      this.setAgent(a, patch);
      const rows = new Store();
      for (const i of k.items) rows.put(i, null);
      a.store = rows;
      this.renderAgentRow(a, ops);
    }
    for (const a of disk) {
      if (a.child !== undefined || a.agent.state !== 'running' || a.seenMs === undefined || nowMs - a.seenMs < CHILD_LINK_MS) continue;
      // agy keeps no files of it where we look (another version of agy): the spawn's call is all there is
      const call = this.calls.get(a.agent.id);
      if (!call || callStatus(call.status) === 'running') continue;
      a.child = '';
      this.setAgent(a, { state: callStatus(call.status) === 'ok' ? 'done' : 'failed', ended: iso(call.endMs ?? nowMs) });
      this.renderAgentRow(a, ops);
    }
  }

  /** The agent's row in the parent's chat follows its state. */
  private renderAgentRow(a: AgentRec, ops: ChatOp[] | null): void {
    const row = this.store.get(a.agent.id);
    if (row?.kind !== 'agent') return;
    const status = agentRowStatus(a.agent.state);
    if (row.status !== status || !row.background) this.store.put({ ...row, status, background: true }, ops);
  }

  // ---------- agy's notifications ----------------------------------------------------------------------------

  private update(e: AgyEntry, p: Obj, ops: ChatOp[] | null, loc?: AgyEntryLoc): void {
    const u = isObj(p.update) ? p.update : {};
    const kind = str(u.sessionUpdate);
    const sid = str(p.sessionId);
    if (sid && this.main && sid !== this.main) {
      this.agentUpdate(sid, e, u, kind);
      return;
    }
    switch (kind) {
      case 'user_message_chunk': {
        if (!this.prevUsers) return;
        if (typeof u.stepIndex === 'number' && this.replayStep !== u.stepIndex) {
          this.replayStep = u.stepIndex;
          this.userRow = null;
          this.userRowExpectedImages = null;
        }
        this.closeText(ops);
        const c = isObj(u.content) ? u.content : {};
        const rawText = c.type === 'text' ? str(c.text) : '';
        const strippedRaw = c.type === 'text' ? stripQedContext(rawText).trim() : '';
        const extracted =
          c.type === 'text'
            ? isRawPeerEnvelope(strippedRaw)
              ? { text: strippedRaw, files: [] }
              : extractAttachedFiles(personText(strippedRaw))
            : { text: '', files: [] };
        const text = extracted.text;
        const files = extracted.files;
        const image = c.type === 'image' ? 1 : 0;
        const hasImageData = image === 1 && typeof c.data === 'string' && c.data.length > 0 && !!loc;
        if (c.type === 'text' && !text && !files.length) {
          // A QED-only `<qed-context>` chunk starts a new user input so following image-only parts do not attach to an older user row.
          if (rawText.includes('<qed-context>')) {
            this.userRow = null;
            this.userRowExpectedImages = null;
          }
          return;
        }
        // Only image parts attach to the immediately preceding user row, and only up to its known image count so a
        // standalone image-only steer message is never folded into a preceding text-only message (В2).
        if (image) {
          const cur = this.userRow ? this.store.get(this.userRow) : undefined;
          const canAttach =
            cur?.kind === 'user' &&
            this.store.last()?.id === cur.id &&
            (this.userRowExpectedImages === null || (cur.images ?? 0) < this.userRowExpectedImages);
          if (canAttach) {
            this.store.put({ ...cur, images: (cur.images ?? 0) + 1 }, ops);
            if (hasImageData) this.addChunkImage(cur.id, loc);
            return;
          }
        }
        if (!text && !image && !files.length) return;
        if (this.ask && this.ask.ask) {
          // A replayed `pending` `ask_question` followed by the user's answer closes the card consistently (hiding QED's board-formatted answer line).
          const parsed = text ? parseBoardAnswer(text, this.ask.questions) : null;
          const answers = parsed ?? (text ? { [this.ask.questions[0]?.question ?? '']: text } : {});
          const closed: ChatQuestionItem = { ...this.ask, answers };
          delete closed.ask;
          this.ask = null;
          this.store.put(closed, ops);
          if (parsed) {
            this.userRow = null;
            this.userRowExpectedImages = null;
            return;
          }
        }
        this.lastText = '';
        const clipped = preservePeerEnvelopeOrClip(text, CHAT_MESSAGE_MAX, clip);
        // Reuse prior user ids ONLY along a strictly matching prefix (both user messages AND assistant replies between them, К1).
        let prev: ChatUserItem | undefined;
        let matchedCand: { item: ChatUserItem; absorbedAsk: boolean; body: ChatItem[] } | null = null;
        if (!this.replayDiverged && this.replayLastPrev !== null) {
          const curBody = this.store.list().slice(this.replayLastUserStoreIdx + 1);
          if (!sameTurnBody(this.replayLastPrev.body, curBody)) this.replayDiverged = true;
        }
        if (!this.replayDiverged) {
          while (
            this.replayUserIdx < this.prevUsers.length &&
            this.prevUsers[this.replayUserIdx].absorbedAsk &&
            !sameReplayedUser(this.prevUsers[this.replayUserIdx].item, clipped, files)
          ) {
            this.replayUserIdx++;
          }
          const cand = this.prevUsers[this.replayUserIdx];
          if (cand && sameReplayedUser(cand.item, clipped, files)) {
            prev = cand.item;
            matchedCand = cand;
            this.replayUserIdx++;
          } else {
            this.replayDiverged = true;
          }
        }
        const row: ChatUserItem = { kind: 'user', id: prev ? prev.id : `ru:${e.s}`, at: prev ? prev.at : iso(e.t), text: clipped };
        this.turnStart = prev ? Date.parse(prev.at) : e.t;
        if (!files.length && text.startsWith('/')) row.command = true;
        if (image) {
          row.images = 1;
          if (hasImageData) this.addChunkImage(row.id, loc);
        }
        if (files.length) row.files = files;
        this.userRow = row.id;
        this.userRowExpectedImages = prev ? (prev.images ?? 0) : null;
        this.replayLastPrev = matchedCand;
        this.replayLastUserStoreIdx = this.store.size;
        this.store.put(row, ops);
        return;
      }
      case 'agent_message_chunk': {
        const c = isObj(u.content) ? u.content : {};
        const text = c.type === 'text' ? str(c.text) : '';
        if (!text) return;
        this.userRow = null;
        this.userRowExpectedImages = null;
        this.thoughtRow = null;
        // the text agy prints of a question for a client without forms: the card shows it
        if (this.ask?.ask && isAskText(text, this.ask.questions)) return;
        const step = typeof u.stepIndex === 'number' ? u.stepIndex : undefined;
        const id = step === undefined ? this.textRow : this.textSteps.get(step);
        const cur = id ? this.store.get(id) : undefined;
        if (cur?.kind === 'text' && step !== undefined && !cur.live) {
          this.putWhole({ ...cur, text: u.replace ? text : cur.text + text }, ops, !u.late);
          return;
        }
        if (cur?.kind === 'text' && cur.live && (step !== undefined || u.continuation || this.store.last()?.id === cur.id)) {
          if (u.replace) this.store.put({ ...cur, text }, ops);
          else this.store.append(cur.id, text, ops);
          return;
        }
        const row: ChatTextItem = { kind: 'text', id: `t:${e.s}`, at: iso(e.t), text, live: true };
        if (step !== undefined) this.textSteps.set(step, row.id);
        if (u.late) return this.putWhole(row, ops, false);
        this.closeText(ops);
        this.textRow = row.id;
        this.store.put(row, ops);
        return;
      }
      case 'agent_thought_chunk': {
        const c = isObj(u.content) ? u.content : {};
        const raw = c.type === 'text' ? str(c.text) : '';
        const text = u.delta !== undefined ? raw : raw.trim();
        if (!text) return;
        const step = typeof u.stepIndex === 'number' ? u.stepIndex : undefined;
        if (step === undefined) this.closeText(ops);
        this.userRow = null;
        this.userRowExpectedImages = null;
        const cur = step !== undefined ? this.thoughtSteps.get(step) :
          this.thoughtRow && this.store.last()?.id === this.thoughtRow.id ? this.thoughtRow : null;
        const all = cur && !u.replace ? cur.text + (u.delta ? '' : '\n\n') + text : text;
        const id = cur?.id ?? `th:${e.s}`;
        this.thoughtRow = { id, text: all };
        if (step !== undefined) this.thoughtSteps.set(step, this.thoughtRow);
        const first = all.split('\n').find((l) => l.trim()) ?? '';
        const row: ChatToolItem = { kind: 'tool', id, at: cur ? (this.store.get(id)?.at ?? iso(e.t)) : iso(e.t), name: THOUGHT_TOOL, title: shorten(first, TITLE_MAX), status: 'ok', detail: clip(all) };
        this.store.put(row, ops);
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!u.late) this.closeText(ops);
        this.userRow = null;
        this.userRowExpectedImages = null;
        this.thoughtRow = null;
        const cid = str(u.toolCallId);
        if (!cid) return;
        const call = mergeCall(this.calls.get(cid), u, e.t);
        this.calls.set(cid, call);
        if (this.calls.size > 20_000) this.calls.delete(this.calls.keys().next().value!);
        this.renderCall(call, e, ops);
        return;
      }
      case 'plan': {
        this.closeText(ops);
        this.userRow = null;
        this.userRowExpectedImages = null;
        this.thoughtRow = null;
        const todos = (Array.isArray(u.entries) ? u.entries : []).filter(isObj).map((x) => ({ content: str(x.content), status: str(x.status) || 'pending', activeForm: str(x.content) }));
        const done = todos.filter((t) => t.status === 'completed').length;
        const now = todos.find((t) => t.status === 'in_progress');
        const row: ChatToolItem = {
          kind: 'tool',
          id: `plan:${e.s}`,
          at: iso(e.t),
          name: 'TodoWrite',
          title: shorten(now ? now.content : `${done} из ${todos.length}`, TITLE_MAX),
          status: 'ok',
          detail: clip(todos.map((t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]'} ${t.content}`).join('\n')),
        };
        this.store.put(row, ops);
        return;
      }
      case 'usage_update':
        if (u.usage) this.addUsage(u.usage);
        // agy tells the context's size after each answer of the model: a text written by then is whole (a turn agy began
        // itself — a subagent's report back — has no answer to a prompt to end it)
        this.closeText(ops);
        return;
      case 'session_info_update':
        if (str(u.title)) this.title = str(u.title);
        return;
      case 'available_commands_update':
        this.commands = (Array.isArray(u.availableCommands) ? u.availableCommands : [])
          .filter(isObj)
          .filter((c) => str(c.name))
          .map((c) => ({ name: str(c.name), description: str(c.description), hint: isObj(c.input) ? str(c.input.hint) : '' }));
        return;
      case 'config_option_update':
        this.models.fromOptions(u.configOptions);
        this.metaModel = true;
        return;
      case 'current_mode_update':
        if (str(u.currentModeId)) this.mode = str(u.currentModeId);
        return;
      default:
        return;
    }
  }

  private renderCall(call: AgyCall, e: AgyEntry, ops: ChatOp[] | null): void {
    const at = this.store.get(this.callRows.get(call.id)?.[0] ?? '')?.at ?? iso(call.startMs || e.t);
    if (call.name === 'ask_question') {
      const questions = askQuestions(call);
      if (!questions.length) return;
      const was = this.store.get(call.id);
      const card: ChatQuestionItem = was?.kind === 'question' ? { ...was, questions } : { kind: 'question', id: call.id, at, questions, ask: `agy-ask:${call.id}` };
      // a question answered before (a replay of the history: completed/failed call or answered card stays closed)
      if (was?.kind === 'question' && !was.ask) delete card.ask;
      if (call.status === 'completed') {
        delete card.ask;
        if (isObj(call.rawOutput.answers)) card.answers = call.rawOutput.answers as Record<string, string>;
      } else if (call.status === 'failed') {
        delete card.ask;
        if (!card.answers) card.declined = true;
      }
      this.ask = card.ask ? card : this.ask?.id === card.id ? null : this.ask;
      this.store.put(card, ops);
      this.callRows.set(call.id, [call.id]);
      return;
    }
    const rows = mapCall(call, { cwd: this.cwd, at, resolveText: this.resolveText });
    const old = this.callRows.get(call.id) ?? [];
    for (const r of old) if (!rows.some((x) => x.id === r)) this.store.del(r, ops);
    const sub = call.name === 'invoke_subagent' || call.name === 'browser_subagent';
    if (sub && this.diskAgents) {
      this.renderDiskAgent(call, rows, e, ops);
      return;
    }
    for (const r of rows) this.store.put(r, ops);
    this.callRows.set(call.id, rows.map((r) => r.id));
    if (sub) {
      const row = rows[0];
      const description = row?.kind === 'agent' ? row.description : '';
      let a = this.agentsMap.get(call.id);
      if (!a) {
        a = {
          agent: { id: call.id, tool_use: call.id, description, type: row?.kind === 'agent' ? row.type : '', state: 'running', started: iso(call.startMs || e.t), background: false, steps: 0 },
          store: new Store(),
          calls: new Map(),
        };
        (a.agent as ChatAgent & { order?: number }).order = this.agentOrder++;
        this.agentsMap.set(call.id, a);
        this.changedAgents.add(call.id);
      }
      const st = callStatus(call.status);
      const result = row?.kind === 'agent' ? undefined : undefined;
      const out = call.content
        .filter(isObj)
        .map((p) => (p.type === 'content' && isObj(p.content) ? str(p.content.text) : ''))
        .filter(Boolean)
        .join('\n');
      this.setAgent(a, {
        description: description || a.agent.description,
        state: st === 'running' ? 'running' : st === 'ok' ? 'done' : 'failed',
        ...(st !== 'running' ? { ended: iso(call.endMs ?? e.t) } : {}),
        ...(out.trim() || result ? { result: clip(out, CHAT_MESSAGE_MAX) } : {}),
      });
    }
  }

  /**
   * A spawn of a subagent followed in agy's files: the agent works from its spawn until its files tell its end — the
   * spawn's call ends at once with nothing in it (agy 1.5.14). A spawn that failed ends it; one whose call brings an
   * answer (another agy) — done with it.
   */
  private renderDiskAgent(call: AgyCall, rows: ChatItem[], e: AgyEntry, ops: ChatOp[] | null): void {
    const row = rows[0];
    let a = this.agentsMap.get(call.id);
    if (!a) {
      a = {
        agent: { id: call.id, tool_use: call.id, description: row?.kind === 'agent' ? row.description : '', type: row?.kind === 'agent' ? row.type : '', state: 'running', started: iso(call.startMs || e.t), background: true, steps: 0 },
        store: new Store(),
        calls: new Map(),
        disk: true,
        seenMs: e.t,
      };
      (a.agent as ChatAgent & { order?: number }).order = this.agentOrder++;
      this.agentsMap.set(call.id, a);
      this.changedAgents.add(call.id);
    }
    const out = call.content
      .filter(isObj)
      .map((p) => (p.type === 'content' && isObj(p.content) ? str(p.content.text) : ''))
      .filter(Boolean)
      .join('\n');
    const st = callStatus(call.status);
    if (a.agent.state === 'running' && st === 'error') this.setAgent(a, { state: 'failed', ended: iso(call.endMs ?? e.t), ...(out.trim() ? { result: clip(out, CHAT_MESSAGE_MAX) } : {}) });
    else if (a.agent.state === 'running' && st === 'ok' && out.trim() && !a.child) this.setAgent(a, { state: 'done', ended: iso(call.endMs ?? e.t), result: clip(out, CHAT_MESSAGE_MAX) });
    if (row?.kind === 'agent') this.store.put({ ...row, background: true, status: agentRowStatus(a.agent.state) }, ops);
    this.callRows.set(call.id, rows.map((r) => r.id));
  }

  /** An update of another session than the main one: a subagent's steps [гипотеза: agy 1.5.14 was not seen telling them]. */
  private agentUpdate(sid: string, e: AgyEntry, u: Obj, kind: string): void {
    let a = this.agentsMap.get(sid);
    if (!a) {
      a = { agent: { id: sid, tool_use: '', description: 'субагент Antigravity', type: '', state: 'running', started: iso(e.t), background: false, steps: 0 }, store: new Store(), calls: new Map() };
      this.agentsMap.set(sid, a);
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const cid = str(u.toolCallId);
      if (!cid) return;
      const call = mergeCall(a.calls.get(cid), u, e.t);
      const isNew = !a.calls.has(cid);
      a.calls.set(cid, call);
      const rows = mapCall(call, { cwd: this.cwd, at: iso(call.startMs || e.t), resolveText: this.resolveText });
      for (const r of rows) a.store.put(r, null);
      const last = rows[0];
      this.setAgent(a, { steps: a.agent.steps + (isNew ? 1 : 0), ...(last?.kind === 'tool' ? { last: last.title ? `${toolLabel(last.name)} · ${last.title}` : toolLabel(last.name) } : {}) });
      return;
    }
    if (kind === 'agent_message_chunk') {
      const c = isObj(u.content) ? u.content : {};
      const text = str(c.text);
      if (!text) return;
      const cur = a.store.last();
      if (cur?.kind === 'text' && cur.live) a.store.append(cur.id, text, null);
      else a.store.put({ kind: 'text', id: `t:${e.s}`, at: iso(e.t), text, live: true }, null);
      const now = a.store.last();
      if (now?.kind === 'text') this.setAgent(a, { last: shorten(now.text, 120), result: clip(now.text, CHAT_MESSAGE_MAX) });
    }
  }

  private setAgent(a: AgentRec, patch: Partial<ChatAgent>): void {
    const next = { ...a.agent, ...patch };
    if (next.state === 'running') {
      delete next.ended;
      if (a.agent.state === 'failed' && patch.result === undefined) delete next.result;
    }
    if (JSON.stringify(next) === JSON.stringify(a.agent)) return;
    a.agent = next;
    this.changedAgents.add(a.agent.id);
  }

  /** The agents changed since the last call. */
  takeChangedAgents(): ChatAgent[] {
    const out: ChatAgent[] = [];
    for (const id of this.changedAgents) {
      const a = this.agentsMap.get(id);
      if (a) out.push(a.agent);
    }
    this.changedAgents.clear();
    return out;
  }

  // ---------- the host's events -------------------------------------------------------------------------------

  private event(e: AgyEntry, ops: ChatOp[] | null): void {
    const m = e.m;
    switch (str(m.ev)) {
      case 'tui':
        if (!m.shared) this.closeText(ops);
        return;
      case 'tui-message': {
        this.tailNote = null;
        const text = str(m.text);
        const time = num(m.at) ?? e.t;
        const at = iso(time);
        const id = `terminal:${e.s}`;
        if (m.role === 'user') {
          const images = num(m.images);
          this.turnStart = time;
          this.lastText = '';
          this.store.put({ kind: 'user', id, at, text, ...(images ? { images } : {}), ...(text.startsWith('/') ? { command: true } : {}) }, ops);
        } else if (m.role === 'assistant' && text) {
          this.lastText = text;
          this.store.put({ kind: 'text', id, at, text }, ops);
        }
        return;
      }
      case 'tui-ready':
        if (m.ok === false) {
          this.load = null;
          this.store.put({ kind: 'note', id: `return:${e.s}`, at: iso(e.t), note: 'error', text: `Antigravity не вернул разговор в чат: ${shorten(str(m.error) || 'ошибка загрузки истории', 300)}` }, ops);
        }
        return;
      case 'note':
        if (typeof m.text === 'string' && m.text.trim()) {
          this.closeText(ops);
          if (m.stale === true) {
            this.clearStaleCurrent(`note:${e.s}`, iso(e.t), m.text, ops);
            return;
          }
          const item: ChatItem = { kind: 'note', id: `note:${e.s}`, at: iso(e.t), note: m.level === 'error' ? 'error' : 'info', text: shorten(m.text, 1000) };
          this.store.put(item, ops);
          if (m.keep === true || m.level !== 'error') {
            const list = this.store.list();
            this.tailNote = { item, session: this.main ?? '', anchor: this.tailAnchor(list, this.currentStart(list)) };
          }
        }
        return;
      case 'mark': {
        const prompt = m.prompt === undefined || m.prompt === null ? '' : String(m.prompt);
        if (!prompt) return;
        const mark: PromptMark = {};
        if (typeof m.ask === 'string') mark.ask = m.ask;
        if (isObj(m.answers)) mark.answers = Object.fromEntries(Object.entries(m.answers).filter((x): x is [string, string] => typeof x[1] === 'string'));
        if (m.hidden === true) mark.hidden = true;
        if (m.systemWake === true) mark.systemWake = true;
        this.marks.set(prompt, mark);
        if (this.marks.size > 2_000) this.marks.delete(this.marks.keys().next().value!);
        return;
      }
      case 'start':
      case 'exit': {
        // A killed holder has no exit line. Its requests cannot finish in the next process.
        this.load = null;
        this.requests.clear();
        this.marks.clear();
        this.closeText(ops);
        this.clearStepRows();
        this.thoughtRow = null;
        if (m.ev === 'start') this.models.reset();
        else {
          const code = num(m.code);
          const why = str(m.why);
          if (code !== undefined && code !== 0) this.store.put({ kind: 'note', id: `exit:${e.s}`, at: iso(e.t), note: 'error', text: `Antigravity остановился${why ? `: ${shorten(why, 300)}` : ` (код выхода ${code})`}` }, ops);
        }
        this.haltAgents(e.t);
        this.pending.clear();
        this.endTurn('failed', ops);
        return;
      }
      default:
        return;
    }
  }

  // ---------- small things ----------------------------------------------------------------------------------

  /** The text being written is whole: its final version (with the files it names). */
  private closeText(ops: ChatOp[] | null): void {
    const id = this.textRow;
    this.textRow = null;
    if (!id) return;
    const cur = this.store.get(id);
    if (cur?.kind !== 'text' || !cur.live) return;
    this.putWhole(cur, ops, true);
  }

  private putWhole(cur: ChatTextItem, ops: ChatOp[] | null, current: boolean): void {
    const whole: ChatTextItem = { kind: 'text', id: cur.id, at: cur.at, text: clip(cur.text, CHAT_MESSAGE_MAX) };
    const files = this.findText(cur.text, this.cwd);
    if (files.length) whole.files = files;
    if (current && whole.text.trim()) this.lastText = whole.text;
    this.store.put(whole, ops);
  }

  /** Index where the current conversation begins (after the last «Новый разговор» `note: 'clear'`). */
  private currentStart(items: readonly ChatItem[]): number {
    for (let i = items.length - 1; i >= 0; i--) {
      const row = items[i];
      if (row.kind === 'note' && row.note === 'clear') return i + 1;
    }
    return 0;
  }

  /** Stable signature of the current conversation's non-note tail for anchoring rewind `keptNote` across `session/load`. */
  private tailAnchor(items: readonly ChatItem[], from: number): string {
    const conv = items.slice(from).filter((i) => i.kind !== 'note');
    const last = conv.at(-1);
    if (!last) return '0';
    const sig =
      last.kind === 'user' || last.kind === 'text'
        ? last.text
        : last.kind === 'tool'
          ? `${last.name}:${last.title}:${last.detail ?? ''}`
          : last.kind === 'agent'
            ? `${last.id}:${last.description}`
            : last.kind === 'question'
              ? last.id
              : last.kind === 'plan'
                ? last.plan
                : '';
    return `${conv.length}:${last.kind}:${sig.replace(/\s+/g, ' ').trim().slice(0, 200)}`;
  }

  /** Drops all rows of the current conversation (keeping earlier `/new` history) and displays an error note (К4/В8). */
  private clearStaleCurrent(id: string, at: string, text: string, ops: ChatOp[] | null): void {
    const before = this.store.list();
    const from = this.currentStart(before);
    const cleared = new Store();
    for (let i = 0; i < from; i++) cleared.put(before[i], null);
    this.calls.clear();
    this.callRows.clear();
    this.textRow = null;
    this.thoughtRow = null;
    this.userRow = null;
    this.userRowExpectedImages = null;
    this.ask = null;
    this.tailNote = null;
    this.turnStart = 0;
    this.lastText = '';
    for (const [aid, rec] of [...this.agentsMap]) {
      if (rec.agent.tool_use && !cleared.get(rec.agent.tool_use)) {
        this.agentsMap.delete(aid);
        this.changedAgents.delete(aid);
      }
    }
    cleared.put({ kind: 'note', id, at, note: 'error', text: shorten(text, 1000) }, null);
    this.store = cleared;
    if (ops) this.resetNeeded = true;
  }

  /** In-memory fallback note when disk journal write fails (e.g. ENOSPC, В8). */
  putLocalNote(text: string, level: 'info' | 'error', keep: boolean, ops: ChatOp[] | null): void {
    if (!text.trim()) return;
    this.closeText(ops);
    const item: ChatItem = { kind: 'note', id: `local-note:${++this.localNoteN}`, at: iso(Date.now()), note: level, text: shorten(text, 1000) };
    this.store.put(item, ops);
    if (keep) {
      const list = this.store.list();
      this.tailNote = { item, session: this.main ?? '', anchor: this.tailAnchor(list, this.currentStart(list)) };
    }
  }

  /** In-memory fallback stale-history drop when journal write fails after a confirmed cut (В8/К4). */
  invalidateCurrent(text: string, ops: ChatOp[] | null): void {
    this.closeText(ops);
    this.clearStaleCurrent(`local-note:${++this.localNoteN}`, iso(Date.now()), text, ops);
  }

  private addChunkImage(id: string, loc: AgyEntryLoc): void {
    const existing = this.imageSources.get(id);
    if (existing?.kind === 'prompt') return;
    if (this.replayChunkReset && !this.replayChunkReset.has(id)) {
      this.replayChunkReset.add(id);
      this.imageSources.set(id, { kind: 'chunks', locs: [loc] });
      return;
    }
    if (existing?.kind === 'chunks') {
      existing.locs.push(loc);
    } else {
      this.imageSources.set(id, { kind: 'chunks', locs: [loc] });
    }
  }

  private replaceHistory(load: { session: string; updates: Array<{ entry: AgyEntry; loc?: AgyEntryLoc }> }, ops: ChatOp[] | null): void {
    this.loads++;
    this.loadUpdates = load.updates.length;
    const before = this.store.list();
    const same = this.main === load.session;
    // /new keeps the preceding conversations on the board. Only the current conversation is being reloaded.
    const from = same ? this.currentStart(before) : 0;
    const prevSlice = same ? before.slice(from) : [];
    const prevUsers: Array<{ item: ChatUserItem; absorbedAsk: boolean; body: ChatItem[] }> = [];
    let currentOwner: { item: ChatUserItem; absorbedAsk: boolean; body: ChatItem[] } | null = null;
    for (let i = 0; i < prevSlice.length; i++) {
      const it = prevSlice[i];
      if (it.kind === 'note') continue;
      if (it.kind === 'user') {
        if (it.queued) continue;
        let absorbedAsk = false;
        for (let j = i - 1; j >= 0; j--) {
          const p = prevSlice[j];
          if (p.kind === 'note') continue;
          if (p.kind === 'question' && p.answers && Object.values(p.answers).some((a) => sameReplayedText(a, it.text))) absorbedAsk = true;
          break;
        }
        const entry = { item: it, absorbedAsk, body: [] };
        prevUsers.push(entry);
        if (!absorbedAsk) currentOwner = entry;
        continue;
      }
      if (currentOwner) currentOwner.body.push(it);
    }
    this.prevUsers = prevUsers;
    this.replayUserIdx = 0;
    this.replayDiverged = false;
    this.replayLastPrev = null;
    this.replayLastUserStoreIdx = -1;
    this.userRowExpectedImages = null;
    this.replayChunkReset = new Set();
    this.main = load.session;
    this.store = new Store();
    for (let i = 0; i < from; i++) this.store.put(before[i], null);
    this.calls.clear();
    this.callRows.clear();
    this.textRow = null;
    this.thoughtRow = null;
    this.userRow = null;
    this.ask = null;
    this.turnStart = 0;
    this.lastText = '';
    this.clearStepRows();
    for (const u of load.updates) this.update(u.entry, isObj(u.entry.m.params) ? u.entry.m.params : {}, null, u.loc);
    this.closeText(null);
    this.prevUsers = null;
    this.replayDiverged = false;
    this.replayLastPrev = null;
    this.replayLastUserStoreIdx = -1;
    this.userRow = null;
    this.userRowExpectedImages = null;
    this.replayChunkReset = null;
    this.thoughtRow = null;
    if (!same) {
      this.tailNote = null;
      if (ops) this.resetNeeded = true;
      return;
    }
    // Preserve the rows already on screen, including native messages mirrored before ACP took over. When only
    // the tail changes, a board keeps its older pages and scroll position without receiving a fresh snapshot.
    const prior = new Map(replayRows(before));
    const replayedList = this.store.list();
    const restored = new Store();
    const restoredIds = new Map<string, string>();
    let idx = 0;
    for (const [key, row] of replayRows(replayedList)) {
      const old = prior.get(key);
      const hasLater = idx < replayedList.length - 1;
      idx++;
      const matches =
        old &&
        (old.id === row.id ||
          (old.kind === 'text' && row.kind === 'text' && sameReplayedText(old.text, row.text)) ||
          (old.kind === 'tool' && row.kind === 'tool' && old.name === THOUGHT_TOOL && row.name === THOUGHT_TOOL && sameReplayedText(old.detail ?? '', row.detail ?? '')) ||
          (old.kind === 'tool' && row.kind === 'tool' && old.id.startsWith('plan:') && row.id.startsWith('plan:') && sameReplayedText(old.detail ?? '', row.detail ?? '')));
      if (matches) {
        restoredIds.set(row.id, old.id);
        if (old.kind === 'question' && row.kind === 'question') {
          if (!row.ask) {
            // Replay says closed (`completed`/`failed`/board answer): preserve answers and stay closed.
            const merged: ChatQuestionItem = { ...row, id: old.id, at: old.at, ...(!row.answers && old.answers ? { answers: old.answers } : {}) };
            delete merged.ask;
            restored.put(merged, null);
          } else if (hasLater && !old.ask && old.answers) {
            // Replay sent `pending`, yet conversation moved past it and it was answered before: stay closed with answers.
            const merged: ChatQuestionItem = { ...row, id: old.id, at: old.at, answers: old.answers };
            delete merged.ask;
            restored.put(merged, null);
          } else {
            // Open question at the tail (including a rewind back to the question step): NEVER carry both `ask` and `answers` (В4).
            const merged: ChatQuestionItem = { ...row, id: old.id, at: old.at };
            delete merged.answers;
            delete merged.declined;
            merged.ask = old.ask ? old.ask : `agy-ask:${old.id}:${++this.askGen}`;
            restored.put(merged, null);
          }
        } else {
          restored.put({ ...row, id: old.id, at: old.at }, null);
        }
      } else {
        restored.put(row, null);
      }
    }
    // Keep `this.ask` consistent with the final restored rows of the current conversation.
    for (const [step, id] of this.textSteps) this.textSteps.set(step, restoredIds.get(id) ?? id);
    for (const row of this.thoughtSteps.values()) row.id = restoredIds.get(row.id) ?? row.id;
    this.ask = restored.list().slice(from).find((r): r is ChatQuestionItem => r.kind === 'question' && !!r.ask) ?? null;
    // Keep a rewind `keptNote` across reloads of the same conversation state; drop it once the tail moves.
    const newAnchor = this.tailAnchor(restored.list(), from);
    if (this.tailNote && this.tailNote.session === load.session && this.tailNote.anchor === newAnchor) {
      restored.put(this.tailNote.item, null);
    } else {
      this.tailNote = null;
    }
    let agentsDropped = false;
    for (const [id, rec] of [...this.agentsMap]) {
      if (rec.agent.tool_use && !restored.get(rec.agent.tool_use)) {
        this.agentsMap.delete(id);
        this.changedAgents.delete(id);
        agentsDropped = true;
      }
    }
    this.store = restored;
    if (!ops) return;
    const after = restored.list();
    if (agentsDropped || before.some((row, i) => row.id !== after[i]?.id)) {
      this.resetNeeded = true;
      return;
    }
    for (let i = 0; i < after.length; i++) {
      if (!before[i] || JSON.stringify(before[i]) !== JSON.stringify(after[i])) ops.push({ op: 'put', item: after[i] });
    }
  }

  /** A row owned by the server outside the journal (a message held at Antigravity's limit, T-252). */
  putExternal(item: ChatItem, ops: ChatOp[] | null): void {
    this.store.put(item, ops);
  }

  /** Removes a row added with `putExternal`. */
  delExternal(id: string, ops: ChatOp[] | null): void {
    this.store.del(id, ops);
  }

  /** The text being written now (its id and text) — the Stop of a turn reads the answer once the turn ends. */
  liveText(): string {
    const cur = this.textRow ? this.store.get(this.textRow) : undefined;
    return cur?.kind === 'text' ? cur.text : '';
  }
}

export interface AgyChatOptions extends JournalChatOptions {
  /** the journal file (journal.ts `journalPath`) */
  journal: string;
  files?: (text: string, cwd: string) => ChatFile[];
  /** agy's data folder of the session (`agyMainData`): its subagents are followed there; absent — by ACP alone */
  data?: string;
  /** how often agy's files of the subagents are looked at while one works, ms (default 1000) */
  agentPollMs?: number;
  /** resolves transformed subagent prompt/message texts back to readable originals (T-367) */
  resolveText?: (raw: string, atIso?: string) => string;
}

/** agy's files of the subagents are looked at this often while one works. */
const AGENT_POLL_MS = 1_000;
/** Settled disk subagents are rechecked this often in case agy resumes one (slow retry or send_message). */
const AGENT_RECHECK_MS = 10_000;

/** Reads and follows a session's journal; the hub's channel. */
export class AgyChat implements JournalChat {
  private readonly o: AgyChatOptions;
  private conv: AgyConversation;
  private offset = 0;
  private seq = 0;
  private state: ChatJournalState = 'wait';
  private timer: NodeJS.Timeout | null = null;
  private live = false;
  private stopped = false;
  private reading: Promise<void> | null = null;
  private again = false;
  private usageSent = '';
  private modelSent: string | undefined;
  /** rows the server holds outside the journal (a message held at Antigravity's limit, T-252): put again after a reread */
  private readonly foreign = new Map<string, ChatItem>();
  private readonly subs: AgySubagentReader | null;
  private agentsReadMs = 0;

  constructor(o: AgyChatOptions) {
    this.o = o;
    this.subs = o.data ? new AgySubagentReader({ data: o.data, cwd: o.cwd, resolveText: o.resolveText }) : null;
    this.conv = this.newConversation();
  }

  private newConversation(): AgyConversation {
    return new AgyConversation({ cwd: this.o.cwd, files: this.o.files, diskAgents: !!this.subs, resolveText: this.o.resolveText });
  }

  async start(): Promise<void> {
    if (this.stopped || this.live) return;
    this.readSome(false);
    this.readAgents(false, true);
    this.live = true;
    this.usageSent = JSON.stringify(this.conv.usage() ?? null);
    this.modelSent = this.model();
    this.conv.takeChangedAgents();
    const ms = this.o.pollMs ?? 300;
    this.timer = setInterval(() => void this.readNow(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  items(): readonly ChatItem[] {
    return this.conv.items();
  }

  /** Number of completed `session/load` snapshots read from the journal file (В16). */
  loadCount(): number {
    return this.conv.loadCount();
  }

  /** Number of `session/update` entries carried by the latest completed `session/load` on disk (В16). */
  lastLoadUpdates(): number {
    return this.conv.lastLoadUpdates();
  }

  agents(): readonly ChatAgent[] {
    return this.conv.agents();
  }

  journal(): ChatJournalState {
    return this.state;
  }

  model(): string | undefined {
    return this.conv.models.id() || undefined;
  }

  mode(): string | undefined {
    return this.conv.modeName();
  }

  usage(): ChatUsage | undefined {
    return this.conv.usage();
  }

  switchFile(): void {}

  file(): string {
    return this.o.file;
  }

  async agentItems(id: string): Promise<ChatItem[] | null> {
    // the subagent's own rows as its files have them now
    this.readAgents(this.live, true);
    return this.conv.agentRows(id);
  }

  /**
   * agy's files of the subagents (subagents.ts) → the agents: while one works or is not found yet, at most every
   * `agentPollMs` (`force` — now). Live — the changes go to the hub.
   */
  private readAgents(live: boolean, force = false): void {
    const main = this.conv.main;
    if (!this.subs || !main || this.stopped) return;
    const active = this.conv.agentsToFollow();
    if (!force && !active && !this.conv.agentsToRecheck()) return;
    const now = Date.now();
    const base = this.o.agentPollMs ?? AGENT_POLL_MS;
    const every = active ? base : this.o.agentPollMs !== undefined ? base : AGENT_RECHECK_MS;
    if (!force && now - this.agentsReadMs < every) return;
    this.agentsReadMs = now;
    let kids: AgyChild[];
    try {
      kids = this.subs.read(main);
    } catch (e) {
      this.o.log?.(`чат Antigravity: файлы субагентов не прочитаны: ${(e as Error).message}`);
      return;
    }
    const ops: ChatOp[] = [];
    this.conv.applyChildren(kids, now, live ? ops : null);
    if (live) this.emit(ops);
    else this.conv.takeChangedAgents();
  }

  turnAt(): number {
    return this.conv.turnStart;
  }

  /** The conversation (the session reads the title, the commands, the open question of it). */
  conversation(): AgyConversation {
    return this.conv;
  }

  async userImage(itemId: string, index: number): Promise<UserImageBytes | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    if (!this.conv.items().some((it) => it.kind === 'user' && it.id === itemId && (it.images ?? 0) > index)) return null;
    const src = this.conv.imageSource(itemId);
    if (!src) return null;
    const loc = src.kind === 'prompt' ? src.loc : src.locs[index];
    if (!loc || loc.length <= 0 || loc.length > MAX_LINE_BYTES) return null;
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(this.o.journal, 'r');
    } catch {
      return null;
    }
    try {
      const buf = Buffer.allocUnsafe(loc.length);
      let got = 0;
      while (got < loc.length) {
        const { bytesRead } = await fh.read(buf, got, loc.length - got, loc.offset + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      if (got !== loc.length) return null;
      const entry = JSON.parse(buf.toString('utf8')) as unknown;
      if (!isObj(entry) || !isObj(entry.m)) return null;
      const p = isObj(entry.m.params) ? entry.m.params : null;
      if (!p) return null;
      if (src.kind === 'prompt') {
        const parts = Array.isArray(p.prompt) ? p.prompt.filter(isObj).filter((x) => x.type === 'image') : [];
        const part = parts[index];
        if (!part || typeof part.data !== 'string' || !part.data) return null;
        return imagePayload(Buffer.from(part.data, 'base64'));
      }
      const u = isObj(p.update) ? p.update : null;
      const c = u && isObj(u.content) ? u.content : null;
      if (!c || c.type !== 'image' || typeof c.data !== 'string' || !c.data) return null;
      return imagePayload(Buffer.from(c.data, 'base64'));
    } catch {
      return null;
    } finally {
      await fh.close().catch(() => {});
    }
  }

  /** Reads the journal's new lines now; a read under way is followed by another. */
  readNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = (async () => {
      do {
        this.again = false;
        this.readSome(this.live);
        this.readAgents(this.live);
        await new Promise((r) => setImmediate(r));
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  /** The session got a message: the journal has it already — read it now. */
  poke(): void {
    void this.readNow();
  }

  /** A row of the server's own (T-252: a message held at Antigravity's limit, «в очереди»): at the end of the rows. */
  putItem(item: ChatItem): void {
    if (this.stopped) return;
    this.foreign.delete(item.id);
    this.foreign.set(item.id, item);
    const ops: ChatOp[] = [];
    this.conv.putExternal(item, ops);
    this.emit(ops);
  }

  /**
   * A row of `putItem` goes: the held message was sent at last (agy's own row of it comes with the journal) or taken
   * back by Esc — `back`: the board that pressed «Остановить» puts its text into the field (T-079).
   */
  dropItem(id: string, back = false): void {
    if (this.stopped || !this.foreign.delete(id)) return;
    const ops: ChatOp[] = [];
    this.conv.delExternal(id, ops);
    this.emit(back ? ops.map((o) => (o.op === 'del' ? { ...o, back: true as const } : o)) : ops);
  }

  /** Fallback in-memory note when disk journal write fails (В8). */
  putNote(text: string, level: 'info' | 'error' = 'info', keep = true): void {
    if (this.stopped) return;
    const ops: ChatOp[] = [];
    this.conv.putLocalNote(text, level, keep, this.live ? ops : null);
    if (this.live) this.emit(ops);
  }

  /** Fallback in-memory stale-history clear when disk journal write fails after a confirmed cut (В8/К4). */
  invalidateCurrent(text: string): void {
    if (this.stopped) return;
    this.conv.invalidateCurrent(text, this.live ? [] : null);
    if (this.live && this.conv.resetNeeded) {
      this.conv.resetNeeded = false;
      this.putForeign();
      this.conv.takeChangedAgents();
      this.usageSent = JSON.stringify(this.conv.usage() ?? null);
      this.modelSent = this.model();
      this.o.onReset?.();
    }
  }

  /** The server's own rows after the rows were built anew (a reread, a load that replays the history). */
  private putForeign(): void {
    for (const item of this.foreign.values()) this.conv.putExternal(item, null);
  }

  private readSome(live: boolean): void {
    let r: ReturnType<typeof readJournal>;
    try {
      r = readJournal(this.o.journal, this.offset);
    } catch (e) {
      this.o.log?.(`чат Antigravity: журнал не прочитан: ${(e as Error).message}`);
      return;
    }
    if (r.reset) {
      // the file started anew: the conversation is read again from it
      this.conv = this.newConversation();
      this.seq = 0;
      this.putForeign();
      if (live) this.conv.resetNeeded = true;
    }
    this.offset = r.next;
    if (this.state === 'wait' && fs.existsSync(this.o.journal)) {
      this.state = 'ok';
      if (live) this.emit([{ op: 'meta', journal: 'ok' }]);
    }
    if (!r.entries.length && !r.reset) return;
    const ops: ChatOp[] = [];
    for (let i = 0; i < r.entries.length; i++) {
      const e = r.entries[i];
      if (e.s <= this.seq) continue;
      this.seq = e.s;
      try {
        this.conv.apply(e, live ? ops : null, r.locs[i]);
      } catch (err) {
        this.o.log?.(`чат Antigravity: строка ${e.s}: ${(err as Error).message}`);
      }
    }
    if (!live) return;
    if (this.conv.resetNeeded) {
      this.conv.resetNeeded = false;
      this.putForeign();
      this.conv.takeChangedAgents();
      this.usageSent = JSON.stringify(this.conv.usage() ?? null);
      this.modelSent = this.model();
      this.o.onReset?.();
      return;
    }
    this.emit(ops);
  }

  private emit(ops: ChatOp[]): void {
    for (const a of this.conv.takeChangedAgents()) ops.push({ op: 'agent', agent: a });
    const usage = this.conv.usage();
    const json = JSON.stringify(usage ?? null);
    if (json !== this.usageSent) {
      this.usageSent = json;
      if (usage) ops.push({ op: 'meta', usage });
    }
    const model = this.model();
    if (model !== this.modelSent) {
      this.modelSent = model;
      if (model) ops.push({ op: 'meta', model });
    }
    if (!ops.length || this.stopped) return;
    try {
      this.o.onOps(ops);
    } catch (e) {
      this.o.log?.(`чат Antigravity: ошибка в обработке правок: ${(e as Error).message}`);
    }
  }
}
