/**
 * REST routes (SPEC §«HTTP/WS API», api.ts ROUTES) + static `dist/ui` with SPA fallback. JSON bodies ≤ 1 MB.
 * Browser requests to `/api/*` and `/hook` must come from the local UI (Origin allowlist, origin.ts) and name this
 * machine in Host (127.0.0.1, localhost, [::1]; else 421): a page of another site pointed at 127.0.0.1 (DNS rebinding)
 * sends its GET without an Origin, but with its own Host.
 *
 * The device listener (T-034, remote/gate.ts) runs the same handler with `remote`: security headers on every answer,
 * a browser Origin other than https://<domain> → 403, a Host of another name → 421; the PC's own routes (stop, folder
 * dialog, hooks, `/api/remote*`) → 403 'pc-only'; the static UI, `/api/pair/*`, `/api/ping` — without login; every other
 * `/api/*` needs the device cookie, else 401 'unpaired'. The board on the PC answers `/api/remote*` and `/api/me`; the
 * devices' own routes there → 400 'device-only'.
 *
 * The static UI (T-041): `assets/<name>-<hash>.*` (vite names them by content) is cached a year as `immutable` — a launch
 * of the board does not load the bundle again; every other file goes `no-cache` with an ETag (304 while unchanged). The
 * device listener compresses text files (brotli, else gzip): a phone loads the board over a mobile network through the
 * VPS, where the bundle alone took ~20 s uncompressed. The board on the PC gets the files as they are (loopback).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  AGENT_KINDS,
  CHAT_ATTACHMENTS_BYTES_MAX,
  CHAT_IMAGES_BYTES_MAX,
  CHAT_SESSION_HEADER,
  DNS_PROVIDERS,
  LAUNCH_AGENT_SETTINGS,
  NOTIFY_TEXT_MAX,
  PROFILE_ID_RE,
  ROUTES,
  VOICE_AUDIO_BYTES_MAX,
  isAgyEffort,
  isStatsHarnessFilter,
  isStatsPeriod,
  profileAgent,
  type AgentCheckResponse,
  type AgentSetupResponse,
  type DeviceAgentsResponse,
  type DeviceJobStatus,
  type SessionOriginResponse,
  type BoardSettings,
  type SettingsResponse,
  type LimitSleepResponse,
  type ChatHistoryResponse,
  type DnsKeyRequest,
  type DnsProviderId,
  type ErrorResponse,
  type HealthResponse,
  type LinkTaskRequest,
  type ChatFile,
  type ChatFileTicketResponse,
  type ChatFileSaveResponse,
  type ChatFileDbResponse,
  CHAT_FILE_SAVE_BYTES,
  type LinkWaitResponse,
  type MeResponse,
  type NotifyResponse,
  type OpenRepoRequest,
  type PairClaimResponse,
  type PairDecision,
  type PairStatusResponse,
  type PingResponse,
  type ProjectPrefs,
  type PushKeyResponse,
  type RecentReposResponse,
  type RemoteStatus,
  type ResizeRequest,
  type ShutdownResponse,
  type TrustRequest,
  type TrustResponse,
  type UpdateState,
  type RoleLogResponse,
  type RoleRulesResponse,
  type SessionOrder,
  type StatsResponse,
  type StatsSummaryResponse,
  type WorkPresenceSnapshot,
} from '../shared/api.js';
import { AGENT_LABEL, DNS_KEY_SOURCE, DNS_PROVIDER_LABEL, oneLine, shorten } from '../shared/labels.js';
import { readRoleCalls, roleLogNextTo } from '../shared/rolelog.js';
import { parseRoleRulesRequest } from '../shared/roles.js';
import { readProfiles } from '../shared/settings.js';
import { agyChoiceProblem } from './agy/models.js';
import { HttpError, type App } from './app.js';
import { ASK_KEEPALIVE_MS, LET_GO, type HookAnswer } from './chat/asks.js';
import { askedRange, contentDisposition, fileEtag, needsSandbox, servedType } from './chat/files.js';
import { appendDiag, parseDiag } from './diag.js';
import { parseAgentsIngest, parseHookIngest, parseLiveLimitsIngest } from './hooks.js';
import { originAllowed } from './origin.js';
import { AGENT_RESULT_MAX } from './remote/agent.js';
import { createProfile, deleteProfile, parseProfileSave, ProfileRefusal, profilesResponse, updateProfile } from './profiles.js';
import { createRole, deleteRole, parseRoleSave, RoleRefusal, rolesResponse, updateRole } from './roles.js';
import { parseProjectsUpdate } from './projects.js';
import { parseSessionOrderUpdate } from './sessionorder.js';
import { clampDim } from './sessions.js';
import { agentChoiceProblem, parseSettingsUpdate, readSettings, settingsLog, settingsResponse, writeSettings, type ProfileSettingKey } from './settings.js';
import { accountsRoute, isAccountsPath } from './accounts/routes.js';
import { helpersRoute, isHelpersPath } from './helpers/routes.js';
import { isVoicePath, voiceRoute } from './voice/routes.js';
import { isProvidersPath, providersRoute } from './providers/routes.js';
import { serviceById } from './providers/services.js';
import { BRIDGE_PATH } from './providers/bridge/server.js';
import { usableRecent } from './repos.js';

export const MAX_BODY_BYTES = 1024 * 1024;
/** The input of PreToolUse of ExitPlanMode carries the whole plan: more room than other bodies (Claude Code's own, local). */
export const ASK_BODY_BYTES = 8 * 1024 * 1024;
/** Safe body ceiling for `POST /hook/guard` (T-376): handles large `Write` payloads and falls back to prefix inspection above it. */
export const GUARD_BODY_BYTES = 16 * 1024 * 1024;
/** A task body with its pictures in base64 (4 characters per 3 bytes) and the text: whole MB (28 МБ). */
export const TASK_BODY_BYTES = Math.ceil((CHAT_IMAGES_BYTES_MAX * 4) / 3 / MAX_BODY_BYTES + 1) * MAX_BODY_BYTES;
/** A message of the chat with its attachments in base64 (4 characters per 3 bytes) and the text: whole MB (35 МБ). */
export const CHAT_BODY_BYTES = Math.ceil((Math.max(CHAT_IMAGES_BYTES_MAX, CHAT_ATTACHMENTS_BYTES_MAX) * 4) / 3 / MAX_BODY_BYTES + 1) * MAX_BODY_BYTES;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export const NO_UI_HINT = 'QED: сервер работает, но интерфейс не собран. Собери его: npm run build — или запусти npm run dev:ui (http://localhost:5173).\n';

/** A device of the device listener, as the HTTP layer knows it (remote/devices.ts). */
export interface DeviceAuth {
  id: string;
  /** the cookie value it came with: GET /api/me sets it again when old */
  cookie: string;
}

/**
 * The device listener's side of the routes (T-034): remote/service.ts implements it over the device registry. Every
 * method refuses with an HttpError the answer of which a person reads.
 */
export interface DeviceHttp {
  /** https://<domain>: the only Origin a page of a device may send */
  origin: string;
  /** the Host header names the domain */
  hostAllowed(host: string | undefined): boolean;
  /** the device of a request by its Cookie header; null — not paired (never, unpaired, revoked, a forged cookie) */
  authenticate(cookieHeader: string | string[] | undefined): DeviceAuth | null;
  /** the device has the «Настройки» right (board && settings; T-341) */
  canSettings?(auth: DeviceAuth): boolean;
  /** POST /api/sessions/:id/file/ticket (T-299, T-350): short-lived single-file ticket for this device, session, file path and optional item */
  issueFileTicket?(auth: DeviceAuth, session: string, filePath: string, item?: string): ChatFileTicketResponse;
  /** GET /api/sessions/:id/file?path=&ticket=[&item=] (T-299, T-350): authenticate a single file fetch when an external browser lacks the PWA cookie */
  authenticateFileTicket?(ticket: string | null, session: string, filePath: string, item?: string): DeviceAuth | null;
  /** GET /api/me of a paired device; `setCookie` — the cookie again when it is old */
  me(auth: DeviceAuth): { body: MeResponse; setCookie: string | null };
  /** DELETE /api/me: the device unpairs itself; returns the Set-Cookie that removes its cookie */
  unpair(auth: DeviceAuth): string;
  /** POST /api/pair/claim (body as sent) */
  claim(body: unknown): PairClaimResponse;
  /** GET /api/pair/status?request=…; `setCookie` — with `approved` */
  pairStatus(request: string | null): { body: PairStatusResponse; setCookie: string | null };
  /** GET /api/push */
  pushKey(): PushKeyResponse;
  /** PUT /api/push (the subscription as sent) / DELETE /api/push (null) */
  setPush(auth: DeviceAuth, sub: unknown): void;
  /** the mini-agent's routes `/api/agent/*` (T-314); absent — none */
  agent?: AgentHttp;
  /** POST /api/me/agent: the install line of this device's own mini-agent */
  meAgentSetup?(auth: DeviceAuth, body: unknown): AgentSetupResponse;
  /** POST /api/me/agent/check */
  meAgentCheck?(auth: DeviceAuth): Promise<AgentCheckResponse>;
  /** DELETE /api/me/agent */
  meAgentRemove?(auth: DeviceAuth): void;
}

/** A poll of the mini-agent is answered with this (agent.ts `PollAnswer`). */
export type AgentPollAnswer = { status: 200; text: string } | { status: 204 } | { status: 401 } | { status: 409 } | { status: 503 };

/**
 * The mini-agent's side of the device listener (T-314, remote/service.ts over agent.ts): its key in
 * `Authorization: Bearer`, never the cookie; the install line — a token that works once.
 */
export interface AgentHttp {
  /** GET /api/agent/install?t= → the install script for the token's system; null — the line works no more; error — why not now */
  install(token: string | null): { os: 'macos' | 'windows'; script: string } | { error: string } | null;
  /**
   * the device of an agent request; 'revoked' — no such key while the devices' file reads (the agent removes itself);
   * 'replaced' — the device's agent has another key now (a new install; the old agent removes itself unless that install
   * put the new key into its own folder); 'busy' — the file does not read now
   */
  authenticate(authorization: string | undefined): string | 'revoked' | 'replaced' | 'busy';
  /** GET /api/agent/poll: `answer` returns false when the request is gone; `cancel` — it closed while waiting */
  poll(device: string, authorization: string, hello: { os: string; host: string; version: number }, answer: (a: AgentPollAnswer) => boolean): { cancel: () => void };
  /** GET /api/agent/script?os= → the agent's own script of this version; null — no such system */
  script(os: string): string | null;
  /** GET /api/agent/jobs/:id/files/:n → the file of a job this device's agent holds now */
  fileOf(device: string, job: string, n: number): { path: string; size: number };
  /** a file goes to the device now: `abort` cuts it when the device loses access; the answer — «it ended» */
  transfer(device: string, jobId: string, abort: () => void): () => void;
  /** POST /api/agent/jobs/:id/alive → false: the job ended on the board, the agent stops its command */
  alive(device: string, job: string): boolean;
  /** POST /api/agent/jobs/:id/result */
  result(device: string, job: string, body: Buffer): void;
}

export interface HttpOptions {
  /** directory with the built UI; null/missing → hint on `/` */
  staticDir: string | null;
  log: (line: string) => void;
  /** the device listener (T-034): requests of other devices through the VPS; absent — the board on the PC */
  remote?: DeviceHttp;
}

/**
 * Every answer of both listeners (T-185, N7): never inside a frame — a page of another site that framed the board
 * would take the clicks and the typing meant for it — and no type sniffing. Before, only the device listener had them.
 */
export const FRAME_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['X-Frame-Options', 'DENY'],
  ['Content-Security-Policy', "frame-ancestors 'none'"],
  ['X-Content-Type-Options', 'nosniff'],
];

/** Answers of the device listener: HTTPS only, no type sniffing, no referrer, never inside a frame. */
export const DEVICE_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Strict-Transport-Security', 'max-age=31536000'],
  ['Referrer-Policy', 'no-referrer'],
  ...FRAME_HEADERS,
];

/** Bodies of the device routes: the claim reaches the server before any login. */
const CLAIM_BODY_BYTES = 4 * 1024;
const PUSH_BODY_BYTES = 8 * 1024;
/** `qed notify` (T-201): NOTIFY_TEXT_MAX characters, up to 4 bytes each, and the names */
const NOTIFY_BODY_BYTES = 16 * 1024;
/** A registrar's API key (NameSilo key, Cloudflare token): printable characters without spaces. */
const DNS_KEY_RE = /^[\x21-\x7e]{8,200}$/;

export const UNPAIRED_ERROR = 'это устройство не привязано к ПК → привяжи его кодом с экрана ПК';
const PC_ONLY_ERROR = 'это можно только на самом ПК';
const DEVICE_ONLY_ERROR = 'этот адрес — для других устройств, на ПК он не нужен';

/** Answers of the device listener sent after the device was recognised (its 500 may carry the reason; the stall journal names the device). */
const deviceAuthed = new WeakMap<http.ServerResponse, DeviceAuth>();
/** Answers of `/api/sessions/:id/file` authenticated by a short-lived ticket instead of the device cookie (T-299). */
const deviceViaTicket = new WeakSet<http.ServerResponse>();

export function createRequestHandler(app: App, opts: HttpOptions): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res) => {
    const p = req.url?.split('?', 1)[0];
    const release = app.serverRestart && p?.startsWith('/api/') && p !== ROUTES.shutdown && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS'
      ? app.trackRequest()
      : undefined;
    handle(app, opts, req, res).catch((e) => {
      if (e instanceof HttpError) {
        sendJson(res, e.status, e.body);
        return;
      }
      const msg = (e as Error).message ?? String(e);
      // the query of a device may carry a secret (GET /api/pair/status?request=…): the journal gets the path only, and
      // not more of it than a person reads
      opts.log(`${req.method} ${opts.remote ? shorten(pathOnly(req.url), 200) : req.url}: ${msg}`);
      // a device not recognised yet learns nothing of the PC from an error
      const body = opts.remote && !deviceAuthed.has(res) ? { error: 'ошибка сервера' } : { error: msg };
      sendJson(res, 500, body satisfies ErrorResponse);
    }).finally(release);
  };
}

