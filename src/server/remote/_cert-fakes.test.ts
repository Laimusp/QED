/**
 * Fakes for the certificate tests (named *.test.ts so tsc keeps it out of dist; smoke tests of the fakes inside):
 * - FakeAcme: an ACME server (RFC 8555) behind a fake fetch. It really verifies every JWS (ES256 over jwk or the kid's
 *   key, the nonce it issued, the url header), checks the CSR with a DER reader of its own (not der.ts) and its
 *   signature, validates dns-01 against what its DNS sees, and issues real X.509 certificates from a test CA.
 * - FakeNameSilo: the NameSilo API (GET, type=json, reply.code) over an in-memory zone; each of its three name servers
 *   shows a record only after its own delay, so "visible everywhere" can lag.
 * - FakeCloudflare: Cloudflare API v4 (Bearer token, the envelope, the answers of a bad token seen live) over an
 *   in-memory zone; TXT stored quoted, CAA from `data`, `proxied`, pages; Universal SSL adds its CAs to public CAA.
 * - FakePublicDns, Clock (sleeps pass at once and move the time).
 */
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import type { PublicDns, CaaAnswer } from './cert.js';
import type { NsLookup } from './dns.js';
import type { Sleep } from './acme.js';

// ---------- clock ----------------------------------------------------------------------------------------------

export class Clock {
  t: number;
  /** called inside every sleep after the time moved (a test may stop things here) */
  onSleep: ((ms: number) => void) | null = null;
  slept: number[] = [];
  constructor(iso = '2026-10-23T10:00:00Z') {
    this.t = Date.parse(iso);
  }
  now = (): Date => new Date(this.t);
  sleep: Sleep = async (ms, signal) => {
    if (signal?.aborted) throw signal.reason;
    this.t += ms;
    this.slept.push(ms);
    this.onSleep?.(ms);
    await new Promise((r) => setImmediate(r));
    if (signal?.aborted) throw signal.reason;
  };
}

// ---------- an independent DER reader (tests must not trust der.ts to check der.ts) ----------------------------

export interface Tlv {
  tag: number;
  start: number;
  end: number;
  content: Buffer;
  raw: Buffer;
}

export function tlvAt(buf: Buffer, pos = 0): Tlv {
  const tag = buf[pos];
  let len = buf[pos + 1];
  let hlen = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + 2 + i];
    hlen = 2 + n;
  }
  const end = pos + hlen + len;
  if (end > buf.length) throw new Error('tlv: truncated');
  return { tag, start: pos, end, content: buf.subarray(pos + hlen, end), raw: buf.subarray(pos, end) };
}

export function tlvKids(content: Buffer): Tlv[] {
  const out: Tlv[] = [];
  for (let p = 0; p < content.length; ) {
    const t = tlvAt(content, p);
    out.push(t);
    p = t.end;
  }
  return out;
}

const HEX = {
  ecdsaWithSHA256: '2a8648ce3d040302',
  commonName: '550403',
  extensionRequest: '2a864886f70d01090e',
  subjectAltName: '551d11',
  ecPublicKey: '2a8648ce3d0201',
  prime256v1: '2a8648ce3d030107',
};

export interface CsrFacts {
  cn: string | null;
  names: string[];
  spki: Buffer;
}

/** PKCS#10 read and checked by hand: structure, OIDs, P-256 key, the signature over the request info. */
export function checkCsr(der: Buffer): CsrFacts {
  const top = tlvAt(der);
  if (top.tag !== 0x30 || top.end !== der.length) throw new Error('csr: not one SEQUENCE');
  const [info, alg, sig] = tlvKids(top.content);
  if (!info || info.tag !== 0x30 || !alg || !sig || sig.tag !== 0x03) throw new Error('csr: shape');
  const algOid = tlvKids(alg.content)[0];
  if (algOid.tag !== 0x06 || algOid.content.toString('hex') !== HEX.ecdsaWithSHA256) throw new Error('csr: signature algorithm');
  const [ver, subject, spki, attrs] = tlvKids(info.content);
  if (ver.raw.toString('hex') !== '020100') throw new Error('csr: version');
  // subjectPublicKeyInfo: ecPublicKey + prime256v1
  const [spkiAlg] = tlvKids(spki.content);
  const [keyOid, curveOid] = tlvKids(spkiAlg.content);
  if (keyOid.content.toString('hex') !== HEX.ecPublicKey || curveOid.content.toString('hex') !== HEX.prime256v1) throw new Error('csr: key is not P-256');
  const pub = crypto.createPublicKey({ key: spki.raw, format: 'der', type: 'spki' });
  if (sig.content[0] !== 0) throw new Error('csr: unused bits');
  if (!crypto.verify('sha256', info.raw, { key: pub, dsaEncoding: 'der' }, sig.content.subarray(1))) throw new Error('csr: bad signature');
  let cn: string | null = null;
  for (const rdn of tlvKids(subject.content)) {
    for (const atv of tlvKids(rdn.content)) {
      const [t, v] = tlvKids(atv.content);
      if (t.content.toString('hex') === HEX.commonName) cn = v.content.toString('utf8');
    }
  }
  if (attrs?.tag !== 0xa0) throw new Error('csr: no attributes [0]');
  const names: string[] = [];
  for (const attr of tlvKids(attrs.content)) {
    const [t, values] = tlvKids(attr.content);
    if (t.content.toString('hex') !== HEX.extensionRequest) continue;
    for (const exts of tlvKids(values.content)) {
      for (const ext of tlvKids(exts.content)) {
        const parts = tlvKids(ext.content);
        if (parts[0].content.toString('hex') !== HEX.subjectAltName) continue;
        const octets = parts[parts.length - 1];
        for (const gn of tlvKids(tlvAt(octets.content).content)) if (gn.tag === 0x82) names.push(gn.content.toString('ascii'));
      }
    }
  }
  return { cn, names, spki: Buffer.from(spki.raw) };
}

// ---------- a test CA issuing real certificates ---------------------------------------------------------------

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const b: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
const t = (tag: number, c: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(c.length), c]);
const sq = (...x: Buffer[]): Buffer => t(0x30, Buffer.concat(x));
const oidHex = (h: string): Buffer => t(0x06, Buffer.from(h, 'hex'));
function timeDer(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHMMSS
  return d.getUTCFullYear() < 2050 ? t(0x17, Buffer.from(`${iso.slice(2)}Z`)) : t(0x18, Buffer.from(`${iso}Z`));
}
function name(cn: string): Buffer {
  return sq(t(0x31, sq(oidHex(HEX.commonName), t(0x0c, Buffer.from(cn)))));
}
function sign(tbs: Buffer, key: crypto.KeyObject): Buffer {
  const s = crypto.sign('sha256', tbs, { key, dsaEncoding: 'der' });
  return sq(tbs, sq(oidHex(HEX.ecdsaWithSHA256)), t(0x03, Buffer.concat([Buffer.from([0]), s])));
}
export function pem(der: Buffer): string {
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}

