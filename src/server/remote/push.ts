/**
 * Web Push to paired devices (T-034): «Claude ждёт тебя» on the phone without a third-party account and without new
 * dependencies. VAPID (RFC 8292) names this server to the browser's push service — a JWT signed with our P-256 key;
 * the body is encrypted for the browser alone (aes128gcm, RFC 8291 on top of RFC 8188): the push service
 * (fcm.googleapis.com, updates.push.services.mozilla.com, web.push.apple.com…) sees the endpoint, the size and the
 * headers, never the text.
 *
 * vapid.json keeps the key pair. A browser subscription is bound to the public key it was made with
 * (`applicationServerKey`): a new pair voids every subscription made before it, and the push services refuse them.
 * So the file is made once and replaced only when it no longer parses (the broken one stays next to it as
 * `vapid.json.broken-<time>`); a file that merely cannot be read now (locked, no access) is never replaced.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { PushPayload, PushSubscriptionJson } from '../../shared/api.js';
import { createFileExclusive } from '../../shared/store.js';

export type PushResult = 'ok' | 'gone' | 'failed';
export type PushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export interface PushSendOptions {
  /** seconds the push service keeps the message for a device that is offline (header TTL); default DEFAULT_PUSH_TTL_S */
  ttl?: number;
  /** a newer message with the same topic replaces an undelivered older one: ≤ 32 chars of base64url (RFC 8030 §5.4) */
  topic?: string;
  urgency?: PushUrgency;
}

export interface PushServiceOptions {
  /** vapid.json (`remotePath('vapid')`) */
  file: string;
  /** the JWT `sub`: a contact of this server, `https://qed.example.com` */
  subject: string;
  log: (line: string) => void;
  fetch?: typeof fetch;
  /** ms since epoch */
  now?: () => number;
  /** default PUSH_TIMEOUT_MS */
  timeoutMs?: number;
}

/** A push service must take a body of 4096 bytes (RFC 8030 §7.2); a longer one may get 413. */
export const PUSH_MAX_BODY = 4096;
/** aes128gcm header: salt 16 + record size 4 + key id length 1 + key id (our one-time public key) 65. */
const HEADER_LEN = 16 + 4 + 1 + 65;
const TAG_LEN = 16;
/** The longest JSON a push carries: with the header, the record delimiter and the tag it fits PUSH_MAX_BODY. */
export const PUSH_MAX_PLAINTEXT = PUSH_MAX_BODY - HEADER_LEN - 1 - TAG_LEN;
/** The record size written into the header: the whole body is one record. */
const RECORD_SIZE = 4096;
/** A push service that has not answered (headers and body) in this time is given up on. */
export const PUSH_TIMEOUT_MS = 10_000;
/** VAPID JWT lifetime; RFC 8292 §2: at most 24 h after the request. */
export const VAPID_JWT_TTL_S = 12 * 3600;
/** TTL when the caller names none. */
export const DEFAULT_PUSH_TTL_S = 6 * 3600;
/** Push services keep a message 4 weeks at most (FCM: 2 419 200 s). */
const MAX_PUSH_TTL_S = 28 * 86_400;
const URGENCIES: readonly PushUrgency[] = ['very-low', 'low', 'normal', 'high'];
const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;

// ---------- encoding ------------------------------------------------------------------------------

