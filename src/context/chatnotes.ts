/**
 * context: `qed chat-notes <session-id>` (T-176) — what a chat without a task found out goes into the memory of the
 * project it concerns, the way a closed task leaves its record.
 *
 * Memory is the table of contents of decisions (D-2026-10-25-T031): a chat's conclusions become lines of work outside
 * tasks (`qed log --batch` → `.qed/log.md` → INDEX.md), which the session start already offers as candidates and the
 * link search of a new task reads (link.ts). The flow:
 *   journal of the chat (`~/.claude/projects/<key>/<id>.jsonl`) → its text, condensed: the person's words, Claude's
 *   words, tools with their paths and commands, short results → `claude -p` without tools, one JSON answer (as
 *   `qed link`): 0–8 conclusions, each with the project folder it is about, its footing (fact / assumption / taste —
 *   the words of T-136) and key files → each conclusion to its project: the chat's own, or the folder of another one
 *   the chat worked in (a separate parser opened from the main application) → no `.qed` there → `qed init`.
 * A chat continued later (`claude --resume`) is read again from the start for context, but only what came after the
 * last run can give new lines: the state file `.qed/sessions/notes/<id>.json` keeps how many bytes were read, what was
 * written, and the lines a failed write still owes (written on the next run without asking Claude again).
 * A chat on Codex (T-229, T-234) has no journal of Claude Code: its conversation is Codex's rollout file of the
 * session's thread (`codexRollout`), read into the same lines by codexchat.ts; the rest of the flow is the same.
 * A chat on Antigravity (T-253) — agy's transcript of the session's conversation (`agyTranscript`), read by agychat.ts.
 * The server runs this after a chat ends (server/chatnotes.ts); by hand — the same command with `--dry-run` shows the
 * conclusions without writing.
 */
import type { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_LABEL, AGENT_WHO, CHAT_NOTE_BASIS_WORD, CHAT_NOTE_FROM, CHAT_UNTITLED, oneLine, shorten } from '../shared/labels.js';
import { agyMainData, agyTranscript } from '../shared/agypaths.js';
import { codexHome, codexRollout, journalFile } from '../shared/journal.js';
import { CONFIG_FILE, type ChatNotesPending, type ChatNotesState, SESSION_ID_RE, linkAi, nowIso, today } from '../shared/schema.js';
import { runSelf } from '../shared/self.js';
import { readSettings } from '../shared/settings.js';
import { QED_DIR, chatNotesDir, chatNotesPath, indexPath, loadConfig, readSession, writeFileAtomic } from '../shared/store.js';
import { boardHeadless, runBoard, type LinkChoice, type ModelLauncher } from './boardmodel.js';
import { type ClaudeRunner, spawnErrorText } from './claude.js';
import type { AgyAnswerRunner } from './agy.js';
import { condenseAgyTranscript, isAgyTranscript } from './agychat.js';
import type { CodexAnswerRunner } from './codex.js';
import { codexThreadName, condenseCodexRolloutFile, isCodexRolloutFile } from './codexchat.js';
import { rootFrom } from './common.js';

// ---------- limits ---------------------------------------------------------------------------

/** The condensed chat the prompt carries: ~45 thousand tokens of Russian at most, whatever the length of the chat. */
export const TRANSCRIPT_MAX_CHARS = 120_000;
/** One message of the person (a paste can be megabytes) / of Claude / a tool call / a tool result. */
const HUMAN_CHARS = 4_000;
const CLAUDE_CHARS = 3_000;
const TOOL_CHARS = 300;
const RESULT_CHARS = 400;
/** INDEX.md lines the prompt shows so the answer does not repeat what memory already has (newest first). */
const KNOWN_LINES_MAX = 200;
const KNOWN_LINE_CHARS = 240;
/** A conclusion: one line; with «из чата «…»: факт: » before it the line of `.qed/log.md` stays within 300. */
export const NOTE_TEXT_MAX = 220;
const NOTE_TITLE_CHARS = 40;
const LOG_LINE_MAX = 300;
export const NOTES_MAX = 8;
export const NOTES_PER_PROJECT_MAX = 5;
const NOTE_FILES_MAX = 5;
/** A chat with no tool call and less of Claude's text than this is a quick question: no run of Claude for it. */
const TRIVIAL_CLAUDE_CHARS = 400;
/** A lock older than this was left by a run that died (the run itself ends within the timeout below). */
const LOCK_STALE_MS = 30 * 60_000;
/** The answer of Claude: the chat can be long, so at least 10 min whatever `ai.link_timeout_sec`. */
const RUN_TIMEOUT_MIN_SEC = 600;

export const NOTE_BASES = ['fact', 'assumption', 'taste'] as const;
export type NoteBasis = (typeof NOTE_BASES)[number];

// ---------- the journal, condensed ------------------------------------------------------------

export interface ChatLine {
  /** byte offset of the journal line it came from */
  at: number;
  kind: 'human' | 'claude' | 'tool' | 'result';
  text: string;
}

export interface CondensedChat {
  /** Claude Code's name of the chat (`/rename`, its own title), else the person's first message; '' — none */
  title: string;
  lines: ChatLine[];
  /** the byte offset from which lines are new (the previous run read up to it) */
  from: number;
  /** lines from `from` on: the person wrote, Claude worked */
  newHuman: number;
  newTools: number;
  newClaudeChars: number;
  /** the chat ran on Codex (its rollout, codexchat.ts) or Antigravity (its transcript, agychat.ts): lines of kind `claude` are its words */
  agent?: 'codex' | 'antigravity';
}

