/**
 * One tool call of Antigravity → the rows of a board's chat (T-250). The call is what ACP tells of it (`session/update`
 * `tool_call`, then `tool_call_update`s — merged by the chat: the last word of each field counts): agy 1.5.14 gives its
 * own name (`name`), the arguments (`args` = `rawInput`, keys in agy's case: `CommandLine`, `Path`…), the state
 * (`pending` / `in_progress` / `completed` / `failed`), the kind (`edit` / `execute` / `other`…), the files (`locations`,
 * paths as `/C:/…`) and the result (`content`: `diff` parts of an edit with `oldText` / `newText`, `content` parts with
 * a text; `rawOutput.output` and `exit_code` of a command). Live recordings: `acp-probe/*.log` of 22.11 (see SPEC
 * SPEC §«Сессии, обработчики, живое состояние» «Сессия на Antigravity»).
 *
 * agy's actions take the names of Claude Code's tools, as Codex's do (codex/items.ts), so the board labels and draws
 * them as Claude's: a command → `Bash`, a file written → `Write`, an edit → `Edit` with its diff, a file read → `Read`,
 * a search → `Grep` / `Glob`, the web → `WebSearch` / `WebFetch`, a subagent → an agent row, a tool of an MCP server →
 * `mcp__<server>__<tool>`. A call of a name not known here keeps agy's own name. Pure: the session's folder comes in.
 */
import type { ChatAgentItem, ChatItem, ChatToolItem, ChatToolStatus } from '../../shared/api.js';
import { isAgyConversationId } from '../../shared/agypaths.js';
import { shorten } from '../../shared/labels.js';
import { CHAT_MESSAGE_MAX, TITLE_MAX, clip, head, relPath, toolDetail, toolTitle } from '../chat/parse.js';

