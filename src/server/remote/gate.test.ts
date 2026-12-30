/**
 * The device listener end to end (T-034): a real `startServer` with a RemoteService whose certificate, notifications
 * and self-test are fakes; clients over HTTPS / WSS with the test certificate (CN qed.test). The security cases: forged
 * and stale cookies, a foreign Origin, the PC's routes from a device, a revoke in the middle of open sockets, two tabs of
 * one device, a server without a certificate, a new certificate (TLS 1.3 kept), a busy port; nothing secret reaches the
 * journal.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { connect as tlsConnect, type SecureVersion, type TLSSocket } from 'node:tls';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';
import {
  DEVICE_COOKIE,
  WS_CLOSE_UNPAIRED,
  type AppState,
  type CaaRecord,
  type CertInfo,
  type ChatFileTicketResponse,
  type ErrorResponse,
  type MeResponse,
  type PairClaimResponse,
  type PairStatusResponse,
  type RemoteStatus,
  type ServerMessage,
} from '../../shared/api.js';
import type { RunSelfResult } from '../../shared/self.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import { HttpError } from '../app.js';
import { createRequestHandler, DEVICE_HEADERS, IMMUTABLE_CACHE, type DeviceHttp } from '../http.js';
import type { Runner } from '../runner.js';
import { startServer, type RunningServer } from '../serve.js';
import { testTlsCert } from './cert-testkit.js';
import { GATE_KEEP_ALIVE_MS } from './gate.js';
import { RemoteService, type CertPart, type NotifierArgs, type PushPart } from './service.js';
import type { CaaResult } from './status.js';

const { cert: CERT_A, key: KEY_A } = testTlsCert(['qed.test', 'localhost']);
/** a second ephemeral certificate of qed.test: the renewal case */
const { cert: CERT_B, key: KEY_B } = testTlsCert(['qed.test', 'localhost']);
const DOMAIN = 'qed.test';
const ORIGIN = `https://${DOMAIN}`;

// ---------- fakes ------------------------------------------------------------------------------------

class FakeCert extends EventEmitter implements CertPart {
  state: CertInfo = { state: 'valid', not_after: '2126-09-29T20:04:48.000Z', renew_at: null, step: null, problem: null };
  dnsKey = true;
  started = 0;
  stopped = 0;
  renews = 0;
  dnsAnswer: { state: 'ok' | 'fail' | 'wait'; addresses: string[] } = { state: 'ok', addresses: ['203.0.113.5'] };
  caaAnswer: CaaResult = 'ok';
  constructor(public pem: { cert: string; key: string } | null) {
    super();
  }
  info(): CertInfo {
    return this.state;
  }
  tls(): { cert: string; key: string } | null {
    return this.pem;
  }
  hasDnsKey(): boolean {
    return this.dnsKey;
  }
  async setDnsKey(): Promise<void> {
    this.dnsKey = true;
  }
  forgetDnsKey(): void {
    this.dnsKey = false;
  }
  caaRecords(): CaaRecord[] {
    return [{ host: '', flags: 0, tag: 'issue', value: 'letsencrypt.org; accounturi=https://acme.test/acct/1; validationmethods=dns-01' }];
  }
  async verifyDns() {
    return this.dnsAnswer;
  }
  async verifyCaa(): Promise<CaaResult> {
    return this.caaAnswer;
  }
  async renewNow(): Promise<void> {
    this.renews++;
  }
  start(): void {
    this.started++;
  }
  stop(): void {
    this.stopped++;
  }
  swap(pem: { cert: string; key: string } | null): void {
    this.pem = pem;
    this.emit('change');
  }
}

const fakePush: PushPart = { publicKey: () => 'BPUBLICKEY', send: async () => 'ok' };

const idleRunner: Runner = { run: async (): Promise<RunSelfResult> => ({ code: 2, stdout: '', stderr: 'не в этом тесте' }) };

// ---------- clients ----------------------------------------------------------------------------------

interface Reply<T = unknown> {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  /** the body as it came over the wire (compressed, if it was) */
  raw: Buffer;
  body: T;
  protocol: string | null;
  fingerprint: string | null;
}

interface DOpts {
  body?: unknown;
  /** the device cookie value `<id>.<secret>` */
  cookie?: string;
  /** a raw Cookie header instead */
  cookieHeader?: string;
  origin?: string;
  host?: string;
  maxVersion?: SecureVersion;
  insecure?: boolean;
  /** more request headers (Accept-Encoding, If-None-Match) */
  headers?: Record<string, string>;
}

/** A request to the device listener as a browser of a device makes it (Host = the domain, TLS with SNI). */
function dreq<T = unknown>(port: number, method: string, p: string, o: DOpts = {}): Promise<Reply<T>> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: o.host ?? DOMAIN, ...o.headers };
    if (o.origin) headers.origin = o.origin;
    if (o.cookie) headers.cookie = `${DEVICE_COOKIE}=${o.cookie}`;
    if (o.cookieHeader) headers.cookie = o.cookieHeader;
    if (data !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(data));
    }
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers,
        servername: DOMAIN,
        agent: false,
        ...(o.insecure ? { rejectUnauthorized: false } : { ca: CERT_A }),
        ...(o.maxVersion ? { maxVersion: o.maxVersion } : {}),
      },
      (res) => {
        const sock = res.socket as TLSSocket;
        const protocol = sock.getProtocol?.() ?? null;
        const fingerprint = sock.getPeerCertificate?.()?.fingerprint256 ?? null;
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString('utf8');
          let body: unknown = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, raw, body: body as T, protocol, fingerprint });
        });
      },
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

interface Conn {
  ws: WebSocket;
  all: ServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
  send(m: unknown): void;
  wait(pred: (m: ServerMessage) => boolean, ms?: number): Promise<ServerMessage>;
}

function track(ws: WebSocket): Conn {
  const all: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    all.push(m);
    for (const w of [...waiters])
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  return {
    ws,
    all,
    closed,
    send: (m) => ws.send(JSON.stringify(m)),
    wait: (pred, ms = 5_000) => {
      const found = all.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`ws: не дождался; получено: ${all.map((m) => m.type).join(',')}`)), ms);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

interface WsOpts {
  cookie?: string;
  /** null — no Origin header */
  origin?: string | null;
  host?: string;
}

function wsHeaders(o: WsOpts): Record<string, string> {
  const h: Record<string, string> = { Host: o.host ?? DOMAIN };
  if (o.origin !== null) h.Origin = o.origin ?? ORIGIN;
  if (o.cookie) h.Cookie = `${DEVICE_COOKIE}=${o.cookie}`;
  return h;
}

/** A board of a device: the socket open, its first `state` received. */
async function dws(port: number, o: WsOpts = {}): Promise<Conn> {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { ca: CERT_A, servername: DOMAIN, headers: wsHeaders(o) });
  const c = track(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_q, res) => reject(new Error(`отказ ${res.statusCode}`)));
  });
  await c.wait((m) => m.type === 'state');
  return c;
}

