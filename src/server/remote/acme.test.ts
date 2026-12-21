/**
 * ACME client (acme.ts) and DER/CSR (der.ts): against FakeAcme, which verifies every JWS signature by jwk / kid, the
 * nonces and the url header, reads the CSR with its own DER reader and checks the dns-01 value against its DNS. The
 * hostile answers: badNonce in a row, 429/503 with Retry-After, dropped connections, a lost finalize answer, an invalid
 * authorization with the CA's words, a deactivated account, a certificate for another key, a stop mid-way.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACME_STEP,
  AcmeError,
  POLL_TIMEOUT_MS,
  dns01Value,
  ensureAccount,
  issueCertificate,
  jwkThumbprint,
  loadP256Key,
  netCode,
  newKeyPem,
  publicJwk,
  retryAfterMs,
  type DnsChallengeHost,
} from './acme.js';
import { buildCsr, derLength, int, oid, parseDer, readInt, readOid, seq, set } from './der.js';
import { Clock, FakeAcme, checkCsr, thumbOf } from './_cert-fakes.test.js';
import { findOpenssl, pathOf, program } from '../../../test/helpers/programs.js';

const DOMAIN = 'qed.example.com';
const FQDN = `_acme-challenge.${DOMAIN}`;
const hex = (b: Buffer): string => b.toString('hex');

/** A DNS host in memory: what it holds is what FakeAcme sees. */
class MemDns implements DnsChallengeHost {
  txt = new Map<string, string[]>();
  events: string[] = [];
  /** set a value other than asked (a broken DNS host) */
  mangle: ((v: string) => string) | null = null;
  onWait: (() => void) | null = null;
  async set(fqdn: string, value: string): Promise<unknown> {
    const v = this.mangle ? this.mangle(value) : value;
    this.txt.set(fqdn, [...(this.txt.get(fqdn) ?? []), v]);
    this.events.push(`set ${fqdn}`);
    return { fqdn, v };
  }
  async remove(handle: unknown): Promise<void> {
    const h = handle as { fqdn: string; v: string };
    this.txt.set(h.fqdn, (this.txt.get(h.fqdn) ?? []).filter((x) => x !== h.v));
    this.events.push(`remove ${h.fqdn}`);
  }
  async waitVisible(fqdn: string, _value: string, signal?: AbortSignal): Promise<void> {
    this.events.push(`wait ${fqdn}`);
    this.onWait?.();
    if (signal?.aborted) throw signal.reason;
  }
}

function harness() {
  const clock = new Clock();
  const dns = new MemDns();
  const acme = new FakeAcme({ txt: (f) => dns.txt.get(f) ?? [], now: clock.now });
  const logs: string[] = [];
  const steps: string[] = [];
  const account = (keyPem?: string) => ensureAccount({ directory: acme.directoryUrl, keyPem, fetch: acme.fetch, sleep: clock.sleep });
  const issue = async (o: { account?: { url: string; keyPem: string }; signal?: AbortSignal } = {}) =>
    issueCertificate({
      directory: acme.directoryUrl,
      account: o.account ?? (await account()),
      domain: DOMAIN,
      dns,
      log: (l) => logs.push(l),
      onStep: (s) => steps.push(s),
      fetch: acme.fetch,
      signal: o.signal,
      sleep: clock.sleep,
    });
  return { clock, dns, acme, logs, steps, account, issue };
}

async function failure(p: Promise<unknown>): Promise<AcmeError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AcmeError);
  return e as AcmeError;
}

// ---------- DER -------------------------------------------------------------------------------------------------

