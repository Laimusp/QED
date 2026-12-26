import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Clock, FakeAcme, FakeNameSilo, PFX, b64u, issueLeaf, signJws } from './cert-testkit.js';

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