/** Reject obvious proxy mistakes even when the upstream rewrites Host to localhost. */
export function forwardedRequest(headers: http.IncomingHttpHeaders): boolean {
  return Object.keys(headers).some((h) => h === 'forwarded' || h === 'x-real-ip' || h === 'cf-connecting-ip' || h.startsWith('x-forwarded-'));
}

async function handle(app: App, opts: HttpOptions, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const device = opts.remote ?? null;
  if (!device && forwardedRequest(req.headers)) throw new HttpError(403, { error: 'проксируй запросы на отдельный порт входа с устройств (--listen)' });
  for (const [k, v] of device ? DEVICE_HEADERS : FRAME_HEADERS) res.setHeader(k, v);
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    // a target the HTTP parser lets through but URL does not read (`//[/…`): refused before any rule, never a 500
    throw new HttpError(400, { error: 'адрес запроса не читается' });
  }
  const p = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();
  res.setHeader('Cache-Control', 'no-cache');

  const isApi = p === '/api' || p.startsWith('/api/') || isHookRoute(p);
  // the translator of the sessions on the OpenAI formats (T-139): Claude Code of this PC, by 127.0.0.1 or localhost
  if (p === BRIDGE_PATH || p.startsWith(`${BRIDGE_PATH}/`)) {
    if (device) throw pcOnly();
    if (!localHostAllowed(req.headers.host)) throw new HttpError(421, { error: 'переходник отвечает только по 127.0.0.1 и localhost' });
    await app.bridge.handle(req, res, p);
    return;
  }
  // Built-in Streamable HTTP MCP bridge for QED board sessions (T-307): PC-only, loopback only, no cross-origin browsers
  if (p === ROUTES.mcp || p.startsWith(`${ROUTES.mcp}/`)) {
    if (device) throw pcOnly();
    if (!originAllowed(req.headers.origin, app.originPorts()))
      throw new HttpError(403, { error: `запрос с чужой страницы отклонён (Origin ${String(req.headers.origin)}): доступ только с локальной доски` });
    if (!localHostAllowed(req.headers.host)) throw new HttpError(421, { error: 'MCP-мост отвечает только по 127.0.0.1 и localhost' });
    const rawBody = method === 'POST' ? await readBytes(req, CHAT_BODY_BYTES) : undefined;
    await app.mcp.handle(req, res, url, rawBody);
    return;
  }
  // MCP clients probe OAuth/OIDC well-known discovery endpoints before unauthenticated Streamable HTTP: return 404 instead of SPA index.html
  if (!device && (p.startsWith('/.well-known/oauth-') || p.startsWith('/.well-known/openid-') || p.includes('/.well-known/oauth-') || p.includes('/.well-known/openid-'))) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (device) {
    if (await deviceRoutes(device, req, res, url, method, isApi)) return;
  } else {
    if (isApi && !originAllowed(req.headers.origin, app.originPorts()))
      throw new HttpError(403, { error: `запрос с чужой страницы отклонён (Origin ${String(req.headers.origin)}): доступ только с локальной доски` });
    // a page of another site whose name was pointed at 127.0.0.1 (DNS rebinding) sends no Origin with its GET — but the
    // Host is its own name: the board's API answers by the names of this machine only (the pairing code is behind it)
    if (isApi && !localHostAllowed(req.headers.host)) throw new HttpError(421, { error: 'запрос пришёл не на адрес доски: она отвечает только по 127.0.0.1 и localhost' });
    if (deviceOnlyRoute(p)) throw new HttpError(400, { error: DEVICE_ONLY_ERROR, code: 'device-only' } satisfies ErrorResponse);

    // the board has one address: for the browser localhost is another app — its own window, icon and storage
    if (!isApi && (method === 'GET' || method === 'HEAD')) {
      const to = canonicalLocation(req.headers.host, req.url ?? '/', app.port);
      if (to) {
        res.statusCode = 307;
        res.setHeader('Location', to);
        res.end();
        return;
      }
    }
  }

  const originId = (): string | null => (device ? (deviceAuthed.get(res)?.id ?? null) : null);
  const humanBoard = (): boolean => isHumanBoardRequest(req, device !== null);
  const noteBoard = (kind: 'board' | 'voice' = 'board'): void => {
    if (humanBoard()) app.presence.onHumanAction({ kind, deviceId: originId(), repoRoot: app.root, anchorSession: false });
  };

  // no repo needed, nothing read from disk: QED.exe and a second `qed serve` ask it to tell QED from another program
  if (p === ROUTES.health && method === 'GET') {
    sendJson(res, 200, app.health() satisfies HealthResponse);
    return;
  }
  if (p === ROUTES.presence && method === 'GET') {
    if (url.searchParams.get('refresh') === '1') await app.presence.refreshIcon();
    sendJson(res, 200, app.presence.snapshot() satisfies WorkPresenceSnapshot);
    return;
  }
  if (p === ROUTES.shutdown) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    if (!app.onShutdownRequest || app.serverRestart?.stopping()) throw new HttpError(409, { error: 'сервер уже выключается' });
    // a restart (QED.exe «Перезапустить сервер», T-173): the sessions stay in the terminal holder when the server has one
    const keep = url.searchParams.get('keep') === '1';
    const kept = keep && app.pty.keepsSessions === true;
    // A changed terminal protocol can lose sessions even with keep=1.
    const guard = url.searchParams.get('guard');
    if (guard !== null && guard !== 'idle' && guard !== 'keep') throw new HttpError(400, { error: 'неизвестное условие выключения' });
    const canStop = (live: number) => !guard || live === 0 || (guard === 'keep' && keep && app.pty.keepsSessions === true);
    const live = app.health().live;
    if (!canStop(live)) throw new HttpError(409, { error: 'Появились открытые сессии → подтверди их закрытие перед обновлением' });
    const restart = url.searchParams.get('restart');
    if (restart !== null) {
      if (!kept) throw new HttpError(403, { error: 'перезапуск требует сохранения сессий' });
      let accepted;
      try {
        accepted = app.serverRestart?.accept(restart);
      } catch (e) {
        throw new HttpError(500, { error: (e as Error).message });
      }
      if (accepted === 'busy') throw new HttpError(409, { error: 'сервер занят, перезапуск подождёт' });
      if (accepted !== 'accepted') throw new HttpError(403, { error: 'запрос перезапуска устарел' });
    }
    const answer: ShutdownResponse = { ok: true, live };
    if (kept) answer.kept = true;
    // after the answer is out: the stop closes every connection, this one included
    const stop = () => setImmediate(() => {
      // A session can start while the response is being flushed. A guarded updater never forces the exit.
      if (!guard || canStop(app.health().live)) app.requestShutdown(keep);
    });
    res.once('finish', stop);
    if (restart !== null) res.once('close', stop);
    sendJson(res, 202, answer);
    return;
  }
  if (app.serverRestart?.stopping() && p.startsWith('/api/') && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' &&
    !(method === 'POST' && matchPath(p, `${ROUTES.sessions}/:id/chat`))) {
    throw new HttpError(409, { error: 'сервер QED перезапускается → повтори действие после его запуска' });
  }
  // «Обновить до X» (T-184): the PC board and the devices alike — the sessions go on, the boards reload by themselves
  if (p === ROUTES.update) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const body = asObject(await readJson(req));
    const r = await app.update.begin({ version: typeof body.version === 'string' ? body.version : '', close: body.close === true });
    if (!r.ok) throw new HttpError(409, { error: r.error, ...(r.details.length ? { details: r.details } : {}) } satisfies ErrorResponse);
    sendJson(res, 202, r.state satisfies UpdateState);
    return;
  }

  if (p === ROUTES.hook) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const parsed = parseHookIngest(await readJson(req));
    if (!parsed.ok) throw new HttpError(400, { error: `данные обработчика: ${parsed.error}` });
    if (app.subagents.restarting && parsed.value.payload.qed_subagent === true) {
      throw new HttpError(503, { error: 'Сервер QED перезапускается' });
    }
    if (parsed.value.payload.qed_pending === true && parsed.value.qed_session) {
      app.subagents.recoverClaudeHook(parsed.value.qed_session);
      sendJson(res, 200, { ok: true });
      return;
    }
    const session = app.ingestHook(parsed.value);
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (p === ROUTES.agents) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const parsed = parseAgentsIngest(await readJson(req));
    if (!parsed.ok) throw new HttpError(400, { error: `данные панели агентов: ${parsed.error}` });
    app.ingestAgents(parsed.value);
    sendJson(res, 200, { ok: true });
    return;
  }

  // live rate_limits from Claude Code's statusLine (`qed hook status`, T-273)
  if (p === ROUTES.hookLimits) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const parsed = parseLiveLimitsIngest(await readJson(req));
    if (!parsed.ok) throw new HttpError(400, { error: `данные лимитов: ${parsed.error}` });
    app.ingestLiveLimits(parsed.value);
    sendJson(res, 200, { ok: true });
    return;
  }

  // the chat's own http hooks of Claude Code (T-053): no Origin, the header names the board's terminal
  if (p === ROUTES.hookDisplay) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    // Claude Code holds the printed text on its screen until this answer: it goes before anything else, the body after
    const body = readJson(req);
    sendJson(res, 200, {});
    try {
      app.chatDisplay(chatSessionHeader(req), await body);
    } catch (e) {
      opts.log(`чат: текст по ходу не принят: ${(e as Error).message}`);
    }
    return;
  }
  if (p === ROUTES.hookAsk) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    let body: unknown;
    try {
      body = await readJson(req, ASK_BODY_BYTES);
    } catch (e) {
      // whatever is wrong, Claude Code goes its own way: its window in the terminal
      opts.log(`чат: вопрос не принят: ${(e as Error).message}`);
      sendJson(res, 200, LET_GO);
      return;
    }
    // T-313: child Claude Code subagents never enter interactive plan mode; read-only children filter Bash/PowerShell synchronously.
    const subDecision = app.subagentHookDecision(chatSessionHeader(req), body);
    if (subDecision) {
      sendJson(res, 200, subDecision);
      return;
    }
    // T-373: when board_subagents is enabled, deny ordinary built-in Agent/Task calls on Claude Code board sessions.
    const boardSubDecision = app.boardSubagentHookDecision(chatSessionHeader(req), body);
    if (boardSubDecision) {
      sendJson(res, 200, boardSubDecision);
      return;
    }
    // the plan's PermissionRequest (after its held PreToolUse): the board's decision at once, never held
    const decided = app.chatPlanPermission(chatSessionHeader(req), body);
    if (decided) {
      sendJson(res, 200, decided);
      return;
    }
    holdAsk(app, req, res, body);
    return;
  }
  // a subagent of a board session starts (T-153): its context — the instructions of the session's profile
  if (p === ROUTES.hookSubagent) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (e) {
      // whatever is wrong, the subagent starts as Claude Code would start it
      opts.log(`субагент: данные обработчика не приняты: ${(e as Error).message}`);
      sendJson(res, 200, LET_GO);
      return;
    }
    sendJson(res, 200, app.chatSubagent(chatSessionHeader(req), body));
    return;
  }
  // built-in subagent prompt transform for active profile layout_switch / send_mode=file (T-367)
  if (p === ROUTES.hookSubagentCall) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    let body: unknown;
    try {
      body = await readJson(req, ASK_BODY_BYTES);
    } catch (e) {
      opts.log(`субагент: данные преобразования промпта не приняты: ${(e as Error).message}`);
      sendJson(res, 200, { transformed: false, text: '' });
      return;
    }
    try {
      sendJson(res, 200, await app.prepareSubagentCall(chatSessionHeader(req), body));
    } catch (e) {
      opts.log(`субагент: преобразование промпта не удалось: ${(e as Error).message}`);
      const fallback = body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { text?: unknown }).text === 'string'
        ? (body as { text: string }).text
        : '';
      sendJson(res, 200, { transformed: false, text: fallback });
    }
    return;
  }
  // synchronous home-root / OS-system write guard for Claude Code Write/Edit/MultiEdit/NotebookEdit/Bash/PowerShell (T-376)
  if (p === ROUTES.hookGuard) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    let body: unknown;
    try {
      body = await readGuardBody(req, GUARD_BODY_BYTES);
    } catch (e) {
      opts.log(`защита путей: тело обработчика не принято: ${(e as Error).message}`);
      sendJson(res, 200, LET_GO);
      return;
    }
    const decision = app.homeGuardHookDecision(chatSessionHeader(req), body);
    sendJson(res, 200, decision ?? LET_GO);
    return;
  }
  // the sleep at the limit (T-101): every tool call and turn of a board session passes here
  if (p === ROUTES.hookGate) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    holdGate(app, req, res);
    return;
  }

  if (p === ROUTES.state && method === 'GET') {
    const state = app.buildState(url.searchParams.get('records') === '1');
    // a device takes it through a mobile network and the VPS after every switch of project (T-208): compressed
    if (device) await sendPackedJson(req, res, 200, state);
    else sendJson(res, 200, state);
    return;
  }

  if (p === ROUTES.tasks && method === 'POST') {
    // a new task may bring its pictures (T-094): the room of 20 MB pictures in base64
    const created = await app.createTask(asObject(await readJson(req, TASK_BODY_BYTES)) as never);
    noteBoard();
    sendJson(res, 200, created);
    return;
  }
  // a picture of a task (T-094): the PC board and the devices alike; its name never gets other bytes — kept a week
  const pic = TASK_IMAGE_PATH_RE.exec(p);
  if (pic) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const img = app.taskImage(decodePath(pic[1]), decodePath(pic[2]));
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(img.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, { error: 'картинки нет' });
      throw e;
    }
    res.writeHead(200, {
      'Content-Type': img.type,
      'Content-Length': bytes.length,
      'Cache-Control': 'private, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
    return;
  }
  let m = matchPath(p, `${ROUTES.tasks}/:id/link`);
  if (m && method === 'POST') {
    const body = asObject(await readJson(req)) as Partial<LinkTaskRequest>;
    sendJson(res, 200, await app.requestLink(m.id, body.repo));
    return;
  }
  // the hook of a prompt waits here for the end of a link search (T-107): the PC's own sessions only
  if (m && method === 'GET') {
    if (device) throw pcOnly();
    const repo = url.searchParams.get('repo')?.trim() || null;
    const answer = await app.waitLink(m.id, repo, Number(url.searchParams.get('wait') ?? 0), (stop) => res.once('close', stop));
    if (!res.writableEnded && !res.destroyed) sendJson(res, 200, answer satisfies LinkWaitResponse);
    return;
  }
  m = matchPath(p, `${ROUTES.tasks}/:id/close`);
  if (m && method === 'POST') {
    const body = asObject(await readJson(req));
    const closed = await app.requestClose(m.id, body.repo);
    noteBoard();
    sendJson(res, 202, closed);
    return;
  }
  // «Ревью» and «Отменить» / «Остановить» (T-395): live read-only review subagents, PC and devices alike
  m = matchPath(p, `${ROUTES.tasks}/:id/review`);
  if (m && method === 'POST') {
    const body = asObject(await readJson(req));
    const rev = await app.reviews.request(m.id, body);
    noteBoard();
    sendJson(res, 202, rev);
    return;
  }
  if (m && method === 'DELETE') {
    const rev = await app.reviews.stop(m.id);
    noteBoard();
    sendJson(res, 200, rev);
    return;
  }
  m = matchPath(p, `${ROUTES.tasks}/:id`);
  // a closed card the state sent without its body (T-227): the PC board and the devices alike, packed for a device
  if (m && method === 'GET') {
    const card = app.taskCard(m.id, url.searchParams.get('repo')?.trim() || null);
    if (device) await sendPackedJson(req, res, 200, card);
    else sendJson(res, 200, card);
    return;
  }
  if (m && method === 'PATCH') {
    const body = asObject(await readJson(req));
    if (typeof body.action !== 'string') throw new HttpError(400, { error: 'не указано действие (поле action)' });
    const patched = await app.patchTask(m.id, body as never);
    noteBoard();
    sendJson(res, 200, patched);
    return;
  }
  // «Удалить задачу» (T-111): the PC board and the devices alike, as the other actions of a task
  if (m && method === 'DELETE') {
    const deleted = await app.deleteTask(m.id);
    noteBoard();
    sendJson(res, 200, deleted);
    return;
  }

  m = matchPath(p, `${ROUTES.records}/:id`);
  if (m && method === 'GET') {
    app.requireRoot();
    const record = app.effectiveRecord(m.id);
    if (!record) throw new HttpError(404, { error: `запись ${m.id} не найдена` });
    sendJson(res, 200, { record });
    return;
  }

  // the past chats without a task (T-060): the PC board and the devices alike
  if (p === ROUTES.chats && method === 'GET') {
    sendJson(res, 200, { chats: await app.pastChats() } satisfies ChatHistoryResponse);
    return;
  }

  // native inter-chat & night dispatcher API (T-429): PC only
  if (p === `${ROUTES.peer}/chats` && method === 'GET') {
    if (device) throw pcOnly();
    const caller = url.searchParams.get('session') ?? '';
    sendJson(
      res,
      200,
      app.peerChat.listChats(caller, {
        allProjects: url.searchParams.get('all_projects') === '1',
        includeEnded: url.searchParams.get('include_ended') === '1',
      }),
    );
    return;
  }
  m = matchPath(p, `${ROUTES.peer}/chats/:id`);
  if (m && method === 'GET') {
    if (device) throw pcOnly();
    const caller = url.searchParams.get('session') ?? '';
    const offsetRaw = url.searchParams.get('offset');
    const maxRaw = url.searchParams.get('max_chars');
    const turnsRaw = url.searchParams.get('last_turns');
    const reviewRaw = url.searchParams.get('review');
    const reviewAgentRaw = url.searchParams.get('review_agent');
    sendJson(
      res,
      200,
      app.peerChat.readChat(caller, m.id, {
        repo: url.searchParams.get('repo') ?? undefined,
        ...(offsetRaw !== null ? { offset: Number(offsetRaw) } : {}),
        ...(maxRaw !== null ? { maxChars: Number(maxRaw) } : {}),
        ...(turnsRaw !== null ? { lastTurns: Number(turnsRaw) } : {}),
        ...(reviewRaw === '1' || reviewRaw === 'true' ? { review: true } : {}),
        ...(reviewAgentRaw ? { reviewAgent: reviewAgentRaw } : {}),
      }),
    );
    return;
  }
  if (p === `${ROUTES.peer}/send` && method === 'POST') {
    if (device) throw pcOnly();
    const body = asObject(await readJson(req, CHAT_BODY_BYTES));
    sendJson(res, 200, await app.peerChat.send(body as never));
    return;
  }
  if (p === `${ROUTES.peer}/watch` && method === 'POST') {
    if (device) throw pcOnly();
    const body = asObject(await readJson(req));
    sendJson(res, 200, app.peerChat.watch(body as never));
    return;
  }
  if (p === `${ROUTES.peer}/watches` && method === 'GET') {
    if (device) throw pcOnly();
    const caller = url.searchParams.get('session') ?? '';
    sendJson(res, 200, { watches: app.peerChat.watchesOf(caller) });
    return;
  }

  // live inter-environment subagents (T-274, `qed agent`): PC only, matched before `/api/sessions/:id`
  if (p === ROUTES.subagents && method === 'GET') {
    if (device) throw pcOnly();
    if (app.subagents.restarting) throw new HttpError(503, { error: 'Сервер QED перезапускается' });
    sendJson(res, 200, app.subagents.recoverStart(url.searchParams.get('parent') ?? '', url.searchParams.get('request_id') ?? ''));
    return;
  }
  if (p === ROUTES.subagents && method === 'POST') {
    if (device) throw pcOnly();
    const r = await app.subagents.start(asObject(await readJson(req, CHAT_BODY_BYTES)));
    sendJson(res, r.status, r.body);
    return;
  }
  m = matchPath(p, `${ROUTES.subagents}/:id/wait`);
  if (m && method === 'GET') {
    if (device) throw pcOnly();
    if (app.subagents.restarting) throw new HttpError(503, { error: 'Сервер QED перезапускается' });
    const parent = url.searchParams.get('parent');
    const owner = parent ? app.sessions.resolve(parent) : undefined;
    if (owner && !app.sessions.get(owner)) throw new HttpError(404, { error: 'родительская сессия не найдена' });
    const timeoutRaw = url.searchParams.get('timeout');
    const timeoutMs = timeoutRaw !== null ? Number(timeoutRaw) : undefined;
    const sync = url.searchParams.get('sync') === '1';
    let aborted = false;
    let onClose: (() => void) | undefined;
    try {
      const answer = await app.subagents.wait(m.id, timeoutMs, (stop) => {
        onClose = () => {
          if (!res.writableEnded) aborted = true;
          stop();
        };
        res.once('close', onClose);
      }, owner);
      if (sync && aborted) app.subagents.onSyncWaitAborted(m.id);
      if (answer.status === 'running' && answer.phase !== 'waiting_parent' && app.subagents.restarting) {
        throw new HttpError(503, { error: 'Сервер QED перезапускается' });
      }
      if (!res.writableEnded && !res.destroyed) {
        const ackParent = owner ?? app.subagents.parentOf(m.id);
        if (ackParent && !aborted) {
          if (answer.status !== 'running') app.subagents.acknowledgeChildEvents(ackParent, m.id);
          else if (answer.phase === 'waiting_parent') {
            app.subagents.acknowledgeChildEvents(ackParent, m.id, { kinds: ['question', 'blocker', 'update'] });
          }
        }
        sendJson(res, 200, answer);
      }
    } finally {
      if (onClose) res.off('close', onClose);
    }
    return;
  }
  m = matchPath(p, `${ROUTES.subagents}/:id`);
  if (m && method === 'GET') {
    if (device) throw pcOnly();
    sendJson(res, 200, app.subagents.status(m.id));
    return;
  }
  if (m && method === 'DELETE') {
    if (device) throw pcOnly();
    const onlyUnstarted = url.searchParams.get('only_unstarted') === '1';
    sendJson(res, 200, app.subagents.cancel(m.id, undefined, { onlyUnstarted }));
    return;
  }

  if (p === ROUTES.sessions && method === 'POST') {
    const body = asObject(await readJson(req));
    const r = await app.openSession(body as never);
    // a chat opened anew with its first message (T-314): that message came from here (an open one took no message)
    if (r.status === 201 && typeof body.prompt === 'string' && body.prompt.trim()) {
      app.noteOrigin(r.session.session_id, originId(), true);
      if (body.timer !== true && !r.session.parent_session) {
        app.peerChat.onHumanMessage(r.session.session_id, body.prompt);
      }
    }
    if (body.timer === true) {
      app.presence.markSystemInput(r.session.session_id);
    } else if (humanBoard() && !r.session.parent_session) {
      const hasPrompt = (typeof body.prompt === 'string' && !!body.prompt.trim()) || (typeof body.task === 'string' && r.status === 201);
      app.presence.onHumanAction({
        kind: hasPrompt ? 'chat' : 'board',
        deviceId: originId(),
        sessionId: r.session.session_id,
        repoRoot: app.sessions.rootOf(r.session.session_id) ?? app.root,
        anchorSession: hasPrompt,
      });
    }
    sendJson(res, r.status, { session: r.session });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/resize`);
  if (m && method === 'POST') {
    const body = asObject(await readJson(req)) as Partial<ResizeRequest>;
    const cols = clampDim(body.cols, 0);
    const rows = clampDim(body.rows, 0);
    if (!cols || !rows) throw new HttpError(400, { error: 'размер терминала: cols и rows — целые числа 2–1000' });
    sendJson(res, 200, { session: app.resizeSession(m.id, cols, rows) });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/close`);
  if (m && method === 'POST') {
    if (device) throw pcOnly();
    sendJson(res, 200, app.requestCloseChat(m.id));
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id`);
  if (m && method === 'DELETE') {
    const killed = app.killSession(m.id);
    noteBoard();
    sendJson(res, 200, { session: killed });
    return;
  }
  // the chat of a session (T-053): the PC board and the devices alike
  m = matchPath(p, `${ROUTES.sessions}/:id/chat`);
  if (m && method === 'POST') {
    const body = asObject(await readJson(req, CHAT_BODY_BYTES));
    // where the message comes from (T-314): its hook tells the session, `qed device --to here` sends there; noted when
    // its turn in the queue comes (after the checks). Esc («Стоп») is no message
    // answered once the message is in Claude Code's input and Enter is pressed (or refused)
    await app.sendChat(m.id, body, 'key' in body ? undefined : device ? (deviceAuthed.get(res)?.id ?? null) : null);
    res.writeHead(204);
    res.end();
    return;
  }
  // wake an idle-asleep session explicitly without sending a message (T-312)
  m = matchPath(p, `${ROUTES.sessions}/:id/wake`);
  if (m && method === 'POST') {
    const woke = await app.wakeIdleSession(m.id);
    noteBoard();
    sendJson(res, 200, { session: woke });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/rewind`);
  if (m && method === 'POST') {
    // answered once Claude Code rewound (a few seconds: each key waits for its screen) or refused
    const rewound = await app.rewindChat(m.id, asObject(await readJson(req)));
    noteBoard();
    sendJson(res, 200, rewound);
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/move`);
  if (m && method === 'POST') {
    // answered once the chat's Claude Code goes on in its new folder (a few seconds: the old one is closed first)
    const moved = await app.moveChat(m.id, asObject(await readJson(req)));
    noteBoard();
    sendJson(res, 200, { session: moved });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/profile`);
  if (m && method === 'POST') {
    // answered once the new Claude Code of the conversation is started (a few seconds: the old one is closed first)
    const switched = await app.switchProfile(m.id, asObject(await readJson(req)));
    noteBoard();
    sendJson(res, 200, { session: switched });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/style`);
  if (m && method === 'POST') {
    // answered once the new Claude Code of the conversation is started, as a change of profile
    const switched = await app.switchStyle(m.id, asObject(await readJson(req)));
    noteBoard();
    sendJson(res, 200, { session: switched });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/codex`);
  if (m && method === 'POST') {
    // a session on Codex (T-229): its next turns take the model and the level — no restart, the answer is at once
    const updated = await app.setSessionCodex(m.id, asObject(await readJson(req)));
    noteBoard();
    sendJson(res, 200, { session: updated });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/agy`);
  if (m && method === 'POST') {
    // a session on Antigravity (T-251, T-303): its next turn takes the model, provider and level — no restart
    const updated = await app.setSessionAgy(m.id, await readJson(req));
    noteBoard();
    sendJson(res, 200, { session: updated });
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/commands`);
  if (m && method === 'GET') {
    // the first read of a folder waits for Claude Code (~0.5 s), later ones get the kept list
    sendJson(res, 200, await app.sessionCommands(m.id));
    return;
  }
  // a picture attached by the person to a chat message (T-329): the PC board and the devices alike
  m = matchPath(p, `${ROUTES.sessions}/:id/image`);
  if (m && (method === 'GET' || method === 'HEAD')) {
    const item = url.searchParams.get('item') ?? '';
    const rawIdx = url.searchParams.get('index');
    const index = rawIdx !== null && /^\d+$/.test(rawIdx) ? Number(rawIdx) : -1;
    const img = await app.chatImage(m.id, item, index);
    const etag = `W/"${img.bytes.length.toString(36)}-${crypto.createHash('sha1').update(img.bytes).digest('base64url').slice(0, 12)}"`;
    const cache = item.startsWith('queue:') || item.startsWith('codex-wait:') || item.startsWith('agy-wait:') ? 'private, max-age=60' : 'private, max-age=86400';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cache });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': img.mime,
      'Content-Length': img.bytes.length,
      ETag: etag,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(method === 'HEAD' ? undefined : img.bytes);
    return;
  }
  // a file Claude named in the chat (T-206, T-350): the PC board and the devices alike — a picture, a video that seeks
  m = matchPath(p, `${ROUTES.sessions}/:id/file`);
  if (m && (method === 'GET' || method === 'HEAD')) {
    const item = url.searchParams.get('item') || undefined;
    const f = await app.chatFile(m.id, url.searchParams.get('path') ?? '', item);
    await sendChatFile(req, res, f, url.searchParams.get('download') === '1', method === 'HEAD', opts.log, deviceViaTicket.has(res));
    return;
  }
  // the board saves a file of the chat it edited (T-309): a text, a csv, a workbook's cells — the new bytes whole
  if (m && method === 'PUT') {
    const ifMatch = typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined;
    const item = url.searchParams.get('item') || undefined;
    const bytes = await readBytes(req, CHAT_FILE_SAVE_BYTES, `файл больше ${Math.round(CHAT_FILE_SAVE_BYTES / (1024 * 1024))} МБ — правь его в программе`);
    const saved = await app.saveChatFile(m.id, url.searchParams.get('path') ?? '', bytes, ifMatch, item);
    noteBoard();
    sendJson(res, 200, saved satisfies ChatFileSaveResponse);
    return;
  }
  // a SQLite base of the chat (T-309): its tables and a page of rows of one — or the rows of the person's query
  m = matchPath(p, `${ROUTES.sessions}/:id/file/db`);
  if (m && method === 'GET') {
    const num = (k: string) => {
      const v = url.searchParams.get(k);
      return v === null || v === '' ? undefined : Number(v);
    };
    const item = url.searchParams.get('item') || undefined;
    sendJson(res, 200, (await app.chatFileDb(m.id, url.searchParams.get('path') ?? '', { table: url.searchParams.get('table') ?? undefined, offset: num('offset'), limit: num('limit') }, closedSignal(res), item)) satisfies ChatFileDbResponse);
    return;
  }
  if (m && method === 'POST') {
    const body = asObject(await readJson(req));
    if (body.mode !== 'table' && body.mode !== 'cell' && typeof body.sql !== 'string') throw new HttpError(400, { error: 'запрос: sql — строка' });
    const integer = (key: string) => {
      const n = body[key];
      if (n === undefined) return undefined;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new HttpError(400, { error: 'Неверный номер строки или столбца' });
      return n;
    };
    const item = typeof body.item === 'string' && body.item ? body.item : undefined;
    sendJson(res, 200, (await app.chatFileDb(m.id, typeof body.path === 'string' ? body.path : '', {
      mode: body.mode === 'cell' ? 'cell' : undefined,
      sql: typeof body.sql === 'string' ? body.sql : undefined,
      table: typeof body.table === 'string' ? body.table : undefined,
      sort: integer('sort'), desc: body.desc === true, meta: body.meta === true,
      offset: integer('offset'), limit: integer('limit'), row: integer('row'), column: integer('column'),
      full: body.full === true, search: typeof body.search === 'string' ? body.search : undefined,
    }, closedSignal(res), item)) satisfies ChatFileDbResponse);
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/file/open`);
  if (m && method === 'POST') {
    if (device) throw pcOnly();
    await app.openChatFile(m.id, asObject(await readJson(req)));
    res.writeHead(204);
    res.end();
    return;
  }
  // short-lived single-file ticket for an external tab or large download on a paired device (T-299, T-350)
  m = matchPath(p, `${ROUTES.sessions}/:id/file/ticket`);
  if (m && method === 'POST') {
    if (!device) throw new HttpError(400, { error: DEVICE_ONLY_ERROR, code: 'device-only' } satisfies ErrorResponse);
    if (!device.issueFileTicket) throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
    const auth = deviceAuthed.get(res);
    if (!auth) throw new HttpError(401, { error: UNPAIRED_ERROR, code: 'unpaired' } satisfies ErrorResponse);
    const body = asObject(await readJson(req));
    const item = typeof body.item === 'string' && body.item ? body.item : undefined;
    const f = await app.chatFile(m.id, typeof body.path === 'string' ? body.path : '', item, { requireExists: true });
    sendJson(res, 200, device.issueFileTicket(auth, m.id, f.path, item) satisfies ChatFileTicketResponse);
    return;
  }
  m = matchPath(p, `${ROUTES.sessions}/:id/answer`);
  if (m && method === 'POST') {
    await app.answerChat(m.id, asObject(await readJson(req)), originId());
    res.writeHead(204);
    res.end();
    return;
  }

  // no repo needed: the journal lives in ~/.qed, the board reports even before a project is open
  if (p === ROUTES.diag && method === 'POST') {
    const events = parseDiag(await readJson(req));
    if (typeof events === 'string') throw new HttpError(400, { error: `журнал заминок: ${events}` });
    appendDiag(events, 'board', undefined, deviceAuthed.get(res)?.id);
    res.writeHead(204);
    res.end();
    return;
  }

  // no repo needed: official harness accounts & login wizards (T-418); PC and paired devices (canSettings for mutations)
  if (isAccountsPath(p)) {
    const body = method === 'POST' || method === 'PATCH' ? await readJson(req) : undefined;
    const r = await accountsRoute(app.accounts, {
      method,
      path: p,
      query: url.searchParams,
      body,
      device: device !== null,
    });
    sendJson(res, r.status, r.body);
    return;
  }

  // no repo needed: review models belong to the person (helpers/routes.ts); the PC board and the devices alike
  if (isHelpersPath(p)) {
    const body = method === 'POST' || method === 'PATCH' ? await readJson(req) : undefined;
    const r = await helpersRoute(app.helpers, {
      method,
      path: p,
      refresh: url.searchParams.get('refresh') === '1',
      check: url.searchParams.get('check') === '1',
      body,
      device: device !== null,
    });
    sendJson(res, r.status, r.body);
    return;
  }

  // no repo needed: the voice input's key and model belong to the person (T-105, voice/routes.ts); the PC board and the
  // devices alike — the recording comes as it is, not in JSON
  if (isVoicePath(p)) {
    if (device && p === ROUTES.voiceImport) throw pcOnly();
    const recording = (p === ROUTES.voiceTranscribe || p === ROUTES.voiceLocalTranscribe) && method === 'POST';
    const archiveSave = p === ROUTES.voiceArchiveSave && method === 'POST';
    const importing = p === ROUTES.voiceImport && method === 'POST';
    const cancel = new AbortController();
    if (importing) res.once('close', () => cancel.abort());
    const isVoiceAction = recording || (p === ROUTES.voice && method === 'GET' && url.searchParams.get('warm') === '1');
    if (isVoiceAction) noteBoard('voice');
    const body =
      importing ? undefined : recording || archiveSave ? await readBytes(req, VOICE_AUDIO_BYTES_MAX) : method === 'POST' || method === 'PATCH' ? await readJson(req) : undefined;
    const r = await voiceRoute(app.voice, {
      client: device ? 'device:' + originId() : 'pc',
      upload: importing ? { stream: req, signal: cancel.signal, name: String(req.headers['x-gguf-name'] ?? '') } : undefined,
      method,
      path: p,
      body,
      type: req.headers['content-type'],
      id: url.searchParams.get('id'),
      warm: url.searchParams.get('warm') === '1',
      chunk: url.searchParams.get('chunk') === '1',
      fallback: url.searchParams.get('fallback') === '1',
      target: url.searchParams.get('target'),
      chunks: url.searchParams.get('chunks'),
    });
    sendJson(res, r.status, r.body);
    return;
  }

  // no repo needed: the model providers are the person's, one set for every project (T-134, providers/routes.ts); the PC
  // board and the devices alike
  if (isProvidersPath(p)) {
    const body = method === 'POST' || method === 'PATCH' ? await readJson(req) : undefined;
    const r = await providersRoute(app.providers, { method, path: p, query: url.searchParams, body });
    sendJson(res, r.status, r.body);
    return;
  }

  // no repo needed: the limits belong to the Claude login, not to a project
  if (p === ROUTES.limits && method === 'GET') {
    const r = await app.limits.get(url.searchParams.get('refresh') === '1');
    const threshold = app.sleep.thresholdInfo();
    sendJson(res, 200, threshold ? { ...r, sleep_threshold: threshold } : r);
    return;
  }
  // no repo needed: unified usage statistics across Claude Code, Codex and Antigravity (T-401)
  if (p === ROUTES.statsSummary && method === 'GET') {
    sendJson(res, 200, (await app.stats.getSummary()) satisfies StatsSummaryResponse);
    return;
  }
  if (p === ROUTES.stats && method === 'GET') {
    const rawPeriod = url.searchParams.get('period') ?? 'all';
    const rawHarness = url.searchParams.get('harness') ?? 'all';
    if (!isStatsPeriod(rawPeriod)) throw new HttpError(400, { error: 'неверный период статистики: ожидается all, 90d, 30d или 7d' });
    if (!isStatsHarnessFilter(rawHarness)) throw new HttpError(400, { error: 'неверная среда статистики: ожидается all, claude, codex или antigravity' });
    const refresh = url.searchParams.get('refresh') === '1';
    sendJson(res, 200, (await app.stats.getStats(rawPeriod, rawHarness, refresh)) satisfies StatsResponse);
    return;
  }
  // «Разбудить сейчас» (T-101): the PC board and the devices alike
  if (p === ROUTES.limitSleep && method === 'DELETE') {
    app.sleep.wakeNow();
    noteBoard();
    sendJson(res, 200, { sleep: app.sleep.current() } satisfies LimitSleepResponse);
    return;
  }
  // …and of the sessions of a driven agent, at its own limit (T-232 Codex, T-249 Antigravity: `App.registerSleep`)
  const agentSleep = p === ROUTES.codexLimitSleep ? 'codex' : p === ROUTES.agyLimitSleep ? 'antigravity' : null;
  if (agentSleep && method === 'DELETE') {
    const gate = app.sleepOf(agentSleep);
    if (!gate) throw new HttpError(409, { error: 'сна у лимита этого агента в этой версии QED нет → разбуди агентов кнопкой своего лимита' });
    gate.wakeNow();
    noteBoard();
    sendJson(res, 200, { sleep: gate.current() } satisfies LimitSleepResponse);
    return;
  }

  // no repo needed: the board settings are one set for every project (~/.qed/settings.json); what linking takes while
  // nothing is chosen comes from the open project's config (defaults without one)
  if (p === ROUTES.settings && method === 'GET') {
    sendJson(res, 200, boardSettings(app));
    return;
  }
  if (p === ROUTES.settings && method === 'PATCH') {
    // a profile or a provider's model (T-211, T-283): one the settings have and the target agent can start on now
    const profileProblem = (id: string, key: ProfileSettingKey): string | null => {
      if (key === 'codex_profile' || key === 'link_codex_profile') {
        const prof = readProfiles(app.settingsFile).find((x) => x.id === id);
        if (!prof) return 'такого профиля нет — его удалили в настройках → выбери другую модель';
        if (profileAgent(prof) !== 'codex') return `профиль «${prof.name}» — для ${AGENT_LABEL[profileAgent(prof)]} → выбери профиль или модель Codex`;
        if (key === 'link_codex_profile' && prof.provider) return `профиль «${prof.name}» ходит через провайдера QED, а фоновый Codex работает только на своих моделях → выбери другой профиль или модель Codex`;
        return app.codexChoiceProblem(prof.model, prof.provider ?? null);
      }
      if (key === 'agy_profile' || key === 'link_agy_profile') {
        const prof = readProfiles(app.settingsFile).find((x) => x.id === id);
        if (!prof) return 'такого профиля нет — его удалили в настройках → выбери другую модель';
        if (profileAgent(prof) !== 'antigravity') return `профиль «${prof.name}» — для ${AGENT_LABEL[profileAgent(prof)]} → выбери профиль или модель Antigravity`;
        if (key === 'link_agy_profile' && prof.provider) return `профиль «${prof.name}» ходит через провайдера QED, а фоновый Antigravity работает только на своих моделях → выбери другой профиль или модель Antigravity`;
        return app.agyChoiceProblem(prof.model, prof.provider ?? null, isAgyEffort(prof.level) ? prof.level : null);
      }
      const prof = app.providers.findProfile(id);
      if (!prof) return 'такого профиля или модели провайдера нет — их удалили в настройках → выбери другую модель';
      if (profileAgent(prof) !== 'claude') return `профиль «${prof.name}» — для ${AGENT_LABEL[profileAgent(prof)]} → выбери профиль или модель Claude Code`;
      const launch = app.providers.launchFor(prof, crypto.randomUUID());
      return launch && 'problem' in launch ? launch.problem : null;
    };
    const update = parseSettingsUpdate(
      await readJson(req),
      app.models.known(),
      profileProblem,
      app.codexModels.known(),
      (m, p) => app.codexChoiceProblem(m, p),
      app.agyModels.known(),
      (m, p, e) => app.agyChoiceProblem(m, p, e),
      { qedHomeDir: path.dirname(app.settingsFile), projectsFile: app.projects.file, recentFile: app.recentFile },
    );
    if (typeof update === 'string') throw new HttpError(400, { error: `настройки: ${update}` });
    // a main agent this server has no driver of (T-249): refused with what to choose instead
    const agentWhy = agentChoiceProblem(update, (a) => app.agents.ready(a), (a) => app.agents.available(a));
    if (agentWhy) throw new HttpError(400, { error: `настройки: ${agentWhy}` });
    if (!Object.keys(update).length) {
      sendJson(res, 200, boardSettings(app));
      return;
    }
    let settings: BoardSettings;
    try {
      settings = writeSettings(update, app.settingsFile);
    } catch (e) {
      throw new HttpError(500, { error: `настройки не сохранены: ${(e as Error).message}` });
    }
    for (const line of settingsLog(update, settings, (id) => app.providers.findProfile(id)?.name ?? id)) app.log(line);
    // the sleep at the limit applies at once: on — the limits are read now; off — the agents wake
    if ('limit_sleep' in update) for (const gate of app.sleepGates()) gate.poke();
    // owner tightening of agent permissions applies immediately to live driven sessions without waiting for restart (T-348)
    if (update.agent_permissions === 'safe') app.onPermissionsTightened();
    // idle sleep applies at once: lowering the timeout or enabling it re-checks live sessions (T-312)
    if ('idle_sleep' in update || 'idle_sleep_minutes' in update) app.idleSleep.poke();
    // event-driven vs blocking subagent delivery applies live across active parents (T-391)
    if ('subagent_delivery' in update) app.subagents.onDeliveryModeChanged(settings.subagent_delivery ?? 'events');
    // concurrency cap per parent applies live across all open sessions without killing active children (T-409)
    if ('subagent_max_per_parent' in update) app.subagents.onMaxPerParentChanged();
    // the drafts too (T-148): every board learns it at once; off — the server forgets the drafts it holds
    if ('draft_sync' in update) app.setDraftSync(settings.draft_sync);
    if ('updates_enabled' in update || 'update_source' in update) app.update.settingsChanged();
    if ('auto_restart' in update) app.syncAutoRestart(true);
    // the main agent, launch rules or header limits (T-241, T-261): the board's main gauge and «Лимиты других моделей» follow at once
    if ('chat_agent' in update || 'limits_dynamic' in update || 'limits_agent' in update || LAUNCH_AGENT_SETTINGS.some((k) => k in update)) app.helpers.mainAgentChanged();
    // Discord Rich Presence & work tracker settings apply live without restart (T-316)
    if (
      'discord_presence' in update ||
      'discord_app_id' in update ||
      'discord_project_whitelist' in update ||
      'discord_games_extra' in update ||
      'discord_games_ignore' in update
    )
      app.presence.poke();
    // Built-in skills sync across Claude Code, Codex and Antigravity for new sessions (T-351)
    if ('disabled_skills' in update) app.syncBuiltinSkills(settings);
    noteBoard();
    const resp = boardSettings(app, settings);
    // Live settings sync across connected PC, MacBook and phone boards (T-364)
    app.broadcast({ type: 'settings', settings: resp });
    sendJson(res, 200, resp);
    return;
  }

  // a message of Claude on the phone (T-201, `qed notify`): from this PC only — a device does not make the PC ring itself
  if (p === ROUTES.notify) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const body = asObject(await readJson(req, NOTIFY_BODY_BYTES));
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw new HttpError(400, { error: 'текст сообщения пуст' });
    if (text.length > NOTIFY_TEXT_MAX) throw new HttpError(400, { error: `сообщение длиннее ${NOTIFY_TEXT_MAX} знаков → сократи его: телефон показывает первые ~200` });
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
    sendJson(res, 200, (await app.claudeMessage({ text, session: str(body.session), repo: str(body.repo) })) satisfies NotifyResponse);
    return;
  }

  // «Разрешить» of the commands of the open project's config.yaml (T-185): only what the board showed and still is there
  if (p === ROUTES.trust && method === 'POST') {
    sendJson(res, 200, app.allowCommands((await readJson(req)) as TrustRequest) satisfies TrustResponse);
    return;
  }

  // no repo needed: the model profiles are the person's, one set for every project (~/.qed/settings.json, T-081)
  if (p === ROUTES.profiles && method === 'GET') {
    sendJson(res, 200, profilesResponse(app.settingsFile));
    return;
  }
  m = matchPath(p, `${ROUTES.profiles}/:id`);
  if ((p === ROUTES.profiles && method === 'POST') || (m && (method === 'PUT' || method === 'DELETE'))) {
    const id = m?.id ?? '';
    if (m && !PROFILE_ID_RE.test(id)) throw new HttpError(404, { error: 'профиля нет — его удалили, обнови окно настроек' });
    const save =
      method === 'DELETE'
        ? null
        : parseProfileSave(await readJson(req), app.models.known(), app.providers.list().providers, {
            codexModels: app.codexModels.known(),
            agyModels: app.agyModels.known(),
            serviceOf: (sid) => serviceById(sid),
          });
    if (typeof save === 'string') throw new HttpError(400, { error: `профиль: ${save}` });
    try {
      if (!save) app.log(`профиль «${deleteProfile(id, app.settingsFile).name}» удалён`);
      else if (m) app.log(`профиль «${updateProfile(id, save, app.settingsFile).name}» изменён: модель ${save.model}`);
      else app.log(`профиль «${createProfile(save, app.settingsFile).name}» добавлен: модель ${save.model}`);
    } catch (e) {
      if (e instanceof ProfileRefusal) throw new HttpError(e.status, { error: e.message });
      throw new HttpError(500, { error: `профиль не сохранён: ${(e as Error).message}` });
    }
    sendJson(res, 200, profilesResponse(app.settingsFile));
    return;
  }

  // the agent roles (T-293): the person's, one set for every project (~/.qed/settings.json `roles`); the rules and the
  // journal are matched before `/api/roles/:id`
  if (p === ROUTES.roleRules && method === 'POST') {
    const body = parseRoleRulesRequest(JSON.stringify(await readJson(req)));
    if (typeof body === 'string') throw new HttpError(400, { error: `условия роли: ${body}` });
    sendJson(res, 200, (await app.roleRules(body)) satisfies RoleRulesResponse);
    return;
  }
  if (p === ROUTES.roleLog && method === 'GET') {
    const file = roleLogNextTo(app.settingsFile);
    sendJson(res, 200, { entries: readRoleCalls(file), file } satisfies RoleLogResponse);
    return;
  }
  if (p === ROUTES.roles && method === 'GET') {
    sendJson(res, 200, rolesResponse(app.settingsFile));
    return;
  }
  m = matchPath(p, `${ROUTES.roles}/:id`);
  if ((p === ROUTES.roles && method === 'POST') || (m && (method === 'PUT' || method === 'DELETE'))) {
    const id = m?.id ?? '';
    if (m && !PROFILE_ID_RE.test(id)) throw new HttpError(404, { error: 'роли нет — её удалили, обнови окно настроек' });
    const save = method === 'DELETE' ? null : parseRoleSave(await readJson(req), { profiles: readProfiles(app.settingsFile), providers: app.providers.list().providers });
    if (typeof save === 'string') throw new HttpError(400, { error: `роль: ${save}` });
    try {
      if (!save) {
        const gone = deleteRole(id, app.settingsFile);
        app.log(gone.reset ? `роль «${gone.role.name}» возвращена как была` : `роль «${gone.role.name}» удалена`);
      } else if (m) app.log(`роль «${updateRole(id, save, app.settingsFile).name}» изменена: ${save.enabled ? 'включена' : 'выключена'}`);
      else app.log(`роль «${createRole(save, app.settingsFile).name}» добавлена`);
    } catch (e) {
      if (e instanceof RoleRefusal) throw new HttpError(e.status, { error: e.message });
      throw new HttpError(500, { error: `роль не сохранена: ${(e as Error).message}` });
    }
    sendJson(res, 200, rolesResponse(app.settingsFile));
    return;
  }

  // no repo needed: the list belongs to Claude Code; the first read waits for it (~1 s), later ones get the kept list
  if (p === ROUTES.models && method === 'GET') {
    sendJson(res, 200, await app.models.get());
    return;
  }
  // the models of Codex (T-229): its app-server's `model/list`, kept as Claude Code's
  if (p === ROUTES.agyModels && method === 'GET') {
    sendJson(res, 200, await app.agyModelList());
    return;
  }
  if (p === ROUTES.codexModels && method === 'GET') {
    sendJson(res, 200, await app.codexModelList());
    return;
  }

  if (p === ROUTES.repoPick) {
    if (device) throw pcOnly();
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    sendJson(res, 200, await app.pickRepo());
    return;
  }

  // the board on the PC: who asks, and the access from other devices (a device got its own answers above)
  if (!device && p === ROUTES.me) {
    if (method === 'DELETE') throw new HttpError(400, { error: DEVICE_ONLY_ERROR, code: 'device-only' } satisfies ErrorResponse);
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    sendJson(res, 200, { where: 'pc', remote_url: app.remote?.remoteUrl() ?? null } satisfies MeResponse);
    return;
  }
  if (p === ROUTES.remote || p.startsWith(`${ROUTES.remote}/`)) {
    if (device) throw pcOnly();
    await remoteRoute(app, req, res, p, method);
    return;
  }
  // the mini-agents of the devices (T-314, `qed device`): from this PC only
  if (p === ROUTES.deviceJobs || p.startsWith(`${ROUTES.deviceJobs}/`) || p === ROUTES.deviceAgents) {
    if (device) throw pcOnly();
    const remote = app.remote;
    if (!remote) throw new HttpError(409, { error: 'доступ с других устройств на этом сервере не включён → настрой его: Настройки → Устройства' });
    if (p === ROUTES.deviceAgents) {
      if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
      const session = url.searchParams.get('session');
      sendJson(res, 200, { devices: remote.agentDevices(), here: session ? (app.sessionHere(session)?.device ?? null) : null } satisfies DeviceAgentsResponse);
      return;
    }
    if (p === ROUTES.deviceJobs) {
      if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
      const body = await readJson(req, 4 * 1024 * 1024);
      const session = body && typeof body === 'object' && typeof (body as { session?: unknown }).session === 'string' ? (body as { session: string }).session : null;
      sendJson(res, 200, remote.submitJob(body, session ? app.sessionHere(session) : null) satisfies DeviceJobStatus);
      return;
    }
    const mj = matchPath(p, `${ROUTES.deviceJobs}/:id`);
    if (mj) {
      if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
      sendJson(res, 200, (await remote.jobStatus(mj.id, url.searchParams.get('wait') === '1')) satisfies DeviceJobStatus);
      return;
    }
    throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
  }
  // where the last message of a session came from (T-314): `qed hook user-prompt-submit` tells the session
  {
    const mo = matchPath(p, `${ROUTES.sessions}/:id/origin`);
    if (mo) {
      if (device) throw pcOnly();
      if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
      const o = app.sessionOrigin(mo.id, true);
      const info = o?.device ? (app.remote?.devices.get(o.device) ?? null) : null;
      const body: SessionOriginResponse = {
        device: info ? { id: info.id, name: info.name, os: info.agent?.os ?? '', agent: !info.agent ? 'none' : info.agent.online ? 'online' : 'offline' } : null,
        tell: !!o?.tell && (!o.device || !!info),
      };
      sendJson(res, 200, body);
      return;
    }
  }
  if (p === ROUTES.repos && method === 'GET') {
    sendJson(res, 200, { recent: usableRecent(app.recentFile), current: app.root } satisfies RecentReposResponse);
    return;
  }
  if (p === ROUTES.repos && method === 'POST') {
    const body = asObject(await readJson(req)) as Partial<OpenRepoRequest>;
    if (typeof body.path !== 'string' || !body.path.trim()) throw new HttpError(400, { error: 'не указан путь к папке' });
    await app.openRepo(body.path.trim(), { init: body.init === true });
    noteBoard();
    // the full state reaches every client over WS (setRepo broadcasts); the HTTP answer is the recent list
    sendJson(res, 200, { recent: usableRecent(app.recentFile), current: app.root } satisfies RecentReposResponse);
    return;
  }
  // no repo needed: the pinned projects and own names are one set for every board (~/.qed/projects.json, T-076)
  if (p === ROUTES.projects && method === 'GET') {
    sendJson(res, 200, app.projects.get() satisfies ProjectPrefs);
    return;
  }
  if (p === ROUTES.projects && method === 'PATCH') {
    const update = parseProjectsUpdate(await readJson(req));
    if (typeof update === 'string') throw new HttpError(400, { error: `проекты: ${update}` });
    let prefs: ProjectPrefs;
    try {
      prefs = app.updateProjects(update);
    } catch (e) {
      throw new HttpError(500, { error: `проекты не сохранены: ${(e as Error).message}` });
    }
    sendJson(res, 200, prefs);
    return;
  }
  // no repo needed: manual session order is one set for every board (~/.qed/session-order.json, T-324)
  if (p === ROUTES.sessionOrder && method === 'GET') {
    sendJson(res, 200, app.sessionOrder.get() satisfies SessionOrder);
    return;
  }
  if (p === ROUTES.sessionOrder && method === 'PATCH') {
    const update = parseSessionOrderUpdate(await readJson(req));
    if (typeof update === 'string') throw new HttpError(400, { error: `порядок сессий: ${update}` });
    let order: SessionOrder;
    try {
      order = app.updateSessionOrder(update);
    } catch (e) {
      throw new HttpError(500, { error: `порядок сессий не сохранён: ${(e as Error).message}` });
    }
    sendJson(res, 200, order);
    return;
  }

  if (isApi) {
    throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
  }

  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, { error: 'только GET' });
  await serveStatic(opts.staticDir, req, p, res, opts.log, device !== null);
}

function boardSettings(app: App, settings: BoardSettings = readSettings(app.settingsFile)): SettingsResponse {
  return {
    ...settingsResponse(settings, app.config.ai, process.env, {
      qedHomeDir: path.dirname(app.settingsFile),
      projectsFile: app.projects.file,
      recentFile: app.recentFile,
    }),
    session_agents: AGENT_KINDS.filter((a) => app.agents.available(a)),
  };
}

/**
 * Distinguishes live human browser/PWA requests from local CLI subprocess calls (`qed new`, `qed open`, `qed review`,
 * `qed hook`), which send neither `Origin` nor `Sec-Fetch-Site` over loopback (T-316).
 */
function isHumanBoardRequest(req: http.IncomingMessage, isDevice: boolean): boolean {
  if (isDevice) return true;
  return typeof req.headers.origin === 'string' || typeof req.headers['sec-fetch-site'] === 'string';
}

// ---------- access from other devices (T-034) ----------------------------------------------------

function pcOnly(): HttpError {
  return new HttpError(403, { error: PC_ONLY_ERROR, code: 'pc-only' } satisfies ErrorResponse);
}

/** Routes only the board on the PC may call. */
function pcOnlyRoute(p: string): boolean {
  return (
    p === ROUTES.shutdown ||
    p === ROUTES.repoPick ||
    p === ROUTES.notify ||
    p === ROUTES.subagents ||
    p.startsWith(`${ROUTES.subagents}/`) ||
    p === ROUTES.peer ||
    p.startsWith(`${ROUTES.peer}/`) ||
    isHookRoute(p) ||
    p === ROUTES.remote ||
    p.startsWith(`${ROUTES.remote}/`) ||
    p === ROUTES.deviceJobs ||
    p.startsWith(`${ROUTES.deviceJobs}/`) ||
    p === ROUTES.deviceAgents ||
    /^\/api\/sessions\/[^/]+\/origin$/.test(p)
  );
}

/** Routes that change program settings or start an update: allowed on a device only with the «Настройки» right (T-341). */
function settingsRoute(p: string, method: string): boolean {
  if (p === ROUTES.voiceLocal || p === ROUTES.voiceArchive) return true; // catalog & voice archive path/clear require «Настройки»
  if (method === 'GET' || method === 'HEAD') return false;
  return (
    p === ROUTES.settings ||
    p === ROUTES.update ||
    isAccountsPath(p) ||
    isHelpersPath(p) ||
    isProvidersPath(p) ||
    (isVoicePath(p) &&
      p !== ROUTES.voiceTranscribe &&
      p !== ROUTES.voiceLocalTranscribe &&
      p !== ROUTES.voiceLocalCancel &&
      p !== ROUTES.voiceChunkEvent &&
      p !== ROUTES.voiceArchiveSave) ||
    p === ROUTES.roles ||
    p.startsWith(`${ROUTES.roles}/`) ||
    p === ROUTES.profiles ||
    p.startsWith(`${ROUTES.profiles}/`)
  );
}

/** What Claude Code and `qed hook` post: `/hook` and every route under it (`/hook/agents`, `/hook/display`, `/hook/ask`). */
function isHookRoute(p: string): boolean {
  return p === ROUTES.hook || p.startsWith(`${ROUTES.hook}/`);
}

/** The board's terminal a chat hook names (CHAT_SESSION_HEADER = env QED_SESSION of its pty); undefined — none or odd. */
function chatSessionHeader(req: http.IncomingMessage): string | undefined {
  const v = req.headers[CHAT_SESSION_HEADER];
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v.trim()) ? v.trim() : undefined;
}

/**
 * `POST /hook/ask`: a question or the plan waits for a board's answer — hours, if the person is away. The status line
 * goes at once and a space every ASK_KEEPALIVE_MS (whitespace before the JSON: Claude Code trims the body), so no idle
 * timer on the way cuts the wait; Node's own limits end with the request's last byte (requestTimeout, headersTimeout)
 * and keepAliveTimeout counts only between requests. Claude Code dropping the request (Esc in the terminal) takes the
 * ask off the chat; nothing held (another tool, no chat) → `{}` at once.
 */
function holdAsk(app: App, req: http.IncomingMessage, res: http.ServerResponse, body: unknown): void {
  let done = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const respond = (answer: HookAnswer): void => {
    if (done) return;
    done = true;
    if (keepalive) clearInterval(keepalive);
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) res.end(JSON.stringify(answer));
    else sendJson(res, 200, answer);
  };
  const ask = app.chatAsk(chatSessionHeader(req), body, respond);
  if (!ask) {
    respond(LET_GO);
    return;
  }
  if (done) return;
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.flushHeaders();
  keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(' ');
  }, ASK_KEEPALIVE_MS);
  keepalive.unref?.();
  res.on('close', () => {
    if (keepalive) clearInterval(keepalive);
    if (done) return;
    done = true;
    app.chatDropAsk(ask);
  });
}

/**
 * `POST /hook/gate` (T-101): awake — `{}` at once; asleep at the limit — held like a question (whitespace every
 * ASK_KEEPALIVE_MS, Claude Code trims it before the JSON) until they wake. The input is never read: every call is held
 * alike and the header names the terminal, so a Write of megabytes costs nothing here.
 */
function holdGate(app: App, req: http.IncomingMessage, res: http.ServerResponse): void {
  req.resume();
  let done = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const respond = (): void => {
    if (done) return;
    done = true;
    if (keepalive) clearInterval(keepalive);
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) res.end('{}');
    else sendJson(res, 200, {});
  };
  const hold = app.sleepHold(chatSessionHeader(req), respond);
  if (!hold) {
    respond();
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.flushHeaders();
  keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(' ');
  }, ASK_KEEPALIVE_MS);
  keepalive.unref?.();
  res.on('close', () => {
    if (keepalive) clearInterval(keepalive);
    if (done) return;
    done = true;
    if (hold.drop) hold.drop();
    else app.sleep.drop(hold);
  });
}

/** Routes of other devices: on the PC they mean nothing (`/api/ping` there is simply unknown). */
function deviceOnlyRoute(p: string): boolean {
  return p === ROUTES.push || p === '/api/pair' || p.startsWith('/api/pair/') || p === ROUTES.meAgent || p.startsWith(`${ROUTES.meAgent}/`) || p.startsWith('/api/agent/');
}

const LOCAL_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The Host of a request to the board on the PC names this machine (any port: the vite dev server forwards with its
 * own). No Host at all — a tool that is not a browser (an HTTP/1.0 client): passes, a browser always sends one.
 */
export function localHostAllowed(host: string | undefined): boolean {
  if (host === undefined) return true;
  const m = /^(\[[^\]]*\]|[^:]+)(?::\d{1,5})?$/.exec(host.trim().toLowerCase());
  return !!m && LOCAL_NAMES.has(m[1]);
}

/** `/api/pair/status?request=…` → `/api/pair/status`: what the journal may keep of a device's request. */
function pathOnly(url: string | undefined): string {
  const u = url ?? '/';
  const q = u.indexOf('?');
  return q < 0 ? u : u.slice(0, q);
}

/**
 * The device listener in front of the common routes. true — answered here; false — a paired device asks a route of
 * the board, the common routes answer it (`deviceAuthed` marks the answer).
 */
async function deviceRoutes(dev: DeviceHttp, req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string, isApi: boolean): Promise<boolean> {
  const p = url.pathname;
  if (!dev.hostAllowed(req.headers.host)) throw new HttpError(421, { error: 'запрос пришёл не на адрес доски' });
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== dev.origin) throw new HttpError(403, { error: `запрос с чужой страницы отклонён (Origin ${String(origin)})` });
  // the static UI opens without login: it shows the pairing screen itself
  if (!isApi) return false;
  if (pcOnlyRoute(p)) throw pcOnly();

  if (p === ROUTES.ping) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const n = url.searchParams.get('n') ?? '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) throw new HttpError(400, { error: 'проверка связи: n — до 64 латинских букв и цифр' });
    sendJson(res, 200, { app: 'qed', n } satisfies PingResponse);
    return true;
  }
  if (p === ROUTES.pairClaim) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    sendJson(res, 200, dev.claim(await readJson(req, CLAIM_BODY_BYTES)));
    return true;
  }
  if (p === ROUTES.pairStatus) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const r = dev.pairStatus(url.searchParams.get('request'));
    if (r.setCookie) res.setHeader('Set-Cookie', r.setCookie);
    sendJson(res, 200, r.body);
    return true;
  }
  // the mini-agent (T-314): its own key, never the cookie of the device's board
  if (p.startsWith('/api/agent/')) {
    await agentRoutes(dev, req, res, url, method);
    return true;
  }

  let auth = dev.authenticate(req.headers.cookie);
  if (!auth && (method === 'GET' || method === 'HEAD')) {
    const fileMatch = matchPath(p, `${ROUTES.sessions}/:id/file`);
    const ticket = fileMatch ? url.searchParams.get('ticket') : null;
    if (fileMatch && ticket && dev.authenticateFileTicket) {
      auth = dev.authenticateFileTicket(ticket, fileMatch.id, url.searchParams.get('path') ?? '', url.searchParams.get('item') || undefined);
      if (auth) deviceViaTicket.add(res);
    }
  }
  if (!auth) throw new HttpError(401, { error: UNPAIRED_ERROR, code: 'unpaired' } satisfies ErrorResponse);
  deviceAuthed.set(res, auth);
  // Device cookies grant board access; changing program settings and starting updates require the «Настройки» right (T-341).
  if (settingsRoute(p, method) && dev.canSettings?.(auth) !== true) throw pcOnly();

  if (p === ROUTES.me) {
    if (method === 'GET') {
      const r = dev.me(auth);
      if (r.setCookie) res.setHeader('Set-Cookie', r.setCookie);
      sendJson(res, 200, r.body);
      return true;
    }
    if (method === 'DELETE') {
      res.setHeader('Set-Cookie', dev.unpair(auth));
      res.writeHead(204);
      res.end();
      return true;
    }
    throw new HttpError(405, { error: 'только GET или DELETE' });
  }
  // the device's own mini-agent (T-314): «Настроить агента», «Проверить связь», «Убрать агента» on the device itself
  if (p === ROUTES.meAgent || p === `${ROUTES.meAgent}/check`) {
    if (!dev.meAgentSetup || !dev.meAgentCheck || !dev.meAgentRemove) throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
    if (p === `${ROUTES.meAgent}/check`) {
      if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
      sendJson(res, 200, (await dev.meAgentCheck(auth)) satisfies AgentCheckResponse);
      return true;
    }
    if (method === 'POST') {
      sendJson(res, 200, dev.meAgentSetup(auth, await readJson(req, 4096)) satisfies AgentSetupResponse);
      return true;
    }
    if (method === 'DELETE') {
      dev.meAgentRemove(auth);
      res.writeHead(204);
      res.end();
      return true;
    }
    throw new HttpError(405, { error: 'только POST или DELETE' });
  }
  if (p === ROUTES.push) {
    if (method === 'GET') {
      sendJson(res, 200, dev.pushKey());
      return true;
    }
    if (method === 'PUT' || method === 'DELETE') {
      dev.setPush(auth, method === 'PUT' ? await readJson(req, PUSH_BODY_BYTES) : null);
      res.writeHead(204);
      res.end();
      return true;
    }
    throw new HttpError(405, { error: 'только GET, PUT или DELETE' });
  }
  return false;
}

/** What a line of install says when its token works no more: a script of the shell that asked (PowerShell or sh). */
const STALE_INSTALL = 'строка установки мини-агента устарела или уже использована → возьми новую на доске: Настройки → Устройства → «Настроить агента»';

/** A GET of the install's address (a link preview, a browser): the line is not spent, the person is told how to run it. */
const OPENED_INSTALL = 'адрес установки мини-агента не открывают отдельно → запусти строку установки целиком: на Mac — в Терминале, на Windows — в Win+R (строка ещё действует)';

/** An install that only says why it cannot install: in PowerShell or in bash (by who asked); `why` — one line. */
function installRefusal(powershell: boolean, why: string): string {
  const text = oneLine(why);
  if (powershell) return `Write-Host 'QED: ${text.replace(/'/g, "''")}'\r\n`;
  return `#!/bin/bash\necho 'QED: ${text.replace(/'/g, "'\\''")}' >&2\nexit 1\n`;
}

