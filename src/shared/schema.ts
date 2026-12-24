/**
 * QED shared schema: types, constants, frontmatter parse/serialize, section parser.
 * Single source of truth for all modules (core/context/server/skills/ui).
 */
import YAML from 'yaml';
import { isEffortLevel, isHelperId, isModelValue, type HelperId } from './api.js';
import { type BasisKind, type BasisPoint, type RecordRelations, isBasisKind, parseBasisLine } from './basis.js';
import { ASK_LABEL_RE, offersClosing } from './asks.js';
import { BACKGROUND_SERVER, BACKGROUND_WAKEUP, BACKGROUND_WATCH, oneLine, shorten } from './labels.js';
import { startAtMs } from './startat.js';

// ---------- statuses & enums ------------------------------------------------

export const TASK_STATUSES = ['backlog', 'doing', 'done', 'dropped'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const RECORD_STATUSES = ['draft', 'accepted', 'provisional', 'superseded', 'rejected'] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];

export const CONFIDENCES = ['low', 'medium', 'high'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/**
 * The merge of a closed task's branch (SPEC §«Параллельная работа», T-117): `none` — merged, or nothing to merge; `waiting` — the main
 * checkout is busy (another merge, a git operation, uncommitted changes the merge would overwrite): the board's server
 * tries again by itself; `conflict` — git could not merge: the main branch is merged into the task's worktree, its
 * session resolves the conflict; `failed` — the merge result did not pass: the project's checks failed on it, or a
 * resolution of a conflict on the branch dropped what one of the sides wrote; `pending` — the branch did not merge for
 * another reason (git refused): «Влить ветку» on the card tries again.
 */
export const MERGE_STATES = ['none', 'pending', 'waiting', 'conflict', 'failed'] as const;
export type MergeState = (typeof MERGE_STATES)[number];

/** The branch is not in and the task's session is needed for it: a closing turn does not end the session. */
export function mergeHolds(m: MergeState | string): boolean {
  return m === 'pending' || m === 'conflict' || m === 'failed';
}

/**
 * Kind of a task (SPEC §«Карточка задачи»): `task` — an implementation, Claude changes the project; `analysis` — find out, compare,
 * choose: the outcome is a write-up `.qed/analysis/T-NNN.md` and a decision record, the project's code stays as it is.
 * Only `analysis` is written into a card (`kind: analysis`); no field = `task`, so old cards stay byte-identical.
 */
export const TASK_KINDS = ['task', 'analysis'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export function isTaskKind(v: unknown): v is TaskKind {
  return typeof v === 'string' && (TASK_KINDS as readonly string[]).includes(v);
}

/** The kind of a card: `analysis` when its field says so, else `task`. */
export function taskKind(t: { kind?: TaskKind }): TaskKind {
  return t.kind === 'analysis' ? 'analysis' : 'task';
}

/** Where the write-ups of analysis tasks live (SPEC §«Раскладка»): `.qed/analysis/T-NNN.md`, committed with the task. */
export const ANALYSIS_DIR = '.qed/analysis';

/** The write-up of an analysis among a record's `files` (`.qed/analysis/….md`, `/` separators); null — none there. */
export function analysisFileOf(files: readonly string[]): string | null {
  for (const f of files) {
    const p = f.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (p.startsWith(`${ANALYSIS_DIR}/`) && p.toLowerCase().endsWith('.md')) return p;
  }
  return null;
}

export type DecisionClass = 0 | 1 | 2;
export const DECISION_CLASSES: readonly DecisionClass[] = [0, 1, 2];

/**
 * `background` — Claude's turn is over, but work it started in the background is still running (SPEC §«Сессии, обработчики, живое состояние», `stopState`).
 * `limit` — the turn ended on the subscription limit (StopFailure `rate_limit`, T-100): Claude stopped, and nothing the
 * user types goes through until the limit resets; the session is live.
 */
export const SESSION_STATES = ['starting', 'running', 'waiting', 'background', 'limit', 'needs_input', 'ended', 'crashed'] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** Allowed card transitions (SPEC §«Карточка задачи»). Only store/CLI/server may change status. */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  backlog: ['doing', 'dropped'],
  doing: ['backlog', 'done', 'dropped'],
  done: ['dropped'],
  dropped: ['backlog'],
};
export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

// ---------- ids & regexes ---------------------------------------------------

export const TASK_ID_RE = /^T-\d{3,}$/;
export const RECORD_ID_RE = /^D-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?$/;
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Evidence lines (SPEC §«Запись решения»). Keep in sync with skills/qed-done/SKILL.md. */
export const EVIDENCE_RE = {
  // test: <command> → exit <code>[ · <key output line>]
  test: /^test:\s*(.+?)\s*(?:→|->)\s*exit\s+(\d+)\s*(?:·\s*(.+?))?\s*$/u,
  // code: <path>:<line>@<commit|HEAD>
  code: /^code:\s*(.+?):(\d+)@([0-9a-fA-F]{7,40}|HEAD)\s*$/u,
  // doc: <url|path> — <quote ≤120>
  doc: /^doc:\s*(\S+)\s*(?:—|--)\s*(.{1,120}?)\s*$/u,
} as const;
export type EvidenceType = keyof typeof EVIDENCE_RE;
export interface Evidence {
  type: EvidenceType;
  raw: string;
  /** test: command; code: path; doc: source */
  subject: string;
  /** test: exit code; code: line; doc: undefined */
  n?: number;
  /** test: key output; code: commit; doc: quote */
  extra?: string;
}
export function parseEvidence(line: string): Evidence | null {
  const s = line.trim();
  let m = EVIDENCE_RE.test.exec(s);
  if (m) return { type: 'test', raw: s, subject: m[1], n: Number(m[2]), extra: m[3] };
  m = EVIDENCE_RE.code.exec(s);
  if (m) return { type: 'code', raw: s, subject: m[1], n: Number(m[2]), extra: m[3] };
  m = EVIDENCE_RE.doc.exec(s);
  if (m) return { type: 'doc', raw: s, subject: m[1], extra: m[2] };
  return null;
}

/** Completion markers in Claude's last message (Stop hook, SPEC §«Сессии, обработчики, живое состояние»). */
export const DONE_MARKER_RE = /готово|сделано|заверш|\bdone\b|✅/iu;
/** Mentions of the closing tools are not claims of completion: `/done`, `/qed-done`, `qed done`, skill `qed-done`, the «Готово» button. */
export const DONE_MENTION_RE = /\/(?:qed-)?done\b|\bqed[\s-]+done\b|«готово»|"готово"|кнопк\S*\s+«?готово»?/giu;
/** true when the message claims the work is finished (markers outside tool mentions). */
export function claimsDone(message: string): boolean {
  return DONE_MARKER_RE.test(message.replace(DONE_MENTION_RE, ''));
}

/** Markdown marks off a line: heading/list/quote prefixes, `**`, `__`, backticks. */
function plainLine(line: string): string {
  return oneLine(line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/u, '').replace(/\*\*|__|`/g, ''));
}

/**
 * What follows a label when it says the user has nothing to do (T-077): «пока ничего», «ничего не нужно, допишу сам»,
 * «не надо», «—», «нет». Claude writes such a line while it waits for its own background work.
 */
const NOTHING_ASKED_RE = /^(?:(?:пока|сейчас|от\s+тебя)\s+)?(?:ничего|нечего|не\s+(?:нужно|надо|требуется))(?=$|[\s.,;:!…—–-])|^(?:—|–|-|нет)[.!]?$/iu;

/** The text after a label asks nothing: it says so and is no question («Тебе: ничего, если не против — начну?» asks). */
function asksNothing(rest: string): boolean {
  return !/\?\s*$/.test(rest) && NOTHING_ASKED_RE.test(rest);
}

/**
 * The line where Claude waits for the user (SPEC §«Сессии, обработчики, живое состояние», `last_ask`): the first line starting with «Тебе:» /
 * «Нужно от тебя:» / «Нужен ответ:» / «Вопрос:» (a bare label takes the next line) that asks something, else the last
 * line ending with «?». A label that says there is nothing to do («Тебе: пока ничего») asks nothing — and when every
 * label says so, a «?» line above is no question either. Fenced code is skipped. undefined = Claude asks nothing.
 * `waitsForWork` — work Claude waits for still runs (`stopAsk`): the offer to close the task asks nothing then (T-132).
 */
export function extractAsk(message: string, o: { waitsForWork?: boolean } = {}): string | undefined {
  const lines: string[] = [];
  let inFence = false;
  for (const raw of message.split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const l = plainLine(raw);
    if (l) lines.push(l);
  }
  let labelled = false;
  for (let i = 0; i < lines.length; i++) {
    if (!ASK_LABEL_RE.test(lines[i])) continue;
    labelled = true;
    const text = /:\s*$/.test(lines[i]) && lines[i + 1] ? `${lines[i]} ${lines[i + 1]}` : lines[i];
    const rest = text.replace(ASK_LABEL_RE, '').trim();
    if (asksNothing(rest) || (o.waitsForWork && offersClosing(rest))) continue;
    return shorten(text, LIMITS.askChars);
  }
  if (labelled) return undefined;
  const pick = [...lines].reverse().find((l) => /\?\s*$/.test(l));
  return pick ? shorten(pick, LIMITS.askChars) : undefined;
}


/**
 * Command lines that do not end by themselves (T-077): dev servers, watchers, tunnels, `tail -f`. Claude leaves such a
 * command running for the user and waits for nothing from it. A heuristic: a server it does not know (`node app.js`)
 * passes for work Claude waits for — the rule for Claude covers it (leaving a server to the user, it writes «Тебе: …»).
 */
const OPEN_ENDED_COMMANDS: readonly RegExp[] = [
  /(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview|(?:[\w-]+:)?watch)(?=$|[\s;&|):-])/i,
  /(?:^|[\s;&|(])vite(?=$|[\s;&|)])(?!\s+(?:build|optimize|-v|--version)\b)/i,
  /\b(?:next|nuxt|nuxi|astro|remix|ng|vue-cli-service|storybook|gatsby)\s+(?:dev|serve|develop|start)\b/i,
  /\b(?:nodemon|live-server|http-server|webpack-dev-server|browser-sync|ngrok|watchexec|uvicorn|gunicorn|hypercorn|daphne)\b/i,
  /\bwebpack\s+(?:serve|--watch)\b|\btsc\b[^;&|]*\s(?:-w|--watch)(?=$|\s)|\s--watch(?=$|\s)/i,
  /\bflask\s+run\b|\bmanage\.py\s+runserver\b|\brails\s+s(?:erver)?\b|\bphp\s+-S\b|\bhttp\.server\b|\bjupyter\s+(?:notebook|lab)\b|\bcloudflared\s+tunnel\b/i,
  /\bqed(?:\.cmd)?\s+serve\b|\bcli\.js\s+serve\b/i,
  /\btail\s+(?:-[A-Za-z]*[fF]\b|--follow\b)/,
  /\bdocker(?:-compose|\s+compose)\s+up\b(?![^;&|]*\s(?:-d|--detach)\b)/i,
  /\bkubectl\s+(?:port-forward\b|logs\b[^;&|]*\s-f\b)/i,
  /\bssh\b[^;&|]*\s-[A-Za-z]*N/,
];

/** true when the command line runs until someone stops it (`OPEN_ENDED_COMMANDS`). */
export function opensForever(command: string): boolean {
  return OPEN_ENDED_COMMANDS.some((re) => re.test(command));
}

function objects(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? v.filter((t): t is Record<string, unknown> => t !== null && typeof t === 'object') : [];
}

/**
 * The subscriptions Claude Code keeps to a page published with the Artifact tool (T-215, Claude Code 2.1.319): a
 * WebSocket task (`monitor_ws`, `persistent`, `ambient`) with no timeout — it lives till the session ends, and every Stop
 * lists it as a `monitor` with one of these descriptions («live updates for artifact <url> (…)», «presence on artifact
 * <url>», «artifact comment thread <id>»).
 */
const ARTIFACT_WATCH_RE = /^(?:live updates for|presence on) artifact\b|^artifact comment thread\b/i;

/**
 * A monitor Claude starts (the Monitor tool) ends by its `timeout_ms` — at most an hour by the tool's schema, capped
 * to 30 min by its description: a `monitor` the Stops list longer than this (since the first one that listed it) is a
 * subscription that never ends by itself, not one of Claude's (T-215). The margin covers Stops late after its start.
 */
export const MONITOR_LIFETIME_MS = 70 * 60_000;

/** When each entry of `background_tasks` was first listed by a Stop (id → ISO time); the hook keeps it in the session file. */
export type BackgroundSeen = Readonly<Record<string, string>>;

/**
 * The kind of one entry of `background_tasks` (`backgroundKinds`): its `type`, a command that never ends by itself —
 * `server`, a subscription that never ends by itself — `watch`: an MCP-less monitor with an Artifact description, or
 * one listed for longer than any monitor of Claude's lives (`seen` — the first Stops that listed the entries).
 */
function entryKind(t: Record<string, unknown>, seen: BackgroundSeen | undefined, now: number): string {
  const type = typeof t.type === 'string' && t.type ? t.type : 'unknown';
  if (type === 'shell') return typeof t.command === 'string' && opensForever(t.command) ? BACKGROUND_SERVER : type;
  // an MCP server's monitor names its server: neither rule is known to hold for it
  if (type !== 'monitor' || (typeof t.server === 'string' && t.server)) return type;
  if (typeof t.description === 'string' && ARTIFACT_WATCH_RE.test(t.description.trim())) return BACKGROUND_WATCH;
  const since = typeof t.id === 'string' && seen && Object.hasOwn(seen, t.id) ? Date.parse(seen[t.id]) : NaN;
  return Number.isFinite(since) && now - since > MONITOR_LIFETIME_MS ? BACKGROUND_WATCH : type;
}

/**
 * Background work at the end of Claude's turn, by kind: the `type` of each entry of `background_tasks` in a Stop
 * payload — `subagent`, `shell`, `monitor`, `workflow`, `teammate`, `cloud session`, `MCP task` (
 * https://code.claude.com/docs/en/hooks, «Stop input»), an entry without a type → `unknown`, a shell whose command never ends by itself →
 * `server` (`BACKGROUND_SERVER`), a subscription that never ends by itself → `watch` (`BACKGROUND_WATCH`, `entryKind`;
 * `seen` — when earlier Stops first listed the entries, `now` — this Stop's time); then one `wakeup`
 * (`BACKGROUND_WAKEUP`) per entry of `session_crons` — a wakeup Claude scheduled (ScheduleWakeup, CronCreate, `/loop`).
 * [] when the payload has neither list (Claude Code before the fields).
 */
export function backgroundKinds(payload: Record<string, unknown>, seen?: BackgroundSeen, now = Date.now()): string[] {
  const tasks = objects(payload.background_tasks).map((t) => entryKind(t, seen, now));
  return [...tasks, ...objects(payload.session_crons).map(() => BACKGROUND_WAKEUP)];
}

/** true when a Stop payload reports active scheduled wakeups / crons (`session_crons`, T-312). */
export function hasSessionCrons(payload: Record<string, unknown>): boolean {
  return objects(payload.session_crons).length > 0;
}

/** Kinds of work left running that Claude does not wait for: a server, a subscription (`backgroundKinds`). */
const LEFT_RUNNING: ReadonlySet<string> = new Set([BACKGROUND_SERVER, BACKGROUND_WATCH]);

/**
 * The work Claude waits for (SPEC §«Сессии, обработчики, живое состояние»): everything in the background but what is
 * left running — a server, a subscription (`LEFT_RUNNING`); each item starts a new turn by itself when it reports back
 * (a wakeup — when it fires). `seen`, `now` — as for `backgroundKinds`.
 */
export function awaitedWork(payload: Record<string, unknown>, seen?: BackgroundSeen, now?: number): string[] {
  return backgroundKinds(payload, seen, now).filter((k) => !LEFT_RUNNING.has(k));
}

/**
 * An entry of `background_tasks` as a Stop listed it (T-215), kept in the session file: the board's diagnostics of what
 * Claude Code counted as running — and since when, which tells a subscription from a monitor of Claude's (`entryKind`).
 */
export interface BackgroundEntry {
  id: string;
  /** Claude Code's `type`: `shell`, `subagent`, `monitor`, … */
  type: string;
  status?: string;
  /** a shell's command line */
  command?: string;
  description?: string;
  /** an MCP monitor or task: its server */
  server?: string;
  /** ISO time of the first Stop that listed it */
  seen: string;
  /** what QED counted it as (`backgroundKinds`): its type, `server`, `watch` */
  kind: string;
}

/** `seen` of the entries a session file keeps (`BackgroundEntry`), by id; malformed ones are left out. */
export function backgroundSeen(entries: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of objects(entries)) if (typeof e.id === 'string' && e.id && typeof e.seen === 'string' && e.seen) out[e.id] = e.seen;
  return out;
}

/**
 * The entries of `background_tasks` of a Stop for the session file (`BackgroundEntry`): id, type, status, command or
 * description (cut to LIMITS.backgroundTextChars), the server; `seen` carried over from `prev` (the entries the last Stop
 * kept) by id, else this Stop's time; at most LIMITS.backgroundEntries. Entries without an id are left out — nothing
 * carries them from one Stop to the next.
 */
export function backgroundEntries(payload: Record<string, unknown>, prev?: unknown, now = Date.now()): BackgroundEntry[] {
  const seen = backgroundSeen(prev);
  const at = new Date(now).toISOString();
  const text = (v: unknown) => (typeof v === 'string' && v ? shorten(v, LIMITS.backgroundTextChars) : undefined);
  const out: BackgroundEntry[] = [];
  for (const t of objects(payload.background_tasks)) {
    if (typeof t.id !== 'string' || !t.id || out.length >= LIMITS.backgroundEntries) continue;
    const e: BackgroundEntry = { id: t.id, type: typeof t.type === 'string' && t.type ? t.type : 'unknown', seen: seen[t.id] ?? at, kind: entryKind(t, seen, now) };
    const status = text(t.status);
    if (status) e.status = status;
    const command = text(t.command);
    if (command) e.command = command;
    const description = text(t.description);
    if (description) e.description = description;
    const server = text(t.server);
    if (server) e.server = server;
    out.push(e);
  }
  return out;
}

/**
 * A turn Claude Code started by itself because background work reported back: its UserPromptSubmit carries the
 * `<task-notification>` envelope instead of a prompt the user typed — it is not the user's answer (SPEC §«Сессии, обработчики, живое состояние»).
 */
export function isTaskNotification(payload: Record<string, unknown>): boolean {
  return typeof payload.prompt === 'string' && payload.prompt.trimStart().startsWith('<task-notification>');
}

/**
 * The line a Stop leaves the user waiting on (SPEC §«Сессии, обработчики, живое состояние», `last_ask`): `extractAsk` of
 * the last message. While work Claude waits for still runs (`awaitedWork`), the offer to close the task («Тебе: закрыть
 * задачу — кнопка «Готово» …») asks nothing (T-132): Claude goes on when that work reports back, and the offer comes
 * again at the end of the work. undefined = Claude asks nothing. `seen`, `now` — as for `backgroundKinds`.
 */
export function stopAsk(payload: Record<string, unknown>, seen?: BackgroundSeen, now?: number): string | undefined {
  const message = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  return extractAsk(message, { waitsForWork: awaitedWork(payload, seen, now).length > 0 });
}

/**
 * Session state after a Stop (SPEC §«Сессии, обработчики, живое состояние»): `background` while work Claude waits for is still running (`awaitedWork`) —
 * Claude goes on by itself once that work reports back; otherwise `waiting` (Claude waits for the user): nothing in the
 * background, or just a server or a subscription left running (T-215). A question asked while that work runs does not
 * call (T-209): it stays (`last_ask`, the card shows it) and calls at the Stop that leaves nothing to wait for — Claude
 * goes on before that. `seen`, `now` — as for `backgroundKinds`.
 */
export function stopState(payload: Record<string, unknown>, seen?: BackgroundSeen, now?: number): 'waiting' | 'background' {
  return awaitedWork(payload, seen, now).length ? 'background' : 'waiting';
}

/** The `error` of a StopFailure the subscription limit ends a turn with (https://code.claude.com/docs/en/hooks, «StopFailure input»). */
export const LIMIT_ERROR = 'rate_limit';

/**
 * Session state after a StopFailure — the turn ended on an API error, no Stop comes (SPEC §«Сессии, обработчики, живое состояние», T-100): the limit —
 * `limit` (Claude stopped until it resets; no call: nothing the user types goes through before that); any other error
 * (Anthropic overloaded, the login refused, the answer cut) — `waiting`: the turn is over and only the user can go on.
 */
export function stopFailureState(payload: Record<string, unknown>): 'limit' | 'waiting' {
  return payload.error === LIMIT_ERROR ? 'limit' : 'waiting';
}

// ---------- sections of a decision record ----------------------------------

export const SECTION = {
  problem: 'Проблема',
  alternatives: 'Альтернативы',
  decision: 'Решение',
  falsifier: 'Что опровергнет решение',
  evidence: 'Доказательства',
  unverified: 'Не проверено',
  spike: 'Эксперимент',
  /**
   * every class, after «Решение»: 1–5 lines `- вкус: …` / `- факт: … (источник)` / `- допущение: …` — what each point of
   * the choice stands on (T-177, `basisIn`); none — a warning only
   */
  basis: 'На чём стоит',
  /** optional: `- D-…: <which point of that record, and what holds now>` — `qed index` writes «Пересмотрено» into it */
  revises: 'Пересматривает',
  /** optional: `- D-… «…»` — the records the session opened and relied on (how complete the start was) */
  builtOn: 'Опирался на',
  /** written by `qed index` into a record a later one revises: `- <дата> D-… «…»: <what holds now>` */
  revised: 'Пересмотрено',
} as const;
export type SectionKey = keyof typeof SECTION;

/** Former section titles still accepted when reading (`findSection`): «Спайк» became «Эксперимент» on 21.10.2026. */
export const SECTION_ALIASES: Readonly<Record<string, readonly string[]>> = {
  [SECTION.spike]: ['Спайк'],
};

export const REQUIRED_SECTIONS: Record<DecisionClass, readonly string[]> = {
  0: [SECTION.decision, SECTION.evidence],
  1: [SECTION.problem, SECTION.alternatives, SECTION.decision, SECTION.falsifier, SECTION.evidence, SECTION.unverified],
  2: [SECTION.problem, SECTION.alternatives, SECTION.decision, SECTION.falsifier, SECTION.evidence, SECTION.unverified, SECTION.spike],
};

/** Lines required inside each `### <alternative>` sub-section (class 1/2). */
export const ALTERNATIVE_LINE_RE = {
  rejected: /^отвергнута:\s*\S/iu,
  wouldRefute: /^опровергло бы:\s*\S/iu,
} as const;

export const LIMITS = {
  maxAlternatives: 3,
  minAlternativesClass1: 2,
  maxBodyLinesClass1: 80,
  maxDecisionLinesClass0: 5,
  maxRelated: 3,
  minEvidenceClass0: 1,
  minEvidenceClass1: 2,
  relatedRecords: 10,
  relatedChars: 9000,
  additionalContextChars: 9000, // Claude Code cap is 10 000
  lastMessageChars: 300,
  /** `last_ask`: the line where Claude waits for the user */
  askChars: 200,
  /** `SessionFile.background_tasks`: the entries of the last Stop kept (T-215) — the board's diagnostics */
  backgroundEntries: 20,
  /** `SessionFile.background_tasks[]`: a command line, a description, a status, a server */
  backgroundTextChars: 200,
  /** task title (`qed new` cut, `qed link` AI title) */
  titleChars: 60,
  /** `link_reasons` value: why a task is linked — read in one glance on the board */
  reasonChars: 80,
  /** `link_conflicts[].reason` */
  conflictReasonChars: 100,
  /** `link_conflicts[].point` / `.source`, and a point of «На чём стоит» in the link prompt and the session start */
  basisPointChars: 200,
  /** `builds_on` entries the AI of `qed link` may set; entries added with `qed use` are not counted */
  maxBuildsOn: 3,
  /** a record the task builds on, in full at session start («Решение», «Не проверено», write-up): at most this much */
  buildsOnChars: 1500,
  /** «## Суть» of an analysis task's own write-up at session start (it survives `/clear`) */
  analysisGistChars: 1500,
  /** the first line of «Решение»: what was chosen and what follows — the line of the record in INDEX.md */
  decisionLineChars: 140,
  /** `files` of a record: its key files, not the whole diff */
  recordFiles: 5,
  /** session start: lines of records that may concern the task (the session opens the ones it needs) */
  startCandidates: 15,
  /** session start: tasks in work linked to this one either way */
  nearbyTasks: 3,
  /** UserPromptSubmit: records closed since the session started, told at most this many at once */
  closedNoticeRecords: 5,
  scrollbackBytes: 200 * 1024,
  stopTimeoutMs: 1500,
} as const;

// ---------- config ----------------------------------------------------------

export interface QedConfig {
  classes: { class1: string[]; ignore: string[] };
  /**
   * headless `claude -p` runs. `model`/`effort` — `recover`: model '' = default; effort overrides env
   * CLAUDE_CODE_EFFORT_LEVEL ('' = inherit). `link_model`/`link_effort` — `link` (title and links) while the board's
   * settings choose none (`linkAi`): '' = as `model`/`effort`.
   */
  ai: { model: string; effort: string; link_model: string; link_effort: string; link_timeout_sec: number };
  parallel: { mode: 'worktree' | 'shared' };
  limits: { related_records: number; related_chars: number };
  release: ReleaseConfig;
  merge: MergeConfig;
}

/**
 * `merge` of config.yaml (T-117): what checks the result of a task's merge before the main branch moves to it. The
 * result is checked out into a temporary copy (`git worktree add --detach`), the folders of `link` that git does not
 * keep (`node_modules`) are linked there from the main checkout, the `checks` run in it one after another; one that
 * fails keeps the branch out. No checks — the merge is checked only for conflicts and dropped lines.
 */
export interface MergeConfig {
  /** shell commands run in the copy of the merge result: `npm run typecheck`, `npm test` */
  checks: string[];
  /** folders of the main checkout not in git the checks need, linked into the copy (`node_modules`) */
  link: string[];
  /** all the checks are stopped after this long: the closing must fit into one Bash call of Claude Code with the release */
  timeout_sec: number;
}

export const MERGE_CHECK_TIMEOUT_SEC = { default: 300, min: 10, max: 540 } as const;

/**
 * What «Готово» does after the merge (SPEC §«Классы и настройки» «Выкладка», T-067): `unset` — no section in config.yaml, nobody was
 * asked yet (the closing skill asks once, before the merge); `merge` — only the merge (the answer «только слияние»,
 * kept so it is not asked again); `command` — `command` runs in the main checkout after the merge, under the merge lock.
 */
export const RELEASE_MODES = ['unset', 'merge', 'command'] as const;
export type ReleaseMode = (typeof RELEASE_MODES)[number];

/** `release` of config.yaml: written by `qed release set` (Claude, on the person's words), never by hand. */
export interface ReleaseConfig {
  mode: ReleaseMode;
  /** a shell command run in the main checkout — mostly a script of the project in git (`node scripts/release.mjs`) */
  command: string;
  /** what the release does, one line for people: «сборка, тесты, установка QED; сервер — напоминанием» */
  summary: string;
  /** path patterns (picomatch, relative to the project): a merge that brought only such files needs no release */
  skip: string[];
  /** the command is stopped after this long; the whole closing must fit into one Bash call of Claude Code (10 min) */
  timeout_sec: number;
}

export const RELEASE_SKIP_DEFAULT: readonly string[] = ['.qed/**', 'docs/**', '*.md'];
export const RELEASE_TIMEOUT_SEC = { default: 480, min: 10, max: 540 } as const;

/**
 * The last release of a task's closing — `.qed/release/T-NNN.json` of the main checkout (SPEC §«Раскладка»): the state of this
 * PC, not in git. running → the session of the task is not ended and the card says the release is going; failed → the
 * card says «влито, не выложено» and the session stays for Claude to fix it and run the release again. skipped → no
 * release ran: `asked` — the person said «закрой без выкладки» (the card says «без выкладки»), else the merge brought
 * only files of `release.skip` — an analysis, documents — and the card says nothing (T-138). ok with `manual` — the
 * project went out by hand, past the release command («уже залил», T-192): the card says «выложено вручную».
 */
export const RELEASE_STATUSES = ['running', 'ok', 'failed', 'skipped'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export interface ReleaseRun {
  task: string;
  status: ReleaseStatus;
  started: string;
  ended?: string;
  /** the process running the release (status running): a dead one — the release was cut off */
  pid?: number;
  /** HEAD of the main checkout before the merge ('' — unknown: the script releases everything) and the HEAD released */
  base: string;
  head: string;
  /** failed — the step that broke (the script's last `::step`); skipped — why there was no release */
  step?: string;
  /** failed — why, one line: the last line of the output, the exit code, the time limit */
  reason?: string;
  /** what the script asked to tell people (`::note …`): «перезапусти QED — сервер менялся» */
  notes?: string[];
  /** exit code of the command */
  code?: number;
  /**
   * skipped: the person said «закрой без выкладки» (`qed done --no-release`). Kept until the branch merges: a merge
   * the board's queue runs later does not release it either (T-138).
   */
  asked?: true;
  /**
   * ok: the project went out by hand, not by the release command — the person said so («уже залил»: `qed done
   * --already-released`, `qed release manual`). Kept until the branch merges, as `asked`: the release after a later merge
   * does not run again (T-192).
   */
  manual?: true;
  /**
   * ok: the task's own release failed, and a later release of the project took its merge out with its own (T-204: the
   * release of a branch that waited in the queue) — that task's number and title.
   */
  by?: string;
  by_title?: string;
}

export function normalizeReleaseRun(v: unknown): ReleaseRun | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const task = str(r.task);
  const status = str(r.status) as ReleaseStatus;
  if (!TASK_ID_RE.test(task) || !RELEASE_STATUSES.includes(status)) return null;
  const out: ReleaseRun = { task, status, started: str(r.started), base: str(r.base), head: str(r.head) };
  if (r.ended != null) out.ended = str(r.ended);
  if (typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 0) out.pid = r.pid;
  if (r.step != null && str(r.step)) out.step = str(r.step);
  if (r.reason != null && str(r.reason)) out.reason = str(r.reason);
  const notes = strList(r.notes);
  if (notes.length) out.notes = notes;
  if (typeof r.code === 'number' && Number.isFinite(r.code)) out.code = r.code;
  if (r.asked === true && status === 'skipped') out.asked = true;
  if (r.manual === true && status === 'ok') out.manual = true;
  if (status === 'ok' && TASK_ID_RE.test(str(r.by))) {
    out.by = str(r.by);
    if (str(r.by_title)) out.by_title = str(r.by_title);
  }
  return out;
}

// ---------- second opinion (T-072, D-2026-10-26-T070) ----------------------------------------------

/**
 * The last second opinion of a task — `.qed/review/T-NNN.json` of the main checkout (SPEC §«Раскладка»): the state of this PC,
 * not in git (the folder has its own `.gitignore` «*», as `.qed/release/`). queued — ordered while Claude works (T-203):
 * the board's server starts it when the task's session offers to close the task (`closesWork`), its `started` is when
 * it was ordered and `helpers` the models usable then (waiting); running — the models are looking;
 * ok — at least one answered: the answers wait for Claude (`delivered`, then `outcome`); failed — none answered;
 * stopped — «Остановить» (an order cancelled — stopped too). «running» with a dead `pid` reads as stopped «проверка
 * прервана» (the server went down).
 */
export const REVIEW_STATUSES = ['queued', 'running', 'ok', 'failed', 'stopped'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/**
 * One model of the review: waiting — in the queue (one agy per server, two Codex at most); running; ok — answered;
 * failed — fell, no login, out of quota, timed out, or no answer; skipped — not connected or not usable at the start;
 * stopped — «Остановить».
 */
export const REVIEW_HELPER_STATUSES = ['waiting', 'running', 'ok', 'failed', 'skipped', 'stopped'] as const;
export type ReviewHelperStatus = (typeof REVIEW_HELPER_STATUSES)[number];

/** Severity of a finding — the format of the answer (`[blocker] файл:строка — …`) used by the second opinion. */
export const REVIEW_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export type ReviewCounts = Record<ReviewSeverity, number>;

export interface ReviewHelperRun {
  id: HelperId;
  status: ReviewHelperStatus;
  started?: string;
  ended?: string;
  /** the model's process while it runs */
  pid?: number;
  /** ms: a moment `pid` surely was that process — taken by its parent holding it; a stop kills by it (T-198) */
  pid_at?: number;
  /** the program's version, and the model it ran ('' or absent — unknown: Codex takes its own config.toml) */
  version?: string;
  model?: string;
  /** the answer's file name in `.qed/review/` (`T-072.r1.codex.md`); absent — no answer */
  answer?: string;
  /** findings by severity, counted from the answer's lines; absent — an answer without its ВЕРДИКТ line */
  counts?: ReviewCounts;
  /** failed / skipped / stopped: why, one line for a person */
  reason?: string;
  /** the model changed files of the project (the task's copy, branches or stash of the main checkout): answer suspect */
  touched?: boolean;
}

export interface ReviewOutcome {
  accepted: number;
  rejected: number;
  at: string;
  /** one line: what Claude fixed or why nothing */
  summary?: string;
}

export interface ReviewRun {
  task: string;
  status: ReviewStatus;
  /** 1; 2 — the one automatic round after a blocker was fixed */
  round: number;
  /** code — the models look at the task's changes; analysis — at its analysis and card («оцени идею и удобство») */
  kind: 'code' | 'analysis';
  started: string;
  ended?: string;
  /** the `qed review` process running it (status running): a dead one — the review was cut off */
  pid?: number;
  /** ms: a moment `pid` surely was that process — taken by the process itself; a stop kills by it (T-198) */
  pid_at?: number;
  /** tree hash of the snapshot the models read (a copy of the index after `git add -A`): their lines are by it */
  snapshot: string;
  /** the commit the diff is taken from (where the task's branch forked) */
  base: string;
  helpers: ReviewHelperRun[];
  /** ISO time the server typed `/qed-review T-NNN` into the task's live session; absent — the answers wait for one */
  delivered?: string;
  /** Claude's verdict after `/qed-review` (`qed review T-NNN --outcome`) */
  outcome?: ReviewOutcome;
  /** failed / stopped: why, one line */
  reason?: string;
}

function countsOf(v: unknown): ReviewCounts | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : 0);
  return { blocker: n(r.blocker), major: n(r.major), minor: n(r.minor), nit: n(r.nit) };
}

export function normalizeReviewRun(v: unknown): ReviewRun | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const task = str(r.task);
  const status = str(r.status) as ReviewStatus;
  if (!TASK_ID_RE.test(task) || !REVIEW_STATUSES.includes(status)) return null;
  const round = typeof r.round === 'number' && Number.isInteger(r.round) && r.round > 0 ? r.round : 1;
  const helpers: ReviewHelperRun[] = [];
  for (const h of Array.isArray(r.helpers) ? r.helpers : []) {
    if (!h || typeof h !== 'object') continue;
    const x = h as Record<string, unknown>;
    const hs = str(x.status) as ReviewHelperStatus;
    if (!isHelperId(x.id) || !REVIEW_HELPER_STATUSES.includes(hs)) continue;
    const o: ReviewHelperRun = { id: x.id, status: hs };
    for (const k of ['started', 'ended', 'version', 'model', 'answer', 'reason'] as const) if (x[k] != null && str(x[k])) o[k] = str(x[k]);
    if (typeof x.pid === 'number' && Number.isInteger(x.pid) && x.pid > 0) o.pid = x.pid;
    if (o.pid && typeof x.pid_at === 'number' && Number.isFinite(x.pid_at) && x.pid_at > 0) o.pid_at = x.pid_at;
    const c = countsOf(x.counts);
    if (c) o.counts = c;
    if (x.touched === true) o.touched = true;
    helpers.push(o);
  }
  const out: ReviewRun = { task, status, round, kind: r.kind === 'analysis' ? 'analysis' : 'code', started: str(r.started), snapshot: str(r.snapshot), base: str(r.base), helpers };
  if (r.ended != null && str(r.ended)) out.ended = str(r.ended);
  if (typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 0) out.pid = r.pid;
  if (out.pid && typeof r.pid_at === 'number' && Number.isFinite(r.pid_at) && r.pid_at > 0) out.pid_at = r.pid_at;
  if (r.delivered != null && str(r.delivered)) out.delivered = str(r.delivered);
  if (r.reason != null && str(r.reason)) out.reason = str(r.reason);
  const oc = r.outcome && typeof r.outcome === 'object' && !Array.isArray(r.outcome) ? (r.outcome as Record<string, unknown>) : null;
  if (oc) {
    const n = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : 0);
    out.outcome = { accepted: n(oc.accepted), rejected: n(oc.rejected), at: str(oc.at) };
    if (oc.summary != null && str(oc.summary)) out.outcome.summary = str(oc.summary);
  }
  return out;
}

