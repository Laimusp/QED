/** Files and validation of the device listener. The local management listener is always separate. */
import { isIP } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PORT } from './api.js';
import type { TunnelState } from './labels.js';
import { qedHome } from './settings.js';

/** The device listener: 127.0.0.1:42443 on the PC; the PC's `ssh -R` listens on 127.0.0.1:42443 of the VPS. */
export const REMOTE_LISTEN = 42443;

export const REMOTE_STATE_FILES = {
  /** `qed remote vps`: the VPS, the channel, `https` */
  setup: 'remote.json',
  /** QED.exe --tunnel: one JSON line {state, since, reason, attention, pid} */
  tunnelState: 'tunnel.state',
  /** the server: paired devices (only hashes of their secrets) and their push subscriptions */
  devices: 'devices.json',
  /** the server: the VAPID key pair of notifications */
  vapid: 'vapid.json',
  /** the server: the Let's Encrypt account (its URL and key) */
  acme: 'acme.json',
  /** the server: one issuing at a time across QED processes on this QED_HOME: {pid, at}; a dead pid or > 2 h — a leftover */
  acmeLock: 'acme.lock',
  /** the server before T-186: the NameSilo key alone {key}; read while dns.json is absent, removed by the next save */
  dnsKey: 'namesilo.json',
  /** the server: the registrar and its API key {provider, key} (DNS-01, the A record, CAA); it never leaves the PC */
  dns: 'dns.json',
  /** the server: the certificate chain of the domain and its key (never leaves the PC) */
  cert: path.join('tls', 'cert.pem'),
  certKey: path.join('tls', 'key.pem'),
} as const;

export function remoteHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'remote');
}

export function remotePath(name: keyof typeof REMOTE_STATE_FILES, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(remoteHome(env), REMOTE_STATE_FILES[name]);
}

