/**
 * RemoteService (T-034): the access from other devices as one part of `qed serve` — the device registry (devices.ts),
 * the device listener (gate.ts), the certificate (CertManager, cert.ts), notifications (PushService + the notifier,
 * push.ts / notifier.ts), the checks of the theme «Устройства».
 * App holds it as `app.remote`; its `change` becomes `{type:'remote'}` for the boards on the PC (never for a device).
 *
 * - A command-line mode applies to this process only. Otherwise the remote.json settings are watched
 *   (fs.watch plus a periodic read). Local mode and unreadable settings close the device listener.
 *   Reverse proxies terminate public TLS. Direct connections use a supplied certificate, or ACME for VPS.
 * - The process that takes the listener's port is the one that runs the certificate, the notifications and the checks;
 *   a busy port is tried again — every 2 s for the first half-minute (a server restarting lets it go a moment later),
 *   then every 30 s (a second `qed serve` with the same ~/.qed, another program).
 * - Checks: the channel from tunnel.state (on change, and every 10 s); the domain and CAA through CertManager; the whole
 *   way (a request to https://<domain>/api/ping through the internet that must come back to this listener) every
 *   10 min, on «Проверить», and soon after the channel comes up or the certificate changes. With the channel over UDP
 *   enabled, the request goes to the VPS's 443 through the client's forward (udp.ts).
 * - cert.ts, push.ts and notifier.ts load only once the access is set up (tests inject their own parts): a module that
 *   fails to load costs the access from other devices, never the board.
 * - Never in the journal: the pairing code, secrets, cookies, the registrar's key (NameSilo, Cloudflare).
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_OSES,
  AGENT_RUN_DEFAULT_S,
  AGENT_RUN_MAX_S,
  DEVICE_JOB_WAIT_MS,
  type AgentCheckResponse,
  type AgentOs,
  type AgentSetupResponse,
  type DeviceInfo,
  type DevicePermissions,
  type DeviceJobRequest,
  type DeviceJobStatus,
} from '../../shared/api.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { DNS_PROVIDERS, type CaaRecord, type CertInfo, type CertState, type DnsProviderId, type MeResponse, type PairStatusResponse, type PushPayload, type PushSubscriptionJson, type RemoteCheck, type RemoteStatus, type ServerMessage } from '../../shared/api.js';
import { DNS_PROVIDER_LABEL, agentOsLabel, oneLine, plural, shorten } from '../../shared/labels.js';
import { REMOTE_STATE_FILES, readRemoteHttps, remoteOrigin, readTunnelStateFile, remoteHome, remotePath, type RemoteHttps } from '../../shared/remote.js';
import { qedHome } from '../../shared/settings.js';
import { HttpError, type App } from '../app.js';
import { UNPAIRED_ERROR, type DeviceAuth, type DeviceHttp } from '../http.js';
import { pidAlive } from '../proc.js';
import { ExternalCertificate } from './external.js';
import type { WsDeviceGate } from '../ws.js';
import {
  AgentHub,
  DEVICE_JOB_COMMAND_MAX,
  DEVICE_JOB_FILES_MAX,
  dangerReason,
  installCommand,
  installScript,
  packageScripts,
  parsePlace,
  placeLabel,
  runConfirmText,
  validRelPath,
  type AgentScripts,
  type JobSpec,
} from './agent.js';
import { DeviceRegistry, Refusal, clearCookieHeader, parsePushSubscription, stripBom } from './devices.js';
import { Gate } from './gate.js';
import { NO_CERT, caaByHand, caaCheck, certCheck, dnsCheck, idleCheck, pathCheck, pingThrough, tunnelCheck, unconfiguredChecks, type CaaResult, type DnsResult, type PathResult } from './status.js';
import { UdpChannel } from './udp.js';

/** What the service needs of CertManager (cert.ts). */
export interface CertPart {
  info(): CertInfo;
  tls(): { cert: string; key: string } | null;
  hasDnsKey(): boolean;
  dnsProvider?(): DnsProviderId | null;
  dnsChallenge?(): RemoteStatus['dns_challenge'];
  setDnsKey(key: string, provider: DnsProviderId): Promise<void>;
  forgetDnsKey(): void;
  caaRecords(): CaaRecord[];
  verifyDns(): Promise<{ state: 'ok' | 'fail' | 'wait'; addresses: string[]; waitMin?: number }>;
  verifyCaa(): Promise<CaaResult>;
  renewNow(): Promise<void>;
  start(): void;
  stop(): void;
  /** resolves when no issuing runs (after stop(): once the DNS record of the check is cleaned up) */
  whenIdle?(): Promise<void>;
  on(event: 'change', listener: () => void): unknown;
  off(event: 'change', listener: () => void): unknown;
}

/** What the service needs of the channel over UDP (UdpChannel, udp.ts). */
export interface UdpPart {
  start(): void;
  stop(): void;
  /** the PC's port of the forward to the VPS's 443; null — the channel goes straight to the VPS */
  selfCheckPort(): number | null;
}

/** What the service needs of PushService (push.ts). */
export interface PushPart {
  publicKey(): string;
  send(sub: PushSubscriptionJson, payload: PushPayload, o?: { ttl?: number; topic?: string; urgency?: 'very-low' | 'low' | 'normal' | 'high' }): Promise<'ok' | 'gone' | 'failed'>;
}

/** The arguments of `startPushNotifier` (notifier.ts). */
export interface NotifierArgs {
  app: {
    on(e: 'message', l: (m: ServerMessage) => void): unknown;
    off(e: 'message', l: (m: ServerMessage) => void): unknown;
    taskRef(id: string): string;
    effectiveTask?(id: string): { status: string; merge: string } | null;
    sessionTask?(info: { session_id: string; task: string | null }): { status: string; merge: string } | null;
    sessionMergeWait?(info: { session_id: string; task: string | null }): { reason: string } | null;
    sessionRelease?(info: { session_id: string; task: string | null }): { status: 'running' | 'ok' | 'failed' | 'skipped' } | null;
    sessionMerging?(info: { session_id: string; task: string | null }): boolean;
    sessionReleaseMode?(info: { session_id: string; task: string | null }): 'unset' | 'merge' | 'command' | null;
  };
  targets: {
    pushTargets(): Array<{ id: string; sub: PushSubscriptionJson; name?: string; key?: string }>;
    isLooking(id: string): boolean;
    dropPush(id: string): void;
  };
  push: Pick<PushPart, 'send' | 'publicKey'>;
  log: (line: string) => void;
}

