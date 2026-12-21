/**
 * Fakes for the voice tests (named *.test.ts so tsc keeps it out of dist; a smoke test inside), all on 127.0.0.1:
 * - fakeOpenRouter: answers GET /api/v1/key, GET /api/v1/models, POST /api/v1/audio/transcriptions as a scripted
 *   OpenRouter would; keeps what it was sent.
 * - fakeProxy: an HTTP CONNECT, SOCKS5 or SOCKS4 proxy (with or without a login) that really tunnels to the target.
 */
import { describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';

export interface Sent {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}

export interface FakeOpenRouter {
  base: string;
  sent: Sent[];
  /** the key OpenRouter takes; another → 401 */
  key: string;
  /** the answer of the next transcriptions: a status and a body */
  transcribe: { status: number; body: unknown };
  close(): Promise<void>;
}

export async function fakeOpenRouter(): Promise<FakeOpenRouter> {
  const fake: FakeOpenRouter = {
    base: '',
    sent: [],
    key: 'sk-or-v1-0123456789abcdef',
    transcribe: { status: 200, body: { text: ' привет, мир ', usage: { seconds: 1.2 } } },
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      const auth = req.headers.authorization;
      fake.sent.push({ method: req.method ?? '', path: req.url ?? '', auth, body });
      const send = (status: number, b: unknown, html = false) => {
        res.writeHead(status, { 'content-type': html ? 'text/html; charset=UTF-8' : 'application/json' });
        res.end(html ? String(b) : JSON.stringify(b));
      };
      const okKey = auth === `Bearer ${fake.key}`;
      if (req.url === '/api/v1/key') {
        if (okKey) send(200, { data: { label: 'test', limit: null, usage: 0 } });
        else send(401, { error: { message: 'No auth credentials found', code: 401 } });
        return;
      }
      if (req.url?.startsWith('/api/v1/models')) {
        send(200, {
          data: [
            { id: 'openai/whisper-large-v3-turbo', name: 'OpenAI: Whisper Large V3 Turbo' },
            { id: 'openai/gpt-4o-mini-transcribe', name: 'OpenAI: GPT-4o Mini Transcribe' },
            { id: 'bad id with spaces', name: 'x' },
          ],
        });
        return;
      }
      if (req.url === '/api/v1/audio/transcriptions' && req.method === 'POST') {
        if (!okKey) send(401, { error: { message: 'User not found.', code: 401 } });
        else send(fake.transcribe.status, fake.transcribe.body);
        return;
      }
      send(404, { error: { message: 'Not Found', code: 404 } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}

/** One recording the fake ChatGPT got: its headers and the multipart part `file`. */
export interface ChatgptSent {
  auth: string | undefined;
  account: string | undefined;
  originator: string | undefined;
  agent: string | undefined;
  /** `Content-Type` of the part `file` */
  type: string;
  filename: string;
  audio: Buffer;
}

export interface FakeChatgpt {
  /** the address of its `/backend-api/transcribe` */
  url: string;
  sent: ChatgptSent[];
  /** the tokens it takes; another → 401 as ChatGPT says it */
  tokens: Set<string>;
  /** the answer to a taken token: a status and a body; `html` — the body as text/html, not JSON (a guard's page) */
  answer: { status: number; body: unknown; html?: boolean };
  /** ms before the answer */
  delayMs: number;
  /** the next this many requests are heard and never answered: a hung way (T-195) */
  hang: number;
  /** the next this many requests have their connection broken once heard */
  drop: number;
  /** GETs of the address: the warm-ups at the microphone's press (T-195), answered 405 as ChatGPT does */
  warmed: number;
  close(): Promise<void>;
}

/** Cuts the part `file` out of a `multipart/form-data` body. */
function filePart(body: Buffer, type: string | undefined): { type: string; filename: string; audio: Buffer } | null {
  const boundary = /boundary=([^;]+)/.exec(type ?? '')?.[1];
  if (!boundary) return null;
  const sep = Buffer.from(`--${boundary}`);
  const start = body.indexOf(sep);
  const headEnd = body.indexOf('\r\n\r\n', start);
  const end = body.indexOf(Buffer.from(`\r\n--${boundary}--`), headEnd);
  if (start < 0 || headEnd < 0 || end < 0) return null;
  const head = body.subarray(start + sep.length, headEnd).toString('utf8');
  if (!/name="file"/.test(head)) return null;
  return {
    type: /Content-Type: (.+)/i.exec(head)?.[1].trim() ?? '',
    filename: /filename="([^"]*)"/.exec(head)?.[1] ?? '',
    audio: body.subarray(headEnd + 4, end),
  };
}

/** ChatGPT's dictation as the live check of 02.11.2026 saw it (codex.ts). */
export async function fakeChatgpt(): Promise<FakeChatgpt> {
  const fake: FakeChatgpt = {
    url: '',
    sent: [],
    tokens: new Set(),
    answer: { status: 200, body: { text: ' привет из ChatGPT ', asset_pointer: 'sediment://file_0', asset_ttl: '30d', asset_format: 'wav' } },
    delayMs: 0,
    hang: 0,
    drop: 0,
    warmed: 0,
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, b: unknown, html = false) => {
        res.writeHead(status, { 'content-type': html ? 'text/html; charset=UTF-8' : 'application/json' });
        res.end(html ? String(b) : JSON.stringify(b));
      };
      if (req.url === '/backend-api/transcribe' && req.method === 'GET') {
        fake.warmed++;
        return send(405, { detail: 'Method Not Allowed' });
      }
      if (req.url !== '/backend-api/transcribe' || req.method !== 'POST') return send(404, { detail: 'Not Found' });
      const part = filePart(Buffer.concat(chunks), req.headers['content-type']);
      if (!part) return send(400, { detail: 'no file' });
      const h = (k: string) => (typeof req.headers[k] === 'string' ? (req.headers[k] as string) : undefined);
      fake.sent.push({ auth: h('authorization'), account: h('chatgpt-account-id'), originator: h('originator'), agent: h('user-agent'), ...part });
      if (fake.hang > 0) {
        fake.hang--;
        return;
      }
      if (fake.drop > 0) {
        fake.drop--;
        req.socket.destroy();
        return;
      }
      const token = (h('authorization') ?? '').replace(/^Bearer /, '');
      setTimeout(() => {
        if (!fake.tokens.has(token)) send(401, { error: { message: 'Could not parse your authentication token. Please try signing in again.', type: null, code: 'unauthorized_unknown', param: null }, status: 401 });
        else if (!part.audio.length) send(400, { detail: 'Unable to determine audio duration' });
        else send(fake.answer.status, fake.answer.body, fake.answer.html);
      }, fake.delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/backend-api/transcribe`;
  fake.close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      // a hung request holds its connection: closed with the server
      server.closeAllConnections();
    });
  return fake;
}

export interface FakeProxy {
  port: number;
  /** tunnels opened, by target `host:port` */
  tunnels: string[];
  close(): Promise<void>;
}

function readN(sock: net.Socket, state: { buf: Buffer }, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tryTake = () => {
      if (state.buf.length >= n) {
        const out = state.buf.subarray(0, n);
        state.buf = state.buf.subarray(n);
        sock.removeListener('data', onData);
        sock.removeListener('close', onClose);
        resolve(out);
        return true;
      }
      return false;
    };
    const onData = (c: Buffer) => {
      state.buf = Buffer.concat([state.buf, c]);
      tryTake();
    };
    const onClose = () => reject(new Error('closed'));
    if (tryTake()) return;
    sock.on('data', onData);
    sock.once('close', onClose);
  });
}

function pipeTo(client: net.Socket, host: string, port: number, rest: Buffer, onUp: () => void): void {
  const up = net.connect({ host, port }, () => {
    onUp();
    if (rest.length) up.write(rest);
    client.pipe(up);
    up.pipe(client);
    client.resume();
  });
  up.on('error', () => client.destroy());
  client.on('error', () => up.destroy());
}

export async function fakeProxy(kind: 'http' | 'socks5' | 'socks4', login?: { user: string; pass: string }): Promise<FakeProxy> {
  const tunnels: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    const st = { buf: Buffer.alloc(0) };
    if (kind === 'http') {
      const onData = (c: Buffer) => {
        st.buf = Buffer.concat([st.buf, c]);
        const end = st.buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        client.removeListener('data', onData);
        client.pause();
        const head = st.buf.subarray(0, end).toString('latin1');
        const rest = st.buf.subarray(end + 4);
        const m = /^CONNECT (\S+):(\d+) HTTP\/1\.[01]/.exec(head);
        if (!m) {
          client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }
        if (login) {
          const want = `Basic ${Buffer.from(`${login.user}:${login.pass}`).toString('base64')}`;
          if (!head.split('\r\n').some((l) => l.toLowerCase() === `proxy-authorization: ${want.toLowerCase()}`)) {
            client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
            return;
          }
        }
        pipeTo(client, m[1].replace(/^\[|\]$/g, ''), Number(m[2]), rest, () => {
          tunnels.push(`${m[1]}:${m[2]}`);
          client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        });
      };
      client.on('data', onData);
      return;
    }
    void (async () => {
      try {
        if (kind === 'socks5') {
          const [ver, n] = await readN(client, st, 2);
          if (ver !== 5) return client.destroy();
          const methods = [...(await readN(client, st, n))];
          const want = login ? 0x02 : 0x00;
          if (!methods.includes(want)) {
            client.end(Buffer.from([5, 0xff]));
            return;
          }
          client.write(Buffer.from([5, want]));
          if (login) {
            const [, ulen] = await readN(client, st, 2);
            const user = (await readN(client, st, ulen)).toString();
            const [plen] = await readN(client, st, 1);
            const pass = (await readN(client, st, plen)).toString();
            const ok = user === login.user && pass === login.pass;
            client.write(Buffer.from([1, ok ? 0 : 1]));
            if (!ok) return client.end();
          }
          const [, cmd, , atyp] = await readN(client, st, 4);
          let host: string;
          if (atyp === 1) host = [...(await readN(client, st, 4))].join('.');
          else if (atyp === 3) host = (await readN(client, st, (await readN(client, st, 1))[0])).toString();
          else return client.destroy();
          const pb = await readN(client, st, 2);
          const port = pb.readUInt16BE(0);
          if (cmd !== 1) return client.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.pause();
          pipeTo(client, host, port, st.buf, () => {
            tunnels.push(`${host}:${port}`);
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, pb[0], pb[1]]));
          });
        } else {
          const head = await readN(client, st, 8);
          if (head[0] !== 4) return client.destroy();
          const port = head.readUInt16BE(2);
          const host = [...head.subarray(4, 8)].join('.');
          let user = '';
          for (;;) {
            const [b] = await readN(client, st, 1);
            if (b === 0) break;
            user += String.fromCharCode(b);
          }
          if (login && user !== login.user) return client.end(Buffer.from([0, 0x5d, 0, 0, 0, 0, 0, 0]));
          client.pause();
          pipeTo(client, host, port, st.buf, () => {
            tunnels.push(`${host}:${port}`);
            client.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
          });
        }
      } catch {
        client.destroy();
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    tunnels,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

describe('voice fakes', () => {
  it('the fake OpenRouter answers the key check', async () => {
    const or = await fakeOpenRouter();
    try {
      const res = await fetch(`${or.base}/api/v1/key`, { headers: { authorization: `Bearer ${or.key}` } });
      expect(res.status).toBe(200);
    } finally {
      await or.close();
    }
  });
});