/** base64url of the agent's query (its computer's name); '' — anything else. */
function fromB64url(v: string | null): string {
  if (!v || v.length > 512 || !/^[A-Za-z0-9_-]+$/.test(v)) return '';
  return Buffer.from(v, 'base64url').toString('utf8');
}

/**
 * `/api/agent/*` of the device listener (T-314): the install by its token (no login), the rest by the agent's key.
 * A key the devices' file does not know — 401 `agent-revoked` (the agent removes itself); the file held a moment — 503.
 */
async function agentRoutes(dev: DeviceHttp, req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string): Promise<void> {
  const agent = dev.agent;
  const p = url.pathname;
  if (!agent) throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
  if (p === ROUTES.agentInstall) {
    const ps = /PowerShell/i.test(String(req.headers['user-agent'] ?? ''));
    req.resume();
    if (method === 'GET') {
      sendText(res, 200, installRefusal(ps, OPENED_INSTALL));
      return;
    }
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const r = agent.install(url.searchParams.get('t'));
    sendText(res, 200, !r ? installRefusal(ps, STALE_INSTALL) : 'error' in r ? installRefusal(ps, r.error) : r.script);
    return;
  }
  const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  const who = agent.authenticate(authorization);
  if (who === 'revoked' || who === 'replaced') {
    req.resume();
    sendText(res, 401, `agent-${who}\n`);
    return;
  }
  if (who === 'busy') {
    req.resume();
    sendText(res, 503, 'busy\n');
    return;
  }
  if (p === ROUTES.agentPoll) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const q = url.searchParams;
    const hello = { os: (q.get('os') ?? '').slice(0, 32), host: fromB64url(q.get('host')), version: Number(q.get('v')) || 0 };
    await new Promise<void>((resolve) => {
      let done = false;
      const answer = (a: AgentPollAnswer): boolean => {
        if (done) return false;
        done = true;
        resolve();
        if (res.destroyed || res.writableEnded) return false;
        if (a.status === 200) sendText(res, 200, a.text);
        else if (a.status === 401) sendText(res, 401, 'agent-revoked\n');
        else if (a.status === 409) sendText(res, 409, 'agent-duplicate\n');
        else if (a.status === 503) sendText(res, 503, 'busy\n');
        else {
          res.writeHead(204);
          res.end();
        }
        return true;
      };
      const poll = agent.poll(who, authorization ?? '', hello, answer);
      res.on('close', () => {
        if (done) return;
        done = true;
        poll.cancel();
        resolve();
      });
    });
    return;
  }
  if (p === ROUTES.agentScript) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const script = agent.script(url.searchParams.get('os') ?? '');
    if (script === null) throw new HttpError(404, { error: 'для этой системы мини-агента нет' });
    sendText(res, 200, script);
    return;
  }
  const m = /^\/api\/agent\/jobs\/([A-Za-z0-9_-]{1,64})\/(?:files\/(\d{1,6})|(result)|(alive))$/.exec(p);
  if (m && m[2] !== undefined) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    const f = agent.fileOf(who, m[1], Number(m[2]));
    const st = fileStat(f.path);
    if (!st || st.size !== f.size) throw new HttpError(409, { error: 'файл на ПК изменился или пропал, пока шла передача' });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', st.size);
    if (res.destroyed) return;
    if (!st.size) {
      res.end();
      return;
    }
    await new Promise<void>((resolve) => {
      // The agent may POST its result on this socket the instant it gets Content-Length bytes. End with
      // that byte: while waiting for a separate EOF read, finish() could abort the socket of that POST.
      const stream = fs.createReadStream(f.path, { end: st.size - 1 });
      // the device revoked, its agent removed or the job over meanwhile: the file is cut at once
      const over = agent.transfer(who, m[1], () => res.destroy());
      stream.on('error', () => {
        over();
        res.destroy();
        resolve();
      });
      res.on('close', () => {
        over();
        stream.destroy();
        resolve();
      });
      stream.pipe(res);
    });
    return;
  }
  if (m && m[4] !== undefined) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    req.resume();
    if (agent.alive(who, m[1])) {
      res.writeHead(204);
      res.end();
    } else sendText(res, 410, 'job-ended\n');
    return;
  }
  if (m && m[3] !== undefined) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    agent.result(who, m[1], await readBytes(req, AGENT_RESULT_MAX, 'ответ мини-агента слишком большой'));
    res.writeHead(204);
    res.end();
    return;
  }
  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}