export interface RemoteServiceOptions {
  /** CLI override for this run only. null means explicitly local. */
  access?: RemoteHttps | null;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** the certificate of the setup (default: CertManager of cert.ts) */
  cert?: (cfg: RemoteHttps, o: { env: NodeJS.ProcessEnv; log: (line: string) => void }) => CertPart | Promise<CertPart>;
  /** notifications (default: PushService of push.ts) */
  push?: (o: { file: string; subject: string; log: (line: string) => void }) => PushPart | Promise<PushPart>;
  /** the notifier (default: `startPushNotifier` of notifier.ts); returns its stop */
  notifier?: (o: NotifierArgs) => (() => void) | Promise<() => void>;
  /**
   * the self-test through the internet (default: `pingThrough`); `via` — the channel goes over UDP (T-236): the test
   * goes to the VPS's 443 through the client's forward on the PC, TCP from here to the VPS being cut
   */
  ping?: (domain: string, n: string, timeoutMs: number, via?: { host: string; port: number }) => Promise<PathResult>;
  /** the client of the channel over UDP (default: UdpChannel on ~/.qed/remote; null — none) */
  udp?: UdpPart | null;
  pidAlive?: (pid: number) => boolean;
  /** the listener's address (default 127.0.0.1) */
  host?: string;
  /** the listener's port instead of remote.json's `listen` (tests: 0 — any free one) */
  listen?: number;
  /** a busy port is tried again this often (default 30 s) */
  retryMs?: number;
  /** every check this often (default 10 min) */
  checkEveryMs?: number;
  /** tunnel.state this often (default 10 s) */
  tunnelEveryMs?: number;
  /** remote.json this often (default 30 s) */
  configEveryMs?: number;
  /** the checks run this long after the channel came up or the certificate changed (default 2 s) */
  settleMs?: number;
  /** the mini-agent's scripts (default: src/server/remote/agent of the package) */
  agentScripts?: AgentScripts;
  /** the mini-agent's hub timings (tests) */
  agentHub?: { holdMs?: number; graceMs?: number; pickupMs?: number; checkWaitMs?: number };
}

/** The mini-agent's scripts in the package (T-314): the server reads them, an install carries them. */
export const AGENT_SCRIPTS_DIR = path.join(PACKAGE_ROOT, 'src', 'server', 'remote', 'agent');

const RETRY_MS = 30_000;
/** a busy port is tried this often the first EARLY_TRIES times */
const EARLY_RETRY_MS = 2_000;
const EARLY_TRIES = 15;
const CHECK_EVERY_MS = 10 * 60_000;
const TUNNEL_EVERY_MS = 10_000;
const CONFIG_EVERY_MS = 30_000;
/** the checks wait this long after the channel came up or the certificate changed: what follows settles first */
const SETTLE_MS = 2_000;
/** one network check (DNS, CAA) at most */
const CHECK_TIMEOUT_MS = 20_000;
const PING_TIMEOUT_MS = 10_000;
/** «Проверить» answers after this long at most; checks still running show «проверяю» and arrive over WS */
const CHECK_NOW_WAIT_MS = 25_000;
/** the registrar's key: the answer waits this long for its check; the setup goes on in the background */
const DNS_KEY_WAIT_MS = 45_000;
/** files of ~/.qed/remote are looked at this long after their last change event */
const WATCH_DEBOUNCE_MS = 500;
/** a stopping certificate gets this long to clean its DNS record up */
const CERT_IDLE_WAIT_MS = 3_000;

interface Parts {
  cfg: RemoteHttps;
  cert: CertPart | ExternalCertificate;
  managed: CertPart | null;
  push: PushPart;
  gate: Gate;
  /** this process holds the port */
  owner: boolean;
  /** the port was tried at least once */
  tried: boolean;
  /** tries of the port so far */
  tries: number;
  busyLogged: boolean;
  stopNotifier: (() => void) | null;
  onCert: () => void;
  /** the certificate and its state as last seen: a `change` of the issuing's step alone runs no checks */
  lastPem: string | null;
  lastState: CertState | null;
}

/** What a change in ~/.qed/remote asks to look at again. */
type Dirty = 'setup' | 'tunnel' | 'devices';

type Settled<T> = { value: T } | { error: string } | { timeout: true };

export interface RemoteService {
  /** something the theme «Устройства» shows changed */
  on(event: 'change', listener: () => void): this;
  off(event: 'change', listener: () => void): this;
  emit(event: 'change'): boolean;
}

export class RemoteService extends EventEmitter {
  readonly devices: DeviceRegistry;
  /** the mini-agents of the devices (T-314) */
  readonly agents: AgentHub;
  private readonly scripts: AgentScripts;
  private readonly log: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly makeCert: NonNullable<RemoteServiceOptions['cert']>;
  private readonly makePush: NonNullable<RemoteServiceOptions['push']>;
  private readonly startNotifier: NonNullable<RemoteServiceOptions['notifier']>;
  private readonly ping: NonNullable<RemoteServiceOptions['ping']>;
  private udp: UdpPart | null = null;
  private readonly udpOverride: UdpPart | null | undefined;
  private readonly access: RemoteHttps | null | undefined;
  private readonly alive: (pid: number) => boolean;
  private readonly host?: string;
  private readonly listenOverride: number | undefined;
  private readonly retryMs: number;
  private readonly checkEveryMs: number;
  private readonly tunnelEveryMs: number;
  private readonly configEveryMs: number;
  private readonly settleMs: number;

  private app: App | null = null;
  private staticDir: string | null = null;
  private stopped = false;
  /** the setup in use; null — not set up */
  private cfg: RemoteHttps | null = null;
  private parts: Parts | null = null;
  /** the parts did not load (a reason for a person) */
  private broken: string | null = null;
  /** bumps on every change of the setup: a late answer of an older one is dropped */
  private gen = 0;
  /** changes of the setup, one at a time */
  private queue: Promise<void> = Promise.resolve();
  private dns: DnsResult | null = null;
  private caa: CaaResult | null = null;
  private path: PathResult | null = null;
  private readonly pending = new Set<'dns' | 'caa' | 'path'>();
  private checking: Promise<void> | null = null;
  private lastTunnel = '';
  private changeTimer: NodeJS.Timeout | null = null;
  private soonTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private tunnelTimer: NodeJS.Timeout | null = null;
  private configTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  /** the folder watched: ~/.qed/remote, or ~/.qed until it appears */
  private watchedDir: string | null = null;
  private dirty = new Set<Dirty>();
  private dirtyTimer: NodeJS.Timeout | null = null;
  /** `subscriptionProblem` of push.ts, loaded with the parts */
  private subscriptionProblem: ((sub: unknown) => string | null) | null = null;
  private readonly onDevices = (): void => this.emitChange();

