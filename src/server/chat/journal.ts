/**
 * The journal side of a session's chat (T-053, `JournalChat` of types.ts): Claude Code's journal of the session and the
 * journals of its agents, read as they are written, → the conversation (`ChatItem`s), the agents (`ChatAgent`s) and
 * every change of them as `ChatOp`s.
 *
 * The journal is read from where it was left every `pollMs` (a `stat`, then the new bytes in chunks — no read blocks
 * the event loop for long). No file yet — `wait`; the file gone — `none`; another file at the path, the file cut or
 * rewritten under what was read — the conversation is read anew and `onReset` tells the hub to send a snapshot.
 * /clear goes on in another journal (`switchFile`): a `clear` note, then the new file's conversation after the old one.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChatAgent, ChatItem, ChatJournalState, ChatOp, ChatUsage, ChatUserItem } from '../../shared/api.js';
import { Conversation, type CutPoint } from './conversation.js';
import { extractUserImage, parseLine, wantLine } from './parse.js';
import { Agents } from './subagents.js';
import { UsageCounter } from './usage.js';
import { MAX_LINE_BYTES, TailFile, type LineLoc } from './tail.js';
import type { AgentCall, CreateJournalChat, JournalChat, JournalChatOptions, UserImageBytes } from './types.js';

export const DEFAULT_POLL_MS = 300;
/**
 * How long after an Esc the journal is looked at to learn what Claude Code did with the message (T-079): the note of
 * an Esc mid-answer comes within ~25 ms (2.1.278–2.1.310 on this machine), one poll reads it; an Esc before the answer
 * leaves nothing in the journal. 400 ms, not 1 s (T-106): the message stopped before Claude answered comes back into the
 * chat's field that much sooner — still 16 times the note's time; the chat's Esc has the journal read every 50 ms till
 * then (App `escStopped`), so the look comes at this time, not at the next poll.
 */
export const ESC_SETTLE_MS = 400;

/** `<folder>/<id>.jsonl` → `<folder>/<id>/subagents`: where Claude Code keeps the session's agents. */
export function agentsDir(journal: string): string {
  return path.join(path.dirname(journal), path.basename(journal, '.jsonl'), 'subagents');
}

export const createJournalChat: CreateJournalChat = (o) => new SessionJournal(o);

class SessionJournal implements JournalChat {
  private current: string;
  private conv: Conversation;
  private tail: TailFile;
  private readonly agentList: Agents;
  /** the tokens of the session (T-134): its journals and its agents' — one count across /clear and reads anew */
  private readonly counter = new UsageCounter();
  private usageSent = 0;
  /** items of the journals before this one (/clear): a conversation read anew starts after them */
  private prefix: readonly ChatItem[] = [];
  /** task-notification note → tool_use_id preserved across `/clear` switches (T-306) */
  private readonly prefixNoteTools = new Map<string, string>();
  /** user item id → exact journal file span holding its embedded base64 images (T-329) */
  private readonly imageLocs = new Map<string, LineLoc & { file: string }>();
  private queueBase = 0;
  private state: ChatJournalState = 'wait';
  private pending: ChatOp[] = [];
  private begun: Promise<void> | undefined;
  /** start() has read what the journal held: changes go to onOps from now on */
  private live = false;
  private stopped = false;
  private busy = false;
  private switchTo: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** the look at the journal running now */
  private ticking: Promise<void> | undefined;
  private readonly pollMs: number;
  private readonly escSettleMs: number;
  /** the board's last Esc not yet settled (ms) */
  private escAt: number | undefined;

  constructor(private readonly o: JournalChatOptions) {
    this.current = o.file;
    this.pollMs = o.pollMs ?? DEFAULT_POLL_MS;
    this.escSettleMs = o.escSettleMs ?? ESC_SETTLE_MS;
    this.agentList = new Agents({ cwd: o.cwd, log: o.log, usage: this.counter });
    this.agentList.setDir(agentsDir(o.file));
    this.conv = this.conversation();
    this.tail = this.follow(o.file);
  }

  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.begun ??= this.begin();
    return this.begun;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  items(): readonly ChatItem[] {
    return this.conv.items();
  }

  agents(): readonly ChatAgent[] {
    return this.agentList.list();
  }