export interface TestCa {
  key: crypto.KeyObject;
  name: Buffer;
  certPem: string;
}

export function makeCa(cn = 'QED Test CA'): TestCa {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const basic = sq(oidHex('551d13'), t(0x01, Buffer.from([0xff])), t(0x04, sq(t(0x01, Buffer.from([0xff])))));
  const tbs = sq(
    t(0xa0, t(0x02, Buffer.from([2]))),
    t(0x02, Buffer.from([1])),
    sq(oidHex(HEX.ecdsaWithSHA256)),
    name(cn),
    sq(timeDer(new Date('2020-01-01T00:00:00Z')), timeDer(new Date('2049-01-01T00:00:00Z'))),
    name(cn),
    spki,
    t(0xa3, sq(basic)),
  );
  return { key: privateKey, name: name(cn), certPem: pem(sign(tbs, privateKey)) };
}

/** A leaf for `spki` naming `names` (SAN), signed by the CA. */
export function issueLeaf(ca: TestCa, o: { spki: Buffer; names: string[]; notBefore: Date; notAfter: Date }): string {
  const serial = crypto.randomBytes(12);
  // positive and minimal: a first byte of 0x00 would be padding OpenSSL refuses («illegal padding», 1 in 256 certificates)
  serial[0] = (serial[0] & 0x3f) | 0x40;
  const san = sq(oidHex(HEX.subjectAltName), t(0x04, sq(...o.names.map((n) => t(0x82, Buffer.from(n, 'ascii'))))));
  const tbs = sq(
    t(0xa0, t(0x02, Buffer.from([2]))),
    t(0x02, serial),
    sq(oidHex(HEX.ecdsaWithSHA256)),
    ca.name,
    sq(timeDer(o.notBefore), timeDer(o.notAfter)),
    sq(),
    o.spki,
    t(0xa3, sq(san)),
  );
  return pem(sign(tbs, ca.key));
}