const META_TAG_RE = /<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>/g;
const COMMAND_RE = /<command-name>\s*([^<]*?)\s*<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/;
const NOTIFICATION_RE = /^\s*<task-notification>/;
const INTERRUPTED_RE = /^\[Request interrupted by user/;

function asText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n');
}

/** What the person typed: a slash command as `/name args`, without the reminders Claude Code wraps around it. */
function humanText(raw: string): string {
  const cmd = COMMAND_RE.exec(raw);
  if (cmd) return oneLine(`${cmd[1]} ${COMMAND_ARGS_RE.exec(raw)?.[1] ?? ''}`);
  return raw.replace(META_TAG_RE, ' ').trim();
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A tool call as one line with what tells where it worked: the command, the file, the pattern and folder, the address. */
export function toolLine(name: string, input: unknown): string {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const file = str(i.file_path) || str(i.notebook_path);
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return `${name}: ${str(i.command)}`;
    case 'Read':
      return `Read: ${file}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return `${name} (правка): ${file}`;
    case 'Grep':
    case 'Glob':
      return `${name}: ${str(i.pattern)}${str(i.path) ? ` в ${str(i.path)}` : ''}`;
    case 'WebFetch':
      return `WebFetch: ${str(i.url)}`;
    case 'WebSearch':
      return `WebSearch: ${str(i.query)}`;
    case 'Agent':
    case 'Task':
      return `${name}: ${str(i.description)} — ${str(i.prompt)}`;
    default: {
      let args = '';
      try {
        args = JSON.stringify(input) ?? '';
      } catch {
        args = '';
      }
      return `${name}: ${args}`;
    }
  }
}

/**
 * The journal as lines a model can read: the person, Claude, tools, short results; thinking, metadata, hook output,
 * the texts of skills (`isMeta`) and side chains left out. `from` — the offset the previous run read up to.
 */
export function condenseJournal(text: string, from = 0): CondensedChat {
  const lines: ChatLine[] = [];
  let customTitle = '';
  let aiTitle = '';
  let firstHuman = '';
  let at = 0;
  for (const raw of text.split('\n')) {
    const here = at;
    at += Buffer.byteLength(raw, 'utf8') + 1;
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // the last line may be cut: the chat was read while Claude Code wrote it
    }
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') customTitle = o.customTitle.trim() || customTitle;
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string') aiTitle = o.aiTitle.trim() || aiTitle;
    if (o.isSidechain === true) continue;
    const msg = o.message && typeof o.message === 'object' ? (o.message as { content?: unknown }) : null;
    if (!msg) continue;
    if (o.type === 'user') {
      const content = msg.content;
      if (Array.isArray(content) && content.some((b) => (b as { type?: unknown })?.type === 'tool_result')) {
        for (const b of content as Array<Record<string, unknown>>) {
          if (b?.type !== 'tool_result') continue;
          const t = oneLine(asText(b.content) || (typeof b.content === 'string' ? b.content : ''));
          if (t) lines.push({ at: here, kind: 'result', text: `${b.is_error === true ? 'ошибка: ' : ''}${t}` });
        }
        continue;
      }
      if (o.isMeta === true) continue;
      if (o.isCompactSummary === true) {
        const sum = asText(content).trim();
        if (sum) lines.push({ at: here, kind: 'claude', text: `сводка разговора до сжатия: ${sum}` });
        continue;
      }
      const t = humanText(asText(content));
      if (!t || NOTIFICATION_RE.test(t) || INTERRUPTED_RE.test(t)) continue;
      if (!firstHuman && !t.startsWith('/')) firstHuman = t;
      lines.push({ at: here, kind: 'human', text: t });
      continue;
    }
    if (o.type === 'assistant' && Array.isArray(msg.content)) {
      for (const b of msg.content as Array<Record<string, unknown>>) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) lines.push({ at: here, kind: 'claude', text: b.text.trim() });
        else if (b?.type === 'tool_use' && typeof b.name === 'string') lines.push({ at: here, kind: 'tool', text: oneLine(toolLine(b.name, b.input)) });
      }
    }
  }
  const fresh = lines.filter((l) => l.at >= from);
  return {
    title: oneLine(customTitle || aiTitle || firstHuman),
    lines,
    from,
    newHuman: fresh.filter((l) => l.kind === 'human').length,
    newTools: fresh.filter((l) => l.kind === 'tool').length,
    newClaudeChars: fresh.filter((l) => l.kind === 'claude').reduce((n, l) => n + l.text.length, 0),
  };
}

const LINE_HEAD: Record<ChatLine['kind'], string> = { human: 'Человек', claude: 'Claude', tool: '  [инструмент]', result: '  [результат]' };
const LINE_CHARS: Record<ChatLine['kind'], number> = { human: HUMAN_CHARS, claude: CLAUDE_CHARS, tool: TOOL_CHARS, result: RESULT_CHARS };

/** Who the person talked to: Claude Code, Codex (T-234) or Antigravity (T-253). */
function agentName(c: Pick<CondensedChat, 'agent'>): string {
  return AGENT_WHO[c.agent ?? 'claude'];
}

function render(l: ChatLine, max = LINE_CHARS[l.kind], agent = 'Claude'): string {
  const t = l.kind === 'claude' || l.kind === 'human' ? l.text.slice(0, max) + (l.text.length > max ? ' …' : '') : shorten(l.text, max);
  return `${l.kind === 'claude' ? agent : LINE_HEAD[l.kind]}: ${t}`;
}

const NEW_MARK = '----- ниже — новое с прошлого раза: выводы бери только отсюда -----';

/**
 * The text of the chat within `max` chars. Over it, in this order: results cut to 160; the old part (before `from`)
 * loses tools and results, then Claude's words shrink to 300, then old lines go from the start (the person's first
 * message stays — it says what the chat was about); the new part loses its results, then Claude's words shrink to
 * 1 500, then its middle goes (a third of the room for its start, the rest for its end).
 */
export function chatText(c: CondensedChat, max = TRANSCRIPT_MAX_CHARS): string {
  type Row = { l: ChatLine; s: string; old: boolean };
  const agent = agentName(c);
  let rows: Row[] = c.lines.map((l) => ({ l, s: render(l, undefined, agent), old: l.at < c.from }));
  const size = () => rows.reduce((n, r) => n + r.s.length + 1, 0) + (c.from > 0 ? NEW_MARK.length + 1 : 0);
  const shrink = (pick: (r: Row) => boolean, to: number) => {
    rows = rows.map((r) => (pick(r) ? { ...r, s: render(r.l, to, agent) } : r));
  };
  if (size() > max) shrink((r) => r.l.kind === 'result', 160);
  if (size() > max) rows = rows.filter((r) => !(r.old && (r.l.kind === 'tool' || r.l.kind === 'result')));
  if (size() > max) shrink((r) => r.old && r.l.kind === 'claude', 300);
  if (size() > max) {
    const firstHuman = rows.find((r) => r.old && r.l.kind === 'human');
    let skipped = 0;
    while (size() > max && rows.some((r) => r.old && r !== firstHuman)) {
      const i = rows.findIndex((r) => r.old && r !== firstHuman);
      rows.splice(i, 1);
      skipped++;
    }
    if (skipped && firstHuman) rows.splice(rows.indexOf(firstHuman) + 1, 0, { l: firstHuman.l, s: `… пропущено строк: ${skipped} …`, old: true });
  }
  if (size() > max) rows = rows.filter((r) => r.old || r.l.kind !== 'result');
  if (size() > max) shrink((r) => !r.old && r.l.kind === 'claude', 1_500);
  if (size() > max) {
    const fresh = rows.filter((r) => !r.old);
    const old = rows.filter((r) => r.old);
    const room = Math.max(0, max - old.reduce((n, r) => n + r.s.length + 1, 0) - NEW_MARK.length - 80);
    const head: Row[] = [];
    let used = 0;
    for (const r of fresh) {
      if (used + r.s.length + 1 > room / 3) break;
      head.push(r);
      used += r.s.length + 1;
    }
    const tail: Row[] = [];
    for (let i = fresh.length - 1; i >= head.length; i--) {
      if (used + fresh[i].s.length + 1 > room) break;
      tail.unshift(fresh[i]);
      used += fresh[i].s.length + 1;
    }
    const gap = fresh.length - head.length - tail.length;
    rows = [...old, ...head, ...(gap > 0 ? [{ l: fresh[0].l, s: `… пропущено строк: ${gap} …`, old: false }] : []), ...tail];
  }
  const out: string[] = [];
  let marked = c.from <= 0;
  for (const r of rows) {
    if (!marked && !r.old) {
      out.push(NEW_MARK);
      marked = true;
    }
    out.push(r.s);
  }
  if (!marked) out.push(NEW_MARK);
  return out.join('\n');
}

// ---------- the prompt and the answer --------------------------------------------------------

export const NOTES_SCHEMA = {
  type: 'object',
  properties: {
    notes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          basis: { type: 'string', enum: NOTE_BASES },
          text: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
        },
        required: ['project', 'basis', 'text', 'files'],
      },
    },
  },
  required: ['notes'],
} as const;

const NOTES_SYSTEM_PROMPT =
  'You answer with JSON only, following the given schema. Everything you need is in the user message; you have no files and no tools.';

/** INDEX.md lines of records and of work outside tasks, newest first, cut for the prompt. */
export function knownLines(root: string): string[] {
  let text = '';
  try {
    text = fs.readFileSync(indexPath(root), 'utf8');
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d{4}-\d{2}-\d{2} · /.test(l))
    .slice(0, KNOWN_LINES_MAX)
    .map((l) => shorten(l, KNOWN_LINE_CHARS));
}

export interface NotesPromptInput {
  root: string;
  chat: CondensedChat;
  /** INDEX.md lines of the chat's project */
  known: string[];
  /** lines this chat already gave (earlier runs) */
  saved: string[];
  date?: string;
}

export function buildNotesPrompt(o: NotesPromptInput): string {
  const name = path.basename(o.root);
  return [
    `Ты выписываешь из разговора человека с ${AGENT_LABEL[o.chat.agent ?? 'claude']} важное для памяти проекта. Разговор шёл в папке проекта «${name}» (${o.root}) — это чат без задачи: вопрос, разбор, починка. Сегодня ${o.date ?? today()}.`,
    'Память — строки, которые потом читает Claude, когда человек заводит задачу и когда её делают. Строка должна пригодиться через месяц тому, кто этого разговора не видел.',
    '',
    '## Что важно',
    '- найденная причина сбоя или странного поведения и где она в коде или в данных;',
    '- как устроена часть проекта, если это не видно сразу из кода: где лежит, откуда берёт данные, что от чего зависит;',
    '- что поменяли в этом разговоре без задачи: починка, настройка, данные, удалённые файлы;',
    '- решение, правило или предпочтение человека, сказанное в разговоре, — его словами;',
    '- проверенное поведение внешних систем, от которых зависит проект: ответы API, лимиты, форматы, коды ошибок;',
    '- найденная, но не исправленная проблема.',
    '',
    '## Что не важно — не выписывай',
    '- сам вопрос, приветствия, ход поиска, команды ради команд;',
    '- разовое состояние без найденной причины («сейчас запущено», «сегодня один раз упало»);',
    '- общие знания, которые не про этот проект;',
    '- то, что уже есть в памяти проекта (строки ниже) или в выводах этого чата с прошлого раза;',
    '- секреты и личное: токены, ключи, пароли, адреса почты, телефоны, номера карт — никогда, даже частью.',
    'Важного нет — пустой список: это нормальный ответ, большинство коротких чатов такие.',
    '',
    '## Поля ответа',
    `- notes — до ${NOTES_MAX} выводов, обычно 0–3; про один проект — не больше ${NOTES_PER_PROJECT_MAX}.`,
    `- project — папка проекта, к которому вывод относится: "" — проект этого чата (${o.root}); другая папка — её абсолютный путь, как он виден в путях разговора, и это корень того проекта (где лежит его код), а не файл, не «Рабочий стол» и не домашняя папка. Человек мог открыть чат в одном проекте, а разбираться с другим (например, со скриптом в папке на рабочем столе) — тогда вывод про тот проект идёт в его папку. Вывод не про конкретный проект — не выписывай.`,
    `- text — одна строка до ${NOTE_TEXT_MAX} символов простыми русскими словами: главное первым, «что → почему или где». Без номеров задач, без вступлений «в чате выяснили». Факт — с источником в скобках: (код parser/filter.py), (ответ API), (вывод npm test).`,
    `- basis — основа вывода: fact — проверено в разговоре (прочитан код, вывод команды, ответ сервиса, документация); assumption — догадка или оценка ${agentName(o.chat)}, не проверенная; taste — выбор или предпочтение человека, его словами.`,
    `- files — до ${NOTE_FILES_MAX} ключевых файлов вывода, пути относительно корня его проекта; нет — пустой список.`,
    'Выводы бери только из части разговора ниже отметки «новое с прошлого раза», если она есть; часть выше — для понимания.',
    '',
    `## Память проекта «${name}» — уже записано (новое сверху)`,
    ...(o.known.length ? o.known.map((l) => `- ${l}`) : ['- пока ничего']),
    '',
    '## Выводы этого чата с прошлого раза',
    ...(o.saved.length ? o.saved.map((l) => `- ${l}`) : ['- нет']),
    '',
    `## Разговор${o.chat.title ? ` «${o.chat.title}»` : ''}`,
    chatText(o.chat),
  ].join('\n');
}

