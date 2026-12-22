/**
 * Devices paired with this PC (T-034): `~/.qed/remote/devices.json`, the pairing window, the device cookie, presence,
 * push subscriptions (`PushTargets` of notifier.ts).
 *
 * The file keeps only a SHA-256 of each device secret: the secret itself lives in the device's cookie
 * `__Host-qed=<id>.<secret>` (32 random bytes, base64url) and is compared by its hash in constant time. A pairing window
 * is opened on the PC only (`startPairing`): a code of PAIR_CODE_DIGITS random digits for PAIR_WINDOW_MS. A device that
 * types it gets a claim secret of its own to ask about the decision; the PC allows or refuses the claim; an allowed claim
 * gives the device its cookie — again for two minutes, if the answer got lost, then the claim secret is forgotten.
 * PAIR_MAX_FAILURES wrong codes close the window; claims of all devices together — at most one a second (the listener
 * sees only 127.0.0.1: every request comes through the channel, there is no address to limit by). The window closes once
 * a claim is allowed: one code pairs one device.
 *
 * Never written to the journal: the code, a claim secret, a device secret, a cookie. The file is written whole and
 * atomically, always after reading it again (a change made outside is kept, never overwritten); `last_seen` goes to it
 * at most once a minute. A hand edit of the file (or a deletion — every device loses access) is picked up within a
 * second, also for a board that only listens: devices gone from it count as revoked. A file another program holds or is
 * writing at the moment keeps the list for UNREADABLE_GRACE_MS; a file that stays unreadable lets no device in.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  AGENT_INSTALL_TTL_MS,
  DEVICE_COOKIE,
  PAIR_CHECK_DIGITS,
  PAIR_CODE_DIGITS,
  PAIR_MAX_FAILURES,
  PAIR_WINDOW_MS,
  type AgentOs,
  type DeviceAgentInfo,
  type DeviceInfo,
  type DevicePermissions,
  type ErrorResponse,
  type PairClaimResponse,
  type PairingInfo,
  type PairState,
  type PushSubscriptionJson,
} from '../../shared/api.js';
import { BOARD_ONLY } from '../../shared/remote-labels.js';
import { agentOsLabel, oneLine } from '../../shared/labels.js';
import { writeFileAtomic } from '../../shared/store.js';

/** The cookie lives 400 days (the most a browser keeps one) and is set again while used. */
export const COOKIE_MAX_AGE_S = 400 * 86_400;
/** GET /api/me sets the cookie again when the last one is older than this. */
export const COOKIE_REFRESH_MS = 7 * 86_400_000;
/** An allowed claim gives the same cookie this long (its answer may get lost); a refused one says so this long. */
export const DECIDED_KEEP_MS = 2 * 60_000;
/** Single-file access ticket lifetime (T-299): long enough for an external tab/PDF/download, revoked at once with the device. */
export const FILE_TICKET_TTL_MS = 5 * 60_000;
/** Active single-file tickets held in memory at once; oldest evicted past this limit. */
export const MAX_FILE_TICKETS = 64;
/** Install lines of the mini-agent (T-314) waiting to be taken, of every device together (one per device); more — the oldest go. */
export const MAX_AGENT_INSTALLS = 32;
/** The agent's system, host and version reach the file when they change; its `last_seen` — with the devices' minute. */
const AGENT_OS_RE = /^[a-z0-9_-]{1,16}$/;
/** Claims of all devices together: at most one per this many ms. */
export const CLAIM_GAP_MS = 1_000;
/** Claims waiting for the PC at once; more — 429. */
export const MAX_PENDING = 3;
/** `last_seen` reaches the file at most this often. */
export const LAST_SEEN_FLUSH_MS = 60_000;
/** How often a read looks whether devices.json changed on disk. */
const SYNC_EVERY_MS = 1_000;
/** A file held by another program or written right now keeps the list this long before it counts as broken. */
export const UNREADABLE_GRACE_MS = 5_000;
/** read errors of a file another program holds for a moment (an antivirus, an editor) */
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);
export const DEVICE_NAME_MAX = 40;
export const DEVICE_NAME_DEFAULT = 'Устройство';

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** 32 bytes in base64url without padding */
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const COOKIE_VALUE_RE = /^([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{43})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** A record of devices.json. */
export interface StoredDevice {
  permissions?: DevicePermissions;
  id: string;
  name: string;
  /** hex SHA-256 of the device secret */
  secret_sha256: string;
  added: string;
  last_seen: string | null;
  /** when the cookie was set last (pairing, GET /api/me) */
  cookie_set: string;
  push: PushSubscriptionJson | null;
  /** the VAPID public key the subscription was made with: vapid.json made anew → it can never be delivered */
  push_key: string | null;
  /** its mini-agent (T-314): a key of its own, never the cookie's; null — none */
  agent?: StoredAgent | null;
}

/** The mini-agent of a device in devices.json: only the SHA-256 of its key, what it reported, when it was seen. */
export interface StoredAgent {
  /** hex SHA-256 of the agent's secret (its key is `<device id>.<secret>`) */
  secret_sha256: string;
  /** when the key was made: the install line taken */
  added: string;
  /** what the agent reported on its polls; '' / 0 — it has not connected yet */
  os: string;
  host: string;
  version: number;
  last_seen: string | null;
}

export interface DevicesFile {
  version: 1;
  devices: StoredDevice[];
}

/** What the HTTP layer knows of a request's device. */
export interface DeviceAuth {
  id: string;
  /** the cookie value it came with, `<id>.<secret>`: GET /api/me sets it again when old */
  cookie: string;
}

/** A refusal for a person: the HTTP layer answers `status` with `{error: message, code}`. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: ErrorResponse['code'],
  ) {
    super(message);
    this.name = 'Refusal';
  }
}

interface Claim {
  id: string;
  name: string;
  at: string;
  /** `checkDigits` of the claim's secret: the device shows them, the PC shows them by the request */
  check: string;
}

interface Window {
  code: string;
  url: string;
  opened: number;
  expires: number;
  failures: number;
  /** sha256 hex of a claim secret → the claim */
  claims: Map<string, Claim>;
}

type Decided = { state: 'approved'; device: string; cookie: string; until: number } | { state: 'rejected'; until: number };

interface AgentInstall {
  device: string;
  os: AgentOs;
  until: number;
}

