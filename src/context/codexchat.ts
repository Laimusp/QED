/**
 * context: the conversation of a chat on Codex (T-229) for `qed chat-notes` (T-234) — Codex's rollout file
 * (`<Codex folder>/sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl`, `codexRollout` in src/shared/journal.ts) read into
 * the same lines as Claude Code's journal (chatnotes.ts `condenseJournal`): the person, Codex, tools with where they
 * worked, short results. Offsets are bytes of the file, as with the journal: the file is append-only, so the state's
 * `upto` keeps its meaning and a chat continued later is asked about the rest only.
 *
 * What a rollout holds (codex-cli 0.154–0.170):
 * - `response_item` — what the model saw and said: `message` (role `developer`/`user` — instructions and context Codex
 *   and QED put in, left out; role `assistant` — Codex's words), `function_call` / `custom_tool_call` and their
 *   `*_output`, `web_search_call`, `reasoning` (left out, as Claude's thinking), `agent_message` (subagents', encrypted —
 *   left out). A newer Codex calls its tools from a JavaScript cell (`custom_tool_call` `exec`:
 *   `tools.shell_command({command: "…", workdir: "…"})`) — the commands, files and queries are taken out of it.
 * - `event_msg` — what the person saw: their own words as `user_message` (older Codex) or `item_completed` of a
 *   `UserMessage` (newer; never both in one file) — the role `user` messages carry injected context, these do not;
 *   `thread_rolled_back` (`num_turns`) — the last turns undone: their lines go.
 * - `session_meta` first (the thread id), `turn_context`, `world_state`, `token_count`, `compacted` — left out (the
 *   file keeps what came before a compaction, so its summary adds nothing).
 */
import fs from 'node:fs';
import path from 'node:path';
import { oneLine } from '../shared/labels.js';
import { codexHome, codexRolloutSegment } from '../shared/journal.js';
import type { ChatLine, CondensedChat } from './chatnotes.js';

const ROLLOUT_TYPES = new Set(['session_meta', 'response_item', 'event_msg', 'turn_context', 'world_state', 'compacted', 'token_usage_record']);
/** Codex's first line (`session_meta`) carries its instructions: tens of KB. */
const SNIFF_LINES = 5;

/** The text is a Codex rollout, not a Claude Code journal: its lines are `{type, payload}` records of Codex's kinds. */
export function isCodexRollout(text: string): boolean {
  let seen = 0;
  let start = 0;
  while (seen < SNIFF_LINES && start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (!line.startsWith('{')) continue;
    seen++;
    try {
      const o = JSON.parse(line) as { type?: unknown; payload?: unknown };
      if (typeof o.type === 'string' && ROLLOUT_TYPES.has(o.type) && o.payload && typeof o.payload === 'object') return true;
      if (typeof o.type === 'string') return false;
    } catch {
      /* a cut line: the next one */
    }
  }
  return false;
}

/** Sniffs a file's leading bytes (without loading huge >512 MiB files into a string) to check if it is a Codex rollout (Z2). */
export function isCodexRolloutFile(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    // `session_meta` can carry tens of KB of instructions, so read up to 256 KiB.
    const buf = Buffer.allocUnsafe(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return n > 0 && isCodexRollout(buf.toString('utf8', 0, n));
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Codex's names of its threads (`<Codex folder>/session_index.jsonl`, append-only: the last line of an id wins); '' — none. */
export function codexThreadName(thread: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!thread) return '';
  let text = '';
  try {
    text = fs.readFileSync(path.join(codexHome(env), 'session_index.jsonl'), 'utf8');
  } catch {
    return '';
  }
  let name = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(thread)) continue;
    try {
      const v = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (v.id === thread && typeof v.thread_name === 'string' && v.thread_name.trim()) name = v.thread_name.trim();
    } catch {
      /* a broken line */
    }
  }
  return name;
}

// ---------- the pieces of a record -----------------------------------------------------------------

type Rec = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function obj(v: unknown): Rec {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {};
}

/** Text parts of a content list (`input_text`, `output_text`, `text`, `Text`), joined. */
function texts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const o = obj(b);
      return typeof o.text === 'string' && /^(input_text|output_text|text|Text)$/.test(str(o.type)) ? o.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** A field Codex encrypted for the model (subagents' messages): nothing a reader can use. */
function encrypted(v: unknown): boolean {
  return typeof v === 'string' && v.startsWith('gAAAAA') && v.length > 40;
}

function json(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (encrypted(x) ? '…' : x)) ?? '';
  } catch {
    return '';
  }
}