  constructor(o: RemoteServiceOptions) {
    super();
    this.log = o.log;
    this.env = o.env ?? process.env;
    this.now = o.now ?? Date.now;
    this.makeCert = o.cert ?? defaultCert;
    this.makePush = o.push ?? defaultPush;
    this.startNotifier = o.notifier ?? defaultNotifier;
    this.ping = o.ping ?? pingThrough;
    this.access = o.access;
    this.udpOverride = o.udp;
    this.alive = o.pidAlive ?? pidAlive;
    this.host = o.host;
    this.listenOverride = o.listen;
    this.retryMs = o.retryMs ?? RETRY_MS;
    this.checkEveryMs = o.checkEveryMs ?? CHECK_EVERY_MS;
    this.tunnelEveryMs = o.tunnelEveryMs ?? TUNNEL_EVERY_MS;
    this.configEveryMs = o.configEveryMs ?? CONFIG_EVERY_MS;
    this.settleMs = o.settleMs ?? SETTLE_MS;
    this.devices = new DeviceRegistry({ file: remotePath('devices', this.env), log: this.log, now: this.now });
    this.agents = new AgentHub({ devices: this.devices, log: this.log, now: this.now, ...o.agentHub });
    this.scripts = o.agentScripts ?? packageScripts(AGENT_SCRIPTS_DIR);
  }

  // ---------- lifecycle --------------------------------------------------------------------------

  /** Reads the setup and, when there is one, takes the port and starts the parts. Never throws for a broken setup. */
  async start(app: App, o: { staticDir: string | null }): Promise<void> {
    if (this.app || this.stopped) return;
    this.app = app;
    this.staticDir = o.staticDir;
    this.devices.on('change', this.onDevices);
    this.agents.on('change', this.onDevices);
    this.lastTunnel = JSON.stringify(this.tunnel());
    this.watchFolder();
    // whatever the watcher says: it may miss an event, die with its folder, or not exist yet
    this.configTimer = every(this.configEveryMs, () => {
      this.watchFolder();
      this.refreshConfig();
    });
    this.tunnelTimer = every(this.tunnelEveryMs, () => this.watchTunnel());
    await this.apply(this.access === undefined ? readRemoteHttps(this.env) : this.access);
  }

  /** Lets the port go, stops the certificate and the notifications, writes `last_seen` of the devices. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.gen++;
    for (const t of [this.configTimer, this.tunnelTimer, this.changeTimer, this.dirtyTimer]) if (t) clearTimeout(t);
    this.configTimer = this.tunnelTimer = this.changeTimer = this.dirtyTimer = null;
    this.unwatch();
    await Promise.race([this.queue, sleep(3_000)]);
    await this.teardown();
    this.agents.off('change', this.onDevices);
    this.agents.stop();
    this.devices.off('change', this.onDevices);
    this.devices.stop();
  }

  /** The setup changed (remote.json): the parts of the old one go, the new one starts. One change at a time. */
  private apply(next: RemoteHttps | null): Promise<void> {
    const run = this.queue.then(() => this.reconfigure(next));
    this.queue = run.catch((e) => this.log(`вход с других устройств: ${(e as Error).message}`));
    return this.queue;
  }

  private async reconfigure(next: RemoteHttps | null): Promise<void> {
    if (this.stopped) return;
    if (sameCfg(this.cfg, next) && (this.parts || this.broken || !next)) return;
    const gen = ++this.gen;
    const was = this.cfg;
    await this.teardown();
    if (was) this.devices.cancelPairing();
    this.checking = null;
    this.cfg = next;
    this.broken = null;
    this.dns = null;
    this.caa = null;
    this.path = null;
    this.pending.clear();
    if (!next) {
      if (was) this.log('вход с других устройств выключен: в remote.json больше нет адреса');
      this.emitChange();
      return;
    }
    let managed: CertPart | null;
    let push: PushPart;
    try {
      managed = next.mode === 'reverse-proxy' || next.mode === 'byo-tls' ? null : await this.makeCert(next, { env: this.env, log: this.log });
      push = await this.makePush({ file: remotePath('vapid', this.env), subject: remoteOrigin(next), log: this.log });
      this.subscriptionProblem ??= (await import('./push.js')).subscriptionProblem;
    } catch (e) {
      if (gen !== this.gen) return;
      this.broken = oneLine((e as Error).message) || 'части доступа не загрузились';
      this.log(`вход с других устройств не запущен: ${this.broken}`);
      this.emitChange();
      return;
    }
    if (gen !== this.gen || !this.app) return;
    const gate = new Gate({
      app: this.app,
      host: this.host ?? next.host ?? '127.0.0.1',
      proxy: next.mode === 'reverse-proxy',
      port: this.listenOverride ?? next.listen,
      staticDir: this.staticDir,
      log: this.log,
      http: this.deviceHttp(next),
      ws: this.deviceWs(next),
    });
    this.parts = {
      cfg: next,
      managed,
      cert: managed ?? new ExternalCertificate(next),
      push,
      gate,
      owner: false,
      tried: false,
      tries: 0,
      busyLogged: false,
      stopNotifier: null,
      onCert: () => this.onCert(gen),
      lastPem: null,
      lastState: null,
    };
    await this.tryOwn(gen);
    this.emitChange();
  }

  /** Takes the port; busy → again in `retryMs`. */
  private async tryOwn(gen: number): Promise<void> {
    this.retryTimer = null;
    const p = this.parts;
    if (!p || p.owner || gen !== this.gen) return;
    const r = await p.gate.open();
    if (gen !== this.gen || this.parts !== p) {
      await p.gate.close();
      return;
    }
    p.tried = true;
    p.tries++;
    if (r === 'listening') {
      await this.becomeOwner(p, gen);
      return;
    }
    if (!p.busyLogged) {
      p.busyLogged = true;
      this.log(
        r === 'busy'
          ? `вход с других устройств: порт ${p.cfg.listen} занят другой программой — пробую снова, пока не освободится`
          : `вход с других устройств: ${p.gate.problem() ?? 'порт не открылся'} — пробую снова, пока не откроется`,
      );
      this.emitChange();
    }
    // the first half-minute — often: a server restarting lets the port go a few seconds after this one starts
    const delay = p.tries <= EARLY_TRIES ? Math.min(EARLY_RETRY_MS, this.retryMs) : this.retryMs;
    this.retryTimer = setTimeout(() => void this.tryOwn(gen), delay);
    this.retryTimer.unref?.();
  }

