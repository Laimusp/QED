/**
 * Records of the domain's DNS zone at its registrar (T-186): one interface over NameSilo (namesilo.ts) and Cloudflare
 * (cloudflare.ts) for what the certificate needs — the A record of the domain, the TXT of the dns-01 challenge, CAA —
 * and the dns-01 host of acme.ts over any of them.
 *
 * - `DnsApi` — the records of a zone with an AbortSignal; the key lives only inside the object (never in a message or
 *   a detail: `redact`). A refusal or a failed call is a `DnsApiError`: a Russian line for a person, `detail` for the
 *   journal, `transient` — no answer, a timeout, 429/5xx (the call may be tried again) against a refusal.
 * - `DnsProviderInfo` — what differs between providers besides the calls: the TTL of QED's records, how long a change
 *   takes to reach every name server (the dns-01 wait), how long public resolvers may give the old answer after a
 *   change (the A record, CAA), what a key looks like.
 * - `DnsChallenge` — the DnsChallengeHost of acme.ts: TXT `_acme-challenge.<host>` (an identical record is reused;
 *   leftovers of an interrupted run — other ACME-shaped values on the same name — are removed), and `waitVisible`: the
 *   zone's name servers (NS → IPv4) are asked directly every `pollMs` until each of them gives the value, `maxWaitMs`
 *   at most, then `settleMs` more before Let's Encrypt is told to check — it asks from several places at once. The
 *   direct check stays whatever the provider promises: a zone whose name servers are elsewhere never shows the value.
 */
import dns from 'node:dns';
import type { DnsProviderId } from '../../shared/api.js';
import { DNS_PROVIDER_LABEL } from '../../shared/labels.js';
import { netCode, sleep as defaultSleep, type DnsChallengeHost, type Sleep } from './acme.js';

/** Public resolvers used to find the zone's name servers and to see what the world sees (the system ones follow as a fallback). */
export const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

export interface DnsProviderInfo {
  id: DnsProviderId;
  /** the product name: DNS_PROVIDER_LABEL */
  label: string;
  /** the TTL of the records QED puts, s */
  ttl: number;
  /** the dns-01 record: the zone's name servers are asked this often, given up on after maxWaitMs, then settleMs more */
  pollMs: number;
  maxWaitMs: number;
  settleMs: number;
  /** after QED changed a record (A, CAA), public resolvers may still give the old answer this long: TTL or the negative cache, and the publication */
  staleMs: number;
  /** QED puts the CAA records through the API itself; a refusal — the person adds them by hand */
  caaViaApi: boolean;
  /** null — a key this provider could have issued; otherwise what is wrong with it, one line */
  keyProblem(key: string): string | null;
}

export interface DnsRecord {
  id: string;
  /** upper case: A, TXT, CAA… */
  type: string;
  /** the full name, lower case, no trailing dot */
  host: string;
  /** as the provider shows it (a TXT value may come quoted — `unquote`) */
  value: string;
  ttl: number;
  /** Cloudflare: the record goes through its proxy (its own addresses answer instead of the record's) */
  proxied?: boolean;
}

/** A CAA record: the provider puts it in its own form (NameSilo `0:issue:…`, Cloudflare `data`). */
export interface CaaValue {
  flags: number;
  tag: string;
  value: string;
}

export interface NewDnsRecord {
  type: string;
  /** relative to the zone: 'qed' for qed.example.com in example.com; '' — the zone apex */
  host: string;
  /** A — the IPv4 address, TXT — the text; CAA — ignored when `caa` is given */
  value: string;
  /** default — the provider's TTL */
  ttl?: number;
  caa?: CaaValue;
}

/** The records of a zone at one provider with one key. */
export interface DnsApi {
  readonly provider: DnsProviderInfo;
  /** Validate the key and return the records already read, so conflicts are reported before saving it. */
  check(zone: string, signal?: AbortSignal): Promise<DnsRecord[]>;
  /** Every record of the zone; hosts as full names. */
  list(zone: string, signal?: AbortSignal): Promise<DnsRecord[]>;
  /** Adds a record; returns its id. An A record never goes through a proxy. */
  add(zone: string, rec: NewDnsRecord, signal?: AbortSignal): Promise<string>;
  /** Replaces a record's value (an A record also stops going through a proxy); returns its id — the provider may give a new one ('' — it did not say). */
  update(zone: string, id: string, rec: NewDnsRecord, signal?: AbortSignal): Promise<string>;
  remove(zone: string, id: string, signal?: AbortSignal): Promise<void>;
  /** `s` without the key. */
  redact(s: string): string;
}

