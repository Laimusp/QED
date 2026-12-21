/**
 * The certificate of the domain other devices open (T-034): Let's Encrypt through DNS-01 at the registrar of the zone —
 * NameSilo or Cloudflare (T-186, `DnsApi` of dns.ts) — issued and renewed on the PC: the certificate key and the
 * registrar's key never leave it.
 *
 * Files (~/.qed/remote, `remotePath`): dns.json {provider, key} — the registrar and its API key (before T-186 the key
 * of NameSilo alone lay in namesilo.json {key}: read as NameSilo while dns.json is absent, removed by the next save);
 * acme.json — the Let's Encrypt account {directory, url, keyPem} and what the manager keeps between starts (the server
 * the certificate came from, the one CAA try, the planned retry); tls/cert.pem + tls/key.pem — the chain and its key.
 * Secrets are written atomically with mode 0600; a file that does not parse is moved aside (`<name>.bad-<time>`) and
 * never silently overwritten.
 *
 * Setup checks the address before saving a key and before every order. A free name gets its first A record
 * only after certificate issuance and a fresh conflict check. Existing addresses stay untouched. One try to
 * add the CAA records through the API — only once a certificate exists, so that a record the registrar might store wrong
 * cannot block the first issue. Renewal is due at notBefore + 2/3 of the lifetime, checked at start and every 12 h; a
 * failed attempt is retried in 1 h, 3 h, 12 h, then once a day, never sooner than the Retry-After Let's Encrypt gave;
 * the plan survives a restart. One issuing at a time: in this process (two renewNow → one run) and across processes on
 * the same QED_HOME (acme.lock). Every line for a person names the registrar by its label, never NameSilo as such.
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DNS_PROVIDERS, type CaaRecord, type CertInfo, type CertState, type DnsProviderId } from '../../shared/api.js';
import { DNS_PROVIDER_LABEL, DNS_PUBLISH_TIME } from '../../shared/labels.js';
import { hostInZone, remotePath, type RemoteHttps } from '../../shared/remote.js';
import { createFileExclusive, writeFileAtomic } from '../../shared/store.js';
import {
  ACME_STEP,
  AcmeError,
  LE_DIRECTORY,
  ensureAccount,
  issueCertificate,
  loadP256Key,
  sleep as defaultSleep,
  type IssuedCertificate,
  type Sleep,
} from './acme.js';
import { CLOUDFLARE, CloudflareApi } from './cloudflare.js';
import { DnsApiError, DnsChallenge, manualChallenge, PUBLIC_DNS_SERVERS, type DnsApi, type DnsRecord, type DnsProviderInfo, type NsLookup } from './dns.js';
import { NAMESILO, NameSiloApi, isNameSiloKey } from './namesilo.js';

/** Checks for a due renewal this often (and at start). */
export const CHECK_EVERY_MS = 12 * 3600_000;
/** A failed attempt is retried after these pauses; past the list — the last one again. */
export const RETRY_DELAYS_MS = [3600_000, 3 * 3600_000, 12 * 3600_000, 24 * 3600_000];
/** Another QED process holds the issuing: look again after this. */
export const LOCK_RECHECK_MS = 15 * 60_000;
/** A lock older than this is a leftover whatever its process. */
export const LOCK_STALE_MS = 2 * 3600_000;
export const DNS_PROVIDER_INFO: Record<DnsProviderId, DnsProviderInfo> = { namesilo: NAMESILO, cloudflare: CLOUDFLARE };

export function isDnsProvider(v: unknown): v is DnsProviderId {
  return typeof v === 'string' && (DNS_PROVIDERS as readonly string[]).includes(v);
}

/** The records of the zone at `provider` with `key`. */
export function makeDnsApi(provider: DnsProviderId, key: string, fetchFn?: typeof fetch): DnsApi {
  if (provider === 'cloudflare') return new CloudflareApi({ key, fetch: fetchFn });
  if (provider === 'namesilo') return new NameSiloApi({ key, fetch: fetchFn });
  throw new Error('выбери регистратора домена');
}

/** «NameSilo или Cloudflare» — while no key says which. */
export const ANY_PROVIDER = DNS_PROVIDERS.map((p) => DNS_PROVIDER_LABEL[p]).join(' или ');

/** The steps of a run that are the registrar's: «проверяю адрес в Cloudflare», «жду, пока NameSilo опубликует запись — до 15 мин». */
export function stepARecord(p: DnsProviderInfo): string {
  return `проверяю адрес в ${p.label}`;
}
export function stepDnsWait(p: DnsProviderInfo): string {
  return `жду, пока ${p.label} опубликует запись — ${DNS_PUBLISH_TIME[p.id]}`;
}

/** A CAA record as node:dns gives it: the tag is the key (`issue`, `issuewild`, `iodef`…). */
export interface CaaAnswer {
  critical: number;
  [tag: string]: string | number | undefined;
}

/** DNS through public resolvers (each asked on its own) and the system one. */
export interface PublicDns {
  /** [] — the server answered without such records; throws — no answer */
  resolve4(server: string, host: string): Promise<string[]>;
  resolve6(server: string, host: string): Promise<string[]>;
  resolveCaa(server: string, host: string): Promise<CaaAnswer[]>;
  /** a host name → IPv4 through the system resolver */
  lookup4(host: string): Promise<string>;
}

const NO_DATA = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENONAME']);

async function orEmpty<T>(p: Promise<T[]>): Promise<T[]> {
  try {
    return await p;
  } catch (e) {
    if (NO_DATA.has(String((e as { code?: unknown }).code))) return [];
    throw e;
  }
}

export function systemPublicDns(o: { timeoutMs?: number } = {}): PublicDns {
  const timeout = Math.max(500, Math.floor((o.timeoutMs ?? 5000) / 2));
  const at = (server: string): dns.promises.Resolver => {
    const r = new dns.promises.Resolver({ timeout, tries: 2 });
    r.setServers([server]);
    return r;
  };
  return {
    resolve4: (server, host) => orEmpty(at(server).resolve4(host)),
    resolve6: (server, host) => orEmpty(at(server).resolve6(host)),
    resolveCaa: (server, host) => orEmpty(at(server).resolveCaa(host)) as Promise<CaaAnswer[]>,
    lookup4: async (host) => (await dns.promises.lookup(host, { family: 4 })).address,
  };
}

