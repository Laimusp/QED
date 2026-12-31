/**
 * One line of Claude Code's session journal (`~/.claude/projects/<folder>/<id>.jsonl`, checked on 2.1.310) → what the
 * chat makes of it (T-053). The format is Claude Code's own and changes between versions, so only known kinds are
 * read: a line of another kind, a field of another shape, a line that does not parse give nothing. Lines that run to
 * megabytes and hold nothing for the chat (`api-request-blob`…) are skipped by their first bytes, before decoding
 * (`wantLine`). Also here: the one-line title of a tool call (`toolTitle`), its details (`toolDetail`), the cut of long
 * text (`clip`) and the wrappers Claude Code puts around text.
 */
import path from 'node:path';
import { CHAT_TEXT_MAX } from '../../shared/api.js';
import type { ChatFile, ChatNoteKind, ChatQuestion, ChatToolItem } from '../../shared/api.js';
import { EFFORT_LABEL, apiErrorText, oneLine, shorten } from '../../shared/labels.js';
import { isRawPeerEnvelope, parsePeerWakeNote, preservePeerEnvelopeOrClip } from '../../shared/peer.js';
import { imagePayload } from './images.js';
import { extractAttachedFiles } from './uploads.js';
import type { UserImageBytes } from './types.js';

type Obj = Record<string, unknown>;

/**
 * A person's message, Claude's text or an agent's answer longer than this is cut too (a paste of a whole log, a runaway
 * answer). An agent's answer is its report: the chat keeps it whole, not to CHAT_TEXT_MAX like a tool's output (T-058).
 */
export const CHAT_MESSAGE_MAX = 100_000;
/** The one line of a tool call. */
export const TITLE_MAX = 160;
/** The text of the answer Claude Code makes up (`<synthetic>`) for a conversation resumed on a tool's result (2.1.319). */
export const SYNTHETIC_NO_RESPONSE = 'No response requested.';

// ---------- records ----------------------------------------------------------------------------

/** A tool call's result, as far as the chat needs it. */
export interface ResultEv {
  e: 'result';
  /** the call (`toolu_…`) */
  call: string;
  /** what Claude got back, cut to CHAT_TEXT_MAX */
  text: string;
  error: boolean;
  /** AskUserQuestion: question → the answer (`toolUseResult.answers`) */
  answers?: Record<string, string>;
  /** the Agent tool: what its result says of the agent */
  agent?: AgentAnswer;
  /** ExitPlanMode approved: the plan as approved (`toolUseResult.plan`) */
  plan?: string;
  /** a call refused in Claude Code's own window with words (`userFeedback` of the line) */
  feedback?: string;
}

/** The result of an Agent call: started in the background, answered (in the foreground), or a teammate spawned. */
export interface AgentAnswer {
  /** Claude Code's id of the agent: `agent-<id>.jsonl` */
  id: string;
  /** `async_launched` | `completed` | `teammate_spawned` | '' */
  status: string;
  /** the agent's own answer (a foreground agent), cut to CHAT_MESSAGE_MAX */
  text?: string;
  /** tool calls it made (`totalToolUseCount`) */
  steps?: number;
  /** a teammate's name: its messages and idle notices come under it */
  name?: string;
}

/** A `<task-notification>`: background work of Claude Code told its end (an agent, a command, a monitor). */
export interface TaskNote {
  /** an agent's id (`a…`), a background command's (`b…`), a monitor's */
  taskId: string;
  /** the call that started it */
  toolUseId?: string;
  /** completed | failed | killed | stopped; absent — an event of a monitor */
  status?: string;
  summary?: string;
  /** the agent's answer, cut to CHAT_MESSAGE_MAX */
  result?: string;
  /** tool calls the agent made (`<usage><tool_uses>`) */
  steps?: number;
  /** what a monitor saw */
  event?: string;
  /**
   * an agent stopped with background work of its own still running (2.1.330: `<summary>Agent "…" is waiting on its own
   * background work</summary>`): it goes on when that work ends, the same task id notifies again; the result is interim
   */
  interim?: true;
}

/** A message of another Claude session or a teammate (SendMessage), or a teammate gone idle. */
export interface PeerNote {
  /** the sender's name (`teammate_id`, `from`) */
  from: string;
  /** what it said (its summary, else the start of the text); '' — an idle notice without an answer */
  text: string;
  /** the whole text (cut to CHAT_MESSAGE_MAX): an agent's own view shows the lead's message in full */
  body?: string;
  /** the sender went idle (`idle_notification`): its work for now is over */
  idle?: boolean;
  /** the sender's agent id (`origin.senderTaskId`), when the journal names it */
  agentId?: string;
}

/** A message of the person: typed, a slash command or a `!` command (`command`), with pictures (`images`) and files (`files`). */
export interface UserEv {
  e: 'user';
  id: string;
  text: string;
  command?: boolean;
  images?: number;
  files?: ChatFile[];
}

export type Ev =
  | UserEv
  /** `thought` — a thinking block's text: Claude Code counts no thought as an answer (Esc before an answer, T-079) */
  | { e: 'text'; id: string; text: string; thought?: true }
  | { e: 'call'; id: string; name: string; input: Obj }
  | ResultEv
  | { e: 'note'; id: string; note: ChatNoteKind; text: string }
  | { e: 'task'; id: string; task: TaskNote }
  | { e: 'peer'; id: string; peer: PeerNote }
  | { e: 'model'; model: string }
  /** the tokens of one answer of the model (`message.usage`, T-134): `msg` — its `message.id`, the same on every line of it */
  | { e: 'usage'; msg: string; model: string; tokens: { input: number; output: number; cache_read: number; cache_write: number } }
  /** a turn ended (Stop): the queue's messages left by then are taken in at once */
  | { e: 'turn' };

/** A line of the conversation's chain (`user`, `assistant`, `attachment`, `system`). */
export interface MessageRec {
  r: 'msg';
  /** '' — the line has none */
  uuid: string;
  parent: string | null;
  /** ISO time of the line */
  at: string;
  /** `isSidechain`: a line of an agent */
  side: boolean;
  /** a message the person typed (or a command): a branch of the conversation starts at it */
  person: boolean;
  /** a `user` or `assistant` line — what Claude Code goes on from after a rewind (the rest: system lines, attachments) */
  talk?: true;
  /** the text this line takes from Claude Code's queue (a message, a notification): a queued item is matched by it */
  queued?: string;
  /** taken in the middle of a turn (attachment `queued_command`): matches a queued item removed as `absorbed_mid_turn` */
  midTurn?: boolean;
  /**
   * the permission mode when this line started a turn (`permissionMode` of a user line): right at once, while the
   * `permission-mode` lines come with the next dump of metadata — up to minutes later
   */
  mode?: string;
  /** `message.id` of an assistant line: Claude Code writes each block of one answer of the model as a line of its own */
  msg?: string;
  evs: Ev[];
}