/** What an agent's poll reports of itself (the query of GET /api/agent/poll). */
export interface AgentHello {
  os: string;
  host: string;
  version: number;
}

interface FileTicket {
  device: string;
  session: string;
  path: string;
  item?: string;
  until: number;
}

export interface DeviceRegistryOptions {
  /** devices.json */
  file: string;
  log: (line: string) => void;
  now?: () => number;
}

export interface DeviceRegistry {
  /** what the PC lists changed: devices, the pairing window, its claims, a device online or not, notifications */
  on(event: 'change', listener: () => void): this;
  /** the device lost its access (revoked on the PC, unpaired itself, gone from the file) */
  on(event: 'revoked', listener: (id: string) => void): this;
  /** the device's mini-agent lost its key (removed on the PC or on the device), the device stays paired (T-314) */
  on(event: 'agent-removed', listener: (id: string) => void): this;
  /** a new install line was taken: the agent of the older install has a key no more (T-314) */
  on(event: 'agent-replaced' | 'permissions' | 'board-closed' | 'device-updated', listener: (id: string) => void): this;
  off(event: 'change', listener: () => void): this;
  off(event: 'revoked', listener: (id: string) => void): this;
  off(event: 'agent-removed', listener: (id: string) => void): this;
  off(event: 'agent-replaced' | 'permissions' | 'board-closed' | 'device-updated', listener: (id: string) => void): this;
  emit(event: 'change'): boolean;
  emit(event: 'revoked', id: string): boolean;
  emit(event: 'agent-removed', id: string): boolean;
  emit(event: 'agent-replaced' | 'permissions' | 'board-closed' | 'device-updated', id: string): boolean;
}

export class DeviceRegistry extends EventEmitter {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private devices: StoredDevice[] = [];
  /** mtime + size of devices.json as last read or written; null — no file (or not read yet) */
  private seen: string | null = null;
  private syncedAt = -Infinity;
  /** the file did not read as ours: kept aside before the first write */
  private broken = false;
  /** since when the file cannot be read for a moment (held, half-written); null — it reads */
  private unreadableSince: number | null = null;
  private window: Window | null = null;
  private readonly decided = new Map<string, Decided>();
  /** sha256 hex of a single-file ticket → the device, session and file path it may read (T-299) */
  private readonly fileTickets = new Map<string, FileTicket>();
  /** sha256 hex of an install line's token → the device and system it installs the mini-agent for (T-314) */
  private readonly agentInstalls = new Map<string, AgentInstall>();
  /** the mini-agent of the device waits for a job or asked lately (AgentHub of agent.ts says) */
  agentOnline: (id: string) => boolean = () => false;
  private lastClaim = -Infinity;
  /** device id → its connections → visible */
  private readonly conns = new Map<string, Map<object, boolean>>();
  private dirtySeen = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  /** looks at the file every second while a device is connected: a device removed by hand loses its sockets at once */
  private watchTimer: NodeJS.Timeout | null = null;

  constructor(o: DeviceRegistryOptions) {
    super();
    this.file = o.file;
    this.log = o.log;
    this.now = o.now ?? Date.now;
    this.load();
  }

  // ---------- the file ---------------------------------------------------------------------------

  private stamp(): string | null {
    try {
      const st = fs.statSync(this.file, { throwIfNoEntry: false });
      return st ? `${st.mtimeMs}:${st.size}` : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads devices.json. No file — no devices. A file another program holds or is writing right now (Notepad empties it
   * first) keeps the list in memory for UNREADABLE_GRACE_MS and is read again on the next look; still unreadable, or not
   * ours — no device gets in, and the file is kept aside before the first write.
   */
  private load(): void {
    const now = this.now();
    this.syncedAt = now;
    const stamp = this.stamp();
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT') {
        this.devices = [];
        this.broken = false;
        this.unreadableSince = null;
        this.seen = null;
        return;
      }
      if (BUSY_CODES.has(code) && this.unreadableFor(now)) return;
      this.refuseAll(`не читается (${code || (e as Error).message})`, stamp);
      return;
    }
    let parsed: ReturnType<typeof parseDevicesFile> = null;
    try {
      parsed = parseDevicesFile(JSON.parse(stripBom(text)));
    } catch {
      parsed = null;
    }
    if (!parsed) {
      if (this.unreadableFor(now)) return;
      this.refuseAll('не того вида', stamp);
      return;
    }
    this.unreadableSince = null;
    this.seen = stamp;
    this.broken = false;
    if (parsed.skipped) this.log(`устройства: в ${this.file} пропущено записей не того вида: ${parsed.skipped}`);
    this.devices = parsed.devices;
  }

  /** true — the file is unreadable for a moment only: the list stays, the next look reads again. */
  private unreadableFor(now: number): boolean {
    this.unreadableSince ??= now;
    return now - this.unreadableSince < UNREADABLE_GRACE_MS && now >= this.unreadableSince;
  }

  private refuseAll(why: string, stamp: string | null): void {
    this.unreadableSince = null;
    this.seen = stamp;
    this.devices = [];
    this.broken = true;
    this.log(`устройства: файл ${this.file} ${why} — доступа нет ни у одного устройства, пока файл не поправят`);
  }

  /**
   * Picks up a change of the file made outside (a hand edit, a deletion, another `qed serve`): devices gone from it lose
   * access at once. `force` — look now (before a change of our own); otherwise at most once a second.
   */
  private sync(force = false): void {
    const now = this.now();
    if (!force && now - this.syncedAt < SYNC_EVERY_MS && now >= this.syncedAt) return;
    this.syncedAt = now;
    const stamp = this.stamp();
    if (stamp === this.seen && this.unreadableSince === null) return;
    const before = this.devices;
    this.load();
    if (this.devices === before) return; // unreadable for a moment: nothing changed
    // `last_seen` of memory is newer than the file's while it waits for its minute
    const mine = new Map(before.map((d) => [d.id, d]));
    for (const d of this.devices) {
      const m = mine.get(d.id);
      if (m?.last_seen && (!d.last_seen || m.last_seen > d.last_seen)) d.last_seen = m.last_seen;
      // the same agent key: its `last_seen` of memory too
      const ma = m?.agent;
      if (ma?.last_seen && d.agent && d.agent.secret_sha256 === ma.secret_sha256 && (!d.agent.last_seen || ma.last_seen > d.agent.last_seen)) d.agent.last_seen = ma.last_seen;
    }
    const left = new Set(this.devices.map((d) => d.id));
    for (const d of before) if (!left.has(d.id)) this.revoked(d.id);
    // the agent removed or installed anew outside (another QED server on this file, a hand edit): the old one goes now
    for (const d of this.devices) {
      const old = mine.get(d.id);
      if (old) this.permissionsChanged(d.id, old.permissions ?? BOARD_ONLY, d.permissions ?? BOARD_ONLY);
      const was = old?.agent;
      if (!was) continue;
      if (!d.agent) {
        for (const [h, t] of this.agentInstalls) if (t.device === d.id) this.agentInstalls.delete(h);
        this.emit('agent-removed', d.id);
      } else if (d.agent.secret_sha256 !== was.secret_sha256) this.emit('agent-replaced', d.id);
    }
    this.emit('change');
  }