function mergeRelease(v: unknown): ReleaseConfig {
  const r = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const command = typeof r?.command === 'string' ? oneLineOf(r.command) : '';
  const mode: ReleaseMode = !r ? 'unset' : r.mode === 'merge' ? 'merge' : command ? 'command' : 'unset';
  const t = Math.round(num(r?.timeout_sec, RELEASE_TIMEOUT_SEC.default));
  return {
    mode,
    command: mode === 'command' ? command : '',
    summary: typeof r?.summary === 'string' ? oneLineOf(r.summary) : '',
    skip: r && r.skip != null ? strList(r.skip) : [...RELEASE_SKIP_DEFAULT],
    timeout_sec: Math.min(RELEASE_TIMEOUT_SEC.max, Math.max(RELEASE_TIMEOUT_SEC.min, t)),
  };
}

function mergeChecks(v: unknown): MergeConfig {
  const r = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const t = Math.round(num(r?.timeout_sec, MERGE_CHECK_TIMEOUT_SEC.default));
  return {
    checks: strList(r?.checks).map(oneLineOf).filter(Boolean),
    // a folder inside the project: no absolute path, no way out of it
    link: strList(r?.link)
      .map((s) => s.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
      .filter((s) => s && !s.startsWith('/') && !/^[A-Za-z]:/.test(s) && !s.split('/').includes('..')),
    timeout_sec: Math.min(MERGE_CHECK_TIMEOUT_SEC.max, Math.max(MERGE_CHECK_TIMEOUT_SEC.min, t)),
  };
}

/** A value of `ai`: '' (none — inherit), one `ok` takes, else `fallback`. */
function aiValue(v: unknown, ok: (s: string) => boolean, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  const s = v.trim();
  return s === '' || ok(s) ? s : fallback;
}

function oneLineOf(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export const DEFAULT_CONFIG: QedConfig = {
  classes: {
    class1: [
      'pyproject.toml', 'package.json', 'package-lock.json', 'requirements*.txt', 'go.mod', 'Cargo.toml',
      '**/migrations/**', '**/schema*', '**/*.proto', '**/openapi*', '**/config/**',
      '*.toml', '*.yaml', '*.yml', '.env*', '**/auth*', '**/auth*/**', '**/security*', '**/security*/**', '**/api/**',
    ],
    ignore: ['.qed/**'],
  },
  ai: { model: '', effort: 'max', link_model: 'opus', link_effort: 'medium', link_timeout_sec: 240 },
  parallel: { mode: 'worktree' },
  limits: { related_records: LIMITS.relatedRecords, related_chars: LIMITS.relatedChars },
  release: { mode: 'unset', command: '', summary: '', skip: [...RELEASE_SKIP_DEFAULT], timeout_sec: RELEASE_TIMEOUT_SEC.default },
  merge: { checks: [], link: [], timeout_sec: MERGE_CHECK_TIMEOUT_SEC.default },
};

export const CONFIG_FILE = 'config.yaml';
export const DEFAULT_CONFIG_YAML = `# Настройки QED (SPEC §«Классы и настройки»). Правит человек; модель их не меняет. Раздел release (выкладка) пишет команда qed release.
classes:
  # шаблоны путей: правка такого файла делает решение классом 1 (контракт, схема, зависимость, настройки, безопасность)
  class1:
    - pyproject.toml
    - package.json
    - package-lock.json
    - "requirements*.txt"
    - go.mod
    - Cargo.toml
    - "**/migrations/**"
    - "**/schema*"
    - "**/*.proto"
    - "**/openapi*"
    - "**/config/**"
    - "*.toml"
    - "*.yaml"
    - "*.yml"
    - ".env*"
    - "**/auth*"
    - "**/auth*/**"
    - "**/security*"
    - "**/security*/**"
    - "**/api/**"
  # эти файлы на класс не влияют
  ignore:
    - ".qed/**"
ai:
  model: ""              # пусто = модель Claude по умолчанию
  effort: max            # глубина размышлений модели при восстановлении: low|medium|high|xhigh|max; пусто = как в окружении (CLAUDE_CODE_EFFORT_LEVEL)
  link_model: opus       # модель Claude для поиска связей и названий, пока её не выбрали в настройках доски; пусто = как model
  link_effort: medium    # глубина размышлений при поиске связей (и у Codex, если у его модели она есть), пока её не выбрали в настройках доски; пусто = как effort
  link_timeout_sec: 240  # сколько секунд ждать поиск связей
parallel:
  mode: worktree         # worktree — у каждой задачи своя рабочая копия папки; shared — все задачи в одной папке
limits:
  related_records: 10    # сколько прошлых решений показывать агенту в начале сессии
  related_chars: 9000    # и сколько символов на них всего
# проверка слияния ветки задачи (SPEC §«Параллельная работа»): команды на результате слияния во временной копии — до перемотки основной ветки
# merge:
#   checks:
#     - npm run typecheck
#     - npm test
#   link:                # папки основной папки, которых нет в git: ссылкой в копию для проверки
#     - node_modules
#   timeout_sec: 300
`;

export function mergeConfig(raw: unknown): QedConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const d = DEFAULT_CONFIG;
  return {
    classes: {
      class1: strList(r.classes?.class1, d.classes.class1),
      ignore: strList(r.classes?.ignore, d.classes.ignore),
    },
    // `ai.*` go onto the command line of `claude` (`--model`, `--effort`): a model name or a level, else the default —
    // a config of another repo must not put `& …` there (T-185, N10: through cmd.exe it ran as a command)
    ai: {
      model: aiValue(r.ai?.model, isModelValue, d.ai.model),
      effort: aiValue(r.ai?.effort, isEffortLevel, d.ai.effort),
      link_model: aiValue(r.ai?.link_model, isModelValue, d.ai.link_model),
      link_effort: aiValue(r.ai?.link_effort, isEffortLevel, d.ai.link_effort),
      link_timeout_sec: num(r.ai?.link_timeout_sec, d.ai.link_timeout_sec),
    },
    parallel: { mode: r.parallel?.mode === 'shared' ? 'shared' : 'worktree' },
    limits: {
      related_records: num(r.limits?.related_records, d.limits.related_records),
      related_chars: num(r.limits?.related_chars, d.limits.related_chars),
    },
    release: mergeRelease(r.release),
    merge: mergeChecks(r.merge),
  };
}

/**
 * Model and effort of `qed link` by `config.yaml`: `link_model` / `link_effort`, empty ones fall back to `model` /
 * `effort`; '' = none set. The board's settings (`BoardSettings.link_model` / `link_effort`) come before these.
 */
export function linkAi(ai: QedConfig['ai']): { model: string; effort: string } {
  return { model: ai.link_model || ai.model, effort: ai.link_effort || ai.effort };
}

// ---------- entities --------------------------------------------------------

/**
 * A past decision the task contradicts, found by `qed link` (SPEC §«Карточка задачи»). `point`, `basis`, `source` — the
 * line of the record's «На чём стоит» the task disputes, as it stood when the search ran (T-177): absent — the record has
 * no such section, or the answer named no point of it. Whether a later record settled it is not stored: `settledBy`
 * (basis.ts) tells it from the records at every reading.
 */
export interface LinkConflict {
  decision: string;
  reason: string;
  /** the point without its word and source, ≤ LIMITS.basisPointChars */
  point?: string;
  /** what that point stands on */
  basis?: BasisKind;
  /** the brackets at the end of the point's line: where a fact comes from; absent — none */
  source?: string;
}

/**
 * A decision record the task builds on (SPEC §«Карточка задачи») — mostly a closed analysis: a soft link, it never blocks the start;
 * at session start the record comes first and in full. `qed link` sets entries from its answer; `qed use` adds them by
 * hand (`manual: true` — a repeated link search keeps those). `reason` — one line ≤ LIMITS.reasonChars, may be ''.
 */
export interface BuildsOn {
  decision: string;
  reason: string;
  manual?: boolean;
}

export interface TaskFrontmatter {
  id: string;
  title: string;
  status: TaskStatus;
  created: string; // ISO with local offset
  updated: string;
  /** `analysis` or absent (= `task`, an implementation); set by `qed link` from its answer, or by hand (`kind_manual`) */
  kind?: TaskKind;
  /** the kind was chosen by a person (`qed kind`, `qed new --kind`, the board's «…» menu): `qed link` keeps it */
  kind_manual?: boolean;
  /**
   * a deferred task (T-202): the moment the board's server starts it by itself, ISO time with its original offset
   * (`2026-11-10T10:00:00+03:00`, `src/shared/startat.ts`). Only on a task in the queue that waits for its time: the
   * start (by the clock or by hand) and the drop take the field away. Absent — an ordinary task.
   */
  start_at?: string;
  parent: string | null;
  depends_on: string[];
  related: string[];
  tags: string[];
  files: string[];
  decisions: string[];
  sessions: string[];
  linked: boolean;
  merge: MergeState;
  /** `qed link`: linked task id → short reason (one per id, whatever the kinds). Absent = none. */
  link_reasons?: Record<string, string>;
  /** `qed link`: past decisions the task contradicts. Absent = none. */
  link_conflicts?: LinkConflict[];
  /** records the task builds on (`qed link`, `qed use`); absent = none */
  builds_on?: BuildsOn[];
}
export interface Task extends TaskFrontmatter {
  /** markdown after the frontmatter */
  body: string;
  /** absolute path of the file (empty for unsaved) */
  path: string;
  /**
   * The full state left the body out (`body` is ''): a closed card whose links are in its fields (`link_reasons`) — the
   * board reads nothing of it until the card is opened, and `GET /api/tasks/:id` brings it (T-227: the bodies of closed
   * cards were ~90% of a project's state, sent to a phone after every switch and every reconnect). Absent — the body is here.
   */
  body_cut?: true;
}

export interface RecordFrontmatter {
  id: string;
  task: string;
  date: string; // YYYY-MM-DD
  title: string;
  class: DecisionClass;
  status: RecordStatus;
  supersedes: string[];
  files: string[];
  /** old records: tags; new ones have `keywords` instead */
  tags: string[];
  /** words and their synonyms a record is found by (session start, `qed related --text`) */
  keywords: string[];
  reusable: boolean;
  revisit_when: string;
  model: string;
  confidence: Confidence;
  human_reviewed: boolean;
}
export interface DecisionRecord extends RecordFrontmatter {
  body: string;
  path: string;
}

/** `.qed/sessions/<session_id>.json` (SPEC §«Сессии, обработчики, живое состояние»). */
/** A write of conclusions a chat still owes (`ChatNotesState.pending`): the lines for one project. */
export interface ChatNotesPending {
  root: string;
  /** `.qed` is to be made there first (`qed init`) */
  fresh: boolean;
  entries: { text: string; files: string[] }[];
  error?: string;
}

/**
 * `.qed/sessions/notes/<session_id>.json` (T-176): what `qed chat-notes` did with a chat without a task. Written by it
 * only; the server reads `upto`, `pending`, `tries` and `at` to decide whether the chat still owes its conclusions.
 */
export interface ChatNotesState {
  session_id: string;
  /** bytes of the journal the last answered run read: a chat continued later is asked about the rest only */
  upto: number;
  /**
   * the file `upto` counts in (T-234): a chat on Codex goes on in another file after «new conversation» (its thread
   * changes), and that file is read from its start. Absent — a state from before this field: the journal of the run.
   */
  journal?: string;
  title: string;
  /** ISO time the last run ended */
  at: string;
  /** lines written, by project */
  saved: { root: string; text: string }[];
  /** lines the answer gave whose write failed: written on the next run without asking Claude again */
  pending: ChatNotesPending[];
  /** failed runs in a row (no answer, a write that failed) — the server gives up after a few */
  tries: number;
  error?: string;
}

export interface SessionFile {
  session_id: string;
  task: string | null;
  state: SessionState;
  started: string;
  updated: string;
  ended?: string;
  end_reason?: string;
  last_message?: string;
  /** `extractAsk(last_assistant_message)` on Stop; cleared when the user answers */
  last_ask?: string;
  /** state `background`: kinds of the work Claude waits for at that Stop (`awaitedWork`) — what the board says it waits for */
  background_kinds?: string[];
  /**
   * The entries of `background_tasks` the last Stop listed (T-215, `backgroundEntries`): what Claude Code counted as
   * running, what QED made of it and since when — the diagnostics of a wait that does not end; kept by every other
   * event. Absent — that Stop listed nothing (or a session from before this field).
   */
  background_tasks?: BackgroundEntry[];
  /** true when the last Stop reported active Claude Code `session_crons` (ScheduleWakeup / CronCreate / `/loop`, T-312) */
  has_crons?: boolean;
  /** true for a board-opened chat without a task so an idle-asleep chat tab survives server restarts (T-312) */
  chat?: boolean;
  /** the task kind this session was last told (session start, then a change notice on the next prompt) */
  kind?: TaskKind;
  /** ISO time up to which the session knows the closed records (its start, then each notice on the user's prompt) */
  records_told_at?: string;
  /**
   * The session knows the links of its card (T-107): its start had a card with links, or a notice on the user's prompt
   * told them when the link search ended. false — the card had none yet; absent — a session from before this field (it
   * is told nothing new).
   */
  links_told?: boolean;
  /** the records the task builds on that the session was told (its start, then the notices on the user's prompts) */
  footings_told?: string[];
  /**
   * The records of the lines «Может касаться» its start showed (T-244): the notice of the links found later brings the
   * lines of the new links and not these again. Absent — a session from before this field: the notice may repeat a line
   * of its start.
   */
  candidates_told?: string[];
  /** ISO time: till then a hook of the user's prompt waits for the link search; another prompt meanwhile does not (T-107) */
  links_wait_until?: string;
  /** the model profile the session runs on (T-081, `SessionInfo.profile`): its next launch takes it again */
  profile?: string;
  /** its profile was changed mid-conversation (T-081, `SessionInfo.prompt_fresh`): every launch — `--system-prompt-snapshot off` */
  prompt_fresh?: boolean;
  /** the style of answers the session runs with (T-223, `SessionInfo.answer_style`): its next launch takes it again */
  answer_style?: string;
  /** the session runs on Codex or Antigravity (T-229, T-249, `SessionInfo.agent`): only the server sets it, a hook's rewrite keeps it */
  agent?: 'codex' | 'antigravity';
  /** Codex: the thread the session goes on with (`SessionInfo.codex_thread`) */
  codex_thread?: string;
  /** Codex: the model and the level of its next turns (`SessionInfo.codex_model`, `codex_effort`) */
  codex_model?: string;
  codex_effort?: string;
  /** Codex: the QED provider its conversation runs on (T-231, `SessionInfo.codex_provider`) */
  codex_provider?: string;
  /** Antigravity (T-249): the ACP session (agy's conversation) the session goes on with (`SessionInfo.agy_session`) */
  agy_session?: string;
  /** Antigravity: the model family and the level of its next turns (`SessionInfo.agy_model`, `agy_effort`) */
  agy_model?: string;
  agy_effort?: string;
  /** Antigravity: the QED provider its turns run on (T-303, `SessionInfo.agy_provider`) */
  agy_provider?: string;
  /** live inter-environment subagent (T-274): parent session id, short description, nesting depth */
  parent_session?: string;
  subagent_desc?: string;
  subagent_depth?: number;
  cwd: string;
  pid?: number;
}

export class SchemaError extends Error {
  constructor(message: string, public readonly file?: string) {
    super(file ? `${file}: ${message}` : message);
    this.name = 'SchemaError';
  }
}

// ---------- frontmatter -----------------------------------------------------

const FM_RE = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/** A top-level `key: value` line with a value on it: `[1]` the key, `[2]` the value as typed. */
const TOP_VALUE_RE = /^([A-Za-z_][\w.-]*)[ \t]*:[ \t]+(\S.*)$/;
/** A line that goes on the value above it, as YAML folds a plain value: indented, not a list item, not a comment. */
const CONTINUATION_RE = /^[ \t]+(?![ \t]*(?:-(?:[ \t]|$)|#))\S/;

/**
 * Header lines typed by hand — the session fills a record's `title` and `revisit_when` itself — break YAML with
 * plain text: `title: Пул скрытых: card.json`, `` title: `qed done` выкладывает ``, `title: "Кэш" вместо Redis`. The
 * whole file was skipped then, and the board warned while a session was still writing its draft (T-165). The line YAML
 * fails on (1-based `lineNo`), when it is a top-level `key: text`, gets that text quoted as typed, its continuation lines
 * folded in with a space. A value that opens a list `[`, a map `{`, a block `|`/`>` or an anchor/alias `&`/`*` is not
 * text and stays an error, as does a key quoted before (`done`: a line that still fails quoted is broken otherwise).
 * false — nothing to quote.
 */
function quoteValueLine(lines: string[], lineNo: number, done: Set<string>): boolean {
  let at = lineNo - 1;
  while (at > 0 && at < lines.length && CONTINUATION_RE.test(lines[at])) at--;
  const m = TOP_VALUE_RE.exec(lines[at] ?? '');
  if (!m || /^[[{|>&*]/.test(m[2])) return false;
  let end = at + 1;
  while (end < lines.length && CONTINUATION_RE.test(lines[end])) end++;
  const value = [m[2], ...lines.slice(at + 1, end)].map((s) => s.trim()).join(' ');
  if (done.has(m[1])) return false;
  done.add(m[1]);
  // JSON's string escapes are YAML's double-quoted ones: the text reads back exactly as typed; the folded lines stay
  // blank, so a later error names its line as the file has it
  lines.splice(at, end - at, `${m[1]}: ${JSON.stringify(value)}`, ...Array<string>(end - at - 1).fill(''));
  return true;
}

/**
 * The header and body of a card or record. `repaired` — the header was read only after its plain-text values were
 * quoted (`quoteValueLine`): the file as it stands is not YAML, and whoever writes it next writes it valid.
 */
export function parseFrontmatter(text: string, file?: string): { data: Record<string, unknown>; body: string; repaired: boolean } {
  const m = FM_RE.exec(text);
  if (!m) throw new SchemaError('нет шапки: файл должен начинаться со строки ---', file);
  const lines = m[1].split(/\r?\n/);
  const quoted = new Set<string>();
  let data: unknown;
  for (;;) {
    try {
      data = YAML.parse(lines.join('\n'));
      break;
    } catch (e) {
      // the error left after the typed text is quoted is what is really wrong with the file
      const line = (e as { linePos?: { line: number }[] }).linePos?.[0]?.line;
      if (!line || !quoteValueLine(lines, line, quoted)) throw new SchemaError(`шапка файла не читается как YAML: ${(e as Error).message}`, file);
    }
  }
  if (data == null) data = {};
  if (typeof data !== 'object' || Array.isArray(data)) throw new SchemaError('шапка файла должна состоять из строк «ключ: значение»', file);
  return { data: data as Record<string, unknown>, body: m[2], repaired: quoted.size > 0 };
}

export function serializeFrontmatter(data: Record<string, unknown>, body: string): string {
  const yaml = YAML.stringify(data, { lineWidth: 0, defaultStringType: 'PLAIN', defaultKeyType: 'PLAIN' }).trimEnd();
  const b = body.replace(/^\r?\n+/, '').replace(/\s+$/, '');
  return `---\n${yaml}\n---\n${b ? b + '\n' : ''}`;
}

// ---------- normalization ---------------------------------------------------

function str(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v).trim();
}
function strList(v: unknown, dflt: string[] = []): string[] {
  if (v == null) return [...dflt];
  if (Array.isArray(v)) return v.map(str).filter(Boolean);
  const s = str(v);
  return s ? [s] : [...dflt];
}
function bool(v: unknown, dflt: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v == null) return dflt;
  const s = str(v).toLowerCase();
  return s === 'true' ? true : s === 'false' ? false : dflt;
}
function num(v: unknown, dflt: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], what: string, file?: string): T {
  const s = str(v) as T;
  if (!allowed.includes(s)) throw new SchemaError(`${what}: недопустимое значение "${s}" (можно: ${allowed.join(', ')})`, file);
  return s;
}
/** `{T-002: "…"}` → trimmed one-line values; undefined when nothing is left. */
function reasonMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    const key = str(k);
    const reason = oneLine(str(val));
    if (key && reason) out[key] = reason;
  }
  return Object.keys(out).length ? out : undefined;
}
function conflictList(v: unknown): LinkConflict[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: LinkConflict[] = [];
  for (const c of v) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const decision = str(o.decision);
    if (!decision) continue;
    const point = oneLine(str(o.point));
    const source = oneLine(str(o.source));
    // a basis goes with the point it was read from: one without the other says nothing
    out.push({
      decision,
      reason: oneLine(str(o.reason)),
      ...(point && isBasisKind(o.basis) ? { point, basis: o.basis, ...(source ? { source } : {}) } : {}),
    });
  }
  return out.length ? out : undefined;
}
/**
 * `builds_on` entries: `{decision, reason?, manual?}`, or a bare record id written by hand; one entry per record (a
 * repeated one adds only its `manual` flag). undefined when nothing is left.
 */
