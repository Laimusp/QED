/**
 * Connect RPC to agy's language server (T-331). For 1.6+ shared sessions the holder already knows the authenticated
 * port from cli-server.json. Legacy ACP sessions still discover it on demand for the rewind (T-254). ACP has no
 * rewind (agy 1.5.14: no method, `/rewind` only in its terminal), but every `agy acp` runs a language server on
 * 127.0.0.1 — two random ports, HTTPS (gRPC) and HTTP (Connect, JSON) — that its terminal rewinds by
 * (`exa.language_server_pb.LanguageServerService/RevertToCascadeStep {cascadeId, stepIndex, conversationOnly}`) and
 * that tells the steps of a conversation (`GetCascadeTrajectory {cascadeId}`, read from disk too — no `session/load`
 * needed). Live 22.11 on agy 1.5.14:
 * - every call wants the CSRF token in `x-codeium-csrf-token` (another one — 401 «invalid CSRF token»); agy takes it from
 *   `ANTIGRAVITY_SERVER_CSRF_TOKEN` of its environment — the server sets it (`agyLsToken`, the env of the host, launch.ts)
 *   and can tell it again after a restart of its own: a hash of the session's id and a secret of QED's folder, no state;
 * - the ports are agy's own: found by its pid (`netstat -ano` / `lsof`), the HTTP one is the one that answers the call
 *   (the HTTPS one: 400 «Client sent an HTTP request to an HTTPS server»);
 * - the server starts with the first request of a conversation (seen 10–17 s after `initialize`), so a session that
 *   already has a conversation has it.
 * `node:http`, not `fetch`: the random port may be one `fetch` refuses («bad port»).
 */
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { agyMainHome } from '../../shared/agypaths.js';

/** The variable of agy's environment its language server takes the CSRF token from (agy 1.5.14). */
export const AGY_LS_TOKEN_ENV = 'ANTIGRAVITY_SERVER_CSRF_TOKEN';
/** The service of the calls (Connect over HTTP, JSON). */
export const SERVICE = 'exa.language_server_pb.LanguageServerService';
/** A call's limit: a rewind of a long conversation writes its file of steps anew. */
const CALL_MS = 30_000;
/** Ports of a pid: how long `netstat` / `lsof` may take. */
const PORTS_MS = 10_000;

/** The secrets read, by their files: every start of agy and every hook of its sessions asks (launch.ts `hostEnv`). */
const SECRETS_MAX = 32;
const secrets = new Map<string, string>();

function rememberSecret(file: string, value: string): void {
  secrets.delete(file);
  secrets.set(file, value);
  while (secrets.size > SECRETS_MAX) {
    const oldest = secrets.keys().next().value;
    if (oldest === undefined) break;
    secrets.delete(oldest);
  }
}

/** The secret the tokens are made of: `<agyMainHome>/ls-secret`, made once (random) and kept. */
function secret(env: NodeJS.ProcessEnv): string {
  const file = path.join(agyMainHome(env), 'ls-secret');
  const known = secrets.get(file);
  if (known) return known;
  const read = (): string | null => {
    try {
      const s = fs.readFileSync(file, 'utf8').trim();
      return s.length >= 32 ? s : null;
    } catch {
      return null;
    }
  };
  let s = read();
  if (!s) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const made = randomBytes(32).toString('hex');
    try {
      fs.writeFileSync(file, made, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      s = made;
    } catch (e) {
      // another process made it meanwhile: its secret is the one (a file too short to be one: written anew)
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      s = read();
      if (!s) {
        fs.writeFileSync(file, made, { encoding: 'utf8', mode: 0o600 });
        s = made;
      }
    }
  }
  rememberSecret(file, s);
  return s;
}

/** The CSRF token of the language server of session `sessionId`'s agy: the same every time, for the host and the server. */
export function agyLsToken(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return createHmac('sha256', secret(env)).update(`qed-agy-ls:${sessionId}`).digest('hex').slice(0, 48);
}

/** The ports pid `pid` listens on at 127.0.0.1 — `netstat -ano -p TCP` (Windows) lines, or `lsof -Fn` lines. */
export function parsePorts(out: string, pid: number, platform: NodeJS.Platform = process.platform): number[] {
  const ports = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    if (platform === 'win32') {
      // «  TCP    127.0.0.1:1150         0.0.0.0:0              LISTENING       42768»
      const m = /^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
      if (m && Number(m[2]) === pid) ports.add(Number(m[1]));
    } else {
      const m = /^n(?:127\.0\.0\.1|\[::1\]|localhost|\*):(\d+)$/.exec(line.trim());
      if (m) ports.add(Number(m[1]));
    }
  }
  return [...ports];
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: PORTS_MS, maxBuffer: 8 * 1024 * 1024 }, (e, stdout) => {
      // lsof exits 1 when it finds nothing: what it printed is the answer
      if (e && !stdout) reject(e);
      else resolve(stdout);
    });
  });
}