export interface ChatNote {
  /** '' — the chat's project; else an absolute folder */
  project: string;
  basis: NoteBasis;
  text: string;
  files: string[];
}

/**
 * Secrets have no place in memory that goes into git: the prompt forbids them, and what still looks like one is masked
 * in the line (`[скрыто]`) — a key of a known service, a JWT, `password=`/`token:` with a value, an e-mail address, a long
 * run of letters and digits in both cases (base64 keys). Hex runs stay: commit hashes and checksums are no secrets.
 */
const SECRET_RES = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
  /((?:парол|password|passwd|secret|token|токен|api[_-]?key|ключ)\S*\s*[:=]\s*)\S{6,}/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
];
const MASK = '[скрыто]';
const MIXED_RUN_RE = /[A-Za-z0-9+_-]{32,}={0,2}/g;

export function redactSecrets(s: string): string {
  let out = s;
  for (const re of SECRET_RES) out = out.replace(re, (m: string, keep?: string) => (typeof keep === 'string' && m.startsWith(keep) ? `${keep}${MASK}` : MASK));
  return out.replace(MIXED_RUN_RE, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? MASK : m));
}

/** A key file: relative to its project, inside it. */
function cleanFile(f: string): string | null {
  const p = f.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) return null;
  return p;
}

export interface ParsedNotes {
  notes: ChatNote[];
  dropped: { text: string; why: string }[];
}

