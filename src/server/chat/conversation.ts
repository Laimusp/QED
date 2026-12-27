/**
 * The conversation of a journal (T-053): the records of its lines (`parse.ts`) in the order of the file → the chat's
 * items, and the changes (`ChatOp`) that make them.
 *
 * Lines point at the line before by `parentUuid`, and the file is the order. A message of the person written again
 * after a line that already had one (Esc before an answer, /rewind, an edit of a past message) drops what followed
 * that line: Claude Code left that branch. Parallel tool calls break the straight chain too (a result points at its own
 * call), and attachments of one moment form side chains — they are no branch: only the person's messages cut. A rewind
 * kept in the journal (`last-prompt` with `rewound`, T-212) drops every item after the line it names.
 *
 * Messages typed while Claude works wait in Claude Code's queue (`queue-operation`): shown last in the chat until the
 * line that takes them in (an attachment `queued_command` mid-turn, a user line after the turn) takes their place —
 * matched by their text, as Claude Code queued it.
 */
import type {
  ChatAgentItem,
  ChatAgentState,
  ChatFile,
  ChatItem,
  ChatNoteKind,
  ChatOp,
  ChatPlanItem,
  ChatQuestionItem,
  ChatToolItem,
  ChatToolStatus,
  ChatUserItem,
} from '../../shared/api.js';
import type { UsageCounter } from './usage.js';
import { findFiles, sentFiles } from './files.js';
import { CHAT_AGENT_STATE_LABEL, shorten } from '../../shared/labels.js';
import {
  answersFromText,
  planFromResult,
  queuedByPerson,
  queuedMessage,
  questionsOf,
  toolDetail,
  toolTitle,
  type AgentAnswer,
  type CutRec,
  type Ev,
  type MessageRec,
  type PeerNote,
  type QueueRec,
  type Rec,
  type ResultEv,
  type TaskNote,
  type UserEv,
} from './parse.js';

/** What the conversation tells the agents' side (`subagents.ts`), and asks it. */
export interface AgentLink {
  /** an Agent call (`toolu_…`) */
  called(toolUseId: string, call: { description: string; type: string; background: boolean; at: string }): void;
  /** its result: launched in the background, answered (in the foreground), or failed */
  answered(toolUseId: string, answer: AgentAnswer | undefined, error: boolean, at: string): void;
  /** a task-notification: the agent it is about (its description), or undefined — not an agent */
  notified(n: TaskNote, at: string): { description: string } | undefined;
  /** a teammate's message or its idle notice */
  peer(p: PeerNote, at: string): void;
}

export interface ConversationOptions {
  /** the session's folder: titles of calls show paths relative to it */
  cwd: string;
  /** an agent's own journal: its lines are `isSidechain`; the task and the lead's messages are shown as its person's */
  agent?: boolean;
  link?: AgentLink;
  /** `queue:<n>` ids of this conversation start after this number (they stay unique across journals of one chat) */
  queueBase?: number;
  /** the session's counter of tokens (T-134): every answer's `usage` goes there */
  usage?: UsageCounter;
  /** the files a text of Claude names that are on the disk (T-206, `findFiles`); tests give their own */
  files?: (text: string, cwd: string) => ChatFile[];
  /** the files a SendUserFile call sent that are on the disk (T-221, `sentFiles` of its `files`); tests give their own */
  sent?: (paths: unknown, cwd: string) => ChatFile[];
}

/**
 * Where a rewind cuts the conversation (`Conversation.cutPoint`, T-212): the line it goes on from (null — from nothing),
 * and for a rewind to the person's message — the line that leaves first, its line and words.
 */
export interface CutPoint {
  leaf: string | null;
  /** the first line that leaves (the person's message); none — every line after the leaf */
  cut?: string;
  person?: { line: string; text: string };
}

interface Queued {
  id: string;
  content: string;
  /** a message of the person: shown while it waits */
  shown: boolean;
  /** taken into the running turn (`remove` / `absorbed_mid_turn`): its `queued_command` line comes next */
  absorbed: boolean;
  /** ends of turns seen while it waited */
  turns: number;
}

/** Entries the queue keeps; older ones are forgotten (Claude Code took them in a form the chat did not match). */
const QUEUE_MAX = 64;
/**
 * At the end of a turn Claude Code takes what waits in the queue at once; an entry no line matched after two ends of
 * turns is gone (a command run under another name, a message of another session told in another wrapper).
 */
const QUEUE_TURNS = 2;
/** Where Claude Code has Claude write the plan in plan mode: `~/.claude/plans/<three-words>.md`. */
const PLAN_FILE_RE = /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i;
/**
 * How far apart, by the times of their lines, the `dequeue` and the note of one Esc may be. Journals of 2.1.278–2.1.310
 * on this machine: 29 such Esc, all within 25 ms; the rest is room for a stalled event loop.
 */