function buildsOnList(v: unknown): BuildsOn[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: BuildsOn[] = [];
  for (const item of v) {
    const o = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const decision = o ? str(o.decision) : typeof item === 'string' ? item.trim() : '';
    if (!decision) continue;
    const manual = o ? bool(o.manual, false) : false;
    const seen = out.find((b) => b.decision === decision);
    if (seen) {
      if (manual) seen.manual = true;
      continue;
    }
    out.push({ decision, reason: o ? oneLine(str(o.reason)) : '', ...(manual ? { manual: true } : {}) });
  }
  return out.length ? out : undefined;
}

/**
 * `builds_on` after a link search: the `kept` entries stay as they are (the caller passes what survives the search —
 * every entry on a first search, the hand-added ones on a repeated one), `fresh` entries of other records follow;
 * a kept entry without a reason takes the fresh one's. One entry per record.
 */
export function mergeBuildsOn(kept: readonly BuildsOn[] | undefined, fresh: readonly BuildsOn[]): BuildsOn[] {
  const out: BuildsOn[] = (kept ?? []).map((b) => ({ ...b }));
  for (const f of fresh) {
    const seen = out.find((b) => b.decision === f.decision);
    if (!seen) out.push({ ...f });
    else if (!seen.reason && f.reason) seen.reason = f.reason;
  }
  return out;
}

