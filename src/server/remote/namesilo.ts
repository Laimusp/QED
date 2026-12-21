/**
 * NameSilo API — GET https://www.namesilo.com/api/<op>?version=1&type=json&key=…: the records of the zone for the
 * certificate (the A record of the domain, the TXT of the dns-01 challenge, CAA). Success is `reply.code` 300; any
 * other code is a NameSiloError with a Russian line. The key travels only in the URL of a request: it never reaches the
 * journal or an error text — a failed fetch is reduced to its code (its message may carry the URL), and whatever
 * NameSilo says goes through `redact`.
 *
 * NameSilo publishes a change on its name servers within ~15 min: the dns-01 record is awaited up to 30 min, asked
 * every 30 s (DnsChallenge of dns.ts), and its records get TTL 3600 — the lowest it takes.
 */
import { netCode } from './acme.js';
import { DnsApiError, fullHost, providerLabel, throwIfAborted, type DnsApi, type DnsProviderInfo, type DnsRecord, type NewDnsRecord } from './dns.js';

export const NAMESILO_API = 'https://www.namesilo.com/api';
/** The lowest TTL NameSilo takes. */
export const NAMESILO_TTL = 3600;
export const NAMESILO_TIMEOUT_MS = 30_000;
/** The dns-01 record: ask every 30 s, give up after 30 min, then wait 30 s more. */
export const DNS_POLL_MS = 30_000;
export const DNS_MAX_WAIT_MS = 30 * 60_000;
export const DNS_SETTLE_MS = 30_000;

/** A key NameSilo could have issued: one word of printable ASCII. */
export function isNameSiloKey(key: string): boolean {
  return /^[\x21-\x7e]{8,128}$/.test(key);
}

export const NAMESILO: DnsProviderInfo = {
  id: 'namesilo',
  label: providerLabel('namesilo'),
  ttl: NAMESILO_TTL,
  pollMs: DNS_POLL_MS,
  maxWaitMs: DNS_MAX_WAIT_MS,
  settleMs: DNS_SETTLE_MS,
  // the old answer lives its TTL (1 h) in resolvers, and NameSilo publishes within ~15 min
  staleMs: NAMESILO_TTL * 1000 + 15 * 60_000,
  // its API takes CAA as `<flags>:<tag>:<value>` (checked live 24.10.2026); a refusal — the person adds them
  caaViaApi: true,
  keyProblem: (key) => (isNameSiloKey(key) ? null : 'ключ NameSilo — одна строка из латинских букв и цифр, без пробелов'),
};

/** Russian line for a NameSilo reply code (codes of its API reference). */
export function nameSiloText(code: number | null, domain: string): string {
  switch (code) {
    case 109:
    case 110:
    case 111:
      return 'NameSilo не принял ключ — проверь его: NameSilo → API Manager';
    case 112:
      return 'это ключ дополнительного аккаунта NameSilo — нужен ключ основного аккаунта';
    case 113:
      return 'ключ NameSilo разрешён только с другого IP — в API Manager разреши этот или сними ограничение';
    case 200:
      return `домена ${domain} нет в этом аккаунте NameSilo (или он не активен)`;
    case 280:
      return 'NameSilo не принял изменение записи';
    case 115:
    case 201:
      return 'NameSilo временно не отвечает';
    case null:
      return 'NameSilo не отвечает';
    default:
      return `NameSilo отказал (код ${code})`;
  }
}

export class NameSiloError extends DnsApiError {
  constructor(o: { code: number | null; op: string; detail: string; message: string }) {
    super({ provider: 'namesilo', ...o });
    this.name = 'NameSiloError';
  }
}

export class NameSiloApi implements DnsApi {
  readonly provider = NAMESILO;
  private readonly key: string;
  private readonly fetchFn: typeof fetch;
  private readonly base: string;
  private readonly timeoutMs: number;

  constructor(o: { key: string; fetch?: typeof fetch; base?: string; timeoutMs?: number }) {
    this.key = o.key;
    this.fetchFn = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.base = (o.base ?? NAMESILO_API).replace(/\/+$/, '');
    this.timeoutMs = o.timeoutMs ?? NAMESILO_TIMEOUT_MS;
  }