describe('der.ts encoding', () => {
  it('length octets: short form up to 127, then 0x80|n big-endian', () => {
    expect(hex(derLength(0))).toBe('00');
    expect(hex(derLength(127))).toBe('7f');
    expect(hex(derLength(128))).toBe('8180');
    expect(hex(derLength(255))).toBe('81ff');
    expect(hex(derLength(256))).toBe('820100');
    expect(hex(derLength(65536))).toBe('83010000');
    expect(() => derLength(-1)).toThrow(RangeError);
  });

  it('INTEGER: minimal octets, a 0x00 before a set high bit', () => {
    expect(hex(int(0))).toBe('020100');
    expect(hex(int(127))).toBe('02017f');
    expect(hex(int(128))).toBe('02020080');
    expect(hex(int(256))).toBe('02020100');
    expect(hex(int(Buffer.from([0, 0, 1])))).toBe('020101');
    expect(hex(int(Buffer.from([0x80])))).toBe('02020080');
    expect(hex(int(Buffer.from([0, 0x80])))).toBe('02020080');
    expect(hex(int(2n ** 64n))).toBe('0209010000000000000000');
    expect(readInt(parseDer(int(2n ** 64n)))).toBe(2n ** 64n);
    expect(() => int(-1)).toThrow(RangeError);
  });

  it('OBJECT IDENTIFIER: known encodings and back', () => {
    expect(hex(oid('1.2.840.10045.4.3.2'))).toBe('06082a8648ce3d040302');
    expect(hex(oid('2.5.29.17'))).toBe('0603551d11');
    expect(hex(oid('2.999.3'))).toBe('0603883703'); // X.690 §8.19.5 example
    for (const o of ['1.2.840.113549.1.9.14', '2.5.4.3', '2.999.3', '1.3.6.1.4.1.311.21.20']) expect(readOid(parseDer(oid(o)))).toBe(o);
    expect(() => oid('1')).toThrow(RangeError);
    expect(() => oid('3.1')).toThrow(RangeError);
    expect(() => oid('1.40')).toThrow(RangeError);
    expect(() => oid('1.2.x')).toThrow(RangeError);
  });

  it('SET OF is ordered by encoding (DER)', () => {
    expect(hex(set(int(2), int(1)))).toBe('3106020101020102');
  });

  it('the reader takes DER and refuses BER and garbage', () => {
    const big = seq(int(1), seq(oid('2.5.4.3'), Buffer.from([0x04, 0x81, 0x80, ...Buffer.alloc(128, 7)])));
    const n = parseDer(big);
    expect(n.children?.length).toBe(2);
    expect(n.children?.[1].children?.[1].content.length).toBe(128);
    const bad: Array<[string, number[]]> = [
      ['indefinite length', [0x30, 0x80, 0x00, 0x00]],
      ['long form for a short length', [0x04, 0x81, 0x01, 0x00]],
      ['leading zero in the length', [0x04, 0x82, 0x00, 0x81, ...Buffer.alloc(0x81)]],
      ['truncated content', [0x04, 0x05, 0x01]],
      ['truncated header', [0x04]],
      ['trailing bytes', [0x05, 0x00, 0x00]],
      ['high tag number', [0x1f, 0x81, 0x01, 0x00]],
      ['child overruns its parent', [0x30, 0x03, 0x04, 0x05, 0x00]],
    ];
    for (const [why, bytes] of bad) expect(() => parseDer(Buffer.from(bytes)), why).toThrow(RangeError);
    let deep: Buffer = Buffer.from([0x05, 0x00]);
    for (let i = 0; i < 40; i++) deep = seq(deep);
    expect(() => parseDer(deep)).toThrow(/deep/);
  });
});