/**
 * A rewind kept in the journal (T-210, T-212, chat/rewindmark.ts): a `last-prompt` line with `rewound` — Claude Code's
 * own after a rewind over stream-json, or the board's. `cut` — the first line that left the conversation (`cutUuid`):
 * it and every line after it go; without it — every line after `leaf` (`leafUuid`, null — every line). Claude Code's
 * other `last-prompt` lines (the last row noted on the way, no `rewound`) say nothing of a rewind.
 */
export interface CutRec {
  r: 'cut';
  /** the line the conversation goes on from; null — from nothing; undefined — not said */
  leaf?: string | null;
  cut?: string;
}

/** `queue-operation`: a message typed while Claude works waits in Claude Code's queue. */
export interface QueueRec {
  r: 'queue';
  /** enqueue | dequeue | remove | popAll | popOne */
  op: string;
  content?: string;
  /** `remove`: absorbed_mid_turn (taken into the running turn), delivered_to_agent… */
  reason?: string;
  at: string;
}

/** `permission-mode`: the permission mode of the session. */
export interface ModeRec {
  r: 'mode';
  mode: string;
}

export type Rec = MessageRec | QueueRec | ModeRec | CutRec;

// ---------- which lines are read ---------------------------------------------------------------

/** How a line the chat reads starts, and nothing inside a line does: where a line glued after a cut one begins. */
const GLUED_STARTS = ['{"parentUuid":', '{"type":"queue-operation"', '{"type":"permission-mode"', '{"type":"last-prompt"'];

/** Kinds of lines the chat reads; the journal's other kinds (metadata, request dumps) are skipped. */
const READ_TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'queue-operation', 'permission-mode', 'last-prompt']);
const TYPE_HEAD = Buffer.from('{"type":"');
/** Bytes enough to see a line's kind at its start. */
export const LINE_HEAD_BYTES = 64;

/**
 * Whether a line is worth decoding, by its first bytes. Message lines start with `{"parentUuid"` and are read; lines
 * that start with their kind (`{"type":"api-request-blob",…`) are read only when the kind is one the chat knows.
 * `undefined` — too few bytes yet to tell (a line still being read).
 */
export function wantLine(head: Buffer): boolean | undefined {
  const n = Math.min(head.length, TYPE_HEAD.length);
  for (let i = 0; i < n; i++) if (head[i] !== TYPE_HEAD[i]) return true;
  if (head.length < TYPE_HEAD.length) return undefined;
  const end = head.indexOf(0x22, TYPE_HEAD.length); // the closing quote of the kind
  if (end < 0) return head.length >= LINE_HEAD_BYTES ? false : undefined;
  return READ_TYPES.has(head.toString('latin1', TYPE_HEAD.length, end));
}

/** Parses one journal line to an object, recovering a valid record glued after a cut line. */
function parseRawObject(text: string): Obj | null {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    // a line cut off when Claude Code stopped mid-write, the next one glued to it (`claude --resume` appends after the
    // cut): the glued line starts with a key only a line starts with (a bare quote never occurs inside a JSON string)
    const at = Math.max(...GLUED_STARTS.map((s) => text.lastIndexOf(s)));
    if (at <= 0) return null;
    try {
      o = JSON.parse(text.slice(at));
    } catch {
      return null;
    }
  }
  return isObj(o) ? o : null;
}

/**
 * Extracts the `index`-th (0-based) embedded base64 image block from a Claude Code `user` or `queued_command` journal
 * line (T-329); null when absent or not a valid png/jpeg/gif/webp payload.
 */
export function extractUserImage(text: string, index: number): UserImageBytes | null {
  if (!Number.isInteger(index) || index < 0) return null;
  const o = parseRawObject(text);
  if (!o) return null;
  let blocks: unknown[] | null = null;
  if (o.type === 'user' && isObj(o.message) && Array.isArray(o.message.content)) {
    blocks = o.message.content;
  } else if (o.type === 'attachment' && isObj(o.attachment) && o.attachment.type === 'queued_command' && Array.isArray(o.attachment.prompt)) {
    blocks = o.attachment.prompt;
  }
  if (!blocks) return null;
  let seen = 0;
  for (const b of blocks) {
    if (!isObj(b) || b.type !== 'image') continue;
    if (seen++ !== index) continue;
    const src = isObj(b.source) ? b.source : null;
    if (!src || src.type !== 'base64' || typeof src.data !== 'string' || !src.data) return null;
    return imagePayload(Buffer.from(src.data, 'base64'));
  }
  return null;
}

/** One line of the journal → its record; null — a kind the chat does not read, or a line that does not parse. */
export function parseLine(text: string): Rec | null {
  const o = parseRawObject(text);
  if (!o) return null;
  switch (o.type) {
    case 'user':
    case 'assistant':
    case 'attachment':
    case 'system':
      return messageRec(o);
    case 'queue-operation':
      return typeof o.operation === 'string'
        ? { r: 'queue', op: o.operation, at: str(o.timestamp), ...(typeof o.content === 'string' && { content: o.content }), ...(typeof o.reason === 'string' && { reason: o.reason }) }
        : null;
    case 'permission-mode':
      return typeof o.permissionMode === 'string' && o.permissionMode ? { r: 'mode', mode: o.permissionMode } : null;
    case 'last-prompt':
      return rewindRec(o);
    default:
      return null;
  }
}

/** A `last-prompt` line of a rewind (`rewound`) → the cut; any other — null (it only names the last row for `--resume`). */
function rewindRec(o: Obj): CutRec | null {
  if (o.rewound !== true) return null;
  const cut = typeof o.cutUuid === 'string' && o.cutUuid ? o.cutUuid : undefined;
  const leaf = o.leafUuid === null ? null : typeof o.leafUuid === 'string' && o.leafUuid ? o.leafUuid : undefined;
  if (cut === undefined && leaf === undefined) return null;
  return { r: 'cut', ...(leaf !== undefined && { leaf }), ...(cut !== undefined && { cut }) };
}

function messageRec(o: Obj): MessageRec {
  const rec: MessageRec = { r: 'msg', uuid: str(o.uuid), parent: str(o.parentUuid) || null, at: str(o.timestamp), side: o.isSidechain === true, person: false, evs: [] };
  if (o.type === 'user' || o.type === 'assistant') rec.talk = true;
  if (o.type === 'user' && str(o.permissionMode)) rec.mode = str(o.permissionMode);
  if (o.type === 'assistant') assistantLine(o, rec);
  else if (o.type === 'user') userLine(o, rec);
  else if (o.type === 'attachment') attachmentLine(o, rec);
  else systemLine(o, rec);
  return rec;
}

