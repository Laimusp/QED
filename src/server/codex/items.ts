/**
 * One item of a Codex thread → the rows of a board's chat (T-229). The item is a `ThreadItem` of Codex's app-server
 * (Codex CLI 0.170, `codex app-server generate-ts` v2/ThreadItem.ts): the same in its notifications (`item/started`,
 * `item/completed`) and in its history (`thread/items/list`); the rows are the chat's own (`ChatItem`, shared/api.ts
 * «the chat of a session»). Codex's actions take the names of Claude Code's tools, so the board labels and draws them
 * as it does Claude's: a command → `Bash`, a file edit → `Edit` / `Write` with its diff, a tool of an MCP server →
 * `mcp__<server>__<tool>`, a subagent → an agent row. Pure: what the chat knows besides the item (the session's folder,
 * the output kept from deltas, the state of an agent) comes in `MapContext`.
 *
 * Read only what is known: a field of another shape gives nothing, an item of an unknown kind gives no row.
 * Shapes checked against the live recordings of 18.11 (fixtures/codex/*.jsonl): the command is a POSIX-quoted line
 * with Codex's PowerShell around it (`"C:\\…\\powershell.exe" -Command '…'`), the diff of an edit a unified diff
 * without file headers, the token counts cumulative per thread.
 */
import path from 'node:path';
import type {
  ChatAgentItem,
  ChatAgentState,
  ChatFile,
  ChatItem,
  ChatNoteItem,
  ChatTextItem,
  ChatToolItem,
  ChatToolStatus,
  ChatUserItem,
  TokenCount,
} from '../../shared/api.js';
import { oneLine, shorten, toolLabel } from '../../shared/labels.js';
import { isRawPeerEnvelope, preservePeerEnvelopeOrClip } from '../../shared/peer.js';
import { extractAsyncQuestions, parseCodexQuestionReplyText, stripAsyncQuestionEcho } from '../../shared/quick-reply.js';
import { CHAT_MESSAGE_MAX, TITLE_MAX, clip, head, personText, relPath, resultText, toolDetail, toolTitle, withoutImageMarks } from '../chat/parse.js';
import { isCodexGeneratedImageExt } from '../chat/attachments.js';
import { extractAttachedFiles } from '../chat/uploads.js';

type Obj = Record<string, unknown>;

/** What a row of an agent shows of it (`ChatAgent`), as the chat knows the agent now. */
export interface AgentView {
  state: ChatAgentState;
  type: string;
  /** its task, short: what a row addressing it names it by */
  name: string;
}

export interface MapContext {
  /** the session's folder: paths are shown relative to it */
  cwd: string;
  /** the item ended: `item/completed`, or a history item with its end time */
  done: boolean;
  /** ISO time for an item that carries none */
  at: string;
  /** a command's output as its `item/commandExecution/outputDelta` told it (the item may carry none) */
  output?: string;
  /** the files a text names (files.ts `findFiles`): the session's own texts only — absent for an agent's */
  files?: (text: string, cwd: string) => ChatFile[];
  /** the files a call made for the person (files.ts `sentFiles`): a generated picture; absent — none */
  sent?: (paths: unknown, cwd: string) => ChatFile[];
  /** an agent of the session by its thread */
  agent?: (thread: string) => AgentView | undefined;
}

/**
 * The kinds of items that are a call of Codex (a step of an agent): commands, edits, tools, searches, agents. A
 * `subAgentActivity` counts by its row only — a spawn (`started`), a new task (`interacted`); its other kinds show none.
 */
const CALLS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration', 'sleep', 'collabAgentToolCall', 'subAgentActivity']);

export function isCall(type: unknown): boolean {
  return typeof type === 'string' && CALLS.has(type);
}