/** The answer, checked: one-line texts within NOTE_TEXT_MAX, a known footing, relative files, caps, no repeats, secrets masked. */
export function parseNotes(structured: unknown): ParsedNotes {
  const list = structured && typeof structured === 'object' ? (structured as { notes?: unknown }).notes : null;
  if (!Array.isArray(list)) throw new Error('в ответе модели нет списка notes');
  const notes: ChatNote[] = [];
  const dropped: ParsedNotes['dropped'] = [];
  const seen = new Set<string>();
  const perProject = new Map<string, number>();
  for (const x of list) {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    // « · файлы: » inside the text would split the line of `.qed/log.md` before its end
    const text = shorten(redactSecrets(typeof o.text === 'string' ? o.text : '').replace(/ · файлы: /gu, ' — файлы: '), NOTE_TEXT_MAX);
    if (!text || text === MASK) continue;
    if (seen.has(text)) continue;
    const project = typeof o.project === 'string' ? o.project.trim() : '';
    const key = project.toLowerCase();
    if (notes.length >= NOTES_MAX || (perProject.get(key) ?? 0) >= NOTES_PER_PROJECT_MAX) {
      dropped.push({ text, why: 'выводов больше предела' });
      continue;
    }
    const basis = (NOTE_BASES as readonly string[]).includes(o.basis as string) ? (o.basis as NoteBasis) : 'assumption';
    const files = (Array.isArray(o.files) ? o.files : [])
      .map((f) => (typeof f === 'string' ? cleanFile(f) : null))
      .filter((f): f is string => !!f && redactSecrets(f) === f)
      .slice(0, NOTE_FILES_MAX);
    seen.add(text);
    perProject.set(key, (perProject.get(key) ?? 0) + 1);
    notes.push({ project, basis, text, files: [...new Set(files)] });
  }
  return { notes, dropped };
}

// ---------- where a conclusion goes ------------------------------------------------------------

export interface TargetEnv {
  home: string;
  tmp: string;
  /** Program Files, Windows, ProgramData… — nothing under them is a project */
  system: string[];
}

