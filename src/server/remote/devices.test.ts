/**
 * The device registry (T-034): pairing (the window, the code, the limits, the claim secret), the cookie, revocation,
 * presence, push subscriptions, devices.json — with a clock of the test's own. Nothing secret may reach the journal or
 * the file.
 */
import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEVICE_COOKIE, PAIR_CODE_DIGITS, PAIR_MAX_FAILURES, PAIR_WINDOW_MS } from '../../shared/api.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import {
  CLAIM_GAP_MS,
  checkDigits,
  COOKIE_REFRESH_MS,
  DECIDED_KEEP_MS,
  DeviceRegistry,
  FILE_TICKET_TTL_MS,
  MAX_FILE_TICKETS,
  MAX_PENDING,
  Refusal,
  UNREADABLE_GRACE_MS,
  cookieValues,
  deviceName,
  parsePushSubscription,
  setCookieHeader,
} from './devices.js';

const browser = crypto.createECDH('prime256v1');
browser.generateKeys();
const P256DH = browser.getPublicKey().toString('base64url');
const AUTH = crypto.randomBytes(16).toString('base64url');
const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', expirationTime: null, keys: { p256dh: P256DH, auth: AUTH } };

let dir: string;
let file: string;
let t: number;
let logs: string[];
let reg: DeviceRegistry;

const now = () => t;
const make = () => new DeviceRegistry({ file, log: (l) => void logs.push(l), now });
/** the next claim comes after the shared limit of one a second */
const later = (ms = CLAIM_GAP_MS) => (t += ms);

function refusal(fn: () => unknown): Refusal {
  try {
    fn();
  } catch (e) {
    if (e instanceof Refusal) return e;
    throw e;
  }
  throw new Error('отказа не было');
}

/** Pairs a device end to end; returns its cookie value, id, claim secret and the code. */
function pair(name = 'Android · Chrome'): { cookie: string; id: string; request: string; code: string } {
  const code = reg.startPairing('qed.test').code;
  later();
  const { request } = reg.claim(code, name);
  const req = reg.pairing()!.requests.at(-1)!;
  const dev = reg.decide(req.id, true)!;
  const st = reg.pairStatus(request);
  const cookie = /^__Host-qed=([^;]+);/.exec(st.setCookie!)![1];
  return { cookie, id: dev.id, request, code };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-устройства-'));
  file = path.join(dir, 'remote', 'devices.json');
  t = Date.parse('2026-10-23T10:00:00Z');
  logs = [];
  reg = make();
});