/** `/api/remote*` of the board on the PC: the theme «Устройства». */
async function remoteRoute(app: App, req: http.IncomingMessage, res: http.ServerResponse, p: string, method: string): Promise<void> {
  const remote = app.remote;
  if (!remote) throw new HttpError(404, { error: 'доступ с других устройств на этом сервере не включён' });
  const answer = (status: RemoteStatus) => sendJson(res, 200, status);
  if (p === ROUTES.remote) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    // `qed remote vps` may have just written the setup: picked up without waiting for the next look at the file
    remote.refreshConfig();
    answer(remote.status());
    return;
  }
  if (p === ROUTES.remoteDnsKey) {
    if (method === 'PUT') {
      const body = asObject(await readJson(req, 4096)) as Partial<Record<keyof DnsKeyRequest, unknown>>;
      const provider = body.provider;
      if (!DNS_PROVIDERS.includes(provider as DnsProviderId)) {
        throw new HttpError(400, { error: `такого регистратора QED не знает → выбери ${DNS_PROVIDERS.map((x) => DNS_PROVIDER_LABEL[x]).join(' или ')}` });
      }
      const p = provider as DnsProviderId;
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!DNS_KEY_RE.test(key)) throw new HttpError(400, { error: `ключ ${DNS_PROVIDER_LABEL[p]} не того вида → скопируй его целиком: ${DNS_KEY_SOURCE[p]}` });
      answer(await remote.setDnsKey(key, p));
      return;
    }
    if (method === 'DELETE') {
      answer(remote.forgetDnsKey());
      return;
    }
    throw new HttpError(405, { error: 'только PUT или DELETE' });
  }
  if (p === ROUTES.remoteCert) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    answer(remote.renewCert());
    return;
  }
  if (p === ROUTES.remoteCheck) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    answer(await remote.checkNow());
    return;
  }
  if (p === ROUTES.remoteDecide) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const body = asObject(await readJson(req, 4096)) as Partial<PairDecision>;
    if (typeof body.request !== 'string' || !body.request || typeof body.approve !== 'boolean')
      throw new HttpError(400, { error: 'решение по заявке: нужны request (строка) и approve (true или false)' });
    answer(remote.decide(body.request, body.approve));
    return;
  }
  if (p === ROUTES.remotePairing) {
    if (method === 'POST') {
      answer(remote.startPairing());
      return;
    }
    if (method === 'DELETE') {
      answer(remote.cancelPairing());
      return;
    }
    throw new HttpError(405, { error: 'только POST или DELETE' });
  }
  const m = matchPath(p, `${ROUTES.remoteDevices}/:id`);
  if (m) {
    if (method === 'PATCH') {
      answer(remote.permissions(m.id, await readJson(req, 4096)));
      return;
    }
    if (method !== 'DELETE') throw new HttpError(405, { error: 'только PATCH или DELETE' });
    answer(remote.revoke(m.id));
    return;
  }
  // the mini-agent of a device (T-314): its install line, the check of the connection, «Убрать агента»
  const ma = matchPath(p, `${ROUTES.remoteDevices}/:id/agent`);
  if (ma) {
    if (method === 'POST') {
      sendJson(res, 200, remote.agentSetup(ma.id, await readJson(req, 4096)) satisfies AgentSetupResponse);
      return;
    }
    if (method === 'DELETE') {
      answer(remote.agentRemove(ma.id));
      return;
    }
    throw new HttpError(405, { error: 'только POST или DELETE' });
  }
  const mc = matchPath(p, `${ROUTES.remoteDevices}/:id/agent/check`);
  if (mc) {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    sendJson(res, 200, (await remote.agentCheck(mc.id)) satisfies AgentCheckResponse);
    return;
  }
  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}

