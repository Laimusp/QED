/**
 * ACME client (RFC 8555) for one job: a Let's Encrypt certificate of one domain through the dns-01 challenge, on
 * node:crypto and fetch only. The account key and the certificate key are P-256; requests are JWS ES256 (`jwk` for
 * newAccount, `kid` after it); reads are POST-as-GET. Every answer brings a fresh Replay-Nonce, the client keeps the
 * last one; `badNonce` is retried with a new one (up to 3 times). Short waits the server asks for (Retry-After ≤ 60 s
 * on 429/503) and dropped connections are retried a couple of times in place; longer ones end the attempt with
 * `AcmeError.retryAfterMs` — the caller plans the next attempt no sooner.
 *
 * issueCertificate: newOrder → for every pending authorization its dns-01 challenge: TXT
 * `_acme-challenge.<name>` = base64url(sha256(token "." thumbprint of the account JWK, RFC 7638)) through the caller's
 * DnsChallengeHost, waits until the record is visible, tells the server to check, polls the authorization → a new
 * P-256 key and a CSR (der.ts) → finalize → polls the order → downloads the PEM chain and checks it fits the key and
 * the domain. The TXT records go away in any outcome (cleanup does not use the aborted signal).
 * Texts of errors are Russian lines for the board; the server's own words stay in `AcmeError.detail` for the journal.
 */
import crypto from 'node:crypto';
import { buildCsr, isDnsName } from './der.js';

/** Let's Encrypt production; env QED_ACME_DIRECTORY overrides it (staging, Pebble) — see cert.ts. */
export const LE_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';

export interface DnsChallengeHost {
  /** puts the TXT record, returns a handle for `remove` */
  set(fqdn: string, value: string): Promise<unknown>;
  remove(handle: unknown): Promise<void>;
  /** waits until the TXT value is visible on every name server of the zone */
  waitVisible(fqdn: string, value: string, signal?: AbortSignal): Promise<void>;
}

/** What the issuing does now — lines for `CertInfo.step`. */
export const ACME_STEP = {
  account: "регистрирую аккаунт Let's Encrypt",
  order: "создаю заказ в Let's Encrypt",
  dnsSet: 'ставлю запись в DNS',
  dnsWait: 'жду, пока запись появится в DNS',
  validate: "Let's Encrypt проверяет",
  finalize: 'получаю сертификат',
} as const;

/** One request waits this long for the server. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Polling of an authorization (after the challenge is triggered) and of an order (after finalize) gives up after this. */
export const POLL_TIMEOUT_MS = 10 * 60_000;
/** Waits the server asks for that are taken in place; longer ones end the attempt. */
export const INLINE_RETRY_MAX_MS = 60_000;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** The global fetch called as a plain function (an implementation may care about `this`). */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

/** setTimeout as a promise that an AbortSignal cuts short (rejects with its reason). */
export const sleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// ---------- errors -----------------------------------------------------------------------------------------

const PROBLEM_PREFIX = 'urn:ietf:params:acme:error:';