/** Codex's item → its rows (none: reasoning, a hook's prompt, an item of no known kind, an empty text). */
export function mapItem(raw: unknown, ctx: MapContext): ChatItem[] {
  if (!isObj(raw)) return [];
  const id = str(raw.id);
  if (!id) return [];
  const at = itemAt(raw, ctx.at);
  switch (raw.type) {
    case 'userMessage': {
      const u = userItem(raw, id, at);
      return u ? [u] : [];
    }
    case 'agentMessage': {
      const rawText = str(raw.text);
      const asyncQuestions = extractAsyncQuestions(raw);
      if (asyncQuestions.length) {
        const cleaned = stripAsyncQuestionEcho(rawText, asyncQuestions);
        const files = ctx.files?.(rawText, ctx.cwd) ?? [];
        const t: ChatTextItem = { kind: 'text', id, at, text: clip(cleaned.text, CHAT_MESSAGE_MAX), questions: cleaned.questions };
        if (files.length) t.files = files;
        return [t];
      }
      if (!rawText.trim()) return [];
      const files = ctx.files?.(rawText, ctx.cwd) ?? [];
      const t: ChatTextItem = { kind: 'text', id, at, text: clip(rawText, CHAT_MESSAGE_MAX) };
      if (files.length) t.files = files;
      return [t];
    }
    case 'plan': {
      // `plan` — the plan Codex proposes in its plan mode (markdown), not a list of steps: a text of its own
      const text = str(raw.text);
      if (!text.trim()) return [];
      const files = ctx.files?.(text, ctx.cwd) ?? [];
      const t: ChatTextItem = { kind: 'text', id, at, text: clip(text, CHAT_MESSAGE_MAX) };
      if (files.length) t.files = files;
      return [t];
    }
    case 'commandExecution':
      return [commandItem(raw, id, at, ctx)];
    case 'fileChange':
      return fileItems(raw, id, at, ctx);
    case 'mcpToolCall':
      return [mcpItem(raw, id, at, ctx)];
    case 'dynamicToolCall':
      return [dynamicItem(raw, id, at, ctx)];
    case 'webSearch':
      return [searchItem(raw, id, at, ctx)];
    case 'imageView': {
      const input = { file_path: str(raw.path) };
      return [{ kind: 'tool', id, at, name: 'Read', title: toolTitle('Read', input, ctx.cwd), status: ctx.done ? 'ok' : 'running', ...toolDetail('Read', input, ctx.cwd) }];
    }
    case 'imageGeneration':
      return [imageItem(raw, id, at, ctx)];
    case 'sleep': {
      const ms = num(raw.durationMs);
      const title = ms === undefined ? '' : ms < 1000 ? `${ms} мс` : `${Math.round(ms / 1000)} с`;
      return [{ kind: 'tool', id, at, name: 'ScheduleWakeup', title, status: ctx.done ? 'ok' : 'running' }];
    }
    case 'collabAgentToolCall':
      return [collabItem(raw, id, at, ctx)];
    case 'subAgentActivity': {
      const a = activityItem(raw, id, at, ctx);
      return a ? [a] : [];
    }
    case 'contextCompaction':
      return ctx.done ? [{ kind: 'note', id, at, note: 'compact', text: COMPACT_TEXT }] : [];
    case 'enteredReviewMode': {
      const review = oneLine(str(raw.review));
      return [{ kind: 'note', id, at, note: 'info', text: review ? `Codex проверяет: ${shorten(review, 300)}` : 'Codex проверяет правки' }];
    }
    case 'exitedReviewMode': {
      // what the review found is the text of the item [гипотеза: the rendered review, as Codex's terminal shows it]
      const review = str(raw.review);
      const out: ChatItem[] = [{ kind: 'note', id, at, note: 'info', text: 'Проверка окончена' }];
      if (review.trim()) out.push({ kind: 'text', id: `${id}:text`, at, text: clip(review, CHAT_MESSAGE_MAX) });
      return out;
    }
    default:
      // reasoning, hookPrompt, functionCallOutput, unknown kinds
      return [];
  }
}

// ---------- the person's message ----------------------------------------------------------------------------------

