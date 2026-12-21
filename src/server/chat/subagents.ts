/**
 * The agents of a session (T-053). The folder `<journal's folder>/<session id>/subagents/` holds a journal per agent
 * (`agent-<agentId>.jsonl`, its lines `isSidechain`) and its card (`agent-<agentId>.meta.json`: type, description, the
 * call `toolUseId`, the parent agent, `finished`). Each agent's journal is read from where it was left, as the
 * session's own; the session's journal adds the call, its result and the notification of the end (`AgentLink`).
 * Since 2.1.280 an agent's journal may lose its last record (anthropics/claude-code#100830): the end is taken from the
 * card and the notification, not from the journal's last line.
 *
 * Nested agents (T-130): an agent that started agents in the background and waits for them stops its turn — Claude Code
 * then writes `finished` into its card (2.1.316: on every switch from running), but tells the session of its end only
 * when none of its own agents is alive. So an agent counts as done only when the agents it started have ended too; their
 * ends come to the parent — the result of its call and the notification in the parent's journal — and are read there.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChatAgent, ChatAgentState, ChatItem, ChatOp } from '../../shared/api.js';
import { shorten, toolLabel } from '../../shared/labels.js';
import { Conversation, type AgentLink } from './conversation.js';
import { CHAT_MESSAGE_MAX, clip, cutAnswer, parseLine, toolTitle, wantLine, type AgentAnswer, type PeerNote, type TaskNote } from './parse.js';
import { TailFile } from './tail.js';
import type { UsageCounter } from './usage.js';
import type { AgentCall } from './types.js';

/** An agent that wrote on this long after its end was told was given more work (a resumed agent, a teammate woken up). */
export const RESUME_SLACK_MS = 5_000;
/** The calls of an agent kept for pairing its permissions (T-126): the latest ones — a window waits on a recent one. */
export const AGENT_CALLS_KEPT = 50;
/** Under an answer Claude Code cut when its whole text is nowhere to take from. */
export const CUT_NOTE = 'Claude Code передал только начало итога.';
/** An agent that ended and is quiet is looked at once in this many passes. */
const QUIET_PASSES = 10;
const JOURNAL_RE = /^agent-(.+)\.jsonl$/;
const META_RE = /^agent-(.+)\.meta\.json$/;

/** `agent-<id>.meta.json`, as far as the chat reads it. */
interface AgentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  parentAgentId?: string;
  finished?: boolean;
  requestShape?: string;
  /** a teammate's name (SendMessage `to`, `teammate_id`) */
  name?: string;
}

interface CallInfo {
  description: string;
  type: string;
  background: boolean;
  at: string;
}

interface End {
  state: ChatAgentState;
  at: string;
  result?: string;
  steps?: number;
  /** the agent stopped while its own background work goes on (`TaskNote.interim`): it works on, no end yet */
  interim?: true;
}

/** Who started whom (`Agents.tree`): agent → its parent; parent → the listed agents it started. */
interface Tree {
  parent: Map<string, string>;
  kids: Map<string, Agent[]>;
}

interface Agent {
  id: string;
  /** discovery order: ties of the start */
  order: number;
  file?: string;
  tail?: TailFile;
  metaFile?: string;
  meta?: AgentMeta;
  metaKey?: string;
  /** the card's time when it said `finished` */
  metaAt?: string;
  toolUseId?: string;
  /** what the agent's journal told: the time of its first and last line, calls, the last call and text */
  first?: string;
  lastAt?: string;
  steps: number;
  last?: string;
  lastText?: string;
  /** calls this agent made: a nested agent's call is found here */
  calls: Set<string>;
  /** its calls that started agents (Agent, Task): their results tell the ends of foreground ones (T-130) */
  spawned: Set<string>;
  /** its latest calls with what they do and whether their result came (`AGENT_CALLS_KEPT`), oldest first */
  recent: AgentCall[];
  /**
   * A fork's journal starts with the conversation of the agent it forked from (their times, their calls): its own work
   * starts at the call that made it. Seen — what came before is not counted.
   */
  forked?: boolean;
  answer?: End;
  notice?: End;
  /** async_launched / teammate_spawned: the call returned at once */
  async?: boolean;
  /** a teammate's name (from its call's result or its card) */
  name?: string;
  quiet: number;
  /** the view told last (JSON) */
  told?: string;
}