/** Russian line for an ACME problem type (RFC 8555 §6.7) — what the board shows. */
export function acmeProblemText(type: string, status: number): string {
  switch (type) {
    case 'rateLimited':
      return "Let's Encrypt просит подождать: слишком много запросов";
    case 'caa':
      return "записи CAA домена не разрешают Let's Encrypt выпуск — сверь их с настройками";
    case 'dns':
      return "Let's Encrypt не смог прочитать запись в DNS";
    case 'unauthorized':
    case 'incorrectResponse':
      return "Let's Encrypt не увидел в DNS нужную запись";
    case 'connection':
    case 'tls':
      return "Let's Encrypt не дозвался до серверов имён домена";
    case 'badCSR':
      return "Let's Encrypt не принял запрос сертификата";
    case 'rejectedIdentifier':
    case 'unsupportedIdentifier':
      return "Let's Encrypt не выдаёт сертификаты на этот адрес";
    case 'accountDoesNotExist':
      return "аккаунт Let's Encrypt не найден";
    case 'userActionRequired':
      return "Let's Encrypt просит принять новые условия использования";
    case 'externalAccountRequired':
      return 'этот сервер выдачи требует внешний аккаунт — QED так не умеет';
    case 'badPublicKey':
    case 'badSignatureAlgorithm':
      return "Let's Encrypt не принял ключ";
    case 'orderNotReady':
      return "заказ Let's Encrypt ещё ждёт проверки";
    case 'malformed':
      return "Let's Encrypt не понял запрос";
    case 'serverInternal':
    case 'badNonce':
      return "Let's Encrypt временно не отвечает";
    case 'network':
      return "Let's Encrypt не отвечает";
    case 'timeout':
      return "Let's Encrypt не ответил за 10 мин";
    case 'noDns01':
      return "Let's Encrypt не предложил проверку через DNS";
    case 'orderInvalid':
      return "заказ Let's Encrypt отклонён";
    case 'badCertificate':
      return "Let's Encrypt прислал сертификат, который не подходит";
    default:
      return status >= 500 ? "Let's Encrypt временно не отвечает" : "Let's Encrypt отказал";
  }
}

export class AcmeError extends Error {
  /** HTTP status, or the `status` of a problem found inside an authorization or order; 0 — no answer, or none given */
  readonly status: number;
  /** short problem type: 'rateLimited', 'badNonce', 'dns'…; 'network' — no answer; '' — unknown */
  readonly type: string;
  /** the server's own words (English) — for the journal, not for the board */
  readonly detail: string;
  /** the server asked to wait this long before trying again; null — it did not say */
  readonly retryAfterMs: number | null;
  constructor(o: { status: number; type: string; detail: string; retryAfterMs?: number | null; message?: string }) {
    super(o.message ?? acmeProblemText(o.type, o.status));
    this.name = 'AcmeError';
    this.status = o.status;
    this.type = o.type;
    this.detail = o.detail;
    this.retryAfterMs = o.retryAfterMs ?? null;
  }
}

interface Problem {
  type?: unknown;
  detail?: unknown;
  status?: unknown;
  subproblems?: unknown;
}

function problemError(p: unknown, status: number, retryAfterMs: number | null): AcmeError {
  const pr = (p && typeof p === 'object' ? p : {}) as Problem;
  let type = typeof pr.type === 'string' && pr.type.startsWith(PROBLEM_PREFIX) ? pr.type.slice(PROBLEM_PREFIX.length) : '';
  let detail = typeof pr.detail === 'string' ? pr.detail : '';
  if (type === 'compound' && Array.isArray(pr.subproblems) && pr.subproblems.length) {
    const sub = pr.subproblems[0] as Problem;
    if (typeof sub.type === 'string' && sub.type.startsWith(PROBLEM_PREFIX)) type = sub.type.slice(PROBLEM_PREFIX.length);
    if (typeof sub.detail === 'string') detail = detail ? `${detail}: ${sub.detail}` : sub.detail;
  }
  const st = status || (typeof pr.status === 'number' ? pr.status : 0);
  return new AcmeError({ status: st, type, detail: detail.slice(0, 500), retryAfterMs });
}

/** A failure that may pass by itself: nonces refused in a row, no answer, a 5xx. */
function isPassing(e: unknown): boolean {
  return e instanceof AcmeError && (e.type === 'badNonce' || e.type === 'network' || (e.status >= 500 && e.type !== 'rateLimited'));
}

/**
 * `unauthorized` to a request signed by the account (newOrder) or by its key (newAccount) is about the account, not
 * DNS: RFC 8555 §7.3.6 — a deactivated account is refused that way. The caller then makes a new account.
 */
function accountGone(e: unknown): unknown {
  if (!(e instanceof AcmeError) || e.type !== 'unauthorized') return e;
  return new AcmeError({ status: e.status, type: 'accountDoesNotExist', detail: e.detail, message: "аккаунт Let's Encrypt отключён" });
}