export function normalizeTask(data: Record<string, unknown>, body: string, path = ''): Task {
  const id = str(data.id);
  if (!TASK_ID_RE.test(id)) throw new SchemaError(`id задачи "${id}" не вида T-NNN`, path);
  const title = str(data.title);
  if (!title) throw new SchemaError('пустое название задачи (title)', path);
  const status = oneOf(data.status, TASK_STATUSES, 'status', path);
  const parentRaw = str(data.parent);
  const now = nowIso();
  const reasons = reasonMap(data.link_reasons);
  const conflicts = conflictList(data.link_conflicts);
  const buildsOn = buildsOnList(data.builds_on);
  // tolerant: a kind nobody knows reads as an implementation instead of breaking the board
  const analysis = str(data.kind).toLowerCase() === 'analysis';
  // tolerant too: a time that does not read leaves an ordinary task; one that reads is kept in Moscow's form
  const startAt = str(data.start_at).trim();
  return {
    id,
    title,
    status,
    created: str(data.created) || now,
    updated: str(data.updated) || now,
    ...(analysis ? { kind: 'analysis' as const } : {}),
    ...(bool(data.kind_manual, false) ? { kind_manual: true } : {}),
    ...(startAtMs(startAt) !== null ? { start_at: startAt } : {}),
    parent: parentRaw && parentRaw !== 'null' ? parentRaw : null,
    depends_on: strList(data.depends_on),
    related: strList(data.related),
    tags: strList(data.tags),
    files: strList(data.files),
    decisions: strList(data.decisions),
    sessions: strList(data.sessions),
    linked: bool(data.linked, false),
    merge: oneOf(data.merge ?? 'none', MERGE_STATES, 'merge', path),
    ...(reasons ? { link_reasons: reasons } : {}),
    ...(conflicts ? { link_conflicts: conflicts } : {}),
    ...(buildsOn ? { builds_on: buildsOn } : {}),
    body,
    path,
  };
}