const ESC_DEQUEUE_MS = 2_000;
/** Notes of an Esc Claude goes on from that the conversation keeps (`goesOnAfter`); older ones are forgotten. */
const GOING_ON_MAX = 64;

export class Conversation {
  /** the model of the last answer */
  model?: string;
  /** the permission mode */
  mode?: string;
  private readonly list: ChatItem[];
  private readonly byId = new Map<string, ChatItem>();
  /** item → position of the line that made it (items of earlier journals and queued messages have none) */
  private readonly posOf = new Map<string, number>();
  /** task-notification note id → `tool_use_id` of the background command/agent that produced it (T-306) */
  private readonly noteTools = new Map<string, string>();
  private ops: ChatOp[] = [];
  private pos = 0;
  /** uuid of a line → its position */
  private readonly linePos = new Map<string, number>();
  /** lines a message of the person already followed */
  private readonly personParents = new Set<string>();
  /** uuid of a line → the line before it, and whether it is a `user`/`assistant` one (the rewind's mark, T-210) */
  private readonly chain = new Map<string, { parent: string | null; talk: boolean }>();
  private last: string | null = null;
  /** position of a line → what a rewind needs of it (T-212): its uuid and parent, the answer of the model it is part of */
  private readonly lines = new Map<number, { uuid: string; parent: string | null; msg?: string; calls?: string[]; results?: boolean }>();
  /** `message.id` of an answer of the model → the positions of its lines (one line a block) */
  private readonly msgLines = new Map<string, number[]>();
  /** a call (`toolu_…`) → the position of the line with its result */
  private readonly resultPos = new Map<string, number>();
  /** call id → the time of its line (the result's time minus it is the call's `ms`) */
  private readonly callAt = new Map<string, string>();
  private readonly queue: Queued[] = [];
  private queueN: number;
  /** something happened since the last end of a turn (a turn end is written as two lines) */
  private turnOpen = false;
  /** the plan file as Claude last wrote it: ExitPlanMode called without `plan` shows it */
  private planFile: { path: string; text: string } | undefined;
  /**
   * The last `dequeue`: Claude Code took a queued item to start a turn with it (its time, ms). `turn` — the lines of that
   * turn once its first line came: the line that starts it and every line after it in its chain.
   */
  private dequeued: { at: number; turn?: Set<string> } | undefined;
  /** notes of an Esc that took a queued item into a new turn: Claude goes on after them */
  private readonly goingOn = new Set<string>();
  /**
   * The person's last message and whether Claude answered it: its text or a call — a thought is no answer, as Claude
   * Code counts it (T-079). `pos` — its line, `at` — its time (ms).
   */
  private lastPrompt: { id: string; pos: number; at: number; answered: boolean } | undefined;
  /**
   * When Claude Code last began a turn (ms, by the times of the lines): it took an item from its queue (`dequeue`), or a
   * message of the person starts one. The chat's next Esc goes at once only after such a start (T-099).
   */
  private turnBegun = 0;

  constructor(
    private readonly o: ConversationOptions,
    /** items of the journals before this one (/clear): they stay first */
    prefix: readonly ChatItem[] = [],
  ) {
    this.list = [...prefix];
    for (const it of prefix) this.byId.set(it.id, it);
    this.queueN = o.queueBase ?? 0;
  }

  /** The conversation now, oldest first. */
  items(): readonly ChatItem[] {
    return this.list;
  }

  /** The last `queue:<n>` number given: the next journal of the chat goes on from it. */
  get queueTop(): number {
    return this.queueN;
  }

  /** The changes since the last call, in order. */
  takeOps(): ChatOp[] {
    const ops = this.ops;
    this.ops = [];
    return ops;
  }

  /**
   * Whether Claude goes on after the note `id` that the person stopped it (Esc): the same Esc took a message waiting in
   * Claude Code's queue and started a turn with it — a turn that sends no UserPromptSubmit (that went on Enter).
   */
  goesOnAfter(id: string): boolean {
    return this.goingOn.has(id);
  }

  /** When Claude Code last began a turn of Claude's (ms; 0 — none seen): from its queue or by a message of the person. */
  get turnAt(): number {
    return this.turnBegun;
  }