/** Retry-After: delta-seconds or an HTTP date → ms from now; null — absent or unreadable. */
export function retryAfterMs(h: string | null, now = Date.now()): number | null {
  if (!h) return null;
  const s = h.trim();
  if (/^\d{1,10}$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

/** A short code of a failed fetch (never its message: a URL may hide in it). */
export function netCode(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  if (cause && typeof cause.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(cause.code)) return cause.code;
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^\w{1,40}$/.test(name) ? name : 'error';
}

// ---------- keys, JWS --------------------------------------------------------------------------------------

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export function newKeyPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** A P-256 private key from PEM; TypeError for anything else (ES256 only). */
export function loadP256Key(pem: string): crypto.KeyObject {
  const key = crypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new TypeError('the key is not P-256');
  }
  return key;
}

export interface EcJwk {
  crv: string;
  kty: string;
  x: string;
  y: string;
}

/** The public JWK of a P-256 key: exactly crv, kty, x, y. */
export function publicJwk(key: crypto.KeyObject): EcJwk {
  const j = crypto.createPublicKey(key).export({ format: 'jwk' }) as { crv?: string; kty?: string; x?: string; y?: string };
  if (j.kty !== 'EC' || j.crv !== 'P-256' || !j.x || !j.y) throw new TypeError('the key is not P-256');
  return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
}

/** RFC 7638 thumbprint: sha256 over the required members in lexicographic order, base64url. */
export function jwkThumbprint(jwk: EcJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return b64u(crypto.createHash('sha256').update(canonical).digest());
}

/** The dns-01 TXT value for a challenge token (RFC 8555 §8.1, §8.4). */
export function dns01Value(token: string, thumbprint: string): string {
  return b64u(crypto.createHash('sha256').update(`${token}.${thumbprint}`).digest());
}

// ---------- the client ---------------------------------------------------------------------------------------

interface AcmeDirectory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
}

interface Reply {
  status: number;
  body: unknown;
  text: string;
  location: string | null;
  retryAfterMs: number | null;
}

interface ClientOptions {
  directory: string;
  key: crypto.KeyObject;
  fetch: typeof fetch;
  signal?: AbortSignal;
  sleep: Sleep;
}

const isUrl = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
};

class AcmeClient {
  readonly jwk: EcJwk;
  readonly thumbprint: string;
  kid: string | null = null;
  private nonce: string | null = null;
  private dir: AcmeDirectory | null = null;

  constructor(private readonly o: ClientOptions) {
    this.jwk = publicJwk(o.key);
    this.thumbprint = jwkThumbprint(this.jwk);
  }

  /** fetch with a per-request timeout; a refused connection → AcmeError 'network'; the caller's abort passes through. */
  private async http(url: string, init: RequestInit): Promise<Response> {
    // not every fetch looks at an aborted signal before sending
    if (this.o.signal?.aborted) throw abortReason(this.o.signal);
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = this.o.signal ? AbortSignal.any([this.o.signal, timeout]) : timeout;
    try {
      const res = await this.o.fetch(url, { ...init, signal });
      const n = res.headers.get('replay-nonce');
      if (n && /^[A-Za-z0-9_-]{1,512}$/.test(n)) this.nonce = n;
      return res;
    } catch (e) {
      if (this.o.signal?.aborted) throw abortReason(this.o.signal);
      throw new AcmeError({ status: 0, type: 'network', detail: netCode(e) });
    }
  }