  /**
   * A change of our own: the file is read again first (what changed outside is kept, not overwritten), then the new
   * list is written; the list in memory changes only once the file has it.
   */
  private commit(change: (devices: StoredDevice[]) => StoredDevice[]): void {
    this.sync(true);
    if (this.unreadableSince !== null) throw new Error('файл устройств сейчас занят другой программой — попробуй через несколько секунд');
    this.save(change(this.devices));
  }

  private save(devices: StoredDevice[]): void {
    if (this.broken && fs.existsSync(this.file)) {
      const aside = `${this.file}.broken-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.file, aside);
        this.log(`устройства: прежний файл, который не читался, отложен: ${aside}`);
      } catch (e) {
        throw new Error(`прежний файл устройств не отложить: ${(e as Error).message}`);
      }
    }
    const text = `${JSON.stringify({ version: 1, devices } satisfies DevicesFile, null, 2)}\n`;
    writeWithRetry(this.file, text);
    this.devices = devices;
    this.broken = false;
    this.seen = this.stamp();
    this.dirtySeen = false;
  }

  /**
   * `last_seen` of memory → the file (once a minute, and on stop). The file is read first: a device removed from it
   * meanwhile stays removed. A file that is not ours is never written for this.
   */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirtySeen) return;
    this.sync(true);
    if (this.broken || this.unreadableSince !== null || !this.dirtySeen) return;
    try {
      this.save(this.devices);
    } catch (e) {
      this.log(`устройства: время последнего входа не записано: ${(e as Error).message}`);
    }
  }

  /** Timers off, `last_seen` to the file. */
  stop(): void {
    this.flush();
    for (const t of [this.sweepTimer, this.watchTimer]) if (t) clearTimeout(t);
    this.sweepTimer = this.watchTimer = null;
    this.window = null;
    this.decided.clear();
    this.fileTickets.clear();
    this.agentInstalls.clear();
  }

  // ---------- devices ----------------------------------------------------------------------------

  private byId(id: string): StoredDevice | undefined {
    return this.devices.find((d) => d.id === id);
  }

  private info(d: StoredDevice): DeviceInfo {
    return { permissions: { ...(d.permissions ?? BOARD_ONLY) }, id: d.id, name: d.name, added: d.added, last_seen: d.last_seen, online: this.isOnline(d.id), push: d.push !== null, agent: this.agentInfo(d) };
  }

  private agentInfo(d: StoredDevice): DeviceAgentInfo | null {
    const a = d.agent;
    if (!a) return null;
    return { online: this.agentOnline(d.id), os: a.os, host: a.host, version: a.version, added: a.added, last_seen: a.last_seen };
  }

  /** The file reads as ours now: a refusal of an agent then means its key is gone, not that the file is held a moment. */
  healthy(): boolean {
    this.sync();
    return this.readable();
  }

  /** `healthy` as of the last look, without a new one (inside a change of the file). */
  readable(): boolean {
    return !this.broken && this.unreadableSince === null;
  }

  /** The devices as the PC lists them, oldest first. */
  list(): DeviceInfo[] {
    this.sync();
    return this.devices.map((d) => this.info(d));
  }

  get(id: string): DeviceInfo | null {
    this.sync();
    const d = this.byId(id);
    return d ? this.info(d) : null;
  }

  /** The device is paired now (every WebSocket message of a device asks: the second lock after closing its sockets). */
  has(id: string): boolean {
    this.sync();
    const d = this.byId(id);
    return !!d && (d.permissions ?? BOARD_ONLY).board;
  }

  /** The device is paired with board access and has the «Настройки» right (T-341). */
  canSettings(id: string): boolean {
    this.sync();
    const d = this.byId(id);
    const p = d?.permissions ?? BOARD_ONLY;
    return !!d && p.board && p.settings;
  }

  /**
   * The device of a request by its Cookie header; null — no cookie, a forged or stale one, a revoked device. A found
   * device's `last_seen` moves (memory now, the file within a minute).
   */
  authenticate(cookieHeader: string | string[] | undefined): DeviceAuth | null {
    const values = cookieValues(cookieHeader, DEVICE_COOKIE);
    if (!values.length) return null;
    this.sync();
    for (const value of values) {
      const m = COOKIE_VALUE_RE.exec(value);
      if (!m) continue;
      const d = this.byId(m[1]);
      // a hash is compared whether the id is known or not: the time of an answer tells nothing
      const want = d ? Buffer.from(d.secret_sha256, 'hex') : ZERO_HASH;
      if (crypto.timingSafeEqual(sha256(m[2]), want) && d && (d.permissions ?? BOARD_ONLY).board) {
        this.touch(d);
        return { id: d.id, cookie: value };
      }
    }
    return null;
  }

  private touch(d: StoredDevice): void {
    d.last_seen = new Date(this.now()).toISOString();
    this.dirtySeen = true;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), LAST_SEEN_FLUSH_MS);
      this.flushTimer.unref?.();
    }
  }

  /** GET /api/me: the cookie again (Set-Cookie) when the last one is older than COOKIE_REFRESH_MS; null — fresh enough. */
  refreshCookie(auth: DeviceAuth): string | null {
    const d = this.byId(auth.id);
    if (!d) return null;
    const now = this.now();
    const set = Date.parse(d.cookie_set);
    if (Number.isFinite(set) && now - set < COOKIE_REFRESH_MS && now >= set) return null;
    try {
      this.commit((list) => list.map((x) => (x.id === auth.id ? { ...x, cookie_set: new Date(now).toISOString() } : x)));
    } catch (e) {
      this.log(`устройства: дата cookie «${d.name}» не записана: ${(e as Error).message}`);
    }
    // removed from the file a moment ago: no cookie for it
    return this.byId(auth.id) ? setCookieHeader(auth.cookie) : null;
  }

  /** Only the PC may change these. Save first, then close sockets and cancel affected jobs. */
  setPermissions(id: string, patch: Partial<DevicePermissions>): void {
    this.sync(true);
    const d = this.byId(id);
    if (!d) throw new Refusal(404, 'устройство не найдено — возможно, его уже отвязали');
    const before = d.permissions ?? BOARD_ONLY;
    const permissions = { ...before, ...patch };
    this.commit((list) => list.map((item) => item.id !== id ? item : {
      ...item, permissions, ...(!permissions.board ? { push: null, push_key: null } : {}),
    }));
    this.permissionsChanged(id, before, permissions);
    this.emit('change');
  }

  private permissionsChanged(id: string, before: DevicePermissions, next: DevicePermissions): void {
    if ((before.board && !next.board) || (before.files && !next.files) || (before.commands && !next.commands)) {
      for (const [hash, entry] of this.agentInstalls) if (entry.device === id) this.agentInstalls.delete(hash);
    }
    if (before.board && !next.board) {
      for (const [hash, entry] of this.fileTickets) if (entry.device === id) this.fileTickets.delete(hash);
      for (const [hash, entry] of this.decided) if (entry.state === 'approved' && entry.device === id) this.decided.delete(hash);
      this.emit('board-closed', id);
    }
    if ((before.files && !next.files) || (before.commands && !next.commands)) {
      this.emit('permissions', id);
    }
    if (
      next.board &&
      (before.board !== next.board || before.files !== next.files || before.commands !== next.commands || before.settings !== next.settings)
    ) {
      this.emit('device-updated', id);
    }
  }

  /**
   * Takes the access away at once: off the file, its sockets get WS_CLOSE_UNPAIRED (event `revoked`). The file not
   * written → the access is still gone until the server restarts, and the refusal says so.
   */
  revoke(id: string, by: 'pc' | 'device' = 'pc'): DeviceInfo {
    this.sync(true);
    const d = this.byId(id);
    if (!d) throw new Refusal(404, 'устройство не найдено — возможно, его уже отвязали');
    const info = this.info(d);
    let failure: string | null = null;
    try {
      this.commit((list) => list.filter((x) => x.id !== id));
    } catch (e) {
      failure = (e as Error).message;
      this.devices = this.devices.filter((x) => x.id !== id);
    }
    this.log(by === 'pc' ? `устройство «${d.name}» отвязано на ПК` : `устройство «${d.name}» отвязалось само`);
    this.revoked(id);
    this.emit('change');
    if (failure) throw new Refusal(500, `доступ «${d.name}» закрыт до перезапуска сервера: файл устройств не записан (${failure}) → закрой программу, держащую файл, и отвяжи снова`);
    return info;
  }

  /**
   * Mints a short-lived ticket bound to this device, session and exact file path (T-299): lets an isolated PWA
   * (iPhone/MacBook/Android) open a chat file in an external browser tab or stream a large download without losing auth.
   * Only the SHA-256 hash lives in memory; revoked immediately when the device loses access.
   */
  issueFileTicket(deviceId: string, session: string, filePath: string, item?: string): { ticket: string; expires_at: string } {
    this.sync();
    if (!this.has(deviceId)) throw new Refusal(401, 'это устройство не привязано к ПК → привяжи его кодом с экрана ПК', 'unpaired');
    this.sweepFileTickets();
    const now = this.now();
    const until = now + FILE_TICKET_TTL_MS;
    const ticket = randomSecret();
    this.fileTickets.set(sha256hex(ticket), { device: deviceId, session, path: filePath, ...(item ? { item } : {}), until });
    while (this.fileTickets.size > MAX_FILE_TICKETS) {
      const oldest = this.fileTickets.keys().next().value;
      if (oldest === undefined) break;
      this.fileTickets.delete(oldest);
    }
    return { ticket, expires_at: new Date(until).toISOString() };
  }

  /**
   * Checks a single-file ticket for `GET /api/sessions/:id/file?path=&ticket=[&item=]` (T-299, T-350): valid only while
   * unexpired, matching the exact session + file path (+ bound item, if any), and while its issuing device is still paired.
   */
  authenticateFileTicket(ticket: string | null | undefined, session: string, filePath: string, item?: string): DeviceAuth | null {
    if (!ticket || !SECRET_RE.test(ticket)) return null;
    this.sweepFileTickets();
    const entry = this.fileTickets.get(sha256hex(ticket));
    if (!entry || entry.session !== session || entry.path !== filePath || (entry.item ?? '') !== (item ?? '')) return null;
    this.sync();
    const d = this.byId(entry.device);
    if (!d || !(d.permissions ?? BOARD_ONLY).board) {
      this.fileTickets.delete(sha256hex(ticket));
      return null;
    }
    this.touch(d);
    return { id: d.id, cookie: '' };
  }

  private sweepFileTickets(): void {
    const now = this.now();
    for (const [h, t] of this.fileTickets) {
      if (now >= t.until || now < t.until - FILE_TICKET_TTL_MS) this.fileTickets.delete(h);
    }
  }

  private revoked(id: string): void {
    for (const [h, e] of this.decided) if (e.state === 'approved' && e.device === id) this.decided.delete(h);
    for (const [h, t] of this.fileTickets) if (t.device === id) this.fileTickets.delete(h);
    for (const [h, t] of this.agentInstalls) if (t.device === id) this.agentInstalls.delete(h);
    this.emit('revoked', id);
  }

  // ---------- the mini-agent (T-314) -------------------------------------------------------------

  /**
   * An install line of the mini-agent for the device: a token that works once for AGENT_INSTALL_TTL_MS; only its
   * SHA-256 is kept, in memory. The key itself is made when the line is taken (`takeAgentInstall`).
   */
  issueAgentInstall(deviceId: string, os: AgentOs): { token: string; until: number } {
    this.sync();
    if (!this.byId(deviceId)) throw new Refusal(404, 'устройство не найдено — возможно, его уже отвязали');
    const allowed = this.byId(deviceId)?.permissions;
    if (!allowed?.files && !allowed?.commands) throw new Refusal(403, 'на ПК в настройках устройства разреши приём файлов или выполнение команд');
    this.sweepAgentInstalls();
    // one line per device: a new one (another system, the window opened again) makes the shown one the only one
    for (const [h, t] of this.agentInstalls) if (t.device === deviceId) this.agentInstalls.delete(h);
    const until = this.now() + AGENT_INSTALL_TTL_MS;
    const token = randomSecret();
    this.agentInstalls.set(sha256hex(token), { device: deviceId, os, until });
    while (this.agentInstalls.size > MAX_AGENT_INSTALLS) {
      const oldest = this.agentInstalls.keys().next().value;
      if (oldest === undefined) break;
      this.agentInstalls.delete(oldest);
    }
    return { token, until };
  }

  /**
   * The install line was taken: the token goes, a new agent key is made and only its hash is written — an agent of an
   * older install of the device loses access with it. null — no such token (taken, expired, the device revoked). The
   * file not written → a refusal: the key would not work.
   */
  takeAgentInstall(token: string | null | undefined): { device: DeviceInfo; os: AgentOs; key: string } | null {
    if (!token || !SECRET_RE.test(token)) return null;
    this.sync(true);
    this.sweepAgentInstalls();
    const h = sha256hex(token);
    const entry = this.agentInstalls.get(h);
    if (!entry) return null;
    this.agentInstalls.delete(h);
    const d = this.byId(entry.device);
    if (!d || (!d.permissions?.files && !d.permissions?.commands)) return null;
    const secret = randomSecret();
    const agent: StoredAgent = { secret_sha256: sha256hex(secret), added: new Date(this.now()).toISOString(), os: '', host: '', version: 0, last_seen: null };
    const replaced = !!d.agent;
    try {
      this.commit((list) => list.map((x) => (x.id === d.id ? { ...x, agent } : x)));
    } catch (e) {
      // the line stays good: the person runs it again once the file is free
      if (this.now() < entry.until) this.agentInstalls.set(h, entry);
      throw new Refusal(500, `ключ мини-агента не записан: ${(e as Error).message} → закрой программу, держащую файл устройств, и запусти ту же строку ещё раз`);
    }
    const after = this.byId(d.id);
    if (!after) return null;
    this.log(`устройство «${d.name}»: мини-агент получил ключ (${agentOsLabel(entry.os)})`);
    if (replaced) this.emit('agent-replaced', d.id);
    this.emit('change');
    return { device: this.info(after), os: entry.os, key: `${d.id}.${secret}` };
  }

  private sweepAgentInstalls(): void {
    const now = this.now();
    for (const [h, t] of this.agentInstalls) if (now >= t.until || now < t.until - AGENT_INSTALL_TTL_MS) this.agentInstalls.delete(h);
  }

  /**
   * The device of an agent request by its `Authorization: Bearer <id>.<secret>`; null — no key, a forged one, a key of an
   * older install, a device without an agent or revoked. The agent's `last_seen` moves (the file within a minute).
   */
  authenticateAgent(header: string | string[] | undefined): string | null {
    const raw = Array.isArray(header) ? header[0] : header;
    const m = typeof raw === 'string' ? /^Bearer\s+(\S+)$/i.exec(raw.trim()) : null;
    const v = m ? COOKIE_VALUE_RE.exec(m[1]) : null;
    if (!v) return null;
    this.sync();
    const d = this.byId(v[1]);
    const want = d?.agent ? Buffer.from(d.agent.secret_sha256, 'hex') : ZERO_HASH;
    if (!crypto.timingSafeEqual(sha256(v[2]), want) || !d?.agent) return null;
    d.agent.last_seen = new Date(this.now()).toISOString();
    this.dirtySeen = true;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), LAST_SEEN_FLUSH_MS);
      this.flushTimer.unref?.();
    }
    return d.id;
  }

  /** What the agent reported of itself on a poll: written when it changed (its system, name, version). */
  agentHello(id: string, hello: AgentHello): void {
    const d = this.byId(id);
    const a = d?.agent;
    if (!d || !a) return;
    const os = AGENT_OS_RE.test(hello.os) ? hello.os : a.os;
    const host = hello.host.trim() ? deviceName(hello.host) : a.host;
    const version = Number.isInteger(hello.version) && hello.version >= 0 && hello.version < 1_000_000 ? hello.version : a.version;
    if (os === a.os && host === a.host && version === a.version) return;
    try {
      this.commit((list) => list.map((x) => (x.id === id && x.agent ? { ...x, agent: { ...x.agent, os, host, version } } : x)));
    } catch (e) {
      this.log(`устройство «${d.name}»: сведения мини-агента не записаны: ${(e as Error).message}`);
      return;
    }
    this.emit('change');
  }

  /**
   * «Убрать агента» (`by` — on the PC or on the device itself): its key goes from the file — its next request is refused
   * and it removes itself from the device; an install line not taken yet works no more.
   */
  removeAgent(id: string, by: 'pc' | 'device' = 'pc'): DeviceInfo {
    this.sync(true);
    const d = this.byId(id);
    if (!d) throw new Refusal(404, 'устройство не найдено — возможно, его уже отвязали');
    for (const [h, t] of this.agentInstalls) if (t.device === id) this.agentInstalls.delete(h);
    if (d.agent) {
      try {
        this.commit((list) => list.map((x) => (x.id === id ? { ...x, agent: null } : x)));
      } catch (e) {
        throw new Refusal(500, `мини-агент не убран: файл устройств не записан (${(e as Error).message}) → закрой программу, держащую файл, и попробуй снова`);
      }
      this.log(`устройство «${d.name}»: мини-агент убран ${by === 'pc' ? 'на ПК' : 'на самом устройстве'}`);
      this.emit('agent-removed', id);
      this.emit('change');
    }
    const now = this.byId(id);
    return now ? this.info(now) : this.info(d);
  }

  // ---------- pairing ----------------------------------------------------------------------------

  /** The open window as the PC sees it (with its code); null — none. */
  pairing(): PairingInfo | null {
    this.sweep();
    const w = this.window;
    if (!w) return null;
    return {
      code: w.code,
      url: w.url,
      expires_at: new Date(w.expires).toISOString(),
      requests: [...w.claims.values()].map((c) => ({ id: c.id, name: c.name, at: c.at, check: c.check })),
      failures: w.failures,
    };
  }

  /**
   * Opens the window for PAIR_WINDOW_MS (`domain` — for the QR link). A window already open stays as it is — the same
   * code, the time it has left, its claims: a second press of «Привязать устройство» shows it again.
   */
  startPairing(domain: string): PairingInfo {
    this.sweep();
    if (!this.window) {
      const now = this.now();
      const code = String(crypto.randomInt(0, 10 ** PAIR_CODE_DIGITS)).padStart(PAIR_CODE_DIGITS, '0');
      this.window = { code, url: `https://${domain}/#pair=${code}`, opened: now, expires: now + PAIR_WINDOW_MS, failures: 0, claims: new Map() };
      this.log(`привязка устройства: окно открыто на ${Math.round(PAIR_WINDOW_MS / 60_000)} мин`);
      this.planSweep();
      this.emit('change');
    }
    return this.pairing()!;
  }

