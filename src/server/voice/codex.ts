/**
 * ChatGPT's dictation by the login of Codex (T-169) — the mechanism of codex-asr (github.com/Wangnov/codex-asr 0.1.2,
 * `src/lib.rs`, MIT), carried over to Node without its Rust binary:
 *
 *   `$CODEX_HOME/auth.json` (else `~/.codex/auth.json`) → `tokens.access_token`, `tokens.account_id`
 *   → `POST https://chatgpt.com/backend-api/transcribe`, multipart: `file` — the recording;
 *     headers `Authorization: Bearer <token>`, `ChatGPT-Account-Id`, `originator: Codex Desktop`, its User-Agent
 *   → `{ "text": "…" }`.
 *
 * Experimental: the endpoint may change with Codex. QED only reads auth.json. Codex renews its own token.
 * The first response ends the dictation and cancels outstanding attempts.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { netRequest, type NetRequest } from '../providers/net.js';
import type { VoiceCodex } from '../../shared/api.js';
import type { Network } from './network.js';
import { proxyLine, socketWords } from './proxy.js';

export const CODEX_TRANSCRIBE_URL = 'https://chatgpt.com/backend-api/transcribe';
/** Codex Desktop's version codex-asr sends when it finds no Codex.app (macOS only reads the real one). */
const DESKTOP_VERSION = '26.429.30905';
/** The longest answer read: the words of 5 min of speech are a few KB. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/** The auth modes of auth.json that carry a ChatGPT token (codex-asr: `chatgpt`, `chatgpt_auth_tokens`). */
const CHATGPT_MODES = new Set(['chatgpt', 'chatgpt_auth_tokens', 'chatgptAuthTokens']);

/** `$CODEX_HOME/auth.json`, else `~/.codex/auth.json` — where Codex keeps its login. */
export function codexAuthFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const dir = env.CODEX_HOME?.trim() ? env.CODEX_HOME.trim() : path.join(home, '.codex');
  return path.join(dir, 'auth.json');
}