/** A self-signed certificate + key for `domain` (a certificate already in tls/). */
export function selfSigned(domain: string, notBefore: Date, notAfter: Date): { certPem: string; keyPem: string } {
  const ca = makeCa('QED Old CA');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const certPem = issueLeaf(ca, { spki: publicKey.export({ type: 'spki', format: 'der' }), names: [domain], notBefore, notAfter }) + ca.certPem;
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

/** Ephemeral TLS cert+key for tests (no static private keys committed in git). */
export function testTlsCert(names: readonly string[] = ['qed.test', 'localhost']): { cert: string; key: string } {
  const ca = makeCa('QED Test CA');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const notBefore = new Date(Date.now() - 86_400_000);
  const notAfter = new Date(Date.now() + 10 * 365 * 86_400_000);
  const cert = issueLeaf(ca, { spki: publicKey.export({ type: 'spki', format: 'der' }), names: [...names], notBefore, notAfter }) + ca.certPem;
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

// ---------- JWS by hand ------------------------------------------------------------------------------------------

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

/** RFC 7638 thumbprint of a P-256 JWK, written out by hand. */
export function thumbOf(jwk: { crv?: string; kty?: string; x?: string; y?: string }): string {
  return crypto.createHash('sha256').update(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`).digest('base64url');
}

export function signJws(key: crypto.KeyObject, header: Record<string, unknown>, payload: unknown | null): string {
  const p = b64u(JSON.stringify(header));
  const pl = payload === null ? '' : b64u(JSON.stringify(payload));
  const s = crypto.sign('sha256', Buffer.from(`${p}.${pl}`), { key, dsaEncoding: 'ieee-p1363' });
  return JSON.stringify({ protected: p, payload: pl, signature: b64u(s) });
}

/** A failed fetch as undici gives it — its message even carries the URL (the key in it must not leak). */
export function fetchFailed(url: string, code = 'ECONNRESET'): TypeError {
  return new TypeError(`fetch failed: ${url}`, { cause: Object.assign(new Error(`read ${code}`), { code }) });
}

// ---------- the ACME server ------------------------------------------------------------------------------------

export type AcmeRoute = 'dir' | 'nonce' | 'newAccount' | 'account' | 'newOrder' | 'order' | 'authz' | 'chall' | 'finalize' | 'cert';
/** Instead of the normal answer: a ready Response, 'drop' — the request never arrives, 'lose' — handled, answer lost. */
export type AcmeInjection = Response | 'drop' | 'lose' | (() => Response | 'drop' | 'lose');

interface Acc {
  url: string;
  key: crypto.KeyObject;
  thumb: string;
  status: 'valid' | 'deactivated';
}
interface Az {
  url: string;
  account: string;
  name: string;
  status: 'pending' | 'valid' | 'invalid';
  token: string;
  chUrl: string;
  chStatus: 'pending' | 'processing' | 'valid' | 'invalid';
  error?: Record<string, unknown>;
  readsUntilCheck: number;
}
interface Ord {
  id: number;
  url: string;
  account: string;
  names: string[];
  authz: string[];
  final?: 'processing' | 'valid' | 'invalid';
  pollsLeft: number;
  certPem?: string;
  csr?: CsrFacts;
}

export interface Signed {
  route: AcmeRoute;
  url: string;
  kid?: string;
  jwk: boolean;
  /** null — POST-as-GET */
  payload: unknown;
}

const PFX = 'urn:ietf:params:acme:error:';

export class FakeAcme {
  readonly base: string;
  readonly ca = makeCa();
  readonly directoryUrl: string;
  /** every signed request that passed the checks */
  readonly signed: Signed[] = [];
  readonly validations: Array<{ name: string; ok: boolean }> = [];
  accounts = new Map<string, Acc>();
  private nonces = new Set<string>();
  private orders = new Map<string, Ord>();
  private authzs = new Map<string, Az>();
  private seq = 0;
  issued = 0;
  /** every n-th signed request is refused with badNonce (0 — never) */
  rejectNonceEvery = 0;
  private signedCount = 0;
  /** a valid authorization of the account for the name is reused by new orders (the order comes `ready`) */
  reuseAuthz = false;
  /** authorization reads before the triggered challenge is checked */
  readsUntilCheck = 1;
  /** order reads that still show `processing` after finalize */
  processingPolls = 1;
  /** the challenge check fails with this problem whatever DNS shows */
  failValidation: { type: string; detail: string } | null = null;
  /** certificates are issued for another key (a broken CA) */
  wrongKeyCert = false;
  validityDays = 90;
  private injections = new Map<AcmeRoute, AcmeInjection[]>();

  constructor(
    private readonly o: { txt: (fqdn: string) => string[]; now: () => Date; base?: string },
  ) {
    this.base = o.base ?? 'https://acme.test';
    this.directoryUrl = `${this.base}/dir`;
  }

  inject(route: AcmeRoute, ...items: AcmeInjection[]): void {
    this.injections.set(route, [...(this.injections.get(route) ?? []), ...items]);
  }

  count(route: AcmeRoute): number {
    return this.signed.filter((s) => s.route === route).length;
  }

  deactivate(url: string): void {
    const a = this.accounts.get(url);
    if (a) a.status = 'deactivated';
  }

  /** Forgets every account (a reset server). */
  reset(): void {
    this.accounts.clear();
  }

  private nonce(): string {
    const n = crypto.randomBytes(16).toString('base64url');
    this.nonces.add(n);
    return n;
  }

  private json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'replay-nonce': this.nonce(), ...headers } });
  }

  problem(status: number, type: string, detail: string, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify({ type: `${PFX}${type}`, detail, status }), {
      status,
      headers: { 'content-type': 'application/problem+json', 'replay-nonce': this.nonce(), ...headers },
    });
  }

  private route(method: string, path: string): AcmeRoute | null {
    if (path === '/dir' && method === 'GET') return 'dir';
    if (path === '/nonce') return 'nonce';
    if (method !== 'POST') return null;
    if (path === '/acct') return 'newAccount';
    if (/^\/acct\/\d+$/.test(path)) return 'account';
    if (path === '/order') return 'newOrder';
    if (/^\/order\/\d+$/.test(path)) return 'order';
    if (/^\/authz\/\d+$/.test(path)) return 'authz';
    if (/^\/chall\/\d+$/.test(path)) return 'chall';
    if (/^\/finalize\/\d+$/.test(path)) return 'finalize';
    if (/^\/cert\/\d+$/.test(path)) return 'cert';
    return null;
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init.method ?? 'GET').toUpperCase();
    const u = new URL(url);
    if (`${u.protocol}//${u.host}` !== this.base) throw fetchFailed(url, 'ENOTFOUND');
    const route = this.route(method, u.pathname);
    if (!route) return new Response('not found', { status: 404 });
    const inj = this.injections.get(route)?.shift();
    const item = typeof inj === 'function' ? inj() : inj;
    if (item === 'drop') throw fetchFailed(url);
    if (item instanceof Response) return item;
    const res = await this.handle(route, method, url, init);
    if (item === 'lose') throw fetchFailed(url);
    return res;
  };

  private async handle(route: AcmeRoute, method: string, url: string, init: RequestInit): Promise<Response> {
    if (route === 'dir') {
      return Response.json({
        newNonce: `${this.base}/nonce`,
        newAccount: `${this.base}/acct`,
        newOrder: `${this.base}/order`,
        revokeCert: `${this.base}/revoke`,
        keyChange: `${this.base}/key-change`,
        meta: { termsOfService: `${this.base}/terms` },
      });
    }
    if (route === 'nonce') return new Response(null, { status: method === 'HEAD' ? 200 : 204, headers: { 'replay-nonce': this.nonce(), 'cache-control': 'no-store' } });

    // ---- JWS checks
    const headers = new Headers(init.headers);
    if (headers.get('content-type') !== 'application/jose+json') return this.problem(415, 'malformed', 'content-type must be application/jose+json');
    let jws: { protected?: unknown; payload?: unknown; signature?: unknown };
    try {
      jws = JSON.parse(String(init.body));
    } catch {
      return this.problem(400, 'malformed', 'body is not JSON');
    }
    if (typeof jws.protected !== 'string' || typeof jws.payload !== 'string' || typeof jws.signature !== 'string') return this.problem(400, 'malformed', 'not a flattened JWS');
    const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (header.alg !== 'ES256') return this.problem(400, 'badSignatureAlgorithm', `alg ${String(header.alg)}`);
    if (header.url !== url) return this.problem(400, 'unauthorized', `url header ${String(header.url)} != ${url}`);
    if (typeof header.nonce !== 'string' || !this.nonces.delete(header.nonce)) return this.problem(400, 'badNonce', 'JWS has an invalid anti-replay nonce');
    this.signedCount++;
    if (this.rejectNonceEvery > 0 && this.signedCount % this.rejectNonceEvery === 0) return this.problem(400, 'badNonce', 'JWS has an invalid anti-replay nonce (injected)');
    const hasJwk = header.jwk !== undefined;
    const hasKid = header.kid !== undefined;
    if (hasJwk === hasKid) return this.problem(400, 'malformed', 'exactly one of jwk and kid');
    let key: crypto.KeyObject;
    let acc: Acc | undefined;
    if (hasJwk) {
      const jwk = header.jwk as Record<string, unknown>;
      if ('d' in jwk) return this.problem(400, 'malformed', 'private key material in jwk');
      if (route !== 'newAccount') return this.problem(400, 'malformed', 'jwk only for newAccount');
      key = crypto.createPublicKey({ key: jwk as crypto.webcrypto.JsonWebKey, format: 'jwk' });
    } else {
      acc = this.accounts.get(String(header.kid));
      if (!acc) return this.problem(400, 'accountDoesNotExist', 'No account found for kid');
      if (route === 'newAccount') return this.problem(400, 'malformed', 'newAccount needs jwk');
      key = acc.key;
    }
    const sig = Buffer.from(jws.signature, 'base64url');
    if (sig.length !== 64) return this.problem(400, 'malformed', 'ES256 signature must be 64 bytes (IEEE P1363)');
    if (!crypto.verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key, dsaEncoding: 'ieee-p1363' }, sig)) {
      return this.problem(400, 'malformed', 'JWS verification error');
    }
    const payload = jws.payload === '' ? null : (JSON.parse(Buffer.from(jws.payload, 'base64url').toString('utf8')) as unknown);
    this.signed.push({ route, url, kid: hasKid ? String(header.kid) : undefined, jwk: hasJwk, payload });
    if (acc && acc.status !== 'valid') return this.problem(403, 'unauthorized', 'Account has been deactivated');

    switch (route) {
      case 'newAccount':
        return this.newAccount(header.jwk as crypto.webcrypto.JsonWebKey, key, payload);
      case 'newOrder':
        return this.newOrder(acc!, payload);
      case 'order': {
        const o = this.orders.get(url);
        if (!o || o.account !== acc!.url) return this.problem(404, 'malformed', 'no such order');
        if (payload !== null) return this.problem(400, 'malformed', 'POST-as-GET must have an empty payload');
        return this.json(200, this.orderJson(o, true));
      }
      case 'authz': {
        const a = this.authzs.get(url);
        if (!a || a.account !== acc!.url) return this.problem(404, 'malformed', 'no such authorization');
        if (payload !== null) return this.problem(400, 'malformed', 'POST-as-GET must have an empty payload');
        if (a.chStatus === 'processing' && a.readsUntilCheck-- <= 0) this.check(a);
        return this.json(200, this.authzJson(a));
      }
      case 'chall': {
        const a = [...this.authzs.values()].find((x) => x.chUrl === url);
        if (!a || a.account !== acc!.url) return this.problem(404, 'malformed', 'no such challenge');
        if (!payload || typeof payload !== 'object' || Object.keys(payload).length) return this.problem(400, 'malformed', 'challenge POST must carry {}');
        if (a.chStatus === 'pending') {
          a.chStatus = 'processing';
          a.readsUntilCheck = this.readsUntilCheck;
        }
        return this.json(200, { type: 'dns-01', url: a.chUrl, token: a.token, status: a.chStatus }, { link: `<${a.url}>;rel="up"` });
      }
      case 'finalize':
        return this.finalize(acc!, url, payload);
      case 'cert': {
        const o = [...this.orders.values()].find((x) => `${this.base}/cert/${x.id}` === url);
        if (!o?.certPem || o.account !== acc!.url) return this.problem(404, 'malformed', 'no such certificate');
        if (payload !== null) return this.problem(400, 'malformed', 'POST-as-GET must have an empty payload');
        if (headers.get('accept') !== 'application/pem-certificate-chain') return this.problem(406, 'malformed', 'accept');
        return new Response(o.certPem, { status: 200, headers: { 'content-type': 'application/pem-certificate-chain', 'replay-nonce': this.nonce() } });
      }
      default:
        return this.problem(404, 'malformed', 'unknown');
    }
  }

  private newAccount(jwk: crypto.webcrypto.JsonWebKey, key: crypto.KeyObject, payload: unknown): Response {
    const p = (payload ?? {}) as { termsOfServiceAgreed?: unknown; onlyReturnExisting?: unknown };
    const thumb = thumbOf(jwk as { crv?: string; kty?: string; x?: string; y?: string });
    const existing = [...this.accounts.values()].find((a) => a.thumb === thumb);
    if (existing) {
      if (existing.status !== 'valid') return this.problem(403, 'unauthorized', 'An account with the provided public key exists but is deactivated');
      return this.json(200, { status: 'valid', orders: `${existing.url}/orders` }, { location: existing.url });
    }
    if (p.onlyReturnExisting === true) return this.problem(400, 'accountDoesNotExist', 'unable to find existing account');
    if (p.termsOfServiceAgreed !== true) return this.problem(403, 'userActionRequired', 'must agree to terms of service');
    const url = `${this.base}/acct/${++this.seq}`;
    this.accounts.set(url, { url, key, thumb, status: 'valid' });
    return this.json(201, { status: 'valid', orders: `${url}/orders` }, { location: url });
  }

  private newOrder(acc: Acc, payload: unknown): Response {
    const ids = (payload as { identifiers?: Array<{ type?: unknown; value?: unknown }> } | null)?.identifiers;
    if (!Array.isArray(ids) || !ids.length || ids.some((i) => i.type !== 'dns' || typeof i.value !== 'string')) return this.problem(400, 'malformed', 'identifiers');
    const names = ids.map((i) => String(i.value));
    const id = ++this.seq;
    const authz = names.map((n) => {
      const reuse = this.reuseAuthz ? [...this.authzs.values()].find((a) => a.account === acc.url && a.name === n && a.status === 'valid') : undefined;
      if (reuse) return reuse.url;
      const aid = ++this.seq;
      const a: Az = {
        url: `${this.base}/authz/${aid}`,
        account: acc.url,
        name: n,
        status: 'pending',
        token: crypto.randomBytes(32).toString('base64url'),
        chUrl: `${this.base}/chall/${aid}`,
        chStatus: 'pending',
        readsUntilCheck: 0,
      };
      this.authzs.set(a.url, a);
      return a.url;
    });
    const o: Ord = { id, url: `${this.base}/order/${id}`, account: acc.url, names, authz, pollsLeft: 0 };
    this.orders.set(o.url, o);
    return this.json(201, this.orderJson(o, false), { location: o.url });
  }

  private check(a: Az): void {
    const acc = this.accounts.get(a.account)!;
    const want = crypto.createHash('sha256').update(`${a.token}.${acc.thumb}`).digest('base64url');
    const fqdn = `_acme-challenge.${a.name}`;
    const seen = this.o.txt(fqdn);
    let ok = seen.includes(want);
    let error: Record<string, unknown> | undefined;
    if (this.failValidation) {
      ok = false;
      error = { type: `${PFX}${this.failValidation.type}`, detail: this.failValidation.detail, status: 403 };
    } else if (!ok) {
      error = { type: `${PFX}unauthorized`, detail: seen.length ? `Incorrect TXT record "${seen[0]}" found at ${fqdn}` : `No TXT record found at ${fqdn}`, status: 403 };
    }
    a.chStatus = ok ? 'valid' : 'invalid';
    a.status = ok ? 'valid' : 'invalid';
    a.error = error;
    this.validations.push({ name: a.name, ok });
  }

  private orderJson(o: Ord, read: boolean): Record<string, unknown> {
    let status: string;
    if (o.final) {
      if (o.final === 'processing' && read && o.pollsLeft-- <= 0) o.final = 'valid';
      status = o.final;
    } else {
      const az = o.authz.map((u) => this.authzs.get(u)!);
      status = az.some((a) => a.status === 'invalid') ? 'invalid' : az.every((a) => a.status === 'valid') ? 'ready' : 'pending';
    }
    const bad = status === 'invalid' ? o.authz.map((u) => this.authzs.get(u)!).find((a) => a.error) : undefined;
    return {
      status,
      expires: new Date(this.o.now().getTime() + 7 * 86_400_000).toISOString(),
      identifiers: o.names.map((value) => ({ type: 'dns', value })),
      authorizations: o.authz,
      finalize: `${this.base}/finalize/${o.id}`,
      ...(status === 'valid' ? { certificate: `${this.base}/cert/${o.id}` } : {}),
      ...(bad ? { error: bad.error } : {}),
    };
  }

  private authzJson(a: Az): Record<string, unknown> {
    return {
      status: a.status,
      expires: new Date(this.o.now().getTime() + 7 * 86_400_000).toISOString(),
      identifier: { type: 'dns', value: a.name },
      challenges: [
        { type: 'http-01', url: `${a.chUrl}-http`, token: a.token, status: 'pending' },
        { type: 'dns-01', url: a.chUrl, token: a.token, status: a.chStatus, ...(a.error ? { error: a.error } : {}) },
      ],
    };
  }

  private finalize(acc: Acc, url: string, payload: unknown): Response {
    const o = [...this.orders.values()].find((x) => `${this.base}/finalize/${x.id}` === url);
    if (!o || o.account !== acc.url) return this.problem(404, 'malformed', 'no such order');
    const status = this.orderJson(o, false).status;
    if (status !== 'ready') return this.problem(403, 'orderNotReady', `Order's status ("${String(status)}") is not acceptable for finalization`);
    const csrB64 = (payload as { csr?: unknown } | null)?.csr;
    if (typeof csrB64 !== 'string' || !/^[A-Za-z0-9_-]+$/.test(csrB64)) return this.problem(400, 'malformed', 'csr must be base64url');
    let csr: CsrFacts;
    try {
      csr = checkCsr(Buffer.from(csrB64, 'base64url'));
    } catch (e) {
      return this.problem(400, 'badCSR', (e as Error).message);
    }
    const want = [...o.names].sort().join(',');
    if ([...new Set(csr.names)].sort().join(',') !== want) return this.problem(400, 'badCSR', `CSR names ${csr.names.join(',')} != order ${want}`);
    if (csr.cn !== null && !o.names.includes(csr.cn)) return this.problem(400, 'badCSR', 'CN not among the names');
    o.csr = csr;
    const now = this.o.now();
    const spki = this.wrongKeyCert ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }) : csr.spki;
    o.certPem = issueLeaf(this.ca, { spki, names: o.names, notBefore: now, notAfter: new Date(now.getTime() + this.validityDays * 86_400_000) }) + this.ca.certPem;
    this.issued++;
    o.final = 'processing';
    o.pollsLeft = this.processingPolls;
    return this.json(200, this.orderJson(o, false), { location: o.url });
  }
}