/** A skill named in the message, as Codex's terminal sends one: `$name args` (session.ts `turnInput`). */
const SKILL_RE = /^\$[A-Za-z][\w:.-]*(?:\s|$)/;

function userItem(raw: Obj, id: string, at: string): ChatUserItem | null {
  const parts = (Array.isArray(raw.content) ? raw.content : []).filter(isObj);
  const typed = parts
    .filter((p) => p.type === 'text')
    .map((p) => str(p.text))
    .join('\n');
  const images = parts.filter((p) => p.type === 'image' || p.type === 'localImage').length;
  const skill = parts.some((p) => p.type === 'skill');
  if (isRawPeerEnvelope(typed.trim())) {
    const u: ChatUserItem = { kind: 'user', id, at, text: typed.trim() };
    if (images) u.images = images;
    return u;
  }
  let text = personText(typed);
  if (images) text = withoutImageMarks(text);
  // a skill the board sent as «/name …» goes to Codex as `$name …`: the chat shows it as the person typed it, as Claude's
  if (skill && SKILL_RE.test(text)) text = `/${text.slice(1)}`;
  const parsed = parseCodexQuestionReplyText(text);
  const extracted = extractAttachedFiles(parsed.text);
  text = extracted.text;
  const files = extracted.files;
  // an empty input (the turn QED starts after a Stop's block: `input: []`) is no message of the person
  if (!text && !images && !files.length) return null;
  const u: ChatUserItem = { kind: 'user', id, at, text: preservePeerEnvelopeOrClip(text, CHAT_MESSAGE_MAX, clip) };
  if (parsed.replies.length) u.questionReplies = parsed.replies;
  if (!parsed.replies.length && !files.length && (skill || text.startsWith('/') || SKILL_RE.test(text))) u.command = true;
  if (images) u.images = images;
  if (files.length) u.files = files;
  return u;
}

// ---------- commands -----------------------------------------------------------------------------------------------

/**
 * A command line as Codex shows it — argv joined with POSIX quoting (Rust `shlex`: `'…'`, `"…"` with `\\` `\"` `\$`
 * escapes, a word glued of both: `"a"'$b'`) → the words; null — the quotes do not close.
 */
export function shellSplit(s: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let word = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      cur += s.slice(i + 1, j);
      word = true;
      i = j + 1;
    } else if (c === '"') {
      i++;
      let closed = false;
      while (i < s.length) {
        const d = s[i];
        if (d === '\\' && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
          cur += s[i + 1];
          i += 2;
        } else if (d === '"') {
          closed = true;
          i++;
          break;
        } else {
          cur += d;
          i++;
        }
      }
      if (!closed) return null;
      word = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[i + 1];
      word = true;
      i += 2;
    } else if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (word) out.push(cur);
      cur = '';
      word = false;
      i++;
    } else {
      cur += c;
      word = true;
      i++;
    }
  }
  if (word) out.push(cur);
  return out;
}

/**
 * The script inside the shell Codex runs it with: `"C:\\…\\powershell.exe" -Command 'Get-Content x'` → `Get-Content x`
 * (also pwsh, `bash -lc '…'`, `cmd /c …`); another line — as it is.
 */
