/**
 * Questions (AskUserQuestion) and the plan (ExitPlanMode) the `PreToolUse` hook of a board's session holds (T-053,
 * SPEC §«Сессии, обработчики, живое состояние» «Чат»): Claude Code waits for the hook's answer and shows no window of its own; the board answers
 * (`POST /api/sessions/:id/answer`, ChatAnswerRequest) and the held request gets the decision. The first answer counts,
 * from any board; a later one, or one for an ask that is gone, is refused (409). Anything else — the person lets it go
 * to the terminal, the session ends, the server stops — answers `{}`: Claude Code goes its own way and shows its window.
 *
 * A permission (T-095): the `PermissionRequest` hook of any other tool is held the same way, but Claude Code shows its
 * own window in the terminal at the same time — the first answer counts. The board's `allow` / `deny` closes that window
 * (checked on 2.1.310); an answer given in the window leaves the request open, and the hub learns it from the journal.
 *
 * The decisions Claude Code takes (2.1.310, checked live in T-053): a question — PreToolUse `allow` + `updatedInput`
 * with `answers`. The plan — the held PreToolUse answers `{}` once the board decided, and the decision goes to the
 * PermissionRequest of ExitPlanMode that Claude Code sends right after it (the same route, no `tool_use_id`, matched by
 * the session): `allow` + `updatedInput` + `setMode` back to the mode the session had before the plan, or `deny` with
 * the person's words (Claude reads exactly them). PreToolUse `allow` alone would leave the session in the mode Claude
 * Code picks — not the owner's Bypass. No decision waiting (`terminal: true`, no board, too late) → `{}`: its window.
 */
import { randomUUID } from 'node:crypto';
import { CHAT_SEND_MAX, type ChatPlanItem, type ChatQuestion, type ChatQuestionItem, type ErrorResponse } from '../../shared/api.js';

/** The tools whose calls the PreToolUse hook holds, and the item each becomes in the chat. */
export const ASK_TOOLS: Readonly<Record<string, 'question' | 'plan'>> = { AskUserQuestion: 'question', ExitPlanMode: 'plan' };
/** `permission` — what the PermissionRequest hook holds (T-095): no chat item, the session's `permission` shows it. */
export type AskKind = 'question' | 'plan' | 'permission';

/** The plan sent back without words: what Claude reads instead. */
export const PLAN_REJECT_DEFAULT = 'Доработай план';
/** `last_ask` of a session while its plan waits in the chat (a question — the question itself). */
export const PLAN_WAITS = 'План ждёт утверждения';
/** `last_ask` of a question without a readable text. */
export const QUESTION_WAITS = 'Вопрос ждёт ответа';
/** A permission held: the session's `permission` says what it is for. */
export const PERMISSION_WAITS = 'Разрешение ждёт ответа';
/** What Claude reads when the person denies a permission in the chat without words. */
export const PERMISSION_DENY_DEFAULT = 'Человек запретил это в чате доски. Не обходи запрет другим путём: скажи, что не вышло, и спроси, как быть.';
/**
 * While the board has not answered, a space goes to Claude Code this often: whitespace before the JSON (Claude Code
 * trims the body), so no idle timer of an HTTP client on the way cuts a question that waits for hours.
 */
export const ASK_KEEPALIVE_MS = 30_000;

/** The body of the hook's answer: `{}` — no decision, Claude Code goes its own way. */
export type HookAnswer = Record<string, unknown>;
export const LET_GO: HookAnswer = {};

/** A refusal of a chat request a board reads: the HTTP status, one line for a person, and an optional machine code. */
export class ChatRefusal extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
    readonly code?: ErrorResponse['code'],
  ) {
    super(message);
    this.name = 'ChatRefusal';
  }
}

/** What the hook got from Claude Code (the PreToolUse input of a held tool, or a PermissionRequest). */
export interface AskInput {
  kind: AskKind;
  /**
   * `tool_use_id`: the id of the question or the plan in the chat, the same as in the journal; a permission comes
   * without one — `perm:<uuid>`, its own
   */
  toolUseId: string;
  /** a permission: Claude Code's name of the tool it is asked for */
  tool?: string;
  /** `tool_input` as Claude Code sent it: echoed back in `updatedInput` */
  input: Record<string, unknown>;
  /** Claude Code's id of the session the call came from ('' — not sent) */
  sessionId: string;
  transcriptPath?: string;
  /** the call came from inside a subagent */
  agentId?: string;
  /** `permission_mode` of the hook's input */
  permissionMode?: string;
}

const TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
/** A tool's name as Claude Code sends it: `Bash`, `mcp__codex__codex`… */
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A permission mode as Claude Code names it (`bypassPermissions`, `acceptEdits`, `plan`…). */
const MODE_RE = /^[A-Za-z]{1,40}$/;

/** `permission_mode` of a hook's input, when it reads as one. */
export function permissionModeOf(body: unknown): string | undefined {
  const v = body && typeof body === 'object' ? (body as { permission_mode?: unknown }).permission_mode : undefined;
  return typeof v === 'string' && MODE_RE.test(v) ? v : undefined;
}

/**
 * The body of `POST /hook/ask` → what to hold: PreToolUse of AskUserQuestion / ExitPlanMode with its call's id; null —
 * not one (another tool or event, a body without an id).
 */
export function parseAskInput(body: unknown): AskInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.hook_event_name !== undefined && b.hook_event_name !== 'PreToolUse') return null;
  const kind = typeof b.tool_name === 'string' && Object.hasOwn(ASK_TOOLS, b.tool_name) ? ASK_TOOLS[b.tool_name] : undefined;
  if (!kind || typeof b.tool_use_id !== 'string' || !TOOL_USE_ID_RE.test(b.tool_use_id)) return null;
  const out: AskInput = { kind, toolUseId: b.tool_use_id, input: toolInputOf(b), sessionId: sessionIdOf(b) };
  if (typeof b.transcript_path === 'string' && b.transcript_path) out.transcriptPath = b.transcript_path;
  if (typeof b.agent_id === 'string' && b.agent_id) out.agentId = b.agent_id;
  const mode = permissionModeOf(b);
  if (mode) out.permissionMode = mode;
  return out;
}

/**
 * The body of `POST /hook/ask` → a permission to hold (T-095): PermissionRequest of any tool but ExitPlanMode (its own
 * path, `parsePlanPermission`) and AskUserQuestion (its window is the question itself: `{}` at once); null — not one.
 */
export function parsePermissionInput(body: unknown): AskInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.hook_event_name !== 'PermissionRequest' || typeof b.tool_name !== 'string' || !TOOL_NAME_RE.test(b.tool_name)) return null;
  if (b.tool_name === 'ExitPlanMode' || b.tool_name === 'AskUserQuestion') return null;
  const out: AskInput = { kind: 'permission', toolUseId: `perm:${randomUUID()}`, tool: b.tool_name, input: toolInputOf(b), sessionId: sessionIdOf(b) };
  if (typeof b.transcript_path === 'string' && b.transcript_path) out.transcriptPath = b.transcript_path;
  if (typeof b.agent_id === 'string' && b.agent_id) out.agentId = b.agent_id;
  const mode = permissionModeOf(b);
  if (mode) out.permissionMode = mode;
  return out;
}

/** PermissionRequest of ExitPlanMode: Claude Code asks for the plan's permission once the held PreToolUse let it go. */
export interface PlanPermission {
  /** Claude Code's id of the session ('' — not sent) */
  sessionId: string;
  /** `tool_input` of this request: echoed back in `updatedInput` */
  input: Record<string, unknown>;
  transcriptPath?: string;
  permissionMode?: string;
}

/** The body of `POST /hook/ask` → the plan's permission request; null — not one. */
export function parsePlanPermission(body: unknown): PlanPermission | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.hook_event_name !== 'PermissionRequest' || b.tool_name !== 'ExitPlanMode') return null;
  const out: PlanPermission = { sessionId: sessionIdOf(b), input: toolInputOf(b) };
  if (typeof b.transcript_path === 'string' && b.transcript_path) out.transcriptPath = b.transcript_path;
  const mode = permissionModeOf(b);
  if (mode) out.permissionMode = mode;
  return out;
}

function toolInputOf(b: Record<string, unknown>): Record<string, unknown> {
  return b.tool_input && typeof b.tool_input === 'object' && !Array.isArray(b.tool_input) ? (b.tool_input as Record<string, unknown>) : {};
}

function sessionIdOf(b: Record<string, unknown>): string {
  return typeof b.session_id === 'string' && SESSION_ID_RE.test(b.session_id) ? b.session_id : '';
}

/** The questions of an AskUserQuestion input, as the chat shows them; malformed entries are skipped. */
export function parseQuestions(v: unknown): ChatQuestion[] {
  if (!Array.isArray(v)) return [];
  const out: ChatQuestion[] = [];
  for (const q of v.slice(0, 20)) {
    if (!q || typeof q !== 'object') continue;
    const r = q as Record<string, unknown>;
    if (typeof r.question !== 'string' || !r.question) continue;
    const options = Array.isArray(r.options)
      ? r.options
          .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && typeof (o as Record<string, unknown>).label === 'string')
          .map((o) => ({ label: String(o.label), description: typeof o.description === 'string' ? o.description : '' }))
      : [];
    out.push({ question: r.question, header: typeof r.header === 'string' ? r.header : '', options, multiSelect: r.multiSelect === true });
  }
  return out;
}