// ---------- NameSilo -----------------------------------------------------------------------------------------

export interface NsRecord {
  id: string;
  type: string;
  host: string;
  value: string;
  ttl: number;
  /** clock time it was added */
  at: number;
}

export type NsInjection = 'drop' | Response | { code: number | string; detail: string };

export class FakeNameSilo {
  key = 'a1b2c3d4e5f60718293a4b5c';
  zone = 'example.com';
  records: NsRecord[] = [];
  calls: Array<{ op: string; params: Record<string, string> }> = [];
  acceptCaa = false;
  /** NameSilo's JSON comes from XML: one record as an object */
  singleAsObject = true;
  codeAsString = false;
  /** the zone's name servers and how long each takes to show a new record (ms) */
  servers = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
  delays = [0, 0, 0];
  /** servers that do not answer at all */
  down = new Set<string>();
  /** this many next NS lookups fail */
  nsFailures = 0;
  private injections = new Map<string, NsInjection[]>();

  constructor(private readonly clock: Clock) {}

  inject(op: string, ...items: NsInjection[]): void {
    this.injections.set(op, [...(this.injections.get(op) ?? []), ...items]);
  }

  add(type: string, host: string, value: string, at = this.clock.t): NsRecord {
    const r = { id: crypto.randomBytes(16).toString('hex'), type, host, value, ttl: 3600, at };
    this.records.push(r);
    return r;
  }