/**
 * Frontmatter in file order; `kind` only for an analysis, `kind_manual` only when true, `start_at` only on a deferred
 * task, `link_reasons` / `link_conflicts` / `builds_on` only when non-empty (old cards stay byte-identical).
 */
export function taskFrontmatter(t: Task): Record<string, unknown> {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    created: t.created,
    updated: t.updated,
    ...(t.kind === 'analysis' ? { kind: 'analysis' } : {}),
    ...(t.kind_manual ? { kind_manual: true } : {}),
    ...(t.start_at ? { start_at: t.start_at } : {}),
    parent: t.parent,
    depends_on: t.depends_on,
    related: t.related,
    tags: t.tags,
    files: t.files,
    decisions: t.decisions,
    sessions: t.sessions,
    linked: t.linked,
    merge: t.merge,
    ...(t.link_reasons && Object.keys(t.link_reasons).length ? { link_reasons: t.link_reasons } : {}),
    ...(t.link_conflicts?.length ? { link_conflicts: t.link_conflicts } : {}),
    ...(t.builds_on?.length
      ? { builds_on: t.builds_on.map((b) => ({ decision: b.decision, ...(b.reason ? { reason: b.reason } : {}), ...(b.manual ? { manual: true } : {}) })) }
      : {}),
  };
}