export interface AgentsOptions {
  /** the session's folder: titles of calls */
  cwd: string;
  log?(line: string): void;
  /** the session's counter of tokens (T-134): the agents' answers count in the session's money */
  usage?: UsageCounter;
}

export class Agents implements AgentLink {
  private dir: string | null = null;
  private readonly all = new Map<string, Agent>();
  private readonly calls = new Map<string, CallInfo>();
  /** `toolu_…` → the agent's id */
  private readonly byCall = new Map<string, string>();
  private readonly changed = new Set<string>();
  private passes = 0;

  constructor(private readonly o: AgentsOptions) {}

  /** The folder of the session's agents (null — none); agents of an earlier folder stay in the list as they were. */
  setDir(dir: string | null): void {
    this.dir = dir;
  }

  // ---------- what the session's journal tells ----------

  called(toolUseId: string, call: CallInfo): void {
    this.calls.set(toolUseId, call);
    const id = this.byCall.get(toolUseId);
    if (id) this.changed.add(id);
  }

  answered(toolUseId: string, ans: AgentAnswer | undefined, error: boolean, at: string): void {
    const id = ans?.id || this.byCall.get(toolUseId);
    if (!id) return; // failed before an agent existed (a limit, a teammate spawning a teammate)
    const a = this.agent(id);
    this.link(a, toolUseId);
    if (ans?.name) a.name = ans.name;
    if (error) this.tell(a, 'answer', { state: 'failed', at });
    else if (ans?.status === 'async_launched' || ans?.status === 'teammate_spawned') a.async = true;
    else this.tell(a, 'answer', { state: 'done', at, ...(ans?.text && { result: ans.text }), ...(ans?.steps !== undefined && { steps: ans.steps }) });
    this.changed.add(id);
  }

  notified(n: TaskNote, at: string): { description: string } | undefined {
    const id = this.all.has(n.taskId) ? n.taskId : n.toolUseId ? this.byCall.get(n.toolUseId) : undefined;
    const call = n.toolUseId ? this.calls.get(n.toolUseId) : undefined;
    if (!id && !call) return undefined; // a background command, a monitor
    const a = this.agent(id ?? n.taskId);
    if (n.toolUseId) this.link(a, n.toolUseId);
    const state = n.status === 'completed' ? 'done' : n.status === 'failed' ? 'failed' : n.status === 'killed' || n.status === 'stopped' ? 'stopped' : undefined;
    if (state) this.tell(a, 'notice', { state, at, ...(n.result && { result: n.result }), ...(n.steps !== undefined && { steps: n.steps }), ...(state === 'done' && n.interim && { interim: true as const }) });
    this.changed.add(a.id);
    return { description: this.description(a) };
  }

  /**
   * An end told of an agent: a later one takes the place of the one before, an older one does not — the same end may
   * come from two journals (the parent's and a fork's copy of its conversation) in any order.
   */
  private tell(a: Agent, key: 'answer' | 'notice', end: End): void {
    const was = a[key];
    if (was && Date.parse(was.at) > Date.parse(end.at)) return;
    a[key] = end;
  }

  peer(p: PeerNote, at: string): void {
    if (!p.idle) return;
    // a teammate's id is `a<name>-<16 hex>`; its card and its call's result name it too
    const a =
      (p.agentId && this.all.get(p.agentId)) ||
      [...this.all.values()].find((x) => !!p.from && (x.name === p.from || x.meta?.name === p.from || x.id.startsWith(`a${p.from}-`)));
    if (!a) return;
    // gone idle: its work for now is over; what it writes after — new work
    a.notice = { state: 'done', at, ...(p.body && { result: p.body }) };
    this.changed.add(a.id);
  }

  // ---------- the folder ----------