/** CAA tags Let's Encrypt understands; a critical record (flag 128) with any other tag forbids every issue (RFC 8659 §4.1). */
const CAA_KNOWN_TAGS = new Set(['issue', 'issuewild', 'iodef', 'issuemail', 'issuevmc']);

/**
 * The CAA verdict: every `issue` ours — letsencrypt.org, only dns-01, and `accounturi` either absent or our account —
 * and `issuewild` ';'. Without accounturi is the record NameSilo can hold (its value may not carry a `:`, see
 * `caaRecords`); dns-01 alone already keeps a broken-into VPS out: it cannot answer DNS without the PC's registrar key.
 */
export function judgeCaa(records: CaaAnswer[], accountUrl: string): 'ok' | 'missing' | 'wrong' {
  const issue = records.filter((r) => typeof r.issue === 'string').map((r) => String(r.issue));
  const wild = records.filter((r) => typeof r.issuewild === 'string').map((r) => String(r.issuewild));
  // node:dns puts `critical`, the tag as a key and (Node 24) `type: 'CAA'` into each record
  const blocking = records.some(
    (r) => (Number(r.critical) & 128) !== 0 && Object.keys(r).some((k) => k !== 'critical' && k !== 'type' && !CAA_KNOWN_TAGS.has(k.toLowerCase())),
  );
  if (blocking) return 'wrong';
  if (!issue.length && !wild.length) return 'missing';
  const ours = (v: string): boolean => {
    const [issuer, ...params] = v.split(';').map((s) => s.trim());
    if (issuer.toLowerCase() !== 'letsencrypt.org') return false;
    const kv = new Map<string, string>();
    for (const p of params) {
      const eq = p.indexOf('=');
      if (eq > 0) kv.set(p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim());
    }
    const methods = (kv.get('validationmethods') ?? '').split(',').map((m) => m.trim()).filter(Boolean);
    const account = kv.get('accounturi');
    return (account === undefined || account === accountUrl) && methods.length === 1 && methods[0] === 'dns-01';
  };
  const ok = issue.length > 0 && issue.every(ours) && wild.length > 0 && wild.every((v) => v.trim() === ';');
  return ok ? 'ok' : 'wrong';
}

/** CAs whose CAA records Cloudflare adds to a zone with Universal SSL (developers.cloudflare.com/ssl/edge-certificates/caa-records). */
const CLOUDFLARE_CAS = new Set(['pki.goog', 'letsencrypt.org', 'ssl.com', 'sectigo.com', 'digicert.com', 'comodoca.com']);

/**
 * Our `issue` record stands next to `issue` records of Cloudflare's CAs without our restriction: Cloudflare added its
 * own (Universal SSL adds them as soon as the zone has any CAA record, and its dashboard does not show them). A
 * person's own record of such a CA reads the same — its line names both causes.
 */
export function cloudflareAddedCaa(records: CaaAnswer[]): boolean {
  const issue = records.filter((r) => typeof r.issue === 'string').map((r) => String(r.issue));
  const issuer = (v: string): string => v.split(';')[0].trim().toLowerCase();
  const ours = issue.some((v) => issuer(v) === 'letsencrypt.org' && /validationmethods\s*=\s*dns-01\s*(;|$)/i.test(v));
  return ours && issue.some((v) => CLOUDFLARE_CAS.has(issuer(v)) && !/validationmethods/i.test(v));
}

/** When the renewal of a certificate is due: notBefore + 2/3 of its lifetime. */
export function renewDue(notBefore: Date, notAfter: Date): Date {
  return new Date(notBefore.getTime() + ((notAfter.getTime() - notBefore.getTime()) * 2) / 3);
}