  /** `s` without the key (plain and URL-encoded). */
  redact(s: string): string {
    let out = s;
    for (const k of new Set([this.key, encodeURIComponent(this.key)])) if (k) out = out.split(k).join('***');
    return out;
  }

  private async call(op: string, params: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const url = new URL(`${this.base}/${op}`);
    url.searchParams.set('version', '1');
    url.searchParams.set('type', 'json');
    url.searchParams.set('key', this.key);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const domain = params.domain ?? '';
    throwIfAborted(signal);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(url.toString(), { method: 'GET', headers: { accept: 'application/json' }, signal: sig });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      throw new NameSiloError({ code: null, op, detail: netCode(e), message: nameSiloText(null, domain) });
    }
    if (!res.ok) {
      throw new NameSiloError({ code: null, op, detail: `HTTP ${res.status}`, message: `NameSilo ответил ошибкой HTTP ${res.status}` });
    }
    let reply: unknown;
    try {
      reply = (JSON.parse(text) as { reply?: unknown } | null)?.reply;
    } catch {
      reply = undefined;
    }
    if (!reply || typeof reply !== 'object') {
      throw new NameSiloError({ code: null, op, detail: this.redact(text.slice(0, 200)), message: 'NameSilo прислал непонятный ответ' });
    }
    const r = reply as Record<string, unknown>;
    const code = Number(r.code);
    if (code !== 300) {
      const known = Number.isInteger(code) ? code : null;
      throw new NameSiloError({
        code: known,
        op,
        detail: this.redact(String(r.detail ?? '')).slice(0, 300),
        message: known === null ? 'NameSilo прислал непонятный ответ' : nameSiloText(known, domain),
      });
    }
    return r;
  }

  /** The key is checked by reading the zone's records. */
  async check(domain: string, signal?: AbortSignal): Promise<DnsRecord[]> {
    return this.list(domain, signal);
  }

  async list(domain: string, signal?: AbortSignal): Promise<DnsRecord[]> {
    const r = await this.call('dnsListRecords', { domain }, signal);
    const raw = r.resource_record;
    // NameSilo's JSON is converted from XML: one record comes as an object, none — as nothing
    const items = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
    const out: DnsRecord[] = [];
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const o = it as Record<string, unknown>;
      const id = String(o.record_id ?? '').trim();
      if (!id) continue;
      out.push({ id, type: String(o.type ?? '').toUpperCase(), host: fullHost(String(o.host ?? ''), domain), value: String(o.value ?? ''), ttl: Number(o.ttl) || 0 });
    }
    return out;
  }

  /** NameSilo's form of a value: CAA as `<flags>:<tag>:<value>` (code 210 «CAA value must be in X:Y:Z format» otherwise). */
  private static value(rec: { value: string; caa?: NewDnsRecord['caa'] }): string {
    return rec.caa ? `${rec.caa.flags}:${rec.caa.tag}:${rec.caa.value}` : rec.value;
  }

  async add(domain: string, rec: NewDnsRecord, signal?: AbortSignal): Promise<string> {
    const r = await this.call(
      'dnsAddRecord',
      { domain, rrtype: rec.type, rrhost: rec.host, rrvalue: NameSiloApi.value(rec), rrttl: String(rec.ttl ?? NAMESILO_TTL) },
      signal,
    );
    return String(r.record_id ?? '');
  }

  /** NameSilo keeps a record's type (`type` is not sent) and may give the record a new id. */
  async update(domain: string, id: string, rec: Omit<NewDnsRecord, 'type'> & { type?: string }, signal?: AbortSignal): Promise<string> {
    const r = await this.call('dnsUpdateRecord', { domain, rrid: id, rrhost: rec.host, rrvalue: NameSiloApi.value(rec), rrttl: String(rec.ttl ?? NAMESILO_TTL) }, signal);
    return String(r.record_id ?? '');
  }

  async remove(domain: string, id: string, signal?: AbortSignal): Promise<void> {
    await this.call('dnsDeleteRecord', { domain, rrid: id }, signal);
  }
}