function assistantLine(o: Obj, rec: MessageRec): void {
  const msg = isObj(o.message) ? o.message : {};
  const model = str(msg.model);
  if (model && !model.startsWith('<')) rec.evs.push({ e: 'model', model }); // `<synthetic>` — Claude Code's own line
  const usage = isObj(msg.usage) ? msg.usage : null;
  const msgId = str(msg.id);
  if (msgId) rec.msg = msgId;
  if (usage && msgId && model && !model.startsWith('<')) {
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    rec.evs.push({ e: 'usage', msg: msgId, model, tokens: { input: n(usage.input_tokens), output: n(usage.output_tokens), cache_read: n(usage.cache_read_input_tokens), cache_write: n(usage.cache_creation_input_tokens) } });
  }
  const content = msg.content;
  if (o.isApiErrorMessage === true) {
    rec.evs.push({ e: 'note', id: rec.uuid, note: 'error', text: apiErrorText(blocksText(content)) });
    return;
  }
  if (typeof content === 'string') {
    if (content.trim()) rec.evs.push({ e: 'text', id: rec.uuid, text: clip(content, CHAT_MESSAGE_MAX) });
    return;
  }
  if (!Array.isArray(content)) return;
  // Claude Code's own stand-in when a resumed conversation ends on a tool's result (a rewind there, T-212): its
  // terminal shows nothing of it
  if (model === '<synthetic>' && content.length === 1 && isObj(content[0]) && str(content[0].text).trim() === SYNTHETIC_NO_RESPONSE) return;
  const many = content.length > 1;
  content.forEach((b: unknown, i) => {
    if (!isObj(b)) return;
    const id = many ? `${rec.uuid}:${i}` : rec.uuid;
    if (b.type === 'text') {
      const text = str(b.text);
      if (text.trim()) rec.evs.push({ e: 'text', id, text: clip(text, CHAT_MESSAGE_MAX) });
    } else if (b.type === 'thinking') {
      // Only a block Anthropic's signature tags `narration` is shown: what Claude told the person between steps
      // («Нашёл причину: …», up to ~500 characters), which the terminal draws as a message (`●`) and the journal has no
      // text block for (T-083). Claude's own reasoning comes empty (a signature only); another model's (DeepSeek through
      // OpenRouter…) comes whole with an empty signature — the terminal folds both into «Thought for Ns» (T-144)
      const text = str(b.thinking).trim();
      if (text && isNarration(b.signature)) rec.evs.push({ e: 'text', id, text: clip(text, CHAT_MESSAGE_MAX), thought: true });
    } else if (b.type === 'tool_use' && str(b.id)) {
      rec.evs.push({ e: 'call', id: str(b.id), name: str(b.name), input: isObj(b.input) ? b.input : {} });
    }
    // redacted_thinking, server blocks — not shown
  });
}

// ---------- the kind of a thinking block ----------------------------------------------------------------------------

/** A protobuf varint at `at` → its value and the next offset; undefined — cut short or longer than 10 bytes. */
function varint(b: Uint8Array, at: number): { value: number; next: number } | undefined {
  let value = 0;
  let mul = 1;
  for (let i = 0; i < 10; i++) {
    const p = at + i;
    if (p >= b.length) return undefined;
    const x = b[p]!;
    value += (x & 127) * mul;
    if ((x & 128) === 0) return { value, next: p + 1 };
    mul *= 128;
  }
  return undefined;
}

/**
 * The last length-delimited field number `field` of a protobuf message; undefined — no such field, or the message does
 * not read to its end (an unknown wire type, a length past the end).
 */
function bytesField(b: Uint8Array, field: number): Uint8Array | undefined {
  let found: Uint8Array | undefined;
  let p = 0;
  while (p < b.length) {
    const tag = varint(b, p);
    if (!tag) return undefined;
    p = tag.next;
    const wire = tag.value % 8;
    if (wire === 0) {
      const v = varint(b, p);
      if (!v) return undefined;
      p = v.next;
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (p + n > b.length) return undefined;
      p += n;
    } else if (wire === 2) {
      const len = varint(b, p);
      if (!len || len.value > b.length - len.next) return undefined;
      p = len.next + len.value;
      if (Math.floor(tag.value / 8) === field) found = b.subarray(len.next, p);
    } else return undefined;
  }
  return found;
}

/**
 * Whether a thinking block's signature is Anthropic's tag `narration` — the server's summary of what Claude says between
 * tool calls, not its reasoning. The signature is base64 of a protobuf: field 2 → field 1 → field 8 is the kind of the
 * block (`thinking` for reasoning). Claude Code reads it the same way to draw a block as a message rather than a thought
 * (2.1.316: `narration_block_indexes` — «an unparseable or legacy signature is not listed»). Fail-closed: no
 * signature (other models), not base64, not a protobuf → false.
 */
export function isNarration(signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature) return false;
  const raw = new Uint8Array(Buffer.from(signature, 'base64'));
  const outer = bytesField(raw, 2);
  const inner = outer && bytesField(outer, 1);
  const kind = inner && bytesField(inner, 8);
  return !!kind && Buffer.from(kind).toString('utf8') === 'narration';
}

function userLine(o: Obj, rec: MessageRec): void {
  if (o.isCompactSummary === true) return; // the summary written after a compaction: the `compact` note stands for it
  const msg = isObj(o.message) ? o.message : {};
  const content = msg.content;
  if (typeof content === 'string') {
    userText(o, rec, content, rec.uuid, 0);
    return;
  }
  if (!Array.isArray(content)) return;
  const results = content.filter((b): b is Obj => isObj(b) && b.type === 'tool_result');
  // the fields of the line (`toolUseResult`, `userFeedback`) belong to its result when it holds one
  for (const b of results) rec.evs.push(resultEv(b, results.length === 1 ? o : undefined));
  const first = content.findIndex((b) => isObj(b) && b.type === 'text' && str(b.text).replace(REMINDER_RE, '').trim());
  const { text, images } = messageBlocks(content);
  if (first < 0 && !images) return;
  // a line of results and text (older journals put a message typed mid-turn there): the text is an item of its own
  userText(o, rec, text, results.length ? `${rec.uuid}:${first}` : rec.uuid, images);
}

/**
 * A message of blocks → its text (one block a line; blocks of reminders only left out) and the number of its pictures.
 * The text is what Claude Code queued for the message: pictures as their marks («текст[Image #1]»), no block of theirs.
 */
function messageBlocks(content: readonly unknown[]): { text: string; images: number } {
  const text = content
    .filter((b): b is Obj => isObj(b) && b.type === 'text')
    .map((b) => str(b.text))
    .filter((t) => t.replace(REMINDER_RE, '').trim())
    .join('\n');
  return { text, images: content.filter((b) => isObj(b) && b.type === 'image').length };
}

const PEER_RE = /^(?:Another Claude session sent a message:\s*)?<(teammate-message|agent-message|cross-session-message)\b([^>]*)>/;
const TASK_RE = /<task-notification>/;