/** base64url (the standard alphabet and `=` padding are taken too) → bytes; null — not base64 at all. */
export function fromBase64Url(s: unknown): Buffer | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_\-+/]+={0,2}$/.test(s)) return null;
  const t = s.replace(/=+$/, '');
  if (t.length % 4 === 1) return null; // no byte string encodes to this length
  return Buffer.from(t.replace(/\+/g, '-').replace(/\//g, '_'), 'base64url');
}

const b64json = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

// ---------- the subscription ----------------------------------------------------------------------

interface Subscription {
  endpoint: URL;
  /** the browser's P-256 point, 65 bytes uncompressed */
  uaPublic: Buffer;
  /** the auth secret, 16 bytes */
  auth: Buffer;
}

function onCurve(point: Buffer): boolean {
  if (point[0] !== 4) return false;
  try {
    const probe = crypto.createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(point); // OpenSSL refuses a point off the curve
    return true;
  } catch {
    return false;
  }
}

function readSubscription(sub: unknown): Subscription | string {
  const s = sub as Partial<PushSubscriptionJson> | null | undefined;
  if (!s || typeof s !== 'object') return 'подписки нет';
  if (typeof s.endpoint !== 'string' || !s.endpoint || s.endpoint.length > 2048) return 'адрес подписки пуст или длиннее 2048 знаков';
  let endpoint: URL;
  try {
    endpoint = new URL(s.endpoint);
  } catch {
    return 'адрес подписки — не адрес';
  }
  if (endpoint.protocol !== 'https:') return 'адрес подписки не начинается с https://';
  if (endpoint.username || endpoint.password) return 'в адресе подписки есть имя или пароль';
  const keys = s.keys && typeof s.keys === 'object' ? s.keys : null;
  const uaPublic = fromBase64Url(keys?.p256dh);
  if (!uaPublic) return 'ключ p256dh подписки — не base64url';
  if (uaPublic.length !== 65) return `ключ p256dh подписки — ${uaPublic.length} байт, нужно 65`;
  if (!onCurve(uaPublic)) return 'ключ p256dh подписки — не точка кривой P-256';
  const auth = fromBase64Url(keys?.auth);
  if (!auth) return 'секрет auth подписки — не base64url';
  if (auth.length !== 16) return `секрет auth подписки — ${auth.length} байт, нужно 16`;
  return { endpoint, uaPublic, auth };
}

/** What is wrong with a subscription as the browser gave it (`PUT /api/push`), one line for a person; null — usable. */
export function subscriptionProblem(sub: unknown): string | null {
  const r = readSubscription(sub);
  return typeof r === 'string' ? r : null;
}

// ---------- RFC 8291: the encrypted body ----------------------------------------------------------

const hmac = (key: Buffer, data: Buffer): Buffer => crypto.createHmac('sha256', key).update(data).digest();

/**
 * RFC 8291 §3.4 (HKDF-SHA-256 written out, every output ≤ one hash): the shared secret and the browser's auth secret
 * → IKM; IKM and the salt → the content key (16 bytes) and the nonce (12 bytes) of RFC 8188.
 */
export function deriveKeys(ecdhSecret: Buffer, authSecret: Buffer, uaPublic: Buffer, asPublic: Buffer, salt: Buffer) {
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'latin1')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'latin1')).subarray(0, 12);
  return { prkKey, ikm, prk, cek, nonce };
}

/**
 * The body of a push (RFC 8291 §4, RFC 8188 §2): header `salt | rs | idlen | keyid` (keyid — our one-time public key),
 * then one record `AES-128-GCM(plaintext | 0x02)` with its tag. A new key pair and salt for every push; `asPrivate` and
 * `salt` are for the test vector of RFC 8291 Appendix A. Throws when `uaPublic` is not a point of P-256.
 */
export function encryptPayload(plaintext: Buffer, uaPublic: Buffer, authSecret: Buffer, o: { asPrivate?: Buffer; salt?: Buffer } = {}): Buffer {
  const ecdh = crypto.createECDH('prime256v1');
  if (o.asPrivate) ecdh.setPrivateKey(o.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = o.salt ?? crypto.randomBytes(16);
  const { cek, nonce } = deriveKeys(ecdh.computeSecret(uaPublic), authSecret, uaPublic, asPublic, salt);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);
  return Buffer.concat([header, record]);
}

// ---------- VAPID keys (vapid.json) ---------------------------------------------------------------

interface VapidKeys {
  privateKey: crypto.KeyObject;
  /** base64url of the 65-byte public point: `applicationServerKey` of the browsers, `k=` of every push */
  publicKey: string;
}

interface VapidFile {
  version: 1;
  created: string;
  public_key: string;
  /** the private key as JWK (EC P-256: x, y, d) */
  private_key: crypto.webcrypto.JsonWebKey;
}

