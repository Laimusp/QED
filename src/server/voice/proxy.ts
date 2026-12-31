/**
 * The shared network proxy (T-105): the line a person pastes from a proxy site → a proxy, and a tunnel through it.
 *
 * Read forms (the first line that is not empty; a block of «IP: … Port: …» lines is read whole):
 *   scheme://[user[:pass]@]host[:port]     http, https, socks, socks4, socks4a, socks5, socks5h; the parts percent-decoded
 *   scheme host:port…, scheme:host:port…   the scheme as a word before the rest
 *   host:port                              1.2.3.4:8080, [2001:db8::1]:1080, proxy.example.com:3128
 *   user:pass@host:port, host:port@user:pass
 *   host:port:user:pass, user:pass:host:port   the password may hold «:» in the first one
 *   host port user pass                    spaces, tabs, «|», «;» or «,» between the parts
 *   IP: … Port: … Login: … Password: … Type: …  (also «Логин», «Пароль», «Порт», «Тип», «=» instead of «:»)
 * A line that does not say the kind leaves it null: the check tries HTTP, SOCKS5 and SOCKS4 at once and keeps the one
 * OpenRouter answered through; the server keeps such a proxy as `proxy://…` until its kind is known.
 *
 * Tunnels: HTTP CONNECT (Basic login), the same over TLS to the proxy, SOCKS5 (no login or user/password, RFC 1929; the
 * name goes to the proxy — it resolves it), SOCKS4 (the address resolved here; the login as its user id). No packages:
 * net and tls only.
 */
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { isProxyKind, type ProxyKind, type ProxyView } from '../../shared/api.js';

export interface Proxy {
  /** null — the line did not say it */
  kind: ProxyKind | null;
  host: string;
  port: number;
  user?: string;
  pass?: string;
  /** Allowed only by an explicit prefer-proxy setting, never by a pasted line. */
  allowDirect?: boolean;
  /** Per-request notification for a connection check, never stored. */
  onDirect?: () => void;
}

export type ParsedProxy = { proxy: Proxy } | { error: string };

const SCHEME_KIND: Record<string, ProxyKind> = Object.assign(Object.create(null), {
  http: 'http',
  https: 'https',
  socks: 'socks5',
  socks5: 'socks5',
  socks5h: 'socks5',
  socks4: 'socks4',
  socks4a: 'socks4',
});
const DEFAULT_PORT: Record<ProxyKind, number> = { http: 80, https: 443, socks4: 1080, socks5: 1080 };

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,62}$/i;

const ERR_FORM = 'строка не похожа на прокси → нужен адрес и порт, например 1.2.3.4:8080 или socks5://proxy.example.org:1080';

function portOf(s: string | undefined): number | null {
  if (!s || !/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : null;
}

/** An address a proxy can have: IPv4, IPv6 (bare or in brackets), a domain name, localhost. '' — not one. */
function hostOf(s: string | undefined): string {
  if (!s) return '';
  const bare = s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
  if (net.isIPv6(bare)) return bare;
  if (IPV4_RE.test(s) || DOMAIN_RE.test(s) || s.toLowerCase() === 'localhost') return s;
  return '';
}

/** `host:port` (IPv6 in brackets) → the two; null — not that form. */
function hostPort(s: string): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) ?? /^([^:]+):(\d+)$/.exec(s);
  if (!m) return null;
  const host = hostOf(m[1]);
  const port = portOf(m[2]);
  return host && port ? { host, port } : null;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** `user[:pass]` → the two; an empty user — none. */
function creds(s: string, encoded: boolean): { user?: string; pass?: string } {
  const at = s.indexOf(':');
  const user = at < 0 ? s : s.slice(0, at);
  const pass = at < 0 ? undefined : s.slice(at + 1);
  const d = (v: string) => (encoded ? decode(v) : v);
  if (!user) return {};
  return pass === undefined || pass === '' ? { user: d(user) } : { user: d(user), pass: d(pass) };
}