/** The status a refused upgrade got. */
function dwsStatus(port: number, o: WsOpts = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { ca: CERT_A, servername: DOMAIN, headers: wsHeaders(o) });
    ws.on('unexpected-response', (_q, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error('принят'));
    });
    ws.on('error', reject);
  });
}

/** Bytes as they are over TLS: the first chunk of the answer. */
function rawTls(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host: '127.0.0.1', port, servername: DOMAIN, ca: CERT_A }, () => s.write(request));
    s.setEncoding('utf8');
    s.once('data', (d: string) => {
      resolve(d);
      s.destroy();
    });
    s.once('error', reject);
  });
}

async function pc<T = unknown>(base: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + p, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed as T };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('не дождался');
}

function writeSetup(home: string, listen = 42443, devices: unknown[] = []): void {
  fs.mkdirSync(path.join(home, 'remote'), { recursive: true });
  fs.writeFileSync(path.join(home, 'remote', 'remote.json'), JSON.stringify({ host: '203.0.113.5', listen: 42022, hostKey: 'ssh-ed25519 AAAA', devices, https: { domain: DOMAIN, zone: DOMAIN, listen } }));
}

interface Rig {
  home: string;
  srv: RunningServer;
  remote: RemoteService;
  cert: FakeCert;
  port: number;
  logs: string[];
  notifier: { args: NotifierArgs | null; stopped: boolean };
  clock: { t: number };
  close(): Promise<void>;
}