  /** «Отменить» on the PC: the window closes, its waiting claims count as refused. */
  cancelPairing(): void {
    this.sweep();
    const w = this.window;
    if (!w) return;
    const until = this.now() + DECIDED_KEEP_MS;
    for (const h of w.claims.keys()) this.decided.set(h, { state: 'rejected', until });
    this.window = null;
    this.log('привязка устройства: окно закрыто на ПК');
    this.planSweep();
    this.emit('change');
  }

  /**
   * A device typed a code. Right → a claim waits for the PC; the device gets its claim secret. Wrong → one failure of
   * PAIR_MAX_FAILURES (the last closes the window, 429 'too-many'); no window → 403; faster than one claim a second
   * (all devices together) → 429 before the code is looked at.
   */
  claim(codeIn: unknown, nameIn: unknown): PairClaimResponse {
    const now = this.now();
    // a clock set back is no reason to refuse everybody until it catches up
    // 429 without `code`: wait and try again; 'too-many' means the window is gone — start pairing on the PC again
    if (now - this.lastClaim < CLAIM_GAP_MS && now >= this.lastClaim) throw new Refusal(429, 'слишком частые попытки → подожди секунду и попробуй снова');
    this.lastClaim = now;
    this.sweep();
    const w = this.window;
    if (!w) throw new Refusal(403, 'привязка не включена → на ПК: Настройки → Устройства → «Привязать устройство»');
    const typed = typeof codeIn === 'string' ? codeIn.replace(/\s+/g, '') : '';
    if (!crypto.timingSafeEqual(sha256(typed), sha256(w.code))) {
      w.failures++;
      if (w.failures >= PAIR_MAX_FAILURES) {
        this.window = null;
        this.log(`привязка устройства: окно закрыто — неверных кодов подряд: ${w.failures}`);
        this.emit('change');
        throw new Refusal(429, 'слишком много неверных кодов → начни привязку на ПК заново', 'too-many');
      }
      this.log(`привязка устройства: неверный код (${w.failures} из ${PAIR_MAX_FAILURES})`);
      this.emit('change');
      const left = PAIR_MAX_FAILURES - w.failures;
      throw new Refusal(403, `неверный код → проверь цифры на экране ПК (осталось попыток: ${left})`);
    }
    if (w.claims.size >= MAX_PENDING) throw new Refusal(429, 'слишком много заявок → разреши или отклони их на ПК');
    const name = uniqueName(deviceName(nameIn), [...w.claims.values()].map((c) => c.name));
    // the digits tell the claims apart on the PC: two waiting claims never show the same ones
    const taken = new Set([...w.claims.values()].map((c) => c.check));
    let request = randomSecret();
    while (taken.has(checkDigits(request))) request = randomSecret();
    const check = checkDigits(request);
    w.claims.set(sha256hex(request), { id: randomId(), name, at: new Date(now).toISOString(), check });
    this.log(`привязка устройства: «${name}» ждёт разрешения на ПК`);
    this.emit('change');
    return { request, check };
  }