/** The parts of a line without a scheme split by «:», keeping `[ipv6]` whole. */
function colonParts(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inBracket = false;
  for (const ch of s) {
    if (ch === '[') inBracket = true;
    if (ch === ']') inBracket = false;
    if (ch === ':' && !inBracket) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** host, port and maybe a login from parts split one way; null — they make no proxy. */
function fromParts(parts: string[]): Omit<Proxy, 'kind'> | null {
  if (parts.length === 2) {
    const host = hostOf(parts[0]);
    const port = portOf(parts[1]);
    return host && port ? { host, port } : null;
  }
  if (parts.length === 3) {
    // host:port:user (a SOCKS4 user id, or a login without a password)
    const host = hostOf(parts[0]);
    const port = portOf(parts[1]);
    return host && port && parts[2] ? { host, port, user: parts[2] } : null;
  }
  if (parts.length >= 4) {
    const [a, b] = parts;
    const c = parts[parts.length - 2];
    const d = parts[parts.length - 1];
    // host:port:user:pass — the usual form of proxy sites; the password may hold «:»
    const hostFirst = hostOf(a) && portOf(b) ? { host: hostOf(a), port: portOf(b)!, user: parts[2], pass: parts.slice(3).join(':') } : null;
    // user:pass:host:port
    const hostLast = parts.length === 4 && hostOf(c) && portOf(d) ? { host: hostOf(c), port: portOf(d)!, user: a, pass: b } : null;
    // both read (a host-like login): the address that looks like an address wins — IP or a name with a dot over a word
    if (hostFirst && hostLast) return IPV4_RE.test(c) && !IPV4_RE.test(a) ? hostLast : hostFirst;
    const p = hostFirst ?? hostLast;
    if (!p) return null;
    if (!p.user) return { host: p.host, port: p.port };
    return p.pass ? p : { host: p.host, port: p.port, user: p.user };
  }
  return null;
}

/** The part after the scheme (or the whole line): `a@b`, `host:port…`, parts by spaces and other marks. */
function body(s: string, encoded: boolean): Omit<Proxy, 'kind'> | null {
  const at = s.lastIndexOf('@');
  if (at > 0) {
    const left = s.slice(0, at);
    const right = s.slice(at + 1);
    const hp = hostPort(right);
    if (hp) return { ...hp, ...creds(left, encoded) };
    // host:port@user:pass — some sites put the login after the address (the first «@» then splits it)
    const first = s.indexOf('@');
    const hp2 = hostPort(s.slice(0, first));
    if (hp2) return { ...hp2, ...creds(s.slice(first + 1), encoded) };
    return null;
  }
  const byColon = fromParts(colonParts(s));
  if (byColon) return byColon;
  // «host port user pass», «host:port user:pass», «host|port|user|pass»…
  const tokens = s.split(/[\s|;,]+/).filter(Boolean);
  if (tokens.length >= 2) {
    const flat = tokens.flatMap((t) => (t.startsWith('[') ? [t] : colonParts(t)));
    const p = fromParts(flat);
    if (p) return p;
  }
  return null;
}

const LABELS: Array<[keyof Proxy | 'type', RegExp]> = [
  ['host', /^(?:ip(?:[\s-]*(?:address|адрес))?|host(?:name)?|server|address|адрес|хост|сервер|ip-адрес)$/i],
  ['port', /^(?:port|порт)$/i],
  ['user', /^(?:login|user(?:name)?|логин|пользователь|имя пользователя)$/i],
  ['pass', /^(?:pass(?:word)?|пароль)$/i],
  ['type', /^(?:type|protocol|proto|тип|протокол)$/i],
];

/** «IP: 1.2.3.4 / Port: 8080 / Login: … / Password: …» — lines or one line with labels; null — not this form. */
function labelled(text: string): Proxy | null {
  const found: Partial<Record<keyof Proxy | 'type', string>> = {};
  const re = /([A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё -]{0,24}?)\s*[:=]\s*(\S+)/g;
  for (const m of text.matchAll(re)) {
    const label = m[1].trim();
    for (const [key, test] of LABELS) {
      if (test.test(label) && found[key] === undefined) found[key] = m[2];
    }
  }
  if (!found.host || !found.port) return null;
  const host = hostOf(found.host);
  const port = portOf(found.port);
  if (!host || !port) return null;
  const kind = found.type ? (SCHEME_KIND[found.type.toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null) : null;
  return { kind, host, port, ...(found.user ? { user: found.user } : {}), ...(found.user && found.pass ? { pass: found.pass } : {}) };
}

/** The pasted text → a proxy, or why it is not one (in words for the settings). */
export function parseProxy(text: string): ParsedProxy {
  if (text.length > 8192 || /[\uD800-\uDFFF]/u.test(text)) return { error: ERR_FORM };
  const raw = text.replace(/^﻿/, '').trim();
  if (!raw) return { error: 'строка пустая → вставь адрес прокси' };
  if (/\n/.test(raw)) {
    const l = labelled(raw);
    if (l) return { proxy: l };
  }
  const line = (raw.split(/\r?\n/).find((x) => x.trim()) ?? '').trim().replace(/^['"`]+|['"`]+$/g, '');
  const l = labelled(line);
  if (l && /[=]|\s[:]|:\s/.test(line)) return { proxy: l };

  const url = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(line);
  if (url) {
    // `proxy://` — how the server keeps a proxy whose kind is not known yet (`proxyLine`)
    const scheme = url[1].toLowerCase();
    const kind = scheme === 'proxy' ? null : SCHEME_KIND[scheme];
    if (kind === undefined) return { error: `вид прокси «${url[1]}» не знаю → нужен http, https, socks4 или socks5` };
    // a path after the address goes; the login part is kept whole (a password may hold «/» or «?» unencoded)
    const at = url[2].lastIndexOf('@');
    const rest = url[2].slice(0, at + 1) + url[2].slice(at + 1).replace(/[/?#].*$/, '');
    // scheme://host without a port: the scheme's own port
    const p = body(rest, true) ?? (kind && hostOf(rest) ? { host: hostOf(rest), port: DEFAULT_PORT[kind] } : null);
    return p ? { proxy: { kind, ...p } } : { error: ERR_FORM };
  }
  // «socks5 1.2.3.4:1080», «socks5:1.2.3.4:1080:user:pass»
  const word = /^([a-z0-9]+)(?:\s+|:)(.+)$/i.exec(line);
  if (word && SCHEME_KIND[word[1].toLowerCase()] && !portOf(word[2].split(/[:\s]/)[0])) {
    const p = body(word[2].trim(), false);
    if (p) return { proxy: { kind: SCHEME_KIND[word[1].toLowerCase()], ...p } };
  }
  // «1.2.3.4:1080 socks5», «1.2.3.4:8080:user:pass:http» — the kind at the end
  const tail = /^(.+?)(?:\s+|:)([a-z0-9]+)$/i.exec(line);
  if (tail && SCHEME_KIND[tail[2].toLowerCase()]) {
    const p = body(tail[1].trim(), false);
    if (p) return { proxy: { kind: SCHEME_KIND[tail[2].toLowerCase()], ...p } };
  }
  const p = body(line, false);
  return p ? { proxy: { kind: null, ...p } } : { error: ERR_FORM };
}

/** The proxy as kept in `~/.qed/settings.json`: `kind://user:pass@host:port`, the parts percent-encoded; no kind — `proxy://`. */
export function proxyLine(p: Proxy): string {
  const host = p.host.includes(':') ? `[${p.host}]` : p.host;
  const login = p.user ? `${encodeURIComponent(p.user)}${p.pass !== undefined ? `:${encodeURIComponent(p.pass)}` : ''}@` : '';
  return `${p.kind ?? 'proxy'}://${login}${host}:${p.port}`;
}

export function proxyView(p: Proxy): ProxyView {
  return { kind: p.kind, host: p.host, port: p.port, login: !!p.user };
}

export const withKind = (p: Proxy, kind: ProxyKind): Proxy & { kind: ProxyKind } => ({ ...p, kind });

export function isKnownKind(p: Proxy): p is Proxy & { kind: ProxyKind } {
  return isProxyKind(p.kind);
}

// ---------- the tunnel ---------------------------------------------------------------------------------

/** A failure of the proxy itself, in words for the person (the proxy is down, refuses the login, is of another kind). */
export class ProxyError extends Error {
  readonly code?: string;
  constructor(
    message: string,
    /** the proxy answered, but not in the language of this kind: another kind may fit */
    readonly wrongKind = false,
    opts?: { cause?: unknown; code?: string },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProxyError';
    if (opts?.code) this.code = opts.code;
  }
}

/** What the socket's error code means for a person; the code itself in brackets. */
export function socketWords(e: NodeJS.ErrnoException, who: string): string {
  const code = e.code ?? '';
  const words: Record<string, string> = {
    ECONNREFUSED: `${who} не принимает соединения — не запущен или не тот порт`,
    ENOTFOUND: `адрес ${who === 'прокси' ? 'прокси' : who} не найден`,
    EAI_AGAIN: `адрес ${who === 'прокси' ? 'прокси' : who} не найден — нет ответа DNS`,
    ETIMEDOUT: `${who} не отвечает`,
    ECONNRESET: `${who} оборвал соединение`,
    EHOSTUNREACH: `${who} недоступен по сети`,
    ENETUNREACH: 'нет сети',
    EPIPE: `${who} оборвал соединение`,
  };
  return words[code] ? `${words[code]} (${code})` : `${who}: ${e.message}`;
}

/**
 * Sends `out` (if any) and gathers what the socket sends until `need(buf)` says how many bytes make the answer; the
 * rest goes back into the socket. The socket's own errors end it.
 */
function exchange(sock: net.Socket, out: Buffer | null, need: (buf: Buffer) => number | null): Promise<Buffer> {
  if (sock.destroyed || !sock.readable || !sock.writable) {
    return Promise.reject(new ProxyError('прокси закрыл соединение'));
  }
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (err: Error | null, msg?: Buffer) => {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      if (err) reject(err);
      else resolve(msg!);
    };
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      let n: number | null;
      try {
        n = need(buf);
      } catch (e) {
        done(e as Error);
        return;
      }
      if (n === null) return;
      // the side behind the tunnel speaks only after the client (TLS hello, the request): nothing more is expected
      // here, but whatever came stays in the socket for the next reader
      if (buf.length > n) {
        sock.pause();
        sock.unshift(buf.subarray(n));
      }
      done(null, buf.subarray(0, n));
    };
    const onError = (e: NodeJS.ErrnoException) => done(new ProxyError(socketWords(e, 'прокси'), false, { cause: e, code: e.code }));
    const onClose = () =>
      done(new ProxyError(buf.length ? 'прокси прервал разговор на полуслове' : 'прокси закрыл соединение, ничего не ответив — другой вид прокси или нужен логин', !buf.length));
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);
    sock.resume();
    if (out) sock.write(out);
  });
}

async function httpConnect(sock: net.Socket, p: Proxy, host: string, port: number): Promise<void> {
  const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
  if (p.user) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${p.user}:${p.pass ?? ''}`).toString('base64')}`);
  const head = await exchange(sock, Buffer.from(`${lines.join('\r\n')}\r\n\r\n`), (buf) => {
    if (buf.length >= 5 && !buf.subarray(0, 5).toString('latin1').startsWith('HTTP/')) throw new ProxyError('прокси ответил не как HTTP-прокси', true);
    const end = buf.indexOf('\r\n\r\n');
    if (end >= 0) return end + 4;
    if (buf.length > 16 * 1024) throw new ProxyError('прокси ответил непонятно — слишком длинный заголовок');
    return null;
  });
  const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*([^\r\n]*)/.exec(head.toString('latin1'));
  if (!status) throw new ProxyError('прокси ответил не как HTTP-прокси', true);
  const code = Number(status[1]);
  if (code === 200) return;
  if (code === 407) throw new ProxyError(p.user ? 'прокси не принял логин и пароль → проверь их' : 'прокси просит логин и пароль → вставь строку с ними');
  if (code === 403) throw new ProxyError('прокси не пускает к сервису (403) → у прокси свой список запретов или нужен другой');
  if (code === 400 || code === 405 || code === 501) throw new ProxyError(`прокси не понимает CONNECT (${code}) — это не HTTP-прокси`, true);
  if (code === 504) throw new ProxyError(`прокси ответил ${code}`, false, { code: 'ETIMEDOUT' });
  throw new ProxyError(`прокси ответил ${code}`);
}

const SOCKS5_REPLY: Record<number, string> = {
  1: 'общая ошибка прокси',
  2: 'прокси запрещает это соединение своими правилами',
  3: 'у прокси нет сети',
  4: 'прокси не подключился к сервису',
  5: 'сервис отказал прокси в соединении',
  6: 'прокси не дождался ответа сервиса',
  7: 'прокси не умеет такой запрос',
  8: 'прокси не умеет такой вид адреса',
};

async function socks5(sock: net.Socket, p: Proxy, host: string, port: number): Promise<void> {
  const methods = p.user ? [0x00, 0x02] : [0x00];
  const hello = await exchange(sock, Buffer.from([0x05, methods.length, ...methods]), (buf) => {
    if (buf[0] !== 0x05) throw new ProxyError('прокси ответил не как SOCKS5', true);
    return buf.length >= 2 ? 2 : null;
  });
  const method = hello[1];
  if (method === 0xff) throw new ProxyError(p.user ? 'прокси не принял способ входа' : 'прокси просит логин и пароль → вставь строку с ними');
  if (method === 0x02) {
    if (!p.user) throw new ProxyError('прокси просит логин и пароль → вставь строку с ними');
    const u = Buffer.from(p.user, 'utf8');
    const w = Buffer.from(p.pass ?? '', 'utf8');
    if (u.length > 255 || w.length > 255) throw new ProxyError('логин или пароль длиннее 255 байт — SOCKS5 такие не передаёт');
    const auth = await exchange(sock, Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([w.length]), w]), (buf) => (buf.length >= 2 ? 2 : null));
    if (auth[1] !== 0x00) throw new ProxyError('прокси не принял логин и пароль → проверь их');
  } else if (method !== 0x00) throw new ProxyError(`прокси хочет вход, которого QED не умеет (способ ${method})`);

  let addr: Buffer;
  if (net.isIPv4(host)) addr = Buffer.from([0x01, ...host.split('.').map(Number)]);
  else if (net.isIPv6(host)) addr = Buffer.concat([Buffer.from([0x04]), ipv6Bytes(host)]);
  else {
    const name = Buffer.from(host, 'utf8');
    addr = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, Buffer.from([port >> 8, port & 0xff])]);
  const reply = await exchange(sock, req, (buf) => {
    if (buf.length < 5) return null;
    if (buf[0] !== 0x05) throw new ProxyError('прокси ответил не как SOCKS5', true);
    if (buf[1] !== 0x00) {
      throw new ProxyError(
        SOCKS5_REPLY[buf[1]] ?? `прокси отказал (код ${buf[1]})`,
        false,
        buf[1] === 6 ? { code: 'ETIMEDOUT' } : undefined,
      );
    }
    const len = buf[3] === 0x01 ? 4 : buf[3] === 0x04 ? 16 : buf[3] === 0x03 ? 1 + buf[4] : -1;
    if (len < 0) throw new ProxyError('прокси ответил не как SOCKS5', true);
    const total = 4 + len + 2;
    return buf.length >= total ? total : null;
  });
  void reply;
}