/** The payload of a JWT; null — not a JWT. Its signature is not checked: ChatGPT checks it, QED only reads names. */
export function jwtClaims(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const sub = (o: Record<string, unknown> | null, k: string): Record<string, unknown> | null => {
  const v = o?.[k];
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A ChatGPT login of Codex, as a request needs it. */
export interface CodexAuth {
  token: string;
  /** `ChatGPT-Account-Id`: `tokens.account_id`, else the token's `chatgpt_account_id`; null — the header is left out */
  accountId: string | null;
  plan: string;
  email: string;
  /** the token's `exp`, ms; null — not told */
  expiresAt: number | null;
}

export type CodexLogin = ({ login: 'ready' } & CodexAuth) | { login: 'none' | 'api-key' };

/** A token (from auth.json or from Codex's renewal) → the login; `accountId` — the one to keep when the token has none. */
export function authOfToken(token: string, accountId: string | null = null): CodexAuth {
  const claims = jwtClaims(token);
  const auth = sub(claims, 'https://api.openai.com/auth');
  const profile = sub(claims, 'https://api.openai.com/profile');
  const exp = claims?.exp;
  return {
    token,
    accountId: str(auth?.chatgpt_account_id) || accountId,
    plan: str(auth?.chatgpt_plan_type).replace(/^unknown$/, ''),
    email: str(profile?.email),
    expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null,
  };
}

/**
 * Reads Codex's login as codex-asr does: a mode other than ChatGPT's — no dictation (an API key's mode says so); no
 * token — no login. A missing or broken file — no login: Codex was never logged in on this PC.
 */
export function readCodexAuth(file: string): CodexLogin {
  let raw: Record<string, unknown>;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { login: 'none' };
    raw = v as Record<string, unknown>;
  } catch {
    return { login: 'none' };
  }
  const mode = str(raw.auth_mode) || str(raw.authMode);
  if (mode && !CHATGPT_MODES.has(mode)) return { login: /api/i.test(mode) ? 'api-key' : 'none' };
  const tokens = sub(raw, 'tokens');
  const token = str(tokens?.access_token);
  if (!token) return { login: str(raw.OPENAI_API_KEY) ? 'api-key' : 'none' };
  const auth = authOfToken(token);
  // auth.json names the account itself; the token's claim is only the fallback (codex-asr: `tokens.account_id` first)
  auth.accountId = str(tokens?.account_id) || auth.accountId;
  return { login: 'ready', ...auth };
}

/** The login as the board sees it: no token, ever. */
export function codexView(l: CodexLogin): VoiceCodex {
  return l.login === 'ready' ? { login: 'ready', plan: l.plan, email: l.email } : { login: l.login, plan: '', email: '' };
}

/** `Codex Desktop/26.429.30905 (windows; x86_64)` — codex-asr's User-Agent, with Rust's names of the OS and the CPU. */
export function codexUserAgent(platform: string = process.platform, arch: string = process.arch): string {
  const osName = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform;
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch === 'ia32' ? 'x86' : arch;
  return `Codex Desktop/${DESKTOP_VERSION} (${osName}; ${cpu})`;
}

/** The recording's format (service.ts `audioFormat`) → what ChatGPT takes, as codex-asr names it; null — refused upstream. */
export const CODEX_AUDIO: Readonly<Record<string, { type: string; ext: string }>> = {
  wav: { type: 'audio/wav', ext: 'wav' },
  webm: { type: 'audio/webm', ext: 'webm' },
  ogg: { type: 'audio/ogg', ext: 'ogg' },
  m4a: { type: 'audio/mp4', ext: 'm4a' },
  mp3: { type: 'audio/mpeg', ext: 'mp3' },
  flac: { type: 'audio/flac', ext: 'flac' },
};

/** ChatGPT needs only the file. The OpenAI-compatible API also needs a model. */
export function multipartFile(audio: Buffer, filename: string, contentType: string, model?: string): { body: Buffer; type: string } {
  const boundary = `----qed${randomBytes(12).toString('hex')}`;
  const fields = model ? `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n` : '';
  const head = `${fields}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename.replace(/["\r\n]/g, '')}"\r\nContent-Type: ${contentType}\r\n\r\n`;
  return { body: Buffer.concat([Buffer.from(head, 'utf8'), audio, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]), type: `multipart/form-data; boundary=${boundary}` };
}

/** A slow direct send can be retried on a new connection. */
export const CODEX_HEDGE_MS = 4000;
/** …and this much longer per MB of the body: its upload and a longer hearing (WAV 16 kHz — 1 MB in 33 s). */
export const CODEX_HEDGE_PER_MB_MS = 3000;
/** The sends of one recording at most: the first and two more, by `codexHedgeMs` or at once for a broken connection. */
export const CODEX_TRIES = 3;

/** Keep a direct connection opened by pressing the microphone until the recording arrives. */
export const CODEX_KEEP_MS = 60_000;
/** Kept connections of the dictation, by protocol (tests go by http://); a busy one is never shared, so a re-send opens its own. */
const AGENTS = {
  'https:': new https.Agent({ keepAlive: true, timeout: CODEX_KEEP_MS, maxFreeSockets: 2 }),
  'http:': new http.Agent({ keepAlive: true, timeout: CODEX_KEEP_MS, maxFreeSockets: 2 }),
};
const agentOf = (url: URL): http.Agent => (url.protocol === 'https:' ? AGENTS['https:'] : AGENTS['http:']);

/**
 * Opens a connection to chatgpt.com and keeps it for the recording: a GET of the dictation's address (ChatGPT answers 405,
 * no login sent). The microphone's press asks for it, the person speaks meanwhile. false — not reached; never throws.
 */
export function codexWarm(o: { url?: string; timeoutMs?: number } = {}): Promise<boolean> {
  const url = new URL(o.url ?? CODEX_TRANSCRIBE_URL);
  return new Promise<boolean>((resolve) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'GET',
      agent: agentOf(url),
      headers: { accept: 'application/json', originator: 'Codex Desktop', 'user-agent': codexUserAgent() },
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => resolve(true));
      res.on('error', () => resolve(false));
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** How long a send of `bytes` waits for its answer before the next send goes: 4.3 s for 5 words, 18 s for 147 s of speech. */
export function codexHedgeMs(bytes: number): number {
  return CODEX_HEDGE_MS + Math.round((bytes / (1024 * 1024)) * CODEX_HEDGE_PER_MB_MS);
}

/** Opaque fingerprint of the active Codex dictation destination (engine, account and network route), no secrets leaked. */
export function codexChunkTarget(auth: CodexAuth, network: Network): string {
  const account = auth.accountId || auth.email || createHash('sha256').update(auth.token).digest('hex');
  const route = network.proxy ? proxyLine(network.proxy) : null;
  return (
    'c0' +
    createHash('sha256')
      .update(JSON.stringify(['codex', account, network.mode, route]))
      .digest('hex')
      .slice(0, 22)
  );
}

/**
 * Concurrency cap for upstream chunked Codex HTTP sends so hedging never multiplies active requests beyond `max`.
 * Used only for `?chunk=1`; normal whole-recording dictations do not pass a limiter.
 */
export class UpstreamLimiter {
  private active = 0;
  private readonly waiters: Array<(release: () => void) => void> = [];

  constructor(readonly max: number) {}

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(this.makeRelease());
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }

  /** Acquires a slot immediately if one is free; otherwise returns null without queuing. */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    return this.makeRelease();
  }

  /** Waits for a slot up to `signal` abort; returns null if aborted before acquiring. */
  acquire(signal?: AbortSignal): Promise<(() => void) | null> {
    const immediate = this.tryAcquire();
    if (immediate) return Promise.resolve(immediate);
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (release: () => void) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          release();
          resolve(null);
          return;
        }
        resolve(release);
      };
      const onAbort = () => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Active upstream permits currently held (diagnostics / tests). */
  get inFlight(): number {
    return this.active;
  }
}

