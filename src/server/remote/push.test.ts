/**
 * Web Push (push.ts): the aes128gcm body against the test vector of RFC 8291 Appendix A byte for byte, a round trip
 * decrypted by an independent HKDF (node:crypto hkdfSync), the VAPID JWT checked with the public key, vapid.json
 * (made once, a broken one set aside, an unreadable one never replaced), the request a push service gets, every
 * answer and failure. No network: fetch is injected.
 */
import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PushPayload, PushSubscriptionJson } from '../../shared/api.js';
import {
  DEFAULT_PUSH_TTL_S,
  PUSH_MAX_PLAINTEXT,
  PUSH_TIMEOUT_MS,
  PushService,
  VAPID_JWT_TTL_S,
  deriveKeys,
  encryptPayload,
  fromBase64Url,
  subscriptionProblem,
} from './push.js';

const b = (s: string): Buffer => Buffer.from(s, 'base64url');

/** RFC 8291 Appendix A, «Encryption Example». */
const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  ecdhSecret: 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs',
  prkKey: 'Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k',
  ikm: 'S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg',
  prk: '09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc',
  cek: 'oIhVW04MRdy2XN9CiKLxTg',
  nonce: '4h_95klXJ5E_qnoN',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** The browser's side of RFC 8291: decrypts a push body with its private key — its own HKDF, not the module's. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): { plaintext: Buffer; rs: number; keyid: Buffer } {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const keyid = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  const ua = crypto.createECDH('prime256v1');
  ua.setPrivateKey(uaPrivate);
  const secret = ua.computeSecret(keyid);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), ua.getPublicKey(), keyid]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([d.update(record.subarray(0, record.length - 16)), d.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new Error(`последняя запись без разделителя 0x02: ${padded[end]}`);
  return { plaintext: padded.subarray(0, end), rs, keyid };
}

/** A browser subscription: its key pair and auth secret. */
function browser(endpoint = 'https://push.example.net/wpush/v2/SECRET-TOKEN-123') {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub: PushSubscriptionJson = { endpoint, expirationTime: null, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  return { sub, uaPrivate: ua.getPrivateKey(), auth };
}

function publicKeyObject(raw: string): crypto.KeyObject {
  const p = b(raw);
  return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: p.subarray(1, 33).toString('base64url'), y: p.subarray(33, 65).toString('base64url') }, format: 'jwk' });
}

const PAYLOAD: PushPayload = { title: 'QED', body: 'T-034 «Доступ с телефона» ждёт тебя: Какой вариант выбрать?', tag: 'sess-1', url: '/?open=sess-1' };

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-push-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

function harness(answer: (call: Sent) => Response | Promise<Response> = () => new Response(null, { status: 201 }), o: { now?: number } = {}) {
  const calls: Sent[] = [];
  const logs: string[] = [];
  const now = o.now ?? Date.parse('2026-10-23T12:00:00Z');
  const svc = new PushService({
    file: path.join(dir, 'vapid.json'),
    subject: 'https://qed.example.com',
    log: (l) => logs.push(l),
    now: () => now,
    fetch: async (input, init) => {
      const call: Sent = { url: String(input), init: init ?? {}, headers: Object.fromEntries(new Headers(init?.headers).entries()) };
      calls.push(call);
      return answer(call);
    },
  });
  return { svc, calls, logs, now };
}

// ---------------------------------------------------------------------------------------------------------------

