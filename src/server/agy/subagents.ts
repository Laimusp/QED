/**
 * The subagents of an Antigravity conversation as agy keeps them on disk (T-271).
 *
 * Why the disk: in agy 1.5.14 ACP tells nothing of a subagent past its spawn. `invoke_subagent`'s `tool_call` goes
 * `completed` within milliseconds with no content, no `session/update` of the subagent's own conversation comes, and
 * its report reaches the parent model as a system message ACP does not show — the parent only goes on talking (a turn
 * of its own) once it has it. So a chat built from ACP alone
 * showed every subagent «done» two seconds after its start, with no steps and no answer.
 *
 * What agy writes under its data folder (`<data>/brain/<conversation>/.system_generated/`, seen live on agy 1.5.14):
 * - `subagents/<child>.json` of the parent: `{conversationId, subagentDescriptor: {typeName, role}, state,
 *   spawnStepIndex}` — parallel spawns share one `spawnStepIndex`, and `state` stays `SUBAGENT_STATE_ALIVE` after the
 *   child reported (a child can be told more later), so neither tells which spawn it is or whether it works;
 * - `messages/<id>.json` of the child: the parent's task — `sender` = the parent, `sourceMetadata.tool.toolCall.id` =
 *   the ACP `toolCallId` of the spawn: the link to the chat's agent row;
 * - `messages/<id>.json` of the parent: a report of the child (its `send_message`) — `sender` = the child, `content`,
 *   `timestamp`, `sourceMetadata.tool.stepIndex` = the child's step that sent it;
 * - `logs/transcript.jsonl` of the child: its steps, append-only (a step's `status` is never rewritten) — `USER_INPUT`,
 *   `SYSTEM_MESSAGE` (the parent's task, the end of a background task of its own: «sender=<child>/task-N»),
 *   `PLANNER_RESPONSE` (`content`, `thinking`, `tool_calls: [{name, args}]` with every argument JSON-encoded;
 *   `status: CANCELED` cancels the turn and emits no `GENERIC` results for its calls), `ERROR_MESSAGE` (`status: DONE`,
 *   `error: "API error (attempt N): ..."` — transient retries until exhausted) and `GENERIC` — the result of a call,
 *   one per call in order (`status: RUNNING` — the call went to the background: «task id: <child>/task-N»;
 *   `status: ERROR` — that single tool call failed, the subagent keeps working).
 *
 * The state of a child: it works until it reports to the parent; a report with no call of the child after it — done
 * (a call after it: it works again). A child that never reports fails on a failed/canceled `PLANNER_RESPONSE` or after
 * being quiet for `idleMs` on an `ERROR_MESSAGE` (with nothing open), and is done once quiet for `idleMs` after a
 * `PLANNER_RESPONSE` that calls nothing, with no background task or subagent of its own still open.
 * Pure of the chat: what the files say → `AgyChild`s; the chat and the session decide what that means for them.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ChatItem, ChatToolItem } from '../../shared/api.js';
import { shorten, toolLabel } from '../../shared/labels.js';
import { CHAT_MESSAGE_MAX, TITLE_MAX, clip } from '../chat/parse.js';
import { isObj, mapCall, num, str, stripStepOutputPrefixes, type AgyCall } from './items.js';

type Obj = Record<string, unknown>;

/** A child quiet this long after a step that calls nothing, with nothing of its own open, has ended without a report. */
export const CHILD_IDLE_MS = 120_000;
/** A spawn with no child on disk this long after it: agy keeps them elsewhere now — the spawn's call tells its end. */
export const CHILD_LINK_MS = 60_000;

const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 2_000;

export type AgyChildState = 'running' | 'done' | 'failed';