export interface CodexRequest {
  auth: CodexAuth;
  audio: Buffer;
  /** CODEX_AUDIO's entry */
  format: { type: string; ext: string };
  /** the whole dictation, every send: no answer by then — CodexReachError */
  timeoutMs: number;
  /** CODEX_TRANSCRIBE_URL; tests pass a local http:// server */
  url?: string;
  /** codexHedgeMs of the body; tests pass their own */
  hedgeMs?: number;
  proxy?: NetRequest['proxy'];
  /** Optional shared concurrency cap for chunked dictation requests (T-359). */
  upstreamLimit?: UpstreamLimiter;
  /** Optional guard run right after acquiring a permit and before every upstream send (T-359). */
  beforeSend?: (auth: CodexAuth) => void;
}

/** Where the time of the send that answered went, ms from its own start; null — that step did not happen. */
export interface CodexTiming {
  /** a kept connection was used: no connect, no TLS */
  reused: boolean;
  /** the TCP connection */
  connect: number | null;
  /** TLS with chatgpt.com done */
  tls: number | null;
  /** the body handed to the connection */
  sent: number | null;
  /** the answer's headers */
  answer: number | null;
}

export interface CodexAnswer {
  status: number;
  /** the body as JSON; null — not JSON (or empty) */
  json: unknown;
  /** from the first send to the answer's headers */
  ms: number;
  /** the sends made: more than 1 — one hung or broke and the recording went again */
  tries: number;
  /** the send that answered went this long after the first */
  sentAt: number;
  timing: CodexTiming;
}

/** ChatGPT could not be reached or did not answer: the words are for the person. */
export class CodexReachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexReachError';
  }
}

interface SendAnswer {
  status: number;
  json: unknown;
  timing: CodexTiming;
}

/**
 * One send of the body; a network failure rejects with the socket's error, an answer too long with CodexReachError
 * (ChatGPT spoke: no sense in sending again).
 */