  private async becomeOwner(p: Parts, gen: number): Promise<void> {
    p.owner = true;
    if (p.managed && p.cfg.udp === true) {
      this.udp = this.udpOverride === undefined ? new UdpChannel({ enabled: p.cfg.udp, log: this.log, env: this.env, sshPort: () => vpsSshPort(this.env) }) : this.udpOverride;
      this.udp?.start();
    }
    this.log(`вход с других устройств: ${remoteOrigin(p.cfg)} → порт ${p.gate.port()} на ПК`);
    p.cert.on('change', p.onCert);
    try {
      p.cert.start();
    } catch (e) {
      this.log(`сертификат: ${oneLine((e as Error).message)}`);
    }
    this.applyTls(p);
    this.certMoved(p);
    try {
      const stop = await this.startNotifier({ app: this.app!, targets: this.devices, push: p.push, log: this.log });
      if (gen !== this.gen || this.parts !== p) stop();
      else p.stopNotifier = stop;
    } catch (e) {
      this.log(`уведомления не запущены: ${oneLine((e as Error).message)}`);
    }
    if (gen !== this.gen || this.parts !== p) return;
    this.checkTimer = every(this.checkEveryMs, () => void this.runChecks());
    this.soon(Math.min(1_000, this.settleMs));
    this.emitChange();
  }

  private applyTls(p: Parts): void {
    let tls: { cert: string; key: string } | null = null;
    try {
      tls = p.cert.tls();
    } catch (e) {
      this.log(`сертификат не прочитан: ${oneLine((e as Error).message)}`);
    }
    p.gate.setTls(tls);
  }

  /**
   * CertManager says `change` on every change of what it shows — the step of an issuing too, every few seconds: the
   * section follows each one, the listener takes a new certificate (gate.ts compares it), and the checks run again only
   * when the certificate itself or its state changed.
   */
  private onCert(gen: number): void {
    const p = this.parts;
    if (gen !== this.gen || !p?.owner) return;
    this.applyTls(p);
    this.emitChange();
    if (this.certMoved(p)) this.soon(this.settleMs);
  }

  /** The certificate or its state is another one than last seen (and is remembered now). */
  private certMoved(p: Parts): boolean {
    const pem = safe(() => p.cert.tls()?.cert ?? null, null);
    const state = safe(() => p.cert.info().state, null as CertState | null);
    const moved = pem !== p.lastPem || state !== p.lastState;
    p.lastPem = pem;
    p.lastState = state;
    return moved;
  }

  private async teardown(): Promise<void> {
    for (const t of [this.retryTimer, this.checkTimer, this.soonTimer]) if (t) clearTimeout(t);
    this.retryTimer = this.checkTimer = this.soonTimer = null;
    const p = this.parts;
    this.parts = null;
    this.udp?.stop();
    this.udp = null;
    if (!p) return;
    try {
      p.stopNotifier?.();
    } catch (e) {
      this.log(`уведомления: ${(e as Error).message}`);
    }
    p.cert.off('change', p.onCert);
    if (p.owner) {
      try {
        p.cert.stop();
      } catch (e) {
        this.log(`сертификат: ${(e as Error).message}`);
      }
    }
    // the port goes at once; the certificate gets a moment to take its DNS record of the check away
    await Promise.all([p.gate.close(), p.owner && p.managed?.whenIdle ? settle(() => p.managed!.whenIdle!(), CERT_IDLE_WAIT_MS) : undefined]);
  }

  // ---------- the folder ~/.qed/remote ----------------------------------------------------------------

  /**
   * Watches ~/.qed/remote (or ~/.qed until the folder appears; neither — the 30 s look tries again). Every watcher is
   * best effort: an error closes it, the next 30 s look makes a new one.
   */
  private watchFolder(): void {
    if (this.stopped) return;
    const remote = remoteHome(this.env);
    const home = qedHome(this.env);
    const dir = fs.existsSync(remote) ? remote : fs.existsSync(home) ? home : null;
    if (this.watcher && dir === this.watchedDir) return;
    this.unwatch();
    if (!dir) return;
    try {
      const w = fs.watch(dir, { persistent: false }, (_event, name) => this.onFolder(dir === remote, name === null ? '' : String(name)));
      w.on('error', () => {
        if (this.watcher === w) this.unwatch();
      });
      this.watcher = w;
      this.watchedDir = dir;
    } catch {
      /* the 30 s look tries again */
    }
  }

  private unwatch(): void {
    const w = this.watcher;
    this.watcher = null;
    this.watchedDir = null;
    try {
      w?.close();
    } catch {
      /* gone already */
    }
  }

  /** A file of the folder changed (a name the platform did not give — every one of them). */
  private onFolder(inRemote: boolean, name: string): void {
    if (this.stopped) return;
    if (!inRemote) {
      // ~/.qed: the folder appeared — watch it instead and read what it already holds
      if (name && name !== 'remote') return;
      this.watchFolder();
      this.dirty.add('setup').add('tunnel').add('devices');
    } else {
      if (!name || name.startsWith(REMOTE_STATE_FILES.setup)) this.dirty.add('setup');
      if (!name || name.startsWith(REMOTE_STATE_FILES.tunnelState)) this.dirty.add('tunnel');
      if (!name || name.startsWith(REMOTE_STATE_FILES.devices)) this.dirty.add('devices');
    }
    if (!this.dirty.size) return;
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    this.dirtyTimer = setTimeout(() => this.lookAgain(), WATCH_DEBOUNCE_MS);
    this.dirtyTimer.unref?.();
  }

  private lookAgain(): void {
    this.dirtyTimer = null;
    const d = this.dirty;
    this.dirty = new Set();
    if (d.has('setup')) this.refreshConfig();
    if (d.has('tunnel')) this.watchTunnel();
    // a device removed by hand loses its sockets now, not at the next request
    if (d.has('devices')) this.devices.list();
  }

  refreshConfig(): void {
    if (this.stopped || !this.app || this.access !== undefined) return;
    // Serialize even a quick A → B → A while the first change is still opening the port.
    void this.apply(readRemoteHttps(this.env));
  }

  // ---------- status -----------------------------------------------------------------------------

  remoteUrl(): string | null {
    return this.cfg ? remoteOrigin(this.cfg) : null;
  }

  /** The port of the device listener when this process holds it (tests open it on 0). */
  listenerPort(): number | null {
    return this.parts?.owner ? this.parts.gate.port() : null;
  }

