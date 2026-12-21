/**
 * Cloudflare API v4 (https://api.cloudflare.com/client/v4) — the records of the zone for the certificate (T-186): the
 * A record of the domain, the TXT of the dns-01 challenge, CAA. The key is an API token with Zone → DNS → Edit on the
 * zone (the template «Edit zone DNS»); it travels only in the `Authorization: Bearer` header — never in a URL, the
 * journal or an error text (a failed fetch is reduced to its code; whatever Cloudflare says goes through `redact`).
 *
 * - The zone: its id from `GET /zones?name=<zone>` (once per object — a run makes its own); a zone that is not active
 *   (its name servers are not Cloudflare's yet) refuses every record call with what to do: Let's Encrypt would ask the
 *   old name servers and never see the record.
 * - Records: `GET /zones/{id}/dns_records` page by page, `POST`, `PATCH` (the fields QED cares about; a comment or tags
 *   a person gave the record stay), `DELETE`. An A record is always `proxied: false`: through Cloudflare's proxy the
 *   world would get Cloudflare's addresses, and its TLS would end at Cloudflare — the VPS routes the stream by its name
 *   untouched (nginx `ssl_preread`), so the certificate must stay the PC's. QED refuses an existing proxied record.
 * - TTL 60 s — the lowest Cloudflare takes outside Enterprise besides 1 «auto» (300 s for a record outside the proxy):
 *   the A record moves to a new VPS within a minute, and the price — more questions to Cloudflare's name servers — is
 *   nothing to anyone.
 * - TXT is sent as a quoted character-string (what Cloudflare stores anyway) and read without the quotes.
 * - CAA through `data: {flags, tag, value}`: QED puts the two records itself once a certificate exists. With Universal
 *   SSL on, Cloudflare then adds CAA records of its own CAs next to them (hidden in its dashboard) — `letsencrypt.org`
 *   without `validationmethods` among them, which undoes the dns-01-only rule; cert.ts tells it apart and says so.
 * - Success is `success: true`; otherwise a CloudflareError with a Russian line by Cloudflare's codes and the HTTP
 *   status (the same bad token gets 401/1000 from verify, 403/9109 from /zones, 401/10000 from dns_records, 400/6003
 *   for a malformed header): the key not accepted, no right on the zone, no such zone, 429 / 5xx / no answer — `transient`.
 */
import { netCode } from './acme.js';
import { DnsApiError, fullHost, providerLabel, throwIfAborted, unquote, zoneName, type DnsApi, type DnsProviderInfo, type DnsRecord, type NewDnsRecord } from './dns.js';

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
/** The lowest TTL besides 1 («auto») outside Enterprise. */
export const CLOUDFLARE_TTL = 60;
export const CLOUDFLARE_TIMEOUT_MS = 30_000;
/** Records per page of a listing; a zone larger than PAGE_LIMIT pages is read that far. */
export const CLOUDFLARE_PER_PAGE = 100;
const PAGE_LIMIT = 100;
/** Record types that may go through Cloudflare's proxy: QED's are always outside it. */
const PROXIABLE = new Set(['A', 'AAAA', 'CNAME']);

/** Where the person makes the key. */
export const CLOUDFLARE_TOKEN_HELP = 'создай новый токен: Cloudflare → My Profile → API Tokens → Create Token → шаблон «Edit zone DNS»';

/** A Global API Key: 37 hex digits. It needs an e-mail with it and opens the whole account — QED wants a token. */
const GLOBAL_KEY_RE = /^[0-9a-f]{37}$/i;

export function cloudflareKeyProblem(key: string): string | null {
  if (GLOBAL_KEY_RE.test(key)) return `это Global API Key Cloudflare, он открывает весь аккаунт → ${CLOUDFLARE_TOKEN_HELP}`;
  return /^[\x21-\x7e]{20,200}$/.test(key) ? null : 'ключ Cloudflare — одна строка из латинских букв и цифр, без пробелов';
}

export const CLOUDFLARE: DnsProviderInfo = {
  id: 'cloudflare',
  label: providerLabel('cloudflare'),
  ttl: CLOUDFLARE_TTL,
  // «changes take effect globally within 5 minutes» (Cloudflare DNS FAQ): asked every 10 s, 10 min at most
  pollMs: 10_000,
  maxWaitMs: 10 * 60_000,
  settleMs: 15_000,
  // a resolver that asked before the change keeps «no such record» for the zone's SOA minimum (1800 s by default), then the publication
  staleMs: (1800 + 5 * 60) * 1000,
  caaViaApi: true,
  keyProblem: cloudflareKeyProblem,
};