type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** A path as agy tells it in `locations` and diffs (`/C:/Users/dev/…`) → the system's (`C:\Users\dev\…`); another — as it is. */
export function osPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const m = /^\/([A-Za-z]):(\/.*)?$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:${(m[2] ?? '/').replace(/\//g, '\\')}`;
  if (/^file:\/\/\//i.test(p)) return osPath(decodeURIComponent(p.slice(7)), platform);
  return p;
}

/** One call as the chat keeps it: the fields of `tool_call` with those of its updates over them. */
export interface AgyCall {
  id: string;
  name: string;
  args: Obj;
  status: string;
  kind: string;
  title: string;
  locations: string[];
  content: unknown[];
  rawOutput: Obj;
  /** ms of its first word and of its end */
  startMs: number;
  endMs?: number;
}

/** A call's fields from a `tool_call` / `tool_call_update` over what was known (`was`). */
export function mergeCall(was: AgyCall | undefined, u: Obj, atMs: number): AgyCall {
  const args = isObj(u.rawInput) ? u.rawInput : isObj(u.args) ? u.args : undefined;
  const locs = Array.isArray(u.locations) ? u.locations.filter(isObj).map((l) => osPath(str(l.path))).filter(Boolean) : undefined;
  const status = str(u.status) || was?.status || 'in_progress';
  const c: AgyCall = {
    id: str(u.toolCallId) || was?.id || '',
    name: str(u.name) || was?.name || '',
    args: args ?? was?.args ?? {},
    status,
    kind: str(u.kind) || was?.kind || '',
    title: str(u.title) || was?.title || '',
    locations: locs && locs.length ? locs : (was?.locations ?? []),
    content: Array.isArray(u.content) ? u.content : (was?.content ?? []),
    rawOutput: isObj(u.rawOutput) ? u.rawOutput : (was?.rawOutput ?? {}),
    startMs: was?.startMs ?? atMs,
  };
  if (status === 'completed' || status === 'failed') c.endMs = was?.endMs ?? atMs;
  return c;
}

export function callStatus(status: string): ChatToolStatus {
  return status === 'completed' ? 'ok' : status === 'failed' ? 'error' : 'running';
}

/** The first of the keys that holds a string (agy names one thing differently in different tools). */
function pick(o: Obj, ...keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

/** The first of the keys that holds a positive finite number (1-indexed line/page bounds). */
function posNum(o: Obj, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const raw = o[k];
    const v = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
    if (v !== undefined && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

/** The file of a call: its `locations`, else its arguments. */
function fileOf(c: AgyCall): string {
  return (
    c.locations[0] ||
    osPath(pick(c.args, 'AbsolutePath', 'TargetFile', 'Path', 'File', 'FilePath', 'path', 'file_path', 'AbsolutePathUri', 'absolutePathUri', 'AbsoluteUri', 'absoluteUri', 'Uri', 'uri'))
  );
}

/** `DocumentOptions` page bounds (`StartPage` / `EndPage`) → compact range label for `toolDetail('Read', ...)`. */
function pageRange(doc: Obj): string {
  const a = posNum(doc, 'StartPage', 'startPage', 'start_page');
  const b = posNum(doc, 'EndPage', 'endPage', 'end_page');
  if (a !== undefined && b !== undefined) return a === b ? String(a) : `${a}–${b}`;
  if (a !== undefined) return `${a}–`;
  if (b !== undefined) return `1–${b}`;
  return '';
}

/** Normalizes agy's read arguments (`StartLine`/`EndLine`, `offset`/`limit`, `DocumentOptions`) to Claude Code's `Read` input. */
function readInput(c: AgyCall): Obj {
  const input: Obj = { file_path: fileOf(c) };
  const start = posNum(c.args, 'StartLine', 'startLine', 'start_line', 'offset', 'Offset');
  const end = posNum(c.args, 'EndLine', 'endLine', 'end_line');
  const limit = posNum(c.args, 'limit', 'Limit');
  if (start !== undefined) input.offset = start;
  if (end !== undefined) {
    if (start !== undefined) {
      if (end >= start) input.limit = end - start + 1;
    } else {
      input.limit = end;
    }
  } else if (limit !== undefined) {
    input.limit = limit;
  }
  const doc = isObj(c.args.DocumentOptions) ? c.args.DocumentOptions : isObj(c.args.documentOptions) ? c.args.documentOptions : null;
  const pages = pick(c.args, 'pages', 'Pages') || (doc ? pageRange(doc) : '');
  if (pages) input.pages = pages;
  return input;
}

const STEP_OUTPUT_PREFIX_RE = /^(?:(?:Created At|Completed At): \d{4}-\d{2}-\d{2}T\S+(?:\r?\n|$)|Duration: (?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))+(?:\r?\n|$))+(?:\r?\n)?/;

/** Strips agy's leading `Created At` / `Completed At` / `Duration` metadata lines from tool output. */
export function stripStepOutputPrefixes(raw: string): string {
  if (!STEP_OUTPUT_PREFIX_RE.test(raw)) return raw;
  const cleaned = raw.replace(STEP_OUTPUT_PREFIX_RE, '');
  return cleaned.trim() ? cleaned : '';
}

/**
 * A command's output as agy gives it — «Created At: …\nCompleted At: …\nCommand exited with code 0.\n\nCommand output:\n
 * hi there» — without agy's head: the output itself; another text — as it is.
 */
export function commandOutput(raw: string): string {
  const m = /(?:^|\n)Command output:\n([\s\S]*)$/.exec(raw);
  if (m) return m[1].replace(/\s+$/, '');
  return raw.replace(/^(?:Created At:[^\n]*\n|Completed At:[^\n]*\n)+/, '').trim();
}

/** The text parts of a call's result (`content` parts of kind `content`). */
function contentText(c: AgyCall): string {
  return c.content
    .filter(isObj)
    .map((p) => (p.type === 'content' && isObj(p.content) ? str(p.content.text) : ''))
    .filter((t) => t.trim())
    .join('\n');
}

/** The diffs of an edit: one per file part, in order. */
function diffsOf(c: AgyCall): Array<{ path: string; oldText: string | null; newText: string }> {
  return c.content
    .filter(isObj)
    .filter((p) => p.type === 'diff')
    .map((p) => ({ path: osPath(str(p.path)), oldText: typeof p.oldText === 'string' ? p.oldText : null, newText: str(p.newText) }));
}

/** The names of agy's tools as the board knows Claude Code's. */
const WRITE = new Set(['write_file', 'write_to_file', 'create_file']);
const EDIT = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content', 'apply_patch']);
export const READ_TOOLS: ReadonlySet<string> = new Set(['view_file', 'read_file', 'view_file_outline', 'view_code_item', 'read_resource']);
const COMMAND_OUT = new Set(['command_status', 'send_command_input', 'read_terminal']);
const AGENTS = new Set(['invoke_subagent', 'browser_subagent']);

/** The call is a step of work (an agent's count of steps). */
export function isStep(c: AgyCall): boolean {
  return c.name !== 'ask_question';
}

export interface ItemContext {
  /** the session's folder: paths are shown relative to it */
  cwd: string;
  /** ISO time of the row */
  at: string;
  /** resolves transformed subagent prompt/message texts back to readable originals (T-367) */
  resolveText?: (raw: string, atIso?: string) => string;
}

/** An agy call → its rows (an `ask_question` is the chat's own card: none here). */
export function mapCall(c: AgyCall, ctx: ItemContext): ChatItem[] {
  if (!c.id) return [];
  const status = callStatus(c.status);
  const at = ctx.at;
  const ms = c.endMs !== undefined ? Math.max(0, c.endMs - c.startMs) : undefined;
  const withMs = (t: ChatToolItem): ChatToolItem => (ms !== undefined && status !== 'running' ? { ...t, ms } : t);
  const name = c.name;
  if (name === 'ask_question') return [];
  if (name === 'run_command' || c.kind === 'execute') {
    const command = pick(c.args, 'CommandLine', 'Command', 'command') || c.title;
    const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: 'Bash', title: toolTitle('Bash', { command }, ctx.cwd), status };
    const where = pick(c.args, 'Cwd', 'cwd');
    const summary = pick(c.args, 'toolSummary');
    const detail = clip([summary && `${summary}\n`, command, where && relPath(osPath(where), ctx.cwd) !== '.' && `\nв ${relPath(osPath(where), ctx.cwd)}`].filter(Boolean).join('\n'));
    if (detail.trim()) t.detail = detail;
    if (status !== 'running') {
      const exit = num(c.rawOutput.exit_code);
      let out = commandOutput(str(c.rawOutput.output) || contentText(c));
      if (exit !== undefined && exit !== 0) {
        t.status = 'error';
        out = out ? `${out}\n(код выхода ${exit})` : `код выхода ${exit}`;
      }
      if (out.trim()) t.result = clip(out);
    }
    return [withMs(t)];
  }
  if (COMMAND_OUT.has(name)) {
    const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: 'BashOutput', title: shorten(pick(c.args, 'CommandId', 'Input', 'toolSummary'), TITLE_MAX), status };
    const out = commandOutput(str(c.rawOutput.output) || contentText(c));
    if (out.trim() && status !== 'running') t.result = clip(out);
    return [withMs(t)];
  }
  if (WRITE.has(name) || EDIT.has(name) || name === 'delete_file' || (c.kind === 'edit' && diffsOf(c).length)) {
    return editItems(c, ctx, status).map(withMs);
  }
  if (READ_TOOLS.has(name) || c.kind === 'read') {
    const input = readInput(c);
    const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: 'Read', title: toolTitle('Read', input, ctx.cwd), status, ...toolDetail('Read', input, ctx.cwd) };
    return [withMs(resultOf(t, c))];
  }
  if (name === 'grep_search' || name === 'search_in_file' || name === 'codebase_search') {
    const pattern = pick(c.args, 'Query', 'Pattern', 'query', 'pattern');
    const where = osPath(pick(c.args, 'SearchPath', 'SearchDirectory', 'AbsolutePath', 'Path'));
    const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: 'Grep', title: toolTitle('Grep', { pattern }, ctx.cwd), status };
    const detail = [pattern, where && `в ${relPath(where, ctx.cwd)}`].filter(Boolean).join('\n');
    if (detail) t.detail = clip(detail);
    return [withMs(resultOf(t, c))];
  }
  if (name === 'find_by_name' || name === 'list_dir') {
    const dir = osPath(pick(c.args, 'SearchDirectory', 'DirectoryPath', 'Path', 'AbsolutePath'));
    const pattern = pick(c.args, 'Pattern', 'pattern') || (dir ? relPath(dir, ctx.cwd) : '');
    const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: 'Glob', title: toolTitle('Glob', { pattern }, ctx.cwd), status };
    if (dir) t.detail = `в ${relPath(dir, ctx.cwd)}`;
    return [withMs(resultOf(t, c))];
  }
  if (name === 'search_web') {
    const query = pick(c.args, 'query', 'Query');
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'WebSearch', title: toolTitle('WebSearch', { query }, ctx.cwd), status, ...(query ? { detail: clip(query) } : {}) }, c))];
  }
  if (name === 'read_url_content') {
    const url = pick(c.args, 'Url', 'url');
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'WebFetch', title: toolTitle('WebFetch', { url }, ctx.cwd), status, ...(url ? { detail: clip(url) } : {}) }, c))];
  }
  if (AGENTS.has(name)) {
    const a: ChatAgentItem = { kind: 'agent', id: c.id, at, description: agentDescription(c, ctx.resolveText, at), type: name === 'browser_subagent' ? 'browser' : pick(c.args, 'Name', 'AgentName', 'SubagentName', 'name'), background: false, status, agent: c.id };
    return [a];
  }
  if (name === 'send_message' || name === 'manage_inbox') {
    // a subagent's word to its parent names it by its conversation (a UUID, live 23.11): the message says enough
    const who = pick(c.args, 'Recipient', 'To', 'AgentName', 'Name');
    const to = isAgyConversationId(who) ? '' : who;
    const rawSaid = pick(c.args, 'Message', 'Content', 'message');
    const said = rawSaid && ctx.resolveText ? ctx.resolveText(rawSaid, at) : rawSaid;
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'SendMessage', title: shorten([to, said.split('\n')[0]].filter(Boolean).join(': '), TITLE_MAX), status, ...(said ? { detail: clip(said) } : {}) }, c))];
  }
  if (name === 'define_subagent' || name === 'manage_subagents') {
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'Agent', title: shorten(pick(c.args, 'Name', 'Action', 'Description') || c.title, TITLE_MAX), status }, c))];
  }
  if (name === 'generate_image') {
    const prompt = pick(c.args, 'Prompt', 'prompt', 'Description');
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'ImageGeneration', title: shorten(prompt, TITLE_MAX), status, ...(prompt ? { detail: clip(prompt) } : {}) }, c))];
  }
  if (name === 'run_workflow') {
    return [withMs(resultOf({ kind: 'tool', id: c.id, at, name: 'Workflow', title: shorten(pick(c.args, 'Name', 'Workflow', 'WorkflowName') || c.title, TITLE_MAX), status }, c))];
  }
  const mcp = mcpName(c);
  const rawInput = isObj(c.args.Arguments) ? c.args.Arguments : isObj(c.args.arguments) ? c.args.arguments : c.args;
  const resolvedInput =
    name === 'swarm' && ctx.resolveText
      ? {
          ...rawInput,
          ...(typeof rawInput.brief === 'string' && rawInput.brief ? { brief: ctx.resolveText(rawInput.brief, at) } : {}),
          ...(Array.isArray(rawInput.tasks)
            ? { tasks: rawInput.tasks.map((x) => (typeof x === 'string' && x ? ctx.resolveText!(x, at) : x)) }
            : {}),
        }
      : rawInput;
  const input = lowerKeys(resolvedInput);
  const shown = mcp ?? (name || 'tool');
  const t: ChatToolItem = { kind: 'tool', id: c.id, at, name: shown, title: toolTitle(shown, input, ctx.cwd) || shorten(c.title, TITLE_MAX), status, ...toolDetail(shown, input, ctx.cwd) };
  return [withMs(resultOf(t, c))];
}

