/**
 * Validation of `POST /hook` bodies sent by `qed hook <event>` (SPEC §«Сессии, обработчики, живое состояние», api.ts HookIngest),
 * `POST /hook/agents` bodies sent by `qed hook agents` (AgentsIngest), and `POST /hook/limits` bodies sent by
 * `qed hook status` (LiveLimitsIngest, T-273).
 */
import type { AgentsIngest, HookEvent, HookIngest, LiveLimitsIngest, LiveLimitWindow } from '../shared/api.js';
import { SESSION_STATES, TASK_ID_RE, type SessionState } from '../shared/schema.js';

export const HOOK_EVENTS: readonly HookEvent[] = ['session-start', 'user-prompt-submit', 'stop', 'stop-failure', 'notification', 'session-end'];

const SESSION_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** `background_kinds`: Claude Code's task types are short words («cloud session», «MCP task») */
const MAX_KIND_CHARS = 64;
const MAX_KINDS = 64;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A SessionStart after a compaction (T-119; checked live on 2.1.314: PreCompact, SessionStart `compact`, PostCompact —
 * no prompt, no Stop): the conversation goes on, no turn begins or ends with it — mid-turn Claude works on, one while idle
 * (`/compact`, «Compacted while idle») leaves the session waiting.
 */
export function isCompaction(event: string, payload: Record<string, unknown> | undefined): boolean {
  return event === 'session-start' && payload?.source === 'compact';
}

export function parseHookIngest(body: unknown): Parsed<HookIngest> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'тело должно быть JSON-объектом' };
  const b = body as Record<string, unknown>;
  const event = b.event;
  if (typeof event !== 'string' || !HOOK_EVENTS.includes(event as HookEvent)) return { ok: false, error: `событие: ожидалось одно из ${HOOK_EVENTS.join('|')}` };
  const sessionId = b.session_id;
  if (typeof sessionId !== 'string' || !SESSION_KEY_RE.test(sessionId)) return { ok: false, error: 'идентификатор сессии пустой или недопустимый' };
  let task: string | null = null;
  if (typeof b.task === 'string' && b.task) {
    if (!TASK_ID_RE.test(b.task)) return { ok: false, error: `номер задачи «${b.task}» не вида T-001` };
    task = b.task;
  }
  const payload = b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload) ? (b.payload as Record<string, unknown>) : {};
  const out: HookIngest = {
    event: event as HookEvent,
    session_id: sessionId,
    task,
    cwd: typeof b.cwd === 'string' ? b.cwd : '',
    payload,
  };
  // a state this server does not know (a newer `qed hook` while the server waits for its restart) is dropped and derived
  // from the event: refusing the whole event would lose the message and the question it carries
  if (typeof b.state === 'string' && SESSION_STATES.includes(b.state as SessionState)) out.state = b.state as SessionState;
  if (typeof b.last_message === 'string') out.last_message = b.last_message;
  // '' is meaningful: Claude asks nothing (clears the previous question)
  if (typeof b.last_ask === 'string') out.last_ask = b.last_ask;
  // what a session in background waits for (T-077): short strings only; an odd list is ignored, not an error
  if (Array.isArray(b.background_kinds)) {
    const kinds = b.background_kinds.filter((k): k is string => typeof k === 'string' && k !== '' && k.length <= MAX_KIND_CHARS).slice(0, MAX_KINDS);
    if (kinds.length) out.background_kinds = kinds;
  }
  // env QED_SESSION of the pty the hook ran in (tab continuity after /clear); an odd value is ignored, not an error
  if (typeof b.qed_session === 'string' && SESSION_KEY_RE.test(b.qed_session)) out.qed_session = b.qed_session;
  return { ok: true, value: out };
}

/** More rows than a terminal could ever show: a body with them is not from Claude Code's panel. */
export const MAX_AGENT_ROWS = 1000;

export function parseAgentsIngest(body: unknown): Parsed<AgentsIngest> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'тело должно быть JSON-объектом' };
  const b = body as Record<string, unknown>;
  const rows = b.rows;
  if (typeof rows !== 'number' || !Number.isInteger(rows) || rows < 0 || rows > MAX_AGENT_ROWS)
    return { ok: false, error: `число строк панели агентов — целое от 0 до ${MAX_AGENT_ROWS}` };
  const out: AgentsIngest = { rows };
  if (b.running !== undefined) {
    if (typeof b.running !== 'number' || !Number.isInteger(b.running) || b.running < 0 || b.running > MAX_AGENT_ROWS)
      return { ok: false, error: `число работающих субагентов — целое от 0 до ${MAX_AGENT_ROWS}` };
    out.running = b.running;
  }
  if (typeof b.session_id === 'string' && SESSION_KEY_RE.test(b.session_id)) out.session_id = b.session_id;
  if (typeof b.qed_session === 'string' && SESSION_KEY_RE.test(b.qed_session)) out.qed_session = b.qed_session;
  if (!out.session_id && !out.qed_session) return { ok: false, error: 'нет идентификатора сессии: ни session_id, ни qed_session' };
  return { ok: true, value: out };
}

const LIVE_KINDS = new Set<LiveLimitWindow['kind']>(['five_hour', 'seven_day']);

export function parseLiveLimitsIngest(body: unknown): Parsed<LiveLimitsIngest> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'тело должно быть JSON-объектом' };
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.windows) || b.windows.length === 0 || b.windows.length > 4) return { ok: false, error: 'нужен непустой список окон лимитов' };
  const windows: LiveLimitWindow[] = [];
  for (const item of b.windows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, error: 'окно лимита должно быть объектом' };
    const o = item as Record<string, unknown>;
    if (typeof o.kind !== 'string' || !LIVE_KINDS.has(o.kind as LiveLimitWindow['kind'])) return { ok: false, error: 'неизвестный вид окна лимита' };
    const used = typeof o.used === 'number' ? o.used : NaN;
    if (!Number.isFinite(used) || used < 0 || used > 1000) return { ok: false, error: 'доля расхода должна быть числом от 0 до 1000' };
    let resets_at: string | null = null;
    if (o.resets_at !== null && o.resets_at !== undefined) {
      if (typeof o.resets_at !== 'string' || !Number.isFinite(Date.parse(o.resets_at))) return { ok: false, error: 'некорректное время сброса окна' };
      resets_at = o.resets_at;
    }
    windows.push({ kind: o.kind as LiveLimitWindow['kind'], used, resets_at });
  }
  const out: LiveLimitsIngest = { windows };
  if (typeof b.session_id === 'string' && SESSION_KEY_RE.test(b.session_id)) out.session_id = b.session_id;
  if (typeof b.qed_session === 'string' && SESSION_KEY_RE.test(b.qed_session)) out.qed_session = b.qed_session;
  return { ok: true, value: out };
}