describe('RFC 8291 — шифрование тела', () => {
  it('вектор приложения A: тело совпадает байт в байт', () => {
    const out = encryptPayload(b(RFC.plaintext), b(RFC.uaPublic), b(RFC.auth), { asPrivate: b(RFC.asPrivate), salt: b(RFC.salt) });
    expect(out.equals(b(RFC.body))).toBe(true);
    expect(out.toString('base64url')).toBe(RFC.body);
  });

  it('вектор приложения A: общий секрет, PRK, IKM, CEK и NONCE', () => {
    const as = crypto.createECDH('prime256v1');
    as.setPrivateKey(b(RFC.asPrivate));
    expect(as.getPublicKey().toString('base64url')).toBe(RFC.asPublic);
    const secret = as.computeSecret(b(RFC.uaPublic));
    expect(secret.toString('base64url')).toBe(RFC.ecdhSecret);
    const k = deriveKeys(secret, b(RFC.auth), b(RFC.uaPublic), b(RFC.asPublic), b(RFC.salt));
    expect(k.prkKey.toString('base64url')).toBe(RFC.prkKey);
    expect(k.ikm.toString('base64url')).toBe(RFC.ikm);
    expect(k.prk.toString('base64url')).toBe(RFC.prk);
    expect(k.cek.toString('base64url')).toBe(RFC.cek);
    expect(k.nonce.toString('base64url')).toBe(RFC.nonce);
  });

  it('расшифровка на стороне браузера своим HKDF: вектор RFC и тело со случайными ключом и солью', () => {
    expect(decrypt(b(RFC.body), b(RFC.uaPrivate), b(RFC.auth)).plaintext.toString('utf8')).toBe('When I grow up, I want to be a watermelon');
    const { sub, uaPrivate, auth } = browser();
    const text = Buffer.from(JSON.stringify(PAYLOAD), 'utf8');
    const one = encryptPayload(text, b(sub.keys.p256dh), auth);
    const two = encryptPayload(text, b(sub.keys.p256dh), auth);
    expect(one.equals(two)).toBe(false); // a new key and salt every time
    const d = decrypt(one, uaPrivate, auth);
    expect(d.plaintext.equals(text)).toBe(true);
    expect(d.rs).toBe(4096);
    expect(d.keyid.length).toBe(65);
    expect(d.keyid[0]).toBe(4);
    expect(one.length).toBe(86 + text.length + 1 + 16);
  });
});