describe('der.ts CSR', () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });

  it('PKCS#10 for the domain: CN, SAN, the P-256 key, a valid signature (read by an independent reader)', () => {
    const der = buildCsr([DOMAIN], privateKey);
    const facts = checkCsr(der);
    expect(facts.cn).toBe(DOMAIN);
    expect(facts.names).toEqual([DOMAIN]);
    expect(facts.spki.equals(crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))).toBe(true);
    expect(() => parseDer(der)).not.toThrow(); // strict DER all the way down
  });

  it('a name over 64 characters goes only to SAN (CN has a 64-character limit)', () => {
    const long = `${'a'.repeat(60)}.example.com`;
    const facts = checkCsr(buildCsr([long], privateKey));
    expect(facts.cn).toBeNull();
    expect(facts.names).toEqual([long]);
  });

  it('refuses names a certificate cannot carry and keys other than P-256 private ones', () => {
    for (const bad of ['', 'localhost', '*.example.com', 'bad_name.example.com', 'Qed.Example.Com', 'qed..example.com', 'кед.рф']) {
      expect(() => buildCsr([bad], privateKey), bad).toThrow(RangeError);
    }
    expect(() => buildCsr([], privateKey)).toThrow(RangeError);
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
    const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey;
    expect(() => buildCsr([DOMAIN], rsa)).toThrow(TypeError);
    expect(() => buildCsr([DOMAIN], p384)).toThrow(TypeError);
    expect(() => buildCsr([DOMAIN], crypto.createPublicKey(privateKey))).toThrow(TypeError);
  });

  // by full path, the same whoever runs the tests; in a merge check with none it fails, not skips (T-238)
  const openssl = program({ name: 'openssl', found: findOpenssl(), tests: 'проверка запроса сертификата', fix: 'поставьте Git for Windows или OpenSSL', probe: ['version'] });
  it.skipIf(openssl.skip)('openssl verifies the request signature and reads the SAN', () => {
    const exe = pathOf(openssl);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-csr-'));
    try {
      const file = path.join(dir, 'req.der');
      fs.writeFileSync(file, buildCsr([DOMAIN], privateKey));
      const r = spawnSync(exe, ['req', '-inform', 'DER', '-in', file, '-verify', '-noout', '-text'], { encoding: 'utf8', windowsHide: true });
      expect(r.status, r.stderr).toBe(0);
      expect(`${r.stdout}${r.stderr}`).toMatch(/verify OK/i);
      expect(r.stdout).toContain(`DNS:${DOMAIN}`);
      expect(r.stdout).toMatch(/ecdsa-with-SHA256/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------- keys, helpers ----------------------------------------------------------------------------------------

describe('acme.ts keys and helpers', () => {
  it('JWK has only the public members; the thumbprint is RFC 7638 (hand-written canonical JSON)', () => {
    const key = loadP256Key(newKeyPem());
    const jwk = publicJwk(key);
    expect(Object.keys(jwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
    expect(jwkThumbprint(jwk)).toBe(thumbOf(jwk));
    const token = 'evaGxfADs6pSRb2LAv9IZf17Dt3juxGJ-PCt92wr-oA';
    expect(dns01Value(token, thumbOf(jwk))).toBe(crypto.createHash('sha256').update(`${token}.${thumbOf(jwk)}`).digest('base64url'));
  });

  it('account keys are P-256 only', () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => loadP256Key(rsa)).toThrow(TypeError);
    expect(() => loadP256Key('not a key')).toThrow();
  });

  it('Retry-After: seconds or an HTTP date', () => {
    const now = Date.parse('2026-10-23T10:00:00Z');
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs(' 0 ', now)).toBe(0);
    expect(retryAfterMs('Fri, 23 Oct 2026 10:01:30 GMT', now)).toBe(90_000);
    expect(retryAfterMs('Thu, 22 Oct 2026 10:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
  });

  it('a failed fetch is reduced to a code, never its message (it may carry the URL)', () => {
    const e = new TypeError('fetch failed https://x/?key=secret', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    expect(netCode(e)).toBe('ECONNRESET');
    expect(netCode(new DOMException('t', 'TimeoutError'))).toBe('TimeoutError');
    expect(netCode(null)).toBe('error');
  });
});

// ---------- account --------------------------------------------------------------------------------------------

describe('ensureAccount', () => {
  it('creates an account with a new key (jwk, terms agreed, no e-mail); the same key finds the same account', async () => {
    const h = harness();
    const a = await h.account();
    expect(a.url).toMatch(/^https:\/\/acme\.test\/acct\/\d+$/);
    expect(() => loadP256Key(a.keyPem)).not.toThrow();
    const req = h.acme.signed.find((s) => s.route === 'newAccount')!;
    expect(req.jwk).toBe(true);
    expect(req.payload).toEqual({ termsOfServiceAgreed: true });
    const again = await h.account(a.keyPem);
    expect(again.url).toBe(a.url);
    expect(h.acme.accounts.size).toBe(1);
  });

  it('a deactivated account is reported as gone, not as a DNS problem', async () => {
    const h = harness();
    const a = await h.account();
    h.acme.deactivate(a.url);
    const e = await failure(h.account(a.keyPem));
    expect(e.type).toBe('accountDoesNotExist');
    expect(e.message).toBe("аккаунт Let's Encrypt отключён");
  });

  it('an unreachable directory: retried, then «не отвечает»; a broken one: «не понял»', async () => {
    const h = harness();
    h.acme.inject('dir', 'drop', 'drop', 'drop');
    const e = await failure(h.account());
    expect(e.type).toBe('network');
    expect(e.message).toBe("Let's Encrypt не отвечает");
    const h2 = harness();
    h2.acme.inject('dir', new Response('<html>maintenance</html>', { status: 200 }));
    expect((await failure(h2.account())).type).toBe('malformed');
  });
});

// ---------- issuing ------------------------------------------------------------------------------------------

describe('issueCertificate', () => {
  it('the whole way: order → TXT → wait → check → CSR → finalize → chain for the new key; TXT removed', async () => {
    const h = harness();
    const acc = await h.account();
    const start = h.clock.t;
    const got = await h.issue({ account: acc });
    expect(h.steps).toEqual([ACME_STEP.order, ACME_STEP.dnsSet, ACME_STEP.dnsWait, ACME_STEP.validate, ACME_STEP.finalize]);
    expect(h.dns.events).toEqual([`set ${FQDN}`, `wait ${FQDN}`, `remove ${FQDN}`]);
    expect(h.dns.txt.get(FQDN)).toEqual([]);
    expect(h.acme.validations).toEqual([{ name: DOMAIN, ok: true }]); // the fake computed the value by hand
    const leaf = new crypto.X509Certificate(got.certPem);
    expect(leaf.checkPrivateKey(crypto.createPrivateKey(got.keyPem))).toBe(true);
    expect(leaf.checkHost(DOMAIN)).toBe(DOMAIN);
    expect(got.certPem.match(/BEGIN CERTIFICATE/g)?.length).toBe(2);
    // issued at finalize, after the polls moved the clock on
    expect(got.notBefore.getTime()).toBeGreaterThanOrEqual(Math.floor(start / 1000) * 1000);
    expect(got.notBefore.getTime()).toBeLessThanOrEqual(h.clock.t);
    expect(got.notAfter.getTime() - got.notBefore.getTime()).toBe(90 * 86_400_000);
    expect(crypto.createPrivateKey(got.keyPem).asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(got.keyPem).not.toBe(acc.keyPem);
    // every request after newAccount is signed by kid; reads are POST-as-GET; the challenge gets {}
    const rest = h.acme.signed.filter((s) => s.route !== 'newAccount');
    expect(rest.every((s) => s.kid === acc.url && !s.jwk)).toBe(true);
    expect(rest.filter((s) => ['order', 'authz', 'cert'].includes(s.route)).every((s) => s.payload === null)).toBe(true);
    expect(rest.find((s) => s.route === 'chall')?.payload).toEqual({});
    const csr = checkCsr(Buffer.from((rest.find((s) => s.route === 'finalize')!.payload as { csr: string }).csr, 'base64url'));
    expect(csr.names).toEqual([DOMAIN]);
    expect(csr.spki.equals(crypto.createPublicKey(got.keyPem).export({ type: 'spki', format: 'der' }))).toBe(true);
  });

  it('badNonce is retried with the fresh nonce of the refusal', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.rejectNonceEvery = 3;
    await h.issue({ account: acc });
    expect(h.acme.issued).toBe(1);
  });

  it('four badNonce in a row: «временно не отвечает»', async () => {
    const h = harness();
    const acc = await h.account();
    const bad = () => h.acme.problem(400, 'badNonce', 'JWS has an invalid anti-replay nonce');
    h.acme.inject('newOrder', bad, bad, bad, bad);
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('badNonce');
    expect(e.message).toBe("Let's Encrypt временно не отвечает");
  });

  it('429 with a long Retry-After ends the attempt with retryAfterMs (no waiting in place)', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.inject('newOrder', () => h.acme.problem(429, 'rateLimited', 'too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s', { 'retry-after': '259200' }));
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('rateLimited');
    expect(e.retryAfterMs).toBe(259_200_000);
    expect(e.message).toBe("Let's Encrypt просит подождать: слишком много запросов");
    expect(e.detail).toMatch(/too many certificates/);
    expect(h.clock.slept.some((ms) => ms >= 60_000)).toBe(false);
  });

  it('429 with a short Retry-After and 503 are waited out in place', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.inject('newOrder', () => h.acme.problem(429, 'rateLimited', 'slow down', { 'retry-after': '2' }));
    h.acme.inject('finalize', () => h.acme.problem(503, 'serverInternal', 'maintenance'));
    await h.issue({ account: acc });
    expect(h.clock.slept).toContain(2000);
    expect(h.clock.slept).toContain(5000);
    expect(h.acme.issued).toBe(1);
  });

  it('a 5xx that stays: two retries in place, then «временно не отвечает»', async () => {
    const h = harness();
    const acc = await h.account();
    const boom = () => h.acme.problem(500, 'serverInternal', 'internal error');
    h.acme.inject('newOrder', boom, boom, boom);
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('serverInternal');
    expect(e.message).toBe("Let's Encrypt временно не отвечает");
  });

  it('a dropped connection is retried; three in a row end the attempt with «не отвечает»', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.inject('newOrder', 'drop');
    await h.issue({ account: acc });
    const h2 = harness();
    const acc2 = await h2.account();
    h2.acme.inject('finalize', 'drop', 'drop', 'drop');
    const e = await failure(h2.issue({ account: acc2 }));
    expect(e.type).toBe('network');
    expect(h2.acme.issued).toBe(0);
    expect(h2.dns.txt.get(FQDN)).toEqual([]);
  });

  it('the finalize answer lost after the CA took it: the order is read and the certificate fetched — no second order', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.inject('finalize', 'lose', 'lose', 'lose');
    const got = await h.issue({ account: acc });
    expect(new crypto.X509Certificate(got.certPem).checkPrivateKey(crypto.createPrivateKey(got.keyPem))).toBe(true);
    expect(h.acme.issued).toBe(1);
    expect(h.acme.count('newOrder')).toBe(1);
  });

  it('after finalize, passing failures of the reads and the download do not cost the issued certificate', async () => {
    const h = harness();
    const acc = await h.account();
    const bad = () => h.acme.problem(400, 'badNonce', 'nonce');
    h.acme.processingPolls = 2;
    // the order reads after finalize: 4 badNonce in a row (more than one request retries) + a drop
    let reads = 0;
    const orig = h.acme.fetch;
    h.acme.fetch = async (input, init) => {
      if (/\/order\/\d+$/.test(String(input)) && h.acme.issued === 1 && reads++ < 5) return reads === 5 ? Promise.reject(new TypeError('fetch failed')) : bad();
      return orig(input, init);
    };
    h.acme.inject('cert', 'drop', () => h.acme.problem(502, 'serverInternal', 'bad gateway'), 'drop');
    const got = await h.issue({ account: acc });
    expect(new crypto.X509Certificate(got.certPem).checkHost(DOMAIN)).toBe(DOMAIN);
    expect(h.acme.issued).toBe(1);
    expect(h.acme.count('newOrder')).toBe(1);
  });

  it('an invalid authorization: the CA words go to detail, the board gets a Russian line; TXT removed, no finalize', async () => {
    const h = harness();
    const acc = await h.account();
    h.dns.mangle = (v) => `${v.slice(0, -1)}X`;
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('unauthorized');
    expect(e.message).toBe("Let's Encrypt не увидел в DNS нужную запись");
    expect(e.detail).toMatch(/^Incorrect TXT record ".+" found at _acme-challenge\.qed\.example\.com$/);
    expect(e.status).toBe(403);
    expect(h.dns.txt.get(FQDN)).toEqual([]);
    expect(h.acme.count('finalize')).toBe(0);
  });

  it('CAA forbidding the issue is named as such', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.failValidation = { type: 'caa', detail: 'CAA record for qed.example.com prevents issuance' };
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('caa');
    expect(e.message).toMatch(/CAA/);
  });

  it('a reused authorization: the order comes ready, DNS is not touched', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.reuseAuthz = true;
    await h.issue({ account: acc });
    h.dns.events = [];
    await h.issue({ account: acc });
    expect(h.dns.events).toEqual([]);
    expect(h.acme.issued).toBe(2);
  });

  it('a deactivated account: newOrder `unauthorized` is the account, not DNS', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.deactivate(acc.url);
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('accountDoesNotExist');
    expect(e.message).toBe("аккаунт Let's Encrypt отключён");
  });

  it('an account the server does not know: accountDoesNotExist', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.reset();
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('accountDoesNotExist');
  });

  it('a stop while waiting for DNS: rejects with the abort reason, removes the TXT, never triggers the check', async () => {
    const h = harness();
    const acc = await h.account();
    const ac = new AbortController();
    const reason = new DOMException('the server is stopping', 'AbortError');
    h.dns.onWait = () => ac.abort(reason);
    const e = await h.issue({ account: acc, signal: ac.signal }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBe(reason);
    expect(h.dns.txt.get(FQDN)).toEqual([]);
    expect(h.acme.count('chall')).toBe(0);
  });

  it('an already aborted signal: nothing is sent', async () => {
    const h = harness();
    const acc = await h.account();
    const before = h.acme.signed.length;
    const ac = new AbortController();
    ac.abort(new DOMException('stop', 'AbortError'));
    await expect(h.issue({ account: acc, signal: ac.signal })).rejects.toBeInstanceOf(DOMException);
    expect(h.acme.signed.length).toBe(before);
  });

  it('a certificate for another key is refused', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.wrongKeyCert = true;
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('badCertificate');
    expect(e.message).toBe("Let's Encrypt прислал сертификат, который не подходит");
  });

  it('an order invalid from the start, and one stuck in pending, end with Russian lines', async () => {
    const h = harness();
    const acc = await h.account();
    h.acme.inject('newOrder', () =>
      Response.json(
        { status: 'invalid', authorizations: [], finalize: `${h.acme.base}/finalize/1`, error: { type: 'urn:ietf:params:acme:error:rejectedIdentifier', detail: 'blocked name' } },
        { status: 201, headers: { location: `${h.acme.base}/order/1`, 'replay-nonce': 'n0nce' } },
      ),
    );
    const e = await failure(h.issue({ account: acc }));
    expect(e.type).toBe('rejectedIdentifier');
    expect(e.message).toBe("Let's Encrypt не выдаёт сертификаты на этот адрес");

    const h2 = harness();
    const acc2 = await h2.account();
    h2.acme.readsUntilCheck = Number.POSITIVE_INFINITY;
    const e2 = await failure(h2.issue({ account: acc2 }));
    expect(e2.type).toBe('timeout');
    expect(e2.message).toBe("Let's Encrypt не ответил за 10 мин");
    expect(h2.clock.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(POLL_TIMEOUT_MS);
    expect(h2.dns.txt.get(FQDN)).toEqual([]);
  });

  it('a second run after an interrupted one goes through and cleans up after itself', async () => {
    const h = harness();
    const acc = await h.account();
    const ac = new AbortController();
    h.acme.readsUntilCheck = Number.POSITIVE_INFINITY;
    h.clock.onSleep = () => ac.abort(new DOMException('stop', 'AbortError'));
    await expect(h.issue({ account: acc, signal: ac.signal })).rejects.toBeInstanceOf(DOMException);
    expect(h.acme.count('chall')).toBe(1);
    h.clock.onSleep = null;
    h.acme.readsUntilCheck = 1;
    const got = await h.issue({ account: acc });
    expect(new crypto.X509Certificate(got.certPem).checkPrivateKey(crypto.createPrivateKey(got.keyPem))).toBe(true);
    expect(h.dns.txt.get(FQDN)).toEqual([]);
  });

  it('refuses a domain a certificate cannot carry before any request', async () => {
    const h = harness();
    const acc = await h.account();
    const before = h.acme.signed.length;
    await expect(
      issueCertificate({ directory: h.acme.directoryUrl, account: acc, domain: 'bad domain', dns: h.dns, log: () => {}, fetch: h.acme.fetch, sleep: h.clock.sleep }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(h.acme.signed.length).toBe(before);
  });
});