  /**
   * GET /api/pair/status: what the PC decided about the claim of this secret. `approved` — with the device and its
   * Set-Cookie (again on every ask for DECIDED_KEEP_MS); an unknown secret — `expired`.
   */
  pairStatus(request: string): { state: PairState; device?: DeviceInfo; setCookie?: string } {
    if (!SECRET_RE.test(request)) return { state: 'expired' };
    this.sweep();
    const h = sha256hex(request);
    if (this.window?.claims.has(h)) return { state: 'waiting' };
    const d = this.decided.get(h);
    if (!d) return { state: 'expired' };
    if (d.state === 'rejected') return { state: 'rejected' };
    const dev = this.byId(d.device);
    if (!dev) return { state: 'rejected' };
    return { state: 'approved', device: this.info(dev), setCookie: setCookieHeader(d.cookie) };
  }

  /**
   * «Разрешить» / «Отклонить» on the PC. Allowed → a new device in the file, the window closes (the other claims of it
   * expire); the file not written → 500 and the claim keeps waiting. Refused → the claim is gone, the window stays.
   */
  decide(requestId: string, approve: boolean): DeviceInfo | null {
    this.sweep();
    const w = this.window;
    const found = w ? [...w.claims].find(([, c]) => c.id === requestId) : undefined;
    if (!w || !found) throw new Refusal(404, 'заявки уже нет — время вышло или привязку отменили → начни привязку заново');
    const [h, c] = found;
    const now = this.now();
    if (!approve) {
      w.claims.delete(h);
      this.decided.set(h, { state: 'rejected', until: now + DECIDED_KEEP_MS });
      this.log(`привязка устройства: заявка «${c.name}» отклонена на ПК`);
      this.planSweep();
      this.emit('change');
      return null;
    }
    const secret = randomSecret();
    const iso = new Date(now).toISOString();
    const made: { device?: StoredDevice } = {};
    try {
      this.commit((list) => {
        let id = randomId();
        while (list.some((x) => x.id === id)) id = randomId();
        made.device = { id, name: c.name, secret_sha256: sha256hex(secret), added: iso, last_seen: null, cookie_set: iso, push: null, push_key: null };
        return [...list, made.device];
      });
    } catch (e) {
      throw new Refusal(500, `устройство не записано: ${(e as Error).message} → закрой программу, держащую файл устройств, и нажми «Разрешить» снова`);
    }
    const added = made.device!;
    this.decided.set(h, { state: 'approved', device: added.id, cookie: `${added.id}.${secret}`, until: now + DECIDED_KEEP_MS });
    this.window = null;
    this.log(`устройство «${c.name}» привязано`);
    this.planSweep();
    this.emit('change');
    return this.info(added);
  }