  status(): RemoteStatus {
    const tunnel = this.tunnel();
    const devices = this.devices.list();
    const pairing = this.devices.pairing();
    const cfg = this.cfg;
    if (!cfg) return { mode: 'local', configured: false, url: null, domain: null, zone: null, checks: unconfiguredChecks(tunnel), dns_key: false, dns_provider: null, cert: NO_CERT, caa: [], devices, pairing };
    const mode = cfg.mode ?? 'vps-ssh';
    const p = this.parts;
    const managed = p?.managed;
    const cert = p ? safe(() => p.cert.info(), NO_CERT) : NO_CERT;
    const dnsKey = managed ? safe(() => managed.hasDnsKey(), false) : false;
    const provider = managed && dnsKey ? keptProvider(managed) : null;
    const caa = managed ? safe(() => managed.caaRecords(), [] as CaaRecord[]) : [];
    const owner = p ? p.owner || !p.tried : !this.broken;
    const url = remoteOrigin(cfg);
    const checks: RemoteCheck[] = [];
    if (mode === 'vps-ssh') {
      checks.push(tunnel, p?.owner ? dnsCheck(cfg.domain, this.dns, provider, cfg.manual_dns) : idleCheck('dns'));
      checks.push(certCheck(cert, provider, new Date(this.now()), cfg.manual_dns));
      if (!cfg.acme_url) checks.push(p?.owner ? caaCheck(this.caa, caa, provider) : idleCheck('caa'));
    } else if (mode === 'byo-tls') {
      checks.push(cert.state === 'valid' ? certCheck(cert, null, new Date(this.now())) :
        { kind: 'cert', state: 'fail', text: cert.problem ?? 'Сертификат не прочитан', hint: 'Проверь файлы PEM на ПК' });
    }
    checks.push(pathCheck({ url, listen: cfg.listen, broken: this.broken, owner, ready: this.pathReady(tunnel), pending: this.pending.has('path'), result: this.path }));
    const byHand = p?.owner && !cfg.acme_url && caaByHand(this.caa) ? caa : [];
    return { configured: true, mode, url, domain: cfg.domain, zone: cfg.zone || null, checks, dns_key: dnsKey, dns_provider: provider,
      manual_dns: !!cfg.manual_dns, dns_challenge: managed?.dnsChallenge?.() ?? null, cert, caa: byHand, devices, pairing };
  }

  private tunnel(): RemoteCheck {
    return tunnelCheck(readTunnelStateFile(remotePath('tunnelState', this.env)), this.alive);
  }

  /** The self-test makes sense: the channel works, the domain points to the VPS, a certificate is served. */
  private pathReady(tunnel: RemoteCheck): boolean {
    const p = this.parts;
    if (!p?.owner) return false;
    if (!p.managed) return p.cfg.mode === 'reverse-proxy' || p.gate.hasTls();
    if (!p.gate.hasTls() || tunnel.state !== 'ok') return false;
    if (!this.dns || 'error' in this.dns || this.dns.state !== 'ok') return false;
    const info = safe(() => p.cert.info(), NO_CERT);
    return info.state === 'valid' || info.state === 'renewing';
  }