function ipv6Bytes(ip: string): Buffer {
  const normalized = ip.replace(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/, (_, v4: string) => {
    const octets = v4.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    return `:${hi}:${lo}`;
  });
  const [head, tail = ''] = normalized.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = normalized.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return out;
}

function lookupIpv4(sock: net.Socket, host: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('отменено'));
  if (sock.destroyed || !sock.readable || !sock.writable) {
    return Promise.reject(new ProxyError('прокси закрыл соединение'));
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      sock.removeListener('error', onSockErr);
      sock.removeListener('close', onSockClose);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason ?? new Error('отменено'));
    };
    const onSockErr = (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) reject(signal.reason ?? e);
      else reject(new ProxyError(socketWords(e, 'прокси'), false, { cause: e, code: e.code }));
    };
    const onSockClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) reject(signal.reason ?? new Error('отменено'));
      else reject(new ProxyError('прокси закрыл соединение'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.once('error', onSockErr);
    sock.once('close', onSockClose);
    dns.promises.lookup(host, { family: 4 }).then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res.address);
      },
      (e: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) reject(signal.reason ?? e);
        else {
          const errno = e as NodeJS.ErrnoException;
          reject(new ProxyError(`SOCKS4 передаёт только адрес, а ${host} не нашёлся (${errno.code ?? 'DNS'})`, false, { cause: e, code: errno.code }));
        }
      },
    );
  });
}

