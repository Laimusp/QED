/** VPS channel for the device listener (SPEC §«Доступ с других устройств»). */
import { DEFAULT_PORT } from '../shared/api.js';
import { REMOTE_MODE_LABEL } from '../shared/remote-labels.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TUNNEL_STATE_LABEL, oneLine, shorten } from '../shared/labels.js';
import { REMOTE_LISTEN, acmeDirectory, parseRemote, remoteOrigin, type TunnelStateFile, readRemoteHttps, readTunnelStateFile, remoteHome } from '../shared/remote.js';
import { PACKAGE_ROOT } from '../shared/self.js';

export const REMOTE_SCRIPTS = path.join(PACKAGE_ROOT, 'src', 'skills', 'remote');
export const VPS_SCRIPT = path.join(REMOTE_SCRIPTS, 'vps.sh');
export const TUNNEL_HOST = 'qed-tunnel';
export const VPS_PC_USER = 'qed-pc';
const SSH_TIMEOUT_MS = 90_000;

export const REMOTE_FILES = {
  setup: 'remote.json',
  key: 'id_ed25519',
  knownHosts: 'known_hosts',
  sshConfig: 'ssh_config',
  state: 'tunnel.state',
  /** the channel over UDP (T-236): the Hysteria2 client's config; the server keeps `hysteria.exe client -c udp.yaml` up */
  udp: 'udp.yaml',
  udpClient: 'hysteria.exe',
} as const;

export const remoteFile = (name: keyof typeof REMOTE_FILES, env: NodeJS.ProcessEnv = process.env): string =>
  path.join(remoteHome(env), REMOTE_FILES[name]);

// ---------- processes (injected in tests) ----------------------------------------------------------------

export interface Proc {
  status: number | null;
  stdout: string;
  stderr: string;
}
export type ProcRunner = (cmd: string, args: readonly string[], o?: { input?: string; timeoutMs?: number }) => Proc;