  /**
   * The window's time out, decided claims forgotten (their cookies leave memory). A clock set back past the opening
   * closes the window too: it never lives longer than PAIR_WINDOW_MS of the clock.
   */
  private sweep(): void {
    const now = this.now();
    if (this.window && (now >= this.window.expires || now < this.window.opened)) {
      this.window = null;
      this.log('привязка устройства: время окна вышло');
      this.emit('change');
    }
    for (const [h, d] of this.decided) if (now >= d.until || now < d.until - DECIDED_KEEP_MS) this.decided.delete(h);
    this.sweepFileTickets();
  }

  /** One timer for the nearest deadline: the PC learns that the window closed by itself. */
  private planSweep(): void {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    const deadlines = [...this.decided.values()].map((d) => d.until);
    if (this.window) deadlines.push(this.window.expires);
    if (!deadlines.length) return;
    const ms = Math.max(0, Math.min(...deadlines) - this.now()) + 50;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      this.sweep();
      this.planSweep();
    }, ms);
    this.sweepTimer.unref?.();
  }

  // ---------- presence ---------------------------------------------------------------------------

  /** A board of the device connected (WebSocket); it counts as looking only once it says so (`presence`). */
  connected(id: string, conn: object): void {
    const was = this.isOnline(id);
    let m = this.conns.get(id);
    if (!m) this.conns.set(id, (m = new Map()));
    m.set(conn, false);
    if (!this.watchTimer) {
      // a socket that only listens asks nothing: the file is looked at for it
      this.watchTimer = setInterval(() => this.sync(), SYNC_EVERY_MS);
      this.watchTimer.unref?.();
    }
    if (!was) this.emit('change');
  }

  disconnected(id: string, conn: object): void {
    const m = this.conns.get(id);
    if (!m || !m.delete(conn)) return;
    if (!m.size) {
      this.conns.delete(id);
      if (!this.conns.size && this.watchTimer) {
        clearInterval(this.watchTimer);
        this.watchTimer = null;
      }
      this.emit('change');
    }
  }

  presence(id: string, conn: object, visible: boolean): void {
    const m = this.conns.get(id);
    if (m?.has(conn)) m.set(conn, visible);
  }

  isOnline(id: string): boolean {
    return (this.conns.get(id)?.size ?? 0) > 0;
  }

  /** A board of the device is on its screen now: no notifications for it. */
  isLooking(id: string): boolean {
    for (const v of this.conns.get(id)?.values() ?? []) if (v) return true;
    return false;
  }

  // ---------- notifications (PushTargets of notifier.ts) --------------------------------------------

  pushTargets(): Array<{ id: string; sub: PushSubscriptionJson; name: string; key?: string }> {
    this.sync();
    return this.devices.filter((d) => d.push && (d.permissions ?? BOARD_ONLY).board).map((d) => ({ id: d.id, sub: d.push!, name: d.name, ...(d.push_key ? { key: d.push_key } : {}) }));
  }

  /** The push service said the subscription is gone (404/410). */
  dropPush(id: string): void {
    try {
      this.setPush(id, null);
    } catch (e) {
      this.log(`устройства: подписка на уведомления не убрана: ${(e as Error).message}`);
    }
  }

  /** PUT / DELETE /api/push of the device; `key` — the VAPID public key the subscription was made with. */
  setPush(id: string, sub: PushSubscriptionJson | null, key: string | null = null): void {
    this.sync(true);
    const d = this.byId(id);
    if (!d) throw new Refusal(404, 'устройство не найдено — возможно, его уже отвязали');
    const push_key = sub ? key : null;
    if (JSON.stringify(d.push) === JSON.stringify(sub) && d.push_key === push_key) return;
    try {
      this.commit((list) => list.map((x) => (x.id === id ? { ...x, push: sub, push_key } : x)));
    } catch (e) {
      throw new Refusal(500, `подписка на уведомления не записана: ${(e as Error).message}`);
    }
    this.log(sub ? `устройство «${d.name}»: уведомления включены` : `устройство «${d.name}»: уведомления выключены`);
    this.emit('change');
  }
}