/** A call's result text (not a command's): its `content` text, else `rawOutput.output`. */
function resultOf(t: ChatToolItem, c: AgyCall): ChatToolItem {
  if (t.status === 'running') return t;
  const raw = contentText(c) || str(c.rawOutput.output) || str(c.rawOutput.error);
  const out = raw ? stripStepOutputPrefixes(raw) : '';
  return out.trim() ? { ...t, result: clip(out) } : t;
}

/** A tool of an MCP server: `mcp__<server>__<tool>` from agy's `call_mcp_tool` args, double-underscore name, or live `mcp_qed_<tool>` format (agy 1.5.x, T-307). */
function mcpName(c: AgyCall): string | null {
  const server = pick(c.args, 'ServerName', 'server_name', 'Server');
  const tool = pick(c.args, 'ToolName', 'tool_name', 'Tool');
  if (server && tool) return `mcp__${server}__${tool}`;
  const m = /^mcp__(.+?)__(.+)$/.exec(c.name);
  if (m) return c.name;
  const qed = /^mcp_qed_(.+)$/.exec(c.name);
  if (qed) return `mcp__qed__${qed[1]}`;
  return null;
}

/** agy's `CommandLine`, `Path` → `commandLine`, `path`: the chat's generic title reads such keys. */
function lowerKeys(o: Obj): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) out[k.charAt(0).toLowerCase() + k.slice(1)] = v;
  return out;
}