  private emitChange(): void {
    if (this.changeTimer || this.stopped) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (!this.stopped) this.emit('change');
    }, 30);
    this.changeTimer.unref?.();
  }

  private watchTunnel(): void {
    if (this.parts && !this.parts.managed) return;
    const t = this.tunnel();
    const key = JSON.stringify(t);
    if (key === this.lastTunnel) return;
    const wasUp = this.lastTunnel !== '' && (JSON.parse(this.lastTunnel) as RemoteCheck).state === 'ok';
    this.lastTunnel = key;
    if (t.state !== 'ok') this.path = null;
    else if (!wasUp) this.soon(this.settleMs);
    this.emitChange();
  }

  /** Every check in `ms` (once, however often asked meanwhile). */
  private soon(ms: number): void {
    if (this.soonTimer || this.stopped) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.runChecks();
    }, ms);
    this.soonTimer.unref?.();
  }

  /** The domain and CAA (together), then the whole way when it makes sense. One run at a time; a second ask joins it. */
  private runChecks(): Promise<void> {
    if (this.checking) return this.checking;
    const p = this.parts;
    const gen = this.gen;
    if (!p?.owner || this.stopped) return Promise.resolve();
    const job = (async () => {
      const manager = p.managed;
      if (manager) {
        this.pending.add('dns');
        this.pending.add('caa');
        this.emitChange();
        const [dns, caa] = await Promise.all([settle(() => manager.verifyDns(), CHECK_TIMEOUT_MS), settle(() => manager.verifyCaa(), CHECK_TIMEOUT_MS)]);
        if (gen !== this.gen) return;
        this.dns = 'value' in dns ? dns.value : { error: 'error' in dns ? dns.error : 'нет ответа' };
        this.caa = 'value' in caa ? caa.value : 'unknown';
        this.pending.delete('dns');
        this.pending.delete('caa');
      } else if (p.cert instanceof ExternalCertificate && p.cfg.mode === 'byo-tls') p.cert.reload();
      if (!this.pathReady(this.tunnel())) {
        this.path = null;
        this.emitChange();
        return;
      }
      this.pending.add('path');
      this.emitChange();
      const n = crypto.randomBytes(12).toString('base64url');
      const was = this.path;
      const via = this.udp?.selfCheckPort() ?? null;
      const r = await this.ping(new URL(remoteOrigin(p.cfg)).host, n, PING_TIMEOUT_MS, via !== null ? { host: '127.0.0.1', port: via } : undefined)
        .then((x): PathResult => (x.ok || via === null ? x : { ok: false, reason: `через канал по UDP: ${x.reason}` }))
        .catch((e: Error): PathResult => ({ ok: false, reason: oneLine(e.message) || 'неизвестная ошибка' }));
      if (gen !== this.gen) return;
      this.path = r;
      this.pending.delete('path');
      if (!r.ok && (!was || was.ok || was.reason !== r.reason)) this.log(`вход снаружи не работает: ${r.reason}`);
      if (r.ok && was && !was.ok) this.log('вход снаружи снова работает');
      this.emitChange();
    })().finally(() => {
      if (this.checking === job) this.checking = null;
      if (gen === this.gen) this.pending.clear();
    });
    this.checking = job;
    return job;
  }

  // ---------- routes of the PC board -------------------------------------------------------------

  /** The parts of the process that holds the port; otherwise 409 with what to do. */
  private owned(what: string): Parts {
    const cfg = this.cfg;
    if (!cfg) throw new HttpError(409, { error: `${what}: доступ с других устройств не настроен → выбери способ входа на ПК (qed serve --help)` });
    const p = this.parts;
    if (this.broken || !p) throw new HttpError(409, { error: `${what}: вход с других устройств не запущен${this.broken ? ` (${this.broken})` : ''} → перезапусти QED` });
    if (!p.owner) throw new HttpError(409, { error: `${what}: порт ${cfg.listen} занят другой программой → закрой её (или второй сервер QED) и перезапусти QED` });
    return p;
  }

  private manageCert(what: string, key = false): CertPart {
    const p = this.owned(what);
    if (!p.managed || (key && p.cfg.manual_dns)) throw new HttpError(409, { error: 'этот способ доступа не использует ключ регистратора' });
    return p.managed;
  }

  /** PUT /api/remote/dns-key: CertManager checks the key at its registrar, keeps it, starts the setup. */
  async setDnsKey(key: string, provider: DnsProviderId): Promise<RemoteStatus> {
    const label = DNS_PROVIDER_LABEL[provider];
    const cert = this.manageCert(`ключ ${label} не сохранён`, true);
    const job = Promise.resolve().then(() => cert.setDnsKey(key, provider));
    const r = await settle(() => job, DNS_KEY_WAIT_MS);
    if ('timeout' in r) job.catch((e: Error) => this.log(`ключ ${label}: ${scrub(e.message, key)}`));
    else if ('error' in r) throw new HttpError(400, { error: scrub(r.error, key) || `ключ ${label} не принят` });
    this.emitChange();
    this.soon(this.settleMs);
    return this.status();
  }

  /** DELETE /api/remote/dns-key */
  forgetDnsKey(): RemoteStatus {
    const cert = this.manageCert('ключ регистратора не удалён', true);
    const had = safe(() => cert.hasDnsKey(), false) ? keptProvider(cert) : null;
    try {
      cert.forgetDnsKey();
    } catch {
      throw new HttpError(500, { error: 'ключ регистратора не удалён → проверь права на файлы в папке настроек удалённого доступа и повтори удаление' });
    }
    if (had) this.log(`ключ ${DNS_PROVIDER_LABEL[had]} удалён с ПК`);
    this.emitChange();
    return this.status();
  }

  /** POST /api/remote/cert: a certificate now; the issuing runs in the background (`cert.step` tells how it goes). */
  renewCert(): RemoteStatus {
    const cert = this.manageCert('сертификат не запрошен');
    if (!this.cfg?.manual_dns && !safe(() => cert.hasDnsKey(), false)) throw new HttpError(409, { error: `сертификат не запрошен: сначала сохрани ключ ${DNS_PROVIDERS.map((x) => DNS_PROVIDER_LABEL[x]).join(' или ')} — без него сертификат не получить` });
    void Promise.resolve()
      .then(() => cert.renewNow())
      .catch((e: Error) => this.log(`сертификат: ${oneLine(e.message)}`));
    this.emitChange();
    return this.status();
  }

  /** POST /api/remote/check: every check again now. */
  async checkNow(): Promise<RemoteStatus> {
    this.refreshConfig();
    await this.queue;
    this.watchTunnel();
    await settle(() => this.runChecks(), CHECK_NOW_WAIT_MS);
    return this.status();
  }

  /** POST /api/remote/pairing */
  startPairing(): RemoteStatus {
    const p = this.owned('привязка не включена');
    this.devices.startPairing(new URL(remoteOrigin(p.cfg)).host);
    return this.status();
  }

  /** DELETE /api/remote/pairing */
  cancelPairing(): RemoteStatus {
    this.devices.cancelPairing();
    return this.status();
  }

  /** POST /api/remote/pairing/decide */
  decide(request: string, approve: boolean): RemoteStatus {
    refusal(() => this.devices.decide(request, approve));
    return this.status();
  }

  permissions(id: string, body: unknown): RemoteStatus {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length ||
      Object.entries(body).some(([k, v]) => !['board', 'files', 'commands', 'settings'].includes(k) || typeof v !== 'boolean'))
      throw new HttpError(400, { error: 'права устройства задаются полями board, files, commands и settings со значением true или false' });
    refusal(() => this.devices.setPermissions(id, body as Partial<DevicePermissions>));
    return this.status();
  }

  /** DELETE /api/remote/devices/:id */
  revoke(id: string): RemoteStatus {
    refusal(() => this.devices.revoke(id, 'pc'));
    return this.status();
  }

  // ---------- the mini-agent (T-314) -------------------------------------------------------------

  /** POST /api/remote/devices/:id/agent (and /api/me/agent of the device itself): the one line of the install. */
  agentSetup(deviceId: string, body: unknown): AgentSetupResponse {
    const url = this.remoteUrl();
    if (!url) throw new HttpError(409, { error: 'доступ с других устройств не настроен → сначала настрой его: Настройки → Устройства' });
    // the line works only in the process that holds the devices' entrance: its token lives there
    this.owned('строка установки мини-агента не сделана');
    const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const os = b.os;
    if (typeof os !== 'string' || !AGENT_OSES.includes(os as AgentOs)) throw new HttpError(400, { error: `мини-агент есть для ${AGENT_OSES.map(agentOsLabel).join(' и ')} → выбери систему` });
    const r = refusal(() => this.devices.issueAgentInstall(deviceId, os as AgentOs));
    return { os: os as AgentOs, command: installCommand(os as AgentOs, `${url}/api/agent/install?t=${r.token}`), expires_at: new Date(r.until).toISOString() };
  }

  /** DELETE /api/remote/devices/:id/agent: the agent is told at once and removes itself from the device. */
  agentRemove(deviceId: string): RemoteStatus {
    refusal(() => this.devices.removeAgent(deviceId));
    return this.status();
  }

  /** POST /api/remote/devices/:id/agent/check — «Проверить связь». */
  async agentCheck(deviceId: string): Promise<AgentCheckResponse> {
    const device = this.devices.get(deviceId);
    if (!device) throw new HttpError(404, { error: 'устройство не найдено — возможно, его уже отвязали' });
    return this.agents.check(device);
  }

  /** The devices with their agents, for `qed device list` and the choice of a device. */
  agentDevices(): DeviceInfo[] {
    return this.devices.list();
  }

  /**
   * POST /api/device-jobs (`qed device put|run|check`): a job for a device's agent. `to` — the device's id (the CLI
   * resolved names; `here` — `hereId`, the device the session's last message came from).
   */
  submitJob(body: unknown, here: { device: string | null } | null): DeviceJobStatus {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Partial<Record<keyof DeviceJobRequest, unknown>>) : {};
    const to = typeof b.to === 'string' ? b.to.trim() : '';
    if (!to) throw new HttpError(400, { error: 'не указано устройство (to)' });
    let id = to;
    if (to === 'here') {
      if (!here) throw new HttpError(409, { error: 'откуда пришло сообщение, доска не знает → назови устройство: qed device list (флаг --to)' });
      if (here.device === null) throw new HttpError(409, { error: 'сообщение пришло с этого ПК → сделай это здесь сам, без qed device', code: 'refused' });
      id = here.device;
    }
    const device = this.devices.get(id);
    if (!device) throw new HttpError(404, { error: 'устройство не найдено — возможно, его отвязали → qed device list' });
    const kind = b.kind;
    let spec: JobSpec;
    if (kind === 'ping') spec = { kind: 'ping', confirm: null };
    else if (kind === 'put') spec = this.putSpec(b);
    else if (kind === 'run') spec = this.runSpec(b);
    else throw new HttpError(400, { error: 'вид задания: put, run или ping' });
    return refusal(() => this.agents.submit(device, spec));
  }

  private putSpec(b: Partial<Record<keyof DeviceJobRequest, unknown>>): JobSpec {
    const place = parsePlace(typeof b.dest === 'string' ? b.dest : undefined, 'desktop');
    if (typeof place === 'string') throw new HttpError(400, { error: `куда класть: ${place}` });
    if (!Array.isArray(b.files) || !b.files.length) throw new HttpError(400, { error: 'не указаны файлы' });
    if (b.files.length > DEVICE_JOB_FILES_MAX) throw new HttpError(400, { error: `файлов больше ${DEVICE_JOB_FILES_MAX} → сложи их в архив` });
    const files: NonNullable<JobSpec['files']> = [];
    const seen = new Set<string>();
    for (const f of b.files as unknown[]) {
      const o = f && typeof f === 'object' ? (f as Record<string, unknown>) : {};
      const src = typeof o.src === 'string' ? o.src : '';
      const dest = typeof o.dest === 'string' ? o.dest.replace(/\\/g, '/') : '';
      if (!src || !path.isAbsolute(src)) throw new HttpError(400, { error: `путь файла на ПК не полный: ${src || '(пусто)'}` });
      if (!validRelPath(dest)) throw new HttpError(400, { error: `имя файла на устройстве не годится: ${dest || '(пусто)'}` });
      const key = dest.toLowerCase();
      if (seen.has(key)) throw new HttpError(400, { error: `два файла с одним именем: ${dest}` });
      seen.add(key);
      let st: fs.Stats;
      try {
        st = fs.statSync(src);
      } catch {
        throw new HttpError(404, { error: `файла нет на ПК: ${src}` });
      }
      if (!st.isFile()) throw new HttpError(400, { error: `это не файл: ${src}` });
      files.push({ src, dest, size: st.size });
    }
    const replace = b.replace === true;
    return { kind: 'put', place, files, replace, confirm: b.confirm === true ? `QED хочет положить на это устройство в «${placeLabel(place)}»: ${files.length} ${plural(files.length, ['файл', 'файла', 'файлов'])}.` : null }; // «Разрешить?» — the agent's, once after the files it would replace
  }

  private runSpec(b: Partial<Record<keyof DeviceJobRequest, unknown>>): JobSpec {
    const command = typeof b.command === 'string' ? b.command : '';
    if (!command.trim()) throw new HttpError(400, { error: 'команда пуста' });
    if (Buffer.byteLength(command) > DEVICE_JOB_COMMAND_MAX) throw new HttpError(400, { error: 'команда длиннее 64 КБ → положи скрипт файлом (qed device put) и запусти его' });
    const place = parsePlace(typeof b.cwd === 'string' ? b.cwd : undefined, 'home');
    if (typeof place === 'string') throw new HttpError(400, { error: `папка команды: ${place}` });
    const t = b.timeout_s;
    const timeoutS = typeof t === 'number' && Number.isFinite(t) ? Math.max(1, Math.min(AGENT_RUN_MAX_S, Math.round(t))) : AGENT_RUN_DEFAULT_S;
    const reason = dangerReason(command);
    const confirm = reason || b.confirm === true ? runConfirmText(command, reason) : null;
    return { kind: 'run', place, command, timeoutS, confirm };
  }

  /** GET /api/device-jobs/:id?wait=1 — the job's state, or once it ends (at most DEVICE_JOB_WAIT_MS). */
  jobStatus(id: string, wait: boolean): Promise<DeviceJobStatus> {
    return this.agents.wait(id, wait ? DEVICE_JOB_WAIT_MS : 0).catch((e: unknown) => {
      if (e instanceof Refusal) throw new HttpError(e.status, { error: e.message });
      throw e;
    });
  }

  /**
   * POST /api/notify (T-201, `qed notify`): a message the user requested, to every paired device with
   * notifications on — looking at its board or not (`pushToAll`). Kept 6 h by the push service for a phone offline; a
   * topic of its own: one message never replaces another. The body is cut to PUSH_BODY_MAX here, as every push's;
   * the answer carries it as sent. Refusals — 409 with what to do; no device took it — 502.
   */
  async message(payload: PushPayload): Promise<{ sent: number; devices: number; body: string; cut: boolean }> {
    const p = this.owned('сообщение на телефон');
    if (!this.devices.pushTargets().length)
      throw new HttpError(409, {
        error: 'ни на одном устройстве не включены уведомления → на телефоне: Настройки → Это устройство → «Включить» (привязать телефон — на ПК: Настройки → Устройства)',
      });
    const { pushToAll, pushTopic, PUSH_BODY_MAX, PUSH_TTL_S } = await import('./notifier.js');
    const body = shorten(payload.body, PUSH_BODY_MAX);
    const tally = await pushToAll({ targets: this.devices, push: p.push, log: this.log }, { ...payload, body }, { ttl: PUSH_TTL_S, topic: pushTopic(payload.tag), urgency: 'high' });
    if (!tally.ok)
      throw new HttpError(502, {
        error: `сообщение не дошло ни до одного устройства (${tally.total}): служба уведомлений его не приняла — причина в журнале сервера ~/.qed/server.log`,
      });
    return { sent: tally.ok, devices: tally.total, body, cut: body !== oneLine(payload.body) };
  }

  // ---------- the device listener's side ---------------------------------------------------------

  private deviceHttp(cfg: RemoteHttps): DeviceHttp {
    const origin = remoteOrigin(cfg);
    return {
      origin,
      hostAllowed: (host) => hostIs(host, new URL(remoteOrigin(cfg)).host),
      authenticate: (cookie) => this.devices.authenticate(cookie),
      canSettings: (auth: DeviceAuth) => this.devices.canSettings(auth.id),
      issueFileTicket: (auth: DeviceAuth, session: string, filePath: string, item?: string) => refusal(() => this.devices.issueFileTicket(auth.id, session, filePath, item)),
      authenticateFileTicket: (ticket: string | null, session: string, filePath: string, item?: string) => this.devices.authenticateFileTicket(ticket, session, filePath, item),
      me: (auth: DeviceAuth) => {
        const device = this.devices.get(auth.id);
        if (!device) throw new HttpError(401, { error: UNPAIRED_ERROR, code: 'unpaired' });
        return { body: { where: 'device', device, remote_url: origin } satisfies MeResponse, setCookie: this.devices.refreshCookie(auth) };
      },
      unpair: (auth: DeviceAuth) => {
        refusal(() => this.devices.revoke(auth.id, 'device'));
        return clearCookieHeader();
      },
      claim: (body: unknown) => {
        const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        // a request of another shape compares no code and costs no attempt
        if (typeof b.code !== 'string' || b.code.length > 64 || (b.name !== undefined && typeof b.name !== 'string'))
          throw new HttpError(400, { error: 'привязка: нужны code (код с экрана ПК) и name (название устройства) строками' });
        return refusal(() => this.devices.claim(b.code, b.name));
      },
      pairStatus: (request) => {
        if (!request) throw new HttpError(400, { error: 'не указана заявка (параметр request)' });
        const r = this.devices.pairStatus(request);
        const body: PairStatusResponse = r.device ? { state: r.state, device: r.device } : { state: r.state };
        return { body, setCookie: r.setCookie ?? null };
      },
      pushKey: () => {
        const p = this.parts;
        if (!p) throw new HttpError(503, { error: 'уведомления сейчас недоступны → попробуй позже' });
        return { public_key: p.push.publicKey() };
      },
      setPush: (auth: DeviceAuth, sub: unknown) => {
        if (sub === null) {
          refusal(() => this.devices.setPush(auth.id, null));
          return;
        }
        // what push.ts could not encrypt for (its words), then where this server must never post to
        const problem = this.subscriptionProblem?.(sub) ?? null;
        if (problem) throw new HttpError(400, { error: problem });
        const parsed = parsePushSubscription(sub);
        if (typeof parsed === 'string') throw new HttpError(400, { error: parsed });
        // the key the browser subscribed with (GET /api/push a moment ago): a later vapid.json makes it undeliverable
        const key = this.parts ? safe(() => this.parts!.push.publicKey(), null) : null;
        refusal(() => this.devices.setPush(auth.id, parsed, key));
      },
      meAgentSetup: (auth: DeviceAuth, body: unknown) => this.agentSetup(auth.id, body),
      meAgentCheck: (auth: DeviceAuth) => this.agentCheck(auth.id),
      meAgentRemove: (auth: DeviceAuth) => {
        refusal(() => this.devices.removeAgent(auth.id, 'device'));
      },
      agent: {
        install: (token) => {
          let r: ReturnType<DeviceRegistry['takeAgentInstall']>;
          try {
            r = this.devices.takeAgentInstall(token);
          } catch (e) {
            // the key not written: the install says why on the device, the line stays good
            if (e instanceof Refusal) return { error: e.message };
            throw e;
          }
          if (!r) return null;
          this.log(`мини-агент «${r.device.name}»: строка установки использована (${agentOsLabel(r.os)})`);
          return { os: r.os, script: installScript(this.scripts, r.os, origin, r.key) };
        },
        authenticate: (authorization) => {
          const id = this.devices.authenticateAgent(authorization);
          if (id) return id;
          if (!this.devices.healthy()) return 'busy';
          // a key of an older install of a device whose agent is still there: replaced, not revoked
          const m = typeof authorization === 'string' ? /^Bearer\s+([^.\s]+)\./i.exec(authorization.trim()) : null;
          return m && this.devices.get(m[1])?.agent ? 'replaced' : 'revoked';
        },
        poll: (device, authorization, hello, answer) => this.agents.poll(device, authorization, hello, answer),
        script: (os) => (os === 'macos' || os === 'windows' ? this.scripts.agent(os) : null),
        fileOf: (device, job, n) => refusal(() => this.agents.fileOf(device, job, n)),
        transfer: (device, jobId, abort) => this.agents.transfer(device, jobId, abort),
        alive: (device, job) => this.agents.alive(device, job),
        result: (device, job, body) => refusal(() => this.agents.result(device, job, body)),
      },
    };
  }

  private deviceWs(cfg: RemoteHttps): WsDeviceGate {
    return {
      origin: remoteOrigin(cfg),
      hostAllowed: (host) => hostIs(host, new URL(remoteOrigin(cfg)).host),
      authenticate: (cookie) => this.devices.authenticate(cookie),
      paired: (id) => this.devices.has(id),
      deviceInfo: (id) => this.devices.get(id),
      connected: (id, conn) => this.devices.connected(id, conn),
      disconnected: (id, conn) => this.devices.disconnected(id, conn),
      presence: (id, conn, visible) => this.devices.presence(id, conn, visible),
      onUpdated: (listener) => {
        this.devices.on('device-updated', listener);
        return () => {
          this.devices.off('device-updated', listener);
        };
      },
      onRevoked: (listener) => {
        this.devices.on('revoked', listener);
        this.devices.on('board-closed', listener);
        return () => {
          this.devices.off('revoked', listener);
          this.devices.off('board-closed', listener);
        };
      },
    };
  }
}