// ---------- helpers ----------------------------------------------------------------------------

const ZERO_HASH = Buffer.alloc(32);

function sha256(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

/**
 * PAIR_CHECK_DIGITS decimal digits of sha256(claim secret): only the device holding the secret knows them before the PC
 * lists the request, so a request sent with a code seen over the shoulder carries digits the person's device does not show.
 */
export function checkDigits(request: string): string {
  const n = sha256(`qed-pair-check:${request}`).readUInt32BE(0) % 10 ** PAIR_CHECK_DIGITS;
  return String(n).padStart(PAIR_CHECK_DIGITS, '0');
}

function sha256hex(s: string): string {
  return sha256(s).toString('hex');
}

/** 32 random bytes, base64url: a device secret, a claim secret. */
function randomSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** A device or claim id: 12 characters, no `.` (the cookie is `<id>.<secret>`). */
function randomId(): string {
  return crypto.randomBytes(9).toString('base64url');
}

/** `Set-Cookie` of the device cookie with this value. */
export function setCookieHeader(value: string): string {
  return `${DEVICE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_S}`;
}

/** `Set-Cookie` that removes the device cookie. */
export function clearCookieHeader(): string {
  return `${DEVICE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** Values of the cookie `name` in a Cookie header (a browser may send it twice: every one is tried). */
export function cookieValues(header: string | string[] | undefined, name: string): string[] {
  const text = Array.isArray(header) ? header.join('; ') : (header ?? '');
  const out: string[] = [];
  for (const part of text.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    let v = part.slice(at + 1).trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    if (v) out.push(v);
  }
  return out;
}

/** The device's own name for the PC list: one line without control characters, ≤ 40 characters; empty → «Устройство». */
export function deviceName(v: unknown): string {
  const raw = typeof v === 'string' ? v : '';
  // control and invisible direction characters would make the PC list lie about the name
  const clean = oneLine(Array.from(raw, (ch) => (invisible(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join(''));
  const cut = Array.from(clean).slice(0, DEVICE_NAME_MAX).join('').trim();
  return cut || DEVICE_NAME_DEFAULT;
}

/** Control characters, zero-width ones, direction marks and overrides, line and paragraph separators, BOM. */
function invisible(n: number): boolean {
  return n < 0x20 || (n >= 0x7f && n <= 0x9f) || (n >= 0x200b && n <= 0x200f) || (n >= 0x2028 && n <= 0x202e) || (n >= 0x2060 && n <= 0x206f) || n === 0xfeff;
}

/** A file saved by Notepad starts with a BOM. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Two waiting claims never look alike on the PC: the second of one name gets « (2)». */
function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) {
    const suffix = ` (${i})`;
    const next = `${Array.from(name).slice(0, DEVICE_NAME_MAX - suffix.length).join('').trim()}${suffix}`;
    if (!taken.includes(next)) return next;
  }
}

/** A push subscription of a device (`PushSubscription.toJSON()`), or why it is refused. */
export function parsePushSubscription(v: unknown): PushSubscriptionJson | string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'подписка на уведомления — JSON-объект';
  const s = v as Record<string, unknown>;
  if (typeof s.endpoint !== 'string' || !s.endpoint || s.endpoint.length > 2048) return 'адрес подписки (endpoint) — строка до 2048 знаков';
  let u: URL;
  try {
    u = new URL(s.endpoint);
  } catch {
    return 'адрес подписки (endpoint) не читается';
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  // the server posts to this address: only a push service on the internet, never this machine or the home network
  if (u.protocol !== 'https:' || u.username || u.password) return 'адрес подписки должен начинаться с https://';
  if (!host.includes('.') || net.isIP(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return 'адрес подписки — не служба уведомлений';
  const keys = s.keys as Record<string, unknown> | undefined;
  if (!keys || typeof keys !== 'object' || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return 'ключи подписки (keys.p256dh, keys.auth) не указаны';
  const p256dh = b64urlBytes(keys.p256dh);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 4) return 'ключ подписки p256dh — не точка P-256';
  const auth = b64urlBytes(keys.auth);
  if (!auth || auth.length !== 16) return 'секрет подписки auth — не 16 байт';
  const exp = s.expirationTime;
  if (exp !== undefined && exp !== null && (typeof exp !== 'number' || !Number.isFinite(exp))) return 'срок подписки (expirationTime) — число или null';
  return { endpoint: s.endpoint, expirationTime: typeof exp === 'number' ? exp : null, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** base64url (padding allowed) → bytes; null — other characters. */
function b64urlBytes(s: string): Buffer | null {
  const t = s.replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]+$/.test(t)) return null;
  return Buffer.from(t, 'base64url');
}

/** devices.json → its devices (records not of the shape skipped); null — not our file. */
export function parseDevicesFile(raw: unknown): { devices: StoredDevice[]; skipped: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as { version?: unknown; devices?: unknown };
  if (r.version !== 1 || !Array.isArray(r.devices)) return null;
  const devices: StoredDevice[] = [];
  const ids = new Set<string>();
  let skipped = 0;
  for (const item of r.devices) {
    const d = item as Partial<Record<keyof StoredDevice, unknown>> | null;
    if (
      !d ||
      typeof d !== 'object' ||
      typeof d.id !== 'string' ||
      !ID_RE.test(d.id) ||
      ids.has(d.id) ||
      typeof d.secret_sha256 !== 'string' ||
      !HEX64_RE.test(d.secret_sha256) ||
      typeof d.added !== 'string'
    ) {
      skipped++;
      continue;
    }
    ids.add(d.id);
    const parsed = d.push == null ? null : parsePushSubscription(d.push);
    const push = typeof parsed === 'object' ? parsed : null;
    const agent = parseAgent(d.agent);
    const p = d.permissions as Partial<DevicePermissions> | undefined;
    // Older pairings keep board access only. Malformed explicit values never grant a permission.
    const permissions =
      p === undefined
        ? undefined
        : { board: p?.board === true, files: p?.files === true, commands: p?.commands === true, settings: p?.settings === true };
    devices.push({
      id: d.id,
      name: deviceName(d.name),
      secret_sha256: d.secret_sha256,
      added: d.added,
      last_seen: typeof d.last_seen === 'string' ? d.last_seen : null,
      cookie_set: typeof d.cookie_set === 'string' ? d.cookie_set : d.added,
      push,
      push_key: push && typeof d.push_key === 'string' && d.push_key ? d.push_key : null,
      ...(agent ? { agent } : {}),
      ...(permissions ? { permissions } : {}),
    });
  }
  return { devices, skipped };
}

/** The `agent` of a record (T-314); null — none, or not of the shape (the device stays, without an agent). */
function parseAgent(v: unknown): StoredAgent | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const a = v as Partial<Record<keyof StoredAgent, unknown>>;
  if (typeof a.secret_sha256 !== 'string' || !HEX64_RE.test(a.secret_sha256) || typeof a.added !== 'string') return null;
  return {
    secret_sha256: a.secret_sha256,
    added: a.added,
    os: typeof a.os === 'string' && AGENT_OS_RE.test(a.os) ? a.os : '',
    host: typeof a.host === 'string' && a.host.trim() ? deviceName(a.host) : '',
    version: typeof a.version === 'number' && Number.isInteger(a.version) && a.version >= 0 ? a.version : 0,
    last_seen: typeof a.last_seen === 'string' ? a.last_seen : null,
  };
}

/**
 * `writeFileAtomic` again on a rename refused for a moment (an antivirus or an indexer holding the file on Windows);
 * temp files of the failed tries are removed.
 */
function writeWithRetry(file: string, text: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      writeFileAtomic(file, text);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      removeTemps(file);
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
    }
  }
}

function removeTemps(file: string): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.tmp-${process.pid}-`;
  try {
    for (const name of fs.readdirSync(dir)) if (name.startsWith(prefix)) fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    /* nothing to clean */
  }
}