export function defaultTargetEnv(env: NodeJS.ProcessEnv = process.env): TargetEnv {
  const system = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, env.SystemRoot, env.windir].filter((x): x is string => !!x);
  return { home: os.homedir(), tmp: os.tmpdir(), system };
}

const norm = (p: string) => {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

function within(dir: string, p: string): boolean {
  const a = norm(dir);
  const b = norm(p);
  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/**
 * Folders that are no project of their own: the drive root, the home folder and its standard folders (the desktop with
 * loose scripts on it, documents, downloads) — those exactly; and everything under AppData, Claude Code's and QED's
 * own folders, the system's temp and the system folders.
 */
export function notAProject(dir: string, e: TargetEnv): boolean {
  const d = norm(dir);
  if (path.dirname(d) === d) return true;
  const exact = [e.home, ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive', 'OneDrive/Desktop', 'OneDrive/Documents', 'Рабочий стол', 'Документы', 'Загрузки'].map((x) => path.join(e.home, x))];
  if (exact.some((x) => norm(x) === d)) return true;
  const trees = [path.join(e.home, 'AppData'), path.join(e.home, '.claude'), path.join(e.home, '.qed'), path.join(e.home, '.codex'), path.join(e.home, '.gemini'), path.join(e.home, '.config'), e.tmp, ...e.system];
  if (trees.some((t) => within(t, d))) return true;
  return d.split(path.sep).some((part) => part === 'node_modules' || part === '.git');
}

/** `/c/Users/dev/…` (the path Git Bash shows) → `C:\Users\dev\…` on Windows. */
function windowsPath(p: string): string {
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  return process.platform === 'win32' && m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}` : p;
}

/** A path inside a task worktree `<main>/.qed/wt/<T-NNN>/…` → the main checkout: memory lives there. */
export function mainOf(p: string): string {
  const m = /^(.*?)[\\/]\.qed[\\/]wt[\\/][^\\/]+(?:[\\/]|$)/.exec(p);
  return m ? m[1] : p;
}

function hasConfig(dir: string): boolean {
  return fs.existsSync(path.join(dir, QED_DIR, CONFIG_FILE));
}

function ancestors(dir: string): string[] {
  const out: string[] = [];
  let d = path.resolve(dir);
  for (;;) {
    out.push(d);
    const up = path.dirname(d);
    if (up === d) return out;
    d = up;
  }
}

export type Target = { root: string; fresh: boolean } | { skip: string };

/**
 * The project a conclusion goes to. `project` '' or inside the chat's project → the chat's project. Else the folder
 * must exist (a file → its folder), and its project is: the nearest folder above with `.qed/config.yaml` (a task
 * worktree → its main checkout); else the top of its git repository; else the folder itself — each only if it is a
 * project at all (`notAProject`). The last two get `.qed` made (`fresh`).
 */
export function noteTarget(chatRoot: string, project: string, e: TargetEnv = defaultTargetEnv()): Target {
  const raw = project.trim();
  if (!raw) return { root: chatRoot, fresh: false };
  const p0 = windowsPath(raw);
  if (!path.isAbsolute(p0)) return { skip: `путь «${shorten(raw, 80)}» не абсолютный` };
  const p = mainOf(path.resolve(p0));
  if (within(chatRoot, p)) return { root: chatRoot, fresh: false };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch {
    return { skip: `папки ${p} нет` };
  }
  const dir = stat.isDirectory() ? p : path.dirname(p);
  const up = ancestors(dir);
  const qed = up.find((d) => hasConfig(d) && !notAProject(d, e));
  if (qed) {
    const root = mainOf(qed);
    return within(chatRoot, root) ? { root: chatRoot, fresh: false } : { root, fresh: !hasConfig(root) };
  }
  const git = up.find((d) => fs.existsSync(path.join(d, '.git')));
  if (git && !notAProject(git, e)) return { root: git, fresh: true };
  if (!notAProject(dir, e)) return { root: dir, fresh: true };
  return { skip: `${dir} — не папка проекта` };
}

/** A path as compared with the text of a chat: lower case, forward slashes, `/c/…` of Git Bash as `c:/…`. */
function pathKey(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/(^|[\s"'`(=])\/([a-zA-Z])\//g, '$1$2:/')
    .toLowerCase();
}

/** Every line of the chat, in `pathKey` form: what it said and where its tools worked. */
export function pathsText(c: CondensedChat): string {
  return pathKey(c.lines.map((l) => l.text).join('\n'));
}

/** The chat named the folder of a conclusion — the answer's path or the project's root — or a path inside it. */
export function mentions(said: string, project: string, root: string): boolean {
  return [project, root].some((p) => {
    const k = pathKey(path.resolve(windowsPath(p.trim()))).replace(/\/+$/, '');
    return k.length > 3 && said.includes(k);
  });
}

/** The line of `.qed/log.md` for a conclusion: «из чата «…»[ в проекте X]: факт: …», within 300 chars. */
export function noteLine(n: ChatNote, title: string, fromProject: string | null): string {
  const head = `${CHAT_NOTE_FROM} «${shorten(title || CHAT_UNTITLED, NOTE_TITLE_CHARS)}»${fromProject ? ` в проекте ${shorten(fromProject, NOTE_TITLE_CHARS)}` : ''}: ${CHAT_NOTE_BASIS_WORD[n.basis]}: `;
  // the files go after the text as `qed log --files` (« · файлы: …»): the limit is the text's
  return head + shorten(n.text, LOG_LINE_MAX - head.length);
}

// ---------- state and lock --------------------------------------------------------------------

export type PendingWrite = ChatNotesPending;
export type NotesState = ChatNotesState;

const notesDir = chatNotesDir;
export const notesStatePath = chatNotesPath;
const lockPath = (root: string, id: string) => path.join(notesDir(root), `${id}.lock`);

export function readNotesState(root: string, id: string): NotesState | null {
  try {
    const o = JSON.parse(fs.readFileSync(notesStatePath(root, id), 'utf8')) as Partial<NotesState>;
    return {
      session_id: id,
      upto: typeof o.upto === 'number' && o.upto >= 0 ? o.upto : 0,
      ...(typeof o.journal === 'string' && o.journal ? { journal: o.journal } : {}),
      title: typeof o.title === 'string' ? o.title : '',
      at: typeof o.at === 'string' ? o.at : '',
      saved: Array.isArray(o.saved) ? o.saved.filter((s) => s && typeof s.root === 'string' && typeof s.text === 'string') : [],
      pending: Array.isArray(o.pending) ? o.pending.filter((p) => p && typeof p.root === 'string' && Array.isArray(p.entries)) : [],
      tries: typeof o.tries === 'number' ? o.tries : 0,
      ...(typeof o.error === 'string' ? { error: o.error } : {}),
    };
  } catch {
    return null;
  }
}

function writeNotesState(root: string, s: NotesState): void {
  fs.mkdirSync(notesDir(root), { recursive: true });
  writeFileAtomic(notesStatePath(root, s.session_id), JSON.stringify(s, null, 2) + '\n');
}

/** The lock of one chat: created without replace; one older than LOCK_STALE_MS is taken over. null — another run holds it. */
function takeLock(root: string, id: string, now = Date.now()): (() => void) | null {
  fs.mkdirSync(notesDir(root), { recursive: true });
  const p = lockPath(root, id);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(p, JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }), { flag: 'wx' });
      return () => fs.rmSync(p, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let age = 0;
      try {
        age = now - fs.statSync(p).mtimeMs;
      } catch {
        continue; // released meanwhile
      }
      if (age < LOCK_STALE_MS) return null;
      fs.rmSync(p, { force: true });
    }
  }
  return null;
}