  /** One record of the journal, in the order of the file. */
  feed(rec: Rec): void {
    if (rec.r === 'mode') {
      this.setMode(rec.mode);
      return;
    }
    if (rec.r === 'queue') {
      this.queueOp(rec);
      return;
    }
    if (rec.r === 'cut') {
      this.cut(rec);
      return;
    }
    if (rec.side && !this.o.agent) return; // older journals kept their agents' lines in the main file
    // the mode a user line started its turn in; the later of it and a `permission-mode` line, by the file, holds
    if (rec.mode) this.setMode(rec.mode);
    const pos = ++this.pos;
    if (rec.person && rec.parent) this.branch(rec.parent);
    if (rec.uuid) {
      this.linePos.set(rec.uuid, pos);
      this.last = rec.uuid;
      this.noteLine(rec, pos);
      if (!this.o.agent) this.chain.set(rec.uuid, { parent: rec.parent, talk: rec.talk === true });
    }
    const taken = rec.queued !== undefined ? this.takeQueued(rec) : undefined;
    let replace = taken?.shown ? taken.id : undefined;
    for (const ev of rec.evs) {
      if (ev.e === 'turn') {
        if (this.lastPrompt) this.lastPrompt.answered = true; // the turn ended on its own: no Esc stops it
        this.turnEnd();
        continue;
      }
      this.turnOpen = true;
      this.notePrompt(ev, rec, pos);
      if (ev.e === 'note' && ev.note === 'interrupted') this.interrupted(ev.id, rec);
      if (ev.e === 'user' && replace) {
        // the message delivered takes the place of the queued one
        this.put(userItem(ev, rec.at), pos, replace);
        replace = undefined;
        continue;
      }
      this.event(ev, rec, pos);
    }
    this.followDequeued(rec);
    if (replace) this.remove(replace); // taken in as something the chat does not show (a scheduled prompt…)
  }

  // ---------- Esc before Claude answered ----------
  //
  // Esc while Claude has neither said a word nor called a tool (it only thinks): at the end of the stopped turn Claude
  // Code takes the person's last message out of the conversation and puts its text back into its input
  // (`auto_restore_cancel`, read in 2.1.310) — when its input is empty and its queue holds nothing. The journal writes
  // nothing of it (not even the note of the Esc), and no hook comes: the next message just starts from the line before.

  /** What an event says of the person's last message: a new one, or Claude's answer to it. */
  private notePrompt(ev: Exclude<Ev, { e: 'turn' }>, rec: MessageRec, pos: number): void {
    if (this.o.agent) return;
    // a message in a line of tool results (older journals) is no prompt Claude Code would put back
    if (ev.e === 'user' && rec.person && !rec.midTurn && !ev.command && !rec.evs.some((e) => e.e === 'result')) {
      const at = Date.parse(rec.at);
      this.lastPrompt = { id: ev.id, pos, at, answered: false };
      if (at > this.turnBegun) this.turnBegun = at;
      return;
    }
    const p = this.lastPrompt;
    if (!p || p.answered) return;
    // the model of a thought, a thought, the note of the Esc itself answer nothing; anything else — Claude Code keeps
    // the message (a command, a message taken mid-turn, a notification, an error: none of these is restored)
    if (ev.e === 'model' || ev.e === 'usage' || (ev.e === 'text' && ev.thought) || (ev.e === 'note' && ev.note === 'interrupted')) return;
    p.answered = true;
  }