/** «23.10.2026 14:05» in local time. */
export function fmtTime(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface Current {
  certPem: string;
  keyPem: string;
  notBefore: Date;
  notAfter: Date;
}

/** acme.json. */
interface AcmeFile {
  version: 1;
  /** the ACME directory the account belongs to */
  directory?: string;
  url?: string;
  keyPem?: string;
  /** the directory the certificate in tls/ came from: another one (staging → production) → a new certificate */
  cert_directory?: string;
  /**
   * the one try to add CAA through the API for this account at this registrar (no `provider` — NameSilo, before T-186):
   * 'api' — added at `at`, 'manual' — the person adds them
   */
  caa?: { account: string; via: 'api' | 'manual'; provider?: DnsProviderId; at?: string };
  /** the next attempt after a failure */
  retry?: { at: string; failures: number; problem: string };
}

/** A Russian line the manager raises itself (shown as is). */
class CertProblem extends Error {}

class LockBusy extends Error {
  constructor(readonly pid: number) {
    super('lock busy');
  }
}

function writeSecret(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stamp(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

export interface CertManagerOptions {
  env?: NodeJS.ProcessEnv;
  log: (l: string) => void;
  fetch?: typeof fetch;
  now?: () => Date;
  /** the ACME directory; default env QED_ACME_DIRECTORY, else Let's Encrypt production */
  directory?: string;
  /** tests: DNS without the network and the waits of the publication check */
  dns?: {
    /** the zone's name servers asked directly (the publication of the TXT record) */
    lookup?: NsLookup;
    /** public resolvers (verifyDns, verifyCaa) and the system one (the VPS by name) */
    pub?: PublicDns;
    pollMs?: number;
    maxWaitMs?: number;
    settleMs?: number;
  };
  /** tests: instant waits */
  sleep?: Sleep;
}

export class CertManager extends EventEmitter {
  readonly directory: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (l: string) => void;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly pub: PublicDns;
  private readonly sleepFn: Sleep;
  private challenge: { name: string; value: string } | null = null;
  private current: Current | null = null;
  private certStamp = '';
  private dnsKey: { provider: DnsProviderId; key: string } | null = null;
  private acme: AcmeFile | null = null;
  private step: string | null = null;
  private problem: string | null = null;
  private retry: { at: Date; failures: number } | null = null;
  private lockWaitUntil = 0;
  private running: Promise<void> | null = null;
  private runForce = false;
  /** the run in progress issues a certificate (decided at its start); `issuing` — it is doing so right now */
  private runIssues = false;
  private issuing = false;
  private pendingRun: { force: boolean } | null = null;
  private ac: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  /** this process changed the A record: public resolvers may give the old answer until then */
  private aStaleUntil: number | null = null;
  /** bumped by every setDnsKey / forgetDnsKey: a check of a key that finishes after a later wish does not save it */
  private keyGen = 0;
  private vpsIp: string | null = null;
  private lastSnap = '';

  constructor(
    private readonly cfg: RemoteHttps,
    private readonly o: CertManagerOptions,
  ) {
    super();
    this.env = o.env ?? process.env;
    this.log = cfg.acme_url ? (line) => o.log(this.caText(line)) : o.log;
    this.fetchFn = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = o.now ?? (() => new Date());
    this.directory = cfg.acme_url || o.directory || this.env.QED_ACME_DIRECTORY || LE_DIRECTORY;
    this.pub = o.dns?.pub ?? systemPublicDns();
    this.sleepFn = o.sleep ?? defaultSleep;
    if (!cfg.manual_dns) this.loadDnsKey();
    this.loadAcme();
    this.loadCert();
    this.lastSnap = this.snapshot();
  }

  // ---------- files ------------------------------------------------------------------------------------------

  private file(name: 'acme' | 'dnsKey' | 'dns' | 'cert' | 'certKey'): string {
    return remotePath(name, this.env);
  }

  /** A file that does not parse goes aside so that nothing a person could still save is overwritten. */
  private moveAside(file: string): string {
    const d = this.now();
    const p = (n: number): string => String(n).padStart(2, '0');
    const aside = `${file}.bad-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      /* stays where it is; the next write replaces it */
    }
    return path.basename(aside);
  }

  private readText(file: string): string | null {
    try {
      return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`сертификат: ${path.basename(file)} не читается (${(e as NodeJS.ErrnoException).code ?? 'ошибка'})`);
      return null;
    }
  }

  /** ~/.qed/remote/dns.json {provider, key} — the registrar's key (T-186); namesilo.json (`file('dnsKey')`) before it. */
  private keyFile(): string {
    return this.file('dns');
  }

  /**
   * dns.json {provider, key}; while it is absent — namesilo.json {key} of the time before T-186, as NameSilo: the key
   * a person saved then keeps working with nothing to do. A broken dns.json does not fall back to namesilo.json — that
   * one may hold a key of a registrar the person has since left.
   */
  private loadDnsKey(): void {
    this.dnsKey = null;
    const file = this.keyFile();
    const raw = this.readText(file);
    if (raw !== null) {
      try {
        const j = JSON.parse(raw) as { provider?: unknown; key?: unknown } | null;
        const provider = j?.provider;
        const key = typeof j?.key === 'string' ? j.key.trim() : '';
        if (isDnsProvider(provider) && key && DNS_PROVIDER_INFO[provider].keyProblem(key) === null) {
          this.dnsKey = { provider, key };
          return;
        }
      } catch {
        /* below */
      }
      const aside = this.moveAside(file);
      this.log(`сертификат: файл ключа регистратора испорчен — отложен как ${aside}; сохрани ключ заново`);
      return;
    }
    const legacy = this.file('dnsKey');
    const old = this.readText(legacy);
    if (old === null) return;
    try {
      const key = (JSON.parse(old) as { key?: unknown } | null)?.key;
      if (typeof key === 'string' && isNameSiloKey(key.trim())) {
        this.dnsKey = { provider: 'namesilo', key: key.trim() };
        return;
      }
    } catch {
      /* below */
    }
    const aside = this.moveAside(legacy);
    this.log(`сертификат: файл ключа NameSilo испорчен — отложен как ${aside}; сохрани ключ заново`);
  }

  private loadAcme(): void {
    const file = this.file('acme');
    const raw = this.readText(file);
    this.acme = null;
    if (raw === null) return;
    let j: Record<string, unknown>;
    try {
      const v = JSON.parse(raw) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      j = v as Record<string, unknown>;
    } catch {
      const aside = this.moveAside(file);
      this.log(`сертификат: acme.json испорчен — отложен как ${aside}; будет новый аккаунт Let's Encrypt`);
      return;
    }
    const a: AcmeFile = { version: 1 };
    if (typeof j.directory === 'string' && typeof j.url === 'string' && typeof j.keyPem === 'string') {
      try {
        loadP256Key(j.keyPem);
        new URL(j.url);
        a.directory = j.directory;
        a.url = j.url;
        a.keyPem = j.keyPem;
      } catch {
        const aside = this.moveAside(file);
        this.log(`сертификат: ключ аккаунта в acme.json испорчен — отложен как ${aside}; будет новый аккаунт Let's Encrypt`);
        return;
      }
    }
    if (typeof j.cert_directory === 'string') a.cert_directory = j.cert_directory;
    const caa = j.caa as { account?: unknown; via?: unknown; provider?: unknown; at?: unknown } | undefined;
    if (caa && typeof caa.account === 'string' && (caa.via === 'api' || caa.via === 'manual')) {
      a.caa = { account: caa.account, via: caa.via };
      if (isDnsProvider(caa.provider)) a.caa.provider = caa.provider;
      // Only pre-T-186 account files had no registrar and recorded a NameSilo CAA attempt.
      else if (caa.provider === undefined && this.dnsKey?.provider === 'namesilo') a.caa.provider = this.dnsKey.provider;
      if (typeof caa.at === 'string' && Number.isFinite(Date.parse(caa.at))) a.caa.at = caa.at;
    }
    const r = j.retry as { at?: unknown; failures?: unknown; problem?: unknown } | undefined;
    const at = r && typeof r.at === 'string' ? new Date(r.at) : null;
    if (r && at && Number.isFinite(at.getTime()) && Number.isInteger(r.failures) && (r.failures as number) > 0) {
      a.retry = { at: at.toISOString(), failures: r.failures as number, problem: typeof r.problem === 'string' ? r.problem : '' };
      this.retry = { at, failures: r.failures as number };
      this.problem = a.retry.problem || null;
    }
    this.acme = a;
  }

  private saveAcme(): void {
    if (!this.acme) return;
    writeSecret(this.file('acme'), `${JSON.stringify(this.acme, null, 2)}\n`);
  }

  private patchAcme(p: Partial<AcmeFile>): void {
    this.acme = { ...(this.acme ?? { version: 1 }), ...p };
    for (const k of Object.keys(p) as Array<keyof AcmeFile>) if (p[k] === undefined) delete this.acme[k];
    try {
      this.saveAcme();
    } catch (e) {
      this.log(`сертификат: acme.json не записан (${(e as NodeJS.ErrnoException).code ?? 'ошибка'})`);
    }
  }

  private certFilesStamp(): string {
    return `${stamp(this.file('cert'))}|${stamp(this.file('certKey'))}`;
  }

  private loadCert(): void {
    this.certStamp = this.certFilesStamp();
    this.current = null;
    const certPem = this.readText(this.file('cert'));
    const keyPem = this.readText(this.file('certKey'));
    if (certPem === null || keyPem === null) return;
    let leaf: crypto.X509Certificate;
    let key: crypto.KeyObject;
    try {
      leaf = new crypto.X509Certificate(certPem);
      key = crypto.createPrivateKey(keyPem);
    } catch {
      this.log('сертификат: файлы в tls/ не читаются — получу новый');
      return;
    }
    if (!leaf.checkPrivateKey(key)) {
      this.log('сертификат: сертификат и ключ в tls/ не подходят друг к другу — получу новый');
      return;
    }
    if (!leaf.checkHost(this.cfg.domain)) {
      this.log(`сертификат: сертификат в tls/ выписан не на ${this.cfg.domain} — получу новый`);
      return;
    }
    const dates = leaf as unknown as { validFromDate?: Date; validToDate?: Date };
    const notBefore = dates.validFromDate ?? new Date(leaf.validFrom);
    const notAfter = dates.validToDate ?? new Date(leaf.validTo);
    if (!(notAfter.getTime() > notBefore.getTime())) {
      this.log('сертификат: у сертификата в tls/ странный срок — получу новый');
      return;
    }
    this.current = { certPem, keyPem, notBefore, notAfter };
  }

  /** Picks up a certificate another process or a person put into tls/. */
  private reloadIfChanged(): void {
    if (this.running) return;
    if (this.certFilesStamp() === this.certStamp) return;
    const prev = this.current;
    this.loadCert();
    if (this.current && this.current.certPem !== prev?.certPem) {
      this.log(`сертификат: взял из tls/ — действует до ${fmtTime(this.current.notAfter)}`);
    } else if (!this.current && prev) {
      // files broken or removed under a running server: the pair in memory keeps serving
      this.current = prev;
    }
  }

  private install(c: IssuedCertificate): void {
    // memory first: a disk that refuses the files must not cost the certificate already issued
    this.current = { certPem: c.certPem, keyPem: c.keyPem, notBefore: c.notBefore, notAfter: c.notAfter };
    try {
      writeSecret(this.file('certKey'), c.keyPem);
      writeFileAtomic(this.file('cert'), c.certPem);
    } catch (e) {
      this.log(`сертификат: получен, но не записан в tls/ (${(e as NodeJS.ErrnoException).code ?? 'ошибка'}) — после перезапуска сервера получу заново`);
    }
    // what is on disk now counts as seen: a half-written pair must not be re-read over the certificate in memory
    this.certStamp = this.certFilesStamp();
    this.issuing = false;
    this.patchAcme({ cert_directory: this.directory });
    this.log(`сертификат: новый, действует до ${fmtTime(c.notAfter)}; продление ${fmtTime(renewDue(c.notBefore, c.notAfter))}`);
    this.emitIfChanged();
  }

  // ---------- state --------------------------------------------------------------------------------------------

  private snapshot(): string {
    return `${JSON.stringify(this.info())}|${JSON.stringify(this.challenge)}|${this.current?.certPem ?? ''}`;
  }

  private emitIfChanged(): void {
    if (this.stopped) return;
    const snap = this.snapshot();
    if (snap === this.lastSnap) return;
    this.lastSnap = snap;
    try {
      this.emit('change');
    } catch (e) {
      // a listener's failure must not break the issuing in progress
      this.log(`сертификат: обработчик изменений упал — ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The built-in ACME client names the default CA in progress and error text. */
  private caText(text: string): string {
    return this.cfg.acme_url ? text.replaceAll("Let's Encrypt", 'ACME') : text;
  }

  private setStep(s: string | null): void {
    this.step = s === null ? null : this.caText(s);
    this.emitIfChanged();
  }

  private accountUrl(): string | null {
    const a = this.acme;
    return a?.url && a.keyPem && a.directory === this.directory ? a.url : null;
  }

  private needsIssue(): boolean {
    const cur = this.current;
    if (!cur) return true;
    if (this.now().getTime() >= renewDue(cur.notBefore, cur.notAfter).getTime()) return true;
    const from = this.acme?.cert_directory;
    return !!from && from !== this.directory;
  }

  info(): CertInfo {
    const now = this.now().getTime();
    const cur = this.current;
    const valid = !!cur && cur.notAfter.getTime() > now;
    let state: CertState;
    if (this.issuing) state = valid ? 'renewing' : 'issuing';
    else if (valid) state = 'valid';
    else if (cur) state = 'expired';
    else state = this.problem ? 'failed' : 'none';
    let renewAt: Date | null = null;
    if (this.dnsKey) {
      if (this.retry) renewAt = this.retry.at;
      else if (cur && !this.issuing) renewAt = renewDue(cur.notBefore, cur.notAfter);
    }
    return {
      state,
      not_after: cur ? cur.notAfter.toISOString() : null,
      renew_at: renewAt ? renewAt.toISOString() : null,
      step: this.step,
      problem: this.problem,
    };
  }

  tls(): { cert: string; key: string } | null {
    return this.current ? { cert: this.current.certPem, key: this.current.keyPem } : null;
  }

  hasDnsKey(): boolean {
    return this.dnsKey !== null;
  }

  /** Whose key is kept; null — none. */
  dnsProvider(): DnsProviderId | null {
    return this.dnsKey?.provider ?? null;
  }

  dnsChallenge() {
    return this.challenge;
  }

  caaRecords(): CaaRecord[] {
    if (this.cfg.acme_url) return [];
    const url = this.accountUrl();
    if (!url) return [];
    const host = hostInZone(this.cfg.domain, this.cfg.zone);
    return [
      // no accounturi: NameSilo splits a CAA value on ':' (API code 210 «CAA value must be in X:Y:Z format»), and the
      // account's address has one in `https://`; only-dns-01 is what keeps the VPS from getting a certificate. The same
      // records at Cloudflare: one form for every registrar, and a person who moves the zone keeps valid records
      { host, flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' },
      { host, flags: 0, tag: 'issuewild', value: ';' },
    ];
  }

  // ---------- the key ------------------------------------------------------------------------------------------

  /**
   * Checks the key at its registrar (it works and sees the zone), keeps it, starts the setup. Refusal — Error with a Russian line.
   */
  async setDnsKey(key: string, provider: DnsProviderId): Promise<void> {
    if (this.cfg.manual_dns) throw new Error('включена ручная настройка DNS');
    if (this.stopped) throw new Error('сервер останавливается');
    if (!isDnsProvider(provider)) throw new Error(`такого регистратора QED не знает → выбери ${ANY_PROVIDER}`);
    const info = DNS_PROVIDER_INFO[provider];
    const k = String(key ?? '').trim();
    const shape = info.keyProblem(k);
    if (shape) throw new Error(shape);
    const api = makeDnsApi(provider, k, this.fetchFn);
    const gen = ++this.keyGen;
    this.requireSubdomain();
    let records: DnsRecord[];
    try {
      records = await api.check(this.cfg.zone);
    } catch (e) {
      const why = e instanceof DnsApiError ? e : null;
      this.log(`сертификат: ключ ${info.label} не принят — ${why ? `${why.message}${why.detail ? ` (${why.detail})` : ''}` : 'ошибка'}`);
      throw new Error(why ? why.message : `ключ ${info.label} не проверен — попробуй ещё раз`);
    }
    const hasAddress = records.some((r) => r.host === this.cfg.domain && r.type === 'A');
    this.addressExists(records, hasAddress ? await this.vpsAddress() : null);
    // the key was removed (or another one saved) while the registrar was asked: that later wish stands
    if (gen !== this.keyGen || this.stopped) throw new Error(`ключ ${info.label} не сохранён: его удалили или заменили, пока шла проверка`);
    writeSecret(this.keyFile(), `${JSON.stringify({ provider, key: k })}\n`);
    // dns.json is the one place of the key now: the file of the time before T-186 goes
    this.removeLegacyKey();
    this.dnsKey = { provider, key: k };
    this.log(`сертификат: ключ ${info.label} проверен и сохранён`);
    this.clearRetry();
    this.kick(false, true);
    this.emitIfChanged();
  }

  private removeLegacyKey(): void {
    try {
      fs.rmSync(this.file('dnsKey'), { force: true });
    } catch (e) {
      this.log(`сертификат: старый файл ключа NameSilo не удалён (${(e as NodeJS.ErrnoException).code ?? 'ошибка'})`);
    }
  }

  forgetDnsKey(): void {
    this.keyGen++;
    const label = this.dnsKey ? DNS_PROVIDER_INFO[this.dnsKey.provider].label : null;
    // Remove the fallback first. If it is locked, deleting dns.json would reactivate it on restart.
    // The in-memory key and running renewal stay unchanged unless both files are gone.
    for (const file of [this.file('dnsKey'), this.keyFile()]) {
      try {
        fs.rmSync(file, { force: true });
      } catch (e) {
        this.log(`сертификат: не удалось удалить ${path.basename(file)} (${(e as NodeJS.ErrnoException).code ?? 'ошибка'})`);
        throw new Error('ключ регистратора не удалён → проверь права на файлы DNS и повтори удаление');
      }
    }
    this.dnsKey = null;
    this.pendingRun = null;
    // a run in progress stops; its cleanup of the TXT record still has the key in memory
    this.ac?.abort(new DOMException('the DNS key was removed', 'AbortError'));
    if (label) this.log(`сертификат: ключ ${label} удалён`);
    this.emitIfChanged();
  }

  // ---------- checks -------------------------------------------------------------------------------------------

  private async vpsAddress(): Promise<string> {
    const v = this.cfg.vps.trim();
    if (net.isIPv4(v)) return v;
    if (net.isIPv6(v)) throw new CertProblem('VPS задан адресом IPv6 — QED ставит только запись A (IPv4)');
    if (this.vpsIp) return this.vpsIp;
    try {
      this.vpsIp = await this.pub.lookup4(v);
      return this.vpsIp;
    } catch {
      throw new CertProblem(`адрес VPS ${v} не находится в DNS`);
    }
  }

  /**
   * The domain as public resolvers (1.1.1.1, 8.8.8.8) see it, against the VPS: ok — every answer is exactly the VPS
   * and there is no AAAA (a phone on IPv6 would go past the VPS). Otherwise `addresses` are only the wrong ones
   * (A other than the VPS, any AAAA; [] — no record at all), `wait` — this process changed the A record recently and
   * public resolvers may still show the old one for `waitMin` more minutes.
   */
  async verifyDns(): Promise<{ state: 'ok' | 'fail' | 'wait'; addresses: string[]; waitMin?: number }> {
    const domain = this.cfg.domain;
    let ip: string | null = null;
    try {
      ip = await this.vpsAddress();
    } catch {
      ip = null;
    }
    const answers = await Promise.all(
      PUBLIC_DNS_SERVERS.map(async (s) => {
        const [a4, a6] = await Promise.all([
          this.pub.resolve4(s, domain).then((v) => v, () => null),
          this.pub.resolve6(s, domain).then((v) => v, () => null),
        ]);
        return { a4, a6 };
      }),
    );
    const answered = answers.filter((x): x is { a4: string[]; a6: string[] | null } => x.a4 !== null);
    const left = this.aStaleUntil === null ? 0 : this.aStaleUntil - this.now().getTime();
    const ok =
      ip !== null &&
      answered.length > 0 &&
      answered.every((x) => x.a4.length > 0 && x.a4.every((a) => a === ip)) &&
      answers.every((x) => !x.a6?.length);
    if (ok) return { state: 'ok', addresses: [ip!] };
    const wrong = [...new Set(answers.flatMap((x) => [...(x.a4 ?? []).filter((a) => a !== ip), ...(x.a6 ?? [])]))];
    return left > 0 ? { state: 'wait', addresses: wrong, waitMin: Math.ceil(left / 60_000) } : { state: 'fail', addresses: wrong };
  }

  /**
   * The CAA records of the domain as public resolvers see them, against our account (caaRecords). Missing while the
   * records QED put through the API may still be unseen (`DnsProviderInfo.staleMs` after it) — `wait`; ours next to
   * the CAs Cloudflare adds itself under Universal SSL — `cloudflare` (`cloudflareAddedCaa`).
   */
  async verifyCaa(): Promise<'ok' | 'missing' | 'wrong' | 'unknown' | 'wait' | 'cloudflare'> {
    const url = this.accountUrl();
    if (!url || this.cfg.acme_url) return 'unknown';
    for (const s of PUBLIC_DNS_SERVERS) {
      let recs: CaaAnswer[];
      try {
        recs = await this.pub.resolveCaa(s, this.cfg.domain);
      } catch {
        continue;
      }
      const verdict = judgeCaa(recs, url);
      if (verdict === 'missing' && this.caaJustPut(url)) return 'wait';
      if (verdict === 'wrong' && this.dnsKey?.provider === 'cloudflare' && cloudflareAddedCaa(recs)) return 'cloudflare';
      return verdict;
    }
    return 'unknown';
  }

  /** QED put the CAA records of this account through the API a moment ago: resolvers may still answer «none». */
  private caaJustPut(accountUrl: string): boolean {
    const c = this.acme?.caa;
    if (!c || c.via !== 'api' || c.account !== accountUrl || !c.at) return false;
    if (!c.provider) return false;
    const info = DNS_PROVIDER_INFO[c.provider];
    return this.now().getTime() - Date.parse(c.at) < info.staleMs;
  }

  // ---------- running ------------------------------------------------------------------------------------------

  /** A certificate now, new or renewed: starts (or joins) the issuing and returns at once; the outcome — info(). */
  async renewNow(): Promise<void> {
    if (this.stopped) throw new Error('сервер останавливается');
    if (!this.dnsKey && !this.cfg.manual_dns) throw new Error(`сначала сохрани ключ ${ANY_PROVIDER} — без него сертификат не получить`);
    this.clearRetry();
    this.kick(true);
  }

  /** Resolves when no run is in progress, a queued one included (tests; a server that wants the TXT cleanup before exiting). */
  async whenIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const cur = this.current;
    if (cur) this.log(`сертификат: ${this.cfg.domain}, действует до ${fmtTime(cur.notAfter)}`);
    this.schedule(0);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pendingRun = null;
    this.ac?.abort(new DOMException('the server is stopping', 'AbortError'));
  }

  /** Re-reads tls/ and starts the issuing when it is due (the timer calls it; tests call it directly). */
  async checkDue(): Promise<void> {
    if (this.stopped) return;
    this.reloadIfChanged();
    const now = this.now().getTime();
    // a planned retry repeats the whole run (a failed A record too), otherwise a run only when the certificate is due
    const due = this.retry ? this.retry.at.getTime() <= now : this.needsIssue();
    if (!this.running && this.dnsKey && due && now >= this.lockWaitUntil) {
      this.kick(false);
    } else if (!this.running && this.cfg.manual_dns && this.current && this.needsIssue() && !this.problem) {
      this.problem = 'пора продлить сертификат вручную';
    } else if (!this.running && !this.dnsKey && this.current && this.needsIssue() && !this.problem) {
      this.problem = `нет ключа ${ANY_PROVIDER} — сертификат не продлится сам`;
      this.log(`сертификат: ${this.problem}`);
    }
    this.emitIfChanged();
    this.schedule();
  }

  private schedule(delay?: number): void {
    if (!this.started || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    let d = delay;
    if (d === undefined) {
      const now = this.now().getTime();
      const at: number[] = [now + CHECK_EVERY_MS];
      if (this.retry) at.push(this.retry.at.getTime());
      if (this.lockWaitUntil > now) at.push(this.lockWaitUntil);
      const cur = this.current;
      if (cur) {
        at.push(renewDue(cur.notBefore, cur.notAfter).getTime());
        if (cur.notAfter.getTime() > now) at.push(cur.notAfter.getTime());
      }
      d = Math.max(1000, Math.min(...at.filter((t) => t > now).map((t) => t - now), CHECK_EVERY_MS));
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.checkDue();
    }, d);
    this.timer.unref?.();
  }

  private clearRetry(): void {
    this.retry = null;
    this.problem = null;
    this.lockWaitUntil = 0;
    if (this.acme?.retry) this.patchAcme({ retry: undefined });
  }

  /**
   * Starts a run, or folds the wish into the one in progress: a forced wish joins a run that issues anyway, and runs
   * once more after a run that does not issue; `restart` (a new key) aborts the run in progress and runs again.
   */
  private kick(force: boolean, restart = false): void {
    if (this.stopped || (!this.dnsKey && !this.cfg.manual_dns)) return;
    if (this.running) {
      if (restart) {
        this.pendingRun = { force: force || this.runForce || (this.pendingRun?.force ?? false) };
        this.ac?.abort(new DOMException('restarted with a new key', 'AbortError'));
      } else if (force && !this.runIssues) {
        this.pendingRun = { force: true };
      }
      return;
    }
    const ac = new AbortController();
    this.ac = ac;
    this.runForce = force;
    this.running = this.runOnce(force, ac.signal)
      .catch((e: unknown) => this.log(`сертификат: сбой — ${this.redact(e instanceof Error ? e.message : String(e))}`))
      .finally(() => {
        this.running = null;
        this.ac = null;
        this.issuing = false;
        this.runIssues = false;
        this.step = null;
        const next = this.pendingRun;
        this.pendingRun = null;
        this.emitIfChanged();
        if (next && !this.stopped) this.kick(next.force);
        if (!this.running) this.schedule();
      });
  }

  private redact(s: string): string {
    const k = this.dnsKey?.key;
    return k ? s.split(k).join('***').split(encodeURIComponent(k)).join('***') : s;
  }

  private async runOnce(force: boolean, signal: AbortSignal): Promise<void> {
    const key = this.dnsKey;
    if (!key && !this.cfg.manual_dns) return;
    const api = key ? makeDnsApi(key.provider, key.key, this.fetchFn) : null;
    this.runIssues = this.issuing = force || this.needsIssue();
    this.emitIfChanged();
    try {
      let ip: string | null = null;
      if (api) {
        this.requireSubdomain();
        this.setStep(stepARecord(api.provider));
        ip = await this.vpsAddress();
        this.addressExists(await api.list(this.cfg.zone, signal), ip);
      }
      this.setStep(ACME_STEP.account);
      const account = await this.account(signal);
      if (this.issuing) await this.withLock(async () => this.install(await this.issue(api, account, signal)));
      this.issuing = false;
      if (api && ip) await this.addMissingAddress(api, ip, signal);
      // the issue may have replaced the account (deactivated at the server): CAA is about the current one
      if (api && !this.cfg.acme_url) await this.tryCaa(api, this.accountUrl() ?? account.url, signal);
      if (this.retry || this.problem) this.clearRetry();
    } catch (e) {
      if (signal.aborted) {
        this.log('сертификат: получение прервано');
        return;
      }
      if (e instanceof LockBusy) {
        this.lockWaitUntil = this.now().getTime() + LOCK_RECHECK_MS;
        this.log(`сертификат: его уже получает другой процесс QED${e.pid ? ` (pid ${e.pid})` : ''} — посмотрю снова через 15 мин`);
        return;
      }
      this.failed(e);
    } finally {
      this.issuing = false;
      this.setStep(null);
    }
  }

  private requireSubdomain(): void {
    if (this.cfg.domain === this.cfg.zone)
      throw new CertProblem(`указан основной домен ${this.cfg.domain} → выбери свободный поддомен или настрой DNS вручную (--manual-dns)`);
  }

  /** Only a single matching, unproxied IPv4 is compatible. Never replace or delete an address. */
  private addressExists(records: DnsRecord[], ip: string | null): boolean {
    const { domain } = this.cfg;
    const addresses = records.filter((r) => r.host === domain && ['A', 'AAAA', 'CNAME', 'ALIAS', 'ANAME'].includes(r.type));
    if (!addresses.length) return false;
    const first = addresses[0];
    if (addresses.length === 1 && first.type === 'A' && !first.proxied && first.value.trim() === ip) return true;
    const why = addresses.some((r) => r.proxied) ? 'включено проксирование' :
      addresses.length > 1 ? 'несколько адресов' : first.type === 'A' ? 'указан другой адрес' : `есть запись ${first.type}`;
    throw new CertProblem(`у ${domain} ${why}. QED не изменил адрес → выбери свободный поддомен (--domain)`);
  }

  private async addMissingAddress(api: DnsApi, ip: string, signal: AbortSignal): Promise<void> {
    const { domain, zone } = this.cfg;
    const { label, ttl, staleMs } = api.provider;
    // DNS-01 can take minutes. A site may have appeared since the preflight.
    if (this.addressExists(await api.list(zone, signal), ip)) return;
    await api.add(zone, { type: 'A', host: hostInZone(domain, zone), value: ip, ttl }, signal);
    this.aStaleUntil = this.now().getTime() + staleMs;
    this.log(`${label}: адрес ${domain} → ${ip} поставлен`);
  }

  private async account(signal: AbortSignal): Promise<{ url: string; keyPem: string }> {
    const a = this.acme;
    if (a?.url && a.keyPem && a.directory === this.directory) return { url: a.url, keyPem: a.keyPem };
    // the key of an account at another server is fine to reuse: the server finds or creates the account by the key;
    // a key whose account was deactivated is refused for good — then a new key
    const make = (keyPem?: string): Promise<{ url: string; keyPem: string }> =>
      ensureAccount({ directory: this.directory, keyPem, fetch: this.fetchFn, signal, sleep: this.sleepFn });
    let acc: { url: string; keyPem: string };
    try {
      acc = await make(a?.keyPem);
    } catch (e) {
      if (!a?.keyPem || !(e instanceof AcmeError) || e.type !== 'accountDoesNotExist') throw e;
      this.log("сертификат: ключ аккаунта Let's Encrypt больше не принимается — создаю аккаунт с новым ключом");
      acc = await make();
    }
    this.patchAcme({ directory: this.directory, url: acc.url, keyPem: acc.keyPem, caa: undefined });
    this.log(`сертификат: аккаунт Let's Encrypt ${acc.url}`);
    return acc;
  }

  private async issue(api: DnsApi | null, account: { url: string; keyPem: string }, signal: AbortSignal): Promise<IssuedCertificate> {
    const d = this.o.dns ?? {};
    const options = { zone: this.cfg.zone, log: this.log, lookup: d.lookup, pollMs: d.pollMs, maxWaitMs: d.maxWaitMs, settleMs: d.settleMs, sleep: this.sleepFn };
    const host = api ? new DnsChallenge({ ...options, api }) : manualChallenge(options, (txt) => {
      this.challenge = txt;
      this.emitIfChanged();
    });
    const wait = api ? stepDnsWait(api.provider) : 'добавь запись TXT и оставь её до конца проверки';
    const run = (acc: { url: string; keyPem: string }): Promise<IssuedCertificate> =>
      issueCertificate({
        directory: this.directory,
        account: acc,
        domain: this.cfg.domain,
        dns: host,
        log: this.log,
        onStep: (s) => this.setStep(s === ACME_STEP.dnsWait ? wait : s),
        fetch: this.fetchFn,
        signal,
        sleep: this.sleepFn,
      });
    try {
      return await run(account);
    } catch (e) {
      if (!(e instanceof AcmeError) || e.type !== 'accountDoesNotExist') throw e;
      // the account is gone at the server (deactivated, a staging reset): a new one with a new key, once
      this.log("сертификат: аккаунт Let's Encrypt не найден на сервере — создаю новый");
      this.patchAcme({ url: undefined, keyPem: undefined, caa: undefined });
      return await run(await this.account(signal));
    }
  }

  /**
   * One try per account and registrar to add the CAA records through the API; a refusal means the person adds them.
   * The zone's own listing decides whether the name has CAA already — not public resolvers: a question to them now
   * would keep «none» in their cache for the TTL of a negative answer, right before the records appear.
   */
  private async tryCaa(api: DnsApi, accountUrl: string, signal: AbortSignal): Promise<void> {
    const p = api.provider;
    const prev = this.acme?.caa;
    if (!this.current || (prev?.account === accountUrl && prev.provider === p.id)) return;
    let via: 'api' | 'manual' = 'manual';
    const { domain, zone } = this.cfg;
    try {
      if (!p.caaViaApi) {
        this.log(`${p.label}: записи CAA через API не ставятся — их добавит человек по подсказке в настройках`);
      } else if ((await api.list(zone, signal)).some((r) => r.type === 'CAA' && r.host === domain)) {
        this.log(`${p.label}: у ${domain} уже есть записи CAA — их правит человек по подсказке в настройках`);
      } else {
        const host = hostInZone(domain, zone);
        // each registrar puts `caa` in its own form: NameSilo `0:issue:<value>` (checked live 24.10.2026), Cloudflare `data`
        for (const r of this.caaRecords()) {
          await api.add(zone, { type: 'CAA', host, value: `${r.flags} ${r.tag} "${r.value}"`, caa: { flags: r.flags, tag: r.tag, value: r.value }, ttl: p.ttl }, signal);
        }
        via = 'api';
        this.log(`${p.label}: записи CAA для ${domain} поставлены`);
      }
    } catch (e) {
      if (signal.aborted) throw e;
      const why = e instanceof DnsApiError ? `${e.message}${e.detail ? ` (${e.detail})` : ''}` : 'ошибка';
      this.log(`${p.label}: записи CAA через API не ставятся — ${why}; их добавит человек по подсказке в настройках`);
    }
    this.patchAcme({ caa: { account: accountUrl, via, provider: p.id, ...(via === 'api' ? { at: this.now().toISOString() } : {}) } });
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const file = remotePath('acmeLock', this.env);
    const now = this.now().getTime();
    const mine = JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() });
    if (!createFileExclusive(file, mine)) {
      let held: { pid?: unknown; at?: unknown } | null = null;
      try {
        held = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown; at?: unknown };
      } catch {
        held = null;
      }
      const pid = typeof held?.pid === 'number' ? held.pid : 0;
      const at = typeof held?.at === 'string' ? Date.parse(held.at) : NaN;
      if (pid && pid !== process.pid && pidAlive(pid) && Number.isFinite(at) && now - at < LOCK_STALE_MS) throw new LockBusy(pid);
      fs.rmSync(file, { force: true });
      if (!createFileExclusive(file, mine)) throw new LockBusy(0);
    }
    try {
      return await fn();
    } finally {
      try {
        const held = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown };
        if (held.pid === process.pid) fs.rmSync(file, { force: true });
      } catch {
        /* gone already */
      }
    }
  }

  private failed(e: unknown): void {
    const now = this.now().getTime();
    const failures = (this.retry?.failures ?? 0) + 1;
    const base = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1];
    const asked = e instanceof AcmeError ? (e.retryAfterMs ?? 0) : 0;
    const at = new Date(now + Math.max(base, asked));
    let text: string;
    let detail = '';
    if (e instanceof AcmeError) {
      text = e.type === 'rateLimited' && asked > base ? `Let's Encrypt просит подождать до ${fmtTime(at)}` : e.message;
      detail = e.detail;
    } else if (e instanceof DnsApiError) {
      text = e.message;
      detail = e.detail;
    } else if (e instanceof CertProblem) {
      text = e.message;
    } else {
      text = 'сбой при получении сертификата — подробности в журнале сервера';
      detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
    text = this.caText(this.redact(text));
    detail = this.redact(detail);
    this.problem = text;
    if (this.cfg.manual_dns) {
      this.log(`сертификат: ${text} — проверь DNS и повтори вручную`);
      return;
    }
    this.retry = { at, failures };
    this.patchAcme({ retry: { at: at.toISOString(), failures, problem: text } });
    this.log(`сертификат: не получен — ${text}${detail ? ` (${detail})` : ''}; следующая попытка ${fmtTime(at)}`);
  }
}