// ---------- helpers ----------------------------------------------------------------------------

const OTHER_LOCAL_HOSTS = new Set(['localhost', '[::1]']);

/**
 * `http://127.0.0.1:<port><url>` for a page asked by another name of this machine (`localhost:4242`, `[::1]:4242`):
 * the installed board is tied to one address (its manifest id), the redirect keeps every window on it. null — the
 * request already came to 127.0.0.1, or by a name that is not this machine's (a proxy, a domain) — left as is.
 */
export function canonicalLocation(host: string | undefined, url: string, port: number): string | null {
  if (!host) return null;
  const m = /^(\[[^\]]*\]|[^:]+)(?::\d+)?$/.exec(host.trim().toLowerCase());
  if (!m || !OTHER_LOCAL_HOSTS.has(m[1])) return null;
  return `http://127.0.0.1:${port}${url.startsWith('/') ? url : `/${url}`}`;
}

/** decodeURIComponent that answers 400 instead of a URIError → 500. */
function decodePath(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, { error: 'путь: битая percent-кодировка' });
  }
}

/** `/api/tasks/:id/images/:name` (T-094): the two parts still percent-encoded. */
const TASK_IMAGE_PATH_RE = /^\/api\/tasks\/([^/]+)\/images\/([^/]+)$/;