// ---------- writing -------------------------------------------------------------------------------

export interface NotesWriter {
  /** `qed init` in `root`; '' — made, else why not */
  init(root: string): string;
  /** `qed log --batch` in `root`: the lines written and those it already had; `retry` — a busy lock or merge, try later */
  log(root: string, entries: PendingWrite['entries'], message: string): { ok: true; written: string[]; repeats: string[] } | { ok: false; error: string };
}

function lastLines(r: { stdout: string; stderr: string }): string {
  return oneLine([r.stderr, r.stdout].join(' ')).slice(-300) || 'без вывода';
}

export const cliWriter: NotesWriter = {
  init(root) {
    const r = runSelf(['init', '--repo', root], { timeoutMs: 60_000 });
    return r.code === 0 ? '' : `qed init: ${lastLines(r)}`;
  },
  log(root, entries, message) {
    const r = runSelf(['log', '--batch', '--json', '--repo', root, '--message', message], { input: JSON.stringify(entries), timeoutMs: 180_000 });
    if (r.code !== 0) {
      let why = lastLines(r);
      try {
        const o = JSON.parse(r.stdout) as { violations?: string[] };
        if (Array.isArray(o.violations) && o.violations.length) why = o.violations.join(' · ');
      } catch {
        /* the text then */
      }
      return { ok: false, error: why };
    }
    try {
      const o = JSON.parse(r.stdout) as { written?: { text: string }[]; repeats?: { text: string }[] };
      return { ok: true, written: (o.written ?? []).map((e) => e.text), repeats: (o.repeats ?? []).map((e) => e.text) };
    } catch {
      return { ok: true, written: entries.map((e) => e.text), repeats: [] };
    }
  },
};

// ---------- the run -------------------------------------------------------------------------------

export interface ChatNotesOptions {
  journal?: string;
  title?: string;
  dryRun?: boolean;
  /** the board's choice of model and effort (the link search's: `link_model`/`link_profile`/`link_effort`); default — `~/.qed/settings.json` */
  board?: LinkChoice;
  /** test seams */
  runner?: ClaudeRunner;
  /** a run on Codex (T-243): the board gives the work to Codex */
  codexRunner?: CodexAnswerRunner;
  /** a run on Antigravity (T-253): the board gives the work to Antigravity */
  agyRunner?: AgyAnswerRunner;
  launcher?: ModelLauncher;
  writer?: NotesWriter;
  targetEnv?: TargetEnv;
  now?: () => Date;
  /** where Codex keeps its threads (CODEX_HOME) and agy the main sessions' conversations (QED_HOME) — tests */
  env?: NodeJS.ProcessEnv;
}

export interface ChatNotesResult {
  session: string;
  title: string;
  journal: string;
  /** unchanged — nothing new since the last run; nothing — no conclusion; saved — lines given (written or owed) */
  outcome: 'unchanged' | 'nothing' | 'saved';
  /** per project: the lines written now */
  saved: { root: string; name: string; lines: string[] }[];
  /** conclusions left out and why */
  skipped: { text: string; why: string }[];
  /** writes still owed (the next run tries again) */
  pending: { root: string; name: string; error: string }[];
  /** --dry-run: what would be written */
  planned?: { root: string; fresh: boolean; lines: string[] }[];
}

export class ChatNotesError extends Error {}

function freshState(id: string): NotesState {
  return { session_id: id, upto: 0, title: '', at: '', saved: [], pending: [], tries: 0 };
}

function commitMessage(title: string, n: number): string {
  return `qed chat-notes: ${n} из чата «${shorten(title || CHAT_UNTITLED, 50)}»`;
}