/** The item a held question or plan shows until the journal brings its own (the same id). */
export function askItem(a: AskInput, at: string): ChatQuestionItem | ChatPlanItem {
  if (a.kind === 'question') return { kind: 'question', id: a.toolUseId, at, questions: parseQuestions(a.input.questions) };
  return { kind: 'plan', id: a.toolUseId, at, plan: typeof a.input.plan === 'string' ? a.input.plan : '' };
}

// ---------- the decisions ------------------------------------------------------------------------------

export function questionAnsweredBody(input: Record<string, unknown>, answers: Record<string, string>): HookAnswer {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input, answers } } };
}

/**
 * The plan approved, to its PermissionRequest: the input as it came, and the session back in `mode` — the one it had
 * before the plan (unknown — Claude Code picks one: the mode before plan in its Shift+Tab round).
 */
export function planApprovedBody(input: Record<string, unknown>, mode?: string): HookAnswer {
  const decision: Record<string, unknown> = { behavior: 'allow', updatedInput: { ...input } };
  if (mode) decision.updatedPermissions = [{ type: 'setMode', mode, destination: 'session' }];
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

/** The plan sent back, to its PermissionRequest: Claude reads exactly the person's words and goes on planning. */
export function planRejectedBody(feedback: string): HookAnswer {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: feedback.trim() || PLAN_REJECT_DEFAULT } } };
}

/** A permission given in the chat: the call runs as Claude made it, and Claude Code's window in the terminal closes. */
export function permissionAllowedBody(): HookAnswer {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
}

/** A permission denied in the chat: the call does not run, Claude reads the person's words (or PERMISSION_DENY_DEFAULT) and goes on. */
export function permissionDeniedBody(feedback: string): HookAnswer {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: feedback.trim() || PERMISSION_DENY_DEFAULT } } };
}

// ---------- the held calls -----------------------------------------------------------------------------

/** What became of a held call, for the chat item. */
export type AskOutcome =
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'plan'; outcome: 'approved' | 'rejected'; feedback?: string }
  | { kind: 'permission'; outcome: 'allowed' | 'denied' }
  /** let go to Claude Code's own window (`terminal: true`, the session ended, the server stops) */
  | { kind: 'let-go' };

export interface HeldAsk {
  /** what the board answers with (`ChatAnswerRequest.ask`) */
  id: string;
  /** the board's session (the pty's id) */
  session: string;
  kind: AskKind;
  toolUseId: string;
  input: Record<string, unknown>;
  /** the questions as asked: an answer must cover each */
  questions: ChatQuestion[];
  /** a permission: the tool it is asked for */
  tool?: string;
  /** a permission asked by an agent of the session: its id */
  agentId?: string;
}

/** How long a board's decision on a plan waits for the PermissionRequest that follows its PreToolUse (live: < 10 ms). */
export const PLAN_DECISION_TTL_MS = 60_000;

/**
 * The boards' decisions on plans, one per session, until the plan's PermissionRequest takes it (once) or it is
 * PLAN_DECISION_TTL_MS old. That request carries no call id: the session tells which plan it is.
 */
export class PlanDecisions {
  private readonly armed = new Map<string, { approve: boolean; feedback: string; at: number }>();

  constructor(private readonly ttlMs = PLAN_DECISION_TTL_MS) {}

  arm(session: string, approve: boolean, feedback = ''): void {
    this.armed.set(session, { approve, feedback, at: Date.now() });
  }

  /** The decision waiting for the plan's PermissionRequest of `session` (taken: gone); none or too old → null. */
  take(session: string): { approve: boolean; feedback: string } | null {
    const d = this.armed.get(session);
    this.armed.delete(session);
    if (!d || Date.now() - d.at > this.ttlMs) return null;
    return { approve: d.approve, feedback: d.feedback };
  }

  /** A decision not taken goes (another plan is asked, the plan went to the terminal, the session is over). */
  forget(session: string): void {
    this.armed.delete(session);
  }
}

/** The line the board shows for a held call (`last_ask` of its session): the first question, or that the plan waits. */
export function heldAskLine(ask: HeldAsk): string {
  if (ask.kind === 'plan') return PLAN_WAITS;
  if (ask.kind === 'permission') return PERMISSION_WAITS;
  return ask.questions[0]?.question.trim() || QUESTION_WAITS;
}