function pad32(b: Buffer): Buffer {
  return b.length >= 32 ? b : Buffer.concat([Buffer.alloc(32 - b.length), b]);
}

function rawPublicKey(privateKey: crypto.KeyObject): string {
  const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  const x = Buffer.from(String(jwk.x ?? ''), 'base64url');
  const y = Buffer.from(String(jwk.y ?? ''), 'base64url');
  return Buffer.concat([Buffer.from([4]), pad32(x), pad32(y)]).toString('base64url');
}

/** null — not a key pair of ours: no JSON, another curve, a public key that is not the private key's. */
function parseVapid(text: string): VapidKeys | null {
  try {
    const raw = JSON.parse(text.replace(/^﻿/, '')) as Partial<VapidFile> | null;
    if (!raw || typeof raw !== 'object' || typeof raw.public_key !== 'string') return null;
    const jwk = raw.private_key;
    if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return null;
    const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    if (privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    const publicKey = rawPublicKey(privateKey);
    return publicKey === raw.public_key ? { privateKey, publicKey } : null;
  } catch {
    return null;
  }
}

function newVapid(now: Date): { text: string; keys: VapidKeys } {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = rawPublicKey(privateKey);
  const file: VapidFile = { version: 1, created: now.toISOString(), public_key: publicKey, private_key: privateKey.export({ format: 'jwk' }) };
  return { text: `${JSON.stringify(file, null, 2)}\n`, keys: { privateKey, publicKey } };
}

// ---------- the service -------------------------------------------------------------------------

function causeCode(e: unknown): string {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : '';
}

/** The answer of a push service in one short line, without the address of the subscription. */
async function answerLine(res: Response, endpoint: URL): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return '';
  }
  for (const secret of [endpoint.href, endpoint.pathname.length > 1 ? endpoint.pathname : '']) if (secret) text = text.split(secret).join('…');
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

async function discard(res: Response): Promise<void> {
  try {
    await res.arrayBuffer();
  } catch {
    /* the answer is known by its status */
  }
}

export class PushService {
  private readonly file: string;
  private readonly subject: string;
  private readonly log: (line: string) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private keys: VapidKeys | null = null;

  constructor(o: PushServiceOptions) {
    this.file = o.file;
    this.subject = o.subject;
    this.log = o.log;
    this.fetchImpl = o.fetch ?? ((...a) => fetch(...a));
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? PUSH_TIMEOUT_MS;
  }

  /**
   * base64url of the 65-byte public key (`GET /api/push` → `applicationServerKey`). No pair yet — it is made and
   * written once (an exclusive create: a second server starting at the same moment takes the pair of the first).
   * Throws when vapid.json exists but cannot be read now.
   */
  publicKey(): string {
    return this.vapid().publicKey;
  }