function sendOnce(url: URL, headers: http.OutgoingHttpHeaders, body: Buffer, signal: AbortSignal): Promise<SendAnswer> {
  const started = performance.now();
  const at = () => Math.round(performance.now() - started);
  const timing: CodexTiming = { reused: false, connect: null, tls: null, sent: null, answer: null };
  return new Promise<SendAnswer>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers, signal, agent: agentOf(url) });
    req.on('socket', (s) => {
      timing.reused = req.reusedSocket;
      if (!req.reusedSocket) {
        s.once('connect', () => (timing.connect = at()));
        s.once('secureConnect', () => (timing.tls = at()));
      }
    });
    req.on('finish', () => (timing.sent = at()));
    req.on('response', (res) => {
      timing.answer = at();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER_BYTES) {
          req.destroy(new CodexReachError('ChatGPT ответил слишком длинно'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, json, timing });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * One recording to ChatGPT; refusals come back as answers (status ≥ 400), not errors.
 * A send with no answer after `hedgeMs` is joined by the next one over a new connection, a broken one is replaced at
 * once, CODEX_TRIES at most. The first answer — the words or a refusal: ChatGPT has heard the recording, the others would
 * hear the same — ends it, the sends still going are dropped.
 */
export function codexTranscribe(r: CodexRequest): Promise<CodexAnswer> {
  const url = new URL(r.url ?? CODEX_TRANSCRIBE_URL);
  const { body, type } = multipartFile(r.audio, `voice.${r.format.ext}`, r.format.type);
  const headers: http.OutgoingHttpHeaders = {
    accept: 'application/json',
    authorization: `Bearer ${r.auth.token}`,
    originator: 'Codex Desktop',
    'user-agent': codexUserAgent(),
    'content-type': type,
    'content-length': body.length,
  };
  if (r.auth.accountId) headers['ChatGPT-Account-Id'] = r.auth.accountId;
  if (r.proxy) {
    // No direct connection pool, warmup or parallel attempts when routing through a proxy.
    const requestHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)]));
    const run = () => {
      r.beforeSend?.(r.auth);
      return netRequest({ url: url.href, method: 'POST', headers: requestHeaders, body, timeoutMs: r.timeoutMs, proxy: r.proxy }).then(
        ({ status, json, ms }) => ({ status, json, ms, tries: 1, sentAt: 0, timing: { reused: false, connect: null, tls: null, sent: null, answer: ms } }),
      );
    };
    if (!r.upstreamLimit) return run();
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), r.timeoutMs);
    return r.upstreamLimit.acquire(timeoutCtrl.signal).then(async (release) => {
      clearTimeout(timer);
      if (!release) throw new CodexReachError(`ChatGPT не ответил за ${Math.round(r.timeoutMs / 1000)} с`);
      try {
        return await run();
      } finally {
        release();
      }
    });
  }
  const hedgeMs = r.hedgeMs ?? codexHedgeMs(body.length);
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);
  const limit = r.upstreamLimit;
  return new Promise<CodexAnswer>((resolve, reject) => {
    const stops: AbortController[] = [];
    const overallStop = new AbortController();
    /** sends going (not answered, not broken) */
    let running = 0;
    let launched = 0;
    let done = false;
    let hedge: NodeJS.Timeout | undefined;
    const end = () => {
      done = true;
      clearTimeout(hedge);
      clearTimeout(overall);
      overallStop.abort();
      for (const s of stops) s.abort();
    };
    const overall = setTimeout(() => {
      if (done) return;
      end();
      reject(new CodexReachError(`ChatGPT не ответил за ${Math.round(r.timeoutMs / 1000)} с`));
    }, r.timeoutMs);
    const startSend = (release: () => void) => {
      if (done) {
        release();
        return;
      }
      if (r.beforeSend) {
        try {
          r.beforeSend(r.auth);
        } catch (err) {
          release();
          if (done) return;
          end();
          reject(err);
          return;
        }
      }
      const stop = new AbortController();
      stops.push(stop);
      launched++;
      const sentAt = since();
      running++;
      clearTimeout(hedge);
      if (launched < CODEX_TRIES) {
        hedge = setTimeout(() => {
          if (done) return;
          if (limit) {
            const hedgeRelease = limit.tryAcquire();
            if (hedgeRelease) startSend(hedgeRelease);
          } else {
            startSend(() => {});
          }
        }, hedgeMs);
      }
      sendOnce(url, headers, body, stop.signal).then(
        (a) => {
          release();
          if (done) return;
          end();
          resolve({ status: a.status, json: a.json, ms: sentAt + (a.timing.answer ?? 0), tries: launched, sentAt, timing: a.timing });
        },
        (e: Error) => {
          release();
          if (done) return;
          running--;
          // ChatGPT spoke, but too long: sending again would not change it
          if (e instanceof CodexReachError) {
            end();
            reject(e);
            return;
          }
          // a broken connection: the next send at once, not after the pause; none left — wait for those going
          if (launched < CODEX_TRIES) launch();
          else if (running === 0) {
            end();
            reject(new CodexReachError(socketWords(e as NodeJS.ErrnoException, 'ChatGPT')));
          }
        },
      );
    };
    const launch = () => {
      if (done) return;
      if (!limit) {
        startSend(() => {});
        return;
      }
      void limit.acquire(overallStop.signal).then((release) => {
        if (!release) return;
        startSend(release);
      });
    };
    launch();
  });
}