/** The words of the person in an `event_msg`; null — the record is not theirs. */
function humanOf(p: Rec): string | null {
  if (p.type === 'user_message') return str(p.message);
  if (p.type === 'item_completed') {
    const item = obj(p.item);
    if (item.type === 'UserMessage') return texts(item.content);
  }
  return null;
}

// ---------- tools ------------------------------------------------------------------------------------

function shellLine(cmd: string, workdir: string): string {
  return `shell${workdir ? ` в ${workdir}` : ''}: ${cmd}`;
}

/** The files of an apply_patch text: its `*** Add/Update/Delete File:` and `*** Move to:` lines. `js` — inside JS source. */
function patchFiles(text: string, js: boolean): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)(?=\\n|\r?\n|["'`]|$)/g)) {
    const f = (js ? m[1].replace(/\\\\/g, '\\') : m[1]).trim();
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

function patchLine(text: string, js: boolean): string {
  const files = patchFiles(text, js);
  return `apply_patch (правка): ${files.length ? files.join(', ') : oneLine(text).slice(0, 200)}`;
}

/** A JS string literal starting at `s[i]` (", ' or `), unescaped; null — no literal there (a variable, an expression). */
function readLiteral(s: string, i: number): string | null {
  const q = s[i];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === q) return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = s[++j];
    if (n === undefined) break;
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(j + 1, j + 5))) {
      out += String.fromCharCode(parseInt(s.slice(j + 1, j + 5), 16));
      j += 4;
    } else if (n === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(j + 1, j + 3))) {
      out += String.fromCharCode(parseInt(s.slice(j + 1, j + 3), 16));
      j += 2;
    } else if (n !== '\n') out += n;
  }
  return out; // cut short: what there is
}

/** The literal values of `keys` (bare or quoted) in a piece of JS, in order. */
function literals(seg: string, keys: string[]): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?:^|[{,\\s])["']?(?:${keys.join('|')})["']?\\s*:\\s*`, 'g');
  for (const m of seg.matchAll(re)) {
    const v = readLiteral(seg, (m.index ?? 0) + m[0].length);
    if (v !== null) out.push(v);
  }
  return out;
}

/**
 * The value of the first of `keys` in a call's arguments: a literal, or a variable of the cell (`{command}`,
 * `command: cmd` with `const cmd = "…"` above); undefined — neither (an expression, a variable made otherwise).
 */
function valueOf(args: string, cell: string, keys: string[]): string | undefined {
  const lit = literals(args, keys)[0];
  if (lit !== undefined) return lit;
  const m = new RegExp(`(?:^|[{,\\s])(${keys.join('|')})\\s*(?::\\s*([A-Za-z_$][\\w$]*)(?![\\w$.(\\[])|(?=\\s*[,}]))`).exec(args);
  if (!m) return undefined;
  const name = (m[2] ?? m[1]).replace(/\$/g, '\\$');
  const d = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*`).exec(cell);
  return d ? (readLiteral(cell, d.index + d[0].length) ?? undefined) : undefined;
}

const CALL_RE = /tools\.([A-Za-z_$][\w$]*)\s*\(/g;

/** The text between `(` at `s[open]` and its `)`, string literals skipped; no `)` — up to the end. */
function callArgs(s: string, open: number): string {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    const c = s[j];
    if (c === '"' || c === "'" || c === '`') {
      for (j++; j < s.length && s[j] !== c; j++) if (s[j] === '\\') j++;
    } else if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') {
      depth--;
      if (depth === 0) return s.slice(open + 1, j);
    }
  }
  return s.slice(open + 1);
}

/** One `tools.<name>(…)` call of a JS cell (`args` — its arguments); `cell` — the whole cell (a patch may sit in a variable). */
function cellCall(name: string, args: string, cell: string): string {
  switch (name) {
    case 'shell_command':
    case 'exec_command':
    case 'shell': {
      const cmd = valueOf(args, cell, name === 'exec_command' ? ['cmd'] : ['command', 'cmd']);
      return shellLine(cmd ?? args, valueOf(args, cell, ['workdir']) ?? '');
    }
    case 'apply_patch':
      return patchLine(cell, true);
    case 'view_image':
      return `view_image: ${literals(args, ['path'])[0] ?? args}`;
    case 'web__run': {
      // `ref_id` is an address or a result of an earlier search (`turn0search0`): only an address says anything
      const asked = [...literals(args, ['q']), ...literals(args, ['ref_id']).filter((r) => !/^turn\d+[a-z]+\d+$/i.test(r))];
      return `web: ${asked.length ? asked.join('; ') : 'страница из поиска'}`;
    }
    default:
      return `${name}: ${args}`;
  }
}