/** One row per file the edit touched (`<id>:<n>` when several): its diff, as Claude's Edit / Write shows it. */
function editItems(c: AgyCall, ctx: ItemContext, status: ChatToolStatus): ChatToolItem[] {
  const diffs = diffsOf(c);
  const at = ctx.at;
  if (c.name === 'delete_file') {
    const file = fileOf(c);
    return [{ kind: 'tool', id: c.id, at, name: 'Edit', title: toolTitle('Edit', { file_path: file }, ctx.cwd), status, detail: 'файл удалён', diff: { path: relPath(file, ctx.cwd), removed: '', added: '' } }];
  }
  if (!diffs.length) {
    // no diff told yet (the call under way): the arguments say what it writes
    const file = fileOf(c);
    const isWrite = WRITE.has(c.name);
    const added = pick(c.args, 'Content', 'CodeContent', 'ReplacementContent', 'Replacement', 'content');
    const removed = isWrite ? '' : pick(c.args, 'Target', 'TargetContent', 'old_string');
    return [{ kind: 'tool', id: c.id, at, name: isWrite ? 'Write' : 'Edit', title: toolTitle('Edit', { file_path: file }, ctx.cwd), status, diff: { path: relPath(file, ctx.cwd), removed: clip(removed), added: isWrite ? head(added) : clip(added) } }];
  }
  // the parts of one file together: a multi-edit tells a part per piece
  const byFile = new Map<string, Array<{ oldText: string | null; newText: string }>>();
  for (const d of diffs) {
    const key = d.path || fileOf(c);
    const list = byFile.get(key) ?? [];
    list.push(d);
    byFile.set(key, list);
  }
  const files = [...byFile.entries()];
  return files.map(([file, parts], n) => {
    const created = parts.every((p) => p.oldText === null);
    const t: ChatToolItem = {
      kind: 'tool',
      id: files.length > 1 ? `${c.id}:${n}` : c.id,
      at,
      name: created ? 'Write' : 'Edit',
      title: toolTitle('Edit', { file_path: file }, ctx.cwd),
      status,
      diff: created
        ? { path: relPath(file, ctx.cwd), removed: '', added: head(parts.map((p) => p.newText).join('\n⋯\n')) }
        : { path: relPath(file, ctx.cwd), removed: clip(parts.map((p) => p.oldText ?? '').join('\n⋯\n')), added: clip(parts.map((p) => p.newText).join('\n⋯\n')) },
    };
    return t;
  });
}