  journal(): ChatJournalState {
    return this.state;
  }

  model(): string | undefined {
    return this.conv.model;
  }

  mode(): string | undefined {
    return this.conv.mode;
  }

  usage(): ChatUsage | undefined {
    const u = this.counter.totals();
    return Object.keys(u).length ? u : undefined;
  }

  file(): string {
    return this.current;
  }

  switchFile(file: string): void {
    if (this.stopped || path.resolve(file) === path.resolve(this.current)) return;
    this.current = file;
    this.switchTo = file;
    if (!this.busy) this.applySwitch(); // during a read — after it, the lines of the old file go to the old conversation
  }

  agentItems(id: string): Promise<ChatItem[] | null> {
    return this.agentList.items(id);
  }

  agentCalls(id: string): readonly AgentCall[] {
    return this.agentList.callsOf(id);
  }

  goesOnAfter(noteId: string): boolean {
    return this.conv.goesOnAfter(noteId);
  }

  noteToolUse(noteId: string): string | undefined {
    return this.conv.noteToolUse(noteId) ?? this.prefixNoteTools.get(noteId);
  }

  turnAt(): number {
    return this.conv.turnAt;
  }

  readNow(): Promise<void> {
    if (this.stopped || !this.live) return Promise.resolve();
    if (this.ticking) return this.ticking;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return this.runTick();
  }

  escaped(at: number): void {
    if (!this.stopped && this.live) this.escAt = at;
  }

  cutPoint(id: string): CutPoint | undefined {
    return this.stopped || !this.live || this.switchTo !== undefined ? undefined : this.conv.cutPoint(id);
  }