  /** A request that is safe to repeat (GET of the directory, HEAD of newNonce): dropped connections retried twice. */
  private async idempotent(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.http(url, init);
      } catch (e) {
        if (!(e instanceof AcmeError) || attempt >= 2) throw e;
        await this.o.sleep(2000 * (attempt + 1), this.o.signal);
      }
    }
  }

  async directory(): Promise<AcmeDirectory> {
    if (this.dir) return this.dir;
    const res = await this.idempotent(this.o.directory, { method: 'GET', headers: { accept: 'application/json' } });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* checked below */
    }
    const d = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (!res.ok || !isUrl(d.newNonce) || !isUrl(d.newAccount) || !isUrl(d.newOrder)) {
      throw new AcmeError({ status: res.status, type: res.status >= 500 ? 'serverInternal' : 'malformed', detail: `directory: HTTP ${res.status}` });
    }
    this.dir = { newNonce: d.newNonce, newAccount: d.newAccount, newOrder: d.newOrder };
    return this.dir;
  }

  private async freshNonce(): Promise<string> {
    if (this.nonce) {
      const n = this.nonce;
      this.nonce = null;
      return n;
    }
    const dir = await this.directory();
    let res = await this.idempotent(dir.newNonce, { method: 'HEAD' });
    if (!this.nonce) {
      res = await this.idempotent(dir.newNonce, { method: 'GET' });
      await res.arrayBuffer().catch(() => undefined);
    }
    const n = this.nonce;
    this.nonce = null;
    if (!n) throw new AcmeError({ status: res.status, type: 'malformed', detail: 'newNonce: no Replay-Nonce' });
    return n;
  }

  private sign(url: string, nonce: string, payload: unknown | null, useJwk: boolean): string {
    if (!useJwk && !this.kid) throw new Error('ACME: no account URL for kid');
    const header = { alg: 'ES256', nonce, url, ...(useJwk ? { jwk: this.jwk } : { kid: this.kid }) };
    const protectedB64 = b64u(JSON.stringify(header));
    const payloadB64 = payload === null ? '' : b64u(JSON.stringify(payload));
    const sig = crypto.sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), { key: this.o.key, dsaEncoding: 'ieee-p1363' });
    return JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64u(sig) });
  }

  /** Signed POST (`payload` null → POST-as-GET). Refusals → AcmeError with the problem document's type. */
  async post(url: string, payload: unknown | null, o: { jwk?: boolean; accept?: string } = {}): Promise<Reply> {
    let badNonceLeft = 3;
    let transientLeft = 2;
    for (;;) {
      let res: Response;
      let text: string;
      try {
        const nonce = await this.freshNonce();
        res = await this.http(url, {
          method: 'POST',
          headers: { 'content-type': 'application/jose+json', accept: o.accept ?? 'application/json' },
          body: this.sign(url, nonce, payload, o.jwk === true),
        });
        try {
          text = await res.text();
        } catch (e) {
          if (this.o.signal?.aborted) throw abortReason(this.o.signal);
          throw new AcmeError({ status: 0, type: 'network', detail: netCode(e) });
        }
      } catch (e) {
        if (e instanceof AcmeError && e.type === 'network' && transientLeft-- > 0) {
          await this.o.sleep(3000, this.o.signal);
          continue;
        }
        throw e;
      }
      const ctype = res.headers.get('content-type') ?? '';
      let body: unknown = null;
      if (/json/i.test(ctype)) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      const reply: Reply = {
        status: res.status,
        body,
        text,
        location: res.headers.get('location'),
        retryAfterMs: retryAfterMs(res.headers.get('retry-after')),
      };
      if (res.ok) return reply;
      const err = problemError(body, res.status, reply.retryAfterMs);
      if (err.type === 'badNonce' && badNonceLeft-- > 0) continue;
      const transient = res.status === 429 || res.status === 503 || (res.status >= 500 && err.type !== 'rateLimited');
      const wait = reply.retryAfterMs ?? (res.status === 429 ? null : 5000);
      if (transient && wait !== null && wait <= INLINE_RETRY_MAX_MS && transientLeft-- > 0) {
        await this.o.sleep(Math.max(wait, 1000), this.o.signal);
        continue;
      }
      throw err;
    }
  }

  /** POST-as-GET of an object; a reply without a JSON object → AcmeError 'malformed'. */
  async read<T>(url: string): Promise<{ obj: T; retryAfterMs: number | null }> {
    const r = await this.post(url, null);
    if (!r.body || typeof r.body !== 'object') throw new AcmeError({ status: r.status, type: 'malformed', detail: `${url}: not a JSON object` });
    return { obj: r.body as T, retryAfterMs: r.retryAfterMs };
  }

  /**
   * Reads `url` until `done(status)`: waits Retry-After when the server gives one (1…60 s), else 2 s growing to 10 s;
   * gives up after POLL_TIMEOUT_MS of waiting. A read is safe to repeat, so a passing failure (nonces refused in a row,
   * a dropped connection, 5xx) costs one more round, not the order — after finalize the certificate may be issued already.
   */
  async poll<T extends { status?: unknown }>(url: string, done: (status: string) => boolean): Promise<T> {
    let delay = 2000;
    let waited = 0;
    for (;;) {
      let got: { obj: T; retryAfterMs: number | null };
      try {
        got = await this.read<T>(url);
      } catch (e) {
        if (!isPassing(e) || waited >= POLL_TIMEOUT_MS) throw e;
        await this.o.sleep(delay, this.o.signal);
        waited += delay;
        delay = Math.min(delay * 1.5, 10_000);
        continue;
      }
      const { obj, retryAfterMs: ra } = got;
      const status = typeof obj.status === 'string' ? obj.status : '';
      if (done(status)) return obj;
      if (waited >= POLL_TIMEOUT_MS) throw new AcmeError({ status: 0, type: 'timeout', detail: `${url} stays ${status}` });
      const wait = Math.min(Math.max(ra ?? delay, 1000), 60_000);
      await this.o.sleep(wait, this.o.signal);
      waited += wait;
      delay = Math.min(delay * 1.5, 10_000);
    }
  }
}