/** What an agent row and the list say of a subagent: the first line of its task. */
export function agentDescription(c: AgyCall, resolveText?: (raw: string, atIso?: string) => string, at?: string): string {
  const raw = pick(c.args, 'Task', 'Prompt', 'Message', 'Instructions', 'Description', 'task', 'prompt') || c.title;
  const task = raw && resolveText ? resolveText(raw, at) : raw;
  return shorten(task.split('\n').find((l) => l.trim()) ?? '', 120);
}

/** A question of `ask_question` (agy's arguments) → the chat's: options as agy wrote them, «(Recommended)» kept. */
export function askQuestions(c: AgyCall): Array<{ question: string; header: string; options: Array<{ label: string; description: string }>; multiSelect: boolean }> {
  const list = Array.isArray(c.args.questions) ? c.args.questions : Array.isArray(c.args.Questions) ? c.args.Questions : [];
  return list
    .filter(isObj)
    .map((q) => {
      const question = str(q.question) || str(q.Question);
      const opts = Array.isArray(q.options) ? q.options : Array.isArray(q.Options) ? q.Options : [];
      const options = opts
        .map((o) => (typeof o === 'string' ? o : isObj(o) ? str(o.label) || str(o.Label) : ''))
        .filter((l) => l.trim())
        .map((label) => ({ label, description: '' }));
      return { question, header: '', options, multiSelect: q.is_multi_select === true || q.isMultiSelect === true };
    })
    .filter((q) => q.question.trim());
}

/** The text agy prints of an `ask_question` for a client without forms: «\nWhich color…?\n- [1] … \n» — the card shows it. */
export function isAskText(text: string, questions: ReadonlyArray<{ question: string }>): boolean {
  const t = text.trim();
  return questions.length > 0 && t.startsWith(questions[0].question.trim());
}

/** A text of the model, clipped as the chat keeps texts. */
export function clipText(text: string): string {
  return clip(text, CHAT_MESSAGE_MAX);
}