describe('base64url и подписка', () => {
  it('fromBase64Url: base64url, обычный алфавит и `=`; мусор → null', () => {
    expect(fromBase64Url('AQID')?.equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(fromBase64Url('-_8')?.equals(Buffer.from([0xfb, 0xff]))).toBe(true);
    expect(fromBase64Url('+/8=')?.equals(Buffer.from([0xfb, 0xff]))).toBe(true);
    for (const bad of ['', 'not base64!', '@@@', 'abcde', 'ab==cd', 42, null, undefined]) expect(fromBase64Url(bad)).toBeNull();
  });

  it('subscriptionProblem: годная подписка → null; каждая поломка → строка', () => {
    const { sub } = browser();
    expect(subscriptionProblem(sub)).toBeNull();
    const short = b(sub.keys.p256dh).subarray(0, 64).toString('base64url');
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
    const compressed = Buffer.concat([Buffer.from([2]), b(sub.keys.p256dh).subarray(1, 33), Buffer.alloc(32)]).toString('base64url');
    const cases: Array<[unknown, RegExp]> = [
      [null, /подписки нет/],
      [{ ...sub, endpoint: '' }, /адрес подписки пуст/],
      [{ ...sub, endpoint: 'not a url' }, /не адрес/],
      [{ ...sub, endpoint: 'http://push.example.net/x' }, /https/],
      [{ ...sub, endpoint: sampleLoginUrl('https://push.example.net/x', 'user', 'pass') }, /имя или пароль/],
      [{ ...sub, keys: undefined }, /p256dh.*не base64url/],
      [{ ...sub, keys: { ...sub.keys, p256dh: 'not base64!' } }, /p256dh.*не base64url/],
      [{ ...sub, keys: { ...sub.keys, p256dh: short } }, /64 байт, нужно 65/],
      [{ ...sub, keys: { ...sub.keys, p256dh: offCurve } }, /не точка кривой/],
      [{ ...sub, keys: { ...sub.keys, p256dh: compressed } }, /не точка кривой/],
      [{ ...sub, keys: { ...sub.keys, auth: '***' } }, /auth.*не base64url/],
      [{ ...sub, keys: { ...sub.keys, auth: crypto.randomBytes(15).toString('base64url') } }, /15 байт, нужно 16/],
      [{ ...sub, keys: { ...sub.keys, auth: crypto.randomBytes(17).toString('base64url') } }, /17 байт, нужно 16/],
    ];
    for (const [bad, re] of cases) expect(subscriptionProblem(bad)).toMatch(re);
  });
});

describe('ключи VAPID (vapid.json)', () => {
  it('создаются при первом publicKey(): 65 байт, файл атомарно, второй экземпляр берёт ту же пару', () => {
    const { svc, logs } = harness();
    const key = svc.publicKey();
    const raw = b(key);
    expect(raw.length).toBe(65);
    expect(raw[0]).toBe(4);
    expect(svc.publicKey()).toBe(key);
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'vapid.json'), 'utf8'));
    expect(file).toMatchObject({ version: 1, public_key: key, private_key: { kty: 'EC', crv: 'P-256' } });
    expect(fs.readdirSync(dir)).toEqual(['vapid.json']); // no temp file left behind
    expect(logs).toEqual([expect.stringMatching(/^ключи уведомлений созданы: /)]);
    const again = harness();
    expect(again.svc.publicKey()).toBe(key);
    expect(again.logs).toEqual([]);
  });

  it('испорченный файл: новая пара, старый отложен рядом, строка в журнал', () => {
    const file = path.join(dir, 'vapid.json');
    fs.writeFileSync(file, '{"version":1,"public_key":', 'utf8');
    const { svc, logs } = harness();
    const key = svc.publicKey();
    expect(b(key).length).toBe(65);
    const names = fs.readdirSync(dir).sort();
    expect(names).toHaveLength(2);
    expect(names[0]).toBe('vapid.json');
    expect(names[1]).toMatch(/^vapid\.json\.broken-2026-10-23T12-00-00-000Z$/);
    expect(fs.readFileSync(path.join(dir, names[1]), 'utf8')).toBe('{"version":1,"public_key":');
    expect(logs[0]).toMatch(/испорчены — файл отложен как .*включи их на каждом устройстве заново/);
    expect(logs[1]).toMatch(/^ключи уведомлений созданы/);
  });

  it('открытый ключ не от закрытого — тоже испорчен', () => {
    const { svc } = harness();
    const first = svc.publicKey();
    const file = path.join(dir, 'vapid.json');
    const other = harness();
    fs.rmSync(file);
    const second = other.svc.publicKey(); // a second pair in the file
    const mixed = { ...JSON.parse(fs.readFileSync(file, 'utf8')), public_key: first };
    fs.writeFileSync(file, JSON.stringify(mixed), 'utf8');
    const third = harness();
    const key = third.svc.publicKey();
    expect(key).not.toBe(first);
    expect(key).not.toBe(second);
    expect(third.logs[0]).toMatch(/испорчены/);
  });

  it('файл есть, но не читается (здесь — папка): пара НЕ пересоздаётся, publicKey бросает, send → failed', async () => {
    fs.mkdirSync(path.join(dir, 'vapid.json'));
    const { svc, logs, calls } = harness();
    expect(() => svc.publicKey()).toThrow(/ключи уведомлений не прочитаны/);
    expect(await svc.send(browser().sub, PAYLOAD)).toBe('failed');
    expect(calls).toHaveLength(0);
    expect(logs).toEqual([expect.stringMatching(/^уведомление на устройство не отправлено: ключи уведомлений не прочитаны/)]);
    expect(fs.statSync(path.join(dir, 'vapid.json')).isDirectory()).toBe(true);
  });
});