  ops(op?: string): Array<{ op: string; params: Record<string, string> }> {
    return op ? this.calls.filter((c) => c.op === op) : this.calls;
  }

  private reply(op: string, code: number | string, detail: string, extra: Record<string, unknown> = {}): Response {
    return Response.json({ request: { operation: op, ip: '203.0.113.7' }, reply: { code, detail, ...extra } });
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== 'www.namesilo.com' || !url.pathname.startsWith('/api/')) throw fetchFailed(url.toString(), 'ENOTFOUND');
    if ((init.method ?? 'GET').toUpperCase() !== 'GET') return new Response('GET only', { status: 405 });
    const op = url.pathname.slice('/api/'.length);
    const params = Object.fromEntries(url.searchParams.entries());
    this.calls.push({ op, params });
    const inj = this.injections.get(op)?.shift();
    if (inj === 'drop') throw fetchFailed(url.toString());
    if (inj instanceof Response) return inj;
    if (inj) return this.reply(op, inj.code, inj.detail);
    const ok = (extra: Record<string, unknown> = {}): Response => this.reply(op, this.codeAsString ? '300' : 300, 'success', extra);
    if (params.version !== '1' || params.type !== 'json') return this.reply(op, 105, 'Invalid API type');
    if (params.key !== this.key) return this.reply(op, 110, 'Invalid API Key');
    if (params.domain !== this.zone) return this.reply(op, 200, 'Domain is not active, or does not belong to this user');
    const full = (h: string): string => (h ? `${h}.${this.zone}` : this.zone);
    switch (op) {
      case 'dnsListRecords': {
        const rr = this.records.map((r) => ({ record_id: r.id, type: r.type, host: r.host, value: r.value, ttl: String(r.ttl), distance: 0 }));
        return ok(rr.length === 0 ? {} : { resource_record: rr.length === 1 && this.singleAsObject ? rr[0] : rr });
      }
      case 'dnsAddRecord': {
        const allowed = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', ...(this.acceptCaa ? ['CAA'] : [])];
        if (!allowed.includes(params.rrtype)) return this.reply(op, 280, `Invalid rrtype ${params.rrtype} (key ${params.key})`);
        if (!(Number(params.rrttl) >= 3600)) return this.reply(op, 280, 'TTL must be at least 3600');
        const r = this.add(params.rrtype, full(params.rrhost ?? ''), params.rrvalue ?? '');
        r.ttl = Number(params.rrttl);
        return ok({ record_id: r.id });
      }
      case 'dnsUpdateRecord': {
        const r = this.records.find((x) => x.id === params.rrid);
        if (!r) return this.reply(op, 280, 'Invalid resource record ID');
        r.value = params.rrvalue ?? '';
        r.host = full(params.rrhost ?? '');
        r.ttl = Number(params.rrttl) || 3600;
        r.at = this.clock.t;
        r.id = crypto.randomBytes(16).toString('hex'); // NameSilo gives the record a new id
        return ok({ record_id: r.id });
      }
      case 'dnsDeleteRecord': {
        const i = this.records.findIndex((x) => x.id === params.rrid);
        if (i < 0) return this.reply(op, 280, 'Invalid resource record ID');
        this.records.splice(i, 1);
        return ok();
      }
      default:
        return this.reply(op, 107, 'Invalid API operation');
    }
  };

  /** TXT values of `fqdn` one name server shows now. */
  txtOn(server: string, fqdn: string): string[] {
    const i = this.servers.indexOf(server);
    return this.records.filter((r) => r.type === 'TXT' && r.host === fqdn && this.clock.t - r.at >= (this.delays[i] ?? 0)).map((r) => r.value);
  }

  /** What a CA asking every name server sees: values every answering server shows. */
  visibleEverywhere(fqdn: string): string[] {
    const up = this.servers.filter((s) => !this.down.has(s));
    if (!up.length) return [];
    const lists = up.map((s) => this.txtOn(s, fqdn));
    return lists[0].filter((v) => lists.every((l) => l.includes(v)));
  }

  lookup(): NsLookup {
    return {
      nameServers: async () => {
        if (this.nsFailures > 0) {
          this.nsFailures--;
          throw Object.assign(new Error('queryNs ETIMEOUT'), { code: 'ETIMEOUT' });
        }
        return [...this.servers];
      },
      txtAt: async (server, fqdn) => {
        if (this.down.has(server)) throw Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' });
        return this.txtOn(server, fqdn);
      },
    };
  }
}

// ---------- Cloudflare ---------------------------------------------------------------------------------------------