export function runProc(cmd: string, args: readonly string[], o: { input?: string; timeoutMs?: number } = {}): Proc {
  const r = spawnSync(cmd, [...args], {
    encoding: 'utf8',
    windowsHide: true,
    input: o.input,
    timeout: o.timeoutMs ?? SSH_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return { status: null, stdout: String(r.stdout ?? ''), stderr: timedOut ? `не уложился в ${Math.round((o.timeoutMs ?? SSH_TIMEOUT_MS) / 1000)} с` : r.error.message };
  }
  return { status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

/** OpenSSH of Windows (System32\OpenSSH) — the same ssh QED.exe runs; elsewhere — from PATH. */
export function opensshTool(name: 'ssh' | 'ssh-keygen' | 'ssh-keyscan', env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync): string {
  if (process.platform !== 'win32') return name;
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  for (const dir of ['System32', 'Sysnative']) {
    const file = path.win32.join(root, dir, 'OpenSSH', `${name}.exe`);
    if (exists(file)) return file;
  }
  return `${name}.exe`;
}

export interface RemoteDeps {
  run: ProcRunner;
  env: NodeJS.ProcessEnv;
  /** a process with this id runs */
  alive: (pid: number) => boolean;
  say: (line: string) => void;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The pid is a running QED.exe (tunnel.state may outlive its writer, and Windows reuses pids). */
export function qedExeAlive(pid: number): boolean {
  if (!pidAlive(pid)) return false;
  if (process.platform !== 'win32') return true;
  const r = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (r.status !== 0 || r.error) return true; // unknown: the pid runs, take it
  return /^"QED\.exe",/im.test(String(r.stdout));
}

export function defaultDeps(json = false): RemoteDeps {
  return {
    run: runProc,
    env: process.env,
    alive: qedExeAlive,
    say: (line) => {
      if (!json) console.log(line);
    },
  };
}

// ---------- pure helpers ---------------------------------------------------------------------------------

/** `ssh -G <alias>`: `key value…` lines → the first value of each key (lower case), plus every value of list keys. */
export function parseSshG(text: string): { first: Record<string, string>; all: Record<string, string[]> } {
  const first: Record<string, string> = {};
  const all: Record<string, string[]> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sp = line.indexOf(' ');
    if (sp <= 0) continue;
    const key = line.slice(0, sp).toLowerCase();
    const value = line.slice(sp + 1).trim();
    (all[key] ??= []).push(value);
    if (!(key in first)) first[key] = value;
  }
  return { first, all };
}

export const KEY_TYPES = [
  'ssh-ed25519',
  'sk-ssh-ed25519@openssh.com',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa',
] as const;
export type KeyType = (typeof KEY_TYPES)[number];

export interface PublicKey {
  type: KeyType;
  /** base64 of the key blob */
  blob: string;
  comment: string;
}

export type KeyProblem = 'empty' | 'lines' | 'options' | 'type' | 'blob' | 'mismatch' | 'rsa-short';
export const KEY_PROBLEM_TEXT: Record<KeyProblem, string> = {
  empty: 'ключа нет — нужна строка вида «ssh-ed25519 AAAA… имя»',
  lines: 'в ключе больше одной строки — нужна одна строка из файла .pub',
  options: 'в начале строки — условия входа, а не ключ: нужна только строка из файла .pub',
  type: 'ключ незнакомого вида — нужен ssh-ed25519 (или ecdsa, rsa от 3072 бит)',
  blob: 'ключ повреждён: данные ключа не читаются',
  mismatch: 'ключ повреждён: вид в начале строки не совпадает с данными',
  'rsa-short': 'ключ rsa короче 3072 бит — сделай ssh-ed25519',
};

function readSshString(buf: Buffer, at: number): { value: Buffer; next: number } | null {
  if (at + 4 > buf.length) return null;
  const len = buf.readUInt32BE(at);
  if (len > buf.length - at - 4) return null;
  return { value: buf.subarray(at + 4, at + 4 + len), next: at + 4 + len };
}

/** One public key line of a `.pub` file: type, base64 blob whose inner type matches, optional comment. */
export function parsePublicKey(text: string): { key: PublicKey } | { problem: KeyProblem } {
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) return { problem: 'empty' };
  if (/[\r\n]/.test(t)) return { problem: 'lines' };
  const parts = t.split(/\s+/);
  const type = parts[0] ?? '';
  if (!(KEY_TYPES as readonly string[]).includes(type)) return { problem: /[=,"]/.test(type) ? 'options' : 'type' };
  const blob = parts[1] ?? '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob) || blob.length % 4 !== 0) return { problem: 'blob' };
  const buf = Buffer.from(blob, 'base64');
  const inner = readSshString(buf, 0);
  if (!inner) return { problem: 'blob' };
  if (inner.value.toString('latin1') !== type) return { problem: 'mismatch' };
  if (type === 'ssh-rsa') {
    const e = readSshString(buf, inner.next);
    const n = e ? readSshString(buf, e.next) : null;
    if (!n) return { problem: 'blob' };
    const bytes = n.value[0] === 0 ? n.value.length - 1 : n.value.length;
    if (bytes * 8 < 3072) return { problem: 'rsa-short' };
  } else if (type === 'ssh-ed25519') {
    const k = readSshString(buf, inner.next);
    if (!k || k.value.length !== 32) return { problem: 'blob' };
  }
  const comment = parts.slice(2).join(' ');
  return { key: { type: type as KeyType, blob, comment } };
}

/** known_hosts host field: `host`, or `[host]:port` off port 22. */
export const knownHostsPattern = (host: string, port: number): string => (port === 22 ? host : `[${host}]:${port}`);

const HOST_KEY_ORDER = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];

/** Lines of `ssh-keygen -F` / `ssh-keyscan` (`host type key`, `#` comments) → the preferred host key `type key`. */
export function pickHostKey(text: string): { type: string; key: string } | null {
  let best: { type: string; key: string; rank: number } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // `@cert-authority` / `@revoked` lines are not a host key to pin
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    const f = line.split(/\s+/);
    const type = f[1];
    const key = f[2];
    if (!type || !key) continue;
    const rank = HOST_KEY_ORDER.indexOf(type);
    if (rank < 0) continue;
    if (!best || rank < best.rank) best = { type, key, rank };
  }
  return best ? { type: best.type, key: best.key } : null;
}

export interface TunnelConfigValues {
  host: string;
  port: number;
  hostKeyType: string;
  key: string;
  knownHosts: string;
  /** the device port (T-034): 127.0.0.1:<https> on the VPS → the same port on the PC; null — not set up */
  https: number | null;
  /**
   * the channel over UDP (T-236): the PC's port of the Hysteria2 client that leads to the VPS's sshd; ssh connects
   * there and checks the VPS's pinned key under its own name (HostKeyAlias). Absent or null — straight to host:port.
   */
  via?: number | null;
}

/** One TCP forward of the Hysteria2 client: 127.0.0.1:<listen> on the PC → 127.0.0.1:<remote> on the VPS. */
export interface UdpForward {
  listen: number;
  remote: number;
}

/**
 * The forwards of udp.yaml (the `tcpForwarding` list as QED writes it: `- listen: 127.0.0.1:N` then
 * `remote: 127.0.0.1:M`); anything else in the file is the client's own business. The server reads the same list
 * (src/server/remote/udp.ts).
 */
export function udpForwards(text: string): UdpForward[] {
  const out: UdpForward[] = [];
  const re = /^\s*-\s*listen:\s*["']?127\.0\.0\.1:(\d{1,5})["']?\s*\r?\n\s*remote:\s*["']?127\.0\.0\.1:(\d{1,5})["']?\s*$/gm;
  for (const m of text.matchAll(re)) {
    const listen = Number(m[1]);
    const remote = Number(m[2]);
    if (listen > 0 && listen < 65536 && remote > 0 && remote < 65536) out.push({ listen, remote });
  }
  return out;
}

/**
 * The PC's port that leads to the VPS's sshd over UDP: udp.yaml and hysteria.exe both there and a forward to
 * `sshPort` of the VPS in it; null — the channel goes straight to the VPS.
 */
export function udpVia(env: NodeJS.ProcessEnv, sshPort: number): number | null {
  if (!fs.existsSync(remoteFile('udpClient', env))) return null;
  let text: string;
  try {
    text = fs.readFileSync(remoteFile('udp', env), 'utf8');
  } catch {
    return null;
  }
  return udpForwards(text).find((f) => f.remote === sshPort)?.listen ?? null;
}

/** OpenSSH quoting for a path: forward slashes (Windows ssh takes them), double quotes always. */
const sshPath = (p: string): string => `"${p.replace(/\\/g, '/')}"`;

/**
 * Host qed-tunnel for QED.exe --tunnel. ExitOnForwardFailure: a port still held by a dead session (or one the VPS does
 * not allow) → exit and retry; with two forwards either one failing does it.
 */
export function tunnelConfigText(v: TunnelConfigValues): string {
  const via = v.via ?? null;
  // known_hosts names a VPS on another port than 22 as [host]:port — the alias must be that same name
  const alias = v.port === 22 ? v.host : `[${v.host}]:${v.port}`;
  return [
    '# QED (T-033, T-034): канал ПК → VPS. Пишет qed remote vps; QED.exe --tunnel запускает: ssh -F <этот файл> -N -n qed-tunnel',
    '# Правки руками перезапишет следующий qed remote vps.',
    ...(via !== null ? [`# Канал идёт по UDP (T-236): 127.0.0.1:${via} — клиент Hysteria2 из udp.yaml, его держит сервер QED.`] : []),
    `Host ${TUNNEL_HOST}`,
    ...(via !== null ? [`    HostName 127.0.0.1`, `    HostKeyAlias ${alias}`, '    CheckHostIP no', `    Port ${via}`] : [`    HostName ${v.host}`, `    Port ${v.port}`]),
    `    User ${VPS_PC_USER}`,
    `    IdentityFile ${sshPath(v.key)}`,
    '    IdentitiesOnly yes',
    '    IdentityAgent none',
    `    UserKnownHostsFile ${sshPath(v.knownHosts)}`,
    '    StrictHostKeyChecking yes',
    '    UpdateHostKeys no',
    `    HostKeyAlgorithms ${v.hostKeyType === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256' : v.hostKeyType}`,
    '    BatchMode yes',
    '    PreferredAuthentications publickey',
    '    PasswordAuthentication no',
    '    KbdInteractiveAuthentication no',
    '    ExitOnForwardFailure yes',
    '    ServerAliveInterval 15',
    '    ServerAliveCountMax 3',
    '    ConnectTimeout 20',
    '    ControlMaster no',
    '    ControlPath none',
    '    ForwardAgent no',
    '    ForwardX11 no',
    ...(v.https !== null ? [`    RemoteForward 127.0.0.1:${v.https} 127.0.0.1:${v.https}`] : []),
    '',
  ].join('\n');
}

/** The loopback ports of the VPS a ssh_config forwards (its RemoteForward lines). */
export function tunnelForwards(text: string): number[] {
  const ports: number[] = [];
  for (const m of text.matchAll(/^\s*RemoteForward\s+127\.0\.0\.1:(\d+)\s/gim)) ports.push(Number(m[1]));
  return ports;
}

/** vps.sh output: `key=value` lines; `error=<code>` (+ `detail=`) marks a refusal. */
export function parseVpsOutput(stdout: string): { fields: Record<string, string[]>; error: { code: string; detail: string } | null } {
  const fields: Record<string, string[]> = {};
  for (const raw of stdout.split(/\r?\n/)) {
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const k = raw.slice(0, eq).trim();
    if (!/^[a-z-]+$/.test(k)) continue;
    (fields[k] ??= []).push(raw.slice(eq + 1).trim());
  }
  const code = fields.error?.[0];
  return { fields, error: code ? { code, detail: fields.detail?.[0] ?? '' } : null };
}

const VPS_ERROR_TEXT: Record<string, string> = {
  'not-root': 'на VPS нужен вход под root (или sudo без пароля)',
  'no-sshd': 'на VPS не найден sshd',
  'no-nologin': 'на VPS нет /usr/sbin/nologin — учётке без оболочки нечего дать',
  'no-include': 'основные настройки sshd на VPS не подключают папку sshd_config.d → допиши первой строкой /etc/ssh/sshd_config: Include /etc/ssh/sshd_config.d/*.conf',
  'port-busy': 'порт на VPS занят другой программой → выбери другой (флаг --https-listen)',
  'bad-port': 'порт не годится: нужен 1024–65535',
  'bad-key-type': 'ключ незнакомого вида',
  'bad-key': 'ключ не читается',
  'no-home': 'у учётки на VPS нет домашней папки',
  'sshd-test': 'sshd на VPS не принял новые настройки — они не применены, прежние на месте',
  'no-reload': 'не удалось перечитать настройки sshd на VPS',
  'no-setup': 'на VPS ещё нет учёток канала → сначала qed remote vps <сервер>',
  'bad-domain': 'адрес не годится: нужно имя вида qed.<домен>',
  'no-nginx': 'на VPS нет nginx — вести адрес в канал некому → поставь nginx с модулем stream или спроси',
  'no-preread': 'nginx на VPS собран без модуля stream_ssl_preread — по имени сайта он не пересылает → нужен nginx с этим модулем',
  'nginx-down': 'nginx на VPS не запущен — правку не делаю → сначала разберись с ним: systemctl status nginx',
  'no-nginx-conf': 'на VPS нет /etc/nginx/nginx.conf — правку не делаю',
  'no-map': 'в /etc/nginx/nginx.conf уже есть свой блок stream без map $ssl_preread_server_name $sni_upstream — второй nginx не примет, правку не делаю → маршрут добавь руками или спроси',
  'port-443-busy': 'порт 443 на VPS уже занят — пересылку по имени сайта поставить некуда, правку не делаю → освободи 443 или добавь маршрут руками',
  'no-stream': 'у nginx на VPS нет модуля stream — правка не применена, прежние файлы на месте → поставь его: apt install libnginx-mod-stream',
  'stream-bind': 'nginx не занял порт 443 после перечитывания — правка возвращена → посмотри, кто держит 443: ss -ltnp',
  'map-many': 'в /etc/nginx/nginx.conf несколько блоков map $ssl_preread_server_name $sni_upstream — какой править, неясно, правку не делаю',
  'map-open': 'блок map $ssl_preread_server_name $sni_upstream в nginx.conf не закрыт — правку не делаю',
  'map-inline': 'блок map $ssl_preread_server_name $sni_upstream записан одной строкой — правку не делаю → разнеси его на строки или добавь маршрут руками',
  'domain-taken': 'у этого адреса в nginx.conf уже есть свой маршрут → убери ту строку из блока map или выбери другой адрес (флаг --domain)',
  'nginx-broken': 'nginx на VPS уже не принимает свои настройки (nginx -t) — правку не делаю → сначала почини их',
  'nginx-test': 'nginx на VPS не принял маршрут (nginx -t) — правка не применена, прежние файлы на месте',
  'nginx-reload': 'nginx на VPS не перечитал настройки — прежние файлы возвращены',
  usage: 'ошибка в вызове скрипта VPS',
};

export function vpsErrorText(code: string, detail: string): string {
  const base = VPS_ERROR_TEXT[code] ?? `скрипт VPS отказал: ${code}`;
  return detail ? `${base} (${shorten(detail, 160)})` : base;
}

/** remote.json `https` (src/shared/remote.ts `readRemoteHttps` reads it for the server). */
export interface HttpsPart {
  /** qed.example.com */
  domain: string;
  /** example.com — the zone at the registrar (NameSilo or Cloudflare) */
  zone: string;
  /** the device port: 127.0.0.1 of the VPS and of the PC */
  listen: number;
}

export interface RemoteSetup {
  /** the owner's SSH alias of the VPS (as root): `qed remote` provisions through it; the channel never uses it */
  admin: string;
  host: string;
  port: number;
  /** `type key` pinned for the VPS */
  hostKey: string;
  mode: 'vps-ssh';
  udp: boolean;
  manual_dns: boolean;
  acme_url?: string;
  https: HttpsPart;
}

export function readSetup(env: NodeJS.ProcessEnv = process.env): RemoteSetup | null {
  try {
    const raw = JSON.parse(fs.readFileSync(remoteFile('setup', env), 'utf8').replace(/^\uFEFF/, '')) as Partial<RemoteSetup>;
    const h = parseRemote(raw);
    if (!h || h.mode !== 'vps-ssh' || typeof raw.hostKey !== 'string') return null;
    return {
      mode: 'vps-ssh',
      admin: String(raw.admin ?? ''),
      host: h.vps,
      port: typeof raw.port === 'number' ? raw.port : 22,
      hostKey: raw.hostKey,
      udp: !!h.udp,
      manual_dns: !!h.manual_dns,
      acme_url: h.acme_url,
      https: { domain: h.domain, zone: h.zone, listen: h.listen },
    };
  } catch {
    return null;
  }
}

/** tmp file + rename: QED.exe polls ssh_config and must never read half of it; ssh may hold the file a moment. */
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** Only the TLS listener, never a port of the PC's management services. */
export function writeTunnelConfig(env: NodeJS.ProcessEnv, s: RemoteSetup): 'written' | 'unchanged' {
  const file = remoteFile('sshConfig', env);
  const via = s.udp ? udpVia(env, s.port) : null;
  if (s.udp && !via) throw new Error('для UDP нужны hysteria.exe и udp.yaml с пересылкой на SSH VPS');
  const https = s.https.listen;
  const text = tunnelConfigText({
    host: s.host,
    port: s.port,
    hostKeyType: s.hostKey.split(/\s+/)[0] || 'ssh-ed25519',
    key: remoteFile('key', env),
    knownHosts: remoteFile('knownHosts', env),
    https,
    via,
  });
  let now: string | null = null;
  try {
    now = fs.readFileSync(file, 'utf8');
  } catch {
    now = null;
  }
  if (now === text) return 'unchanged';
  writeAtomic(file, text);
  return 'written';
}

// ---------- the channel's state (QED.exe --tunnel) ---------------------------------------------------------

/** tunnel.state — the shared reader (the server reads the same file). */
export const readTunnelState = readTunnelStateFile;

/** «работает с 21:05», «нет связи: VPS не отвечает», «не запущен» (dead pid or no file). */
export function tunnelStateText(s: TunnelStateFile | null, alive: boolean): string {
  if (!s || (!alive && s.state !== 'off')) return 'не запущен';
  const label = TUNNEL_STATE_LABEL[s.state];
  const at = /T(\d\d:\d\d)/.exec(s.since)?.[1];
  if (s.state === 'up') return at ? `${label} с ${at}` : label;
  return s.reason ? `${label}: ${s.reason}` : label;
}

// ---------- commands ----------------------------------------------------------------------------------------

async function refusal(lines: string[]): Promise<never> {
  const { ValidationFailure } = await import('../cli.js');
  throw new ValidationFailure(lines);
}

function sshAdminArgs(alias: string, remote: string): string[] {
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', alias, remote];
}

const shq = (s: string): string => (/^[A-Za-z0-9._:,/=+@-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** vps.sh over the owner's alias: as root, else through `sudo -n`. */
function runVps(d: RemoteDeps, alias: string, adminUser: string, args: string[]): Proc {
  const script = fs.readFileSync(VPS_SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const sh = ['bash', '-s', '--', ...args.map(shq)].join(' ');
  return d.run(opensshTool('ssh', d.env), sshAdminArgs(alias, adminUser === 'root' ? sh : `sudo -n ${sh}`), { input: script });
}

/** A vps.sh run that must succeed: its refusal (or a failed ssh) becomes a ValidationFailure. */
async function vpsOrRefuse(d: RemoteDeps, alias: string, adminUser: string, args: string[]): Promise<Record<string, string[]>> {
  const p = runVps(d, alias, adminUser, args);
  const out = parseVpsOutput(p.stdout);
  if (out.error) return refusal([`VPS ${alias}: ${vpsErrorText(out.error.code, out.error.detail)}`]);
  if (p.status !== 0) {
    const why = oneLine(p.stderr) || `ssh вышел с кодом ${p.status}`;
    if (/Permission denied/i.test(why)) return refusal([`VPS ${alias} не пустил ПК по ключу → проверь вход: ssh ${alias}`]);
    if (/Host key verification failed|IDENTIFICATION HAS CHANGED/i.test(why)) return refusal([`ключ VPS ${alias} не совпадает с сохранённым на ПК → разберись, не подменён ли сервер, прежде чем продолжать`]);
    throw new Error(`VPS ${alias}: нет связи — ${shorten(why, 200)}`);
  }
  return out.fields;
}

/**
 * vps.sh `access=` (AllowUsers/AllowGroups/DenyUsers/DenyGroups lines, `;`-separated) → the line that would turn the
 * channel's users away, null — none: an AllowUsers without all of them, any AllowGroups (membership unknown here),
 * a Deny line naming one of them. `users` — the ones this setup needs.
 */
export function accessBlocks(access: string, users: readonly string[] = [VPS_PC_USER]): string | null {
  for (const line of access.split(';').map((s) => s.trim()).filter(Boolean)) {
    const [kw = '', ...names] = line.split(/\s+/);
    const k = kw.toLowerCase();
    const ours = [...users];
    if (k === 'allowusers' && !ours.every((u) => names.some((n) => n === u || n.startsWith(`${u}@`)))) return line;
    if (k === 'allowgroups') return line;
    if ((k === 'denyusers' || k === 'denygroups') && names.some((n) => ours.includes(n.split('@')[0] ?? ''))) return line;
  }
  return null;
}

interface Resolved {
  host: string;
  port: number;
  user: string;
  knownHosts: string[];
}

function resolveAlias(d: RemoteDeps, alias: string): Resolved {
  const p = d.run(opensshTool('ssh', d.env), ['-G', alias], { timeoutMs: 15_000 });
  if (p.status !== 0) throw new Error(`ssh -G ${alias}: ${oneLine(p.stderr) || `код ${p.status}`}`);
  const g = parseSshG(p.stdout);
  const home = os.homedir();
  const expand = (f: string) => (f.startsWith('~') ? path.join(home, f.slice(1)) : f);
  const knownHosts = (g.all.userknownhostsfile ?? []).flatMap((v) => v.split(/\s+/)).map(expand);
  return {
    host: g.first.hostname ?? alias,
    port: Number(g.first.port ?? 22) || 22,
    user: g.first.user ?? 'root',
    knownHosts: knownHosts.length ? knownHosts : [path.join(home, '.ssh', 'known_hosts')],
  };
}

/** The VPS host key the owner's ssh already trusts (their known_hosts); null — never connected. */
function trustedHostKey(d: RemoteDeps, r: Resolved): { type: string; key: string } | null {
  const pattern = knownHostsPattern(r.host, r.port);
  for (const file of r.knownHosts) {
    if (!fs.existsSync(file)) continue;
    const p = d.run(opensshTool('ssh-keygen', d.env), ['-F', pattern, '-f', file], { timeoutMs: 15_000 });
    if (p.status !== 0) continue;
    const k = pickHostKey(p.stdout);
    if (k) return k;
  }
  return null;
}

function readPublicKeyFile(file: string): PublicKey | null {
  try {
    const r = parsePublicKey(fs.readFileSync(file, 'utf8'));
    return 'key' in r ? r.key : null;
  } catch {
    return null;
  }
}

/** The PC's channel key: made once, no passphrase (QED.exe runs ssh unattended); a lost .pub is derived again. */
function ensureTunnelKey(d: RemoteDeps): { key: PublicKey; created: boolean } {
  const file = remoteFile('key', d.env);
  if (fs.existsSync(file)) {
    const existing = readPublicKeyFile(`${file}.pub`);
    if (existing) return { key: existing, created: false };
    const derived = d.run(opensshTool('ssh-keygen', d.env), ['-y', '-f', file], { timeoutMs: 15_000 });
    const parsed = derived.status === 0 ? parsePublicKey(derived.stdout.trim().split(/\r?\n/)[0] ?? '') : null;
    if (parsed && 'key' in parsed) {
      fs.writeFileSync(`${file}.pub`, `${derived.stdout.trim()}\n`, 'utf8');
      return { key: parsed.key, created: false };
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) || fs.existsSync(`${file}.pub`)) throw new Error('ключ канала не прочитан → проверь файлы id_ed25519 и id_ed25519.pub в ~/.qed/remote');
  const host = (d.env.COMPUTERNAME || os.hostname() || 'pc').replace(/[^A-Za-z0-9._-]/g, '-');
  const p = d.run(opensshTool('ssh-keygen', d.env), ['-q', '-t', 'ed25519', '-N', '', '-C', `qed-pc@${host}`, '-f', file], { timeoutMs: 30_000 });
  const key = p.status === 0 ? readPublicKeyFile(`${file}.pub`) : null;
  if (!key) throw new Error(`ssh-keygen не создал ключ канала: ${oneLine(p.stderr) || `код ${p.status}`}`);
  return { key, created: true };
}

export interface VpsResult {
  vps: string;
  host: string;
  port: number;
  /** the access by the domain */
  https: HttpsPart & { url: string };
  keyCreated: boolean;
  usersCreated: string[];
  confChanged: boolean;
  /** the route of nginx: added, updated (another port), unchanged; null — a dry run */
  route: 'added' | 'updated' | 'unchanged' | null;
  /** the copy of nginx.conf made before the edit; null — nginx.conf untouched */
  nginxBackup: string | null;
  /** ssh_config of the channel */
  channel: 'written' | 'unchanged' | 'removed' | null;
  dryRun: boolean;
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const validPort = (n: number): boolean => Number.isInteger(n) && n >= 1024 && n <= 65535;
const loopbacks = (ports: readonly number[]): string => ports.map((p) => `127.0.0.1:${p}`).join(', ');

/** vps.sh `check` → the refusal of the nginx route, one line; null — nginx can take it. */
export function nginxRefusal(check: Record<string, string[]>): string | null {
  const one = (k: string): string => check[k]?.[0] ?? '';
  if (one('nginx') === 'none') return vpsErrorText('no-nginx', '');
  if (one('preread') !== 'yes') return vpsErrorText('no-preread', one('nginx'));
  if (one('nginx-active') === 'no') return vpsErrorText('nginx-down', '');
  if (one('nginx-conf') === 'none') return vpsErrorText('no-nginx-conf', '');
  const maps = Number(one('map') || '0');
  // no SNI router: vps.sh brings its own stream block — where nginx.conf has none and 443 is free
  if (maps === 0) {
    if (Number(one('stream') || '0') > 0) return vpsErrorText('no-map', '');
    if (one('https-holder')) return vpsErrorText('port-443-busy', one('https-holder'));
    return null;
  }
  if (maps > 1) return vpsErrorText('map-many', String(maps));
  if (one('map-closed') !== 'yes') return vpsErrorText('map-open', '');
  if (one('map-inline') === 'yes') return vpsErrorText('map-inline', '');
  if (one('taken')) return vpsErrorText('domain-taken', one('taken'));
  // our own include whose file went missing breaks nginx -t too: setup heals that
  if (one('nginx-test') === 'fail' && !(one('route-include') === 'yes' && !check.route?.length)) return vpsErrorText('nginx-broken', '');
  return null;
}

/** Check first, set up the route and the channel only if the check passed. */
export async function remoteVps(
  o: { alias: string; udp?: boolean; manualDns?: boolean; acmeUrl?: string; domain?: string; zone?: string; httpsListen?: string; dryRun?: boolean },
  d: RemoteDeps = defaultDeps(),
): Promise<VpsResult> {
  const alias = o.alias.trim();
  if (alias.startsWith('-') || !/^[A-Za-z0-9._@-]+$/.test(alias)) return refusal([`имя сервера «${alias}» не годится → имя из ~/.ssh/config или root@адрес`]);
  const prev = readSetup(d.env);
  const udp = o.udp ?? prev?.udp ?? false;
  const manual_dns = o.manualDns ?? prev?.manual_dns ?? false;
  let acme_url = prev?.acme_url;
  if (o.acmeUrl !== undefined) {
    try { acme_url = acmeDirectory(o.acmeUrl); }
    catch { return refusal(['проверь адрес каталога ACME: нужен адрес HTTPS без пароля (--acme-url)']); }
  }
  const httpsListen = o.httpsListen === undefined ? prev?.https.listen ?? REMOTE_LISTEN : Number(o.httpsListen);
  if (httpsListen === DEFAULT_PORT) return refusal(['для входа с устройств нужен отдельный порт (--https-listen)']);
  if (!validPort(httpsListen)) return refusal([`порт ${o.httpsListen} не годится → нужен 1024–65535 (флаг --https-listen)`]);
  // no default domain: a VPS set up without --domain would lead the devices to somebody else's address. A run again
  // without the flags keeps the address of the last setup (remote.json); the zone goes with the domain it was given for.
  const domain = (o.domain ?? prev?.https?.domain ?? '').trim().toLowerCase();
  if (!domain) return refusal(['адрес доски не задан → укажи свой домен и его зону у регистратора (флаги --domain qed.<домен> --zone <домен>)']);
  const sameAsBefore = prev?.https?.domain === domain;
  const zone = (o.zone ?? (sameAsBefore ? prev?.https?.zone : '') ?? '').trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) return refusal([`адрес «${domain}» не годится → нужно имя вида qed.<твой домен> (флаг --domain)`]);
  if (!zone) return refusal([`зона адреса ${domain} не задана → укажи домен, который куплен у регистратора: для qed.example.com это example.com (флаг --zone)`]);
  if (!DOMAIN_RE.test(zone) || !(domain === zone || domain.endsWith(`.${zone}`))) {
    return refusal([`адрес ${domain} не входит в зону «${zone}» → зона — домен у регистратора, адрес — он сам или имя под ним (флаг --zone)`]);
  }

  if (domain === zone && !manual_dns)
    return refusal([`для автоматической настройки DNS нужен свободный поддомен, например qed.${zone} → укажи его (--domain) или настрой DNS вручную (--manual-dns)`]);

  const r = resolveAlias(d, alias);
  if (udp && udpVia(d.env, r.port) === null) return refusal(['для UDP нужны hysteria.exe и udp.yaml с пересылкой на SSH VPS → проверь ~/.qed/remote или выключи UDP (--no-udp)']);
  const hostKey = trustedHostKey(d, r);
  if (!hostKey) return refusal([`VPS ${r.host} ещё нет среди известных серверов ПК → зайди на него один раз (ssh ${alias}) и сверь ключ сервера`]);
  const https: HttpsPart = { domain, zone, listen: httpsListen };
  const ports = [httpsListen];
  const check = await vpsOrRefuse(d, alias, r.user, ['check', domain, String(httpsListen)]);
  if (check.include?.[0] === 'no') return refusal([`VPS ${alias}: ${vpsErrorText('no-include', '')}`]);
  const users = [VPS_PC_USER];
  const blocked = accessBlocks(check.access?.[0] ?? '', users);
  if (blocked) return refusal([`VPS ${alias}: вход в sshd ограничен строкой «${shorten(blocked, 80)}» → допиши туда ${users.join(' и ')}`]);
  for (const l of check.listener ?? []) {
    const [p = '', who = ''] = l.split(/\s+/);
    if (who && who !== 'sshd' && who !== 'sshd-session') {
      return refusal([`VPS ${alias}: порт ${p} занят программой ${who} → выбери другой (флаг --https-listen)`]);
    }
  }
  const nginx = nginxRefusal(check);
  if (nginx) return refusal([`VPS ${alias}: ${nginx}`]);
  const routeNow = (check.route ?? []).find((l) => l.split(/\s+/)[0] === domain) ?? null;
  const routeWant = `${domain} 127.0.0.1:${httpsListen};`;
  const routeSame = check['route-include']?.[0] === 'yes' && routeNow === routeWant;
  if (check['proxy-protocol']?.[0] === 'on') {
    d.say(`${o.dryRun ? '[пробный прогон] ' : ''}VPS ${alias}: у пересылки 443 в nginx включён proxy_protocol — доска по адресу его не понимает, соединения с ${domain} будут рваться`);
  }
  const url = `https://${domain}`;
  if (o.dryRun) {
    const nginxWord = check.nginx?.[0] ? `nginx ${check.nginx[0].replace(/^nginx\//, '')}` : 'nginx';
    d.say(`[пробный прогон] VPS ${alias} (${r.host}): ${check.os?.[0] ?? '?'}, ${check.sshd?.[0] ?? 'sshd'}, ${nginxWord}`);
    d.say(`[пробный прогон] учётка ${VPS_PC_USER}: только пересылка ${loopbacks(ports)}`);
    if (routeSame) d.say(`[пробный прогон] маршрут nginx ${domain} → 127.0.0.1:${httpsListen}: уже есть`);
    else if (check['route-include']?.[0] === 'yes') d.say(`[пробный прогон] маршрут nginx ${domain}: станет 127.0.0.1:${httpsListen} (сейчас: ${routeNow ?? 'нет'})`);
    else if (check.map?.[0] === '0') d.say(`[пробный прогон] маршрут nginx ${domain} → 127.0.0.1:${httpsListen}: свой блок stream в конце nginx.conf (порт 443 по имени сайта) и файл qed-sni.conf (копия nginx.conf до правки, nginx -t до перечитывания)`);
    else d.say(`[пробный прогон] маршрут nginx ${domain} → 127.0.0.1:${httpsListen}: строка include в блоке map $ssl_preread_server_name и файл qed-sni.conf (копия nginx.conf до правки, nginx -t до перечитывания)`);
    d.say(`[пробный прогон] канал ПК: 127.0.0.1:${httpsListen} на VPS → 127.0.0.1:${httpsListen} на ПК`);
    d.say(`[пробный прогон] адрес для других устройств: ${url}`);
    return { vps: alias, host: r.host, port: r.port, https: { ...https, url }, keyCreated: false, usersCreated: [], confChanged: false, route: null, nginxBackup: null, channel: null, dryRun: true };
  }

  const { key, created } = ensureTunnelKey(d);
  d.say(created ? 'ключ канала ПК: создан' : 'ключ канала ПК: уже был');
  const out = await vpsOrRefuse(d, alias, r.user, ['setup', key.type, key.blob, domain, String(httpsListen)]);
  const usersCreated = out['user-created'] ?? [];
  const confChanged = out.conf?.[0] === 'written';
  const routeOut = out.route?.[0];
  const route = routeOut === 'added' || routeOut === 'updated' ? routeOut : 'unchanged';
  const nginxBackup = out['nginx-backup']?.[0] ?? null;
  d.say(`VPS ${alias}: учётка ${VPS_PC_USER} — только пересылка ${loopbacks(ports)}${usersCreated.length ? ` (создано учёток: ${usersCreated.length})` : ''}`);
  d.say(`VPS ${alias}: маршрут nginx ${domain} → 127.0.0.1:${httpsListen} — ${route === 'added' ? 'добавлен' : route === 'updated' ? 'обновлён' : 'уже был'}`);
  if (out['nginx-stream']?.[0] === 'added') d.say(`VPS ${alias}: в nginx.conf добавлен блок stream — порт 443 идёт по имени сайта`);
  if (out.ufw?.[0] === '443-opened') d.say(`VPS ${alias}: ufw пропускает 443/tcp`);
  if (out.ufw?.[0] === '443-failed') d.say(`VPS ${alias}: ufw не пропустил 443/tcp — устройства не достучатся → открой сам: ufw allow 443/tcp`);
  if (nginxBackup) d.say(`VPS ${alias}: копия nginx.conf до правки — ${nginxBackup}`);

  writeAtomic(remoteFile('knownHosts', d.env), `${knownHostsPattern(r.host, r.port)} ${hostKey.type} ${hostKey.key}\n`);
  const setup: RemoteSetup = {
    admin: alias,
    host: r.host,
    port: r.port,
    hostKey: `${hostKey.type} ${hostKey.key}`,
    mode: 'vps-ssh', manual_dns, acme_url, udp, https,
  };
  writeAtomic(remoteFile('setup', d.env), JSON.stringify(setup, null, 2) + '\n');
  const channel = writeTunnelConfig(d.env, setup);
  d.say(`настройки канала: ${remoteFile('sshConfig', d.env)}${channel === 'unchanged' ? ' (без изменений)' : ''}`);
  if (channel === 'written') d.say('канал поднимет QED.exe у часов: он проверяет настройки раз в 5 с');
  d.say(`адрес для других устройств: ${url}`);
  d.say('сертификат и привязка устройств — на доске ПК: Настройки → Устройства');
  return { vps: alias, host: r.host, port: r.port, https: { ...https, url }, keyCreated: created, usersCreated, confChanged, route, nginxBackup, channel, dryRun: false };
}

/** What `qed remote status --vps` asks the VPS (vps.sh status). */
export interface VpsStatus {
  /** qed-sni.conf entries: `qed.example.com 127.0.0.1:42443;` */
  route: string[];
  /** our include is in the map block of nginx.conf */
  include: boolean;
  /** the loopback ports of qed.conf and who listens there ('' — nobody) */
  listeners: Array<{ port: number; who: string }>;
  nginx: string;
}

export interface StatusResult {
  configured: boolean;
  mode: keyof typeof REMOTE_MODE_LABEL;
  vps: { host: string; port: number } | null;
  /** the access by the domain; null — not set up */
  https: (HttpsPart & { url: string }) | null;
  /** the loopback ports of the VPS ssh_config makes the channel listen on */
  forwards: number[];
  tunnel: (TunnelStateFile & { alive: boolean; text: string }) | null;
  /** --vps; null — not asked */
  remote: VpsStatus | null;
}

/** `qed remote status [--vps]`: one line per fact; --vps adds what the VPS says (one SSH connection). */
export async function remoteStatus(d: RemoteDeps = defaultDeps(), o: { vps?: boolean } = {}): Promise<StatusResult> {
  const setup = readSetup(d.env);
  const access = readRemoteHttps(d.env);
  const mode = access?.mode ?? 'local';
  if (!setup || !access) {
    if (o.vps) return refusal(['канал до VPS не настроен (qed remote vps <сервер>)']);
    d.say(REMOTE_MODE_LABEL[mode]);
    if (access) d.say(`адрес для других устройств: ${remoteOrigin(access)} (порт ${access.listen})`);
    return { configured: !!access, mode, vps: null, forwards: [], tunnel: null, remote: null,
      https: access ? { domain: access.domain, url: remoteOrigin(access), zone: '', listen: access.listen } : null };
  }
  let cfg: string | null = null;
  try {
    cfg = fs.readFileSync(remoteFile('sshConfig', d.env), 'utf8');
  } catch {
    cfg = null;
  }
  const configured = cfg !== null;
  const forwards = cfg === null ? [] : tunnelForwards(cfg);
  const state = readTunnelState(remoteFile('state', d.env));
  const alive = state ? d.alive(state.pid) : false;
  const result: StatusResult = {
    configured,
    mode,
    vps: { host: setup.host, port: setup.port },
    https: setup?.https ? { ...setup.https, url: `https://${setup.https.domain}` } : null,
    forwards,
    tunnel: state ? { ...state, alive, text: tunnelStateText(state, alive) } : null,
    remote: null,
  };
  if (!configured) {
    d.say('канал до VPS не настроен (qed remote vps <сервер>)');
  } else {
    d.say(`VPS: ${setup.host}${setup.port !== 22 ? `:${setup.port}` : ''}`);
    d.say(`канал до VPS: ${tunnelStateText(state, alive)}`);
    const carried = forwards.map((p) => `доступ по адресу (127.0.0.1:${p})`);
    d.say(`канал несёт: ${carried.length ? carried.join(', ') : 'ничего'}`);
  }
  if (result.https) d.say(`адрес для других устройств: ${result.https.url} (VPS → канал → ПК 127.0.0.1:${result.https.listen})`);
  if (o.vps && setup) {
    const out = await vpsOrRefuse(d, setup.admin, resolveAlias(d, setup.admin).user, ['status']);
    const remote: VpsStatus = {
      route: out.route ?? [],
      include: out['route-include']?.[0] === 'yes',
      listeners: (out.listener ?? []).map((l) => {
        const [p = '0', who = ''] = l.split(/\s+/);
        return { port: Number(p), who };
      }),
      nginx: out.nginx?.[0] ?? '',
    };
    result.remote = remote;
    if (remote.nginx === 'none') d.say('VPS: nginx нет');
    else if (!remote.include) d.say('VPS: маршрута nginx по адресу нет (qed remote vps <сервер>)');
    else d.say(`VPS: маршрут nginx — ${remote.route.length ? remote.route.join(' ') : 'файл qed-sni.conf пуст или пропал'}`);
    for (const l of remote.listeners) d.say(`VPS: 127.0.0.1:${l.port} — ${l.who ? `слушает ${l.who === 'sshd' || l.who === 'sshd-session' ? 'канал ПК' : l.who}` : 'никто не слушает (канал ПК не подключён)'}`);
  }
  return result;
}