/** A user line's text: the person's message, a command, a note, a notification — or nothing (Claude Code's own). */
function userText(o: Obj, rec: MessageRec, raw: string, id: string, images: number): void {
  rec.queued = raw;
  const t = raw.trimStart();
  const origin = isObj(o.origin) ? str(o.origin.kind) : '';
  if (origin === 'task-notification' || t.startsWith('<task-notification>') || (t.startsWith('[SYSTEM NOTIFICATION') && TASK_RE.test(t))) {
    const task = taskNote(t);
    if (task) rec.evs.push({ e: 'task', id, task });
    return;
  }
  const wakeNote = parsePeerWakeNote(t);
  if (wakeNote !== null) {
    rec.evs.push({ e: 'note', id, note: 'info', text: wakeNote });
    return;
  }
  const peer = peerNote(t, isObj(o.origin) ? o.origin : undefined);
  if (peer !== undefined) {
    if (peer) rec.evs.push({ e: 'peer', id, peer });
    return;
  }
  // injected by Claude Code: a skill's body, a reminder, a hook's feedback, a scheduled prompt — not the person's words
  if (o.isMeta === true) return;
  if (t.startsWith('[Request interrupted by user')) {
    rec.evs.push({ e: 'note', id, note: 'interrupted', text: 'Остановлено' });
    return;
  }
  if (t.startsWith('This session is being continued from a previous conversation')) return; // a compaction's summary
  const ev = personEv(t, id, images);
  if (ev === null) return;
  if (ev.e === 'user') rec.person = true;
  rec.evs.push(ev);
}

/**
 * What the person typed (a message, a slash command, a `!` command) or what Claude Code printed for a command — as an
 * event; null — Claude Code's own line (`<local-command-caveat>`). Also used for a message taken from the queue.
 */
function personEv(t: string, id: string, images: number): Ev | null {
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) return { e: 'user', id, text: commandText(t), command: true };
  if (t.startsWith('<local-command-stdout>')) {
    const said = commandSaid(cleanOutput(tag('local-command-stdout', t) ?? ''));
    return said && { e: 'note', id, ...said };
  }
  if (t.startsWith('<local-command-stderr>')) {
    const out = cleanOutput(tag('local-command-stderr', t) ?? '');
    return out ? { e: 'note', id, note: 'error', text: clip(out) } : null;
  }
  if (t.startsWith('<local-command-caveat>')) return null;
  // `!` in Claude Code's input: the command runs in its shell, its output goes into the conversation (`! ls`, as
  // Claude Code itself shows it) — the person's command and a note with what it printed; there is no exit code to show
  if (t.startsWith('<bash-input>')) return { e: 'user', id, text: `! ${(tag('bash-input', t) ?? '').trim()}`, command: true };
  if (t.startsWith('<bash-stdout>') || t.startsWith('<bash-stderr>')) {
    const out = [tag('bash-stdout', t), tag('bash-stderr', t)].map((s) => cleanOutput(s ?? '')).filter(Boolean).join('\n');
    return out ? { e: 'note', id, note: 'command', text: clip(out) } : null;
  }
  if (isRawPeerEnvelope(t)) {
    const ev: UserEv = { e: 'user', id, text: t.trim() };
    if (images) ev.images = images;
    return ev;
  }
  const rawText = images ? withoutImageMarks(personText(t)) : personText(t);
  const { text, files } = extractAttachedFiles(rawText);
  if (!text && !images && !files.length) return null;
  const ev: UserEv = { e: 'user', id, text: preservePeerEnvelopeOrClip(text, CHAT_MESSAGE_MAX, clip) };
  if (text.startsWith('/') && !files.length) ev.command = true;
  if (images) ev.images = images;
  if (files.length) ev.files = files;
  return ev;
}

function attachmentLine(o: Obj, rec: MessageRec): void {
  const a = isObj(o.attachment) ? o.attachment : {};
  if (a.type === 'queued_command') {
    // a message (or a notification) taken from the queue into the running turn; one with pictures comes as blocks —
    // text and pictures: its text is what was queued, the pictures are counted (T-083)
    const { text: prompt, images } = typeof a.prompt === 'string' ? { text: a.prompt, images: 0 } : messageBlocks(Array.isArray(a.prompt) ? a.prompt : []);
    rec.queued = prompt;
    rec.midTurn = true;
    const origin = isObj(a.origin) ? a.origin : undefined;
    const kind = str(origin?.kind);
    const t = prompt.trimStart();
    if (kind === 'task-notification' || a.commandMode === 'task-notification' || t.startsWith('<task-notification>')) {
      const task = taskNote(t);
      if (task) rec.evs.push({ e: 'task', id: rec.uuid, task });
      return;
    }
    const wakeNote = parsePeerWakeNote(t);
    if (wakeNote !== null) {
      rec.evs.push({ e: 'note', id: rec.uuid, note: 'info', text: wakeNote });
      return;
    }
    const peer = peerNote(t, origin);
    if (peer !== undefined) {
      if (peer) rec.evs.push({ e: 'peer', id: rec.uuid, peer });
      return;
    }
    if (kind && kind !== 'human') return; // queued by Claude Code itself (a plugin, a schedule…)
    const ev: Ev | null = a.commandMode === 'bash' && !t.startsWith('<bash-input>') ? { e: 'user', id: rec.uuid, text: `! ${t.trim()}`, command: true } : personEv(t, rec.uuid, images);
    if (ev === null) return;
    if (ev.e === 'user') rec.person = true;
    rec.evs.push(ev);
    return;
  }
  if (a.type === 'hook_blocking_error') {
    // a hook stopped what Claude did (the Stop hook of QED sends it back to work): the reason, as the hook wrote it
    const err = isObj(a.blockingError) ? str(a.blockingError.blockingError) : str(a.blockingError);
    const event = str(a.hookEvent) || str(a.hookName);
    if (err.trim()) rec.evs.push({ e: 'note', id: rec.uuid, note: 'info', text: `Обработчик ${event}: ${shorten(err, 600)}` });
  }
  // everything else (hook_success, environment, skill_listing, total_tokens_reminder…) is Claude's context, not talk
}