/** Why a call is not held any more: what a late answer is told. */
type ClosedWhy = 'answered' | 'approved' | 'rejected' | 'allowed' | 'denied' | 'terminal' | 'gone';

interface Closed {
  session: string;
  kind: AskKind;
  why: ClosedWhy;
}

/** Closed calls remembered for the 409 of a late answer; older ones are told «закрыт». */
const CLOSED_KEEP = 500;

/** The texts of a late answer (409). */
export const ASK_GONE: Record<AskKind, string> = {
  question: 'вопрос уже закрыт: Claude Code его больше не ждёт',
  plan: 'план уже закрыт: Claude Code его больше не ждёт',
  permission: 'разрешение уже не нужно: Claude Code его больше не ждёт — ответили в терминале или ход остановлен',
};
const ASK_CLOSED: Record<AskKind, Partial<Record<ClosedWhy, string>>> = {
  question: { answered: 'на этот вопрос уже ответили', terminal: 'вопрос ушёл в терминал — ответь там (кнопка «Терминал»)' },
  plan: { approved: 'план уже утвердили', rejected: 'план уже вернули на доработку', terminal: 'план ушёл в терминал — ответь там (кнопка «Терминал»)' },
  permission: { allowed: 'это уже разрешили', denied: 'это уже запретили', terminal: 'разрешение ушло в терминал — ответь там (кнопка «Терминал»)' },
};

/**
 * The calls held now, each with the way to answer its HTTP request (`respond` is called once). Pure bookkeeping: the
 * hub lays the asks over the chat items, the HTTP layer keeps the requests open.
 */
export class AskBook {
  private readonly held = new Map<string, HeldAsk & { respond(body: HookAnswer): void }>();
  private readonly closed = new Map<string, Closed>();

  /** Holds a call of session `session`; `respond` ends its HTTP request. */
  hold(session: string, a: AskInput, respond: (body: HookAnswer) => void): HeldAsk {
    const ask: HeldAsk & { respond(body: HookAnswer): void } = {
      id: randomUUID(),
      session,
      kind: a.kind,
      toolUseId: a.toolUseId,
      input: a.input,
      questions: a.kind === 'question' ? parseQuestions(a.input.questions) : [],
      respond,
    };
    if (a.tool) ask.tool = a.tool;
    if (a.agentId) ask.agentId = a.agentId;
    this.held.set(ask.id, ask);
    return ask;
  }

  get(id: string): HeldAsk | undefined {
    return this.held.get(id);
  }

  /** The held call of `toolUseId` in `session`, if any. */
  heldFor(session: string, toolUseId: string): HeldAsk | undefined {
    for (const a of this.held.values()) if (a.session === session && a.toolUseId === toolUseId) return a;
    return undefined;
  }

  /** The held calls of a session. */
  ofSession(session: string): HeldAsk[] {
    return [...this.held.values()].filter((a) => a.session === session);
  }

  size(): number {
    return this.held.size;
  }

