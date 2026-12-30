/**
 * `qed open <task>`, `qed close-chat`, `qed sessions`, `qed stop`, `qed notify`: talk to a running `qed serve` over HTTP (QED_PORT || 4242); `probeServer`
 * tells a QED server on a port from another program (a second `qed serve`, `qed stop`). One server runs every project
 * (T-030): `open` and `sessions` name the project of their folder, whatever project its board shows.
 */
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  LINK_WAIT_MAX_SEC,
  NOTIFY_TEXT_MAX,
  ROUTES,
  agentOf,
  isAgentKind,
  isProfileLevel,
  type AppState,
  type CloseChatResponse,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ErrorResponse,
  type HealthResponse,
  type NotifyRequest,
  type NotifyResponse,
  type SessionInfo,
  type ShutdownResponse,
} from '../shared/api.js';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_LABEL, CHAT_REF, plural, sessionStateLabel, taskRef, unknownEffortError } from '../shared/labels.js';
import { ValidationFailure } from '../cli.js';
import { isLiveState } from './graph.js';
import { mainRootOf, sameRoot } from './state.js';

/** The server serializes `qed start/done/…` per repo; a `done` with merge may hold the mutex for a while. */
export const CLIENT_TIMEOUT_MS = 30_000;
/** `qed open` asks for task titles after the session is open: not worth a long wait. */
export const TITLES_TIMEOUT_MS = 3_000;

export function serverPort(explicit?: string | number): number {
  const v = explicit ?? process.env.QED_PORT;
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isInteger(n) && n > 0 && n <= 65535 ? n : DEFAULT_PORT;
}

export function serverUrl(port: number): string {
  return `http://${DEFAULT_HOST}:${port}`;
}

export async function api<T>(port: number, method: string, pathname: string, body?: unknown, timeoutMs = CLIENT_TIMEOUT_MS): Promise<{ status: number; body: T }> {
  const url = `${serverUrl(port)}${pathname}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string } };
    if (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new Error(`сервер ${serverUrl(port)} не ответил за ${Math.round(timeoutMs / 1000)} с: он занят долгой операцией, например закрытием задачи — повтори позже`);
    throw new Error(`сервер QED не запущен: ${serverUrl(port)} не отвечает${err.cause?.code ? ` (${err.cause.code})` : ''} — запусти его: qed serve`);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { error: text.slice(0, 200) };
  }
  return { status: res.status, body: parsed as T };
}

export function failFrom(status: number, body: unknown): never {
  const e = (body ?? {}) as Partial<ErrorResponse> & { messages?: string[] };
  const lines = [...(e.details ?? []), ...(e.messages ?? [])];
  if (!lines.length && e.error) lines.push(e.error);
  if (!lines.length) lines.push(`сервер ответил кодом ${status}`);
  if (status === 409 || status === 404 || status === 400) throw new ValidationFailure(lines);
  throw new Error(lines.join('\n'));
}

/** «21.10.2026 10:00» from a local ISO stamp (`nowIso`); anything else as is. */
export function humanTime(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}` : iso;
}

/** «T-002 «Кэш ответов API»» from the server's cards; a chat opened from the board → «чат без задачи»; else «без задачи». */
function sessionTask(s: Pick<SessionInfo, 'task' | 'chat'>, titles: ReadonlyMap<string, string>): string {
  return s.task ? taskRef(s.task, titles.get(s.task)) : s.chat ? CHAT_REF : 'без задачи';
}

/** The project of the folder a command runs in, as the server knows projects: its main checkout (a task's worktree counts
 *  as its project); null — no project there (the server's open one is meant). */
export function projectOf(dir: string): string | null {
  return mainRootOf(path.resolve(dir));
}

/**
 * The sessions of `project` the server lists, with the titles of their tasks: the open project's from `sessions` and its
 * cards; another one's — its terminals in `away` (live only), each with its title (T-030). `shown` — the board shows it.
 */
function projectSessions(state: Partial<AppState> | null, project: string | null): { shown: boolean; sessions: SessionInfo[]; titles: Map<string, string> } {
  const open = state?.repo?.root ?? null;
  if (!project || (open && sameRoot(open, project))) {
    const titles = new Map((Array.isArray(state?.tasks) ? state.tasks : []).map((t) => [t.id, t.title]));
    return { shown: true, sessions: Array.isArray(state?.sessions) ? state.sessions : [], titles };
  }
  const away = (Array.isArray(state?.away) ? state.away : []).filter((a) => sameRoot(a.repo, project));
  return { shown: false, sessions: away, titles: new Map(away.filter((a) => a.task && a.title).map((a) => [a.task!, a.title])) };
}