export class CloudflareError extends DnsApiError {
  /** the HTTP status; null — no answer */
  readonly status: number | null;
  constructor(o: { status: number | null; code: number | null; op: string; detail: string; message: string; transient: boolean }) {
    super({ provider: 'cloudflare', code: o.code, op: o.op, detail: o.detail, message: o.message, transient: o.transient });
    this.name = 'CloudflareError';
    this.status = o.status;
  }
}

/**
 * Codes of a token Cloudflare does not take, whatever the HTTP status (seen live 04.11.2026 with a made-up token):
 * 1000 «Invalid API Token» (verify, 401), 9109 «Invalid access token» (/zones, 403), 6003 + 6111 «Invalid format for
 * Authorization header» (400), 1001 «Missing Authorization header» (400). 10000 «Authentication error» comes with 401
 * for an unknown token and [hypothesis] with 403 for a token without the right — the status tells them apart.
 */
const KEY_CODES = new Set([1000, 1001, 6003, 6111, 9106, 9107, 9109]);

/**
 * The zone is not among those the token sees: not chosen in its Zone Resources, or the token lacks Zone → Zone → Read
 * (the template «Edit zone DNS» gives only DNS Write; certbot finds zones with it alone, lego asks for Read too).
 */
export function zoneHidden(zone: string): string {
  return `зоны ${zone} не видно этому ключу Cloudflare → выбери её в токене (Zone Resources) и добавь право Zone → Zone → Read`;
}

/** The operations: `verify` — /user/tokens/verify, `zone` — the zone by name, `list` — read the records, the rest change them. */
export type CloudflareOp = 'verify' | 'zone' | 'list' | 'add' | 'update' | 'remove';

/** Russian line (and whether to try again later) for a refusal: Cloudflare's codes (with `error_chain`) and the HTTP status. */
export function cloudflareText(status: number, codes: number[], op: CloudflareOp, zone: string): { message: string; transient: boolean } {
  if (status === 429) return { message: 'Cloudflare просит подождать: слишком много запросов', transient: true };
  if (status >= 500) return { message: `Cloudflare временно не отвечает (HTTP ${status})`, transient: true };
  if (status === 401 || codes.some((c) => KEY_CODES.has(c)) || (op === 'verify' && status === 403)) {
    return { message: `Cloudflare не принял ключ → ${CLOUDFLARE_TOKEN_HELP}`, transient: false };
  }
  if (status === 403) {
    const what = op === 'add' || op === 'update' || op === 'remove' ? 'менять записи DNS' : 'читать записи DNS';
    return { message: `ключу Cloudflare нельзя ${what} зоны ${zone} → ${CLOUDFLARE_TOKEN_HELP}, зона ${zone}`, transient: false };
  }
  const code = codes.length ? ` (код ${codes[0]})` : ` (HTTP ${status})`;
  if (op === 'add' || op === 'update' || op === 'remove') return { message: `Cloudflare не принял изменение записи${code}`, transient: false };
  return { message: `Cloudflare отказал${code}`, transient: false };
}

interface Envelope {
  success?: unknown;
  errors?: unknown;
  result?: unknown;
  result_info?: { page?: unknown; total_pages?: unknown } | null;
}

interface Zone {
  id: string;
  status: string;
}

export class CloudflareApi implements DnsApi {
  readonly provider = CLOUDFLARE;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly zones = new Map<string, Zone>();

  constructor(o: { key: string; fetch?: typeof fetch; base?: string; timeoutMs?: number }) {
    this.token = o.key;
    this.fetchFn = o.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.base = (o.base ?? CLOUDFLARE_API).replace(/\/+$/, '');
    this.timeoutMs = o.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS;
  }

  /** `s` without the token (plain and URL-encoded). */
  redact(s: string): string {
    let out = s;
    for (const k of new Set([this.token, encodeURIComponent(this.token)])) if (k) out = out.split(k).join('***');
    return out;
  }

  private fail(o: { status: number | null; code: number | null; op: CloudflareOp; detail: string; message: string; transient: boolean }): CloudflareError {
    return new CloudflareError({ ...o, detail: this.redact(o.detail).slice(0, 300) });
  }

