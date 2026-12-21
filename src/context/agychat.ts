/**
 * context: the conversation of a chat on Antigravity (T-249/T-250) for `qed chat-notes` (T-253) — agy's transcript of
 * the session's conversation (`<agyMainData>/brain/<id>/.system_generated/logs/transcript.jsonl`, `agyTranscript` in
 * src/shared/agypaths.ts) read into the same lines as Claude Code's journal (chatnotes.ts `condenseJournal`) and
 * Codex's rollout (codexchat.ts): the person, Antigravity, tools with where they worked, short results. Offsets are
 * bytes of the file, as with the journal: the file is append-only, so the state's `upto` keeps its meaning and a chat
 * continued later is asked about the rest only.
 *
 * What a transcript holds (agy 1.4–1.5.14; a line per step,
 * `{step_index, source, type, status, created_at, …}`):
 * - `USER_EXPLICIT`/`USER_INPUT` — the person's turn: `content` wraps their words in `<USER_REQUEST>…</USER_REQUEST>`,
 *   followed by what agy adds (`<ADDITIONAL_METADATA>` — the time, `<USER_SETTINGS_CHANGE>` — a model switch, `<PLAN>`);
 *   QED's own text (the hooks' context, the Stop block) is a block of the same prompt wrapped in `<qed-context>…
 *   </qed-context>` (src/server/agy/journal.ts) — cut off; a turn with nothing left (going on after the Stop block or a
 *   sleep at the limit) is no word of the person.
 * - `MODEL`/`PLANNER_RESPONSE` — agy's step: `content` — its words (often none), `thinking` (left out, as Claude's
 *   thinking), `tool_calls: [{name, args}]` — each argument a JSON text of its value (`"\"git status\""`).
 * - `MODEL` with another type (`GENERIC`, `RUN_COMMAND`, `VIEW_FILE`, `CODE_ACTION`, `MCP_TOOL`, `GREP_SEARCH`, …) —
 *   what a tool returned: `content` begins with `Created At: …` / `Completed At: …` (cut off); `status` ERROR with
 *   `error` — a failed one.
 * - `SYSTEM` — what agy put in itself (`SYSTEM_MESSAGE`, `EPHEMERAL_MESSAGE` reminders, `CONVERSATION_HISTORY` of
 *   other conversations, `CHECKPOINT` — the summary of a compaction, `ERROR_MESSAGE` — an API retry): left out.
 * A step is written once, when it is written (a RUNNING one is never rewritten DONE; 73 such lines mid-file), and
 * steps of parallel tools may come out of their order — the lines follow the file; no number repeats (120 files).
 * A rewind of the conversation (the board's, T-254: agy's `RevertToCascadeStep`) leaves the file as it was and goes on
 * writing from the step it went back to (0…11, back to 4 → 4, 5, 6 …, checked live 22.11): a step number seen before
 * cuts the conversation there — the lines of that step and of every later one go, as Codex's `thread_rolled_back`. The
 * last rewind shows only with the next step.
 */
import { oneLine } from '../shared/labels.js';
import type { ChatLine, CondensedChat } from './chatnotes.js';

type Rec = Record<string, unknown>;

const SOURCES = new Set(['USER_EXPLICIT', 'MODEL', 'SYSTEM']);
const SNIFF_LINES = 5;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function obj(v: unknown): Rec {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {};
}

/** The text is agy's transcript: its lines are steps `{step_index, source, type}` of agy's sources. */
export function isAgyTranscript(text: string): boolean {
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
      const o = JSON.parse(line) as Rec;
      if (typeof o.step_index === 'number' && typeof o.source === 'string' && SOURCES.has(o.source) && typeof o.type === 'string') return true;
      if (typeof o.type === 'string') return false;
    } catch {
      /* a cut line: the next one */
    }
  }
  return false;
}

const QED_CONTEXT_RE = /<qed[\w-]*>[\s\S]*?<\/qed[\w-]*>/g;
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g;
/** What agy adds to the person's turn: the blocks after their request. */
const AGY_BLOCK_RE = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|PLAN|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\/\1>/g;

/** The person's words of a `USER_INPUT` step: their request without QED's context; '' — none (a turn of QED alone). */
export function agyHumanText(content: string): string {
  const requests = [...content.matchAll(REQUEST_RE)].map((m) => m[1]);
  // an older or another writer without the wrapper: the content minus agy's own blocks
  const said = requests.length ? requests.join('\n') : content.replace(AGY_BLOCK_RE, ' ');
  return said.replace(QED_CONTEXT_RE, ' ').replace(REMINDER_RE, ' ').trim();
}