/** The ports agy `pid` listens on. */
export async function listeningPorts(pid: number): Promise<number[]> {
  if (process.platform === 'win32') return parsePorts(await run('netstat', ['-ano', '-p', 'TCP']), pid, 'win32');
  return parsePorts(await run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn']), pid);
}

/** A call's answer: the status and the body (JSON when it reads). */
interface Answer {
  status: number;
  body: unknown;
  text: string;
}

function post(port: number, token: string, method: string, body: unknown): Promise<Answer> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/${SERVICE}/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': token,
          'Content-Length': Buffer.byteLength(data),
        },
        timeout: CALL_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`нет ответа за ${CALL_MS / 1000} с`)));
    req.on('error', reject);
    req.end(data);
  });
}

/** What a call of the language server failed with, in plain words. */
function failure(a: Answer): string {
  const msg = a.body && typeof a.body === 'object' && typeof (a.body as { message?: unknown }).message === 'string' ? (a.body as { message: string }).message : a.text.trim().slice(0, 200);
  if (a.status === 401) return 'сервер Antigravity не принял ключ доступа';
  return `сервер Antigravity ответил ${a.status}${msg ? `: ${msg}` : ''}`;
}

/** One tool call declared inside a `PLANNER_RESPONSE` step. */
export interface AgyPlannerToolCall {
  id?: string;
  name?: string;
  argumentsJson?: string;
}

/** Model response payload of a `CORTEX_STEP_TYPE_PLANNER_RESPONSE` step (agy 1.5–1.6). */
export interface AgyPlannerResponse {
  response?: string;
  modifiedResponse?: string;
  thinking?: string;
  toolCalls?: AgyPlannerToolCall[];
  messageId?: string;
  stopReason?: string;
}

/** Compaction checkpoint payload of a `CORTEX_STEP_TYPE_CHECKPOINT` step (agy 1.6). */
export interface AgyCheckpoint {
  includedStepIndexEnd?: number;
  sessionSummary?: string;
  capturedUserRequests?: Array<{ text?: string }>;
  renderLatestCheckpoint?: boolean;
}

/** Interactive question payload of a `CORTEX_STEP_TYPE_ASK_QUESTION` step (agy 1.6). */
export interface AgyAskQuestion {
  questions?: Array<{
    question?: string;
    options?: Array<{ id?: string; text?: string }>;
    writeInResponse?: string;
    selectedOptions?: string[];
  }>;
}

/** Error details attached to a failed `CortexStep` or `CORTEX_STEP_TYPE_ERROR_MESSAGE` (agy 1.6). */
export interface AgyErrorDetails {
  shortError?: string;
  fullError?: string;
  modelErrorMessage?: string;
  userErrorMessage?: string;
}

/** MCP tool execution payload of a `CORTEX_STEP_TYPE_MCP_TOOL` step (agy 1.6). */
export interface AgyMcpTool {
  serverName?: string;
  toolCall?: AgyPlannerToolCall;
  resultString?: string;
  resultUri?: string;
  userRejected?: boolean;
  progressMessage?: string;
}

/** Generic tool result payload of a `CORTEX_STEP_TYPE_GENERIC` step (`GenericStepResult`, agy 1.6). */
export interface AgyGenericStepResult {
  result?: string;
  fullOutputUri?: string;
}

/** Generic tool step payload of a `CORTEX_STEP_TYPE_GENERIC` step (agy 1.6 — used by `call_mcp_tool`, `read_file`, etc.). */
export interface AgyGenericStep {
  output?: string;
  result?: (AgyGenericStepResult & Record<string, unknown>) | string;
}

/** View-file tool payload of a `CORTEX_STEP_TYPE_VIEW_FILE` step (agy 1.6). */
export interface AgyViewFileStep {
  absolutePathUri?: string;
  startLine?: number;
  endLine?: number;
  content?: string;
  rawContent?: string;
  numLines?: number;
  numBytes?: number;
}

/** View-file-outline tool payload of a `CORTEX_STEP_TYPE_VIEW_FILE_OUTLINE` step (agy 1.6). */
export interface AgyViewFileOutlineStep {
  absolutePathUri?: string;
  contents?: string;
  rawContent?: string;
  outlineItems?: string[];
}