function matchPath(pathname: string, pattern: string): { id: string } | null {
  const pp = pattern.split('/');
  const parts = pathname.split('/');
  if (pp.length !== parts.length) return null;
  let id = '';
  for (let i = 0; i < pp.length; i++) {
    if (pp[i] === ':id') {
      id = decodePath(parts[i]);
      if (!id) return null;
    } else if (pp[i] !== parts[i]) return null;
  }
  return { id };
}

function asObject(v: unknown): Record<string, unknown> {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, { error: 'тело должно быть JSON-объектом' });
  return v as Record<string, unknown>;
}

/** The body as bytes, at most `limit` (a recording of the voice input, T-105; a file the board saves, T-309). */
export function readBytes(req: http.IncomingMessage, limit: number, tooBig = `запись больше ${Math.round(limit / (1024 * 1024))} МБ → запиши короче`): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > limit) {
        rejected = true;
        reject(new HttpError(413, { error: tooBig }));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!rejected) reject(new HttpError(400, { error: `запись не дошла: ${e.message}` }));
    });
  });
}

const GUARD_PREFIX_BYTES = 64 * 1024;

function extractJsonStringField(prefix: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(prefix);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * Reads `POST /hook/guard` body up to `limit` bytes (16 MB) for large Claude Code `Write` payloads.
 * If a payload exceeds `limit`, drains the rest without buffering it all and extracts key metadata
 * (`tool_name`, `cwd`, `file_path`, `notebook_path`, `path`) from the first 64 KB so path guarding still works.
 */
function readGuardBody(req: http.IncomingMessage, limit = GUARD_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const prefixChunks: Buffer[] = [];
    let size = 0;
    let prefixSize = 0;
    let overflow = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (prefixSize < GUARD_PREFIX_BYTES) {
        const take = Math.min(c.length, GUARD_PREFIX_BYTES - prefixSize);
        prefixChunks.push(c.subarray(0, take));
        prefixSize += take;
      }
      if (overflow) return;
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (overflow) {
        const prefix = Buffer.concat(prefixChunks).toString('utf8');
        const toolName = extractJsonStringField(prefix, 'tool_name');
        if (!toolName) {
          resolve({});
          return;
        }
        const toolInput: Record<string, string> = {};
        for (const k of ['file_path', 'notebook_path', 'path', 'command']) {
          const val = extractJsonStringField(prefix, k);
          if (val) toolInput[k] = val;
        }
        const cwd = extractJsonStringField(prefix, 'cwd');
        const sessionId = extractJsonStringField(prefix, 'session_id');
        const event = extractJsonStringField(prefix, 'hook_event_name');
        resolve({
          ...(event ? { hook_event_name: event } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(cwd ? { cwd } : {}),
          tool_name: toolName,
          tool_input: toolInput,
        });
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, { error: 'тело запроса не читается как JSON' }));
      }
    });
    req.on('error', (e) => reject(new HttpError(400, { error: `тело запроса не прочитано: ${e.message}` })));
  });
}