function systemLine(o: Obj, rec: MessageRec): void {
  const content = str(o.content);
  switch (o.subtype) {
    case 'compact_boundary':
      rec.evs.push({ e: 'note', id: rec.uuid, note: 'compact', text: 'Разговор сжат' });
      return;
    case 'turn_duration':
    case 'stop_hook_summary':
      rec.evs.push({ e: 'turn' });
      return;
    case 'local_command': {
      // a slash command of Claude Code itself and its output (in some versions — system lines, not user lines)
      const ev = personEv(content.trimStart(), rec.uuid, 0);
      if (ev) rec.evs.push(ev);
      return;
    }
    case 'informational': {
      const text = informational(cleanOutput(content));
      if (text) rec.evs.push({ e: 'note', id: rec.uuid, note: o.level === 'warning' ? 'error' : 'info', text });
      return;
    }
    case 'model_refusal_fallback':
    case 'model_refusal_no_fallback': {
      const text = content || str(o.apiRefusalExplanation) || 'модель отказалась отвечать';
      rec.evs.push({ e: 'note', id: rec.uuid, note: 'error', text: `Ошибка Claude Code: ${shorten(text, 400)}` });
      return;
    }
    case 'scheduled_task_fire':
      rec.evs.push({ e: 'note', id: rec.uuid, note: 'info', text: `По расписанию: ${shorten(str(o.prompt) || content, 200)}` });
      return;
    case 'agents_killed':
      rec.evs.push({ e: 'note', id: rec.uuid, note: 'info', text: 'Фоновые агенты остановлены' });
      return;
    default:
    // away_summary (a recap for someone who was away), api retries, unknown subtypes — not shown
  }
}

/**
 * Claude Code's notices (`system` `informational`) seen in the journals of this machine, in Russian; one already told
 * by another line ('' — not shown); an unknown one — as Claude Code wrote it.
 */
function informational(s: string): string {
  if (!s) return '';
  if (s.startsWith('Compacted while idle')) return ''; // the `compact` note tells it
  if (/safeguards stopped the response above/.test(s)) return 'Защита модели остановила ответ — Claude продолжает';
  if (s.startsWith('Remote Control disconnected')) return 'Remote Control отключился';
  let m = /^A hook blocked the turn from ending (\d+) consecutive times/.exec(s);
  if (m) return `Обработчик ${m[1]} раз подряд вернул Claude к работе — Claude Code остановил ход сам`;
  m = /^Unknown command: (\S+)/.exec(s);
  if (m) return `Нет такой команды: ${m[1]}`;
  return shorten(s, 600);
}

function resultEv(b: Obj, line: Obj | undefined): ResultEv {
  const ev: ResultEv = { e: 'result', call: str(b.tool_use_id), text: clip(resultText(b.content)), error: b.is_error === true };
  const feedback = str(line?.userFeedback).trim();
  if (feedback) ev.feedback = clip(feedback);
  const data = line?.toolUseResult;
  if (isObj(data)) {
    if (typeof data.plan === 'string' && data.plan.trim()) ev.plan = clip(data.plan, CHAT_MESSAGE_MAX);
    if (isObj(data.answers)) ev.answers = answersOf(data.answers);
    const id = str(data.agentId) || str(data.agent_id);
    const status = str(data.status);
    if (id || status === 'completed' || status === 'async_launched' || status === 'teammate_spawned') {
      const agent: AgentAnswer = { id, status };
      const text = reportText(data.content);
      if (text) agent.text = clip(text, CHAT_MESSAGE_MAX);
      const steps = num(data.totalToolUseCount);
      if (steps !== undefined) agent.steps = steps;
      const name = str(data.name);
      if (name) agent.name = name;
      ev.agent = agent;
    }
  }
  return ev;
}

// ---------- notifications, peers, commands -----------------------------------------------------

/** An agent's notification that it stopped while its own background work goes on (2.1.330): its summary, its note. */
const INTERIM_SUMMARY_RE = /^Agent ".*" is waiting on its own background work$/s;
const INTERIM_NOTE_RE = /background work of its own still running|the result below may be interim/;

/** `<task-notification>…</task-notification>` → its fields; null — not one. */
export function taskNote(s: string): TaskNote | null {
  const i = s.indexOf('<task-notification>');
  if (i < 0) return null;
  let body = s.slice(i + '<task-notification>'.length);
  const close = body.lastIndexOf('</task-notification>');
  if (close >= 0) body = body.slice(0, close);
  // the agent's answer may quote anything: the fields are read before it, the usage after it
  const r0 = body.indexOf('<result>');
  const r1 = body.lastIndexOf('</result>');
  const head = r0 >= 0 ? body.slice(0, r0) : body;
  const tail = r0 >= 0 && r1 > r0 ? body.slice(r1) : '';
  const taskId = (tag('task-id', head) ?? '').trim();
  if (!taskId) return null;
  const n: TaskNote = { taskId };
  const toolUseId = tag('tool-use-id', head)?.trim();
  if (toolUseId) n.toolUseId = toolUseId;
  const status = tag('status', head)?.trim();
  if (status) n.status = status;
  const summary = tag('summary', head)?.trim();
  if (summary) n.summary = summary;
  const event = tag('event', head)?.trim();
  if (event) n.event = event;
  if (INTERIM_SUMMARY_RE.test(summary ?? '') || INTERIM_NOTE_RE.test(tag('note', head) ?? '')) n.interim = true;
  if (r0 >= 0) {
    const result = harnessOff(body.slice(r0 + '<result>'.length, r1 > r0 ? r1 : undefined)).trim();
    if (result) n.result = clip(result, CHAT_MESSAGE_MAX);
  }
  const uses = tag('tool_uses', tail)?.trim();
  if (uses && /^\d+$/.test(uses)) n.steps = Number(uses);
  return n;
}

/**
 * A message of another session or a teammate: `Another Claude session sent a message:` + `<teammate-message
 * teammate_id="…" summary="…">`, `<agent-message from="…">`, `<cross-session-message from="…">`. undefined — not one;
 * null — one with nothing to show (an idle notice without an answer).
 */
export function peerNote(t: string, origin?: Obj): PeerNote | null | undefined {
  const m = PEER_RE.exec(t);
  if (!m) {
    const anyPeer = t.startsWith('Another Claude session sent a message');
    if (!anyPeer && str(origin?.kind) !== 'peer' && str(origin?.kind) !== 'coordinator') return undefined;
    const from = str(origin?.name) || str(origin?.from) || str(origin?.kind);
    const body = (str(origin?.body) || t).replace(/^The coordinator sent a message while you were working:\s*/, '').trim();
    if (!body) return null;
    return { from, text: shorten(body, 300), body: clip(body), ...(str(origin?.senderTaskId) && { agentId: str(origin?.senderTaskId) }) };
  }
  const attrs = m[2] ?? '';
  const attr = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? '';
  const from = attr('teammate_id') || attr('from') || str(origin?.name) || str(origin?.from);
  // after the closing tag Claude Code may add its own note on messages of peers — not theirs
  const rest = t.slice(m[0].length);
  const close = rest.indexOf(`</${m[1]}>`);
  const body = (close >= 0 ? rest.slice(0, close) : rest).trim();
  const peer: PeerNote = { from, text: '' };
  const sender = str(origin?.senderTaskId);
  if (sender) peer.agentId = sender;
  if (body.startsWith('{')) {
    try {
      const j: unknown = JSON.parse(body);
      if (isObj(j) && j.type === 'idle_notification') {
        const result = harnessOff(str(j.result)).trim();
        peer.idle = true;
        peer.text = shorten(result, 300);
        if (result) peer.body = clip(result, CHAT_MESSAGE_MAX);
        if (!peer.from) peer.from = str(j.from);
        return peer;
      }
    } catch {
      /* not JSON: a message that starts with a brace */
    }
  }
  if (!body && !attr('summary')) return null;
  peer.text = shorten(attr('summary') || body, 300);
  peer.body = clip(harnessOff(body) || peer.text, CHAT_MESSAGE_MAX);
  return peer;
}