export interface CfRecord {
  id: string;
  type: string;
  /** the full name */
  name: string;
  /** TXT — as Cloudflare stores it: quoted; CAA — `0 issue "…"` made from `data` */
  content: string;
  ttl: number;
  proxied: boolean;
  data?: { flags: number; tag: string; value: string };
  /** clock time it was added or changed */
  at: number;
}

export type CfInjection = 'drop' | Response;
export type CfRoute = 'verify' | 'zones' | 'list' | 'add' | 'update' | 'remove';

/** CAA records Cloudflare adds itself under Universal SSL (developers.cloudflare.com/ssl/edge-certificates/caa-records). */
export const CLOUDFLARE_AUTO_CAA: CaaAnswer[] = [
  { critical: 0, issue: 'pki.goog; cansignhttpexchanges=yes' },
  { critical: 0, issuewild: 'pki.goog; cansignhttpexchanges=yes' },
  { critical: 0, issue: 'letsencrypt.org' },
  { critical: 0, issuewild: 'letsencrypt.org' },
  { critical: 0, issue: 'ssl.com' },
  { critical: 0, issuewild: 'ssl.com' },
  { critical: 0, issue: 'sectigo.com' },
  { critical: 0, issuewild: 'sectigo.com' },
];

/**
 * Cloudflare API v4 over an in-memory zone, with the answers seen live for a token it does not take (04.11.2026):
 * verify 401/1000, /zones 403/9109, dns_records 401/10000, a malformed header 400/6003 with 6111 in `error_chain`.
 * A token without the right to change records gets 403/10000 on writes [hypothesis — not seen live].
 */
export class FakeCloudflare {
  static readonly base = 'https://api.cloudflare.com/client/v4';
  token = 'cf_Tok3n_0123456789abcdefghijABCDEFGHIJ';
  zone = 'example.com';
  zoneId = '023e105f4ecef8ad9ca31a8372d0c353';
  zoneStatus = 'active';
  /** the token sees the zone (`/zones?name=` lists it) */
  zoneVisible = true;
  /** /zones refuses a live token without Zone Read: 403/9109 [hypothesis — the other way an empty list, `zoneVisible`] */
  zonesForbidden = false;
  /** the token may change records */
  canWrite = true;
  /** /user/tokens/verify: what it says of the token; 'account' — a token of an account, unknown there (401/1000) */
  tokenStatus: 'active' | 'expired' | 'disabled' | 'account' = 'active';
  /** Universal SSL: once the name has any CAA record, public DNS shows Cloudflare's CAs next to it */
  universalSsl = false;
  /** records per page at most (Cloudflare: 100 by default) */
  perPage = 100;
  records: CfRecord[] = [];
  calls: Array<{ route: CfRoute; method: string; url: URL; auth: string | null; body: Record<string, unknown> | null }> = [];
  servers = ['10.1.0.1', '10.1.0.2'];
  delays = [0, 0];
  private injections = new Map<CfRoute, CfInjection[]>();
  private seq = 0;

  constructor(private readonly clock: Clock) {}

  inject(route: CfRoute, ...items: CfInjection[]): void {
    this.injections.set(route, [...(this.injections.get(route) ?? []), ...items]);
  }

  ops(route?: CfRoute): FakeCloudflare['calls'] {
    return route ? this.calls.filter((c) => c.route === route) : this.calls;
  }

  add(type: string, name: string, content: string, more: Partial<CfRecord> = {}): CfRecord {
    const r: CfRecord = { id: `rec${++this.seq}${crypto.randomBytes(6).toString('hex')}`, type, name, content, ttl: 1, proxied: false, at: this.clock.t, ...more };
    this.records.push(r);
    return r;
  }