export function readJson(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > limit) {
        rejected = true;
        reject(new HttpError(413, { error: `тело запроса больше ${limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} МБ` : `${limit} байт`}` }));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (rejected) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, { error: 'тело запроса не читается как JSON' }));
      }
    });
    req.on('error', (e) => {
      if (!rejected) reject(new HttpError(400, { error: `тело запроса не прочитано: ${e.message}` }));
    });
  });
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(text);
}

/** A JSON answer worth compressing for a device; smaller ones go as they are. */
export const JSON_PACK_MIN_BYTES = 8 * 1024;
/** Brotli on the fly: a full state of ~1.9 MB → ~0.37 MB in ~12 ms of the thread pool (quality 9 of the files — ~10×). */
const JSON_BROTLI_QUALITY = 4;

/**
 * JSON of the device listener compressed by Accept-Encoding (T-208: a full state is ~1.9 MB of JSON — ~0.4 MB packed — and
 * the board of a phone asks it after every switch of project). The compression runs in the thread pool, not on the
 * event loop; a failed one — the JSON as it is.
 */
export async function sendPackedJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): Promise<void> {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  const enc = raw.length >= JSON_PACK_MIN_BYTES ? pickEncoding(req.headers['accept-encoding']) : null;
  let out = raw;
  if (enc) {
    res.setHeader('Vary', 'Accept-Encoding');
    const packed = await (enc === 'br'
      ? brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: JSON_BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      : gzipCompress(raw, { level: 6 })
    ).catch(() => null);
    if (packed) {
      res.setHeader('Content-Encoding', enc);
      out = packed;
    }
  }
  res.setHeader('Content-Length', out.length);
  res.end(out);
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(text);
}

function fileStat(file: string): fs.Stats | null {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st?.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** Strict regular file check (never follows symlinks): used for fallback hashed asset lookups. */
function regularFileStat(file: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return st?.isFile() && !st.isSymbolicLink() ? st : null;
  } catch {
    return null;
  }
}

// ---------- the static UI ----------------------------------------------------------------------

/** `assets/<name>-<hash>.<ext>` under the UI folder: vite names these by content, a name never gets other bytes. */
const HASHED_ASSET_RE = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;
/** Internal directory where `scripts/release.mjs` keeps replaced content-hashed chunks across UI swaps. */
export const PREV_ASSETS_DIR = '.prev-assets';
/** A hashed asset: the browser keeps it a year and does not even ask. */
export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
/** Text worth compressing (pictures and fonts are compressed already; a .ico is mostly bitmaps). */
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.svg', '.txt', '.webmanifest', '.ico']);
/** Smaller files go as they are: the gain would not pay for the headers. */
export const COMPRESS_MIN_BYTES = 1024;
/** Brotli 9: the bundle 927 → 231 KB in ~35 ms; 11 wins 19 KB more for a second of work. */
const BROTLI_QUALITY = 9;
/** Bigger files are streamed from disk as they are, never held in memory (dist/ui has none). */
const MEMORY_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The files held together at most; past it the memory starts anew. */
const MEMORY_MAX_BYTES = 32 * 1024 * 1024;

export type ContentEncoding = 'br' | 'gzip';

const ETAG_SUFFIX: Record<ContentEncoding, string> = { br: '.br', gzip: '.gz' };
const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress = promisify(zlib.gzip);

interface StaticFile {
  body: Buffer;
  /** read in one piece (the size did not change meanwhile); else these bytes go once: no ETag, `no-store`, not kept */
  whole: boolean;
  /** of the content: the ETag of the file as it is */
  hash: string;
  /** compressed copies, made on the first ask; null — compression does not pay */
  packed: Map<ContentEncoding, Promise<Buffer | null>>;
}

/** Files of the UI in memory by path: valid while size and mtime stay (a rebuilt dist/ui brings new ones). */
const memory = new Map<string, { stamp: string; size: number; file: Promise<StaticFile> }>();
let memoryBytes = 0;

/** Release backup `assets/` folders next to `dist/ui` (UI and full backups), newest first. */
function backupAssetDirs(rootAbs: string): string[] {
  const uiName = path.basename(rootAbs).toLowerCase();
  const distDir = path.dirname(rootAbs);
  const distName = path.basename(distDir).toLowerCase();
  if (uiName !== 'ui' || distName !== 'dist') return [];
  const pkgRoot = path.dirname(distDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pkgRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs: Array<{ dir: string; mtimeMs: number }> = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    let assetsDir: string | null = null;
    if (e.name.startsWith('dist.tmp-ui-old-')) assetsDir = path.join(pkgRoot, e.name, 'assets');
    else if (e.name.startsWith('dist.tmp-old-')) assetsDir = path.join(pkgRoot, e.name, 'ui', 'assets');
    if (!assetsDir) continue;
    try {
      const st = fs.lstatSync(path.join(pkgRoot, e.name));
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      dirs.push({ dir: assetsDir, mtimeMs: st.mtimeMs });
    } catch {
      /* backup pruned concurrently */
    }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dirs.map((d) => d.dir);
}

type HashedFallback = { kind: 'disk'; file: string; st: fs.Stats } | { kind: 'memory'; file: StaticFile };

/**
 * Resolves a missing content-hashed `assets/<name>-<hash>.<ext>` from (1) `<ui>/.prev-assets/`,
 * (2) recent release backups (`dist.tmp-ui-old-…` and `dist.tmp-old-…/ui`), or (3) this process's in-memory cache.
 * Never resolves non-hashed files such as `index.html`.
 */
async function resolveHashedFallback(rootAbs: string, primaryFile: string, relPosix: string): Promise<HashedFallback | null> {
  if (!HASHED_ASSET_RE.test(relPosix)) return null;
  const name = relPosix.slice('assets/'.length);
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return null;

  const prevDir = path.join(rootAbs, PREV_ASSETS_DIR);
  const prevFile = path.resolve(prevDir, name);
  if (prevFile.startsWith(prevDir + path.sep)) {
    const st = regularFileStat(prevFile);
    if (st) return { kind: 'disk', file: prevFile, st };
  }

  for (const assetsDir of backupAssetDirs(rootAbs)) {
    const candidate = path.resolve(assetsDir, name);
    if (!candidate.startsWith(assetsDir + path.sep)) continue;
    const st = regularFileStat(candidate);
    if (st) return { kind: 'disk', file: candidate, st };
  }

  const held = memory.get(primaryFile);
  if (held) {
    try {
      const f = await held.file;
      if (f.whole) return { kind: 'memory', file: f };
    } catch {
      /* failed read is never served */
    }
  }
  return null;
}

async function serveStatic(dir: string | null, req: http.IncomingMessage, pathname: string, res: http.ServerResponse, log: (line: string) => void, compress: boolean): Promise<void> {
  if (!dir) {
    if (pathname === '/' || pathname === '/index.html') sendText(res, 200, NO_UI_HINT);
    else sendText(res, 404, 'не найдено\n');
    return;
  }
  const rootAbs = path.resolve(dir);
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, 'путь: битая percent-кодировка\n');
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(rootAbs, `.${rel}`);
  const inside = file === rootAbs || file.startsWith(rootAbs + path.sep);
  const relPosix = inside ? path.relative(rootAbs, file).split(path.sep).join('/') : '';
  // Never expose the internal `.prev-assets` store directly over HTTP (its manifest is internal).
  if (inside && relPosix.split('/').includes(PREV_ASSETS_DIR)) {
    sendText(res, 404, 'не найдено\n');
    return;
  }
  const hashed = inside && HASHED_ASSET_RE.test(relPosix);
  const index = path.join(rootAbs, 'index.html');
  const st = inside ? fileStat(file) : null;
  if (st) {
    const fallback = hashed ? () => resolveHashedFallback(rootAbs, file, relPosix) : undefined;
    await sendFile(req, res, file, st, hashed, log, compress, fallback);
    return;
  }
  if (hashed) {
    const fb = await resolveHashedFallback(rootAbs, file, relPosix);
    if (fb?.kind === 'disk') {
      await sendFile(req, res, fb.file, fb.st, true, log, compress);
      return;
    }
    if (fb?.kind === 'memory') {
      await sendStaticFile(req, res, fb.file, path.extname(file).toLowerCase(), true, compress);
      return;
    }
    sendText(res, 404, 'не найдено\n');
    return;
  }
  if (!fs.existsSync(index)) {
    if (pathname === '/' || pathname === '/index.html') sendText(res, 200, NO_UI_HINT);
    else sendText(res, 404, 'не найдено\n');
    return;
  }
  // SPA fallback for navigations; assets that are missing stay 404
  const indexSt = path.extname(rel) ? null : fileStat(index);
  if (indexSt) await sendFile(req, res, index, indexSt, false, log, compress);
  else sendText(res, 404, 'не найдено\n');
}

/**
 * A file of the UI from memory, with its length and ETag: 304 when the browser has this content; compressed when the
 * listener compresses and the browser takes it. A read error (`npm run build` rewriting dist/ui under us →
 * EBUSY/ENOENT) answers 404/500 — never an uncaught error.
 */
async function sendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  st: fs.Stats,
  hashed: boolean,
  log: (line: string) => void,
  compress: boolean,
  onMissing?: () => Promise<HashedFallback | null>,
): Promise<void> {
  const ext = path.extname(file).toLowerCase();
  if (st.size > MEMORY_FILE_MAX_BYTES) {
    streamFile(res, file, ext, log);
    return;
  }
  let f: StaticFile;
  try {
    f = await readStatic(file, st);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' && onMissing) {
      const fb = await onMissing();
      if (fb?.kind === 'disk') {
        await sendFile(req, res, fb.file, fb.st, true, log, compress);
        return;
      }
      if (fb?.kind === 'memory') {
        await sendStaticFile(req, res, fb.file, ext, true, compress);
        return;
      }
    }
    log(`файл интерфейса ${file}: ${err.message}`);
    sendText(res, err.code === 'ENOENT' ? 404 : 500, `ошибка чтения файла: ${err.message}\n`);
    return;
  }
  await sendStaticFile(req, res, f, ext, hashed, compress);
}

async function sendStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  f: StaticFile,
  ext: string,
  hashed: boolean,
  compress: boolean,
): Promise<void> {
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  if (!f.whole) {
    res.setHeader('Cache-Control', 'no-store');
    sendBody(res, f.body);
    return;
  }
  res.setHeader('Cache-Control', hashed ? IMMUTABLE_CACHE : 'no-cache');
  let body = f.body;
  let enc: ContentEncoding | null = null;
  if (compress && COMPRESSIBLE.has(ext) && f.body.length >= COMPRESS_MIN_BYTES) {
    // the answer depends on Accept-Encoding: a cache on the way keeps the copies apart
    res.setHeader('Vary', 'Accept-Encoding');
    const want = pickEncoding(req.headers['accept-encoding']);
    const packed = want ? await packedCopy(f, want) : null;
    if (want && packed) {
      body = packed;
      enc = want;
    }
  }
  res.setHeader('ETag', `"${f.hash}${enc ? ETAG_SUFFIX[enc] : ''}"`);
  if (etagMatches(req.headers['if-none-match'], f.hash)) {
    res.statusCode = 304;
    res.removeHeader('Content-Type');
    res.end();
    return;
  }
  if (enc) res.setHeader('Content-Encoding', enc);
  sendBody(res, body);
}

function sendBody(res: http.ServerResponse, body: Buffer): void {
  res.statusCode = 200;
  res.setHeader('Content-Length', body.length);
  res.end(body); // HEAD: Node sends the headers only
}

/** The file as it is on disk now: from memory while its size and mtime stay; reads of one file at a time are shared. */
function readStatic(file: string, st: fs.Stats): Promise<StaticFile> {
  const stamp = `${st.size}:${st.mtimeMs}`;
  const held = memory.get(file);
  if (held && held.stamp === stamp) return held.file;
  if (held) {
    memory.delete(file);
    memoryBytes -= held.size;
  }
  const read = fs.promises.readFile(file).then(
    (body): StaticFile => ({ body, whole: body.length === st.size, hash: crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27), packed: new Map() }),
  );
  const forget = (): void => {
    const now = memory.get(file);
    if (now?.file !== read) return;
    memory.delete(file);
    memoryBytes -= now.size;
  };
  read.then((f) => (f.whole ? undefined : forget()), forget);
  if (memoryBytes + st.size > MEMORY_MAX_BYTES) {
    memory.clear();
    memoryBytes = 0;
  }
  memory.set(file, { stamp, size: st.size, file: read });
  memoryBytes += st.size;
  return read;
}

/** The compressed copy, made once per file in the thread pool; null — it would not be smaller by a tenth, or it failed. */
function packedCopy(f: StaticFile, enc: ContentEncoding): Promise<Buffer | null> {
  let p = f.packed.get(enc);
  if (!p) {
    const work =
      enc === 'br'
        ? brotliCompress(f.body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: f.body.length } })
        : gzipCompress(f.body, { level: 9 });
    p = work.then(
      (out) => (out.length < f.body.length * 0.9 ? out : null),
      () => null,
    );
    f.packed.set(enc, p);
  }
  return p;
}

/** The encoding the browser takes by its Accept-Encoding (q-values, `*`): brotli first, then gzip; null — as is. */
export function pickEncoding(accept: string | string[] | undefined): ContentEncoding | null {
  const header = Array.isArray(accept) ? accept.join(',') : accept;
  if (!header) return null;
  const weights = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(param);
      if (m) q = Number(m[1]);
    }
    weights.set(name, Number.isFinite(q) ? q : 0);
  }
  const takes = (name: string): boolean => (weights.get(name) ?? weights.get('*') ?? 0) > 0;
  if (takes('br')) return 'br';
  if (takes('gzip')) return 'gzip';
  return null;
}

/** If-None-Match names this content in any of its encodings: the copy the browser has is the same file. */
export function etagMatches(header: string | undefined, hash: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => {
    const tag = t.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
    return tag === hash || tag === `${hash}${ETAG_SUFFIX.br}` || tag === `${hash}${ETAG_SUFFIX.gzip}`;
  });
}

/**
 * A file too big for memory: streamed as it is. A read error answers 500 while the headers are still ours to send,
 * otherwise aborts the response — never an uncaught `error` on the stream.
 */
/**
 * A file of the chat (T-206, `GET /api/sessions/:id/file`): its kind's type (a sent file of no kind — a download of
 * `application/octet-stream`, T-221), `Range` honoured (206; past the end — 416),
 * `If-None-Match` of the same size and time — 304; inline or a download by its own name. A page and an svg get
 * `Content-Security-Policy: sandbox`: opened by itself, its scripts run in an origin of their own («null») — the board's
 * API refuses that Origin and its cookie is no help. The file read as a stream: a video of gigabytes costs no memory.
 */
async function sendChatFile(req: http.IncomingMessage, res: http.ServerResponse, f: ChatFile, download: boolean, head: boolean, log: (line: string) => void, noStore = false): Promise<void> {
  const type = servedType(f);
  if (!type) throw new HttpError(404, { error: 'этого файла в чате нет' });
  let big: fs.BigIntStats;
  try {
    big = await fs.promises.lstat(f.path, { bigint: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new HttpError(404, { error: 'файла уже нет на диске' });
    throw e;
  }
  if (big.isSymbolicLink() || !big.isFile()) throw new HttpError(404, { error: 'файла уже нет на диске' });
  const etag = fileEtag(big);
  const st = { size: Number(big.size), mtime: big.mtime };
  res.setHeader('Content-Type', type.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', noStore ? 'private, no-store' : 'private, no-cache');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', st.mtime.toUTCString());
  // a sent file of no kind (T-221) is only saved: shown inline the browser would guess at its bytes
  res.setHeader('Content-Disposition', contentDisposition(f.name, download || type.kind === 'file'));
  if (needsSandbox(f.path)) res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors 'none'");
  const range = askedRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, st.size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
    res.end();
    return;
  }
  if (!range && req.headers['if-none-match'] === etag) {
    res.writeHead(304);
    res.end();
    return;
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? st.size - 1;
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
  res.writeHead(range ? 206 : 200, { 'Content-Length': String(st.size ? end - start + 1 : 0) });
  if (head || st.size === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(f.path, { start, end });
  stream.on('error', (e: NodeJS.ErrnoException) => {
    log(`файл чата ${f.path}: ${e.message}`);
    res.destroy(e);
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** Aborted when the asker goes away before the answer (closed the window): a long read is stopped, not left to run on. */
function closedSignal(res: http.ServerResponse): AbortSignal {
  const c = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) c.abort();
  });
  return c.signal;
}

function streamFile(res: http.ServerResponse, file: string, ext: string, log: (line: string) => void): void {
  const stream = fs.createReadStream(file);
  stream.on('error', (e: NodeJS.ErrnoException) => {
    log(`файл интерфейса ${file}: ${e.message}`);
    if (!res.headersSent) sendText(res, e.code === 'ENOENT' ? 404 : 500, `ошибка чтения файла: ${e.message}\n`);
    else res.destroy(e);
  });
  res.on('close', () => stream.destroy());
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-cache');
  stream.pipe(res);
}