export function normalizeRecord(data: Record<string, unknown>, body: string, path = ''): DecisionRecord {
  const id = str(data.id);
  if (!RECORD_ID_RE.test(id)) throw new SchemaError(`id записи "${id}" не вида D-YYYY-MM-DD-TNNN`, path);
  const task = str(data.task);
  if (!TASK_ID_RE.test(task)) throw new SchemaError(`task "${task}" не вида T-NNN`, path);
  const title = str(data.title);
  if (!title) throw new SchemaError('пустой выбор в записи (title)', path);
  const cls = num(data.class, -1);
  if (!DECISION_CLASSES.includes(cls as DecisionClass)) throw new SchemaError(`class "${str(data.class)}" не 0|1|2`, path);
  return {
    id,
    task,
    date: str(data.date) || today(),
    title,
    class: cls as DecisionClass,
    status: oneOf(data.status ?? 'draft', RECORD_STATUSES, 'status', path),
    supersedes: strList(data.supersedes),
    files: strList(data.files),
    tags: strList(data.tags),
    keywords: strList(data.keywords),
    reusable: bool(data.reusable, false),
    revisit_when: str(data.revisit_when),
    model: str(data.model),
    confidence: oneOf(data.confidence ?? 'medium', CONFIDENCES, 'confidence', path),
    human_reviewed: bool(data.human_reviewed, false),
    body,
    path,
  };
}