async function socks4(sock: net.Socket, p: Proxy, host: string, port: number, signal?: AbortSignal): Promise<void> {
  let ip = host;
  if (!net.isIPv4(host)) {
    ip = await lookupIpv4(sock, host, signal);
  }
  if (signal?.aborted) throw signal.reason ?? new Error('отменено');
  if (sock.destroyed) throw new ProxyError('прокси закрыл соединение');
  const user = Buffer.from(p.user ?? '', 'utf8');
  const req = Buffer.concat([Buffer.from([0x04, 0x01, port >> 8, port & 0xff, ...ip.split('.').map(Number)]), user, Buffer.from([0x00])]);
  const reply = await exchange(sock, req, (buf) => {
    if (buf[0] !== 0x00 && buf[0] !== 0x04) throw new ProxyError('прокси ответил не как SOCKS4', true);
    return buf.length >= 8 ? 8 : null;
  });
  const code = reply[1];
  if (code === 0x5a) return;
  if (code === 0x5c || code === 0x5d) throw new ProxyError('прокси SOCKS4 не опознал пользователя → проверь логин');
  if (code === 0x5b) throw new ProxyError('прокси SOCKS4 отказал в соединении');
  throw new ProxyError('прокси ответил не как SOCKS4', true);
}

const LOOPBACK_IPS = new net.BlockList();
LOOPBACK_IPS.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_IPS.addAddress('::1', 'ipv6');
LOOPBACK_IPS.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