  async userImage(itemId: string, index: number): Promise<UserImageBytes | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    if (!this.conv.items().some((it) => it.kind === 'user' && it.id === itemId && (it.images ?? 0) > index)) return null;
    const loc = this.imageLocs.get(itemId);
    if (!loc || loc.length <= 0 || loc.length > MAX_LINE_BYTES) return null;
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(loc.file, 'r');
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
      return extractUserImage(buf.toString('utf8'), index);
    } catch {
      return null;
    } finally {
      await fh.close().catch(() => {});
    }
  }

  // ---------- reading ----------

  private async begin(): Promise<void> {
    this.busy = true;
    try {
      await this.pass();
    } catch (e) {
      this.o.log?.(`чат: журнал ${this.current}: ${(e as Error).message ?? e}`);
    } finally {
      this.busy = false;
    }
    this.pending = []; // what start() read is the snapshot, not changes
    this.conv.takeOps();
    this.agentList.takeOps();
    this.live = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.runTick(), this.pollMs);
    this.timer.unref?.();
  }

  /** One look at a time: a look asked while one runs (`readNow`) is that one. */
  private runTick(): Promise<void> {
    this.ticking ??= this.tick().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    if (this.stopped) return;
    this.busy = true;
    try {
      await this.pass();
    } catch (e) {
      this.o.log?.(`чат: журнал ${this.current}: ${(e as Error).message ?? e}`);
    } finally {
      this.busy = false;
    }
    const back = this.settleEsc();
    this.flush();
    if (back) this.o.onTakenBack?.(back.item, back.at);
    this.schedule();
  }

  /**
   * The board's Esc, once ESC_SETTLE_MS old and the journal read to its end since: the message Claude Code put back, if
   * any — its changes wait in `pending`.
   */
  private settleEsc(): { item: ChatUserItem; at: number } | undefined {
    const at = this.escAt;
    if (at === undefined || Date.now() - at < this.escSettleMs) return undefined;
    this.escAt = undefined;
    if (this.stopped || this.switchTo !== undefined) return undefined;
    const item = this.conv.takeBack(at);
    this.collect();
    return item && { item, at };
  }

  /** One look: a switch asked meanwhile, the journal's new lines, the agents; the changes wait in `pending`. */
  private async pass(): Promise<void> {
    if (this.switchTo) this.applySwitch();
    const stop = () => this.stopped || this.switchTo !== undefined;
    let r = await this.tail.pull(stop);
    if (r === 'reset' && !stop()) {
      await this.reread(stop);
      r = 'read';
    }
    if (r === 'missing') {
      // gone after it was read — `none`; not there yet — still `wait`
      if (this.state === 'ok') this.setState('none');
    } else if (r === 'same' && this.tail.unreadable) {
      // there, but does not read time after time
      if (this.state !== 'none') this.setState('none');
    } else if (r === 'read' || r === 'same') {
      if (this.state !== 'ok' && !stop()) this.setState('ok');
    }
    this.collect();
    await this.agentList.poll(stop);
    this.syncAgents();
    if (this.switchTo) this.applySwitch(); // asked during the read: its file is read next time
  }

  /** The journal is not the one read (replaced, cut, rewritten): the conversation is read anew from its start. */
  private async reread(stop: () => boolean): Promise<void> {
    this.o.log?.(`чат: журнал перечитан с начала: ${this.current}`);
    const { model, mode } = this.conv;
    for (const [id, loc] of this.imageLocs) if (loc.file === this.current) this.imageLocs.delete(id);
    this.conv = this.conversation();
    Object.assign(this.conv, { model, mode });
    this.tail.rewind();
    await this.tail.pull(stop);
    this.conv.takeOps(); // a new snapshot, not changes
    this.pending = this.pending.filter((op) => op.op === 'agent' || op.op === 'meta');
    for (const a of this.agentList.list()) if (a.tool_use) this.conv.agentState(a.tool_use, a.id, a.state, a.type);
    this.conv.takeOps();
    if (this.live) this.o.onReset?.();
  }

  private applySwitch(): void {
    const file = this.switchTo;
    this.switchTo = undefined;
    if (!file || file === this.tail.file) return;
    this.collect();
    const old = this.conv;
    for (const it of old.items()) {
      const tid = old.noteToolUse(it.id);
      if (tid) this.prefixNoteTools.set(it.id, tid);
    }
    this.queueBase = old.queueTop;
    const conv = new Conversation(this.convOptions(), old.items());
    Object.assign(conv, { model: old.model, mode: old.mode });
    conv.note(`clear:${path.basename(file, '.jsonl')}`, 'clear', 'Новый разговор', new Date().toISOString());
    this.prefix = [...conv.items()];
    this.conv = conv;
    this.tail = this.follow(file);
    this.agentList.setDir(agentsDir(file));
    this.collect();
    if (this.state !== 'wait') this.setState('wait');
  }

  private conversation(): Conversation {
    return new Conversation(this.convOptions(), this.prefix);
  }

  private convOptions() {
    return { cwd: this.o.cwd, link: this.agentList, queueBase: this.queueBase, usage: this.counter };
  }

  private follow(file: string): TailFile {
    return new TailFile(
      file,
      (line, loc) => {
        const rec = parseLine(line);
        if (!rec) return;
        if (rec.r === 'msg' && !rec.side) {
          for (const ev of rec.evs) {
            if (ev.e === 'user' && ev.images) this.imageLocs.set(ev.id, { file, offset: loc.offset, length: loc.length });
          }
        }
        this.conv.feed(rec);
      },
      { want: wantLine, log: this.o.log },
    );
  }

  // ---------- changes ----------

  /** The agents' states onto their calls' rows; the agents' changes into `pending`. */
  private syncAgents(): void {
    const changed = this.agentList.takeChanged();
    for (const a of changed) if (a.tool_use) this.conv.agentState(a.tool_use, a.id, a.state, a.type);
    this.collect();
    for (const agent of changed) this.pending.push({ op: 'agent', agent });
  }

  private collect(): void {
    const ops = this.conv.takeOps();
    if (ops.length) this.pending.push(...ops);
    // the tokens moved (an answer of the session or of an agent): the totals, once per look at the journal
    if (this.counter.version !== this.usageSent) {
      this.usageSent = this.counter.version;
      this.pending.push({ op: 'meta', usage: this.counter.totals() });
    }
  }

  private setState(state: ChatJournalState): void {
    this.state = state;
    this.pending.push({ op: 'meta', journal: state });
  }

  private flush(): void {
    if (!this.live || !this.pending.length || this.stopped) {
      if (!this.live) this.pending = [];
      return;
    }
    const ops = this.pending;
    this.pending = [];
    try {
      this.o.onOps(ops);
    } catch (e) {
      this.o.log?.(`чат: ошибка в обработке правок: ${(e as Error).message ?? e}`);
    }
  }
}