describe('send — запрос к службе уведомлений', () => {
  it('POST на адрес подписки: TTL, Urgency, Topic, Content-Encoding, VAPID; JWT проверяется открытым ключом; тело расшифровывается', async () => {
    const { svc, calls, now } = harness();
    const { sub, uaPrivate, auth } = browser();
    expect(await svc.send(sub, PAYLOAD, { ttl: 21_600, topic: 'AbC_-123', urgency: 'high' })).toBe('ok');
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.url).toBe(sub.endpoint);
    expect(c.init.method).toBe('POST');
    expect(c.init.redirect).toBe('manual');
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect(c.headers).toMatchObject({ ttl: '21600', urgency: 'high', topic: 'AbC_-123', 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream' });
    const m = /^vapid t=([^,\s]+), k=([A-Za-z0-9_-]+)$/.exec(c.headers.authorization);
    expect(m).not.toBeNull();
    const [, jwt, k] = m!;
    expect(k).toBe(svc.publicKey());
    const [h, p, s] = jwt.split('.');
    expect(JSON.parse(b(h).toString('utf8'))).toEqual({ typ: 'JWT', alg: 'ES256' });
    const claims = JSON.parse(b(p).toString('utf8'));
    expect(claims).toEqual({ aud: 'https://push.example.net', exp: Math.floor(now / 1000) + VAPID_JWT_TTL_S, sub: 'https://qed.example.com' });
    expect(claims.exp - now / 1000).toBeLessThanOrEqual(24 * 3600);
    expect(b(s).length).toBe(64); // ES256 as JOSE wants it: r | s, not DER
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKeyObject(k), dsaEncoding: 'ieee-p1363' }, b(s))).toBe(true);
    expect(crypto.verify('sha256', Buffer.from(`${h}.${p}x`), { key: publicKeyObject(k), dsaEncoding: 'ieee-p1363' }, b(s))).toBe(false);
    const body = Buffer.from(c.init.body as Uint8Array);
    expect(JSON.parse(decrypt(body, uaPrivate, auth).plaintext.toString('utf8'))).toEqual(PAYLOAD);
  });

  it('aud — origin адреса подписки с портом; без опций: TTL по умолчанию, без Urgency и Topic', async () => {
    const { svc, calls } = harness();
    await svc.send(browser('https://push.example.net:8443/x/y?z=1').sub, PAYLOAD);
    const h = calls[0].headers;
    expect(h.ttl).toBe(String(DEFAULT_PUSH_TTL_S));
    expect(h.urgency).toBeUndefined();
    expect(h.topic).toBeUndefined();
    const claims = JSON.parse(b(/t=([^,]+)/.exec(h.authorization)![1].split('.')[1]).toString('utf8'));
    expect(claims.aud).toBe('https://push.example.net:8443');
  });

  it('TTL: отрицательный и не число → по умолчанию, огромный → 4 недели; Topic не по правилам — без него и строка в журнал', async () => {
    const { svc, calls, logs } = harness();
    const { sub } = browser();
    await svc.send(sub, PAYLOAD, { ttl: -5 });
    await svc.send(sub, PAYLOAD, { ttl: Number.NaN });
    await svc.send(sub, PAYLOAD, { ttl: 1e12 });
    expect(calls.map((c) => c.headers.ttl)).toEqual([String(DEFAULT_PUSH_TTL_S), String(DEFAULT_PUSH_TTL_S), String(28 * 86_400)]);
    expect(await svc.send(sub, PAYLOAD, { topic: 'с пробелом и длиннее тридцати двух знаков' })).toBe('ok');
    expect(calls[3].headers.topic).toBeUndefined();
    expect(logs.at(-1)).toMatch(/заголовок Topic .* не подходит/);
  });

  it('ответы: 2xx → ok, 404/410 → gone, остальное → failed со строкой без адреса подписки и ключей', async () => {
    const table: Array<[number, string]> = [
      [201, 'ok'],
      [202, 'ok'],
      [200, 'ok'],
      [404, 'gone'],
      [410, 'gone'],
      [301, 'failed'],
      [400, 'failed'],
      [401, 'failed'],
      [403, 'failed'],
      [413, 'failed'],
      [429, 'failed'],
      [500, 'failed'],
      [503, 'failed'],
    ];
    for (const [status, want] of table) {
      const { sub } = browser();
      const answer = status === 200 || status === 201 || status === 202 ? null : `{"reason":"BadThing","echo":"${sub.endpoint} /wpush/v2/SECRET-TOKEN-123"}`;
      const h = harness(() => new Response(answer, { status }));
      expect(await h.svc.send(sub, PAYLOAD), `статус ${status}`).toBe(want);
      const logs = h.logs.filter((l) => !l.startsWith('ключи уведомлений созданы'));
      if (want === 'failed') {
        expect(logs).toHaveLength(1);
        const line = logs[0];
        expect(line).toMatch(new RegExp(`^уведомление на устройство не доставлено: служба push\\.example\\.net ответила ${status} — `));
        expect(line).toContain('BadThing');
        for (const secret of ['SECRET-TOKEN-123', '/wpush/', sub.keys.p256dh, sub.keys.auth]) expect(line).not.toContain(secret);
      } else expect(logs).toEqual([]);
    }
  });

  it('битая подписка → failed без исключения и без запроса; строка называет поломку, но не ключи', async () => {
    const { svc, calls, logs } = harness();
    const { sub } = browser();
    const bad: unknown[] = [
      null,
      { endpoint: 'https://push.example.net/x' },
      { ...sub, endpoint: 'http://push.example.net/x' },
      { ...sub, keys: { p256dh: '%%%', auth: sub.keys.auth } },
      { ...sub, keys: { p256dh: b(sub.keys.p256dh).subarray(0, 33).toString('base64url'), auth: sub.keys.auth } },
      { ...sub, keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url'), auth: sub.keys.auth } },
      { ...sub, keys: { p256dh: sub.keys.p256dh, auth: 'AAAA' } },
    ];
    for (const s of bad) expect(await svc.send(s as PushSubscriptionJson, PAYLOAD)).toBe('failed');
    expect(calls).toHaveLength(0);
    expect(logs).toHaveLength(bad.length);
    for (const line of logs) {
      expect(line).toMatch(/^уведомление на устройство не отправлено: подписка устройства испорчена: /);
      expect(line).not.toContain(sub.keys.auth);
    }
  });

  it('текст длиннее того, что берёт служба → failed без запроса', async () => {
    const { svc, calls, logs } = harness();
    const big = { ...PAYLOAD, body: 'я'.repeat(PUSH_MAX_PLAINTEXT) };
    expect(await svc.send(browser().sub, big)).toBe('failed');
    expect(calls).toHaveLength(0);
    expect(logs.at(-1)).toMatch(/текст уведомления — \d+ байт, служба берёт не больше 3993/);
  });

  it('нет связи со службой → failed, строка с кодом ошибки и без адреса', async () => {
    const { svc, logs } = harness(() => {
      throw new TypeError('fetch failed https://push.example.net/wpush/v2/SECRET-TOKEN-123', { cause: { code: 'ENOTFOUND' } });
    });
    expect(await svc.send(browser().sub, PAYLOAD)).toBe('failed');
    expect(logs.at(-1)).toBe('уведомление на устройство не доставлено: нет связи со службой push.example.net (ENOTFOUND)');
  });

  it('служба висит → через 10 с запрос обрывается, failed; до того — ждёт', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const { svc, logs } = harness(
      (call) =>
        new Promise<Response>((_, reject) => {
          call.init.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('This operation was aborted', 'AbortError'));
          });
        }),
    );
    let result: string | null = null;
    void svc.send(browser().sub, PAYLOAD).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS - 1);
    expect(result).toBeNull();
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(result).toBe('failed');
    expect(logs.at(-1)).toBe('уведомление на устройство не доставлено: служба push.example.net не ответила за 10 с');
  });

  it('служба отдала заголовки и замолчала на теле → тот же срок, failed', async () => {
    vi.useFakeTimers();
    const { svc, logs } = harness(
      (call) =>
        new Response(
          new ReadableStream({
            start(ctl) {
              call.init.signal!.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')));
            },
          }),
          { status: 500 },
        ),
    );
    let result: string | null = null;
    void svc.send(browser().sub, PAYLOAD).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS);
    expect(result).toBe('failed');
    expect(logs.at(-1)).toBe('уведомление на устройство не доставлено: служба push.example.net ответила 500');
  });
});