/** Normalized settings for an enabled device listener. VPS fields stay empty for other modes. */
export interface RemoteHttps {
  /** Omitted by the original VPS format. */
  mode?: 'reverse-proxy' | 'byo-tls' | 'vps-ssh';
  host?: string;
  public_url?: string;
  cert?: string;
  key?: string;
  udp?: boolean;
  manual_dns?: boolean;
  acme_url?: string;
  /** the VPS address the domain must point to (remote.json `host`) */
  vps: string;
  /** qed.example.com */
  domain: string;
  /** example.com — the zone at the registrar; the domain is `<host>.<zone>` */
  zone: string;
  /** the port of the device listener, separate from the management port */
  listen: number;
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function remoteOrigin(cfg: RemoteHttps): string {
  return cfg.public_url ?? `https://${cfg.domain}`;
}

/** Public address is also used verbatim in shell installers. No credentials, paths, escapes or fragments. */
function publicOrigin(value: unknown): URL {
  if (typeof value !== 'string' || !/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?\/?$/i.test(value))
    throw new Error('нужен публичный адрес HTTPS без пути, например https://board.example.org');
  const url = new URL(value);
  if (url.port === '0' || (!isIP(url.hostname.replace(/^\[|\]$/g, '')) && !DOMAIN_RE.test(url.hostname)))
    throw new Error('проверь домен и порт публичного адреса');
  return url;
}

export function acmeDirectory(value: unknown): string {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s#\\]/.test(value)) throw new Error('нужен адрес каталога ACME по HTTPS');
  const url = new URL(value);
  if (url.username || url.password || url.port === '0') throw new Error('нужен адрес ACME без имени и пароля');
  return url.href;
}

/** Strict for the CLI. Invalid settings on disk close the device listener. */
export function parseRemote(raw: unknown): RemoteHttps | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('нужны настройки входа с устройств');
  const r = raw as Record<string, unknown>;
  if (r.mode === 'local' || (r.mode === undefined && !r.https)) return null;
  if (r.mode === 'reverse-proxy' || r.mode === 'byo-tls') {
    const url = publicOrigin(r.public_url);
    const host = r.host === undefined ? '127.0.0.1' : r.host;
    if (typeof host !== 'string' || !isIP(host)) throw new Error('нужен IP-адрес входа с устройств (--host)');
    const listen = r.listen === undefined ? REMOTE_LISTEN : r.listen;
    if (typeof listen !== 'number' || !Number.isInteger(listen) || listen < 1 || listen > 65535) throw new Error('порт входа с устройств должен быть от 1 до 65535');
    if (listen === DEFAULT_PORT) throw new Error('нельзя использовать порт местной доски для входа с устройств');
    const base: RemoteHttps = { mode: r.mode, host, public_url: url.origin, domain: url.hostname, listen, vps: '', zone: '' };
    if (r.mode === 'reverse-proxy') {
      if (r.cert !== undefined || r.key !== undefined) throw new Error('укажи сертификат на внешнем сервере или выбери режим byo-tls');
      return base;
    }
    if (typeof r.cert !== 'string' || !path.isAbsolute(r.cert) || typeof r.key !== 'string' || !path.isAbsolute(r.key))
      throw new Error('нужны полные пути к сертификату и ключу в формате PEM (--cert и --key)');
    return { ...base, cert: r.cert, key: r.key };
  }
  if (r.mode !== undefined && r.mode !== 'vps-ssh') throw new Error('неизвестный режим доступа с устройств');
  const h = r.https as { domain?: unknown; zone?: unknown; listen?: unknown } | undefined;
  if (typeof r.host !== 'string' || !r.host || !h || typeof h !== 'object') throw new Error('сначала настрой VPS (qed remote vps)');
  const domain = typeof h.domain === 'string' ? h.domain.trim().toLowerCase() : '';
  const zone = typeof h.zone === 'string' ? h.zone.trim().toLowerCase() : '';
  const listen = Number(h.listen);
  if (!DOMAIN_RE.test(domain) || !DOMAIN_RE.test(zone) || !(domain === zone || domain.endsWith(`.${zone}`))) throw new Error('проверь домен и зону VPS');
  if (!Number.isInteger(listen) || listen === DEFAULT_PORT || listen < 1024 || listen > 65535) throw new Error('проверь порт входа VPS');
  if (r.manual_dns !== undefined && typeof r.manual_dns !== 'boolean') throw new Error('manual_dns принимает только true или false');
  return { vps: r.host, domain, zone, listen, mode: 'vps-ssh', udp: r.udp === true, manual_dns: r.manual_dns === true,
    ...(r.acme_url === undefined ? {} : { acme_url: acmeDirectory(r.acme_url) }) };
}

export function readRemoteHttps(env: NodeJS.ProcessEnv = process.env): RemoteHttps | null {
  try {
    return parseRemote(JSON.parse(fs.readFileSync(remotePath('setup', env), 'utf8').replace(/^\uFEFF/, '')));
  } catch {
    return null;
  }
}

/** `qed` for qed.example.com in example.com; '' — the zone apex. */
export function hostInZone(domain: string, zone: string): string {
  return domain === zone ? '' : domain.slice(0, -(zone.length + 1));
}

/** tunnel.state as QED.exe --tunnel writes it. */
export interface TunnelStateFile {
  state: TunnelState;
  /** ISO time the channel came up (up) or went down */
  since: string;
  reason: string;
  /** the problem needs a person (a key refused, a changed VPS key, a broken ssh_config) */
  attention: boolean;
  pid: number;
}

const TUNNEL_STATES: readonly TunnelState[] = ['connecting', 'up', 'waiting', 'off', 'failed'];

/** null — no file, or not one of ours. */
export function readTunnelStateFile(file: string): TunnelStateFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as Partial<TunnelStateFile>;
    if (!raw || !TUNNEL_STATES.includes(raw.state as TunnelState)) return null;
    return {
      state: raw.state as TunnelState,
      since: String(raw.since ?? ''),
      reason: String(raw.reason ?? ''),
      attention: raw.attention === true,
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
    };
  } catch {
    return null;
  }
}