/** A JS cell (`custom_tool_call` `exec`): a line per tool it calls; no call — the cell itself. */
function cellLines(cell: string): string[] {
  const calls = [...cell.matchAll(CALL_RE)];
  if (!calls.length) return [`exec: ${cell}`];
  const out: string[] = [];
  for (const m of calls) {
    const line = cellCall(m[1], callArgs(cell, (m.index ?? 0) + m[0].length - 1), cell);
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

/** A `function_call` with its parsed arguments. */
function functionLine(name: string, args: Rec, raw: string): string {
  const workdir = str(args.workdir);
  switch (name) {
    case 'shell_command':
      return shellLine(str(args.command), workdir);
    case 'exec_command':
      return shellLine(str(args.cmd), workdir);
    case 'shell':
    case 'local_shell':
      return shellLine(Array.isArray(args.command) ? args.command.map(String).join(' ') : str(args.command), workdir);
    case 'apply_patch':
      return patchLine(str(args.input) || raw, false);
    case 'view_image':
      return `view_image: ${str(args.path)}`;
    case 'update_plan':
      return `update_plan: ${(Array.isArray(args.plan) ? args.plan : []).map((s) => `${str(obj(s).step)} (${str(obj(s).status)})`).join('; ')}`;
    case 'spawn_agent':
    case 'send_message':
    case 'followup_task': {
      const who = str(args.task_name) || str(args.target);
      const msg = encrypted(args.message) ? '' : str(args.message);
      return `${name}: ${who}${msg ? ` — ${msg}` : ''}`;
    }
    default:
      return `${name}: ${Object.keys(args).length ? json(args) : raw}`;
  }
}

/** Codex's line of what a tool returned: its header (`Script completed`, `Wall time …`, `Exit code: N`…) off, failure marked. */
export function codexResult(raw: string): { text: string; error: boolean } {
  let error = /^Script failed\b/.test(raw);
  for (const m of raw.matchAll(/^Exit code: (\d+)\s*$/gm)) if (m[1] !== '0') error = true;
  let text = raw
    .replace(/^(?:Script (?:completed|failed|terminated)|Script running with cell ID \S+|Wall time:? [\d.]+ seconds|Output:|Script error:|Warning: truncated output \([^)]*\)|Total output lines: \d+|Exit code: \d+)\s*$/gm, '')
    .trim();
  // a newer Codex hands the shell's answer as JSON: {output, exit_code} (in a JS cell — {status, value: {…}})
  if (text.startsWith('{')) {
    try {
      const o = JSON.parse(text) as Rec;
      const v = obj(o.value).output !== undefined ? obj(o.value) : o;
      if (typeof v.output === 'string') {
        if (typeof v.exit_code === 'number' && v.exit_code !== 0) error = true;
        text = v.output.trim();
      }
    } catch {
      /* cut JSON: as it is */
    }
  }
  return { text, error };
}

function outputOf(out: unknown): string {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return texts(out);
  const o = obj(out);
  return typeof o.content === 'string' ? o.content : json(out);
}

/** The lines of one `response_item`. */
function itemLines(p: Rec): { kind: ChatLine['kind']; text: string }[] {
  switch (p.type) {
    case 'message': {
      if (p.role !== 'assistant') return [];
      const t = texts(p.content).trim();
      return t ? [{ kind: 'claude', text: t }] : [];
    }
    case 'function_call': {
      const raw = str(p.arguments);
      let args: Rec = {};
      try {
        args = obj(JSON.parse(raw));
      } catch {
        args = {};
      }
      const ns = str(p.namespace);
      const name = ns.startsWith('mcp__') ? `${ns}__${str(p.name)}` : str(p.name);
      return [{ kind: 'tool', text: oneLine(functionLine(name, args, raw)) }];
    }
    case 'custom_tool_call': {
      const input = str(p.input);
      if (p.name === 'exec') return cellLines(input).map((t) => ({ kind: 'tool', text: oneLine(t) }));
      if (p.name === 'apply_patch') return [{ kind: 'tool', text: oneLine(patchLine(input, false)) }];
      return [{ kind: 'tool', text: oneLine(`${str(p.name)}: ${input}`) }];
    }
    case 'local_shell_call': {
      const a = obj(p.action);
      return [{ kind: 'tool', text: oneLine(shellLine(Array.isArray(a.command) ? a.command.map(String).join(' ') : str(a.command), str(a.working_directory))) }];
    }
    case 'web_search_call': {
      const a = obj(p.action);
      const asked = [str(a.query), ...(Array.isArray(a.queries) ? a.queries.map(String) : []), str(a.url)].filter(Boolean);
      return asked.length ? [{ kind: 'tool', text: oneLine(`web: ${asked.join('; ')}`) }] : [];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const r = codexResult(outputOf(p.output));
      const t = oneLine(r.text);
      return t ? [{ kind: 'result', text: `${r.error ? 'ошибка: ' : ''}${t}` }] : [];
    }
    default:
      return [];
  }
}

// ---------- the conversation -------------------------------------------------------------------------

export interface CodexCondenseOptions {
  /** the name of a thread (Codex's own, `/rename`); default — `session_index.jsonl` of the Codex folder */
  name?: (thread: string) => string;
  /** environment used to locate `history_base` parent rollouts via `codexRollout` (default `process.env`) */
  env?: NodeJS.ProcessEnv;
  /** optional parent reader for tests: returns the parent rollout slice up to `endByte` */
  readParent?: (threadId: string, endByte?: number) => string | null;
  /** chunk size in bytes for streaming parent rollout files (default 4 MiB; smaller in tests for boundary checks) */
  chunkBytes?: number;
}

const MAX_HISTORY_BASE_DEPTH = 64;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Streams a rollout file up to `endByte` line-by-line in bounded Buffer chunks (T-326 V8), avoiding Node's 512 MiB
 * UTF-8 string length limit while never splitting multi-byte UTF-8 characters (0x0a never appears inside multibyte
 * sequences). Throws on actual filesystem read failures rather than silently returning empty history.
 */
function forEachFileLine(file: string, endByte: number | undefined, chunkBytes: number, onLine: (line: string, at: number) => boolean): void {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const limit = endByte !== undefined && Number.isFinite(endByte) ? Math.min(size, Math.max(0, Math.floor(endByte))) : size;
    const step = Math.max(64, Math.floor(chunkBytes));
    const buf = Buffer.allocUnsafe(step);
    let pos = 0;
    let carry: Buffer = Buffer.alloc(0);
    let lineStart = 0;
    while (pos < limit) {
      const want = Math.min(step, limit - pos);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      pos += n;
      const chunk = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let s = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, s);
        if (nl < 0) break;
        const lineStr = chunk.toString('utf8', s, nl);
        const stop = onLine(lineStr, lineStart) === false;
        lineStart += nl - s + 1;
        s = nl + 1;
        if (stop) return;
      }
      carry = s < chunk.length ? Buffer.from(chunk.subarray(s)) : Buffer.alloc(0);
    }
    if (carry.length > 0) onLine(carry.toString('utf8'), lineStart);
  } finally {
    fs.closeSync(fd);
  }
}