  /**
   * The board sent Esc at `escAt` (ms), and the journal has been read since: the person's last message, if Claude had
   * not answered it by then, went back into Claude Code's input. It goes from the conversation with what followed it (a
   * thought, the note of the Esc), its `del` marked `back`; the message is returned. Nothing when the message came after
   * the Esc, Claude answered it, or the queue holds a message (Claude Code then keeps it and starts the next turn).
   */
  takeBack(escAt: number): ChatUserItem | undefined {
    const p = this.lastPrompt;
    if (!p || p.answered || !(p.at <= escAt) || this.queue.some((q) => !q.absorbed)) return undefined;
    const item = this.byId.get(p.id);
    if (item?.kind !== 'user' || item.queued) return undefined;
    this.lastPrompt = undefined;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const it = this.list[i];
      const at = this.posOf.get(it.id);
      if (it === item) this.removeAt(i, true);
      else if (at !== undefined && at > p.pos) this.removeAt(i);
    }
    return item;
  }

  // ---------- the rewind (T-078, T-212) ----------
  //
  // A rewind is kept in the journal as a `last-prompt` line naming the line the conversation goes on from (parse.ts,
  // `CutRec`): Claude Code started with `--resume` after it loads the chain up to that line and nothing after it. The
  // chat drops the same — every item of a line after that one — when it reads the line, live or anew.

  /** What a rewind needs of a line: where it is, and the answer of the model and the calls it is part of. */
  private noteLine(rec: MessageRec, pos: number): void {
    const calls = rec.evs.flatMap((e) => (e.e === 'call' ? [e.id] : []));
    const results = rec.evs.some((e) => e.e === 'result');
    this.lines.set(pos, { uuid: rec.uuid, parent: rec.parent, ...(rec.msg && { msg: rec.msg }), ...(calls.length && { calls }), ...(results && { results }) });
    if (rec.msg) {
      const at = this.msgLines.get(rec.msg);
      if (at) at.push(pos);
      else this.msgLines.set(rec.msg, [pos]);
    }
    for (const e of rec.evs) if (e.e === 'result' && !this.resultPos.has(e.call)) this.resultPos.set(e.call, pos);
  }

  /**
   * The last line of the step of Claude's at line `pos`: an answer of the model is written a block a line (a thought, a
   * text, a call — one `message.id`), and its calls' results follow it. A cut inside a step would leave a call without
   * its result — Claude Code itself then keeps the whole step (2.1.319, checked live) — so it goes after the step.
   */
  private stepEnd(pos: number): number {
    const msg = this.lines.get(pos)?.msg;
    if (!msg) return pos;
    let end = pos;
    for (const p of this.msgLines.get(msg) ?? []) {
      end = Math.max(end, p);
      for (const call of this.lines.get(p)?.calls ?? []) end = Math.max(end, this.resultPos.get(call) ?? end);
    }
    return end;
  }

  /**
   * Where the conversation is cut for a rewind to item `id` (T-212). The person's message goes with all after it (`cut`
   * — its line), the conversation goes on from the nearest `user`/`assistant` line before it (`keptBefore`; `person` —
   * its line and words: the words go back into the field, the line names the files' state Claude Code can bring back).
   * An item of Claude's (a text, a call, a question, a plan) stays with its step (`stepEnd`), all after it goes.
   * undefined — not a place to cut: no such item, one of the journal before /clear or still queued, a message inside a
   * line of tool results, a cut that would split a step.
   */
  cutPoint(id: string): CutPoint | undefined {
    const item = this.byId.get(id);
    const pos = this.posOf.get(id);
    if (!item || pos === undefined || isQueued(item)) return undefined;
    const line = this.lines.get(pos);
    if (!line) return undefined;
    if (item.kind !== 'user') return { leaf: this.lines.get(this.stepEnd(pos))?.uuid ?? line.uuid };
    // a message typed mid-turn into a line of results (older journals): no line of its own to cut before
    if (item.id !== line.uuid || line.results) return undefined;
    const person = { line: line.uuid, text: item.text };
    const leaf = this.keptBefore(line.uuid);
    if (leaf === undefined) return undefined;
    const at = leaf === null ? undefined : this.linePos.get(leaf);
    if (at === undefined) return { leaf, cut: line.uuid, person };
    // a leaf in the middle of a step: its end before the message — the conversation goes on after it; after the message
    // (one taken in mid-turn, between a call and its result) — no cut that keeps the call and drops the message
    const end = this.stepEnd(at);
    if (end === at) return { leaf, cut: line.uuid, person };
    return end < pos ? { leaf: this.lines.get(end)?.uuid ?? leaf, cut: line.uuid, person } : undefined;
  }

  /**
   * What Claude Code goes on from after a rewind to before the line `id` (T-210): the nearest `user`/`assistant` line
   * before it — the `leafUuid` of the rewind's mark (Claude Code's own `-p` rewind names the same). null — nothing
   * before it (the first message); undefined — no such line read. A line before it the chat did not read is named as is:
   * Claude Code walks up from it itself.
   */
  keptBefore(id: string): string | null | undefined {
    const line = this.chain.get(id);
    if (!line) return undefined;
    const seen = new Set<string>();
    for (let p = line.parent; p; ) {
      const row = this.chain.get(p);
      if (!row || row.talk) return p;
      if (seen.has(p)) return p; // a loop of parents: no further
      seen.add(p);
      p = row.parent;
    }
    return null;
  }

  /**
   * A rewind kept in the journal (parse.ts `CutRec`): with `cut` — that line and every item of a line from it on leave
   * the chat (by place: a conversation read anew drops them as Claude Code's `--resume` does); without it — every item
   * of a line after `leaf` (null — every item of this journal). A line this journal has not shown (another file's,
   * before /clear) — nothing is known to drop.
   */
  private cut(rec: CutRec): void {
    if (this.o.agent) return;
    // a cut named decides alone: one this journal has not shown (before /clear) drops nothing, whatever the leaf
    const from = rec.cut !== undefined ? this.linePos.get(rec.cut) : undefined;
    if (rec.cut !== undefined && from === undefined) return;
    const after = from !== undefined ? from - 1 : rec.leaf === null ? 0 : rec.leaf !== undefined ? this.linePos.get(rec.leaf) : undefined;
    if (after === undefined) return;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.posOf.get(this.list[i].id);
      if (p !== undefined && p > after) this.removeAt(i);
    }
    // the next line goes on from the leaf: a message of the person after it is no branch of its own
    if (rec.leaf !== undefined) this.last = rec.leaf;
    if (this.lastPrompt && !this.byId.has(this.lastPrompt.id)) this.lastPrompt = undefined;
  }

  // ---------- Esc while a message waits in the queue ----------
  //
  // Esc stops the turn, and Claude Code at once takes what waits in its queue and starts a turn with it. The journal
  // writes the `dequeue` first, then the note that the person stopped Claude, then the new turn's message pointing at
  // that note; in a race the message comes before the note, beside the stopped turn's lines (2.1.296, 2.1.299: 3 of the
  // 29). Such a note ends the turn before: Claude goes on. A note whose chain holds the new turn's message is another Esc
  // — of the new turn.

  /** The note `id` that the person stopped Claude, in line `rec`: Claude goes on when the same Esc took a queued item. */
  private interrupted(id: string, rec: MessageRec): void {
    const d = this.dequeued;
    this.dequeued = undefined; // one Esc takes one dequeue
    const at = Date.parse(rec.at);
    if (!d || !Number.isFinite(at) || Math.abs(at - d.at) > ESC_DEQUEUE_MS) return;
    if (d.turn && rec.parent && d.turn.has(rec.parent)) return;
    this.goingOn.add(id);
    if (this.goingOn.size > GOING_ON_MAX) this.goingOn.delete(this.goingOn.values().next().value!);
  }

  /** A line after a `dequeue`: the first line of a turn starts its chain, a line pointing into the chain joins it. */
  private followDequeued(rec: MessageRec): void {
    const d = this.dequeued;
    if (!d) return;
    const at = Date.parse(rec.at);
    if (Number.isFinite(at) && at - d.at > ESC_DEQUEUE_MS) {
      this.dequeued = undefined;
      return;
    }
    if (d.turn) {
      if (rec.uuid && rec.parent && d.turn.has(rec.parent)) d.turn.add(rec.uuid);
      return;
    }
    if (rec.midTurn || !rec.evs.some((e) => e.e === 'user' || e.e === 'task' || e.e === 'peer')) return;
    // a line the chain cannot be followed from: no Esc is told apart from it — none goes on
    if (rec.uuid) d.turn = new Set([rec.uuid]);
    else this.dequeued = undefined;
  }

  private setMode(mode: string): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.ops.push({ op: 'meta', mode });
  }

  /** A line the journal does not write: `clear` between two journals of the chat. */
  note(id: string, note: ChatNoteKind, text: string, at: string): void {
    this.put({ kind: 'note', id, at, note, text });
  }

  /**
   * The agents' side knows the agent of an Agent call and its state: the call's row follows the agent (and takes its
   * type when the call named none — a teammate's).
   */
  agentState(toolUseId: string, agentId: string, state: ChatAgentState, type = ''): void {
    const item = this.byId.get(toolUseId);
    if (item?.kind !== 'agent') return;
    const status: ChatToolStatus = state === 'running' ? 'running' : state === 'done' ? 'ok' : 'error';
    const t = item.type || type;
    if (item.status === status && item.agent === agentId && item.type === t) return;
    this.put({ ...item, status, agent: agentId, type: t });
  }

  // ---------- events ----------

  private event(ev: Exclude<Ev, { e: 'turn' }>, rec: MessageRec, pos: number): void {
    const at = rec.at;
    switch (ev.e) {
      case 'user':
        this.put(userItem(ev, at), pos);
        return;
      case 'text': {
        // the files the answer names (T-206): the session's own words only — an agent's are its lead's to pass on
        const files = this.o.agent ? [] : (this.o.files ?? findFiles)(ev.text, this.o.cwd);
        this.put({ kind: 'text', id: ev.id, at, text: ev.text, ...(files.length > 0 && { files }) }, pos);
        return;
      }
      case 'note':
        this.put({ kind: 'note', id: ev.id, at, note: ev.note, text: ev.text }, pos);
        return;
      case 'call':
        this.call(ev, at, pos);
        return;
      case 'result':
        this.result(ev, at);
        return;
      case 'task':
        this.task(ev.id, ev.task, at, pos);
        return;
      case 'peer':
        this.peer(ev.id, ev.peer, at, pos);
        return;
      case 'model':
        if (ev.model !== this.model) {
          this.model = ev.model;
          this.ops.push({ op: 'meta', model: ev.model });
        }
        return;
      case 'usage':
        this.o.usage?.add(ev.msg, ev.model, ev.tokens);
    }
  }

  private call(ev: Extract<Ev, { e: 'call' }>, at: string, pos: number): void {
    this.callAt.set(ev.id, at);
    const input = ev.input;
    if (ev.name === 'Agent' || (ev.name === 'Task' && typeof input.prompt === 'string')) {
      const item: ChatAgentItem = {
        kind: 'agent',
        id: ev.id,
        at,
        description: str(input.description),
        type: str(input.subagent_type),
        // Claude may write the flag as a string; Claude Code takes `"true"` (seen live on 2.1.330)
        background: input.run_in_background === true || input.run_in_background === 'true',
        status: 'running',
      };
      this.o.link?.called(ev.id, { description: item.description, type: item.type, background: item.background, at });
      this.put(item, pos);
      return;
    }
    if (ev.name === 'AskUserQuestion') {
      this.put({ kind: 'question', id: ev.id, at, questions: questionsOf(input) }, pos);
      return;
    }
    if (ev.name === 'ExitPlanMode') {
      // the plan may stay in its file (`{}` as the input): then — the file as Claude wrote it
      const file = str(input.planFilePath);
      const plan = str(input.plan) || (this.planFile && (!file || samePath(file, this.planFile.path)) ? this.planFile.text : '');
      this.put({ kind: 'plan', id: ev.id, at, plan }, pos);
      return;
    }
    this.notePlanFile(ev.name, input);
    const tool: ChatToolItem = { kind: 'tool', id: ev.id, at, name: ev.name, title: toolTitle(ev.name, input, this.o.cwd), status: 'running' };
    // the files Claude sent the person (T-221): buttons under the row, as under a text; an agent's — its lead's to pass on
    if (ev.name === 'SendUserFile' && !this.o.agent) {
      const files = (this.o.sent ?? sentFiles)(input.files, this.o.cwd);
      if (files.length > 0) tool.files = files;
    }
    this.put({ ...tool, ...toolDetail(ev.name, input, this.o.cwd) }, pos);
  }

  /** Claude writes its plan into `~/.claude/plans/<name>.md` before ExitPlanMode: kept as it writes and edits it. */
  private notePlanFile(name: string, input: Record<string, unknown>): void {
    const file = str(input.file_path);
    if (!PLAN_FILE_RE.test(file)) return;
    if (name === 'Write') this.planFile = { path: file, text: str(input.content) };
    else if (this.planFile && samePath(file, this.planFile.path) && (name === 'Edit' || name === 'MultiEdit')) {
      const edits = name === 'Edit' ? [input] : Array.isArray(input.edits) ? (input.edits as Array<Record<string, unknown>>) : [];
      for (const e of edits) {
        const from = str(e.old_string);
        if (!from) continue;
        const to = str(e.new_string);
        this.planFile.text = e.replace_all === true ? this.planFile.text.split(from).join(to) : this.planFile.text.replace(from, () => to);
      }
    }
  }

  private result(ev: ResultEv, at: string): void {
    const item = this.byId.get(ev.call);
    if (!item) return; // a call of a dropped branch
    switch (item.kind) {
      case 'tool': {
        const t: ChatToolItem = { ...item, status: ev.error ? 'error' : 'ok' };
        if (ev.error && t.files) delete t.files;
        if (ev.text) t.result = ev.text;
        const ms = this.msSince(ev.call, at);
        if (ms !== undefined) t.ms = ms;
        this.put(t);
        return;
      }
      case 'agent': {
        const a: ChatAgentItem = { ...item };
        const ans = ev.agent;
        if (ans?.id) a.agent = ans.id;
        if (ev.error) a.status = 'error';
        else if (ans?.status === 'async_launched' || ans?.status === 'teammate_spawned') a.background = true; // it works on
        else a.status = 'ok';
        this.o.link?.answered(ev.call, ans, ev.error, at);
        this.put(a);
        return;
      }
      case 'question': {
        const q: ChatQuestionItem = { ...item };
        if (ev.error) q.declined = true; // Esc in the terminal: no answers, and none will come
        else q.answers = ev.answers ?? answersFromText(ev.text, item.questions.map((x) => x.question)) ?? {};
        this.put(q);
        return;
      }
      case 'plan': {
        const p: ChatPlanItem = { ...item };
        if (ev.error) {
          p.outcome = 'rejected';
          const feedback = ev.feedback ?? feedbackOf(ev.text);
          if (feedback) p.feedback = feedback;
        } else {
          p.outcome = 'approved';
          p.plan = ev.plan || p.plan || planFromResult(ev.text);
        }
        this.put(p);
        return;
      }
      default:
    }
  }

  private task(id: string, n: TaskNote, at: string, pos: number): void {
    const known = this.o.link?.notified(n, at);
    const item = n.toolUseId ? this.byId.get(n.toolUseId) : undefined;
    const agentItem = item?.kind === 'agent' ? item : undefined;
    const state = stateOf(n.status);
    // stopped while its own background work goes on (2.1.330): it works on, the same task id notifies again
    const waits = state === 'done' && n.interim === true;
    if (agentItem && state) {
      this.put({ ...agentItem, status: waits ? 'running' : state === 'done' ? 'ok' : 'error', agent: agentItem.agent ?? n.taskId });
    }
    const agentName = known?.description ?? agentItem?.description ?? /^Agent "(.*)" /.exec(n.summary ?? '')?.[1];
    const name = agentName !== undefined ? `Агент «${shorten(agentName, 80)}»` : '';
    const text = name && state ? (waits ? `${name} ждёт свою фоновую работу` : `${name} ${CHAT_AGENT_STATE_LABEL[state]}`) : taskText(n);
    if (text) {
      if (n.toolUseId) this.noteTools.set(id, n.toolUseId);
      this.put({ kind: 'note', id, at, note: 'info', text }, pos);
    }
  }

  /** `tool_use_id` associated with task-notification note `noteId`, if any (T-306). */
  noteToolUse(noteId: string): string | undefined {
    return this.noteTools.get(noteId);
  }

  private peer(id: string, p: PeerNote, at: string, pos: number): void {
    this.o.link?.peer(p, at);
    if (!p.text) return; // an idle notice without an answer
    if (this.o.agent) this.put({ kind: 'user', id, at, text: p.body ?? p.text }, pos);
    else {
      const who = p.from || 'агента';
      const text = p.idle ? `Агент ${who} ${CHAT_AGENT_STATE_LABEL.done}: ${p.text}` : `Сообщение от ${who}: ${p.text}`;
      this.put({ kind: 'note', id, at, note: 'info', text }, pos);
    }
  }

  private msSince(call: string, at: string): number | undefined {
    const from = Date.parse(this.callAt.get(call) ?? '');
    const to = Date.parse(at);
    return Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : undefined;
  }

  // ---------- branches ----------

  /** A message of the person after `parent`: when `parent` already had one, what came after it was left. */
  private branch(parent: string): void {
    const at = this.linePos.get(parent);
    const again = this.personParents.has(parent);
    this.personParents.add(parent);
    if (at === undefined || parent === this.last || !again) return;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.posOf.get(this.list[i].id);
      if (p !== undefined && p > at) this.removeAt(i);
    }
  }

  // ---------- the queue ----------

  private queueOp(rec: QueueRec): void {
    if (rec.op === 'enqueue') {
      const content = rec.content ?? '';
      const q: Queued = { id: `queue:${++this.queueN}`, content, shown: !this.o.agent && queuedByPerson(content), absorbed: false, turns: 0 };
      this.queue.push(q);
      if (this.queue.length > QUEUE_MAX) this.dropQueued(this.queue[0]);
      if (q.shown) this.put({ kind: 'user', id: q.id, at: rec.at, ...queuedMessage(content), queued: true });
      return;
    }
    if (rec.op === 'remove' || rec.op === 'popAll' || rec.op === 'popOne') {
      const q = this.queue.find((x) => x.content === rec.content && !x.absorbed) ?? this.queue.find((x) => x.content === rec.content);
      if (!q) return;
      if (rec.op === 'remove' && rec.reason === 'absorbed_mid_turn') q.absorbed = true; // its line comes next
      else this.dropQueued(q); // back into the input line (↑, Esc), or handed to an agent
      return;
    }
    // dequeue: taken to start a turn — the line it starts is matched by its text. A slash command starts no turn of
    // Claude's that the hooks miss: Claude Code's own command starts none, a skill's turn sends UserPromptSubmit.
    if (rec.op === 'dequeue') {
      const at = Date.parse(rec.at);
      const next = this.queue.find((x) => !x.absorbed);
      this.dequeued = Number.isFinite(at) && !next?.content.trimStart().startsWith('/') ? { at } : undefined;
      if (this.dequeued && at > this.turnBegun) this.turnBegun = at;
    }
  }

  /** The queue entry a line takes in, if any: by the text Claude Code queued. */
  private takeQueued(rec: MessageRec): Queued | undefined {
    const text = rec.queued;
    let q = rec.midTurn ? this.queue.find((x) => x.absorbed && x.content === text) : undefined;
    q ??= this.queue.find((x) => x.content === text);
    // a message of the person taken mid-turn in a form its queued text does not match: the oldest one Claude Code said
    // it took in (`absorbed_mid_turn`) — else it would stay «ждёт в очереди» under Claude's answer to it (T-083)
    if (!q && rec.midTurn && rec.person) q = this.queue.find((x) => x.absorbed && x.shown);
    // a slash command comes back as Claude Code ran it (`/mod` typed, `/model` run): the oldest command waiting
    if (!q && rec.evs.some((e) => e.e === 'user' && e.command && e.text.startsWith('/'))) q = this.queue.find((x) => x.shown && x.content.trimStart().startsWith('/'));
    if (!q) return undefined;
    this.queue.splice(this.queue.indexOf(q), 1);
    return q;
  }

  private dropQueued(q: Queued): void {
    const i = this.queue.indexOf(q);
    if (i >= 0) this.queue.splice(i, 1);
    if (q.shown) this.remove(q.id);
  }

  private turnEnd(): void {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    for (const q of [...this.queue]) if (++q.turns >= QUEUE_TURNS) this.dropQueued(q);
  }

  // ---------- the list ----------

  /**
   * A new item goes last, a known id is changed in its place; `replace` — the item takes the place of another. Queued
   * messages stay last: an item added while they wait goes before them (they are moved after it).
   */
  private put(item: ChatItem, pos?: number, replace?: string): void {
    const old = this.byId.get(item.id);
    const target = replace !== undefined && !old ? this.byId.get(replace) : undefined;
    if (old) {
      this.list[this.list.lastIndexOf(old)] = item;
      this.ops.push({ op: 'put', item });
    } else if (target) {
      this.list[this.list.lastIndexOf(target)] = item;
      this.byId.delete(target.id);
      this.posOf.delete(target.id);
      this.ops.push({ op: 'put', item, replace: target.id });
    } else {
      this.list.push(item);
      this.ops.push({ op: 'put', item });
    }
    this.byId.set(item.id, item);
    if (pos !== undefined && !old) this.posOf.set(item.id, pos);
    if (!old && !target && !isQueued(item)) this.queueLast();
  }

  /** Queued messages after the item just added: each is taken out and put back last. */
  private queueLast(): void {
    for (const q of this.queue) {
      const it = q.shown ? this.byId.get(q.id) : undefined;
      if (!it) continue;
      this.list.splice(this.list.lastIndexOf(it), 1);
      this.list.push(it);
      this.ops.push({ op: 'del', id: it.id }, { op: 'put', item: it });
    }
  }

  private remove(id: string): void {
    const it = this.byId.get(id);
    if (it) this.removeAt(this.list.lastIndexOf(it));
  }

  /** `back` — the person's message went back into Claude Code's input (`takeBack`). */
  private removeAt(i: number, back = false): void {
    const [it] = this.list.splice(i, 1);
    if (!it) return;
    this.byId.delete(it.id);
    this.posOf.delete(it.id);
    this.noteTools.delete(it.id);
    this.ops.push(back ? { op: 'del', id: it.id, back: true } : { op: 'del', id: it.id });
  }
}