  private vapid(): VapidKeys {
    if (this.keys) return this.keys;
    let text: string | null = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`ключи уведомлений не прочитаны (${this.file}): ${(e as Error).message}`);
    }
    if (text !== null) {
      const keys = parseVapid(text);
      if (keys) return (this.keys = keys);
      const aside = `${this.file}.broken-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.file, aside);
      } catch (e) {
        throw new Error(`ключи уведомлений в ${this.file} испорчены, а отложить файл не вышло: ${(e as Error).message}`);
      }
      this.log(
        `ключи уведомлений в ${this.file} испорчены — файл отложен как ${aside}, создаю новые; уведомления, включённые раньше, приходить перестанут — включи их на каждом устройстве заново`,
      );
    }
    const made = newVapid(new Date(this.now()));
    if (createFileExclusive(this.file, made.text)) {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(this.file, 0o600);
        } catch {
          /* the folder of the user is private anyway */
        }
      }
      this.log(`ключи уведомлений созданы: ${this.file}`);
      return (this.keys = made.keys);
    }
    // another process made the file in between: browsers subscribe with its pair
    const theirs = parseVapid(fs.readFileSync(this.file, 'utf8'));
    if (!theirs) throw new Error(`ключи уведомлений в ${this.file} испорчены — повтори позже`);
    return (this.keys = theirs);
  }

  /** `Authorization` of a push to `audience` (the origin of the endpoint), RFC 8292 §3: `vapid t=<JWT ES256>, k=<key>`. */
  private authorization(audience: string): string {
    const { privateKey, publicKey } = this.vapid();
    const signed = `${b64json({ typ: 'JWT', alg: 'ES256' })}.${b64json({ aud: audience, exp: Math.floor(this.now() / 1000) + VAPID_JWT_TTL_S, sub: this.subject })}`;
    const sig = crypto.sign('sha256', Buffer.from(signed, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${signed}.${sig.toString('base64url')}, k=${publicKey}`;
  }

  private request(sub: PushSubscriptionJson, payload: PushPayload, o: PushSendOptions): { endpoint: URL; init: RequestInit } {
    const s = readSubscription(sub);
    if (typeof s === 'string') throw new Error(`подписка устройства испорчена: ${s}`);
    const plain = Buffer.from(JSON.stringify(payload), 'utf8');
    if (plain.length > PUSH_MAX_PLAINTEXT) throw new Error(`текст уведомления — ${plain.length} байт, служба берёт не больше ${PUSH_MAX_PLAINTEXT}`);
    const ttl = Number(o.ttl ?? DEFAULT_PUSH_TTL_S);
    const headers: Record<string, string> = {
      TTL: String(Number.isFinite(ttl) && ttl >= 0 ? Math.min(Math.floor(ttl), MAX_PUSH_TTL_S) : DEFAULT_PUSH_TTL_S),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      Authorization: this.authorization(s.endpoint.origin),
    };
    if (o.urgency && URGENCIES.includes(o.urgency)) headers.Urgency = o.urgency;
    if (o.topic !== undefined) {
      if (TOPIC_RE.test(o.topic)) headers.Topic = o.topic;
      else this.log(`уведомление на устройство: заголовок Topic «${String(o.topic).slice(0, 40)}» не подходит (нужно до 32 знаков base64url) — отправляю без него`);
    }
    const body = new Uint8Array(encryptPayload(plain, s.uaPublic, s.auth));
    // a push service never redirects: a 3xx is a failure, not a reason to post the body elsewhere
    return { endpoint: s.endpoint, init: { method: 'POST', headers, body, redirect: 'manual' } };
  }

  /**
   * Sends one push. 2xx (201 Created, 202 Accepted) → 'ok'; 404/410 → 'gone': the subscription is over for good, drop
   * it; anything else, a broken subscription, no answer in PUSH_TIMEOUT_MS → 'failed' with a line in the journal (the
   * host of the push service only — the endpoint path is the subscription's secret, the keys never appear). Never throws.
   */
  async send(sub: PushSubscriptionJson, payload: PushPayload, o: PushSendOptions = {}): Promise<PushResult> {
    let req: { endpoint: URL; init: RequestInit };
    try {
      req = this.request(sub, payload, o);
    } catch (e) {
      this.log(`уведомление на устройство не отправлено: ${(e as Error).message}`);
      return 'failed';
    }
    const host = req.endpoint.host;
    // one deadline for the headers and the body: a stalled push service must not hold the notification forever
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(req.endpoint.href, { ...req.init, signal: ctl.signal });
      } catch (e) {
        this.log(
          ctl.signal.aborted
            ? `уведомление на устройство не доставлено: служба ${host} не ответила за ${Math.round(this.timeoutMs / 1000)} с`
            : `уведомление на устройство не доставлено: нет связи со службой ${host}${causeCode(e)}`,
        );
        return 'failed';
      }
      if (res.status >= 200 && res.status < 300) {
        await discard(res);
        return 'ok';
      }
      if (res.status === 404 || res.status === 410) {
        await discard(res);
        return 'gone';
      }
      const line = await answerLine(res, req.endpoint);
      this.log(`уведомление на устройство не доставлено: служба ${host} ответила ${res.status}${line ? ` — ${line}` : ''}`);
      return 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
}