  private json(status: number, body: unknown): Response {
    return Response.json(body, { status });
  }
  private ok(result: unknown, info?: Record<string, number>): Response {
    return this.json(200, { success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
  }
  private err(status: number, code: number, message: string, chain?: Array<{ code: number; message: string }>): Response {
    return this.json(status, { success: false, errors: [{ code, message, ...(chain ? { error_chain: chain } : {}) }], messages: [], result: null });
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!url.href.startsWith(`${FakeCloudflare.base}/`)) throw fetchFailed(url.toString(), 'ENOTFOUND');
    const method = (init.method ?? 'GET').toUpperCase();
    const path = url.pathname.slice(new URL(FakeCloudflare.base).pathname.length);
    const headers = new Headers(init.headers);
    const auth = headers.get('authorization');
    let body: Record<string, unknown> | null = null;
    if (typeof init.body === 'string') body = JSON.parse(init.body) as Record<string, unknown>;
    const zonePath = `/zones/${this.zoneId}/dns_records`;
    const route: CfRoute | null =
      path === '/user/tokens/verify'
        ? 'verify'
        : path === '/zones'
          ? 'zones'
          : path === zonePath && method === 'GET'
            ? 'list'
            : path === zonePath && method === 'POST'
              ? 'add'
              : path.startsWith(`${zonePath}/`) && method === 'PATCH'
                ? 'update'
                : path.startsWith(`${zonePath}/`) && method === 'DELETE'
                  ? 'remove'
                  : null;
    if (!route) return this.err(404, 7003, `Could not route to ${path}, perhaps your object identifier is invalid?`);
    this.calls.push({ route, method, url, auth, body });
    const inj = this.injections.get(route)?.shift();
    if (inj === 'drop') throw fetchFailed(url.toString());
    if (inj instanceof Response) return inj;
    if (!auth) return this.err(400, 1001, 'Missing "Authorization" header');
    const m = /^Bearer (\S+)$/.exec(auth);
    if (!m || m[1].length < 20) return this.err(400, 6003, 'Invalid request headers', [{ code: 6111, message: 'Invalid format for Authorization header' }]);
    const good = m[1] === this.token;
    if (route === 'verify') {
      if (!good || this.tokenStatus === 'account') return this.err(401, 1000, 'Invalid API Token');
      return this.ok({ id: 'tok1', status: this.tokenStatus });
    }
    if (route === 'zones') {
      if (!good) return this.err(403, 9109, 'Invalid access token');
      if (this.zonesForbidden) return this.err(403, 9109, 'Unauthorized to access requested resource');
      const name = url.searchParams.get('name');
      const all = this.zoneVisible ? [{ id: this.zoneId, name: this.zone, status: this.zoneStatus }] : [];
      return this.ok(all.filter((z) => !name || z.name === name), { page: 1, per_page: 20, count: 1, total_count: 1, total_pages: 1 });
    }
    if (!good) return this.err(401, 10000, 'Authentication error');
    if (!this.zoneVisible) return this.err(403, 10000, 'Authentication error');
    if (route === 'list') {
      const page = Number(url.searchParams.get('page') ?? 1);
      const per = Math.min(Number(url.searchParams.get('per_page') ?? 100), this.perPage);
      const items = this.records.slice((page - 1) * per, page * per).map((r) => this.view(r));
      return this.ok(items, { page, per_page: per, count: items.length, total_count: this.records.length, total_pages: Math.max(1, Math.ceil(this.records.length / per)) });
    }
    if (!this.canWrite) return this.err(403, 10000, 'Authentication error');
    const id = route === 'add' ? '' : decodeURIComponent(path.slice(zonePath.length + 1));
    const rec = this.records.find((r) => r.id === id);
    if (route === 'remove') {
      if (!rec) return this.err(404, 81044, 'Record does not exist.');
      this.records.splice(this.records.indexOf(rec), 1);
      return this.ok({ id });
    }
    if (route === 'update' && !rec) return this.err(404, 81044, 'Record does not exist.');
    const b = body ?? {};
    const type = String(b.type ?? rec?.type ?? '').toUpperCase();
    const name = String(b.name ?? rec?.name ?? '').toLowerCase();
    const ttl = b.ttl === undefined ? (rec?.ttl ?? 1) : Number(b.ttl);
    if (!(ttl === 1 || (ttl >= 60 && ttl <= 86400))) return this.err(400, 9021, 'Invalid TTL. Must be between 60 and 86400 seconds, or 1 for Automatic.');
    if (!(name === this.zone || name.endsWith(`.${this.zone}`))) return this.err(400, 9007, 'Content for name must be a hostname within the zone');
    if ('proxied' in b && !['A', 'AAAA', 'CNAME'].includes(type)) return this.err(400, 9004, 'This record type cannot be proxied.');
    let content: string;
    let data: CfRecord['data'];
    if (type === 'CAA') {
      const d = (b.data ?? rec?.data) as CfRecord['data'] | undefined;
      if (!d || typeof d.tag !== 'string' || typeof d.value !== 'string') return this.err(400, 9101, 'CAA records need data');
      data = { flags: Number(d.flags) || 0, tag: d.tag, value: d.value };
      content = `${data.flags} ${data.tag} "${data.value}"`;
    } else {
      content = String(b.content ?? rec?.content ?? '');
      if (type === 'A' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(content)) return this.err(400, 9005, 'Content for A record must be a valid IPv4 address.');
      // Cloudflare stores TXT quoted: a bare value gets the quotes
      if (type === 'TXT' && !(content.startsWith('"') && content.endsWith('"'))) content = `"${content}"`;
    }
    const proxied = 'proxied' in b ? b.proxied === true : (rec?.proxied ?? false);
    const same = this.records.find((r) => r !== rec && r.type === type && r.name === name && r.content === content);
    if (same) return this.err(400, 81058, 'A record with the same settings already exists.');
    if (route === 'add') {
      const r = this.add(type, name, content, { ttl, proxied, ...(data ? { data } : {}) });
      return this.ok(this.view(r));
    }
    Object.assign(rec!, { type, name, content, ttl, proxied, at: this.clock.t, ...(data ? { data } : {}) });
    return this.ok(this.view(rec!));
  };

  private view(r: CfRecord): Record<string, unknown> {
    return { id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: r.proxied, proxiable: ['A', 'AAAA', 'CNAME'].includes(r.type), ...(r.data ? { data: r.data } : {}) };
  }

  /** TXT values of `fqdn` one name server shows now (without Cloudflare's quotes). */
  txtOn(server: string, fqdn: string): string[] {
    const i = this.servers.indexOf(server);
    return this.records
      .filter((r) => r.type === 'TXT' && r.name === fqdn && this.clock.t - r.at >= (this.delays[i] ?? 0))
      .map((r) => r.content.replace(/^"|"$/g, ''));
  }

  visibleEverywhere(fqdn: string): string[] {
    const lists = this.servers.map((s) => this.txtOn(s, fqdn));
    return lists[0].filter((v) => lists.every((l) => l.includes(v)));
  }

  /** The CAA of a name as public DNS gives it — with Cloudflare's own CAs under Universal SSL. */
  caaOf(fqdn: string): CaaAnswer[] {
    const own = this.records.filter((r) => r.type === 'CAA' && r.name === fqdn && r.data).map((r) => ({ critical: r.data!.flags, [r.data!.tag]: r.data!.value }) as CaaAnswer);
    return own.length && this.universalSsl ? [...own, ...CLOUDFLARE_AUTO_CAA] : own;
  }

  lookup(): NsLookup {
    return {
      nameServers: async () => [...this.servers],
      txtAt: async (server, fqdn) => this.txtOn(server, fqdn),
    };
  }
}

// ---------- public DNS -------------------------------------------------------------------------------------------

export class FakePublicDns implements PublicDns {
  a4 = new Map<string, string[]>();
  a6 = new Map<string, string[]>();
  caa = new Map<string, CaaAnswer[]>();
  /** host names of lookup4 */
  names = new Map<string, string>();
  down = new Set<string>();
  /** a per-server answer overriding the maps */
  override: ((server: string, kind: 'a4' | 'a6' | 'caa', host: string) => unknown[] | undefined) | null = null;

  private check(server: string, kind: string): void {
    if (this.down.has(server)) throw Object.assign(new Error(`query${kind} ETIMEOUT`), { code: 'ETIMEOUT' });
  }
  async resolve4(server: string, host: string): Promise<string[]> {
    this.check(server, 'A');
    return (this.override?.(server, 'a4', host) as string[] | undefined) ?? this.a4.get(host) ?? [];
  }
  async resolve6(server: string, host: string): Promise<string[]> {
    this.check(server, 'AAAA');
    return (this.override?.(server, 'a6', host) as string[] | undefined) ?? this.a6.get(host) ?? [];
  }
  async resolveCaa(server: string, host: string): Promise<CaaAnswer[]> {
    this.check(server, 'Caa');
    return (this.override?.(server, 'caa', host) as CaaAnswer[] | undefined) ?? this.caa.get(host) ?? [];
  }
  async lookup4(host: string): Promise<string> {
    const ip = this.names.get(host);
    if (!ip) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return ip;
  }
}

// ---------- a real name server on 127.0.0.1 (UDP), for the node:dns code paths --------------------------------

export interface DnsAnswer {
  a?: string[];
  aaaa?: string[];
  /** each record as its character-strings */
  txt?: string[][];
  caa?: Array<{ flags: number; tag: string; value: string }>;
  /** 0 NOERROR (default when an answer is given), 3 NXDOMAIN (default when none), 5 REFUSED… */
  rcode?: number;
}

export interface DnsServer {
  /** `127.0.0.1:<port>` — what Resolver.setServers takes */
  address: string;
  queries: Array<{ name: string; type: number }>;
  close(): Promise<void>;
}

function ipv6Bytes(a: string): Buffer {
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const tl = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - tl.length).fill('0'), ...tl] : h;
  return Buffer.from(groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; }));
}