// ---------- account ------------------------------------------------------------------------------------------

/**
 * The account of `keyPem` (newAccount with this key returns the existing one, RFC 8555 §7.3.1), or a new account with
 * a new key. `termsOfServiceAgreed: true`, no e-mail.
 */
export async function ensureAccount(o: { directory: string; keyPem?: string; fetch?: typeof fetch; signal?: AbortSignal; sleep?: Sleep }): Promise<{ url: string; keyPem: string }> {
  const keyPem = o.keyPem ?? newKeyPem();
  const c = new AcmeClient({ directory: o.directory, key: loadP256Key(keyPem), fetch: o.fetch ?? defaultFetch, signal: o.signal, sleep: o.sleep ?? sleep });
  const dir = await c.directory();
  let r: Reply;
  try {
    r = await c.post(dir.newAccount, { termsOfServiceAgreed: true }, { jwk: true });
  } catch (e) {
    throw accountGone(e);
  }
  const status = (r.body as { status?: unknown } | null)?.status;
  if (!isUrl(r.location)) throw new AcmeError({ status: r.status, type: 'malformed', detail: 'newAccount: no Location' });
  if (status !== undefined && status !== 'valid') {
    throw new AcmeError({ status: r.status, type: 'accountDoesNotExist', detail: `account ${String(status)}`, message: "аккаунт Let's Encrypt отключён" });
  }
  return { url: r.location, keyPem };
}

// ---------- certificate --------------------------------------------------------------------------------------

interface Challenge {
  type?: unknown;
  url?: unknown;
  token?: unknown;
  status?: unknown;
  error?: unknown;
}
interface Authorization {
  status?: unknown;
  identifier?: { type?: unknown; value?: unknown };
  challenges?: Challenge[];
  wildcard?: unknown;
}
interface Order {
  status?: unknown;
  authorizations?: unknown;
  finalize?: unknown;
  certificate?: unknown;
  error?: unknown;
}

/** Why an authorization is not valid: the problem of its challenge (dns-01 first), as the server put it. */
function authzError(a: Authorization): AcmeError {
  const chs = Array.isArray(a.challenges) ? a.challenges : [];
  const ch = chs.find((c) => c.type === 'dns-01' && c.error) ?? chs.find((c) => c.error);
  if (ch?.error) return problemError(ch.error, 0, null);
  return new AcmeError({ status: 0, type: 'unauthorized', detail: `authorization ${String(a.status)}` });
}

function orderError(o: Order): AcmeError {
  if (o.error) return problemError(o.error, 0, null);
  return new AcmeError({ status: 0, type: 'orderInvalid', detail: `order ${String(o.status)}` });
}