/** One step of agy's conversation as `GetCascadeTrajectory` gives it (what the rewind reads). */
export interface AgyStep {
  type?: string;
  status?: string;
  metadata?: { toolCall?: AgyPlannerToolCall; modifiedToolCall?: AgyPlannerToolCall } & Record<string, unknown>;
  error?: (AgyErrorDetails & Record<string, unknown>) | string;
  userInput?: { items?: Array<Record<string, unknown>>; userResponse?: string; media?: unknown[] } & Record<string, unknown>;
  plannerResponse?: AgyPlannerResponse & Record<string, unknown>;
  codeAction?: Record<string, unknown>;
  checkpoint?: AgyCheckpoint & Record<string, unknown>;
  askQuestion?: AgyAskQuestion & Record<string, unknown>;
  invokeSubagent?: Record<string, unknown>;
  runCommand?: Record<string, unknown>;
  viewFile?: AgyViewFileStep & Record<string, unknown>;
  viewFileOutline?: AgyViewFileOutlineStep & Record<string, unknown>;
  viewCodeItem?: Record<string, unknown>;
  mcpTool?: AgyMcpTool & Record<string, unknown>;
  generic?: AgyGenericStep & Record<string, unknown>;
  errorMessage?: { error?: AgyErrorDetails };
  requestedInteraction?: Record<string, unknown>;
}

export interface AgentUpdate {
  conversationId: string;
  trajectoryId?: string;
  status?: string;
  fullyIdle?: boolean;
  executorMetadata?: { terminationReason?: string; executionError?: string };
  mainTrajectoryUpdate?: {
    stepsUpdate?: { indices?: number[]; steps?: AgyStep[]; totalLength?: number };
    metadata?: { title?: string };
  };
}

/** Connect envelopes are independent of TCP chunk boundaries. Allocate at most one bounded frame at a time. */
export async function* connectFrames(source: AsyncIterable<Buffer>): AsyncGenerator<{ update?: AgentUpdate }> {
  const header = Buffer.alloc(5);
  let payload: Buffer | undefined;
  let used = 0;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      const target = payload ?? header;
      const n = chunk.copy(target, used, offset);
      used += n;
      offset += n;
      if (used !== target.length) continue;
      used = 0;
      if (!payload) {
        const len = header.readUInt32BE(1);
        if (header[0] & ~2 || !len || len > 64 * 1024 * 1024) throw new Error('Неверный формат потока Antigravity');
        payload = Buffer.allocUnsafe(len);
        continue;
      }
      const frame = JSON.parse(payload.toString('utf8'));
      payload = undefined;
      if (header[0] === 2) {
        if (frame.error) throw new Error(frame.error.message || 'Ошибка потока Antigravity');
        return;
      }
      yield frame;
    }
  }
  if (used || payload) throw new Error('Поток Antigravity оборвался посреди сообщения');
}

/** The language server of one agy (`port`, the session's token). */
export class ConversationMissing extends Error {}

export class AgyLs {
  constructor(
    readonly port: number,
    private readonly token: string,
  ) {}

  async call<T = unknown>(method: string, body: unknown): Promise<T> {
    const a = await post(this.port, this.token, method, body);
    if (a.status !== 200) {
      const message = failure(a);
      if (method === 'GetCascadeTrajectory' && (a.status === 404 || /(?:conversation|cascade|trajectory).*(?:not found|does not exist)/i.test(message)))
        throw new ConversationMissing(message);
      throw new Error(message);
    }
    return a.body as T;
  }

  /** Connect server streaming. A new subscription includes a snapshot, then sparse replacements by step index. */
  async *updates(conversationId: string, signal: AbortSignal): AsyncGenerator<AgentUpdate> {
    const body = Buffer.from(JSON.stringify({
      conversationId, subscriberId: randomUUID(), trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_FULL',
    }));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length, 1);
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: this.port, method: 'POST', signal,
        path: `/${SERVICE}/StreamAgentStateUpdates`,
        headers: {
          'Content-Type': 'application/connect+json', 'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': this.token, 'Content-Length': body.length + 5,
        },
      }, resolve);
      req.on('error', reject);
      req.end(Buffer.concat([head, body]));
    });
    try {
      if (res.statusCode !== 200) throw new Error(`Поток Antigravity недоступен (HTTP ${res.statusCode})`);
      for await (const frame of connectFrames(res)) {
        if (frame.update?.conversationId === conversationId) yield frame.update;
      }
    } finally {
      res.destroy();
    }
  }

  async snapshot(id: string) {
    const b = await this.call<{ status: string; trajectory: { trajectoryId: string; steps?: AgyStep[] } }>('GetCascadeTrajectory', { cascadeId: id });
    if (!b?.trajectory || typeof b.trajectory !== 'object' ||
        (b.trajectory.steps !== undefined && !Array.isArray(b.trajectory.steps))) throw new Error('сервер Antigravity не дал шагов разговора');
    return b;
  }

  /** The steps of conversation id, oldest first. Protobuf omits the array after a cut to -1. */
  async steps(id: string): Promise<AgyStep[]> {
    return ((await this.snapshot(id)).trajectory.steps ?? []).filter(s => !!s && typeof s === 'object');
  }

  /**
   * Conversation `id` cut after step `last` (it and the steps before it stay; -1 — none), the files as they are (agy's
   * own way back of the files — its snapshots — would overwrite what the person changed: the server does them, undo.ts).
   * Legacy ACP releases the conversation first. A 1.6 shared daemon can revert directly with its TUI open.
   */
  async revert(id: string, last: number): Promise<void> {
    await this.call('RevertToCascadeStep', { cascadeId: id, stepIndex: last, conversationOnly: true });
  }
}