function forEachTextLine(text: string, onLine: (line: string, at: number) => boolean): void {
  let at = 0;
  for (const raw of text.split('\n')) {
    const here = at;
    at += Buffer.byteLength(raw, 'utf8') + 1;
    if (onLine(raw, here) === false) break;
  }
}

function collectRolloutLines(
  source: { kind: 'text'; text: string } | { kind: 'file'; file: string; endByte?: number },
  o: CodexCondenseOptions,
  opts: { fixedAt?: number; maxOrdinal?: number; visited: Set<string>; depth: number },
): { lines: ChatLine[]; turnStarts: number[]; thread: string } {
  const lines: ChatLine[] = [];
  const turnStarts: number[] = [];
  let thread = '';
  const handleLine = (raw: string, rawAt: number): boolean => {
    const here = opts.fixedAt !== undefined ? opts.fixedAt : rawAt;
    const line = raw.trim();
    if (!line.startsWith('{')) return true;
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      return true; // the last line may be cut: the file was read while Codex wrote it
    }
    if (opts.maxOrdinal !== undefined && typeof rec.ordinal === 'number' && rec.ordinal >= opts.maxOrdinal) return false;
    const p = obj(rec.payload);
    if (rec.type === 'session_meta') {
      if (!thread) thread = str(p.id);
      const hb = obj(p.history_base);
      const parentId = str(hb.thread_id);
      if (parentId && opts.depth < MAX_HISTORY_BASE_DEPTH && !opts.visited.has(parentId.toLowerCase())) {
        opts.visited.add(parentId.toLowerCase());
        const endByte = typeof hb.end_byte_offset === 'number' && Number.isFinite(hb.end_byte_offset) ? hb.end_byte_offset : undefined;
        const endOrd = typeof hb.end_ordinal_exclusive === 'number' && Number.isFinite(hb.end_ordinal_exclusive) ? hb.end_ordinal_exclusive : undefined;
        if (o.readParent) {
          const parentText = o.readParent(parentId, endByte);
          if (parentText) {
            const baseOffset = lines.length;
            const parent = collectRolloutLines({ kind: 'text', text: parentText }, o, {
              fixedAt: 0,
              maxOrdinal: endOrd,
              visited: opts.visited,
              depth: opts.depth + 1,
            });
            lines.push(...parent.lines);
            for (const ts of parent.turnStarts) turnStarts.push(baseOffset + ts);
            if (!thread && parent.thread) thread = parent.thread;
          }
        } else {
          const pf = codexRolloutSegment(parentId, o.env);
          if (!pf) throw new Error(`родительский файл разговора Codex не найден: ${parentId}`);
          const baseOffset = lines.length;
          const parent = collectRolloutLines({ kind: 'file', file: pf, endByte }, o, {
            fixedAt: 0,
            maxOrdinal: endOrd,
            visited: opts.visited,
            depth: opts.depth + 1,
          });
          lines.push(...parent.lines);
          for (const ts of parent.turnStarts) turnStarts.push(baseOffset + ts);
          if (!thread && parent.thread) thread = parent.thread;
        }
      }
      return true;
    }
    if (rec.type === 'event_msg') {
      if (p.type === 'task_started') {
        turnStarts.push(lines.length);
        return true;
      }
      const said = humanOf(p);
      if (said !== null) {
        const t = said.trim();
        if (!t) return true;
        lines.push({ at: here, kind: 'human', text: t });
      } else if (p.type === 'thread_rolled_back') {
        // Z3: align rollback semantics with `rolloutcut.ts`: cut by `task_started` turn boundaries (so a turn with steer
        // messages goes as ONE turn), falling back to `kind === 'human'` only for older rollouts without `task_started`.
        const n = Number(p.num_turns);
        if (Number.isInteger(n) && n > 0) {
          if (turnStarts.length > 0) {
            const cutAt = n >= turnStarts.length ? turnStarts[0] : turnStarts[turnStarts.length - n];
            lines.length = cutAt;
            turnStarts.length = Math.max(0, turnStarts.length - n);
          } else {
            const humans = lines.flatMap((l, i) => (l.kind === 'human' ? [i] : []));
            lines.length = n > humans.length ? 0 : humans[humans.length - n];
          }
        }
      }
      return true;
    }
    if (rec.type === 'response_item') for (const l of itemLines(p)) lines.push({ at: here, ...l });
    return true;
  };

  if (source.kind === 'text') forEachTextLine(source.text, handleLine);
  else forEachFileLine(source.file, source.endByte, o.chunkBytes ?? DEFAULT_CHUNK_BYTES, handleLine);
  return { lines, turnStarts, thread };
}