  /** Looks at the folder: new agents, changed cards, lines added to their journals. `stop` — leave early. */
  async poll(stop?: () => boolean): Promise<void> {
    this.passes++;
    const dir = this.dir;
    if (!dir) return;
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return; // no agents yet
    }
    for (const name of names) {
      const j = JOURNAL_RE.exec(name);
      if (j) {
        const a = this.agent(j[1]);
        if (!a.tail) {
          a.file = path.join(dir, name);
          a.tail = new TailFile(a.file, (line) => this.line(a, line), { want: wantLine, log: this.o.log });
        }
        continue;
      }
      const m = META_RE.exec(name);
      if (m) this.agent(m[1]).metaFile ??= path.join(dir, name);
    }
    for (const a of this.all.values()) {
      if (stop?.()) return;
      if (!(a.tail && path.dirname(a.tail.file) === dir) && !(a.metaFile && path.dirname(a.metaFile) === dir)) continue;
      // an agent that ended and is quiet is looked at seldom
      if (a.quiet >= QUIET_PASSES && this.passes % QUIET_PASSES !== 0 && this.end(a)) continue;
      // the card first: a fork's journal is counted from the call its card names
      if (a.metaFile) await this.readMeta(a, a.metaFile);
      let r = a.tail ? await a.tail.pull(stop) : 'same';
      if (r === 'reset' && a.tail) {
        this.rewind(a);
        r = await a.tail.pull(stop);
      }
      if (r === 'read') {
        a.quiet = 0;
        this.changed.add(a.id);
      } else a.quiet++;
    }
  }

  private async readMeta(a: Agent, file: string): Promise<void> {
    try {
      const st = await fsp.stat(file);
      const key = `${st.size}:${st.mtimeMs}`;
      if (key === a.metaKey) return;
      const meta: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (typeof meta !== 'object' || meta === null) return;
      a.metaKey = key;
      a.quiet = 0;
      a.meta = meta as AgentMeta;
      a.metaAt = st.mtime.toISOString();
      if (typeof a.meta.toolUseId === 'string' && a.meta.toolUseId) this.link(a, a.meta.toolUseId);
      // a fork whose journal was read before its card: read again, its own work counted from its call
      if (this.isFork(a) && !a.forked && a.tail && a.tail.offset > 0) this.rewind(a);
      this.changed.add(a.id);
    } catch {
      /* a card being written: read next time */
    }
  }

  private isFork(a: Agent): boolean {
    const m = a.meta as (AgentMeta & { isFork?: boolean }) | undefined;
    return m?.isFork === true || m?.agentType === 'fork';
  }

  private rewind(a: Agent): void {
    a.tail?.rewind();
    Object.assign(a, { steps: 0, first: undefined, lastAt: undefined, last: undefined, lastText: undefined, calls: new Set<string>(), spawned: new Set<string>(), recent: [], forked: false });
  }

  /** A line of an agent's journal: its times, calls and texts. */
  private line(a: Agent, line: string): void {
    const rec = parseLine(line);
    if (rec?.r !== 'msg') return;
    // a fork: the line with the call that made it — what came before is the conversation it was forked from
    if (!a.forked && a.toolUseId && rec.evs.some((ev) => ev.e === 'call' && ev.id === a.toolUseId)) {
      Object.assign(a, { steps: 0, first: rec.at || undefined, last: undefined, lastText: undefined, calls: new Set<string>(), spawned: new Set<string>(), recent: [], forked: true });
      a.lastAt = rec.at || a.lastAt;
      return;
    }
    if (rec.at) {
      a.first ??= rec.at;
      a.lastAt = rec.at;
    }
    // the ends of the agents it started come here (T-130); a fork's copy of the conversation before its call is not its own
    const own = !this.isFork(a) || a.forked;
    for (const ev of rec.evs) {
      if (ev.e === 'usage') {
        this.o.usage?.add(ev.msg, ev.model, ev.tokens);
        continue;
      }
      if (ev.e === 'task') {
        const n = ev.task;
        // only of an agent the folder shows: another task of its own (a command, a monitor) is no agent of the list
        if (own && (this.all.has(n.taskId) || (n.toolUseId && this.byCall.has(n.toolUseId)))) this.notified(n, rec.at);
        continue;
      }
      if (ev.e === 'result') {
        const c = a.recent.find((x) => x.id === ev.call);
        if (c) c.done = true;
        const id = ev.agent && a.spawned.has(ev.call) ? ev.agent.id || this.byCall.get(ev.call) : undefined;
        if (own && id && this.all.has(id)) this.answered(ev.call, ev.agent, ev.error, rec.at);
        continue;
      }
      if (ev.e === 'call') {
        a.steps++;
        a.calls.add(ev.id);
        if (ev.name === 'Agent' || (ev.name === 'Task' && typeof ev.input.prompt === 'string')) a.spawned.add(ev.id);
        a.recent.push({ id: ev.id, name: ev.name, input: ev.input, done: false });
        if (a.recent.length > AGENT_CALLS_KEPT) a.recent.shift();
        const title = toolTitle(ev.name, ev.input, this.o.cwd);
        a.last = title ? `${toolLabel(ev.name)} · ${title}` : toolLabel(ev.name);
      } else if (ev.e === 'text') {
        a.lastText = ev.text;
        a.last = shorten(ev.text, 120);
      }
    }
  }

  // ---------- the list ----------

  /** The agents, in the order they started. */
  list(): ChatAgent[] {
    const tree = this.tree();
    return [...this.all.values()].filter((a) => this.known(a)).sort((x, y) => this.started(x).localeCompare(this.started(y)) || x.order - y.order).map((a) => this.view(a, tree));
  }

  /** The latest calls of agent `id` read so far, oldest first (T-126); none — no such agent. */
  callsOf(id: string): readonly AgentCall[] {
    return this.all.get(id)?.recent ?? [];
  }

  /** The agents changed since the last call (`agent` ops), with their views. */
  takeChanged(): ChatAgent[] {
    const out: ChatAgent[] = [];
    const tree = this.tree();
    // an agent that ends or works again changes the state of the agents that started it (T-130)
    for (const id of [...this.changed]) {
      const seen = new Set([id]);
      for (let p = tree.parent.get(id); p && !seen.has(p); p = tree.parent.get(p)) {
        seen.add(p);
        this.changed.add(p);
      }
    }
    for (const id of this.changed) {
      const a = this.all.get(id);
      if (!a || !this.known(a)) continue;
      const v = this.view(a, tree);
      const json = JSON.stringify(v);
      if (json === a.told) continue;
      a.told = json;
      out.push(v);
    }
    this.changed.clear();
    return out;
  }

  /** `agent` ops of `takeChanged`. */
  takeOps(): ChatOp[] {
    return this.takeChanged().map((agent) => ({ op: 'agent', agent }));
  }

  /** The whole conversation of one agent, its journal read now; null — no such agent. */
  async items(id: string): Promise<ChatItem[] | null> {
    const a = this.all.get(id); // only an agent the list has: the id comes from a board
    if (!a?.file) return a ? [] : null;
    const conv = new Conversation({ cwd: this.o.cwd, agent: true });
    // a fork: its own conversation starts after the call that made it
    let own = !(this.isFork(a) && a.toolUseId);
    const tail = new TailFile(
      a.file,
      (line) => {
        const rec = parseLine(line);
        if (!rec) return;
        if (!own) {
          own = rec.r === 'msg' && rec.evs.some((ev) => ev.e === 'call' && ev.id === a.toolUseId);
          return;
        }
        conv.feed(rec);
      },
      { want: wantLine, log: this.o.log },
    );
    await tail.pull();
    return [...conv.items()];
  }

  private view(a: Agent, tree: Tree): ChatAgent {
    const call = a.toolUseId ? this.calls.get(a.toolUseId) : undefined;
    const end = this.outcome(a, tree);
    const steps = Math.max(a.steps, a.notice?.steps ?? 0, a.answer?.steps ?? 0);
    const v: ChatAgent = {
      id: a.id,
      tool_use: a.toolUseId ?? '',
      description: this.description(a),
      type: a.meta?.agentType || call?.type || '',
      state: end?.state ?? 'running',
      started: this.started(a),
      background: !!(call?.background || a.async || a.meta?.requestShape === 'background'),
      steps,
    };
    if (end) v.ended = end.at;
    if (a.last) v.last = a.last;
    const result = this.answerText(a, end);
    if (result) v.result = result;
    const parent = tree.parent.get(a.id);
    if (parent) v.parent = parent;
    return v;
  }

  /** Who started whom, for one look at the list: the parent of each agent, the listed agents each one started. */
  private tree(): Tree {
    const parent = new Map<string, string>();
    const kids = new Map<string, Agent[]>();
    for (const a of this.all.values()) {
      const p = a.meta?.parentAgentId || this.parentByCall(a);
      if (!p || p === a.id) continue;
      parent.set(a.id, p);
      if (!this.known(a)) continue; // a helper with nothing to show holds no one
      const list = kids.get(p);
      if (list) list.push(a);
      else kids.set(p, [a]);
    }
    return { parent, kids };
  }

  /**
   * How the agent ended, the agents it started counted (T-130): done while one of them (or of theirs) works — it still
   * works, it waits for them; done when they all ended, at its own end (a card's time may be later than the end it
   * tells: Claude Code writes the card again on cleaning up). A failure or a stop shows at once.
   */
  private outcome(a: Agent, tree: Tree, seen = new Set<string>()): End | undefined {
    const end = this.end(a);
    if (end?.state !== 'done') return end;
    seen.add(a.id);
    for (const kid of tree.kids.get(a.id) ?? []) {
      if (seen.has(kid.id)) continue; // a loop of parents: never in a sane folder
      if (!this.outcome(kid, tree, seen)) return undefined;
    }
    return end;
  }

  /**
   * The agent's final answer, whole (T-058): what the session got — its call's result, the notification, the idle
   * notice — or, with none, the last text of its journal. A teammate's answer Claude Code cut to its start: the last
   * text of the agent's own journal when the agent ended and that text is longer (the journal may have lost its end,
   * #100830); else the start that came, with a word that it is only the start.
   */
  private answerText(a: Agent, end: End | undefined): string | undefined {
    const told = a.answer?.result ?? a.notice?.result;
    if (told === undefined) return end && a.lastText ? clip(a.lastText, CHAT_MESSAGE_MAX) : undefined;
    const cut = cutAnswer(told);
    if (cut === null) return clip(told, CHAT_MESSAGE_MAX);
    if (end && a.lastText && a.lastText.length > cut.length) return clip(a.lastText, CHAT_MESSAGE_MAX);
    return cut ? `${cut}\n\n${CUT_NOTE}` : CUT_NOTE;
  }

  /**
   * An agent there is anything to show of: a journal, a call, a description or a type. A card alone with none of them
   * (Claude Code's own helper after a plan is approved: agent_type '', no journal) is not listed.
   */
  private known(a: Agent): boolean {
    return !!(a.file || a.toolUseId || a.meta?.agentType || this.description(a));
  }

  /**
   * How the agent ended; undefined — it works (or works again: it wrote after the end was told; or it stopped to wait
   * for its own background work — Claude Code tells it so and notifies again when the agent stops for good, 2.1.330).
   */
  private end(a: Agent): End | undefined {
    const end = a.notice ?? a.answer ?? (a.meta?.finished === true ? { state: 'done' as const, at: a.metaAt ?? a.lastAt ?? '' } : undefined);
    if (!end || end.interim) return undefined;
    const wrote = Date.parse(a.lastAt ?? '');
    const told = Date.parse(end.at);
    if (Number.isFinite(wrote) && Number.isFinite(told) && wrote > told + RESUME_SLACK_MS) return undefined;
    return end;
  }

  private description(a: Agent): string {
    return a.meta?.description || (a.toolUseId ? this.calls.get(a.toolUseId)?.description : undefined) || a.meta?.name || a.name || '';
  }

  private started(a: Agent): string {
    return a.first ?? (a.toolUseId ? this.calls.get(a.toolUseId)?.at : undefined) ?? a.metaAt ?? '';
  }

  private parentByCall(a: Agent): string | undefined {
    if (!a.toolUseId || this.calls.has(a.toolUseId)) return undefined; // called from the session itself
    for (const other of this.all.values()) if (other !== a && other.calls.has(a.toolUseId)) return other.id;
    return undefined;
  }

  private agent(id: string): Agent {
    let a = this.all.get(id);
    if (!a) {
      a = { id, order: this.all.size, steps: 0, calls: new Set(), spawned: new Set(), recent: [], quiet: 0 };
      this.all.set(id, a);
      this.changed.add(id);
    }
    return a;
  }

  private link(a: Agent, toolUseId: string): void {
    if (a.toolUseId === toolUseId) return;
    a.toolUseId = toolUseId;
    this.byCall.set(toolUseId, a.id);
    this.changed.add(a.id);
  }
}