function userItem(ev: UserEv, at: string): ChatUserItem {
  const item: ChatUserItem = { kind: 'user', id: ev.id, at, text: ev.text };
  if (ev.command) item.command = true;
  if (ev.images) item.images = ev.images;
  if (ev.files?.length) item.files = ev.files;
  return item;
}

function isQueued(item: ChatItem): boolean {
  return item.kind === 'user' && item.queued === true;
}

/** A task-notification's status → the agent's state; undefined — no end (a monitor's event). */
function stateOf(status: string | undefined): ChatAgentState | undefined {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'failed';
  if (status === 'killed' || status === 'stopped') return 'stopped';
  return undefined;
}

/** A notification of background work that is not an agent: a command, a monitor — in Russian; unknown — as written. */
function taskText(n: TaskNote): string {
  const s = n.summary ?? '';
  let m: RegExpExecArray | null;
  if ((m = /^Background command "(.*)" completed \(exit code (\d+)/.exec(s))) return `Фоновая команда «${shorten(m[1], 80)}»: код выхода ${m[2]}`;
  if ((m = /^Background command "(.*)" failed with exit code (\d+)/.exec(s))) return `Фоновая команда «${shorten(m[1], 80)}» упала: код выхода ${m[2]}`;
  if ((m = /^Background command "(.*)" was stopped/.exec(s))) return `Фоновая команда «${shorten(m[1], 80)}» остановлена`;
  if ((m = /^Monitor event: "(.*)"/.exec(s))) return `Наблюдение «${shorten(m[1], 80)}»${n.event ? `: ${shorten(n.event, 300)}` : ''}`;
  if ((m = /^Monitor "(.*)" stream ended/.exec(s))) return `Наблюдение «${shorten(m[1], 80)}» закончилось`;
  return s ? shorten(s, 300) : '';
}

/**
 * The person's words when the plan was sent back (forms seen live on 2.1.310, fixtures/chat/live): in the terminal —
 * `…To tell you how to proceed, the user said:\n<words>`; by the PreToolUse hook — `PreToolUse:ExitPlanMode hook
 * error: <words>`; by the PermissionRequest hook — the words alone. None — sent back without words.
 */
function feedbackOf(text: string): string | undefined {
  const said = /the user said:\s*([\s\S]+)$/.exec(text);
  if (said) return said[1].trim() || undefined;
  if (text.startsWith("The user doesn't want to proceed")) return undefined;
  const reason = text
    .replace(/^Error:\s*/, '')
    .replace(/^PreToolUse:\S+ hook error:\s*/, '')
    .trim();
  return reason && !reason.startsWith('Hook PreToolUse:') ? reason : undefined;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Two paths of one file as Claude writes them (`C:\…` or `C:/…`, any case on Windows). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  return norm(a) === norm(b);
}