export function recordFrontmatter(r: DecisionRecord): Record<string, unknown> {
  return {
    id: r.id,
    task: r.task,
    date: r.date,
    title: r.title,
    class: r.class,
    status: r.status,
    supersedes: r.supersedes,
    files: r.files,
    // tags only on old records that have them; new ones carry keywords
    ...(r.tags.length ? { tags: r.tags } : {}),
    keywords: r.keywords,
    reusable: r.reusable,
    revisit_when: r.revisit_when,
    model: r.model,
    confidence: r.confidence,
    human_reviewed: r.human_reviewed,
  };
}

// ---------- markdown sections ----------------------------------------------

export interface Section {
  level: 2 | 3;
  title: string;
  /** raw content lines joined, without the header, trimmed; HTML comments kept */
  content: string;
  children: Section[];
}

/** Parses `## ` / `### ` headers (outside fenced code) into a tree. */
export function parseSections(body: string): Section[] {
  const lines = body.split(/\r?\n/);
  const roots: Section[] = [];
  let cur2: Section | null = null;
  let cur3: Section | null = null;
  let buf: string[] = [];
  let inFence = false;
  const flush = () => {
    const target = cur3 ?? cur2;
    if (target) target.content = buf.join('\n').trim();
    buf = [];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const h2 = !inFence && /^##\s+(.+?)\s*$/.exec(line);
    const h3 = !inFence && /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flush();
      cur3 = { level: 3, title: h3[1], content: '', children: [] };
      if (cur2) cur2.children.push(cur3);
      else roots.push(cur3);
      continue;
    }
    if (h2) {
      flush();
      cur3 = null;
      cur2 = { level: 2, title: h2[1], content: '', children: [] };
      roots.push(cur2);
      continue;
    }
    buf.push(line);
  }
  flush();
  return roots;
}

/** `## <title>` section, case-insensitive; also matches the title's former names (`SECTION_ALIASES`). */
export function findSection(sections: Section[], title: string): Section | undefined {
  const names = [title, ...(SECTION_ALIASES[title] ?? [])].map((t) => t.trim().toLowerCase());
  return sections.find((s) => s.level === 2 && names.includes(s.title.trim().toLowerCase()));
}

/** A record id inside a line of text (`D-2026-10-21-T042`, with the `-2` of a second record of the day). */
export const RECORD_ID_IN_TEXT_RE = /\bD-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?/g;

/** Record ids named in `text`, in their order, each once. */
export function recordIdsIn(text: string): string[] {
  return [...new Set(text.match(RECORD_ID_IN_TEXT_RE) ?? [])];
}

/** An older record a newer one revises in part (SPEC §«Запись решения» «Пересматривает»): its id and what holds now. */
export interface Revision {
  id: string;
  /** the line without its list mark and the ids; '' — the line names the record only */
  text: string;
}

/**
 * Lines of «Пересматривает» (`SECTION.revises`): each record id there with what its lines say — the list mark, the ids
 * and the «:» / «—» after them dropped. One entry per id, in the order the ids first appear; several lines naming it
 * join their texts with «; » (T-244: the first line alone won, and 12 records lost 14 revised points from their marks).
 */