export function unwrapShell(command: string): string {
  const argv = shellSplit(command);
  if (!argv || argv.length < 2) return command;
  const exe = (argv[0].split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
  let at = -1;
  if (exe === 'powershell' || exe === 'pwsh') at = argv.findIndex((a, k) => k > 0 && /^-(?:c|command)$/i.test(a));
  else if (exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash') at = argv.findIndex((a, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(a));
  else if (exe === 'cmd') at = argv.findIndex((a, k) => k > 0 && /^\/c$/i.test(a));
  if (at < 0 || at + 1 >= argv.length) return command;
  return argv.slice(at + 1).join(' ');
}

// CSI, OSC and two-byte escapes: a command's output as the terminal got it (as parse.ts `cleanOutput`)
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

/** A command's output for a person: no terminal colours, `\r\n` as lines, no blank edges. */
export function cleanOutput(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').trim();
}

/** Resolves a read action's relative `path` against `commandExecution.cwd` when `cwd` is absolute. */
function resolveReadPath(file: string, itemCwd: string, sessionCwd: string): string {
  const lib = /^[A-Za-z]:[\\/]|^\\\\/.test(itemCwd || sessionCwd || file) ? path.win32 : path.posix;
  if (!itemCwd || !lib.isAbsolute(itemCwd) || lib.isAbsolute(file)) return file;
  return lib.resolve(itemCwd, file);
}

function commandItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem {
  const script = unwrapShell(str(raw.command));
  const rawActions = Array.isArray(raw.commandActions) ? raw.commandActions : [];
  const actions = rawActions.filter(isObj);
  const readPath = rawActions.length === 1 && actions.length === 1 && actions[0].type === 'read' ? str(actions[0].path).trim() : '';
  let status: ChatToolStatus;
  const exit = num(raw.exitCode);
  switch (raw.status) {
    case 'inProgress':
      status = 'running';
      break;
    case 'completed':
      status = exit !== undefined && exit !== 0 ? 'error' : 'ok';
      break;
    case 'failed':
    case 'declined':
      status = 'error';
      break;
    default:
      status = ctx.done ? 'ok' : 'running';
  }
  let t: ChatToolItem;
  if (readPath) {
    const input = { file_path: resolveReadPath(readPath, str(raw.cwd), ctx.cwd) };
    t = { kind: 'tool', id, at, name: 'Read', title: toolTitle('Read', input, ctx.cwd), status, ...toolDetail('Read', input, ctx.cwd) };
  } else {
    // the command as Codex parsed it (`cd x && …` without the `cd`); several parts — the script itself
    const parsed = actions.map((a) => str(a.command)).filter((c) => c.trim());
    const shown = parsed.length === 1 ? parsed[0] : script;
    t = { kind: 'tool', id, at, name: 'Bash', title: toolTitle('Bash', { command: shown }, ctx.cwd), status };
    const where = str(raw.cwd) ? relPath(str(raw.cwd), ctx.cwd) : '';
    const detail = clip(`${script}${where && where !== '.' ? `\n\nв ${where}` : ''}`);
    if (detail.trim()) t.detail = detail;
  }
  if (status !== 'running') {
    let out = cleanOutput(typeof raw.aggregatedOutput === 'string' ? raw.aggregatedOutput : (ctx.output ?? ''));
    if (exit !== undefined && exit !== 0) out = out ? `${out}\n(код выхода ${exit})` : `код выхода ${exit}`;
    if (out) t.result = clip(out);
  }
  const ms = msOf(raw);
  if (ms !== undefined) t.ms = ms;
  return t;
}

// ---------- file edits ---------------------------------------------------------------------------------------------

/** A unified diff (`@@ -1 +1 @@` hunks, file headers or not) → the lines it removed and added, the marks taken off. */
export function parseDiff(diff: string): { removed: string; added: string } {
  const removed: string[] = [];
  const added: string[] = [];
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let hunks = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      // the hunks of one file, as Claude's MultiEdit shows its edits: an unchanged mark between them
      if (hunks++ > 0) {
        removed.push('⋯');
        added.push('⋯');
      }
      continue;
    }
    if (!hunks) continue; // `diff --git`, `index`, `---`, `+++` before the first hunk
    if (line.startsWith('\\')) continue; // `\ No newline at end of file`
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
    else {
      // a line both keep (an empty one may come without its space)
      const same = line.startsWith(' ') ? line.slice(1) : line;
      removed.push(same);
      added.push(same);
    }
  }
  return { removed: removed.join('\n'), added: added.join('\n') };
}

const looksDiff = (s: string) => /^(?:@@ |--- |diff --git )/m.test(s);