afterEach(() => {
  reg.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pairing', () => {
  it('a window: a code of six random digits, the QR link, ten minutes; a second press shows the same window', () => {
    const p = reg.startPairing('qed.test');
    expect(p.code).toMatch(new RegExp(`^\\d{${PAIR_CODE_DIGITS}}$`));
    expect(p.url).toBe(`https://qed.test/#pair=${p.code}`);
    expect(Date.parse(p.expires_at) - t).toBe(PAIR_WINDOW_MS);
    expect(p).toMatchObject({ requests: [], failures: 0 });
    t += 60_000;
    expect(reg.startPairing('qed.test')).toEqual(p);
  });

  it('no window → 403 with what to press on the PC; claims faster than one a second → 429 before the code is looked at', () => {
    const none = refusal(() => reg.claim('123456', 'x'));
    expect(none.status).toBe(403);
    expect(none.message).toMatch(/Настройки → Устройства → «Привязать устройство»/);
    const code = reg.startPairing('qed.test').code;
    const fast = refusal(() => reg.claim(code, 'x'));
    expect(fast).toMatchObject({ status: 429, message: 'слишком частые попытки → подожди секунду и попробуй снова' });
    expect(fast.code).toBeUndefined(); // only a window closed by wrong codes is 'too-many'
    expect(reg.pairing()!.failures).toBe(0); // a refused-for-speed claim costs no attempt and compares no code
    later();
    expect(reg.claim(code, 'x').request).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('wrong codes: each is counted, the last of five closes the window (429 too-many); the right code after that is refused', () => {
    const code = reg.startPairing('qed.test').code;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 1; i < PAIR_MAX_FAILURES; i++) {
      later();
      const r = refusal(() => reg.claim(wrong, 'x'));
      expect(r.status).toBe(403);
      expect(r.message).toMatch(new RegExp(`осталось попыток: ${PAIR_MAX_FAILURES - i}`));
      expect(reg.pairing()!.failures).toBe(i);
    }
    later();
    expect(refusal(() => reg.claim(wrong, 'x'))).toMatchObject({ status: 429, code: 'too-many', message: 'слишком много неверных кодов → начни привязку на ПК заново' });
    expect(reg.pairing()).toBeNull();
    later();
    expect(refusal(() => reg.claim(code, 'x')).status).toBe(403);
  });

  it('spaces in the code are ignored; letters, an empty code and not a string are just wrong codes', () => {
    const code = reg.startPairing('qed.test').code;
    for (const bad of ['', 'abcdef', 42, null]) {
      later();
      expect(refusal(() => reg.claim(bad, 'x')).status).toBe(403);
    }
    later();
    expect(reg.claim(` ${code.slice(0, 3)} ${code.slice(3)} `, 'x').request).toBeTruthy();
  });

  it('allowed: the device is in the file by the hash of its secret only; the cookie comes for two minutes, then the claim secret is forgotten', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    const { request } = reg.claim(code, 'iPhone · Safari');
    expect(reg.pairStatus(request)).toEqual({ state: 'waiting' });
    const [req] = reg.pairing()!.requests;
    expect(req).toMatchObject({ name: 'iPhone · Safari', at: new Date(t).toISOString() });
    const dev = reg.decide(req.id, true)!;
    expect(dev).toMatchObject({ name: 'iPhone · Safari', last_seen: null, online: false, push: false });
    expect(reg.pairing()).toBeNull(); // one code pairs one device
    const st = reg.pairStatus(request);
    expect(st.state).toBe('approved');
    expect(st.device).toEqual(dev);
    expect(st.setCookie).toMatch(new RegExp(`^${DEVICE_COOKIE}=${dev.id}\\.[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000$`));
    const cookie = /^__Host-qed=([^;]+);/.exec(st.setCookie!)![1];
    const secret = cookie.split('.')[1];
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(request);
    expect(text).not.toContain(code);
    const saved = JSON.parse(text);
    expect(saved).toMatchObject({ version: 1, devices: [{ id: dev.id, name: 'iPhone · Safari', secret_sha256: crypto.createHash('sha256').update(secret).digest('hex'), push: null }] });
    // the answer got lost: the same cookie again
    t += DECIDED_KEEP_MS - 1;
    expect(reg.pairStatus(request).setCookie).toBe(st.setCookie);
    t += 1;
    expect(reg.pairStatus(request)).toEqual({ state: 'expired' });
  });

  it('refused: the claim says so, the window stays for the right device; «Отменить» refuses the claims that wait', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    const a = reg.claim(code, 'чужое').request;
    reg.decide(reg.pairing()!.requests[0].id, false);
    expect(reg.pairStatus(a)).toEqual({ state: 'rejected' });
    expect(reg.pairing()).toMatchObject({ code, requests: [] });
    later();
    const b = reg.claim(code, 'моё').request;
    reg.cancelPairing();
    expect(reg.pairing()).toBeNull();
    expect(reg.pairStatus(b)).toEqual({ state: 'rejected' });
    t += DECIDED_KEEP_MS;
    expect(reg.pairStatus(a)).toEqual({ state: 'expired' });
  });

  it('the window runs out: its claims expire, a decision after that is refused (404)', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    const { request } = reg.claim(code, 'x');
    const id = reg.pairing()!.requests[0].id;
    t += PAIR_WINDOW_MS;
    expect(reg.pairing()).toBeNull();
    expect(reg.pairStatus(request)).toEqual({ state: 'expired' });
    expect(refusal(() => reg.decide(id, true)).status).toBe(404);
    expect(logs).toContain('привязка устройства: время окна вышло');
  });

  it('two claims at once: the second within a second is refused; two in the window — one allowed, the other expires; a decision twice → 404', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    const first = reg.claim(code, 'Mac · Safari').request;
    expect(refusal(() => reg.claim(code, 'Mac · Safari')).status).toBe(429);
    later();
    const second = reg.claim(code, 'Mac · Safari').request;
    const [r1, r2] = reg.pairing()!.requests;
    expect([r1.name, r2.name]).toEqual(['Mac · Safari', 'Mac · Safari (2)']); // never two alike on the PC
    reg.decide(r1.id, true);
    expect(reg.pairStatus(first).state).toBe('approved');
    expect(reg.pairStatus(second)).toEqual({ state: 'expired' });
    expect(refusal(() => reg.decide(r1.id, true)).status).toBe(404);
    expect(reg.list()).toHaveLength(1);
  });

  it(`at most ${MAX_PENDING} claims wait at once`, () => {
    const code = reg.startPairing('qed.test').code;
    for (let i = 0; i < MAX_PENDING; i++) {
      later();
      reg.claim(code, `d${i}`);
    }
    later();
    const r = refusal(() => reg.claim(code, 'ещё'));
    expect(r).toMatchObject({ status: 429, message: 'слишком много заявок → разреши или отклони их на ПК' });
    expect(r.code).toBeUndefined(); // the window stays: not «start again»
  });

  it('check digits: the device gets four digits of its claim secret, the PC lists the same digits by the request', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    const a = reg.claim(code, 'Android · Chrome');
    later();
    const b = reg.claim(code, 'Android · Chrome');
    expect(a.check).toMatch(/^\d{4}$/);
    expect(a.check).toBe(checkDigits(a.request));
    const listed = reg.pairing()!.requests;
    expect(listed.map((r) => r.check)).toEqual([a.check, b.check]);
  });

  it('a malformed or unknown claim secret reads as expired', () => {
    expect(reg.pairStatus('x')).toEqual({ state: 'expired' });
    expect(reg.pairStatus(crypto.randomBytes(32).toString('base64url'))).toEqual({ state: 'expired' });
  });

  it('the journal and the change events: the code, claim secrets and cookies never reach the journal; no done-markers', () => {
    const changes: number[] = [];
    reg.on('change', () => changes.push(t));
    const { cookie, request, code } = pair('Windows · Chrome');
    expect(changes.length).toBeGreaterThan(2);
    const all = logs.join('\n');
    expect(all).not.toContain(cookie);
    expect(all).not.toContain(cookie.split('.')[1]);
    expect(all).not.toContain(request);
    expect(all).not.toContain(code);
    expect(all).not.toMatch(DONE_MARKER_RE);
    expect(logs).toEqual([
      'привязка устройства: окно открыто на 10 мин',
      'привязка устройства: «Windows · Chrome» ждёт разрешения на ПК',
      'устройство «Windows · Chrome» привязано',
    ]);
  });
});