export async function openTask(
  task: string,
  o: {
    port?: string | number;
    agent?: string;
    model?: string;
    provider?: string;
    effort?: string;
    prompt?: string;
    now?: boolean;
    base?: string;
    json?: boolean;
    repo?: string;
  } = {},
): Promise<SessionInfo> {
  const req: CreateSessionRequest = { task };
  if (o.agent !== undefined) {
    const a = o.agent.trim().toLowerCase();
    if (!isAgentKind(a)) {
      throw new ValidationFailure([`среда «${o.agent}» не поддерживается → укажи claude, codex или antigravity (флаг --agent)`]);
    }
    req.agent = a;
  }
  if (o.model !== undefined) {
    const m = o.model.trim();
    if (!m) {
      throw new ValidationFailure(['модель не названа → укажи id или название модели/профиля (флаг --model, список — qed agent --list)']);
    }
    req.model = m;
  }
  if (o.provider !== undefined) {
    const p = o.provider.trim();
    if (!p) {
      throw new ValidationFailure(['провайдер не назван → укажи id или название провайдера QED (флаг --provider)']);
    }
    if (!req.model) {
      throw new ValidationFailure(['провайдер (--provider) указывается только вместе с моделью (--model)']);
    }
    req.provider = p;
  }
  if (o.effort !== undefined) {
    const e = o.effort.trim().toLowerCase();
    if (!e || !isProfileLevel(e)) {
      throw new ValidationFailure([unknownEffortError(o.effort)]);
    }
    req.effort = e;
  }
  const port = serverPort(o.port);
  const project = projectOf(o.repo ?? process.cwd());
  if (o.prompt) req.prompt = o.prompt;
  if (o.now) req.now = true;
  if (o.base !== undefined) req.base = o.base.trim().toUpperCase();
  if (project) req.repo = project;
  const hasLaunchFlags = Boolean(req.agent || req.model || req.provider || req.effort);
  // A first launch with different agents for analysis and implementation may wait for the running kind search.
  const r = await api<CreateSessionResponse | ErrorResponse>(port, 'POST', ROUTES.sessions, req, CLIENT_TIMEOUT_MS + LINK_WAIT_MAX_SEC * 1000);
  if (r.status !== 200 && r.status !== 201) failFrom(r.status, r.body);
  const s = (r.body as CreateSessionResponse).session;
  if (o.json) console.log(JSON.stringify(s));
  else {
    // the title is only on the card: one more local request (short wait — the session is already open);
    // without it the line keeps the bare number
    const mine = await api<AppState>(port, 'GET', ROUTES.state, undefined, TITLES_TIMEOUT_MS).then(
      (st) => (st.status === 200 ? projectSessions(st.body, project) : null),
      () => null,
    );
    console.log(`${sessionTask(s, mine?.titles ?? new Map())}: сессия ${r.status === 200 ? 'уже открыта' : 'открыта'} — ${sessionStateLabel(s) ?? s.state}`);
    console.log(`папка: ${s.cwd}${s.worktree ? ' (рабочая копия)' : ''}`);
    console.log(`терминал: ${serverUrl(port)}`);
    if (hasLaunchFlags && r.status === 201) {
      const a = agentOf(s);
      const modelVal = a === 'codex' ? s.codex_model : a === 'antigravity' ? s.agy_model : req.model;
      const effortVal = a === 'codex' ? s.codex_effort : a === 'antigravity' ? s.agy_effort : req.effort;
      const parts = [
        AGENT_LABEL[a],
        ...(modelVal ? [`модель ${modelVal}`] : []),
        ...(s.profile ? [`профиль ${s.profile}`] : []),
        ...(effortVal ? [`глубина ${effortVal}`] : []),
      ];
      console.log(`запуск: ${parts.join(' · ')}`);
    }
    if (mine && !mine.shown && project) console.log(`на доске открыт другой проект: сессия ${path.basename(project)} — в меню проекта, группа «Открытые»`);
  }
  return s;
}

/**
 * `qed close-chat` (T-335): asks the running QED server to close the current regular board chat (without a task)
 * after the current turn finishes. Refuses child subagents, task sessions, and calls outside a board chat (exit 1).
 */