  private async call(op: CloudflareOp, zone: string, method: string, path: string, o: { query?: Record<string, string>; body?: unknown } = {}, signal?: AbortSignal): Promise<Envelope> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
    throwIfAborted(signal);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${this.token}` };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(url.toString(), { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), signal: sig });
      text = await res.text();
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      const code = netCode(e);
      const message = code === 'TimeoutError' ? `Cloudflare не ответил за ${Math.round(this.timeoutMs / 1000)} с` : 'Cloudflare не отвечает';
      throw this.fail({ status: null, code: null, op, detail: code, message, transient: true });
    }
    let env: Envelope | null = null;
    try {
      const v = JSON.parse(text) as unknown;
      env = v && typeof v === 'object' && !Array.isArray(v) ? (v as Envelope) : null;
    } catch {
      env = null;
    }
    // an error may carry the cause in `error_chain` (6003 → 6111): its codes count too
    type CfError = { code?: unknown; message?: unknown; error_chain?: unknown };
    const top = Array.isArray(env?.errors) ? (env.errors as CfError[]) : [];
    const errors = top.flatMap((e) => [e, ...(Array.isArray(e?.error_chain) ? (e.error_chain as CfError[]) : [])]);
    const codes = errors.map((e) => Number(e?.code)).filter((c) => Number.isInteger(c));
    const said = errors.map((e) => `${String(e?.code ?? '')} ${String(e?.message ?? '')}`.trim()).join('; ');
    if (!res.ok || env?.success !== true) {
      if (res.ok && !env) throw this.fail({ status: res.status, code: null, op, detail: text.slice(0, 200), message: 'Cloudflare прислал непонятный ответ', transient: true });
      const status = res.ok ? 400 : res.status;
      const { message, transient } = cloudflareText(status, codes, op, zone);
      throw this.fail({ status: res.status, code: codes[0] ?? null, op, detail: `HTTP ${res.status}${said ? ` ${said}` : ''}`, message, transient });
    }
    return env;
  }

  /** The token itself: /user/tokens/verify. A token of an account (not of a person) is unknown there — the zone decides. */
  async verify(signal?: AbortSignal): Promise<void> {
    const env = await this.call('verify', '', 'GET', '/user/tokens/verify', {}, signal);
    const status = String((env.result as { status?: unknown } | null)?.status ?? '');
    if (status && status !== 'active') {
      const why = status === 'expired' ? 'истёк' : 'выключен';
      throw this.fail({ status: 200, code: null, op: 'verify', detail: `token ${status}`, message: `ключ Cloudflare ${why} → ${CLOUDFLARE_TOKEN_HELP}`, transient: false });
    }
  }

  /** The zone by its name: id and status (cached for this object). */
  private async zone(zone: string, signal?: AbortSignal): Promise<Zone> {
    const known = this.zones.get(zone);
    if (known) return known;
    const env = await this.call('zone', zone, 'GET', '/zones', { query: { name: zone } }, signal);
    const list = Array.isArray(env.result) ? (env.result as Array<{ id?: unknown; name?: unknown; status?: unknown }>) : [];
    const z = list.find((x) => String(x?.name ?? '').toLowerCase() === zone && typeof x?.id === 'string');
    if (!z) {
      throw this.fail({
        status: 200,
        code: null,
        op: 'zone',
        detail: `zones?name=${zone}: ${list.length} found`,
        message: zoneHidden(zone),
        transient: false,
      });
    }
    const found = { id: String(z.id), status: String(z.status ?? '') };
    this.zones.set(zone, found);
    return found;
  }

  /** The zone of an active Cloudflare zone: records of a pending one are not what the world sees. */
  private async activeZone(zone: string, op: CloudflareOp, signal?: AbortSignal): Promise<string> {
    const z = await this.zone(zone, signal);
    if (z.status && z.status !== 'active') {
      throw this.fail({
        status: 200,
        code: null,
        op,
        detail: `zone status ${z.status}`,
        message: `зона ${zone} в Cloudflare не активна → у регистратора домена поставь серверы имён, которые дал Cloudflare; QED попробует снова сам`,
        transient: false,
      });
    }
    return z.id;
  }

  /** The key before it is kept: the token is live, and the zone with its records is seen through it. */
  async check(zone: string, signal?: AbortSignal): Promise<DnsRecord[]> {
    let refused: DnsApiError | null = null;
    try {
      await this.verify(signal);
    } catch (e) {
      if (!(e instanceof CloudflareError) || e.transient) throw e;
      // expired or disabled — said as it is; unknown to /user/tokens/verify — maybe a token of an account: the zone decides
      if (e.status === 200) throw e;
      refused = e;
    }
    try {
      const z = await this.zone(zone, signal);
      return await this.records(zone, z.id, 'list', signal);
    } catch (e) {
      if (!(e instanceof CloudflareError) || e.transient) throw e;
      if (refused && (e.status === 401 || e.status === 403 || e.status === 400)) throw refused;
      // verify took the token: a 403 now (9109 included) is a right it lacks, not a token to make anew — the same template would not help
      if (!refused && e.status === 403) {
        const message = e.op === 'zone' ? zoneHidden(zone) : `ключу Cloudflare нельзя читать записи DNS зоны ${zone} → ${CLOUDFLARE_TOKEN_HELP}, зона ${zone}`;
        throw this.fail({ status: e.status, code: e.code, op: e.op as CloudflareOp, detail: e.detail, message, transient: false });
      }
      throw e;
    }
  }

  private async records(zone: string, id: string, op: CloudflareOp, signal?: AbortSignal): Promise<DnsRecord[]> {
    const out: DnsRecord[] = [];
    for (let page = 1; page <= PAGE_LIMIT; page++) {
      const env = await this.call(op, zone, 'GET', `/zones/${encodeURIComponent(id)}/dns_records`, { query: { page: String(page), per_page: String(CLOUDFLARE_PER_PAGE) } }, signal);
      const items = Array.isArray(env.result) ? env.result : [];
      for (const it of items) {
        const r = toRecord(it, zone);
        if (r) out.push(r);
      }
      const pages = Number(env.result_info?.total_pages);
      if (!Number.isFinite(pages) || page >= pages || items.length === 0) break;
    }
    return out;
  }

  async list(zone: string, signal?: AbortSignal): Promise<DnsRecord[]> {
    return this.records(zone, await this.activeZone(zone, 'list', signal), 'list', signal);
  }

  /** The body of a record: full name, CAA as `data`, an A record outside the proxy. */
  private static body(zone: string, rec: NewDnsRecord): Record<string, unknown> {
    const type = rec.type.toUpperCase();
    const body: Record<string, unknown> = { type, name: zoneName(rec.host, zone), ttl: rec.ttl ?? CLOUDFLARE_TTL };
    if (rec.caa) body.data = { flags: rec.caa.flags, tag: rec.caa.tag, value: rec.caa.value };
    else body.content = type === 'TXT' ? quoteTxt(rec.value) : rec.value;
    if (PROXIABLE.has(type)) body.proxied = false;
    return body;
  }

  async add(zone: string, rec: NewDnsRecord, signal?: AbortSignal): Promise<string> {
    const zid = await this.activeZone(zone, 'add', signal);
    const env = await this.call('add', zone, 'POST', `/zones/${encodeURIComponent(zid)}/dns_records`, { body: CloudflareApi.body(zone, rec) }, signal);
    return String((env.result as { id?: unknown } | null)?.id ?? '');
  }

  async update(zone: string, id: string, rec: NewDnsRecord, signal?: AbortSignal): Promise<string> {
    const zid = await this.activeZone(zone, 'update', signal);
    const env = await this.call('update', zone, 'PATCH', `/zones/${encodeURIComponent(zid)}/dns_records/${encodeURIComponent(id)}`, { body: CloudflareApi.body(zone, rec) }, signal);
    return String((env.result as { id?: unknown } | null)?.id ?? id);
  }

  async remove(zone: string, id: string, signal?: AbortSignal): Promise<void> {
    const zid = await this.activeZone(zone, 'remove', signal);
    await this.call('remove', zone, 'DELETE', `/zones/${encodeURIComponent(zid)}/dns_records/${encodeURIComponent(id)}`, {}, signal);
  }
}

/**
 * A TXT value as one quoted character-string (RFC 1035): Cloudflare's API wants it so and adds the quotes itself to a
 * bare one. Up to 255 bytes — the dns-01 value is 43.
 */
export function quoteTxt(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t;
  return `"${t.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

/** A record of the listing: CAA from `data` when there is no `content`; a TXT value without its quotes. */
function toRecord(it: unknown, zone: string): DnsRecord | null {
  if (!it || typeof it !== 'object') return null;
  const o = it as { id?: unknown; type?: unknown; name?: unknown; content?: unknown; ttl?: unknown; proxied?: unknown; data?: { flags?: unknown; tag?: unknown; value?: unknown } | null };
  const id = typeof o.id === 'string' ? o.id : '';
  if (!id) return null;
  const type = String(o.type ?? '').toUpperCase();
  let value = typeof o.content === 'string' ? o.content : '';
  if (!value && type === 'CAA' && o.data && typeof o.data === 'object') value = `${Number(o.data.flags) || 0} ${String(o.data.tag ?? '')} "${String(o.data.value ?? '')}"`;
  if (type === 'TXT') value = unquote(value);
  return { id, type, host: fullHost(String(o.name ?? ''), zone), value, ttl: Number(o.ttl) || 0, proxied: o.proxied === true };
}