const sec = (ms: number | null): string => (ms === null ? '—' : `${(ms / 1000).toFixed(1).replace('.', ',')} с`);

/** Where the time of a dictation went, for the log: the sends, the connection, the upload, ChatGPT's answer. */
export function codexTimingWords(a: CodexAnswer): string {
  const t = a.timing;
  const way = t.reused ? 'соединение прежнее' : `соединение ${sec(t.connect)}${t.tls !== null ? `, TLS ${sec(t.tls)}` : ''}`;
  const again = a.tries > 1 ? `; запись ушла ${a.tries} раза, ответил ${a.sentAt === 0 ? 'первый запрос' : `запрос через ${sec(a.sentAt)}`}` : '';
  return `ChatGPT ответил за ${sec(a.ms)}${again}; ${way}, отправка ${sec(t.sent)}, ответ ${sec(t.answer)}`;
}

/**
 * A 401, or a 403 in ChatGPT's JSON — ChatGPT refused the login; a 403 that is not JSON is the guard of the site or the
 * way to it: renewing the login would not help.
 */
export function codexLoginRefused(a: { status: number; json: unknown }): boolean {
  return a.status === 401 || (a.status === 403 && a.json !== null);
}

/** ChatGPT's own words of a refusal: `{ error: { message } }`, `{ detail: "…" }` or `{ detail: { message } }`. */
export function codexMessage(json: unknown): string {
  const j = json as { error?: unknown; detail?: unknown } | null;
  const pick = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && typeof (v as { message?: unknown }).message === 'string') return (v as { message: string }).message;
    return '';
  };
  return (pick(j?.error) || pick(j?.detail)).trim().replace(/\s+/g, ' ').slice(0, 300);
}

/** 0.3 s of silence, WAV 16 kHz mono 16 bit: the check's recording — ChatGPT answers it with '' (~1 s). */
export function silenceWav(seconds = 0.3): Buffer {
  const rate = 16_000;
  const n = Math.round(rate * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(n * 2, 40);
  return b;
}

/**
 * ChatGPT's refusal of a recording in the person's words; its own message after a colon when it has one. `json` — the
 * answer's body: a 403 without ChatGPT's JSON is the way to chatgpt.com, not the login.
 */
export function codexRefusalWords(status: number, said: string, json: unknown = {}): string {
  const tail = said ? `: ${said}` : '';
  if (status === 403 && json === null) return 'chatgpt.com не пустил запрос: ответ 403 не от ChatGPT, а от защиты сайта → проверь VPN или прокси до chatgpt.com';
  switch (status) {
    case 401:
    case 403:
      return 'ChatGPT не принял вход Codex → войди в Codex заново: Настройки → Второе мнение';
    case 400:
      return /duration/i.test(said) ? 'ChatGPT не разобрал звук записи → запиши ещё раз' : `ChatGPT отказал (400)${tail}`;
    case 408:
    case 504:
      return 'ChatGPT не успел распознать запись → запиши короче или повтори';
    case 413:
      return 'запись слишком большая для ChatGPT → запиши короче';
    case 429:
      return 'ChatGPT просит подождать → повтори через минуту';
    default:
      return status >= 500 ? `ChatGPT не справился (${status})${tail} → повтори позже` : `ChatGPT отказал (${status})${tail}`;
  }
}