/**
 * A text Claude Code queued itself, not the person: a notification, a message of another session, the word on agents
 * the person stopped (`Background agent "x" was stopped by the user.`, `3 background agents were stopped…`).
 */
const NOT_PERSON_RE =
  /^\s*(?:<(?!pasted_content\b|bash-input\b|qed-files\b|qed-peer-message\b)[a-z][\w-]*[\s>]|\[(?:Cross-session|SYSTEM NOTIFICATION)|Background agent ".*" was stopped by the user\.|\d+ background agents were stopped by the user:)/i;

/** Whether a queued text (`queue-operation` content) is a message of the person — the chat shows it while it waits. */
export function queuedByPerson(content: string): boolean {
  return !!content.trim() && !NOT_PERSON_RE.test(content);
}

/** A message as Claude Code queued it → what the chat shows while it waits; its pictures — by their marks; its files — from `<qed-files>`. */
export function queuedMessage(content: string): { text: string; command?: boolean; images?: number; files?: ChatFile[] } {
  const t = content.trimStart();
  if (t.startsWith('<bash-input>')) return { text: `! ${(tag('bash-input', t) ?? '').trim()}`, command: true };
  if (isRawPeerEnvelope(t.trim())) {
    return { text: t.trim() };
  }
  const typed = personText(t);
  const images = typed.match(IMAGE_MARK_RE)?.length ?? 0;
  const withoutPics = images ? withoutImageMarks(typed) : typed;
  const { text: clean, files } = extractAttachedFiles(withoutPics);
  const text = preservePeerEnvelopeOrClip(clean, CHAT_MESSAGE_MAX, clip);
  return {
    text,
    ...(text.startsWith('/') && !files.length && { command: true }),
    ...(images > 0 && { images }),
    ...(files.length > 0 && { files }),
  };
}

/** `<command-message>qed-task</command-message><command-name>/qed-task</command-name><command-args>T-1</command-args>` → `/qed-task T-1`. */
export function commandText(t: string): string {
  const name = (tag('command-name', t) ?? '').trim();
  const msg = (tag('command-message', t) ?? '').trim();
  const args = (tag('command-args', t) ?? '').trim();
  const cmd = name || (msg ? `/${msg.replace(/^\//, '')}` : '');
  return args ? `${cmd} ${args}` : cmd;
}

// ---------- text -------------------------------------------------------------------------------

const PASTED_OPEN_RE = /<pasted_content(?:\s+id="[^"]*")?\s*>\n?/g;
const PASTED_CLOSE_RE = /\n?<\/pasted_content(?:\s+id="[^"]*")?\s*>/g;
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
// CSI, OSC and two-byte escapes: a command's output as the terminal got it
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

/** The person's text as typed: the wrappers of a paste (`<pasted_content id="…">`) and reminders off, edges trimmed. */
export function personText(s: string): string {
  return s.replace(PASTED_OPEN_RE, '').replace(PASTED_CLOSE_RE, '').replace(REMINDER_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** The mark Claude Code puts into a message for each of its pictures: `[Image #3]` (the number counts the session's). */
const IMAGE_MARK_RE = /\[Image #\d+\]/g;

/**
 * A message's text without the marks of its pictures (and the spaces before them): the chat counts the pictures
 * (`images`) — «текст[Image #1]» → «текст», «[Image #1] вот экран» → «вот экран», pictures only → ''.
 */
export function withoutImageMarks(s: string): string {
  return s.replace(/[ \t]*\[Image #\d+\]/g, '').trim();
}

/**
 * What a slash command printed → its note. What the chat changes itself (the model, the depth of thinking) — one quiet
 * Russian line; /compact — nothing (the `compact` note tells it); anything else — Claude Code's own text, as printed.
 * Forms as seen in the journals of this machine (2.1.280–2.1.310).
 */
export function commandSaid(out: string): { note: ChatNoteKind; text: string } | null {
  if (!out || out === '(no content)' || /^Compacted\b/.test(out)) return null;
  // `Set model to \`Opus 5.5\` and saved as your default for new sessions with \`max\` effort`, `Set model to Opus 5.5 (claude-opus-5-5)`
  let m = /^Set model to (?:`([^`\n]+)`|([^\n(]+?)(?:\s*\([^)\n]*\))?(?=\s+and\b|\s*$|\s*·|\n))(?:[^\n]*?\bwith `?(\w+)`? effort)?/.exec(out);
  if (m) return { note: 'info', text: `Модель: ${(m[1] ?? m[2]).trim()}${m[3] ? `, глубина размышлений: ${effortWord(m[3])}` : ''}` };
  m = /^Kept model as `?([^`\n]+?)`?\s*$/.exec(out);
  if (m) return { note: 'info', text: `Модель не изменилась: ${m[1]}` };
  m = /^Set effort level to (\w+)/.exec(out);
  if (m) return { note: 'info', text: `Глубина размышлений: ${effortWord(m[1])}` };
  // the session's environment holds it (QED sets it for the board's sessions): /effort does not change it
  m = /^CLAUDE_CODE_EFFORT_LEVEL=(\w+) overrides this session/.exec(out);
  if (m) return { note: 'info', text: `Глубина размышлений не изменилась — её задаёт CLAUDE_CODE_EFFORT_LEVEL: ${effortWord(m[1])}` };
  return { note: 'command', text: clip(out) };
}

function effortWord(level: string): string {
  return (EFFORT_LABEL as Record<string, string>)[level.toLowerCase()] ?? level;
}

/** A command's output for a note: no terminal colors, no blank edges. */
function cleanOutput(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').trim();
}

/** The neutralising note Claude Code puts before an agent's answer that looks like instructions — not the answer. */
function harnessOff(s: string): string {
  return s.replace(/^\s*\[harness:[^\]\n]*\]\s*/, '');
}

/**
 * The end Claude Code puts on a teammate's answer it cut (an agent started with a name; 2.1.310): the idle notice
 * carries the first 4000 characters and `\n[result truncated — ask the agent for the rest via SendMessage]` (or
 * `\n[result truncated]`); several answers delivered at once over 16 000 characters are replaced by the mark alone.
 */
const CUT_MARK_RE = /(?:^|\n)\[result truncated(?: — [^\]\n]*)?\]\s*$/;

/** An agent's answer Claude Code cut → what reached the session, without the mark ('' — nothing of it); null — whole. */
export function cutAnswer(text: string): string | null {
  const m = CUT_MARK_RE.exec(text);
  return m ? text.slice(0, m.index).trimEnd() : null;
}

const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The longest text an item carries: a longer one keeps its start and its end with «…» between (an output ends with what matters). */
export function clip(text: string, max = CHAT_TEXT_MAX): string {
  if (text.length <= max) return text;
  const tailLen = Math.floor(max / 4);
  let head = max - tailLen - 3;
  let tail = text.length - tailLen;
  if (isLow(text.charCodeAt(head))) head--; // never split a surrogate pair
  if (isLow(text.charCodeAt(tail))) tail++;
  return `${text.slice(0, head)}\n…\n${text.slice(tail)}`;
}

/** The start of a text, at most `max` long (a new file: its start tells what it is). */
export function head(text: string, max = CHAT_TEXT_MAX): string {
  if (text.length <= max) return text;
  let end = max - 2;
  if (isLow(text.charCodeAt(end))) end--;
  return `${text.slice(0, end)}\n…`;
}

/** The text of `<name>…</name>` in `s` (the first one). */
function tag(name: string, s: string): string | undefined {
  const open = `<${name}>`;
  const i = s.indexOf(open);
  if (i < 0) return undefined;
  const j = s.indexOf(`</${name}>`, i + open.length);
  return j < 0 ? s.slice(i + open.length) : s.slice(i + open.length, j);
}

/** Text of a content: a string, or blocks `{type: 'text'}` joined by lines (pictures — a mark). */
function blocksText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .map((b) => (isObj(b) ? (b.type === 'text' ? str(b.text) : b.type === 'image' ? '[картинка]' : '') : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * What Claude Code puts around an agent's report in its call's result (2.1.319+, `harnessNoteCount`): a block of the
 * tools it used before the report, and its notes for Claude (`[Harness note, not part of the agent's report: …]`).
 */
const TOOLS_USED_RE = /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const HARNESS_NOTE_RE = /^\s*\[Harness note, not part of the agent's report:[\s\S]*\]\s*$/;

/** An agent's own report from `toolUseResult.content` of its call: without the blocks Claude Code adds for Claude. */
function reportText(c: unknown): string {
  const blocks = Array.isArray(c) ? c.filter((b) => !(isObj(b) && b.type === 'text' && HARNESS_NOTE_RE.test(str(b.text)))) : c;
  return blocksText(blocks).replace(TOOLS_USED_RE, '').trim();
}

/**
 * What a tool returned, for a person: no reminders, no `<tool_use_error>` wrapper, no hand-back frame of an agent, no
 * note Claude Code adds for Claude after a refusal (`Note: The user's next message may contain a correction…`).
 */
export function resultText(c: unknown): string {
  let t = blocksText(c).replace(REMINDER_RE, '').replace(TOOLS_USED_RE, '');
  t = t.replace(/<\/?tool_use_error>/g, '').replace(/\n+Note: The user's next message may contain a correction[\s\S]*$/, '');
  if (t.startsWith('[Subagent hand-back]')) {
    const i = t.indexOf('The report follows:\n');
    if (i >= 0) t = t.slice(i + 'The report follows:\n'.length).replace(/^ {2}/gm, '');
  }
  return t.replace(/\r\n?/g, '\n').trim();
}

/** `toolUseResult.answers` of AskUserQuestion: question → answer (several chosen — joined by «, »). */
function answersOf(a: Obj): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [q, v] of Object.entries(a)) {
    if (typeof v === 'string') out[q] = v;
    else if (Array.isArray(v)) out[q] = v.filter((x) => typeof x === 'string').join(', ');
  }
  return out;
}

/**
 * The answers of AskUserQuestion from its result's text, when the journal has no `toolUseResult.answers`:
 * `…answered: "Q1"="A1", "Q2"="A2". You can now…` — read by the questions asked (an answer may hold quotes).
 */
export function answersFromText(text: string, questions: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const q of questions) {
    const key = `"${q}"="`;
    const i = text.indexOf(key);
    if (i < 0) continue;
    const from = i + key.length;
    let end = -1;
    for (const other of questions) {
      if (other === q) continue;
      const j = text.indexOf(`", "${other}"="`, from);
      if (j >= 0 && (end < 0 || j < end)) end = j;
    }
    if (end < 0) end = text.indexOf('".', from);
    if (end < 0) end = text.length;
    out[q] = text.slice(from, end);
  }
  return Object.keys(out).length ? out : undefined;
}

/** AskUserQuestion's input → the questions, as the chat shows them. */
export function questionsOf(input: Obj): ChatQuestion[] {
  const qs = Array.isArray(input.questions) ? input.questions : [];
  return qs.filter(isObj).map((q) => ({
    question: str(q.question),
    header: str(q.header),
    multiSelect: q.multiSelect === true,
    options: (Array.isArray(q.options) ? q.options : []).filter(isObj).map((op) => ({ label: str(op.label), description: str(op.description) })),
  }));
}

/** ExitPlanMode's plan from its approval's text (`## Approved Plan:` …), for an input without `plan`. */
export function planFromResult(text: string): string {
  const m = /##\s*Approved Plan[^\n]*:\s*\n([\s\S]*)$/.exec(text);
  return m?.[1]?.trim() ?? '';
}

// ---------- tool calls for a person ------------------------------------------------------------

/** A path relative to the session's folder when it lies inside it (`src/app.ts`), else as given. */
export function relPath(p: string, cwd: string): string {
  if (!p) return '';
  const lib = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd || p) ? path.win32 : path.posix;
  if (!cwd || !lib.isAbsolute(p)) return p;
  const r = lib.relative(cwd, p);
  if (!r) return '.';
  if (r === '..' || r.startsWith(`..${lib.sep}`) || r.startsWith('../') || lib.isAbsolute(r)) return p;
  return r.split(lib.sep).join('/');
}

const firstLine = (s: string) => s.split('\n').find((l) => l.trim()) ?? '';

/** Keys whose value names a call best, for a tool the chat does not know (MCP servers…). */
const TITLE_KEYS = ['description', 'desc', 'command', 'query', 'url', 'file_path', 'path', 'pattern', 'subject', 'name', 'expression', 'action', 'prompt', 'message', 'text'];

/** One line for a person: the command, the file (relative to the session's folder), the pattern, the address. */
export function toolTitle(name: string, input: Obj, cwd: string): string {
  const s = (k: string) => str(input[k]);
  const rel = (p: string) => relPath(p, cwd);
  let t: string;
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      t = firstLine(s('command'));
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return pathTitle(rel(s('file_path') || s('path')));
    case 'NotebookEdit':
      return pathTitle(rel(s('notebook_path')));
    case 'Grep':
    case 'Glob':
      t = s('pattern');
      break;
    case 'WebFetch':
      t = s('url');
      break;
    case 'WebSearch':
    case 'ToolSearch':
      t = s('query');
      break;
    case 'Skill':
      t = [s('skill'), firstLine(s('args'))].filter(Boolean).join(' ');
      break;
    case 'Agent':
    case 'Task':
      t = s('description');
      break;
    case 'TodoWrite':
      t = todoTitle(input.todos);
      break;
    case 'TaskCreate':
      t = s('subject');
      break;
    case 'TaskUpdate':
      t = [s('taskId'), TASK_STATUS[s('status')] ?? s('status')].filter(Boolean).join(' · ');
      break;
    case 'TaskGet':
    case 'TaskOutput':
    case 'TaskStop':
    case 'BashOutput':
    case 'KillShell':
      t = s('taskId') || s('task_id') || s('bash_id') || s('shell_id');
      break;
    case 'SendMessage':
      t = [s('to'), s('summary') || firstLine(s('message'))].filter(Boolean).join(': ');
      break;
    case 'mcp__qed__send_to_agent':
      t = firstLine(s('message'));
      break;
    case 'Monitor':
      t = s('description') || firstLine(s('command'));
      break;
    case 'ScheduleWakeup':
      t = s('reason');
      break;
    case 'CronCreate':
      t = [s('cron'), firstLine(s('prompt'))].filter(Boolean).join(' · ');
      break;
    case 'AskUserQuestion':
      t = questionsOf(input)[0]?.question ?? '';
      break;
    case 'SendUserFile':
    case 'mcp__qed__attach_file':
      // the caption; without one — the names of the files sent (not its `status`, the first other string)
      t = firstLine(s('caption')) || (Array.isArray(input.files) ? input.files.filter((f): f is string => typeof f === 'string').map((f) => path.posix.basename(f.replace(/\\/g, '/'))).join(', ') : '');
      break;
    case 'ExitPlanMode':
      t = firstLine(s('plan')).replace(/^#+\s*/, '');
      break;
    default: {
      const key = TITLE_KEYS.find((k) => typeof input[k] === 'string' && (input[k] as string).trim());
      t = key ? firstLine(s(key)) : (Object.values(input).find((v): v is string => typeof v === 'string' && !!v.trim()) ?? '');
      if (!key) t = firstLine(t);
    }
  }
  return shorten(t, TITLE_MAX);
}

/** A long path keeps its end — the file — not its start: `…/terminal/agent/session.py`. */
function pathTitle(p: string): string {
  return p.length <= TITLE_MAX ? p : `…${p.slice(p.length - TITLE_MAX + 1)}`;
}

const TASK_STATUS: Record<string, string> = { pending: 'ждёт', in_progress: 'в работе', completed: 'закрыт', deleted: 'удалён' };
const TODO_MARK: Record<string, string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };

function todoTitle(todos: unknown): string {
  if (!Array.isArray(todos)) return '';
  const list = todos.filter(isObj);
  const now = list.find((t) => t.status === 'in_progress');
  if (now) return str(now.activeForm) || str(now.content);
  return `${list.filter((t) => t.status === 'completed').length} из ${list.length}`;
}

/** What a call does in full (the whole command, a search with its folder), or the file edit it makes. */
export function toolDetail(name: string, input: Obj, cwd: string): Pick<ChatToolItem, 'detail' | 'diff'> {
  const s = (k: string) => str(input[k]);
  const rel = (p: string) => relPath(p, cwd);
  const lines = (...xs: Array<string | false | undefined>) => clip(xs.filter((x): x is string => !!x && !!x.trim()).join('\n'));
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return { detail: lines(s('description') && `${s('description')}\n`, s('command'), input.run_in_background === true && '\n(в фоне)') };
    case 'Read': {
      const offset = num(input.offset);
      const limit = num(input.limit);
      const range =
        offset !== undefined && limit !== undefined
          ? `строки ${offset}–${offset + limit - 1}`
          : offset !== undefined
            ? `с ${offset}-й строки`
            : limit !== undefined
              ? `первые ${limit} строк`
              : '';
      return { detail: lines(rel(s('file_path')), range, s('pages') && `страницы ${s('pages')}`) };
    }
    case 'Write':
      return { diff: { path: rel(s('file_path') || s('path')), removed: '', added: head(s('content')) } };
    case 'Edit':
      return {
        diff: { path: rel(s('file_path')), removed: clip(s('old_string')), added: clip(s('new_string')) },
        ...(input.replace_all === true && { detail: 'заменить везде' }),
      };
    case 'MultiEdit': {
      const edits = (Array.isArray(input.edits) ? input.edits : []).filter(isObj);
      return {
        diff: {
          path: rel(s('file_path')),
          removed: clip(edits.map((e) => str(e.old_string)).join('\n⋯\n')),
          added: clip(edits.map((e) => str(e.new_string)).join('\n⋯\n')),
        },
      };
    }
    case 'NotebookEdit':
      return { diff: { path: rel(s('notebook_path')), removed: '', added: clip(s('new_source')) }, detail: lines(s('edit_mode'), s('cell_id')) || undefined };
    case 'Grep':
      return { detail: lines(s('pattern'), s('path') && `в ${rel(s('path'))}`, s('glob') && `файлы: ${s('glob')}`, s('type') && `тип: ${s('type')}`) };
    case 'Glob':
      return { detail: lines(s('pattern'), s('path') && `в ${rel(s('path'))}`) };
    case 'WebFetch':
      return { detail: lines(s('url'), s('prompt') && `\n${s('prompt')}`) };
    case 'WebSearch':
      return { detail: lines(s('query'), Array.isArray(input.allowed_domains) && `сайты: ${input.allowed_domains.join(', ')}`) };
    case 'Skill':
      return { detail: lines(s('skill'), s('args')) };
    case 'TodoWrite': {
      const todos = (Array.isArray(input.todos) ? input.todos : []).filter(isObj);
      return { detail: lines(...todos.map((t) => `${TODO_MARK[str(t.status)] ?? '[ ]'} ${str(t.content)}`)) };
    }
    case 'TaskCreate':
      return { detail: lines(s('subject'), s('description')) };
    case 'SendMessage':
      return { detail: lines(s('to') && `кому: ${s('to')}`, s('message')) };
    case 'Monitor':
      return { detail: lines(s('description'), s('command')) };
    default: {
      const json = JSON.stringify(input, (_k, v: unknown) => (typeof v === 'string' && v.length > 500 ? `${v.slice(0, 500)}…` : v), 1);
      return json && json !== '{}' ? { detail: clip(json) } : {};
    }
  }
}

// ---------- small things -----------------------------------------------------------------------

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