describe('the cookie', () => {
  it('a paired cookie is the device; a wrong secret, an unknown id, a malformed value or another cookie name are not', () => {
    const { cookie, id } = pair();
    expect(reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)).toEqual({ id, cookie });
    const [, secret] = cookie.split('.');
    const forged = `${id}.${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
    expect(reg.authenticate(`${DEVICE_COOKIE}=${forged}`)).toBeNull();
    expect(reg.authenticate(`${DEVICE_COOKIE}=AAAAAAAAAAAA.${secret}`)).toBeNull();
    expect(reg.authenticate(`${DEVICE_COOKIE}=${id}`)).toBeNull();
    expect(reg.authenticate(`qed=${cookie}`)).toBeNull();
    expect(reg.authenticate(undefined)).toBeNull();
    // a stale copy first, the live one second: every value is tried
    expect(reg.authenticate(`a=1; ${DEVICE_COOKIE}=${forged}; ${DEVICE_COOKIE}="${cookie}"`)).toEqual({ id, cookie });
  });

  it('last_seen moves in memory at once and reaches the file on flush (at most once a minute otherwise)', () => {
    const { cookie, id } = pair();
    t += 5_000;
    reg.authenticate(`${DEVICE_COOKIE}=${cookie}`);
    expect(reg.get(id)!.last_seen).toBe(new Date(t).toISOString());
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].last_seen).toBeNull();
    reg.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].last_seen).toBe(new Date(t).toISOString());
  });

  it('GET /api/me sets the same cookie again once the last one is older than a week', () => {
    const { cookie, id } = pair();
    const auth = reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)!;
    expect(reg.refreshCookie(auth)).toBeNull();
    t += COOKIE_REFRESH_MS;
    expect(reg.refreshCookie(auth)).toBe(setCookieHeader(cookie));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices.find((d: { id: string }) => d.id === id).cookie_set).toBe(new Date(t).toISOString());
    expect(reg.refreshCookie(auth)).toBeNull();
  });

  it('revoke: off the file, the event for its sockets, the cookie dead; an unknown device → 404', () => {
    const { cookie, id } = pair();
    const revoked: string[] = [];
    reg.on('revoked', (x) => revoked.push(x));
    reg.revoke(id);
    expect(revoked).toEqual([id]);
    expect(reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices).toEqual([]);
    expect(refusal(() => reg.revoke(id)).status).toBe(404);
  });

  it('a revoke during the two minutes of the cookie: the claim secret gives nothing any more', () => {
    const { id, request } = pair();
    reg.revoke(id);
    expect(reg.pairStatus(request).state).not.toBe('approved');
  });

  it('T-299: single-file ticket works only for its exact session + path, expires, caps memory, and dies immediately on revoke', () => {
    const { id } = pair('iPhone · Safari');
    const issued = reg.issueFileTicket(id, 'sess-1', 'C:\\tmp\\report.html');
    expect(issued.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(issued.expires_at) - t).toBe(FILE_TICKET_TTL_MS);

    // exact match works and updates last_seen; wrong session, path, or forged/malformed token fails
    expect(reg.authenticateFileTicket(issued.ticket, 'sess-1', 'C:\\tmp\\report.html')).toEqual({ id, cookie: '' });
    expect(reg.authenticateFileTicket(issued.ticket, 'sess-2', 'C:\\tmp\\report.html')).toBeNull();
    expect(reg.authenticateFileTicket(issued.ticket, 'sess-1', 'C:\\tmp\\other.html')).toBeNull();
    expect(reg.authenticateFileTicket('bad', 'sess-1', 'C:\\tmp\\report.html')).toBeNull();
    expect(reg.authenticateFileTicket(null, 'sess-1', 'C:\\tmp\\report.html')).toBeNull();

    // expiry after FILE_TICKET_TTL_MS
    t += FILE_TICKET_TTL_MS - 1;
    expect(reg.authenticateFileTicket(issued.ticket, 'sess-1', 'C:\\tmp\\report.html')?.id).toBe(id);
    t += 1;
    expect(reg.authenticateFileTicket(issued.ticket, 'sess-1', 'C:\\tmp\\report.html')).toBeNull();

    // bounded cap: issuing MAX_FILE_TICKETS + 1 evicts the oldest
    const first = reg.issueFileTicket(id, 'sess-1', 'C:\\tmp\\f0.html').ticket;
    for (let i = 1; i <= MAX_FILE_TICKETS; i++) reg.issueFileTicket(id, 'sess-1', `C:\\tmp\\f${i}.html`);
    expect(reg.authenticateFileTicket(first, 'sess-1', 'C:\\tmp\\f0.html')).toBeNull();
    const fresh = reg.issueFileTicket(id, 'sess-1', 'C:\\tmp\\keep.html').ticket;

    // clock set back past issue invalidates
    t -= 60_000;
    expect(reg.authenticateFileTicket(fresh, 'sess-1', 'C:\\tmp\\keep.html')).toBeNull();
    t += 60_000;

    // revoke immediately drops all tickets of that device, and an unknown device cannot issue one
    const live = reg.issueFileTicket(id, 'sess-1', 'C:\\tmp\\live.html').ticket;
    reg.revoke(id);
    expect(reg.authenticateFileTicket(live, 'sess-1', 'C:\\tmp\\live.html')).toBeNull();
    const unp = refusal(() => reg.issueFileTicket(id, 'sess-1', 'C:\\tmp\\live.html'));
    expect(unp).toMatchObject({ status: 401, code: 'unpaired' });
  });
});

describe('devices.json', () => {
  it('survives a restart; a hand deletion of the file takes every device off within a second', () => {
    const { cookie, id } = pair();
    reg.stop();
    reg = make();
    expect(reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)?.id).toBe(id);
    const revoked: string[] = [];
    reg.on('revoked', (x) => revoked.push(x));
    fs.rmSync(file);
    expect(reg.has(id)).toBe(true); // not looked at again within the second
    t += 1_000;
    expect(reg.has(id)).toBe(false);
    expect(revoked).toEqual([id]);
  });

  it('a file that does not read: no device gets in, and it is kept aside before the first write', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ сломано');
    reg.stop();
    reg = make();
    expect(reg.list()).toEqual([]);
    t += UNREADABLE_GRACE_MS;
    expect(reg.list()).toEqual([]);
    expect(logs.some((l) => l.includes('не того вида — доступа нет ни у одного устройства'))).toBe(true);
    pair();
    const aside = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('devices.json.broken-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8')).toBe('{ сломано');
  });

  it('a file caught half-written (an editor empties it first) keeps the list for a moment; still broken after that — nobody gets in', () => {
    const { cookie, id } = pair();
    const revoked: string[] = [];
    reg.on('revoked', (x) => revoked.push(x));
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '');
    t += 1_000;
    expect(reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)?.id).toBe(id);
    expect(revoked).toEqual([]);
    // a write of our own waits until the file reads again
    expect(refusal(() => reg.setPush(id, SUB)).status).toBe(500);
    fs.writeFileSync(file, good);
    t += 1_000;
    expect(reg.authenticate(`${DEVICE_COOKIE}=${cookie}`)?.id).toBe(id);
    fs.writeFileSync(file, '');
    t += 1_000;
    reg.has(id);
    t += UNREADABLE_GRACE_MS;
    expect(reg.has(id)).toBe(false);
    expect(revoked).toEqual([id]);
  });

  it('a device removed by hand stays removed: the minute’s write of last_seen reads the file first', () => {
    const a = pair('A');
    const b = pair('B');
    t += 1_000;
    reg.authenticate(`${DEVICE_COOKIE}=${a.cookie}`); // last_seen waits for its minute
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { devices: Array<{ id: string }> };
    fs.writeFileSync(file, JSON.stringify({ ...raw, devices: raw.devices.filter((d) => d.id !== a.id) }));
    const revoked: string[] = [];
    reg.on('revoked', (x) => revoked.push(x));
    reg.flush();
    expect(revoked).toEqual([a.id]);
    expect((JSON.parse(fs.readFileSync(file, 'utf8')) as { devices: Array<{ id: string }> }).devices.map((d) => d.id)).toEqual([b.id]);
    expect(reg.authenticate(`${DEVICE_COOKIE}=${a.cookie}`)).toBeNull();
    // the same for the cookie set again after a week, and for a subscription
    t += COOKIE_REFRESH_MS;
    const authB = reg.authenticate(`${DEVICE_COOKIE}=${b.cookie}`)!;
    fs.writeFileSync(file, JSON.stringify({ version: 1, devices: [] }));
    expect(reg.refreshCookie(authB)).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices).toEqual([]);
  });

  it('a board that only listens loses its device within a second of a hand removal', async () => {
    const { id } = pair();
    const revoked: string[] = [];
    reg.on('revoked', (x) => revoked.push(x));
    reg.connected(id, {});
    fs.writeFileSync(file, JSON.stringify({ version: 1, devices: [] }));
    t += 1_000;
    await new Promise((r) => setTimeout(r, 1_200));
    expect(revoked).toEqual([id]);
  });

  it('a clock set back neither blocks the claims nor keeps the window open', () => {
    const code = reg.startPairing('qed.test').code;
    later();
    expect(reg.claim(code, 'a').request).toBeTruthy();
    t -= 3_600_000;
    expect(reg.pairing()).toBeNull(); // opened «in the future» now: closed, never ten minutes plus an hour
    const again = reg.startPairing('qed.test').code;
    expect(reg.claim(again, 'b').request).toBeTruthy(); // the last claim is an hour «ahead»: no 429 for that
  });

  it('records of another shape are skipped, a BOM is fine', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const good = { id: 'AAAAAAAAAAAA', name: 'x', secret_sha256: 'a'.repeat(64), added: '2026-10-01T00:00:00.000Z', last_seen: null, cookie_set: '2026-10-01T00:00:00.000Z', push: null };
    const text = JSON.stringify({ version: 1, devices: [good, { id: 'короткий' }, { ...good, secret_sha256: 'zz' }, good] });
    fs.writeFileSync(file, String.fromCharCode(0xfeff) + text);
    reg.stop();
    reg = make();
    expect(reg.list().map((d) => d.id)).toEqual(['AAAAAAAAAAAA']);
  });
});

describe('presence', () => {
  it('online while a board is connected; looking while one of them is visible; events only on online changes', () => {
    const { id } = pair();
    let changes = 0;
    reg.on('change', () => changes++);
    const a = {};
    const b = {};
    reg.connected(id, a);
    reg.connected(id, b);
    expect(changes).toBe(1);
    expect(reg.isOnline(id)).toBe(true);
    expect(reg.isLooking(id)).toBe(false); // looking only once the board says so
    reg.presence(id, b, true);
    expect(reg.isLooking(id)).toBe(true);
    reg.disconnected(id, b);
    expect(reg.isLooking(id)).toBe(false);
    expect(reg.isOnline(id)).toBe(true);
    reg.disconnected(id, a);
    expect(reg.isOnline(id)).toBe(false);
    expect(changes).toBe(2);
    expect(reg.list()[0].online).toBe(false);
  });
});

describe('notifications', () => {
  it('a subscription with its key: targets carry the name and the key; a drop forgets both', () => {
    const { id } = pair('Android · Chrome');
    reg.setPush(id, SUB, 'KEY');
    expect(reg.pushTargets()).toEqual([{ id, sub: SUB, name: 'Android · Chrome', key: 'KEY' }]);
    expect(reg.list()[0].push).toBe(true);
    reg.stop();
    reg = make();
    expect(reg.pushTargets()).toEqual([{ id, sub: SUB, name: 'Android · Chrome', key: 'KEY' }]);
    reg.dropPush(id);
    expect(reg.pushTargets()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0]).toMatchObject({ push: null, push_key: null });
  });

  it('a subscription the server must not post to is refused', () => {
    expect(parsePushSubscription(SUB)).toEqual(SUB);
    const bad = (patch: Record<string, unknown>) => parsePushSubscription({ ...SUB, ...patch });
    expect(bad({ endpoint: 'http://fcm.googleapis.com/x' })).toMatch(/https/);
    for (const host of ['https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://printer.local/x', 'https://intranet/x', 'https://10.0.0.5:4242/x'])
      expect(bad({ endpoint: host })).toMatch(/не служба уведомлений/);
    expect(bad({ endpoint: sampleLoginUrl('https://fcm.googleapis.com/x', 'user', 'pw') })).toMatch(/https/);
    expect(bad({ keys: { p256dh: AUTH, auth: AUTH } })).toMatch(/p256dh/);
    expect(bad({ keys: { p256dh: P256DH, auth: P256DH } })).toMatch(/auth/);
    expect(bad({ keys: undefined })).toMatch(/ключи/);
    expect(bad({ expirationTime: 'завтра' })).toMatch(/expirationTime/);
    expect(parsePushSubscription([])).toMatch(/объект/);
  });
});

describe('names and cookies', () => {
  it('a device name: one line, no control or direction characters, at most 40 characters; empty → «Устройство»', () => {
    expect(deviceName('  Android\n·\tChrome  ')).toBe('Android · Chrome');
    expect(deviceName(`Mac${String.fromCharCode(0x202e)}irafaS`)).toBe('Mac irafaS');
    expect(deviceName(`a${String.fromCharCode(0x2028)}b${String.fromCharCode(0)}c`)).toBe('a b c');
    expect(Array.from(deviceName('я'.repeat(100)))).toHaveLength(40);
    expect(deviceName('😀'.repeat(50))).toBe('😀'.repeat(40)); // never half a character
    expect(deviceName('')).toBe('Устройство');
    expect(deviceName(String.fromCharCode(0x200b))).toBe('Устройство');
    expect(deviceName(undefined)).toBe('Устройство');
  });

  it('cookie values by name, quoted or not, from one header or several', () => {
    expect(cookieValues('a=1; __Host-qed=x.y; b=2', DEVICE_COOKIE)).toEqual(['x.y']);
    expect(cookieValues(['__Host-qed="q"', 'c=3'], DEVICE_COOKIE)).toEqual(['q']);
    expect(cookieValues('__Host-qedx=1; qed=2', DEVICE_COOKIE)).toEqual([]);
    expect(cookieValues(undefined, DEVICE_COOKIE)).toEqual([]);
  });
});

describe('device permissions (T-341 settings)', () => {
  it('defaults settings to false for newly paired, legacy, partial and malformed devices', () => {
    const { id } = pair('Mac · Safari');
    expect(reg.get(id)?.permissions).toEqual({ board: true, files: false, commands: false, settings: false });
    expect(reg.canSettings(id)).toBe(false);

    // legacy record without permissions, pre-T-341 permissions without settings, and malformed settings value
    const legacy = { id: 'LEGACY000001', name: 'Old', secret_sha256: 'a'.repeat(64), added: '2026-10-01T00:00:00.000Z', last_seen: null, cookie_set: '2026-10-01T00:00:00.000Z', push: null };
    const partial = { ...legacy, id: 'PARTIAL00002', name: 'Partial', permissions: { board: true, files: true, commands: false } };
    const malformed = { ...legacy, id: 'MALFORM00003', name: 'Bad', permissions: { board: true, files: false, commands: false, settings: 'yes' } };
    fs.writeFileSync(file, JSON.stringify({ version: 1, devices: [legacy, partial, malformed] }));
    reg.stop();
    reg = make();
    expect(reg.get('LEGACY000001')?.permissions).toEqual({ board: true, files: false, commands: false, settings: false });
    expect(reg.get('PARTIAL00002')?.permissions).toEqual({ board: true, files: true, commands: false, settings: false });
    expect(reg.get('MALFORM00003')?.permissions).toEqual({ board: true, files: false, commands: false, settings: false });
    expect(reg.canSettings('LEGACY000001')).toBe(false);
    expect(reg.canSettings('PARTIAL00002')).toBe(false);
    expect(reg.canSettings('MALFORM00003')).toBe(false);
  });

  it('toggles settings, notifies device-updated live (and on external file edit), and requires board access', () => {
    const { id } = pair('MacBook');
    const updated: string[] = [];
    const closed: string[] = [];
    reg.on('device-updated', (x) => updated.push(x));
    reg.on('board-closed', (x) => closed.push(x));

    reg.setPermissions(id, { settings: true });
    expect(reg.canSettings(id)).toBe(true);
    expect(reg.get(id)?.permissions).toEqual({ board: true, files: false, commands: false, settings: true });
    expect(updated).toEqual([id]);

    reg.setPermissions(id, { settings: false });
    expect(reg.canSettings(id)).toBe(false);
    expect(updated).toEqual([id, id]);

    // External hand edit granting settings is picked up on sync
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: 1; devices: Array<{ id: string; permissions?: Record<string, boolean> }> };
    raw.devices[0].permissions = { board: true, files: false, commands: false, settings: true };
    fs.writeFileSync(file, JSON.stringify(raw));
    t += 2_000;
    expect(reg.canSettings(id)).toBe(true);
    expect(updated).toEqual([id, id, id]);

    // Turning off board revokes canSettings and emits board-closed instead of device-updated
    reg.setPermissions(id, { board: false });
    expect(reg.canSettings(id)).toBe(false);
    expect(closed).toEqual([id]);
    expect(updated).toEqual([id, id, id]);
  });
});