export interface IssuedCertificate {
  /** leaf first, then the chain */
  certPem: string;
  /** PKCS#8 PEM of the new P-256 key */
  keyPem: string;
  notBefore: Date;
  notAfter: Date;
}

/** The PEM chain from the server: the leaf must hold the public half of `key` and name `domain`. */
export function readChain(pem: string, domain: string, key: crypto.KeyObject): Omit<IssuedCertificate, 'keyPem'> {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g);
  if (!blocks?.length) throw new AcmeError({ status: 0, type: 'badCertificate', detail: 'no PEM certificate in the answer' });
  let leaf: crypto.X509Certificate;
  try {
    leaf = new crypto.X509Certificate(blocks[0]);
  } catch {
    throw new AcmeError({ status: 0, type: 'badCertificate', detail: 'the leaf does not parse' });
  }
  if (!leaf.checkPrivateKey(key)) throw new AcmeError({ status: 0, type: 'badCertificate', detail: 'the leaf does not match the key' });
  if (!leaf.checkHost(domain)) throw new AcmeError({ status: 0, type: 'badCertificate', detail: `the leaf does not name ${domain}` });
  const dates = leaf as unknown as { validFromDate?: Date; validToDate?: Date };
  const notBefore = dates.validFromDate ?? new Date(leaf.validFrom);
  const notAfter = dates.validToDate ?? new Date(leaf.validTo);
  if (!Number.isFinite(notBefore.getTime()) || !Number.isFinite(notAfter.getTime()) || notAfter <= notBefore) {
    throw new AcmeError({ status: 0, type: 'badCertificate', detail: 'bad validity' });
  }
  return { certPem: `${blocks.map((b) => b.trim()).join('\n')}\n`, notBefore, notAfter };
}

export interface IssueOptions {
  directory: string;
  account: { url: string; keyPem: string };
  domain: string;
  dns: DnsChallengeHost;
  log: (l: string) => void;
  onStep?: (step: string) => void;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** tests: instant waits */
  sleep?: Sleep;
}