export function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  if (name === 'localhost') return true;
  if (net.isIPv4(name)) return LOOPBACK_IPS.check(name, 'ipv4');
  const bare = name.includes('%') ? name.slice(0, name.indexOf('%')) : name;
  if (net.isIPv6(bare)) return LOOPBACK_IPS.check(bare, 'ipv6');
  return false;
}

/**
 * A socket to `host:port` through the proxy: TCP (TLS for an `https` proxy) to it, then its handshake. `signal` ends it
 * (the deadline of the caller); the socket is destroyed on any failure.
 */
export async function openTunnel(p: Proxy & { kind: ProxyKind }, host: string, port: number, signal?: AbortSignal): Promise<net.Socket> {
  // A remote proxy would resolve localhost on its own machine and receive credentials intended for this PC.
  if (isLoopbackHost(host) && !isLoopbackHost(p.host)) {
    if (!p.allowDirect) throw new ProxyError('локальный адрес нельзя открывать через внешний прокси → проверь настройки сети');
  } else {
    if (!p.allowDirect) return proxySocket(p, host, port, signal);
    // Retry only before an HTTP request has been sent. A refusal, TLS error or broken upload never replays it.
    const deadline = AbortSignal.timeout(5_000);
    try {
      return await proxySocket(p, host, port, signal ? AbortSignal.any([signal, deadline]) : deadline);
    } catch (e) {
      if (!(e instanceof ProxyError) && !deadline.aborted) throw e;
    }
  }
  signal?.throwIfAborted();
  p.onDirect?.();
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port, signal });
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.removeListener('error', reject);
      resolve(sock);
    });
  });
}