function finishCondensed(lines: ChatLine[], thread: string, from: number, o: CodexCondenseOptions): CondensedChat {
  // a command or a skill (`/review`, `$qed-task T-001`) does not say what the chat is about; computed after rollbacks
  const firstHuman = lines.find((l) => l.kind === 'human' && !/^[/$]/.test(l.text))?.text ?? '';
  const name = thread ? (o.name ?? codexThreadName)(thread) : '';
  const fresh = lines.filter((l) => l.at >= from);
  return {
    title: oneLine(name || firstHuman),
    lines,
    from,
    newHuman: fresh.filter((l) => l.kind === 'human').length,
    newTools: fresh.filter((l) => l.kind === 'tool').length,
    newClaudeChars: fresh.filter((l) => l.kind === 'claude').reduce((n, l) => n + l.text.length, 0),
    agent: 'codex',
  };
}

/**
 * A Codex rollout as lines a model can read (the kinds of `condenseJournal`; Codex's words are kind `claude`, the chat
 * says `agent: 'codex'`). `from` — the byte offset the previous run read up to.
 * Follows `session_meta.payload.history_base` chains written by `thread/revert` and mid-turn rollout cuts (T-326).
 */
export function condenseCodexRollout(text: string, from = 0, o: CodexCondenseOptions = {}): CondensedChat {
  const { lines, thread } = collectRolloutLines({ kind: 'text', text }, o, { visited: new Set(), depth: 0 });
  return finishCondensed(lines, thread, from, o);
}

/**
 * Streaming file variant of `condenseCodexRollout` (Z2): reads both the active rollout file (up to `limitBytes`) and
 * any `history_base` parent segments in bounded Buffer chunks, avoiding Node's 512 MiB string length limit.
 */
export function condenseCodexRolloutFile(
  file: string,
  from = 0,
  o: CodexCondenseOptions & { limitBytes?: number } = {},
): CondensedChat {
  const { lines, thread } = collectRolloutLines({ kind: 'file', file, endByte: o.limitBytes }, o, { visited: new Set(), depth: 0 });
  return finishCondensed(lines, thread, from, o);
}