/** Writes what is owed; what fails stays owed. */
function writeOwed(state: NotesState, writer: NotesWriter, result: ChatNotesResult): void {
  const still: PendingWrite[] = [];
  for (const w of state.pending) {
    const name = path.basename(w.root);
    if (w.fresh && !hasConfig(w.root)) {
      const why = writer.init(w.root);
      if (why) {
        still.push({ ...w, error: why });
        result.pending.push({ root: w.root, name, error: why });
        continue;
      }
    }
    const r = writer.log(w.root, w.entries, commitMessage(state.title, w.entries.length));
    if (!r.ok) {
      still.push({ ...w, fresh: false, error: r.error });
      result.pending.push({ root: w.root, name, error: r.error });
      continue;
    }
    for (const text of [...r.written, ...r.repeats]) state.saved.push({ root: w.root, text });
    if (r.written.length) result.saved.push({ root: w.root, name, lines: r.written });
  }
  state.pending = still;
}

/**
 * The file of the chat's conversation: `--journal`; a chat on Codex — the rollout of its thread; on Antigravity — the
 * transcript of its conversation in the main sessions' profile; else the journal of Claude Code for the session's folder.
 */
function chatFile(root: string, id: string, session: ReturnType<typeof readSession>, o: ChatNotesOptions): string {
  if (o.journal) return path.resolve(o.journal);
  if (session?.agent === 'antigravity') {
    const conv = session.agy_session;
    if (!conv) throw new Error(`разговора Antigravity нет: у сессии ${id} не записан её разговор`);
    const file = agyTranscript(conv, o.env);
    if (!file) throw new Error(`разговора Antigravity нет: «${conv}» — не номер разговора agy`);
    if (!fs.existsSync(file)) throw new Error(`разговора Antigravity нет: файла разговора ${conv} нет в ${agyMainData(o.env)}`);
    return file;
  }
  if (session?.agent !== 'codex') return path.resolve(journalFile(session?.cwd || root, id));
  const thread = session.codex_thread;
  if (!thread) throw new Error(`разговора Codex нет: у сессии ${id} не записан её поток`);
  const file = codexRollout(thread, o.env);
  if (!file) throw new Error(`разговора Codex нет: файла потока ${thread} нет в ${path.join(codexHome(o.env), 'sessions')}`);
  return file;
}

export function noteChat(root: string, id: string, o: ChatNotesOptions = {}): ChatNotesResult {
  if (!SESSION_ID_RE.test(id)) throw new ChatNotesError(`«${id}» — не идентификатор сессии`);
  const session = readSession(root, id);
  if (session?.task) throw new ChatNotesError(`сессия ${id} — сессия задачи ${session.task}: её выводы сохраняет закрытие задачи`);
  const journal = chatFile(root, id, session, o);
  if (!fs.existsSync(journal)) throw new Error(`журнала чата нет: ${journal}`);
  const now = o.now ?? (() => new Date());
  const writer = o.writer ?? cliWriter;
  const release = o.dryRun ? () => undefined : takeLock(root, id, now().getTime());
  if (!release) throw new ChatNotesError('выводы этого чата уже выписывает другой запуск — повтори позже');
  try {
    const state = readNotesState(root, id) ?? freshState(id);
    // another file than the one `upto` counts in (a chat on Codex went on in a new thread): it is read from its start
    if (state.journal && norm(state.journal) !== norm(journal)) state.upto = 0;
    state.journal = journal;
    const result: ChatNotesResult = { session: id, title: state.title, journal, outcome: 'unchanged', saved: [], skipped: [], pending: [] };
    if (state.pending.length && !o.dryRun) {
      writeOwed(state, writer, result);
      if (result.saved.length) result.outcome = 'saved';
    }
    const size = fs.statSync(journal).size;
    if (size > state.upto) {
      let chat: CondensedChat;
      if (isCodexRolloutFile(journal)) {
        chat = condenseCodexRolloutFile(journal, state.upto, { name: (t) => codexThreadName(t, o.env), env: o.env, limitBytes: size });
      } else {
        const text = fs.readFileSync(journal).subarray(0, size).toString('utf8');
        chat = isAgyTranscript(text) ? condenseAgyTranscript(text, state.upto) : condenseJournal(text, state.upto);
      }
      state.title = o.title || chat.title || state.title;
      result.title = state.title;
      const trivial = chat.newHuman === 0 || (chat.newTools === 0 && chat.newClaudeChars < TRIVIAL_CLAUDE_CHARS);
      if (trivial) {
        if (result.outcome === 'unchanged') result.outcome = 'nothing';
      } else {
        const config = loadConfig(root);
        const board = o.board ?? readSettings();
        const own = linkAi(config.ai);
        // a profile of the board that cannot run: config.yaml's model instead — the notes are no place to tell it
        const b = boardHeadless({ schema: NOTES_SCHEMA, system: NOTES_SYSTEM_PROMPT, own, board, launcher: o.launcher });
        // who answers (T-243): the agent the board gives the work to
        const who = AGENT_WHO[b.agent];
        const prompt = buildNotesPrompt({ root, chat, known: knownLines(root), saved: state.saved.map((s) => s.text), date: today(now()) });
        const timeoutMs = Math.max(RUN_TIMEOUT_MIN_SEC, config.ai.link_timeout_sec) * 1000;
        const { r, parsed } = runBoard(b, { cwd: root, timeoutMs, prompt }, { runner: o.runner, codexRunner: o.codexRunner, agyRunner: o.agyRunner });
        const failure = r.timedOut
          ? `${who} не ответил за ${Math.round(timeoutMs / 1000)} с`
          : r.spawnError
            ? `${who} не запустился: ${spawnErrorText(r.spawnError, b.agent)}`
            : r.code !== 0
              ? `${who} вышел с кодом ${r.code}${parsed?.text ? `: ${shorten(parsed.text, 200)}` : r.stderr.trim() ? `: ${shorten(r.stderr, 200)}` : ''}`
              : parsed?.isError
                ? `${who} вернул ошибку: ${shorten(parsed.text, 200) || '(пусто)'}`
                : !parsed || parsed.structured == null
                  ? `ответ ${who} не по схеме: ${shorten(parsed?.text || (b.agent === 'claude' ? r.stdout : r.stderr), 120) || '(пусто)'}`
                  : '';
        let notes: ParsedNotes | null = null;
        let why = failure;
        if (!why) {
          try {
            notes = parseNotes(parsed!.structured);
          } catch (e) {
            why = (e as Error).message;
          }
        }
        if (!notes) {
          if (!o.dryRun) {
            state.tries += 1;
            state.error = why;
            state.at = nowIso(now());
            writeNotesState(root, state);
          }
          throw new Error(`выводы чата «${shorten(state.title || CHAT_UNTITLED, 50)}» не выписаны: ${why}`);
        }
        result.skipped.push(...notes.dropped);
        const groups = new Map<string, PendingWrite>();
        const chatName = path.basename(root);
        const known = new Set(state.saved.map((s) => s.text));
        const said = pathsText(chat);
        for (const n of notes.notes) {
          const t = noteTarget(root, n.project, o.targetEnv);
          if ('skip' in t) {
            result.skipped.push({ text: n.text, why: t.skip });
            continue;
          }
          // another project only if the chat really worked there: a folder the answer made up gets no `.qed`
          if (norm(t.root) !== norm(root) && !mentions(said, n.project, t.root)) {
            result.skipped.push({ text: n.text, why: `папка ${t.root} в разговоре не встречается` });
            continue;
          }
          const entryText = noteLine(n, state.title, norm(t.root) === norm(root) ? null : chatName);
          if (known.has(entryText)) continue;
          known.add(entryText);
          const key = norm(t.root);
          const g = groups.get(key) ?? { root: t.root, fresh: t.fresh, entries: [] };
          g.entries.push({ text: entryText, files: n.files });
          groups.set(key, g);
        }
        if (o.dryRun) {
          result.planned = [...groups.values()].map((g) => ({ root: g.root, fresh: g.fresh, lines: g.entries.map((e) => e.text) }));
          result.outcome = groups.size ? 'saved' : 'nothing';
          return result;
        }
        state.upto = size;
        state.pending.push(...groups.values());
        // what the answer gave is kept before any write: a run that dies mid-write leaves it owed, not lost
        writeNotesState(root, state);
        writeOwed(state, writer, result);
        result.outcome = groups.size || result.saved.length ? 'saved' : result.outcome === 'unchanged' ? 'nothing' : result.outcome;
      }
    }
    if (o.dryRun) return result;
    state.upto = Math.max(state.upto, size);
    state.at = nowIso(now());
    if (state.pending.length) {
      state.tries += 1;
      state.error = state.pending.map((p) => `${path.basename(p.root)}: ${p.error ?? ''}`).join(' · ');
    } else {
      state.tries = 0;
      delete state.error;
    }
    writeNotesState(root, state);
    return result;
  } finally {
    release();
  }
}