async function rig(o: { pem?: { cert: string; key: string } | null; listen?: number; fileListen?: number; retryMs?: number } = {}): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-вход-'));
  writeSetup(home, o.fileListen ?? 42443);
  const ui = path.join(home, 'ui');
  fs.mkdirSync(path.join(ui, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>QED</title>');
  fs.writeFileSync(path.join(ui, 'assets', 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(ui, 'manifest.webmanifest'), '{}');
  const cert = new FakeCert(o.pem === undefined ? { cert: CERT_A, key: KEY_A } : o.pem);
  const logs: string[] = [];
  const notifier = { args: null as NotifierArgs | null, stopped: false };
  const clock = { t: Date.now() };
  const remote = new RemoteService({
    env: { QED_HOME: home },
    log: (l) => void logs.push(l),
    now: () => clock.t,
    cert: () => cert,
    push: () => fakePush,
    notifier: (args) => {
      notifier.args = args;
      return () => {
        notifier.stopped = true;
      };
    },
    ping: async () => ({ ok: true }),
    pidAlive: () => true,
    ...(o.listen === undefined && o.fileListen === undefined ? { listen: 0 } : o.listen !== undefined ? { listen: o.listen } : {}),
    retryMs: o.retryMs ?? 100,
  });
  const srv = await startServer({
    root: null,
    port: 0,
    runner: idleRunner,
    staticDir: ui,
    recentFile: path.join(home, 'recent.json'),
    settingsFile: path.join(home, 'settings.json'),
    log: (l) => void logs.push(l),
    watch: false,
    remote,
  });
  return {
    home,
    srv,
    remote,
    cert,
    port: remote.listenerPort() ?? 0,
    logs,
    notifier,
    clock,
    close: async () => {
      await srv.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Pairs a device over HTTP the way the boards do it; returns its cookie value, id and what passed by. */
async function pairDevice(r: Rig, name = 'Android · Chrome'): Promise<{ cookie: string; id: string; code: string; request: string }> {
  const opened = await pc<RemoteStatus>(r.srv.url, 'POST', '/api/remote/pairing');
  expect(opened.status).toBe(200);
  const code = opened.body.pairing!.code;
  r.clock.t += 2_000; // the shared limit: one claim a second
  const claim = await dreq<PairClaimResponse>(r.port, 'POST', '/api/pair/claim', { body: { code, name }, origin: ORIGIN });
  expect(claim.status, claim.text).toBe(200);
  const request = claim.body.request;
  expect(claim.body.check).toMatch(/^\d{4}$/);
  const waiting = await dreq<PairStatusResponse>(r.port, 'GET', `/api/pair/status?request=${request}`);
  expect(waiting.body).toEqual({ state: 'waiting' });
  expect(waiting.headers['set-cookie']).toBeUndefined();
  // the person allows the request whose digits are on the screen of their own device
  const st = await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote');
  const req = st.body.pairing!.requests.find((x) => x.check === claim.body.check)!;
  expect(req.name).toBe(name);
  const decided = await pc<RemoteStatus>(r.srv.url, 'POST', '/api/remote/pairing/decide', { request: req.id, approve: true });
  expect(decided.status).toBe(200);
  expect(decided.body.pairing).toBeNull();
  const approved = await dreq<PairStatusResponse>(r.port, 'GET', `/api/pair/status?request=${request}`);
  expect(approved.body.state).toBe('approved');
  const setCookie = String(approved.headers['set-cookie']);
  expect(setCookie).toMatch(/^__Host-qed=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000$/);
  const cookie = /^__Host-qed=([^;]+);/.exec(setCookie)![1];
  return { cookie, id: approved.body.device!.id, code, request };
}

// ---------- the main rig -----------------------------------------------------------------------------

describe('the device listener', () => {
  let r: Rig;
  beforeAll(async () => {
    r = await rig();
    expect(r.port).toBeGreaterThan(0);
  });
  afterAll(async () => {
    await r.close();
    expect(r.cert.stopped).toBe(1);
    expect(r.notifier.stopped).toBe(true);
  });

  it('TLS 1.3 only; the security headers on every answer; the static UI without login, the API without the cookie → 401 unpaired', async () => {
    const index = await dreq(r.port, 'GET', '/');
    expect(index.status).toBe(200);
    expect(index.protocol).toBe('TLSv1.3');
    expect(index.text).toContain('<title>QED</title>');
    for (const [k, v] of DEVICE_HEADERS) expect(index.headers[k.toLowerCase()]).toBe(v);
    expect((await dreq(r.port, 'GET', '/assets/app.js')).status).toBe(200);
    expect((await dreq(r.port, 'GET', '/manifest.webmanifest')).headers['content-type']).toBe('application/manifest+json');
    await expect(dreq(r.port, 'GET', '/', { maxVersion: 'TLSv1.2' })).rejects.toThrow();
    for (const p of ['/api/state', '/api/me', '/api/health', '/api/tasks', '/api/push', '/api/limits']) {
      const res = await dreq<ErrorResponse>(r.port, 'GET', p);
      expect(res.status, p).toBe(401);
      expect(res.body.code).toBe('unpaired');
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000');
    }
    expect((await dreq(r.port, 'POST', '/api/tasks', { body: { text: 'чужая задача' } })).status).toBe(401);
  });

  it('the static UI to a device (T-041): text compressed by Accept-Encoding, a hashed asset kept a year, 304 by the ETag of any encoding', async () => {
    const ui = path.join(r.home, 'ui');
    const js = `console.log(${JSON.stringify('доска на телефоне '.repeat(400))});`;
    fs.writeFileSync(path.join(ui, 'assets', 'index-T041AbCd.js'), js);
    fs.writeFileSync(path.join(ui, 'icon-big.png'), crypto.randomBytes(4096));
    const get = (p: string, headers: Record<string, string> = {}) => dreq(r.port, 'GET', p, { headers });

    const br = await get('/assets/index-T041AbCd.js', { 'accept-encoding': 'gzip, deflate, br, zstd' });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['cache-control']).toBe(IMMUTABLE_CACHE);
    expect(br.headers.vary).toBe('Accept-Encoding');
    expect(br.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(Number(br.headers['content-length'])).toBe(br.raw.length);
    expect(br.raw.length).toBeLessThan(Buffer.byteLength(js) / 4);
    expect(zlib.brotliDecompressSync(br.raw).toString('utf8')).toBe(js);
    for (const [k, v] of DEVICE_HEADERS) expect(br.headers[k.toLowerCase()]).toBe(v);

    const gz = await get('/assets/index-T041AbCd.js', { 'accept-encoding': 'br;q=0, gzip' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gz.raw).toString('utf8')).toBe(js);
    const plain = await get('/assets/index-T041AbCd.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('Accept-Encoding');
    expect(plain.text).toBe(js);
    expect((await get('/assets/index-T041AbCd.js', { 'accept-encoding': 'identity' })).headers['content-encoding']).toBeUndefined();
    expect((await get('/assets/index-T041AbCd.js', { 'accept-encoding': '*;q=0.5' })).headers['content-encoding']).toBe('br');

    // one content, an ETag per encoding; a browser holding any of them gets 304
    const tags = [br, gz, plain].map((x) => String(x.headers.etag));
    expect(new Set(tags).size).toBe(3);
    expect(tags[0]).toMatch(/\.br"$/);
    expect(tags[1]).toMatch(/\.gz"$/);
    for (const tag of tags) {
      const again = await get('/assets/index-T041AbCd.js', { 'accept-encoding': 'br', 'if-none-match': tag });
      expect(again.status, tag).toBe(304);
      expect(again.raw.length).toBe(0);
      expect(again.headers['content-encoding']).toBeUndefined();
      expect(again.headers['strict-transport-security']).toBe('max-age=31536000');
    }

    // small text and pictures go as they are; the page and the rest are asked every time
    const tiny = await get('/assets/app.js', { 'accept-encoding': 'br' });
    expect(tiny.headers['content-encoding']).toBeUndefined();
    expect(tiny.headers['cache-control']).toBe('no-cache');
    const png = await get('/icon-big.png', { 'accept-encoding': 'br, gzip' });
    expect(png.headers['content-encoding']).toBeUndefined();
    expect(png.headers.vary).toBeUndefined();
    expect(png.raw.length).toBe(4096);
    const page = await get('/', { 'accept-encoding': 'br' });
    expect(page.headers['cache-control']).toBe('no-cache');
    expect(page.headers.etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);

    // HEAD: the headers of GET, no body
    const head = await dreq(r.port, 'HEAD', '/assets/index-T041AbCd.js', { headers: { 'accept-encoding': 'br' } });
    expect(head.headers['content-encoding']).toBe('br');
    expect(head.headers['content-length']).toBe(String(br.raw.length));
    expect(head.raw.length).toBe(0);
  });

  it('a device board’s socket compresses frames (permessage-deflate); the board on the PC keeps them plain; its journal lines name the device', async () => {
    const { cookie, id } = await pairDevice(r, 'Телефон для сжатия');
    const dev = await dws(r.port, { cookie });
    expect(dev.ws.extensions).toContain('permessage-deflate');
    dev.send({ type: 'ping' });
    await dev.wait((m) => m.type === 'pong');
    dev.ws.close();
    const pcWs = track(new WebSocket(`${r.srv.url.replace('http', 'ws')}/ws`));
    await pcWs.wait((m) => m.type === 'state');
    expect(pcWs.ws.extensions).toBe('');
    pcWs.ws.close();

    const before = process.env.QED_HOME;
    process.env.QED_HOME = r.home;
    try {
      const sent = await dreq(r.port, 'POST', '/api/diag', { cookie, origin: ORIGIN, body: { events: [{ kind: 'board-load', at: '2026-10-24T01:41:41.000Z', ms: 2400, page: 1500, kb: 75 }] } });
      expect(sent.status, sent.text).toBe(204);
      expect((await pc(r.srv.url, 'POST', '/api/diag', { events: [{ kind: 'board-load', at: '2026-10-24T01:41:42.000Z', ms: 300 }] })).status).toBe(204);
    } finally {
      if (before === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = before;
    }
    // a stall of the server's own event loop may land in between: only the boards' lines are asserted
    const lines = fs.readFileSync(path.join(r.home, 'diag.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.from === 'board');
    expect(lines).toEqual([
      { kind: 'board-load', at: '2026-10-24T01:41:41.000Z', ms: 2400, page: 1500, kb: 75, from: 'board', device: id },
      { kind: 'board-load', at: '2026-10-24T01:41:42.000Z', ms: 300, from: 'board' },
    ]);
  });

  it('T-054: a device frame under 1 KB goes as it is, a bigger one compressed (RSV1 on the wire)', async () => {
    const { cookie } = await pairDevice(r, 'Телефон для порога сжатия');
    const dev = await dws(r.port, { cookie });
    // the frames as they come out of TLS: FIN|RSV1|opcode, then the length (a server frame has no mask)
    const frames: Array<{ opcode: number; compressed: boolean; len: number }> = [];
    let buf = Buffer.alloc(0);
    (dev.ws as unknown as { _socket: TLSSocket })._socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          at = 10;
        }
        if (buf.length < at + len) return;
        frames.push({ opcode: buf[0] & 0x0f, compressed: (buf[0] & 0x40) !== 0, len });
        buf = buf.subarray(at + len);
      }
    });
    dev.send({ type: 'ping' });
    await dev.wait((m) => m.type === 'pong');
    const long = 'длинное уведомление '.repeat(60);
    r.srv.app.broadcast({ type: 'toast', level: 'info', message: long });
    expect(await dev.wait((m) => m.type === 'toast')).toEqual({ type: 'toast', level: 'info', message: long });
    const text = frames.filter((f) => f.opcode === 1);
    expect(text).toHaveLength(2);
    expect(text[0]).toMatchObject({ compressed: false, len: JSON.stringify({ type: 'pong' }).length });
    expect(text[1].compressed).toBe(true);
    dev.ws.close();
  });

  it('a foreign page → 403, another name in Host → 421; a request without Origin passes', async () => {
    for (const origin of ['https://evil.example', 'null', 'http://qed.test', 'https://qed.test:443', 'https://qed.test.evil.example']) {
      expect((await dreq(r.port, 'GET', '/api/me', { origin })).status, origin).toBe(403);
      expect((await dreq(r.port, 'POST', '/api/pair/claim', { origin, body: { code: '000000', name: 'x' } })).status, origin).toBe(403);
    }
    expect((await dreq(r.port, 'GET', '/', { host: 'evil.test' })).status).toBe(421);
    expect((await dreq(r.port, 'GET', '/api/me', { host: '127.0.0.1' })).status).toBe(421);
    expect((await dreq(r.port, 'GET', '/', { host: `${DOMAIN}:443` })).status).toBe(200);
    expect((await dreq(r.port, 'GET', '/api/me', { origin: ORIGIN })).status).toBe(401);
    // none of those claims reached the code: no window, no failure counted
    expect((await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote')).body.pairing).toBeNull();
  });

  it('pairing over HTTP: the code shows only on the PC; «Разрешить» → the cookie; the board answers the device then', async () => {
    const pcWs = track(new WebSocket(`${r.srv.url.replace('http', 'ws')}/ws`));
    await pcWs.wait((m) => m.type === 'state');
    // the PC board follows the window over WS, its code included (the device board never gets it: the next tests)
    const opened = await pc<RemoteStatus>(r.srv.url, 'POST', '/api/remote/pairing');
    const shown = opened.body.pairing!.code;
    await pcWs.wait((m) => m.type === 'remote' && m.remote.pairing?.code === shown);
    const { cookie, id, code, request } = await pairDevice(r, 'Mac · Safari');
    expect(code).toBe(shown); // a second press keeps the open window
    await pcWs.wait((m) => m.type === 'remote' && m.remote.pairing === null && m.remote.devices.some((d) => d.id === id));
    const me = await dreq<MeResponse>(r.port, 'GET', '/api/me', { cookie, origin: ORIGIN });
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ where: 'device', device: expect.objectContaining({ id, name: 'Mac · Safari' }), remote_url: ORIGIN });
    expect(me.headers['set-cookie']).toBeUndefined(); // fresh: not set again
    const state = await dreq<{ repo: unknown; tasks: unknown[] }>(r.port, 'GET', '/api/state', { cookie });
    expect(state.status).toBe(200);
    expect(state.body.repo).toBeNull();
    expect((await dreq(r.port, 'GET', '/api/health', { cookie })).status).toBe(200);
    // the journal: who paired, never the code, the claim secret or the cookie
    const all = r.logs.join('\n');
    expect(all).toContain('устройство «Mac · Safari» привязано');
    expect(all).not.toContain(code);
    expect(all).not.toContain(request);
    expect(all).not.toContain(cookie.split('.')[1]);
    expect(all).not.toMatch(DONE_MARKER_RE);
    pcWs.ws.close();
  });

  it('the PC’s own routes from a device → 403 pc-only, with its cookie or without; tricks with the path change nothing', async () => {
    const { cookie } = await pairDevice(r, 'Планшет');
    const pcOnlyRoutes: Array<[string, string]> = [
      ['POST', '/api/shutdown'],
      ['POST', '/api/repos/pick'],
      ['POST', '/api/notify'],
      ['POST', '/hook'],
      ['POST', '/hook/agents'],
      // the chat's http hooks of Claude Code (T-053): the PC's own, a device neither prints into nor answers for Claude Code
      ['POST', '/hook/display'],
      ['POST', '/hook/ask'],
      ['GET', '/api/remote'],
      ['POST', '/api/remote/pairing'],
      ['DELETE', '/api/remote/pairing'],
      ['POST', '/api/remote/pairing/decide'],
      ['PUT', '/api/remote/dns-key'],
      ['POST', '/api/remote/cert'],
      ['POST', '/api/remote/check'],
      ['DELETE', '/api/remote/devices/AAAAAAAAAAAA'],
      ['PATCH', '/api/remote/devices/abc'],
      ['POST', '/api/x/../shutdown'],
      ['POST', '/api/remote/../remote/pairing'],
    ];
    for (const [method, p] of pcOnlyRoutes) {
      for (const c of [cookie, undefined]) {
        const res = await dreq<ErrorResponse>(r.port, method, p, { cookie: c, body: {} });
        expect(res.status, `${method} ${p}`).toBe(403);
        expect(res.body.code).toBe('pc-only');
      }
    }
    // Settings and update routes require auth first (401 without cookie) and the settings right (403 pc-only by default).
    const settingsRoutes: Array<[string, string]> = [
      ['PATCH', '/api/settings'],
      ['PATCH', '/api/helpers/codex'],
      ['PATCH', '/api/voice'],
      ['POST', '/api/voice/check'],
      ['POST', '/api/voice/local'],
      ['POST', '/api/voice/local/import'],
      ['GET', '/api/voice/archive'],
      ['DELETE', '/api/voice/archive'],
      ['POST', '/api/update'],
      ['POST', '/api/providers'],
      ['POST', '/api/roles'],
      ['POST', '/api/roles/rules'],
      ['POST', '/api/profiles'],
    ];
    for (const [method, p] of settingsRoutes) {
      const authed = await dreq<ErrorResponse>(r.port, method, p, { cookie, body: {} });
      expect(authed.status, `${method} ${p} (paired default)`).toBe(403);
      expect(authed.body.code, `${method} ${p} (paired default)`).toBe('pc-only');
      const unauthed = await dreq<ErrorResponse>(r.port, method, p, { body: {} });
      expect(unauthed.status, `${method} ${p} (unpaired)`).toBe(401);
      expect(unauthed.body.code, `${method} ${p} (unpaired)`).toBe('unpaired');
    }
    expect((await dreq(r.port, 'POST', '/api/remote%2Fpairing', { cookie })).status).toBe(404);
    expect((await dreq(r.port, 'POST', '/API/SHUTDOWN', { cookie })).status).toBe(405);
    // the chat of a session is the devices' too (T-053): with the cookie past the gate to the board's routes (no such
    // session here → 404), without it → 401
    for (const p of ['/api/sessions/ffffffff-0000-4000-8000-000000000000/chat', '/api/sessions/ffffffff-0000-4000-8000-000000000000/answer']) {
      expect((await dreq(r.port, 'POST', p, { cookie, body: { text: 'да', ask: 'x' } })).status, p).toBe(404);
      expect((await dreq(r.port, 'POST', p, { body: { text: 'да', ask: 'x' } })).status, p).toBe(401);
    }
    for (const action of ['transcribe', 'cancel']) {
      const url = '/api/voice/local/' + action;
      expect((await dreq(r.port, 'POST', url, { body: {} })).status).toBe(401);
      const paired = await dreq(r.port, 'POST', url, { cookie, body: { id: 'voice-123' } });
      expect(paired.status).toBe(action === 'cancel' ? 200 : 409);
    }
    // Chunked voice diagnostics & archive commit are allowed from paired devices without the settings right (T-388, T-421); unpaired → 401
    const chunkEv = { kind: 'tail_skipped', chunk_index: 1, duration_ms: 250, pause_split: true, reason: 'noise' };
    expect((await dreq(r.port, 'POST', '/api/voice/chunk-event', { cookie, body: chunkEv })).status).toBe(200);
    expect((await dreq(r.port, 'POST', '/api/voice/chunk-event', { body: chunkEv })).status).toBe(401);
    const archiveSaveUrl = '/api/voice/archive/save?id=dict-1234&target=01aaaaaaaaaaaaaaaaaaaaaa&chunks=0';
    expect((await dreq(r.port, 'POST', archiveSaveUrl, { cookie, body: 'RIFF' })).status).toBe(200);
    expect((await dreq(r.port, 'POST', archiveSaveUrl, { body: 'RIFF' })).status).toBe(401);
    // the server still runs and no pairing window was opened by any of it
    const after = await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote');
    expect(after.status).toBe(200);
    expect(after.body.pairing).toBeNull();
    expect(r.srv.app.onShutdownRequest).not.toBeNull();
  });

  it('T-341: settings permission unlocks all program settings and update routes with live WS push while PC-only routes stay locked', async () => {
    const mac = await pairDevice(r, 'MacBook');
    const phone = await pairDevice(r, 'Телефон');
    const macWs = await dws(r.port, { cookie: mac.cookie });
    const phoneWs = await dws(r.port, { cookie: phone.cookie });
    try {
      // Initial WS connect carries current DeviceInfo with settings: false
      const initMe = (await macWs.wait((m) => m.type === 'me')) as Extract<ServerMessage, { type: 'me' }>;
      expect(initMe.device.id).toBe(mac.id);
      expect(initMe.device.permissions).toEqual({ board: true, files: false, commands: false, settings: false });

      // Enable settings for MacBook on PC → live WS push only to MacBook, not Phone
      const markPhone = phoneWs.all.length;
      const grant = await pc<RemoteStatus>(r.srv.url, 'PATCH', `/api/remote/devices/${mac.id}`, { settings: true });
      expect(grant.status).toBe(200);
      const grantedMe = (await macWs.wait((m) => m.type === 'me' && m.device.permissions?.settings === true)) as Extract<ServerMessage, { type: 'me' }>;
      expect(grantedMe.device.id).toBe(mac.id);

      // /api/me reflects settings: true for MacBook and false for Phone
      const meMac = await dreq<MeResponse>(r.port, 'GET', '/api/me', { cookie: mac.cookie });
      expect(meMac.body).toMatchObject({ where: 'device', device: { id: mac.id, permissions: { settings: true } } });
      const mePhone = await dreq<MeResponse>(r.port, 'GET', '/api/me', { cookie: phone.cookie });
      expect(mePhone.body).toMatchObject({ where: 'device', device: { id: phone.id, permissions: { settings: false } } });

      // MacBook can now change settings and reach helpers, providers, voice, roles, profiles and update routes
      const patched = await dreq<{ settings: { draft_sync: boolean; agent_permissions: string; disabled_skills: string[] } }>(r.port, 'PATCH', '/api/settings', {
        cookie: mac.cookie,
        origin: ORIGIN,
        body: { draft_sync: true, agent_permissions: 'full', disabled_skills: ['qed-visual'] },
      });
      expect(patched.status).toBe(200);
      expect(patched.body.settings).toMatchObject({ draft_sync: true, agent_permissions: 'full', disabled_skills: ['qed-visual'] });
      const restoredSkills = await dreq<{ settings: { disabled_skills: string[] } }>(r.port, 'PATCH', '/api/settings', {
        cookie: mac.cookie,
        origin: ORIGIN,
        body: { disabled_skills: [] },
      });
      expect(restoredSkills.status).toBe(200);
      expect(restoredSkills.body.settings.disabled_skills).toEqual([]);

      for (const [method, p, body] of [
        ['PATCH', '/api/helpers/codex', {}],
        ['POST', '/api/providers', {}],
        ['PATCH', '/api/voice', {}],
        ['GET', '/api/voice/archive', undefined],
        ['DELETE', '/api/voice/archive', undefined],
        ['POST', '/api/roles', {}],
        ['POST', '/api/roles/rules', {}],
        ['POST', '/api/profiles', {}],
        ['POST', '/api/update', { version: '99.0.0' }],
      ] as const) {
        const res = await dreq<ErrorResponse>(r.port, method, p, { cookie: mac.cookie, origin: ORIGIN, body });
        expect(res.status, `${method} ${p} allowed for mac`).not.toBe(403);
        expect(res.body?.code, `${method} ${p} not pc-only`).not.toBe('pc-only');
      }

      // Phone without settings right is still blocked on settings and update
      for (const [method, p] of [
        ['PATCH', '/api/settings'],
        ['POST', '/api/update'],
        ['POST', '/api/roles/rules'],
      ] as const) {
        const res = await dreq<ErrorResponse>(r.port, method, p, { cookie: phone.cookie, origin: ORIGIN, body: {} });
        expect(res.status, `${method} ${p} blocked for phone`).toBe(403);
        expect(res.body.code).toBe('pc-only');
      }
      expect(phoneWs.all.slice(markPhone).some((m) => m.type === 'me')).toBe(false);

      expect((await dreq(r.port, 'POST', '/api/voice/local/import', { cookie: mac.cookie, origin: ORIGIN, body: {} })).status).toBe(403);
      // Strictly PC-only routes stay 403 pc-only even for MacBook with settings: true
      for (const [method, p] of [
        ['GET', '/api/remote'],
        ['POST', '/api/remote/pairing'],
        ['PATCH', `/api/remote/devices/${mac.id}`],
        ['DELETE', `/api/remote/devices/${phone.id}`],
        ['POST', '/api/shutdown'],
        ['POST', '/api/repos/pick'],
        ['POST', '/hook'],
        ['POST', '/hook/ask'],
        ['POST', '/api/notify'],
        ['GET', '/api/device-agents'],
        ['POST', '/api/device-jobs'],
        ['POST', '/api/sessions/subagent'],
      ] as const) {
        const res = await dreq<ErrorResponse>(r.port, method, p, { cookie: mac.cookie, origin: ORIGIN, body: {} });
        expect(res.status, `${method} ${p} stays pc-only`).toBe(403);
        expect(res.body.code, `${method} ${p} code pc-only`).toBe('pc-only');
      }

      // Revoking settings right on PC pushes live WS update and blocks writes immediately
      const revokeSettings = await pc<RemoteStatus>(r.srv.url, 'PATCH', `/api/remote/devices/${mac.id}`, { settings: false });
      expect(revokeSettings.status).toBe(200);
      await macWs.wait((m) => m.type === 'me' && m.device.permissions?.settings === false);
      const afterRevoke = await dreq<ErrorResponse>(r.port, 'PATCH', '/api/settings', {
        cookie: mac.cookie,
        origin: ORIGIN,
        body: { draft_sync: false },
      });
      expect(afterRevoke.status).toBe(403);
      expect(afterRevoke.body.code).toBe('pc-only');
      const updAfterRevoke = await dreq<ErrorResponse>(r.port, 'POST', '/api/update', {
        cookie: mac.cookie,
        origin: ORIGIN,
        body: { version: '99.0.0' },
      });
      expect(updAfterRevoke.status).toBe(403);
      expect(updAfterRevoke.body.code).toBe('pc-only');
    } finally {
      macWs.ws.close();
      phoneWs.ws.close();
    }
  });

  it('a forged or stale cookie → 401 on REST and WebSocket; a revoke closes both tabs of the device with 4401 at once', async () => {
    const { cookie, id } = await pairDevice(r, 'Телефон');
    const [devId, secret] = cookie.split('.');
    const forged = `${devId}.${secret.slice(0, -2)}${secret.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await dreq(r.port, 'GET', '/api/state', { cookie: forged })).status).toBe(401);
    expect((await dreq(r.port, 'GET', '/api/state', { cookie: `AAAAAAAAAAAA.${secret}` })).status).toBe(401);
    expect((await dreq(r.port, 'GET', '/api/state', { cookieHeader: `${DEVICE_COOKIE}=${cookie.toUpperCase()}` })).status).toBe(401);
    expect(await dwsStatus(r.port, { cookie: forged })).toBe(401);
    // two tabs of one device
    const tab1 = await dws(r.port, { cookie });
    const tab2 = await dws(r.port, { cookie });
    tab2.send({ type: 'presence', visible: true });
    await until(() => r.remote.devices.isLooking(id));
    const listed = await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote');
    expect(listed.body.devices.find((d) => d.id === id)).toMatchObject({ online: true, name: 'Телефон' });
    // revoke on the PC in the middle of open sockets
    const revoked = await pc<RemoteStatus>(r.srv.url, 'DELETE', `/api/remote/devices/${id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.devices.some((d) => d.id === id)).toBe(false);
    expect((await tab1.closed).code).toBe(WS_CLOSE_UNPAIRED);
    expect((await tab2.closed).code).toBe(WS_CLOSE_UNPAIRED);
    await until(() => !r.remote.devices.isOnline(id));
    expect((await dreq(r.port, 'GET', '/api/state', { cookie })).status).toBe(401);
    expect(await dwsStatus(r.port, { cookie })).toBe(401);
    expect((await pc(r.srv.url, 'DELETE', `/api/remote/devices/${id}`)).status).toBe(404);
  });

  it('WebSocket of a device: Origin exactly the domain and the cookie; ping → pong; `remote` never reaches it', async () => {
    const { cookie } = await pairDevice(r, 'Окно');
    expect(await dwsStatus(r.port, {})).toBe(401);
    expect(await dwsStatus(r.port, { cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await dwsStatus(r.port, { cookie, origin: null })).toBe(403);
    expect(await dwsStatus(r.port, { cookie, host: 'evil.test' })).toBe(421);
    const dev = await dws(r.port, { cookie });
    const pcWs = track(new WebSocket(`${r.srv.url.replace('http', 'ws')}/ws`));
    await pcWs.wait((m) => m.type === 'state');
    dev.send({ type: 'ping' });
    await dev.wait((m) => m.type === 'pong');
    dev.send({ type: 'presence', visible: 'да' });
    expect((await dev.wait((m) => m.type === 'error')).type).toBe('error');
    // the PC opens a window: its boards hear of it, the device board does not
    await pc(r.srv.url, 'POST', '/api/remote/pairing');
    await pcWs.wait((m) => m.type === 'remote' && !!m.remote.pairing);
    await pc(r.srv.url, 'DELETE', '/api/remote/pairing');
    await pcWs.wait((m) => m.type === 'remote' && !m.remote.pairing);
    await new Promise((res) => setTimeout(res, 100));
    expect(dev.all.some((m) => m.type === 'remote')).toBe(false);
    // the rest of the board does reach it
    r.srv.app.toast('info', 'проверка связи');
    await dev.wait((m) => m.type === 'toast');
    dev.ws.close();
    pcWs.ws.close();
  });

  it('T-227 / T-282: a hidden device stays completely quiet (no states, deltas, or toasts) and catches up once when it looks again', async () => {
    const { cookie } = await pairDevice(r, 'Карман');
    const dev = await dws(r.port, { cookie });
    const pcWs = track(new WebSocket(`${r.srv.url.replace('http', 'ws')}/ws`));
    await pcWs.wait((m) => m.type === 'state');
    const states = (c: Conn) => c.all.filter((m) => m.type === 'state').length;
    dev.send({ type: 'presence', visible: false });
    // the presence is taken before the next frame of the same socket: a ping's answer comes after it
    dev.send({ type: 'ping' });
    await dev.wait((m) => m.type === 'pong');
    const devBefore = states(dev);
    const pcBefore = states(pcWs);
    const mark = dev.all.length;
    for (let i = 0; i < 3; i++) r.srv.app.broadcastState();
    r.srv.app.toast('info', 'после состояний');
    // another project's state is also held quietly while hidden (T-282: zero traffic to frozen phone)
    const now = r.srv.app.buildState();
    const other: ServerMessage = { type: 'state', state: { ...now, repo: { root: path.join(r.home, 'другой'), name: 'другой', branch: null, config: null, trust: null } as unknown as AppState['repo'] } };
    r.srv.app.broadcast(other);
    r.srv.app.broadcastState();
    await until(() => states(pcWs) === pcBefore + 5);
    dev.send({ type: 'ping' });
    await until(() => dev.all.filter((m) => m.type === 'pong').length === 2);
    // only the client-initiated pong arrived while hidden: zero server pushes
    expect(dev.all.slice(mark).map((m) => m.type)).toEqual(['pong']);
    expect(states(dev)).toBe(devBefore);
    // looking again: one fresh state arrives
    dev.send({ type: 'presence', visible: true });
    await until(() => states(dev) === devBefore + 1);
    const last = dev.all.filter((m) => m.type === 'state').pop() as Extract<ServerMessage, { type: 'state' }>;
    expect(last.state.repo).toEqual(now.repo);
    // nothing more was held: looking again sends nothing
    dev.send({ type: 'presence', visible: true });
    dev.send({ type: 'ping' });
    await until(() => dev.all.filter((m) => m.type === 'pong').length === 3);
    expect(states(dev)).toBe(devBefore + 1);
    // a board that looks gets every state as before
    r.srv.app.broadcastState();
    await until(() => states(dev) === devBefore + 2);
    dev.ws.close();
    pcWs.ws.close();
  });

  it('T-227: an idle connection of the listener lives past the board’s 60 s ask of its limits', () => {
    expect(GATE_KEEP_ALIVE_MS).toBeGreaterThan(60_000);
  });

  it('the device unpairs itself (DELETE /api/me): 204, its cookie removed, its socket closed, 401 after', async () => {
    const { cookie, id } = await pairDevice(r, 'Сам');
    const tab = await dws(r.port, { cookie });
    const res = await dreq(r.port, 'DELETE', '/api/me', { cookie, origin: ORIGIN });
    expect(res.status).toBe(204);
    expect(String(res.headers['set-cookie'])).toBe('__Host-qed=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
    expect((await tab.closed).code).toBe(WS_CLOSE_UNPAIRED);
    expect((await dreq(r.port, 'GET', '/api/me', { cookie })).status).toBe(401);
    expect(r.remote.devices.get(id)).toBeNull();
    expect(r.logs).toContain('устройство «Сам» отвязалось само');
  });

  it('notifications: the public key, a subscription with the key it was made with, a refused one, off again', async () => {
    const { cookie, id } = await pairDevice(r, 'С уведомлениями');
    expect((await dreq(r.port, 'GET', '/api/push', { cookie })).body).toEqual({ public_key: 'BPUBLICKEY' });
    const browser = crypto.createECDH('prime256v1');
    browser.generateKeys();
    const sub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/xyz',
      expirationTime: null,
      keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: Buffer.alloc(16, 9).toString('base64url') },
    };
    expect((await dreq(r.port, 'PUT', '/api/push', { cookie, body: sub, origin: ORIGIN })).status).toBe(204);
    // push.ts could never encrypt for a point off the curve: its own words come back
    const offCurve = await dreq<ErrorResponse>(r.port, 'PUT', '/api/push', { cookie, body: { ...sub, keys: { ...sub.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url') } } });
    expect(offCurve.status).toBe(400);
    expect(offCurve.body.error).toBe('ключ p256dh подписки — не точка кривой P-256');
    expect(r.remote.devices.pushTargets().find((x) => x.id === id)).toEqual({ id, sub, name: 'С уведомлениями', key: 'BPUBLICKEY' });
    expect((await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote')).body.devices.find((d) => d.id === id)!.push).toBe(true);
    const local = await dreq<ErrorResponse>(r.port, 'PUT', '/api/push', { cookie, body: { ...sub, endpoint: 'https://127.0.0.1:4242/api/shutdown' } });
    expect(local.status).toBe(400);
    expect((await dreq(r.port, 'PUT', '/api/push', { cookie, body: 'x'.repeat(9000) })).status).toBe(413);
    expect((await dreq(r.port, 'DELETE', '/api/push', { cookie })).status).toBe(204);
    expect(r.remote.devices.pushTargets().some((x) => x.id === id)).toBe(false);
    // the notifier runs over the registry and this server's sessions
    expect(r.notifier.args?.targets).toBe(r.remote.devices);
    expect(r.notifier.args?.app).toBe(r.srv.app);
  });

  it('/api/ping answers the self-test without login; the claim body is small; on the PC the device routes → 400 device-only', async () => {
    expect((await dreq(r.port, 'GET', '/api/ping?n=abc_123-X')).body).toEqual({ app: 'qed', n: 'abc_123-X' });
    expect((await dreq(r.port, 'GET', '/api/ping?n=<script>')).status).toBe(400);
    expect((await dreq(r.port, 'GET', '/api/ping')).status).toBe(400);
    expect((await dreq(r.port, 'POST', '/api/pair/claim', { body: { code: 'x'.repeat(5000) } })).status).toBe(413);
    expect((await dreq(r.port, 'POST', '/api/pair/claim', { body: { code: 1 } })).status).toBe(400);
    expect((await dreq(r.port, 'GET', '/api/pair/status')).status).toBe(400);
    expect((await dreq<PairStatusResponse>(r.port, 'GET', '/api/pair/status?request=nonsense')).body).toEqual({ state: 'expired' });
    expect((await pc(r.srv.url, 'GET', '/api/ping?n=1')).status).toBe(404);
    for (const [method, p] of [
      ['POST', '/api/pair/claim'],
      ['GET', '/api/pair/status'],
      ['GET', '/api/push'],
      ['PUT', '/api/push'],
      ['DELETE', '/api/me'],
    ] as const) {
      const res = await pc<ErrorResponse>(r.srv.url, method, p, method === 'GET' ? undefined : {});
      expect(res.status, `${method} ${p}`).toBe(400);
      expect(res.body.code).toBe('device-only');
    }
    expect((await pc<MeResponse>(r.srv.url, 'GET', '/api/me')).body).toEqual({ where: 'pc', remote_url: ORIGIN });
  });

  it('a request target URL cannot read → 400 before any rule, nothing in the journal; refused upgrades — at most a line a minute', async () => {
    const before = r.logs.length;
    const answer = await rawTls(r.port, `GET //[/${'A'.repeat(8000)} HTTP/1.1\r\nHost: ${DOMAIN}\r\n\r\n`);
    expect(answer).toMatch(/^HTTP\/1\.1 400/);
    expect(answer).toMatch(/strict-transport-security: max-age=31536000/i);
    for (let i = 0; i < 5; i++) expect(await dwsStatus(r.port, { origin: `https://evil${i}.example` })).toBe(403);
    const added = r.logs.slice(before);
    expect(added.filter((l) => l.includes('AAAA') || l.includes('Invalid URL'))).toEqual([]);
    expect(added.filter((l) => l.startsWith('ws: подключение устройства с чужой страницы')).length).toBeLessThanOrEqual(1);
  });

  it('the cookie is set again on GET /api/me once it is a week old', async () => {
    const { cookie } = await pairDevice(r, 'Старое');
    r.clock.t += 8 * 86_400_000;
    const me = await dreq(r.port, 'GET', '/api/me', { cookie });
    expect(me.status).toBe(200);
    expect(String(me.headers['set-cookie'])).toBe(`__Host-qed=${cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000`);
    expect((await dreq(r.port, 'GET', '/api/me', { cookie })).headers['set-cookie']).toBeUndefined();
  });

  it('T-299: single-file ticket opens a chat HTML/PDF from an external browser without cookie, never leaks other routes, and dies on revoke', async () => {
    const { cookie, id: deviceId } = await pairDevice(r, 'iPhone · PWA');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ticket-'));
    const report = path.join(dir, 'report.html');
    const other = path.join(dir, 'other.html');
    fs.writeFileSync(report, '<!DOCTYPE html><h1>Отчёт</h1>');
    fs.writeFileSync(other, '<!DOCTYPE html><h1>Другой</h1>');
    const sid = '11111111-1111-4111-8111-111111111111';
    const origChatFile = r.srv.app.chatFile.bind(r.srv.app);
    r.srv.app.chatFile = async (id, file) => {
      if (id === sid && file === report) return { path: report, name: 'report.html', size: fs.statSync(report).size, kind: 'page' };
      if (id === sid && file === other) return { path: other, name: 'other.html', size: fs.statSync(other).size, kind: 'page' };
      return origChatFile(id, file);
    };
    try {
      // PC board refuses the device-only ticket route
      const onPc = await pc<ErrorResponse>(r.srv.url, 'POST', `/api/sessions/${sid}/file/ticket`, { path: report });
      expect(onPc.status).toBe(400);
      expect(onPc.body.code).toBe('device-only');

      // unpaired device cannot mint a ticket; file not in chat → 404
      expect((await dreq(r.port, 'POST', `/api/sessions/${sid}/file/ticket`, { body: { path: report } })).status).toBe(401);
      expect((await dreq(r.port, 'POST', `/api/sessions/${sid}/file/ticket`, { cookie, origin: ORIGIN, body: { path: path.join(dir, 'secret.html') } })).status).toBe(404);

      // paired device mints a ticket for report.html
      const issued = await dreq<ChatFileTicketResponse>(r.port, 'POST', `/api/sessions/${sid}/file/ticket`, { cookie, origin: ORIGIN, body: { path: report } });
      expect(issued.status).toBe(200);
      const { ticket } = issued.body;
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // external browser (SFSafariViewController, NO cookie!) opens report.html cleanly with sandbox CSP and no-store
      const fileUrl = `/api/sessions/${sid}/file?path=${encodeURIComponent(report)}&ticket=${encodeURIComponent(ticket)}`;
      const opened = await dreq(r.port, 'GET', fileUrl);
      expect(opened.status).toBe(200);
      expect(opened.text).toBe('<!DOCTYPE html><h1>Отчёт</h1>');
      expect(opened.headers['content-security-policy']).toMatch(/^sandbox allow-scripts/);
      expect(opened.headers['content-security-policy']).toContain('allow-popups-to-escape-sandbox');
      expect(opened.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(opened.headers['content-security-policy']).not.toMatch(/allow-same-origin/);
      expect(opened.headers['cache-control']).toBe('private, no-store');
      expect((await dreq(r.port, 'HEAD', fileUrl)).status).toBe(200);

      // ticket is strictly scoped: rejected on another file, another session, any other API route, or foreign Origin
      expect((await dreq(r.port, 'GET', `/api/sessions/${sid}/file?path=${encodeURIComponent(other)}&ticket=${encodeURIComponent(ticket)}`)).status).toBe(401);
      expect((await dreq(r.port, 'GET', `/api/sessions/22222222-2222-4222-8222-222222222222/file?path=${encodeURIComponent(report)}&ticket=${encodeURIComponent(ticket)}`)).status).toBe(401);
      expect((await dreq(r.port, 'GET', `/api/state?ticket=${encodeURIComponent(ticket)}`)).status).toBe(401);
      expect((await dreq(r.port, 'POST', `/api/sessions/${sid}/file/ticket?ticket=${encodeURIComponent(ticket)}`, { body: { path: report } })).status).toBe(401);
      expect((await dreq(r.port, 'GET', fileUrl, { origin: 'null' })).status).toBe(403);

      // revoking the device kills the ticket at once; ticket never enters server logs
      expect((await pc(r.srv.url, 'DELETE', `/api/remote/devices/${deviceId}`)).status).toBe(200);
      const afterRevoke = await dreq<ErrorResponse>(r.port, 'GET', fileUrl);
      expect(afterRevoke.status).toBe(401);
      expect(afterRevoke.body.code).toBe('unpaired');
      expect(r.logs.join('\n')).not.toContain(ticket);
    } finally {
      r.srv.app.chatFile = origChatFile;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a new certificate goes in without a restart and TLS 1.2 stays out; none → every handshake fails; a broken PEM keeps the old one', async () => {
    const a = (await dreq(r.port, 'GET', '/', { insecure: true })).fingerprint;
    r.cert.swap({ cert: CERT_B, key: KEY_B });
    const b = await dreq(r.port, 'GET', '/', { insecure: true });
    expect(b.fingerprint).not.toBe(a);
    expect(b.protocol).toBe('TLSv1.3');
    await expect(dreq(r.port, 'GET', '/', { insecure: true, maxVersion: 'TLSv1.2' })).rejects.toThrow();
    r.cert.swap(null);
    await expect(dreq(r.port, 'GET', '/', { insecure: true })).rejects.toThrow();
    r.cert.swap({ cert: 'не сертификат', key: KEY_A });
    await expect(dreq(r.port, 'GET', '/', { insecure: true })).rejects.toThrow();
    expect(r.logs.some((l) => l.startsWith('вход с других устройств: сертификат не загрузился'))).toBe(true);
    r.cert.swap({ cert: CERT_A, key: KEY_A });
    expect((await dreq(r.port, 'GET', '/')).fingerprint).toBe(a);
  });
});

// ---------- the port and the certificate at start ------------------------------------------------------

describe('the listener’s port', () => {
  it('a server without a certificate holds the port and serves nothing until one comes', async () => {
    const r = await rig({ pem: null });
    try {
      expect(r.port).toBeGreaterThan(0);
      expect(r.cert.started).toBe(1);
      await expect(dreq(r.port, 'GET', '/', { insecure: true })).rejects.toThrow();
      r.cert.swap({ cert: CERT_A, key: KEY_A });
      const res = await dreq(r.port, 'GET', '/');
      expect(res.status).toBe(200);
      expect(res.protocol).toBe('TLSv1.3');
    } finally {
      await r.close();
    }
  });

  it('a busy port: the status says so, the PC routes that need it refuse, the certificate is not run; once free — taken', async () => {
    const port = await freePort();
    const squatter = net.createServer();
    await new Promise<void>((resolve) => squatter.listen(port, '127.0.0.1', resolve));
    const r = await rig({ fileListen: port, retryMs: 50 });
    try {
      expect(r.remote.listenerPort()).toBeNull();
      expect(r.cert.started).toBe(0);
      const st = await pc<RemoteStatus>(r.srv.url, 'GET', '/api/remote');
      expect(st.body.checks.find((c) => c.kind === 'path')).toMatchObject({ state: 'fail', text: `Вход снаружи: порт ${port} на ПК занят другой программой` });
      const refused = await pc<ErrorResponse>(r.srv.url, 'POST', '/api/remote/pairing');
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(new RegExp(`порт ${port} занят`));
      expect(r.logs.filter((l) => l.includes(`порт ${port} занят`))).toHaveLength(1); // one line, not one per try
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
      await until(() => r.remote.listenerPort() === port);
      expect(r.cert.started).toBe(1);
      expect((await dreq(port, 'GET', '/')).status).toBe(200);
    } finally {
      squatter.close();
      await r.close();
    }
  });
});

// ---------- the handler itself -------------------------------------------------------------------------

describe('the device side of the handler', () => {
  it('a failure before the device is known tells it nothing and keeps the query out of the journal', async () => {
    const logs: string[] = [];
    const device: DeviceHttp = {
      origin: ORIGIN,
      hostAllowed: () => true,
      authenticate: () => null,
      me: () => {
        throw new Error('нет');
      },
      unpair: () => '',
      claim: () => {
        throw new Error('C:\\Users\\dev\\.qed\\remote\\devices.json: EBUSY');
      },
      pairStatus: () => {
        throw new Error('сбой');
      },
      pushKey: () => {
        throw new HttpError(503, { error: 'нет' });
      },
      setPush: () => undefined,
    };
    const app = { port: 0 } as never;
    const server = http.createServer(createRequestHandler(app, { staticDir: null, log: (l) => void logs.push(l), remote: device }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      const claim = await fetch(`${base}/api/pair/claim`, { method: 'POST', body: '{}' });
      expect(claim.status).toBe(500);
      expect(await claim.json()).toEqual({ error: 'ошибка сервера' });
      const secret = 'S'.repeat(43);
      expect((await fetch(`${base}/api/pair/status?request=${secret}`)).status).toBe(500);
      expect(logs.join('\n')).not.toContain(secret);
      expect(logs).toContain('GET /api/pair/status: сбой');
    } finally {
      server.close();
    }
  });
});