// ---------- helpers ----------------------------------------------------------------------------

const defaultCert: NonNullable<RemoteServiceOptions['cert']> = async (cfg, o) => {
  const { CertManager } = await import('./cert.js');
  return new CertManager(cfg, { env: o.env, log: o.log });
};

const defaultPush: NonNullable<RemoteServiceOptions['push']> = async (o) => {
  const { PushService } = await import('./push.js');
  return new PushService(o);
};

const defaultNotifier: NonNullable<RemoteServiceOptions['notifier']> = async (o) => {
  const { startPushNotifier } = await import('./notifier.js');
  return startPushNotifier(o);
};

/** The VPS's SSH port of remote.json (`port`); 22 when not set. */
export function vpsSshPort(env: NodeJS.ProcessEnv = process.env): number {
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(remotePath('setup', env), 'utf8'))) as { port?: unknown };
    return typeof raw.port === 'number' && raw.port > 0 && raw.port < 65536 ? raw.port : 22;
  } catch {
    return 22;
  }
}

/** Only the configured authority. A default HTTPS port may be explicitly present. */
export function hostIs(host: string | undefined, authority: string): boolean {
  const name = host?.toLowerCase();
  return name === authority || (!new URL(`https://${authority}`).port && name === authority + ':443');
}

function sameCfg(a: RemoteHttps | null, b: RemoteHttps | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A refusal of the registry → the answer a person reads. */
function refusal<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Refusal) throw new HttpError(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) });
    throw e;
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function keptProvider(cert: CertPart): DnsProviderId | null {
  const p = cert.dnsProvider ? safe(() => cert.dnsProvider!(), null) : null;
  return p && (DNS_PROVIDERS as readonly string[]).includes(p) ? p : null;
}

/** A promise with a ceiling; never rejects. */
async function settle<T>(fn: () => Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(fn)
        .then((value): Settled<T> => ({ value })),
      new Promise<Settled<T>>((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), ms);
        timer.unref?.();
      }),
    ]);
  } catch (e) {
    return { error: oneLine((e as Error)?.message ?? String(e)) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A text for a person never carries the key, whatever the error says. */
function scrub(text: string, secret: string): string {
  return oneLine(secret ? text.split(secret).join('…') : text);
}

function every(ms: number, fn: () => void): NodeJS.Timeout {
  const t = setInterval(fn, ms);
  t.unref?.();
  return t;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