const BUSY_STATUS_RE = /(?:RUNNING|GENERATING|PENDING)/i;

/** Only a recognizable trajectory can confirm it is safe to release a conversation. */
export function isTrajectoryBusy(body: unknown): boolean | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { status?: unknown; trajectory?: { status?: unknown; steps?: unknown } };
  if (typeof b.status === 'string' && BUSY_STATUS_RE.test(b.status)) return true;
  if (typeof b.trajectory?.status === 'string' && BUSY_STATUS_RE.test(b.trajectory.status)) return true;
  const steps = b.trajectory?.steps;
  if (Array.isArray(steps)) {
    for (const s of steps) {
      if (s && typeof s === 'object' && typeof (s as { status?: unknown }).status === 'string' && BUSY_STATUS_RE.test((s as { status: string }).status)) return true;
    }
  }
  return b.status === 'CASCADE_RUN_STATUS_IDLE' || b.trajectory?.status === 'CASCADE_RUN_STATUS_IDLE' ? false : null;
}

/**
 * Checks whether agy `pid` (e.g. the terminal TUI) is currently running a turn on `conversation` via its language
 * server (`GetCascadeTrajectory`). An unavailable language server during TUI startup cannot confirm that it is idle.
 */
export async function cascadeBusy(
  pid: number,
  token: string,
  conversation: string,
  ports: (pid: number) => Promise<number[]> = listeningPorts,
): Promise<boolean | null> {
  if (!token || !conversation || !Number.isInteger(pid) || pid <= 0) return null;
  const check = async (port: number): Promise<boolean | null> => {
    const a = await post(port, token, 'GetCascadeTrajectory', { cascadeId: conversation }).catch(() => null);
    return a?.status === 200 ? isTrajectoryBusy(a.body) : null;
  };
  const was = known.get(pid);
  if (was !== undefined) {
    const r = await check(was);
    if (r !== null) {
      rememberPort(pid, was);
      return r;
    }
    known.delete(pid);
  }
  const list = await ports(pid).catch(() => []);
  for (const port of list) {
    const r = await check(port);
    if (r !== null) {
      rememberPort(pid, port);
      return r;
    }
  }
  return null;
}

/** The language server found per agy pid: its port (bounded LRU so dead pids do not accumulate). */
const KNOWN_PORTS_MAX = 64;
const known = new Map<number, number>();

function rememberPort(pid: number, port: number): void {
  known.delete(pid);
  known.set(pid, port);
  while (known.size > KNOWN_PORTS_MAX) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
}

/**
 * The language server of agy `pid` of session `sessionId`, for conversation `conversation`: the port of its that answers
 * the token (the one found before, while it still answers). Throws when there is none.
 */
export async function agyLs(pid: number, sessionId: string, conversation: string, env: NodeJS.ProcessEnv = process.env, ports: (pid: number) => Promise<number[]> = listeningPorts): Promise<AgyLs> {
  const token = agyLsToken(sessionId, env);
  const tries = async (port: number): Promise<'ok' | 'token' | 'no'> => {
    const a = await post(port, token, 'GetCascadeTrajectory', { cascadeId: conversation }).catch(() => null);
    if (!a) return 'no';
    if (a.status === 200) return 'ok';
    if (a.status === 401) return 'token';
    return 'no';
  };
  const was = known.get(pid);
  if (was !== undefined && (await tries(was)) === 'ok') {
    rememberPort(pid, was);
    return new AgyLs(was, token);
  }
  known.delete(pid);
  let list: number[];
  try {
    list = await ports(pid);
  } catch (e) {
    throw new Error(`порты Antigravity не прочитаны: ${(e as Error).message}`);
  }
  let token401 = false;
  for (const port of list) {
    const r = await tries(port);
    if (r === 'ok') {
      rememberPort(pid, port);
      return new AgyLs(port, token);
    }
    if (r === 'token') token401 = true;
  }
  // a session started before QED gave agy its token (a server of an older version): its agy knows another one
  if (token401) throw new Error('сервер Antigravity не принял ключ доступа — сессия начата до этой версии QED, перезапусти её');
  throw new Error(list.length ? 'сервер Antigravity не отвечает' : 'сервер Antigravity не найден');
}