/** Answers A, AAAA, TXT and CAA queries from `zone(name, type)`; undefined → NXDOMAIN. */
export async function startDnsServer(zone: (name: string, type: number) => DnsAnswer | undefined): Promise<DnsServer> {
  const sock = dgram.createSocket('udp4');
  const queries: Array<{ name: string; type: number }> = [];
  sock.on('message', (msg, rinfo) => {
    const id = msg.readUInt16BE(0);
    const rd = msg.readUInt16BE(2) & 0x0100;
    let p = 12;
    const labels: string[] = [];
    while (msg[p] !== 0) {
      labels.push(msg.subarray(p + 1, p + 1 + msg[p]).toString('ascii'));
      p += 1 + msg[p];
    }
    p += 1;
    const qtype = msg.readUInt16BE(p);
    p += 4;
    const question = msg.subarray(12, p);
    const name = labels.join('.').toLowerCase();
    queries.push({ name, type: qtype });
    const ans = zone(name, qtype);
    const rcode = ans ? (ans.rcode ?? 0) : 3;
    const rrs: Buffer[] = [];
    const rr = (type: number, rdata: Buffer): Buffer => {
      const b = Buffer.alloc(12);
      b.writeUInt16BE(0xc00c, 0);
      b.writeUInt16BE(type, 2);
      b.writeUInt16BE(1, 4);
      b.writeUInt32BE(60, 6);
      b.writeUInt16BE(rdata.length, 10);
      return Buffer.concat([b, rdata]);
    };
    if (ans && rcode === 0) {
      if (qtype === 1) for (const a of ans.a ?? []) rrs.push(rr(1, Buffer.from(a.split('.').map(Number))));
      if (qtype === 28) for (const a of ans.aaaa ?? []) rrs.push(rr(28, ipv6Bytes(a)));
      if (qtype === 16) for (const chunks of ans.txt ?? []) rrs.push(rr(16, Buffer.concat(chunks.map((c) => Buffer.concat([Buffer.from([Buffer.byteLength(c)]), Buffer.from(c)])))));
      if (qtype === 257) for (const c of ans.caa ?? []) rrs.push(rr(257, Buffer.concat([Buffer.from([c.flags, c.tag.length]), Buffer.from(c.tag), Buffer.from(c.value)])));
    }
    const h = Buffer.alloc(12);
    h.writeUInt16BE(id, 0);
    h.writeUInt16BE(0x8000 | 0x0400 | rd | rcode, 2);
    h.writeUInt16BE(1, 4);
    h.writeUInt16BE(rrs.length, 6);
    sock.send(Buffer.concat([h, question, ...rrs]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => sock.bind(0, '127.0.0.1', () => resolve()));
  return {
    address: `127.0.0.1:${sock.address().port}`,
    queries,
    close: () => new Promise<void>((resolve) => sock.close(() => resolve())),
  };
}

// ---------- smoke tests of the fakes -------------------------------------------------------------------------

describe('certificate test fakes', () => {
  const clock = new Clock();
  const acme = new FakeAcme({ txt: () => [], now: clock.now });
  const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const jwk = (() => {
    const j = crypto.createPublicKey(key).export({ format: 'jwk' });
    return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
  })();
  const nonce = async (): Promise<string> => (await acme.fetch(`${acme.base}/nonce`, { method: 'HEAD' })).headers.get('replay-nonce')!;
  const post = async (url: string, body: string): Promise<Response> =>
    acme.fetch(url, { method: 'POST', headers: { 'content-type': 'application/jose+json' }, body });

  it('verifies JWS signatures for real: a valid newAccount passes, a tampered payload does not', async () => {
    const url = `${acme.base}/acct`;
    const good = signJws(key, { alg: 'ES256', nonce: await nonce(), url, jwk }, { termsOfServiceAgreed: true });
    const r1 = await post(url, good);
    expect(r1.status).toBe(201);
    const parsed = JSON.parse(signJws(key, { alg: 'ES256', nonce: await nonce(), url, jwk }, { termsOfServiceAgreed: true })) as Record<string, string>;
    parsed.payload = Buffer.from(JSON.stringify({ termsOfServiceAgreed: true, contact: ['mailto:x@y.z'] })).toString('base64url');
    const r2 = await post(url, JSON.stringify(parsed));
    expect(r2.status).toBe(400);
    expect(((await r2.json()) as { detail: string }).detail).toMatch(/JWS verification error/);
  });

  it('refuses a reused nonce, an unknown kid and a DER signature', async () => {
    const url = `${acme.base}/order`;
    const n = await nonce();
    const acct = [...acme.accounts.keys()][0];
    const body = signJws(key, { alg: 'ES256', nonce: n, url, kid: acct }, { identifiers: [{ type: 'dns', value: 'a.test' }] });
    expect((await post(url, body)).status).toBe(201);
    const again = await post(url, body);
    expect(((await again.json()) as { type: string }).type).toBe(`${PFX}badNonce`);
    const unknown = await post(url, signJws(key, { alg: 'ES256', nonce: await nonce(), url, kid: `${acme.base}/acct/999` }, {}));
    expect(((await unknown.json()) as { type: string }).type).toBe(`${PFX}accountDoesNotExist`);
    const p = b64u(JSON.stringify({ alg: 'ES256', nonce: await nonce(), url, kid: acct }));
    const der = crypto.sign('sha256', Buffer.from(`${p}.`), { key, dsaEncoding: 'der' });
    const derSig = await post(url, JSON.stringify({ protected: p, payload: '', signature: b64u(der) }));
    expect(derSig.status).toBe(400);
  });

  it('the test CA issues certificates node:crypto parses, for the key and the name', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const leaf = new crypto.X509Certificate(
      issueLeaf(acme.ca, { spki: publicKey.export({ type: 'spki', format: 'der' }), names: ['qed.example.com'], notBefore: clock.now(), notAfter: new Date(clock.t + 86_400_000) }),
    );
    expect(leaf.checkPrivateKey(privateKey)).toBe(true);
    expect(leaf.checkHost('qed.example.com')).toBe('qed.example.com');
    expect(leaf.verify(new crypto.X509Certificate(acme.ca.certPem).publicKey)).toBe(true);
  });

  it('every certificate of the test CA parses: random serials stay minimal DER (512 in a row)', () => {
    const spki = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' });
    for (let i = 0; i < 512; i++) {
      const p = issueLeaf(acme.ca, { spki, names: ['qed.example.com'], notBefore: clock.now(), notAfter: new Date(clock.t + 86_400_000) });
      expect(() => new crypto.X509Certificate(p)).not.toThrow();
    }
  });

  it('NameSilo shows a record per name server after its delay', async () => {
    const c = new Clock();
    const ns = new FakeNameSilo(c);
    ns.delays = [0, 60_000, 120_000];
    ns.add('TXT', '_acme-challenge.qed.example.com', 'v');
    expect(ns.visibleEverywhere('_acme-challenge.qed.example.com')).toEqual([]);
    c.t += 120_000;
    expect(ns.visibleEverywhere('_acme-challenge.qed.example.com')).toEqual(['v']);
  });
});