export class DnsApiError extends Error {
  readonly provider: DnsProviderId;
  /** the provider's own code (NameSilo `reply.code`, Cloudflare `errors[0].code`); null — no answer or an unreadable one */
  readonly code: number | null;
  readonly op: string;
  /** what the provider or the connection said, without the key — for the journal */
  readonly detail: string;
  /** no answer, an unreadable one, a timeout, 429/5xx: the same call may work later; false — the provider refused it */
  readonly transient: boolean;
  constructor(o: { provider: DnsProviderId; code: number | null; op: string; detail: string; message: string; transient?: boolean }) {
    super(o.message);
    this.name = 'DnsApiError';
    this.provider = o.provider;
    this.code = o.code;
    this.op = o.op;
    this.detail = o.detail;
    this.transient = o.transient ?? o.code === null;
  }
}

/** «NameSilo», «Cloudflare». */
export function providerLabel(id: DnsProviderId): string {
  return DNS_PROVIDER_LABEL[id] ?? id;
}

/** A TXT value as a provider may show it: without surrounding quotes. */
export function unquote(v: string): string {
  const t = v.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/** A name as a provider shows it — full or relative, '@' for the apex — as the full name, lower case, no trailing dot. */
export function fullHost(host: string, zone: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h || h === '@') return zone;
  return h === zone || h.endsWith(`.${zone}`) ? h : `${h}.${zone}`;
}

/** The full name of a host relative to the zone ('' — the apex). */
export function zoneName(host: string, zone: string): string {
  return host ? `${host}.${zone}` : zone;
}

/** An aborted signal: its reason (what fetch would reject with), at once. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

// ---------- the dns-01 challenge -------------------------------------------------------------------------------

/** How the publication is checked: the zone's name servers asked directly. */
export interface NsLookup {
  /** IPv4 addresses of the zone's authoritative name servers */
  nameServers(zone: string): Promise<string[]>;
  /** TXT values of `fqdn` as one server gives them; [] — it answered without any; throws — no answer */
  txtAt(server: string, fqdn: string): Promise<string[]>;
}

const NO_DATA = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENONAME']);

/** NsLookup on node:dns: NS and their addresses through public resolvers, TXT straight from each name server. */
export function systemNsLookup(o: { timeoutMs?: number } = {}): NsLookup {
  const timeout = o.timeoutMs ?? 4000;
  return {
    async nameServers(zone) {
      const r = new dns.promises.Resolver({ timeout, tries: 2 });
      r.setServers([...new Set([...PUBLIC_DNS_SERVERS, ...dns.getServers()])]);
      const names = await r.resolveNs(zone);
      const addrs = await Promise.all(names.map((n) => r.resolve4(n).catch(() => [] as string[])));
      return [...new Set(addrs.flat())];
    },
    async txtAt(server, fqdn) {
      const r = new dns.promises.Resolver({ timeout, tries: 1 });
      r.setServers([server]);
      try {
        return (await r.resolveTxt(fqdn)).map((chunks) => chunks.join(''));
      } catch (e) {
        if (NO_DATA.has(String((e as { code?: unknown }).code))) return [];
        throw e;
      }
    },
  };
}

/** The dns-01 value: base64url of a sha256 digest. */
const ACME_VALUE_RE = /^[A-Za-z0-9_-]{43}$/;

interface TxtHandle {
  id: string;
  fqdn: string;
  value: string;
}

function isTxtHandle(h: unknown): h is TxtHandle {
  const o = h as Partial<TxtHandle> | null;
  return !!o && typeof o.id === 'string' && typeof o.fqdn === 'string' && typeof o.value === 'string';
}

export interface DnsChallengeOptions {
  api: DnsApi;
  /** the zone at the provider: example.com */
  zone: string;
  log: (l: string) => void;
  lookup?: NsLookup;
  /** default — the provider's */
  pollMs?: number;
  maxWaitMs?: number;
  settleMs?: number;
  sleep?: Sleep;
}

export class DnsChallenge implements DnsChallengeHost {
  constructor(private readonly o: DnsChallengeOptions) {}

  private get label(): string {
    return this.o.api.provider.label;
  }

  private relHost(fqdn: string): string {
    const f = fqdn.toLowerCase().replace(/\.$/, '');
    const z = this.o.zone;
    if (f === z) return '';
    if (!f.endsWith(`.${z}`)) throw new Error(`${fqdn} не в зоне ${z}`);
    return f.slice(0, -(z.length + 1));
  }