/** One subagent of a conversation as its files tell it now. */
export interface AgyChild {
  /** agy's conversation of the child */
  conversation: string;
  /** the ACP `toolCallId` of its spawn in the parent; '' — not told */
  call: string;
  /** `subagentDescriptor.role` / `typeName` («self», «research»…) */
  role: string;
  type: string;
  /** the parent's task, first line */
  task: string;
  /** ms of its spawn (the parent's task to it, else its first step) */
  started: number;
  state: AgyChildState;
  /** ms of its end (its last report, its last step) */
  ended?: number;
  /** calls it made */
  steps: number;
  /** what it does now or did last, one line */
  last: string;
  /** its answer: the last report to the parent, else its last text */
  result: string;
  /** its own conversation as chat rows, oldest first */
  items: ChatItem[];
}

function readJson(file: string): Obj | null {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

function ms(iso: unknown): number {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/** A message file of agy (`messages/<id>.json`): who sent it, when, what. */
interface AgyMessage {
  id: string;
  sender: string;
  content: string;
  at: number;
  /** `sourceMetadata.tool`: the conversation, its step and the call that sent it */
  fromStep?: number;
  callId: string;
}

function messageOf(o: Obj): AgyMessage | null {
  const sender = str(o.sender);
  if (!sender) return null;
  const tool = isObj(o.sourceMetadata) && isObj(o.sourceMetadata.tool) ? o.sourceMetadata.tool : {};
  const call = isObj(tool.toolCall) ? tool.toolCall : {};
  return { id: str(o.id), sender, content: str(o.content), at: ms(o.timestamp), fromStep: num(tool.stepIndex), callId: str(call.id) };
}

/** The message files of a conversation, read once each (a file is written whole and never changed). */
class Inbox {
  private readonly seen = new Map<string, AgyMessage | null>();

  constructor(private readonly dir: string) {}

  read(): AgyMessage[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return this.list();
    }
    for (const n of names) {
      if (!n.endsWith('.json') || n === 'read.json' || this.seen.has(n)) continue;
      const o = readJson(path.join(this.dir, n));
      // a file being written reads as broken: looked at again next time
      if (o) this.seen.set(n, messageOf(o));
    }
    return this.list();
  }

  private list(): AgyMessage[] {
    return [...this.seen.values()].filter((m): m is AgyMessage => !!m).sort((a, b) => a.at - b.at);
  }
}

/** A step of `transcript.jsonl`. */
export interface Step {
  index: number;
  source: string;
  type: string;
  status: string;
  at: number;
  content: string;
  thinking: string;
  error?: string;
  calls: Array<{ name: string; args: Obj }>;
}

/** agy writes each argument of a call JSON-encoded («"CommandLine": "\"dir\""»): the values themselves. */
export function decodeArgs(raw: unknown): Obj {
  if (!isObj(raw)) return {};
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function stepOf(o: Obj): Step | null {
  const index = num(o.step_index);
  if (index === undefined) return null;
  const calls = (Array.isArray(o.tool_calls) ? o.tool_calls : []).filter(isObj).map((c) => ({ name: str(c.name), args: decodeArgs(c.args) }));
  return { index, source: str(o.source), type: str(o.type), status: str(o.status), at: ms(o.created_at), content: str(o.content), thinking: str(o.thinking), error: str(o.error), calls };
}

/** The steps of a transcript, followed as it grows (append-only: a smaller file is a new one — read again). */
class Transcript {
  private offset = 0;
  private rest = '';
  readonly steps: Step[] = [];
  mtime = 0;

  constructor(private readonly file: string) {}

  read(): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return;
    }
    this.mtime = st.mtimeMs;
    if (st.size < this.offset) {
      this.offset = 0;
      this.rest = '';
      this.steps.length = 0;
    }
    if (st.size === this.offset) return;
    // a huge transcript: its tail only (the steps before it are not shown)
    if (this.offset === 0 && st.size > MAX_TRANSCRIPT_BYTES) this.offset = st.size - MAX_TRANSCRIPT_BYTES;
    const fd = fs.openSync(this.file, 'r');
    try {
      const len = st.size - this.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.offset);
      this.offset = st.size;
      const text = this.rest + buf.toString('utf8');
      const lines = text.split('\n');
      this.rest = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const v: unknown = JSON.parse(l);
          const s = isObj(v) ? stepOf(v) : null;
          if (s) this.steps.push(s);
        } catch {
          // a broken line (the tail cut mid-line): skipped
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** Step status indicating a failed or cancelled step (`ERROR`, `FAILED`, `CANCELED`). */
const STEP_ERROR_RE = /ERROR|FAIL|CANCEL/i;

/** «task id: <conversation>/task-4» of a call gone to the background. */
const TASK_ID_RE = /task id:\s*(\S+\/task-\d+)/i;
/** «[Message] … sender=<id> …» of a system message. */
const SENDER_RE = /\[Message\][^\n]*?\bsender=(\S+)/;
/** «… content=<text>» of a system message, to its end. */
const CONTENT_RE = /\bcontent=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>/;

/** A child's steps → its chat rows, its count of calls, its open background tasks and its last word. */
export function childRows(
  conversation: string,
  steps: readonly Step[],
  cwd: string,
  resolveText?: (raw: string, atIso?: string) => string,
): { items: ChatItem[]; steps: number; open: number; last: string; lastText: string; spawned: number } {
  const items: ChatItem[] = [];
  /** calls waiting for their `GENERIC` result, in order */
  const waiting: AgyCall[] = [];
  const byTask = new Map<string, AgyCall>();
  const rows = new Map<string, string[]>();
  let count = 0;
  let last = '';
  let lastText = '';
  let spawned = 0;
  const put = (call: AgyCall) => {
    // an agent row of a nested subagent: a plain row here (its own steps are its own)
    const shown = mapCall(call, { cwd, at: new Date(call.startMs || Date.now()).toISOString(), resolveText }).map((x): ChatItem =>
      x.kind === 'agent' ? ({ kind: 'tool', id: x.id, at: x.at, name: 'Agent', title: shorten(x.description, TITLE_MAX), status: x.status } satisfies ChatToolItem) : x,
    );
    const find = (id: string) => {
      for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return i;
      return -1;
    };
    for (const id of rows.get(call.id) ?? []) {
      if (shown.some((x) => x.id === id)) continue;
      const at = find(id);
      if (at >= 0) items.splice(at, 1);
    }
    for (const x of shown) {
      const at = find(x.id);
      if (at >= 0) items[at] = x;
      else items.push(x);
    }
    rows.set(call.id, shown.map((x) => x.id));
    const t = shown[0];
    if (t?.kind === 'tool') last = t.title ? `${toolLabel(t.name)} · ${t.title}` : toolLabel(t.name);
  };
  for (const s of steps) {
    const at = new Date(s.at || Date.now()).toISOString();
    if (s.type === 'SYSTEM_MESSAGE' || s.type === 'USER_INPUT') {
      const sender = SENDER_RE.exec(s.content)?.[1] ?? '';
      const task = sender ? byTask.get(sender) : undefined;
      if (task) {
        // the end of a call of its own that went to the background: its result
        const text = (CONTENT_RE.exec(s.content)?.[1] ?? '').trim();
        byTask.delete(sender);
        const ok = /exited with code 0\b/.test(text) || !/exited with code/.test(text);
        put({ ...task, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text } }], rawOutput: { output: text }, endMs: s.at || task.startMs });
        continue;
      }
      // the task of the parent (the first message): the person's message of this chat
      if (!items.length && sender && !sender.includes('/')) {
        const rawText = (CONTENT_RE.exec(s.content)?.[1] ?? '').trim();
        const text = rawText && resolveText ? resolveText(rawText, at) : rawText;
        if (text) items.push({ kind: 'user', id: `${conversation}:u:${s.index}`, at, text: clip(text, CHAT_MESSAGE_MAX) });
      }
      continue;
    }
    if (s.type === 'PLANNER_RESPONSE') {
      if (s.thinking.trim()) {
        const first = s.thinking.split('\n').find((l) => l.trim()) ?? '';
        items.push({ kind: 'tool', id: `${conversation}:th:${s.index}`, at, name: 'Thinking', title: shorten(first, TITLE_MAX), status: 'ok', detail: clip(s.thinking) });
      }
      if (s.content.trim()) {
        items.push({ kind: 'text', id: `${conversation}:t:${s.index}`, at, text: clip(s.content, CHAT_MESSAGE_MAX) });
        lastText = s.content;
        last = shorten(s.content.split('\n').find((l) => l.trim()) ?? '', 120);
      }
      const canceled = STEP_ERROR_RE.test(s.status);
      s.calls.forEach((c, n) => {
        const call: AgyCall = {
          id: `${conversation}:c:${s.index}:${n}`,
          name: c.name,
          args: c.args,
          status: canceled ? 'failed' : 'in_progress',
          kind: c.name === 'run_command' ? 'execute' : '',
          title: '',
          locations: [],
          content: [],
          rawOutput: {},
          startMs: s.at,
          ...(canceled ? { endMs: s.at } : {}),
        };
        if (!canceled && (c.name === 'invoke_subagent' || c.name === 'browser_subagent')) spawned++;
        count++;
        if (!canceled) waiting.push(call);
        put(call);
      });
      continue;
    }
    if (s.type === 'GENERIC') {
      const call = waiting.shift();
      if (!call) continue;
      const task = TASK_ID_RE.exec(s.content)?.[1];
      if (s.status === 'RUNNING' && task) {
        byTask.set(task, call);
        continue;
      }
      const text = (s.content ? stripStepOutputPrefixes(s.content) : '') || s.error || '';
      const exit = /Command exited with code (-?\d+)/.exec(text);
      const failed = STEP_ERROR_RE.test(s.status) || (exit !== null && exit[1] !== '0');
      put({ ...call, status: failed ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text } }], rawOutput: { output: text, ...(exit ? { exit_code: Number(exit[1]) } : {}) }, endMs: s.at || call.startMs });
    }
  }
  if (items.length > MAX_ROWS) items.splice(0, items.length - MAX_ROWS);
  return { items, steps: count, open: byTask.size + waiting.length, last, lastText, spawned };
}