  /**
   * A board's answer (`ChatAnswerRequest`, as sent) to a call of `session`: the decision goes to Claude Code at once.
   * Throws ChatRefusal: 400 — not an answer to this call; 409 — the call is not held any more.
   */
  answer(session: string, raw: unknown): { ask: HeldAsk; outcome: AskOutcome } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ChatRefusal(400, 'ответ: тело должно быть JSON-объектом');
    const req = raw as Record<string, unknown>;
    if (typeof req.ask !== 'string' || !req.ask) throw new ChatRefusal(400, 'ответ: не указан вопрос (поле ask)');
    if (req.terminal !== undefined && typeof req.terminal !== 'boolean') throw new ChatRefusal(400, 'ответ: поле terminal — true или false');
    const ask = this.held.get(req.ask);
    if (!ask || ask.session !== session) {
      const c = this.closed.get(req.ask);
      const kind = c && c.session === session ? c.kind : 'question';
      throw new ChatRefusal(409, (c && c.session === session && ASK_CLOSED[c.kind][c.why]) || ASK_GONE[kind]);
    }
    if (req.terminal === true) {
      // a permission's window is open in the terminal already: the request stays, the first answer still counts
      if (ask.kind !== 'permission') this.close(ask, 'terminal', LET_GO);
      return { ask, outcome: { kind: 'let-go' } };
    }
    if (ask.kind === 'question') {
      const answers = questionAnswers(req.answers, ask.questions);
      this.close(ask, 'answered', questionAnsweredBody(ask.input, answers));
      return { ask, outcome: { kind: 'question', answers } };
    }
    const permission = ask.kind === 'permission';
    const what = permission ? 'ответ на разрешение' : 'ответ на план';
    if (typeof req.approve !== 'boolean')
      throw new ChatRefusal(400, permission ? `${what}: поле approve — true (разрешить) или false (запретить)` : `${what}: поле approve — true (утвердить) или false (вернуть на доработку)`);
    if (req.feedback !== undefined && typeof req.feedback !== 'string') throw new ChatRefusal(400, `${what}: поле feedback — строка`);
    const feedback = typeof req.feedback === 'string' ? req.feedback : '';
    if (feedback.length > CHAT_SEND_MAX) throw new ChatRefusal(400, `${what} длиннее ${groupDigits(CHAT_SEND_MAX)} символов`);
    if (permission) {
      if (req.approve) {
        this.close(ask, 'allowed', permissionAllowedBody());
        return { ask, outcome: { kind: 'permission', outcome: 'allowed' } };
      }
      this.close(ask, 'denied', permissionDeniedBody(feedback));
      return { ask, outcome: { kind: 'permission', outcome: 'denied' } };
    }
    // the plan's PreToolUse lets the call go on; its decision goes to the PermissionRequest right after (`PlanDecisions`)
    if (req.approve) {
      this.close(ask, 'approved', LET_GO);
      return { ask, outcome: { kind: 'plan', outcome: 'approved' } };
    }
    this.close(ask, 'rejected', LET_GO);
    return { ask, outcome: feedback.trim() ? { kind: 'plan', outcome: 'rejected', feedback: feedback.trim() } : { kind: 'plan', outcome: 'rejected' } };
  }

  /** Lets a held call go its own way: `{}` to Claude Code (the session ended, the server stops). null — not held. */
  letGo(id: string): HeldAsk | null {
    const ask = this.held.get(id);
    if (!ask) return null;
    this.close(ask, 'gone', LET_GO);
    return ask;
  }

  /** Every held call goes its own way (the server stops). */
  letGoAll(): void {
    for (const id of [...this.held.keys()]) this.letGo(id);
  }

  /** Claude Code dropped the request (Esc in the terminal, its own timeout): nothing to answer. null — not held. */
  drop(id: string): HeldAsk | null {
    const ask = this.held.get(id);
    if (!ask) return null;
    this.held.delete(id);
    this.remember(ask, 'gone');
    return ask;
  }

  private close(ask: HeldAsk & { respond(body: HookAnswer): void }, why: ClosedWhy, body: HookAnswer): void {
    this.held.delete(ask.id);
    this.remember(ask, why);
    try {
      ask.respond(body);
    } catch {
      /* the request is gone already */
    }
  }

  private remember(ask: HeldAsk, why: ClosedWhy): void {
    this.closed.set(ask.id, { session: ask.session, kind: ask.kind, why });
    if (this.closed.size > CLOSED_KEEP) this.closed.delete(this.closed.keys().next().value!);
  }
}

/**
 * `answers` of an answer to a question: question text → the chosen labels joined by «, », or the person's own words.
 * Each question asked needs an answer; a question that was not asked is a mistake of the board (400).
 */
function questionAnswers(v: unknown, questions: ChatQuestion[]): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ChatRefusal(400, 'ответ на вопрос: нужно поле answers — вопрос → ответ');
  const out: Record<string, string> = {};
  const asked = new Set(questions.map((q) => q.question));
  for (const [q, a] of Object.entries(v as Record<string, unknown>)) {
    if (typeof a !== 'string') throw new ChatRefusal(400, `ответ на вопрос «${cut(q)}» — не строка`);
    if (asked.size && !asked.has(q)) throw new ChatRefusal(400, `такого вопроса Claude не задавал: «${cut(q)}»`);
    if (a.length > CHAT_SEND_MAX) throw new ChatRefusal(400, `ответ на вопрос «${cut(q)}» длиннее ${groupDigits(CHAT_SEND_MAX)} символов`);
    if (a.trim()) out[q] = a.trim();
  }
  const missing = questions.filter((q) => !out[q.question]);
  if (missing.length) throw new ChatRefusal(400, `нет ответа на вопрос «${cut(missing[0].question)}» — ответь на все вопросы`);
  if (!Object.keys(out).length) throw new ChatRefusal(400, 'ответ на вопрос пустой');
  return out;
}

function cut(s: string): string {
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

/** 100000 → «100 000» */
function groupDigits(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}