/**
 * One row per file the edit touched (`<id>:<n>` when there are several). An added or deleted file's `diff` is its
 * content, an updated one's a unified diff (live 18.11, codex-cli 0.170, T-233) — a diff is read as one either way.
 */
function fileItems(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem[] {
  const changes = (Array.isArray(raw.changes) ? raw.changes : []).filter(isObj);
  const status = statusOf(raw.status, ctx.done);
  const ms = msOf(raw);
  return changes.map((c, n) => {
    const kind = isObj(c.kind) ? str(c.kind.type) : str(c.kind);
    const file = str(c.path);
    const rel = relPath(file, ctx.cwd);
    const text = str(c.diff);
    const t: ChatToolItem = { kind: 'tool', id: changes.length > 1 ? `${id}:${n}` : id, at, name: kind === 'add' ? 'Write' : 'Edit', title: toolTitle('Edit', { file_path: file }, ctx.cwd), status };
    if (kind === 'add') t.diff = { path: rel, removed: '', added: head(looksDiff(text) ? parseDiff(text).added : text) };
    else if (kind === 'delete') {
      t.diff = { path: rel, removed: clip(looksDiff(text) ? parseDiff(text).removed : text), added: '' };
      t.detail = 'файл удалён';
    } else {
      const d = parseDiff(text);
      t.diff = { path: rel, removed: clip(d.removed), added: clip(d.added) };
      const moved = isObj(c.kind) ? str(c.kind.move_path) : '';
      if (moved) t.detail = `перенесён в ${relPath(moved, ctx.cwd)}`;
    }
    if (ms !== undefined) t.ms = ms;
    return t;
  });
}

// ---------- tools --------------------------------------------------------------------------------------------------

/** The arguments of a tool as an object for `toolTitle`/`toolDetail`: another JSON value — under `arguments`. */
function argsOf(v: unknown): Obj {
  if (isObj(v)) return v;
  return v === null || v === undefined ? {} : { arguments: typeof v === 'string' ? v : JSON.stringify(v) };
}

function mcpItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem {
  const name = `mcp__${str(raw.server)}__${str(raw.tool)}`;
  const input = argsOf(raw.arguments);
  const error = isObj(raw.error) ? str(raw.error.message) : '';
  let status = statusOf(raw.status, ctx.done);
  if ((error || (isObj(raw.result) && raw.result.isError === true)) && status !== 'running') status = 'error';
  const t: ChatToolItem = { kind: 'tool', id, at, name, title: toolTitle(name, input, ctx.cwd), status, ...toolDetail(name, input, ctx.cwd) };
  if (status !== 'running') {
    let out = error;
    if (!out && isObj(raw.result)) {
      out = resultText(raw.result.content);
      if (!out && raw.result.structuredContent !== null && raw.result.structuredContent !== undefined) out = JSON.stringify(raw.result.structuredContent);
    }
    if (out) t.result = clip(out);
  }
  const ms = msOf(raw);
  if (ms !== undefined) t.ms = ms;
  return t;
}

function dynamicItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem {
  const tool = str(raw.tool) || 'tool';
  const name = str(raw.namespace) ? `${str(raw.namespace)}__${tool}` : tool;
  const input = argsOf(raw.arguments);
  let status = statusOf(raw.status, ctx.done);
  if (raw.success === false && status !== 'running') status = 'error';
  const t: ChatToolItem = { kind: 'tool', id, at, name, title: toolTitle(name, input, ctx.cwd), status, ...toolDetail(name, input, ctx.cwd) };
  const out = (Array.isArray(raw.contentItems) ? raw.contentItems : [])
    .filter(isObj)
    .map((c) => (c.type === 'inputText' ? str(c.text) : c.type === 'inputImage' ? '[картинка]' : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (out && status !== 'running') t.result = clip(out);
  const ms = msOf(raw);
  if (ms !== undefined) t.ms = ms;
  return t;
}

function searchItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem {
  const action = isObj(raw.action) ? raw.action : {};
  const kind = str(action.type);
  const status: ChatToolStatus = ctx.done ? 'ok' : 'running';
  if (kind === 'openPage' || kind === 'findInPage' || kind === 'open_page' || kind === 'find_in_page') {
    // a page opened (and looked through): as Claude's WebFetch
    const url = str(action.url);
    const pattern = str(action.pattern);
    const t: ChatToolItem = { kind: 'tool', id, at, name: 'WebFetch', title: toolTitle('WebFetch', { url }, ctx.cwd), status };
    const detail = [url, pattern && `найти: ${pattern}`].filter(Boolean).join('\n');
    if (detail) t.detail = clip(detail);
    return t;
  }
  const queries = (Array.isArray(action.queries) ? action.queries : []).filter((q): q is string => typeof q === 'string' && !!q.trim());
  const query = str(raw.query) || str(action.query) || queries.join(', ');
  const t: ChatToolItem = { kind: 'tool', id, at, name: 'WebSearch', title: toolTitle('WebSearch', { query }, ctx.cwd), status };
  const detail = queries.length > 1 ? queries.join('\n') : query;
  if (detail) t.detail = clip(detail);
  return t;
}

/** A picture Codex made: its words, the file it saved (a button under the row, as a file Claude sends). */
function imageItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatToolItem {
  const failure = isObj(raw.failure) ? raw.failure : null;
  const state = str(raw.status);
  const status: ChatToolStatus = failure || /fail|error|declin|interrupt|cancel/i.test(state) ? 'error' : ctx.done || /complet|succe|done/i.test(state) ? 'ok' : 'running';
  const prompt = str(raw.revisedPrompt);
  const t: ChatToolItem = { kind: 'tool', id, at, name: 'ImageGeneration', title: shorten(prompt, TITLE_MAX), status };
  if (prompt.trim()) t.detail = clip(prompt);
  if (failure) t.result = str(failure.type) === 'usageLimitExceeded' ? 'лимит на создание картинок исчерпан' : `не вышло: ${str(failure.type)}`;
  const saved = str(raw.savedPath);
  if (saved && status === 'ok') {
    const files = (ctx.sent?.([saved], ctx.cwd) ?? []).filter((f) => f.kind === 'image' && isCodexGeneratedImageExt(f.path));
    if (files.length) t.files = files;
  }
  return t;
}

// ---------- agents -------------------------------------------------------------------------------------------------

/** What the row and the list say of an agent: the first line of its task (`ChatAgent.description`). */
export function agentDescription(prompt: string): string {
  return shorten(prompt.split('\n').find((l) => l.trim()) ?? '', 120);
}

/** The task name of an agent of Codex's agents v2 — the last part of its path: `/root/dir_check` → `dir_check`. */
export function agentTaskName(agentPath: string): string {
  const parts = agentPath.split('/').filter((p) => p.trim());
  return parts.length > 1 || (parts.length === 1 && parts[0] !== 'root') ? parts[parts.length - 1] : '';
}

/**
 * `subAgentActivity` of Codex's agents v2 (codex-cli 0.170, `multi_agent_version: v2`, live 23.11): a spawn shows as the
 * agent's row — Codex tells it by this item alone (no `spawnAgent` call, no `thread/started`, its task encrypted:
 * named by its task name); a new task given to it (`followup_task`: `interacted`, no call item either) — a message
 * to it, as `followupTask` of agents v1; `interrupted`, `completed` are the agent's state, no row.
 */
function activityItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatItem | null {
  const agent = str(raw.agentThreadId);
  const view = agent ? ctx.agent?.(agent) : undefined;
  const name = agentDescription(agentTaskName(str(raw.agentPath)));
  if (raw.kind === 'interacted') return { kind: 'tool', id, at, name: 'SendMessage', title: shorten(view?.name || name || 'агент', TITLE_MAX), status: 'ok' };
  if (raw.kind !== 'started') return null;
  const a: ChatAgentItem = { kind: 'agent', id, at, description: name, type: view?.type ?? '', background: true, status: agentStatus(view?.state ?? 'running') };
  if (agent) a.agent = agent;
  return a;
}

/** Codex's word on an agent (`CollabAgentStatus`) → the chat's; undefined — it tells nothing (`notFound`). */
export function collabState(status: unknown): ChatAgentState | undefined {
  switch (status) {
    case 'pendingInit':
    case 'running':
      return 'running';
    case 'completed':
      return 'done';
    case 'errored':
      return 'failed';
    case 'interrupted':
    case 'shutdown':
      return 'stopped';
    default:
      return undefined;
  }
}

/** The end of a thread's turn → the state of the agent that thread is. */
export function turnState(status: unknown): ChatAgentState | undefined {
  switch (status) {
    case 'inProgress':
      return 'running';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'stopped';
    default:
      return undefined;
  }
}

/** An agent's row follows the agent, as Claude's Agent call does (conversation.ts `agentState`). */
function agentStatus(state: ChatAgentState): ChatToolStatus {
  return state === 'running' ? 'running' : state === 'done' ? 'ok' : 'error';
}

/**
 * `spawnAgent` → the agent's row (the agent itself is the chat's: `ChatAgent`, id — its thread); the other tools of
 * agents → a row of what they do to whom: waiting (`Agent`), a message (`SendMessage`), a stop (`TaskStop`).
 */
function collabItem(raw: Obj, id: string, at: string, ctx: MapContext): ChatItem {
  const tool = str(raw.tool);
  const receivers = (Array.isArray(raw.receiverThreadIds) ? raw.receiverThreadIds : []).filter((r): r is string => typeof r === 'string' && !!r);
  const states = isObj(raw.agentsStates) ? raw.agentsStates : {};
  if (tool === 'spawnAgent') {
    const agent = receivers[0];
    const view = agent ? ctx.agent?.(agent) : undefined;
    let status: ChatToolStatus;
    if (raw.status === 'failed' || raw.status === 'interrupted') status = 'error';
    else status = agentStatus(view?.state ?? collabState(agent && isObj(states[agent]) ? states[agent].status : undefined) ?? 'running');
    const a: ChatAgentItem = { kind: 'agent', id, at, description: agentDescription(str(raw.prompt)), type: view?.type ?? '', background: true, status };
    if (agent) a.agent = agent;
    return a;
  }
  const who = receivers.map((r) => ctx.agent?.(r)?.name || 'агент').join(', ');
  const prompt = str(raw.prompt);
  const said = prompt.split('\n').find((l) => l.trim()) ?? '';
  let name: string;
  let title: string;
  switch (tool) {
    case 'wait':
      name = 'Agent';
      title = who ? `ждёт: ${who}` : 'ждёт агентов';
      break;
    case 'sendInput':
    case 'sendMessage':
    case 'followupTask':
      name = 'SendMessage';
      title = [who, said].filter(Boolean).join(': ');
      break;
    case 'resumeAgent':
      name = 'Agent';
      title = `продолжает: ${who || 'агент'}`;
      break;
    case 'closeAgent':
    case 'interruptAgent':
      name = 'TaskStop';
      title = who || 'агент';
      break;
    case 'listAgents':
      name = 'Agent';
      title = 'список агентов';
      break;
    default:
      name = 'Agent';
      title = [tool, who].filter(Boolean).join(': ');
  }
  const t: ChatToolItem = { kind: 'tool', id, at, name, title: shorten(title, TITLE_MAX), status: statusOf(raw.status, ctx.done) };
  const detail = [who && `кому: ${who}`, prompt].filter(Boolean).join('\n');
  if (detail.trim()) t.detail = clip(detail);
  // what the agents said back (a wait's answer)
  const answers = receivers
    .map((r) => {
      const s = states[r];
      const msg = isObj(s) ? str(s.message).trim() : '';
      return msg ? (receivers.length > 1 ? `${ctx.agent?.(r)?.name || 'агент'}: ${msg}` : msg) : '';
    })
    .filter(Boolean)
    .join('\n\n');
  if (answers && t.status !== 'running') t.result = clip(answers);
  const ms = msOf(raw);
  if (ms !== undefined) t.ms = ms;
  return t;
}

/** One line of what an agent does now or did last (`ChatAgent.last`), from its newest row; undefined — none to tell. */
export function lastLine(item: ChatItem): string | undefined {
  switch (item.kind) {
    case 'tool':
      return item.title ? `${toolLabel(item.name)} · ${item.title}` : toolLabel(item.name);
    case 'agent':
      return item.description ? `${toolLabel('Agent')} · ${item.description}` : toolLabel('Agent');
    case 'text':
      return shorten(item.text || item.questions?.[0]?.title || '', 120) || undefined;
    default:
      return undefined;
  }
}

// ---------- turns, tokens ------------------------------------------------------------------------------------------

/** The note of Claude Code's compaction (parse.ts `compact_boundary`): the same line for Codex's. */
export const COMPACT_TEXT = 'Разговор сжат';
/** The note of Claude Code's «[Request interrupted by user]» (parse.ts): the same line for a stopped turn of Codex. */
export const INTERRUPTED_TEXT = 'Остановлено';

export interface TurnEnd {
  id: string;
  status: string;
  error?: { message?: string } | null;
  /** seconds, as Codex gives it */
  completedAt?: number | null;
}

/** A turn's end worth a line: stopped by the person, or failed (with Codex's words); null — none. */
export function turnNote(turn: TurnEnd, fallbackAt: string): ChatNoteItem | null {
  const at = typeof turn.completedAt === 'number' && turn.completedAt > 0 ? new Date(turn.completedAt * 1000).toISOString() : fallbackAt;
  if (turn.status === 'interrupted') return { kind: 'note', id: `interrupted:${turn.id}`, at, note: 'interrupted', text: INTERRUPTED_TEXT };
  if (turn.status === 'failed') {
    const why = oneLine(turn.error?.message ?? '') || 'ход оборвался';
    return { kind: 'note', id: `error:${turn.id}`, at, note: 'error', text: `Ошибка Codex: ${shorten(why, 400)}` };
  }
  return null;
}

/**
 * Codex's counts (`TokenUsageBreakdown`) → the chat's: its input counts the cached part too (16 600 in, 10 368 of them
 * from the cache — recording rich.jsonl), the output counts the reasoning (total = input + output there).
 */
export function tokenCount(b: unknown): Omit<TokenCount, 'requests'> {
  const o = isObj(b) ? b : {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const cached = n(o.cachedInputTokens);
  return { input: Math.max(0, n(o.inputTokens) - cached), output: n(o.outputTokens), cache_read: cached, cache_write: n(o.cacheWriteInputTokens) };
}

// ---------- small things -------------------------------------------------------------------------------------------

/** The ISO time of an item: when it started, else when it ended, else `fallback`. */
export function itemAt(item: Obj, fallback: string): string {
  const ms = num(item.startedAtMs) ?? num(item.completedAtMs);
  return ms !== undefined && ms > 0 ? new Date(ms).toISOString() : fallback;
}

/** How long an item took: its own `durationMs`, else its start to its end. */
function msOf(raw: Obj): number | undefined {
  const d = num(raw.durationMs);
  if (d !== undefined && d >= 0) return d;
  const a = num(raw.startedAtMs);
  const b = num(raw.completedAtMs);
  return a !== undefined && b !== undefined && b >= a ? b - a : undefined;
}

/** `inProgress` / `completed` / `failed` / `declined` / `interrupted` of a call; another word — by whether it ended. */
function statusOf(status: unknown, done: boolean): ChatToolStatus {
  switch (status) {
    case 'inProgress':
      return 'running';
    case 'completed':
      return 'ok';
    case 'failed':
    case 'declined':
    case 'interrupted':
      return 'error';
    default:
      return done ? 'ok' : 'running';
  }
}

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