interface ChildFiles {
  conversation: string;
  role: string;
  type: string;
  inbox: Inbox;
  transcript: Transcript;
  /** its own subagents' registry (a nested spawn keeps it waiting) */
  subagents: string;
}

/**
 * Follows the subagents of one conversation in agy's data folder: `read()` reads what changed and tells them all.
 * The parent's reports are read once per file; the children's transcripts — from where the last read ended.
 */
export class AgySubagentReader {
  private readonly data: string;
  private readonly cwd: string;
  private readonly idleMs: number;
  private readonly now: () => number;
  private readonly resolveText?: (raw: string, atIso?: string) => string;
  private parent = '';
  private parentInbox: Inbox | null = null;
  private readonly children = new Map<string, ChildFiles>();

  constructor(o: { data: string; cwd: string; idleMs?: number; now?: () => number; resolveText?: (raw: string, atIso?: string) => string }) {
    this.data = o.data;
    this.cwd = o.cwd;
    this.idleMs = o.idleMs ?? CHILD_IDLE_MS;
    this.now = o.now ?? Date.now;
    this.resolveText = o.resolveText;
  }

  private sys(conversation: string): string {
    return path.join(this.data, 'brain', conversation, '.system_generated');
  }

  /** The children of conversation `parent` (a new conversation — anew), in the order they started. */
  read(parent: string): AgyChild[] {
    if (!parent || /[\\/]|\.\./.test(parent)) return [];
    if (parent !== this.parent) {
      this.parent = parent;
      this.parentInbox = new Inbox(path.join(this.sys(parent), 'messages'));
      this.children.clear();
    }
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(this.sys(parent), 'subagents'));
    } catch {
      return [];
    }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const id = n.slice(0, -5);
      if (this.children.has(id) || /[\\/]|\.\./.test(id)) continue;
      const o = readJson(path.join(this.sys(parent), 'subagents', n));
      if (!o) continue;
      const d = isObj(o.subagentDescriptor) ? o.subagentDescriptor : {};
      const sys = this.sys(id);
      this.children.set(id, {
        conversation: id,
        role: str(d.role),
        type: str(d.typeName),
        inbox: new Inbox(path.join(sys, 'messages')),
        transcript: new Transcript(path.join(sys, 'logs', 'transcript.jsonl')),
        subagents: path.join(sys, 'subagents'),
      });
    }
    const reports = this.parentInbox?.read() ?? [];
    const out: AgyChild[] = [];
    for (const c of this.children.values()) out.push(this.child(c, reports));
    return out.sort((a, b) => a.started - b.started);
  }

  private child(c: ChildFiles, reports: readonly AgyMessage[]): AgyChild {
    c.transcript.read();
    const inbox = c.inbox.read();
    const task = inbox.find((m) => m.sender === this.parent);
    const mine = reports.filter((m) => m.sender === c.conversation);
    const steps = c.transcript.steps;
    const rows = childRows(c.conversation, steps, this.cwd, this.resolveText);
    const report = mine.at(-1);
    const lastStep = steps.at(-1);
    let state: AgyChildState = 'running';
    let ended: number | undefined;
    // a call of the child after its report: it works again
    const resumed = !!report && report.fromStep !== undefined && steps.some((s) => s.index > report.fromStep! + 1 && s.type === 'PLANNER_RESPONSE' && s.calls.length);
    if (report && !resumed) {
      state = 'done';
      ended = report.at || lastStep?.at;
    } else if (lastStep) {
      const nestedOpen = rows.spawned > 0 && this.nestedOpen(c, inbox);
      const quiet = this.now() - (c.transcript.mtime || lastStep.at) >= this.idleMs;
      const idle = !rows.open && !nestedOpen;
      if (lastStep.type === 'PLANNER_RESPONSE' && STEP_ERROR_RE.test(lastStep.status)) {
        state = 'failed';
        ended = lastStep.at;
      } else if (lastStep.type === 'ERROR_MESSAGE' && idle && quiet) {
        state = 'failed';
        ended = lastStep.at;
      } else if (lastStep.type === 'PLANNER_RESPONSE' && !lastStep.calls.length && idle && quiet) {
        state = 'done';
        ended = lastStep.at;
      }
    }
    const errText = state === 'failed' ? (lastStep?.error || lastStep?.content || '') : '';
    const result = report && !resumed ? report.content : state === 'done' ? rows.lastText : errText;
    const last = errText ? shorten(errText.split('\n').find((l) => l.trim()) ?? '', 120) : rows.last;
    const rawTask = task?.content ?? '';
    const resolvedTask = rawTask && this.resolveText ? this.resolveText(rawTask, task?.at ? new Date(task.at).toISOString() : undefined) : rawTask;
    const first = resolvedTask.split('\n').find((l) => l.trim()) ?? '';
    return {
      conversation: c.conversation,
      call: task?.callId ?? '',
      role: c.role,
      type: c.type,
      task: shorten(first, 120),
      started: task?.at || steps[0]?.at || 0,
      state,
      ...(ended !== undefined ? { ended } : {}),
      steps: rows.steps,
      last,
      result: clip(result, CHAT_MESSAGE_MAX),
      items: rows.items,
    };
  }

  /** A subagent of the child itself has not reported yet. */
  private nestedOpen(c: ChildFiles, inbox: readonly AgyMessage[]): boolean {
    let names: string[] = [];
    try {
      names = fs.readdirSync(c.subagents).filter((n) => n.endsWith('.json'));
    } catch {
      return false;
    }
    return names.some((n) => !inbox.some((m) => m.sender === n.slice(0, -5)));
  }
}