export async function closeChat(o: { port?: string | number; json?: boolean } = {}): Promise<CloseChatResponse> {
  if (process.env.QED_SUBAGENT === '1') {
    throw new ValidationFailure(['дочерний субагент не может закрывать чат — его закрывает родительская сессия']);
  }
  const session = (process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (!session) {
    throw new ValidationFailure(['команда работает только внутри чата доски QED (переменная QED_SESSION не задана)']);
  }
  if (process.env.QED_TASK?.trim()) {
    throw new ValidationFailure([
      'это сессия задачи — закрытие обычного чата для неё не работает; задачу закрывают через карточку или просьбу «закрой задачу»',
    ]);
  }
  const port = serverPort(o.port);
  const r = await api<CloseChatResponse | ErrorResponse>(port, 'POST', `${ROUTES.sessions}/${encodeURIComponent(session)}/close`, {});
  if (r.status === 404) {
    const err = (r.body as Partial<ErrorResponse> | null)?.error ?? '';
    if (/^маршрут\s+/i.test(err)) {
      throw new ValidationFailure(['сервер QED старше этой команды → перезапусти сервер QED (значок у часов → «Перезапустить сервер»)']);
    }
    failFrom(r.status, r.body);
  }
  if (r.status !== 200) failFrom(r.status, r.body);
  const res = r.body as CloseChatResponse;
  if (o.json) console.log(JSON.stringify(res));
  else console.log('чат закроется после конца ответа — напиши короткий итог без вопросов и закончи ответ');
  return res;
}

/** What `qed notify` prints: one line per fact; the title and the text as the phone shows them. */
export function notifyLines(r: NotifyResponse): string[] {
  const lines = [r.sent === r.devices ? `сообщение ушло на телефон (${r.sent} ${plural(r.sent, ['устройство', 'устройства', 'устройств'])})` : `сообщение ушло на ${r.sent} из ${r.devices} устройств — остальные не ответили`];
  lines.push(`заголовок: ${r.title}`);
  lines.push(`текст: ${r.body}`);
  if (r.cut) lines.push('текст длинный — на телефоне он обрезан; важное — в начало');
  return lines;
}

/**
 * `qed notify` (T-201): the message on every paired device with notifications on (POST /api/notify of the running
 * server). The terminal is the session's (env QED_SESSION of a board's pty, else CLAUDE_CODE_SESSION_ID): the push
 * names its task and opens it. Off in the settings, no device, no access set up — exit 1 with what to do; no server,
 * no device took it — exit 2.
 */
export async function notifyPhone(o: { stdin?: boolean; text?: string; port?: string | number; json?: boolean; repo?: string } = {}): Promise<NotifyResponse> {
  let text = o.text ?? '';
  if (o.stdin) {
    if (process.stdin.isTTY) throw new ValidationFailure(['--stdin: данных нет (stdin — терминал) → передай текст конвейером или heredoc']);
    text = fs.readFileSync(0, 'utf8');
  }
  text = text.trim();
  if (!text) throw new ValidationFailure(['текст сообщения пуст → передай его через --stdin или --text']);
  if (text.length > NOTIFY_TEXT_MAX) throw new ValidationFailure([`сообщение длиннее ${NOTIFY_TEXT_MAX} знаков → сократи: телефон показывает первые ~200`]);
  const port = serverPort(o.port);
  const req: NotifyRequest = { text };
  const session = process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID;
  if (session) req.session = session;
  const project = projectOf(o.repo ?? process.cwd());
  if (project) req.repo = project;
  const r = await api<NotifyResponse | ErrorResponse>(port, 'POST', ROUTES.notify, req);
  // a server from before the command: its 404 names the route, not a task
  if (r.status === 404) throw new ValidationFailure(['сервер QED старше этой команды → перезапусти сервер QED (значок у часов → «Перезапустить сервер»)']);
  if (r.status === 502) throw new Error((r.body as ErrorResponse | null)?.error ?? 'сообщение не дошло ни до одного устройства');
  if (r.status !== 200) failFrom(r.status, r.body);
  const res = r.body as NotifyResponse;
  if (o.json) console.log(JSON.stringify(res));
  else for (const line of notifyLines(res)) console.log(line);
  return res;
}

/**
 * Sessions of the project of the folder the command runs in (`repo` — `--repo`; no project there — the server's open
 * one): live ones; `all` adds the recently ended ones the server still lists (the open project's only: of another
 * project the server keeps its live terminals).
 */
export async function listSessions(o: { port?: string | number; json?: boolean; all?: boolean; repo?: string } = {}): Promise<SessionInfo[]> {
  const port = serverPort(o.port);
  const r = await api<AppState | ErrorResponse>(port, 'GET', ROUTES.state);
  if (r.status !== 200) failFrom(r.status, r.body);
  const state = r.body as AppState;
  const mine = projectSessions(state, projectOf(o.repo ?? process.cwd()));
  const known = mine.sessions;
  const sessions = o.all ? known : known.filter((s) => isLiveState(s.state));
  if (o.json) console.log(JSON.stringify(sessions));
  else if (!sessions.length) console.log(o.all || !known.length ? 'сессий нет' : `живых сессий нет; закончились: ${known.length} (показать — qed sessions --all)`);
  else {
    const titles = mine.titles;
    const head = ['задача', 'состояние', 'обновлено'];
    const rows = sessions.map((s) => [sessionTask(s, titles), sessionStateLabel(s) ?? s.state, humanTime(s.updated), s.session_id, s.worktree ? 'рабочая копия' : '']);
    const w = [0, 1, 2].map((i) => Math.max(head[i].length, ...rows.map((r) => r[i].length)));
    console.log(`${head[0].padEnd(w[0])}  ${head[1].padEnd(w[1])}  ${head[2].padEnd(w[2])}  сессия`);
    for (const r of rows) console.log(`${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2].padEnd(w[2])}  ${r[3]}${r[4] ? `  ${r[4]}` : ''}`);
  }
  return sessions;
}

// ---------- is QED there, stop it --------------------------------------------------------------------

/**
 * What answers on a port: `qed` — a QED server (its health); `old-qed` — a QED server older than GET /api/health (its
 * /api/state answers); `busy` — something holds the port but did not answer in time; `other` — another program;
 * `none` — nothing listens.
 */
export type ServerProbe = { kind: 'qed'; health: HealthResponse } | { kind: 'old-qed' } | { kind: 'busy' } | { kind: 'other' } | { kind: 'none' };

export const PROBE_TIMEOUT_MS = 3_000;

async function getJson(port: number, pathname: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${serverUrl(port)}${pathname}`, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  try {
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: res.status, body: null };
  }
}

const timedOut = (e: unknown) => ['TimeoutError', 'AbortError'].includes((e as { name?: string })?.name ?? '');

export async function probeServer(port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<ServerProbe> {
  let r: { status: number; body: unknown };
  try {
    r = await getJson(port, ROUTES.health, timeoutMs);
  } catch (e) {
    return timedOut(e) ? { kind: 'busy' } : { kind: 'none' };
  }
  const health = r.body as Partial<HealthResponse> | null;
  if (r.status === 200 && health?.app === 'qed' && typeof health.pid === 'number') return { kind: 'qed', health: health as HealthResponse };
  if (r.status !== 404) return { kind: 'other' };
  try {
    const st = await getJson(port, ROUTES.state, timeoutMs);
    if (st.status === 200 && Array.isArray((st.body as Partial<AppState> | null)?.tasks)) return { kind: 'old-qed' };
  } catch (e) {
    if (timedOut(e)) return { kind: 'busy' };
  }
  return { kind: 'other' };
}

/** How long `qed stop` waits for the port to go quiet (the server closes its sessions in ≤ 3 s, then stops listening). */
export const STOP_WAIT_MS = 20_000;

export interface StopResult {
  /** a QED server was running there */
  running: boolean;
  /** live sessions it closed */
  live: number;
}

/**
 * `qed stop`: POST /api/shutdown, then wait until the port goes quiet. Nothing on the port → exit 0 («выключать
 * нечего»); another program or a QED server too old for the request → an error (exit 2) that says what to do.
 */
export async function stopServer(o: { port?: string | number; json?: boolean } = {}): Promise<StopResult> {
  const port = serverPort(o.port);
  const url = serverUrl(port);
  const say = (line: string) => {
    if (!o.json) console.log(line);
  };
  const found = await probeServer(port);
  if (found.kind === 'none') {
    say(`сервер QED не запущен: ${url} не отвечает — выключать нечего`);
    if (o.json) console.log(JSON.stringify({ running: false, live: 0 } satisfies StopResult));
    return { running: false, live: 0 };
  }
  if (found.kind === 'other') throw new Error(`на ${url} отвечает не QED — эта команда его не выключает`);
  if (found.kind === 'busy') throw new Error(`на ${url} никто не ответил за ${PROBE_TIMEOUT_MS / 1000} с — сервер занят или завис; повтори позже или выключи его значком QED у часов`);
  if (found.kind === 'old-qed') throw new Error(`сервер QED на ${url} старой версии и командой не выключается → закрой его окно или перезапусти значком QED`);
  const r = await api<ShutdownResponse | ErrorResponse>(port, 'POST', ROUTES.shutdown, undefined, 5_000);
  if (r.status !== 202) failFrom(r.status, r.body);
  const live = (r.body as ShutdownResponse).live ?? 0;
  say(`выключаю сервер QED ${url}${live ? ` — закрываю сессии: ${live}` : ''}`);
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if ((await probeServer(port, 1_000)).kind === 'none') {
      say('сервер QED выключен');
      if (o.json) console.log(JSON.stringify({ running: true, live } satisfies StopResult));
      return { running: true, live };
    }
  }
  throw new Error(`сервер QED на ${url} не выключился за ${STOP_WAIT_MS / 1000} с — причина в журнале ~/.qed/server.log`);
}