  async set(fqdn: string, value: string): Promise<TxtHandle> {
    const name = fqdn.toLowerCase().replace(/\.$/, '');
    const host = this.relHost(name);
    const { api, zone, log } = this.o;
    const txt = (await api.list(zone)).filter((r) => r.type === 'TXT' && r.host === name);
    const same = txt.find((r) => unquote(r.value) === value);
    for (const r of txt) {
      if (r === same || !ACME_VALUE_RE.test(unquote(r.value))) continue;
      try {
        await api.remove(zone, r.id);
        log(`${this.label}: убрал старую запись проверки ${name}`);
      } catch (e) {
        log(`${this.label}: старая запись проверки ${name} не убрана — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (same) {
      log(`${this.label}: запись ${name} с этим значением уже стоит`);
      return { id: same.id, fqdn: name, value };
    }
    const id = await api.add(zone, { type: 'TXT', host, value, ttl: api.provider.ttl });
    return { id, fqdn: name, value };
  }

  async remove(handle: unknown): Promise<void> {
    if (!isTxtHandle(handle)) return;
    const { api, zone } = this.o;
    if (handle.id) {
      try {
        await api.remove(zone, handle.id);
        return;
      } catch (e) {
        // no answer: the caller hears it; a refusal — the id is stale (another run replaced the record) or the record is gone
        if (!(e instanceof DnsApiError) || e.transient) throw e;
      }
    }
    const r = (await api.list(zone)).find((x) => x.type === 'TXT' && x.host === handle.fqdn && unquote(x.value) === handle.value);
    if (r) await api.remove(zone, r.id);
  }

  waitVisible(fqdn: string, value: string, signal?: AbortSignal): Promise<void> {
    return waitVisible(this.o, this.o.api.provider, fqdn, value, signal);
  }
}

type WaitOptions = Omit<DnsChallengeOptions, 'api'>;

/** Ask the same authoritative servers for both manual and API-managed DNS-01 records. */
async function waitVisible(o: WaitOptions, p: Pick<DnsProviderInfo, 'label' | 'pollMs' | 'maxWaitMs' | 'settleMs'> & { id?: DnsProviderId }, fqdn: string, value: string, signal?: AbortSignal): Promise<void> {
  const name = fqdn.toLowerCase().replace(/\.$/, '');
  const { log, zone } = o;
  const lookup = o.lookup ?? systemNsLookup();
  const sleep = o.sleep ?? defaultSleep;
  const pollMs = o.pollMs ?? p.pollMs;
  const maxWaitMs = o.maxWaitMs ?? p.maxWaitMs;
  let waited = 0;
  let lastSeen = '';
  let nsFailed = false;
  for (;;) {
    throwIfAborted(signal);
    let servers: string[] = [];
    try {
      servers = await lookup.nameServers(zone);
      nsFailed = false;
    } catch (e) {
      if (!nsFailed) log(`${p.label}: серверы имён зоны ${zone} не узнать (${netCode(e)}) — пробую снова`);
      nsFailed = true;
    }
    const states = await Promise.all(
      servers.map((s) =>
        lookup.txtAt(s, name).then(
          (v) => (v.includes(value) ? 'has' : 'lacks'),
          () => 'error' as const,
        ),
      ),
    );
    const has = states.filter((s) => s === 'has').length;
    const lacks = states.filter((s) => s === 'lacks').length;
    const seen = `${has}/${servers.length}`;
    if (servers.length && seen !== lastSeen) log(`${p.label}: запись ${name} видна у ${has} из ${servers.length} серверов имён`);
    lastSeen = seen;
    if (servers.length && has === servers.length) break;
    if (waited >= maxWaitMs) {
      // the rest did not answer at all (not «answered without it»): Let's Encrypt asks the ones that answer
      if (has > 0 && lacks === 0) {
        log(`${p.label}: ${servers.length - has} из ${servers.length} серверов имён не отвечают — запись видна у остальных`);
        break;
      }
      if (!p.id) throw new Error('за отведённое время запись TXT не появилась');
      throw new DnsApiError({
        provider: p.id,
        code: null,
        op: 'waitVisible',
        detail: `visible on ${seen} after ${Math.round(waited / 60_000)} min`,
        message: `${p.label} не опубликовал запись за ${Math.round(maxWaitMs / 60_000)} мин`,
      });
    }
    await sleep(pollMs, signal);
    waited += pollMs;
  }
  const settle = o.settleMs ?? p.settleMs;
  if (settle > 0) await sleep(settle, signal);
}

export function manualChallenge(o: WaitOptions, show: (txt: { name: string; value: string } | null) => void): DnsChallengeHost {
  return {
    async set(name, value) {
      if (name !== o.zone && !name.endsWith('.' + o.zone)) throw new Error('запись TXT вне выбранной зоны');
      show({ name, value });
    },
    async remove() { show(null); },
    waitVisible(name, value, signal) {
      return waitVisible(o, { label: 'DNS', pollMs: 5_000, maxWaitMs: 30 * 60_000, settleMs: 5_000 }, name, value, signal);
    },
  };
}