/** A tool's argument as agy writes it: the JSON text of its value (`"\"git status\""`); a value that is no JSON — as it is. */
function argValue(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

function argText(args: Rec, ...keys: string[]): string {
  for (const k of keys) {
    const v = argValue(args[k]);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** agy's own fields of a call, not what it does: the line of the step it shows the person. */
const UI_KEYS = new Set(['toolAction', 'toolSummary', 'WaitMsBeforeAsync', 'IsSkillFile']);

function json(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

function where(path: string, dir: string): string {
  return dir ? `${path} в ${dir}` : path;
}

/** One tool call of a `PLANNER_RESPONSE` as a line: the command, the file, the query — where it worked. */
export function agyToolLine(name: string, raw: Rec): string {
  const args = Object.fromEntries(Object.entries(raw).filter(([k]) => !UI_KEYS.has(k)));
  switch (name) {
    case 'run_command': {
      const cwd = argText(args, 'Cwd');
      return `shell${cwd ? ` в ${cwd}` : ''}: ${argText(args, 'CommandLine', 'Command')}`;
    }
    case 'view_file':
    case 'read_file':
      return `${name}: ${argText(args, 'AbsolutePath', 'Path', 'TargetFile')}`;
    case 'write_to_file':
    case 'write_file':
      return `${name} (запись): ${argText(args, 'TargetFile', 'Path', 'AbsolutePath')}`;
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'edit_file':
      return `${name} (правка): ${argText(args, 'TargetFile', 'Path', 'AbsolutePath')}`;
    case 'list_dir':
      return `list_dir: ${argText(args, 'DirectoryPath', 'Path')}`;
    case 'grep_search':
      return `grep_search: ${where(argText(args, 'Query', 'Pattern'), argText(args, 'SearchPath', 'SearchDirectory'))}`;
    case 'find_by_name':
      return `find_by_name: ${where(argText(args, 'Pattern'), argText(args, 'SearchDirectory', 'SearchPath'))}`;
    case 'search_web':
      return `web: ${argText(args, 'query', 'Query')}`;
    case 'read_url_content':
      return `web: ${argText(args, 'Url', 'url')}`;
    case 'call_mcp_tool': {
      const server = argText(args, 'ServerName');
      const tool = argText(args, 'ToolName');
      const a = argValue(args.Arguments);
      return `mcp__${server}__${tool}: ${typeof a === 'string' ? a : json(a)}`;
    }
    default: {
      const shown = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, argValue(v)]));
      return `${name}: ${Object.keys(shown).length ? json(shown) : ''}`.trim();
    }
  }
}

/** What a tool returned: the `Created At` / `Completed At` header off. */
export function agyResult(content: string): string {
  return content.replace(/^(?:Created At|Completed At): .*\r?\n?/gm, '').trim();
}

/** The lines of one step; `human` — the person's words of it (a `USER_INPUT`), null — none. */
function stepLines(rec: Rec): { human: string | null; lines: { kind: ChatLine['kind']; text: string }[] } {
  const source = str(rec.source);
  const type = str(rec.type);
  if (type === 'USER_INPUT') return { human: agyHumanText(str(rec.content)), lines: [] };
  if (source !== 'MODEL') return { human: null, lines: [] };
  if (type === 'PLANNER_RESPONSE') {
    const out: { kind: ChatLine['kind']; text: string }[] = [];
    const said = str(rec.content).trim();
    if (said) out.push({ kind: 'claude', text: said });
    for (const c of Array.isArray(rec.tool_calls) ? rec.tool_calls : []) {
      const call = obj(c);
      const name = str(call.name);
      if (name) out.push({ kind: 'tool', text: oneLine(agyToolLine(name, obj(call.args))) });
    }
    return { human: null, lines: out };
  }
  // a tool's answer
  const failed = rec.status === 'ERROR' || rec.status === 'INVALID';
  const text = oneLine(failed ? str(rec.error) || agyResult(str(rec.content)) : agyResult(str(rec.content)));
  return { human: null, lines: text ? [{ kind: 'result', text: `${failed ? 'ошибка: ' : ''}${text}` }] : [] };
}

export interface AgyCondenseOptions {
  /** the chat's name when the transcript has none (it never has: agy keeps its titles elsewhere) */
  name?: string;
}

/**
 * agy's transcript as lines a model can read (the kinds of `condenseJournal`; Antigravity's words are kind `claude`,
 * the chat says `agent: 'antigravity'`). `from` — the byte offset the previous run read up to.
 */
export function condenseAgyTranscript(text: string, from = 0, o: AgyCondenseOptions = {}): CondensedChat {
  const lines: ChatLine[] = [];
  /** the step number of each line of `lines` */
  const stepOf: number[] = [];
  const seen = new Set<number>();
  let at = 0;
  const push = (step: number, l: ChatLine) => {
    lines.push(l);
    stepOf.push(step);
  };
  for (const raw of text.split('\n')) {
    const here = at;
    at += Buffer.byteLength(raw, 'utf8') + 1;
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      continue; // the last line may be cut: the file was read while agy wrote it
    }
    const step = typeof rec.step_index === 'number' ? rec.step_index : -1;
    const rewound = step >= 0 && (seen.has(step) || (str(rec.type) === 'USER_INPUT' && [...seen].some((n) => n >= step)));
    if (rewound) {
      // a rewind: the conversation goes on from this step — what came from it on is no longer the chat
      const kept = lines.filter((_, i) => stepOf[i] < step);
      const keptSteps = stepOf.filter((n) => n < step);
      lines.length = 0;
      stepOf.length = 0;
      lines.push(...kept);
      stepOf.push(...keptSteps);
      for (const n of [...seen]) if (n >= step) seen.delete(n);
    }
    if (step >= 0) seen.add(step);
    const s = stepLines(rec);
    if (s.human !== null) {
      if (s.human) push(step, { at: here, kind: 'human', text: s.human });
      continue;
    }
    for (const l of s.lines) push(step, { at: here, ...l });
  }
  // a command or a skill (`/goal`, `/qed-task T-001`) does not say what the chat is about
  const firstHuman = lines.find((l) => l.kind === 'human' && !l.text.startsWith('/'))?.text ?? '';
  const fresh = lines.filter((l) => l.at >= from);
  return {
    title: oneLine(o.name || firstHuman),
    lines,
    from,
    newHuman: fresh.filter((l) => l.kind === 'human').length,
    newTools: fresh.filter((l) => l.kind === 'tool').length,
    newClaudeChars: fresh.filter((l) => l.kind === 'claude').reduce((n, l) => n + l.text.length, 0),
    agent: 'antigravity',
  };
}