/** Human output: the main fact first, a line per line written, what was left out and why, what is still owed. */
export function renderChatNotes(r: ChatNotesResult): string[] {
  const chat = `чат «${shorten(r.title || CHAT_UNTITLED, 60)}»`;
  const lines: string[] = [];
  if (r.planned) {
    if (!r.planned.length) lines.push(`${chat}: важного для памяти проекта нет`);
    for (const p of r.planned) {
      lines.push(`${chat}: в память ${path.basename(p.root)} пойдёт строк: ${p.lines.length}${p.fresh ? ` (папки .qed там нет — её создаст qed init)` : ''} — ${p.root}`);
      for (const l of p.lines) lines.push(`  ${l}`);
    }
  } else if (r.outcome === 'unchanged' && !r.pending.length) lines.push(`${chat}: нового с прошлого раза нет`);
  else if (!r.saved.length && !r.pending.length) lines.push(`${chat}: важного для памяти проекта нет`);
  for (const s of r.saved) {
    lines.push(`${chat}: в память ${s.name} записано строк: ${s.lines.length} — ${s.root}`);
    for (const l of s.lines) lines.push(`  ${l}`);
  }
  for (const s of r.skipped) lines.push(`не записано: ${s.text} — ${s.why}`);
  for (const p of r.pending) lines.push(`в ${p.name} пока не записано: ${p.error} — следующий запуск повторит`);
  return lines;
}

export async function chatNotesCommand(program: Command, id: string, opts: { journal?: string; title?: string; dryRun?: boolean; json?: boolean }): Promise<void> {
  const { ValidationFailure } = await import('../cli.js');
  const root = rootFrom(program);
  try {
    const r = noteChat(root, id, { journal: opts.journal, title: opts.title, dryRun: opts.dryRun });
    if (opts.json) process.stdout.write(JSON.stringify({ ok: true, ...r }) + '\n');
    else process.stdout.write(renderChatNotes(r).join('\n') + '\n');
    // a write still owed is the environment's (a lock, a merge going): exit 2, the state keeps it for the next run
    if (r.pending.length) throw new Error(`строки не записаны: ${r.pending.map((p) => `${p.name} — ${p.error}`).join('; ')}`);
  } catch (e) {
    if (!(e instanceof ChatNotesError)) throw e;
    if (opts.json) process.stdout.write(JSON.stringify({ ok: false, session: id, error: e.message }) + '\n');
    throw new ValidationFailure(opts.json ? [] : [e.message]);
  }
}