async function proxySocket(p: Proxy & { kind: ProxyKind }, host: string, port: number, signal?: AbortSignal): Promise<net.Socket> {
  if (signal?.aborted) throw signal.reason ?? new Error('отменено');
  const sock: net.Socket =
    p.kind === 'https'
      ? tls.connect({ host: p.host, port: p.port, servername: net.isIP(p.host) ? undefined : p.host, ALPNProtocols: ['http/1.1'] })
      : net.connect({ host: p.host, port: p.port });
  sock.setNoDelay(true);
  // Keep an error listener on the socket across the whole tunnel setup (including async gaps such as
  // SOCKS4 DNS lookup and consecutive handshake exchanges) so abort/reset never throws uncaughtException.
  const swallowSocketErr = () => undefined;
  sock.on('error', swallowSocketErr);
  const onAbort = () => sock.destroy(signal?.reason instanceof Error ? signal.reason : new Error('отменено'));
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const ok = p.kind === 'https' ? 'secureConnect' : 'connect';
      let settled = false;
      const cleanup = () => {
        sock.removeListener(ok, onOk);
        sock.removeListener('error', onErr);
        sock.removeListener('close', onClose);
      };
      const onErr = (e: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) reject(signal.reason);
        else if (p.kind === 'https' && e.code && /CERT|SSL|TLS|SELF_SIGNED|ERR_SSL/.test(e.code)) reject(new ProxyError(`TLS с прокси не сложился (${e.code}) — возможно, это не HTTPS-прокси`, true, { cause: e, code: e.code }));
        else reject(new ProxyError(socketWords(e, 'прокси'), false, { cause: e, code: e.code }));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) reject(signal.reason ?? new Error('отменено'));
        else reject(new ProxyError('прокси закрыл соединение до завершения подключения'));
      };
      const onOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      sock.once(ok, onOk);
      sock.once('error', onErr);
      sock.once('close', onClose);
    });
    if (p.kind === 'http' || p.kind === 'https') await httpConnect(sock, p, host, port);
    else if (p.kind === 'socks5') await socks5(sock, p, host, port);
    else await socks4(sock, p, host, port, signal);
    if (signal?.aborted) throw signal.reason ?? new Error('отменено');
    if (sock.destroyed) throw new ProxyError('прокси закрыл соединение');
    sock.removeListener('error', swallowSocketErr);
    return sock;
  } catch (e) {
    sock.destroy();
    if (signal?.aborted) throw signal.reason ?? e;
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