export function revisionsIn(body: string): Revision[] {
  const sec = findSection(parseSections(body), SECTION.revises);
  if (!sec) return [];
  const texts = new Map<string, string[]>();
  for (const line of nonEmptyLines(sec.content)) {
    const ids = recordIdsIn(line);
    const text = line
      .replace(RECORD_ID_IN_TEXT_RE, ' ')
      .replace(/^\s*[-*]\s*/, '')
      .replace(/^[\s,:;—–-]+/u, '')
      .replace(/\s+/g, ' ')
      .trim();
    for (const id of ids) {
      const got = texts.get(id) ?? [];
      if (text && !got.includes(text)) got.push(text);
      texts.set(id, got);
    }
  }
  return [...texts].map(([id, got]) => ({ id, text: got.join('; ') }));
}

/**
 * The points of «На чём стоит» (`SECTION.basis`, T-177): each line opening with a kind word (`parseBasisLine`), in their
 * order; other lines are skipped (`qed validate` warns of them). [] — no section, or nothing in it reads as a point.
 */
export function basisIn(body: string): BasisPoint[] {
  const sec = findSection(parseSections(body), SECTION.basis);
  if (!sec) return [];
  return nonEmptyLines(sec.content)
    .map(parseBasisLine)
    .filter((p): p is BasisPoint => p !== null);
}

/** Record ids «Опирался на» (`SECTION.builtOn`) names, each once: the records the session that wrote it relied on. */
export function builtOnIn(body: string): string[] {
  const sec = findSection(parseSections(body), SECTION.builtOn);
  return sec ? recordIdsIn(stripComments(sec.content)) : [];
}

/** What of record `r` settles a conflict with another one (`settledBy`, basis.ts): status, `supersedes`, «Пересматривает». */
export function recordRelations(r: Pick<DecisionRecord, 'id' | 'status' | 'supersedes' | 'body'>): RecordRelations {
  return { id: r.id, status: r.status, supersedes: r.supersedes, revises: revisionsIn(r.body).map((x) => x.id) };
}

/** Removes `<!-- … -->` comments (draft hints) and blank lines. */
export function stripComments(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

export function nonEmptyLines(s: string): string[] {
  return stripComments(s)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

// ---------- the text of a task («Задача») ------------------------------------------
// `qed new` and `qed edit` write it and derive the title from it, `qed describe` writes it, `qed link` (`pickTitle`)
// tells a derived title from one a person or the AI gave.

/** BOM stripped, CRLF/CR → LF, outer whitespace trimmed. */
export function normalizeText(s: string): string {
  return s.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
}

/** Reasons a text cannot go into a card section: `#`/`##` headers (outside fences) split the card; an open fence swallows the next sections. */
export function textProblems(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{1,2}\s/.test(line)) out.push(`строка «${line.slice(0, 40)}»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список`);
  }
  if (inFence) out.push('незакрытый блок кода ``` — закрой его');
  return out;
}

/**
 * Phrase boundaries for a cut title: the head ends before the mark; «?» and «!» stay with the head.
 * «. » counts only before a capital, digit or quote — «т. е.», «и т. д.» are not sentence ends.
 */
const PHRASE_BOUNDARY_RE = /(?<keep>[?!])\s|:\s|;\s|,\s|\s[—–-]\s|\.\s(?=[\p{Lu}\d«"(])/gu;
const TRAILING_PUNCT_RE = /[\s,.;:—–-]+$/u;

/** `s.slice(0, n)` that does not split a surrogate pair (an emoji cut in half is not a prefix of anything readable). */
function headOf(s: string, n: number): string {
  const end = n > 0 && n < s.length && /[\uD800-\uDBFF]/.test(s[n - 1]) ? n - 1 : n;
  return s.slice(0, end);
}

/**
 * Card title from the first non-empty line, ≤ `LIMITS.titleChars`: a longer line is cut at its last phrase boundary
 * («: », « — », «; », «. », «, », «? », «! ») in the second half of the limit, else at the last space there, else hard;
 * trailing «,.;:—–-» and spaces are dropped. Always a prefix of the trimmed first line — `qed link` (`pickTitle`)
 * relies on that to tell a derived title from one the user wrote.
 */
export function titleFromText(text: string): string {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  const max = LIMITS.titleChars;
  let head = first;
  if (first.length > max) {
    let cut = -1;
    for (const m of first.matchAll(PHRASE_BOUNDARY_RE)) {
      const end = m.index + (m.groups?.keep ? 1 : 0);
      if (end > max) break;
      if (end >= max / 2) cut = end;
    }
    if (cut < 0) {
      // last whitespace at index ≤ max: a space right after the limit keeps the whole last word
      const window = first.slice(0, max + 1);
      for (let i = window.length - 1; i >= max / 2; i--) {
        if (/\s/.test(window[i])) {
          cut = i;
          break;
        }
      }
    }
    head = cut > 0 ? first.slice(0, cut) : headOf(first, max);
  }
  return head.replace(TRAILING_PUNCT_RE, '') || head;
}

// ---------- time --------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

/** Local time ISO-8601 with offset, e.g. 2026-10-21T10:00:00+03:00 */
export function nowIso(d: Date = new Date()): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** Local date YYYY-MM-DD */
export function today(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 21.10.2026 — human format used in log.md and UI */
export function humanDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

// ---------- sections of a card body (core `qed note`/`qed describe`, context `qed link`) ----------

/** 21.10.2026 14:05 — the time stamp of every line in «Заметки» (note, start --force, drop, link). */
export function noteStamp(d: Date = new Date()): string {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface SectionSpan {
  /** index of the `## <title>` line */
  start: number;
  /** exclusive end: next `## ` header (outside code fences) or lines.length */
  end: number;
}

/** Locates the H2 section `## <title>` (case-insensitive, fenced code skipped) in LF-split lines. */
export function sectionSpan(lines: string[], title: string): SectionSpan | null {
  const want = title.trim().toLowerCase();
  let start = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const h2 = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (!h2) continue;
    if (start < 0) {
      if (h2[1].trim().toLowerCase() === want) start = i;
    } else {
      return { start, end: i };
    }
  }
  return start < 0 ? null : { start, end: lines.length };
}

/** Appends a line to the `## Заметки` section of a task body (creates it if missing). LF output. */
export function appendNote(body: string, line: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const span = sectionSpan(lines, 'Заметки');
  if (!span) {
    const trimmed = lines.join('\n').replace(/\s+$/, '');
    return `${trimmed}${trimmed ? '\n\n' : ''}## Заметки\n${line}\n`;
  }
  // strip trailing blank lines of the section, append, keep one blank line before the next header
  let insertAt = span.end;
  while (insertAt > span.start + 1 && lines[insertAt - 1].trim() === '') insertAt--;
  const out = [...lines.slice(0, insertAt), line, ...(span.end < lines.length ? [''] : []), ...lines.slice(span.end)];
  return out.join('\n').replace(/\s+$/, '') + '\n';
}

/**
 * The words of the note `qed start --now` writes (T-207): the person said in a chat to make the task and start it at
 * once («создай задачу и сразу запусти») — its session asks nothing at the start, and the tasks it depends on that are
 * not closed do not hold it. Read back by `startedNow` (the session's hooks), so the words stay as they are.
 */
export const START_NOW_NOTE = 'сразу в работу по слову пользователя';

/**
 * The fact `qed start --base` writes (T-207): the task's worktree began on that task's branch, its committed work —
 * «начата с правок T-012 «…» — закрыть после неё». `qed done` will not merge the branch while that work is not in
 * the main branch.
 */
export const START_BASE_RE = /начата с правок (T-\d{3,})\b/gu;

/**
 * The words of the note `qed start --timer` writes (T-202): the board's server started a deferred task at its time —
 * nobody sits at the session, so it asks nothing, works by the card and waits for the person with its result. Read
 * back by `startedByTimer` (the session's hooks), so the words stay as they are.
 */
export const START_TIMER_NOTE = 'отложенная задача запущена по времени';

/** The lines of «## Заметки» of a task body ('' — none). */
function notesOf(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const span = sectionSpan(lines, 'Заметки');
  return span ? lines.slice(span.start + 1, span.end).join('\n') : '';
}

/**
 * `body` with the lines of «Заметки» of `other` it lacks, in their order, after its own (T-238): the two copies of a card
 * — the main checkout's and the task worktree's — each get notes the other has not (the link search writes the main
 * one while the session writes its own), and a merge or a carry-over that took one copy whole lost the other's notes
 * (53 notes of 23 tasks in 8 projects by 19.11.2026). Nothing to add — `body` as it is.
 */
export function withNotesOf(body: string, other: string): string {
  const have = new Set(
    notesOf(body)
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim()),
  );
  let out = body;
  for (const l of notesOf(other).split('\n')) {
    const line = l.trimEnd();
    if (!line.trim() || have.has(line)) continue;
    have.add(line);
    out = appendNote(out, line);
  }
  return out;
}

/** The task was started at once on the person's word in a chat (`qed start --now`, «Заметки»). */
export function startedNow(t: { body: string }): boolean {
  return notesOf(t.body).includes(START_NOW_NOTE);
}

/** The board's server started the task at its time (`qed start --timer`, «Заметки»): a deferred task at work. */
export function startedByTimer(t: { body: string }): boolean {
  return notesOf(t.body).includes(START_TIMER_NOTE);
}

/** The tasks whose branch this task's worktree began on (`qed start --base`, «Заметки»), in order, no repeats. */
export function startBases(t: { body: string }): string[] {
  return [...new Set([...notesOf(t.body).matchAll(START_BASE_RE)].map((m) => m[1]))];
}

export {
  asksPerson,
  atWork,
  closedSessionOutcome,
  endsWork,
  isMergingSession,
  mergeWaitBlocked,
  repairSessionKind,
  reviewHolds,
  waitsForMerge,
  waitsForRelease,
  waitsForReview,
} from './asks.js';