export async function issueCertificate(o: IssueOptions): Promise<IssuedCertificate> {
  const domain = o.domain.trim().toLowerCase();
  if (!isDnsName(domain)) throw new TypeError(`ACME: bad domain ${JSON.stringify(o.domain)}`);
  const c = new AcmeClient({ directory: o.directory, key: loadP256Key(o.account.keyPem), fetch: o.fetch ?? defaultFetch, signal: o.signal, sleep: o.sleep ?? sleep });
  c.kid = o.account.url;
  const step = (s: string): void => o.onStep?.(s);

  const dir = await c.directory();
  step(ACME_STEP.order);
  let created: Reply;
  try {
    created = await c.post(dir.newOrder, { identifiers: [{ type: 'dns', value: domain }] });
  } catch (e) {
    throw accountGone(e);
  }
  const orderUrl = created.location;
  if (!isUrl(orderUrl) || !created.body || typeof created.body !== 'object') {
    throw new AcmeError({ status: created.status, type: 'malformed', detail: 'newOrder: no Location or body' });
  }
  let order = created.body as Order;
  o.log(`сертификат: заказ в Let's Encrypt — ${String(order.status)}`);
  if (order.status === 'invalid') throw orderError(order);

  if (order.status === 'pending') {
    await authorize(c, order, domain, o, step);
    order = await c.poll<Order>(orderUrl, (s) => s !== 'pending');
  }
  if (order.status === 'invalid') throw orderError(order);

  // a new key per certificate; a reused order that is past `ready` was finalized with a key this run does not have
  if (order.status !== 'ready' || !isUrl(order.finalize)) {
    throw new AcmeError({ status: 0, type: 'orderNotReady', detail: `order ${String(order.status)} before finalize` });
  }
  step(ACME_STEP.finalize);
  const { privateKey: certKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const csr = buildCsr([domain], certKey);
  try {
    const r = await c.post(order.finalize, { csr: b64u(csr) });
    if (r.body && typeof r.body === 'object') order = r.body as Order;
  } catch (e) {
    // the finalize may have gone through and only its answer got lost: the order then is past `ready`
    if (!isPassing(e) && !(e instanceof AcmeError && e.type === 'orderNotReady')) throw e;
    order = await c.poll<Order>(orderUrl, () => true);
    if (order.status === 'ready' || order.status === 'pending') throw e;
  }
  if (order.status !== 'valid' && order.status !== 'invalid') order = await c.poll<Order>(orderUrl, (s) => s === 'valid' || s === 'invalid');
  if (order.status !== 'valid' || !isUrl(order.certificate)) throw orderError(order);

  // the certificate is issued: a passing failure of the download is waited out, not paid with a new order
  let chain: Reply | null = null;
  for (let attempt = 0; !chain; attempt++) {
    try {
      chain = await c.post(order.certificate, null, { accept: 'application/pem-certificate-chain' });
    } catch (e) {
      if (!isPassing(e) || attempt >= 5) throw e;
      await (o.sleep ?? sleep)(5000 * (attempt + 1), o.signal);
    }
  }
  const got = readChain(chain.text, domain, certKey);
  o.log(`сертификат: получен, действует до ${got.notAfter.toISOString()}`);
  return { ...got, keyPem: certKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

interface PendingDns {
  authz: string;
  challenge: Challenge & { url: string };
  fqdn: string;
  value: string;
}

/** dns-01 for every pending authorization of the order; the TXT records go away whatever happens. */
async function authorize(c: AcmeClient, order: Order, domain: string, o: IssueOptions, step: (s: string) => void): Promise<void> {
  const urls = Array.isArray(order.authorizations) ? order.authorizations.filter(isUrl) : [];
  if (!urls.length) throw new AcmeError({ status: 0, type: 'malformed', detail: 'order without authorizations' });
  const pending: PendingDns[] = [];
  for (const url of urls) {
    const { obj: a } = await c.read<Authorization>(url);
    if (a.status === 'valid') continue;
    if (a.status !== 'pending') throw authzError(a);
    const name = typeof a.identifier?.value === 'string' ? a.identifier.value.toLowerCase() : '';
    if (a.identifier?.type !== 'dns' || name !== domain) {
      throw new AcmeError({ status: 0, type: 'malformed', detail: `authorization for ${JSON.stringify(a.identifier)}` });
    }
    const ch = (Array.isArray(a.challenges) ? a.challenges : []).find((x) => x.type === 'dns-01');
    if (!ch || !isUrl(ch.url) || typeof ch.token !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(ch.token)) {
      throw new AcmeError({ status: 0, type: 'noDns01', detail: 'no usable dns-01 challenge' });
    }
    pending.push({ authz: url, challenge: ch as Challenge & { url: string }, fqdn: `_acme-challenge.${name}`, value: dns01Value(ch.token, c.thumbprint) });
  }
  if (!pending.length) {
    o.log('сертификат: адрес уже подтверждён — запись в DNS не нужна');
    return;
  }
  const handles: unknown[] = [];
  try {
    step(ACME_STEP.dnsSet);
    for (const p of pending) {
      handles.push(await o.dns.set(p.fqdn, p.value));
      o.log(`сертификат: запись ${p.fqdn} поставлена`);
    }
    step(ACME_STEP.dnsWait);
    for (const p of pending) await o.dns.waitVisible(p.fqdn, p.value, o.signal);
    if (o.signal?.aborted) throw abortReason(o.signal);
    step(ACME_STEP.validate);
    for (const p of pending) {
      // a challenge already `processing` (an earlier run triggered it) is only waited for
      if (p.challenge.status === 'pending') await c.post(p.challenge.url, {});
    }
    for (const p of pending) {
      const a = await c.poll<Authorization>(p.authz, (s) => s !== 'pending');
      if (a.status !== 'valid') throw authzError(a);
      o.log(`сертификат: Let's Encrypt подтвердил ${p.fqdn.replace(/^_acme-challenge\./, '')}`);
    }
  } finally {
    for (const h of handles) {
      try {
        await o.dns.remove(h);
      } catch (e) {
        o.log(`сертификат: запись проверки в DNS не убрана — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}
