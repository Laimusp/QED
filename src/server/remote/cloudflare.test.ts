/**
 * Cloudflare (cloudflare.ts): the API client against FakeCloudflare — the token only in `Authorization: Bearer`, the zone
 * by name, records page by page, A always outside the proxy (a proxied one is taken out), TXT quoted, CAA through
 * `data`, PATCH/DELETE; the check of a key (live, expired, a token of an account, no zone, a zone not active yet);
 * refusals and silence as Russian lines with `transient` right; the token never in a message, a detail or a URL; the
 * dns-01 host of dns.ts over Cloudflare.
 */
import { describe, expect, it } from 'vitest';
import {
  CLOUDFLARE,
  CLOUDFLARE_TOKEN_HELP,
  CLOUDFLARE_TTL,
  CloudflareApi,
  CloudflareError,
  cloudflareKeyProblem,
  cloudflareText,
  quoteTxt,
} from './cloudflare.js';
import { DnsApiError, DnsChallenge } from './dns.js';
import { Clock, FakeCloudflare, fetchFailed } from './_cert-fakes.test.js';

const ZONE = 'example.com';
const FQDN = '_acme-challenge.qed.example.com';
const VALUE = 'LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0';
const KEY_REFUSED = `Cloudflare не принял ключ → ${CLOUDFLARE_TOKEN_HELP}`;

function setup() {
  const clock = new Clock();
  const cf = new FakeCloudflare(clock);
  const logs: string[] = [];
  const api = new CloudflareApi({ key: cf.token, fetch: cf.fetch });
  const host = new DnsChallenge({ api, zone: ZONE, log: (l) => logs.push(l), lookup: cf.lookup(), sleep: clock.sleep });
  return { clock, cf, logs, api, host };
}

async function cfError(p: Promise<unknown>): Promise<CloudflareError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(CloudflareError);
  expect(e).toBeInstanceOf(DnsApiError);
  expect((e as CloudflareError).provider).toBe('cloudflare');
  return e as CloudflareError;
}

describe('CloudflareApi: the records', () => {
  it('the token only in the Bearer header; the zone by its name once; records page by page with full names', async () => {
    const { cf, api } = setup();
    cf.perPage = 2;
    cf.add('A', 'qed.example.com', '203.0.113.10', { ttl: 60 });
    cf.add('TXT', 'example.com', '"v=spf1 -all"');
    cf.add('MX', 'example.com', 'mx.example.com');
    cf.add('CAA', 'example.com', '0 issue "letsencrypt.org"', { data: { flags: 0, tag: 'issue', value: 'letsencrypt.org' } });
    cf.add('A', 'www.example.com', '198.51.100.1', { proxied: true });
    const all = await api.list(ZONE);
    expect(all.map((r) => [r.type, r.host, r.value, r.proxied])).toEqual([
      ['A', 'qed.example.com', '203.0.113.10', false],
      ['TXT', 'example.com', 'v=spf1 -all', false],
      ['MX', 'example.com', 'mx.example.com', false],
      ['CAA', 'example.com', '0 issue "letsencrypt.org"', false],
      ['A', 'www.example.com', '198.51.100.1', true],
    ]);
    expect(cf.ops('zones').length).toBe(1);
    expect(cf.ops('zones')[0].url.searchParams.get('name')).toBe(ZONE);
    expect(cf.ops('list').map((c) => c.url.searchParams.get('page'))).toEqual(['1', '2', '3']);
    await api.list(ZONE);
    expect(cf.ops('zones').length).toBe(1); // the zone id is kept by the object
    for (const c of cf.calls) {
      expect(c.auth).toBe(`Bearer ${cf.token}`);
      expect(c.url.href).not.toContain(cf.token);
    }
  });

  it('add: A outside the proxy with TTL 60 and the full name, TXT quoted, CAA through data; the id comes back', async () => {
    const { cf, api } = setup();
    const a = await api.add(ZONE, { type: 'A', host: 'qed', value: '203.0.113.10' });
    expect(cf.ops('add')[0].body).toEqual({ type: 'A', name: 'qed.example.com', content: '203.0.113.10', ttl: CLOUDFLARE_TTL, proxied: false });
    expect(cf.records.find((r) => r.id === a)).toMatchObject({ type: 'A', name: 'qed.example.com', ttl: 60, proxied: false });
    await api.add(ZONE, { type: 'TXT', host: '_acme-challenge.qed', value: VALUE, ttl: 60 });
    expect(cf.ops('add')[1].body).toEqual({ type: 'TXT', name: FQDN, content: `"${VALUE}"`, ttl: 60 });
    await api.add(ZONE, { type: 'CAA', host: 'qed', value: '0 issue "letsencrypt.org; validationmethods=dns-01"', caa: { flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' } });
    expect(cf.ops('add')[2].body).toEqual({ type: 'CAA', name: 'qed.example.com', ttl: 60, data: { flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' } });
    await api.add(ZONE, { type: 'A', host: '', value: '203.0.113.11' });
    expect(cf.ops('add')[3].body).toMatchObject({ name: 'example.com' });
    expect((await api.list(ZONE)).find((r) => r.type === 'TXT')?.value).toBe(VALUE);
  });

  it('update with PATCH: a proxied A record is taken out of the proxy; remove with DELETE; an unknown id is a refusal', async () => {
    const { cf, api } = setup();
    const r = cf.add('A', 'qed.example.com', '203.0.113.10', { proxied: true, ttl: 1 });
    const id = await api.update(ZONE, r.id, { type: 'A', host: 'qed', value: '203.0.113.10', ttl: 60 });
    expect(id).toBe(r.id);
    expect(cf.ops('update')[0]).toMatchObject({ method: 'PATCH' });
    expect(cf.ops('update')[0].url.pathname.endsWith(`/zones/${cf.zoneId}/dns_records/${r.id}`)).toBe(true);
    expect(cf.records[0]).toMatchObject({ proxied: false, ttl: 60, content: '203.0.113.10' });
    await api.remove(ZONE, r.id);
    expect(cf.records).toEqual([]);
    const gone = await cfError(api.remove(ZONE, r.id));
    expect(gone).toMatchObject({ status: 404, code: 81044, transient: false, message: 'Cloudflare не принял изменение записи (код 81044)' });
  });

  it('an aborted signal rejects with its reason and sends nothing', async () => {
    const { cf, api } = setup();
    const ac = new AbortController();
    const reason = new DOMException('stop', 'AbortError');
    ac.abort(reason);
    await expect(api.list(ZONE, ac.signal)).rejects.toBe(reason);
    expect(cf.calls.length).toBe(0);
  });
});

describe('CloudflareApi: the key', () => {
  it('check: a live token that sees the zone passes; it reads the token, the zone and its records', async () => {
    const { cf, api } = setup();
    await api.check(ZONE);
    expect(cf.calls.map((c) => c.route)).toEqual(['verify', 'zones', 'list']);
  });

  it('check: a token Cloudflare does not know, an expired or a disabled one — what to do', async () => {
    const { cf } = setup();
    const wrong = new CloudflareApi({ key: 'Zz9'.repeat(14), fetch: cf.fetch });
    const e = await cfError(wrong.check(ZONE));
    expect(e.message).toBe(KEY_REFUSED);
    expect(e.transient).toBe(false);
    expect(e.code).toBe(1000); // the verdict of verify, not the 403/9109 of /zones after it
    cf.tokenStatus = 'expired';
    expect((await cfError(new CloudflareApi({ key: cf.token, fetch: cf.fetch }).check(ZONE))).message).toBe(`ключ Cloudflare истёк → ${CLOUDFLARE_TOKEN_HELP}`);
    cf.tokenStatus = 'disabled';
    expect((await cfError(new CloudflareApi({ key: cf.token, fetch: cf.fetch }).check(ZONE))).message).toBe(`ключ Cloudflare выключен → ${CLOUDFLARE_TOKEN_HELP}`);
  });

  it('check: a live token that /zones refuses (403/9109) lacks a right — not «make a new token» again', async () => {
    const { cf, api } = setup();
    cf.zonesForbidden = true;
    const e = await cfError(api.check(ZONE));
    expect(e).toMatchObject({ status: 403, code: 9109, transient: false });
    expect(e.message).toBe('зоны example.com не видно этому ключу Cloudflare → выбери её в токене (Zone Resources) и добавь право Zone → Zone → Read');
    // a token verify does not know, refused by /zones the same way: the key line
    cf.tokenStatus = 'account';
    expect((await cfError(new CloudflareApi({ key: cf.token, fetch: cf.fetch }).check(ZONE))).message).toBe(KEY_REFUSED);
  });

  it('check: a token of an account (unknown to /user/tokens/verify) is taken when it sees the zone', async () => {
    const { cf, api } = setup();
    cf.tokenStatus = 'account';
    cf.add('A', 'board.' + ZONE, '192.0.2.7', { proxied: true });
    await expect(api.check(ZONE)).resolves.toMatchObject([{ type: 'A', host: 'board.' + ZONE, proxied: true }]);
  });

  it('check: the zone not seen through the token; a zone not active yet passes the check and stops the record calls', async () => {
    const { cf } = setup();
    cf.zoneVisible = false;
    const e = await cfError(new CloudflareApi({ key: cf.token, fetch: cf.fetch }).check(ZONE));
    expect(e.message).toBe('зоны example.com не видно этому ключу Cloudflare → выбери её в токене (Zone Resources) и добавь право Zone → Zone → Read');
    cf.zoneVisible = true;
    cf.zoneStatus = 'pending';
    const api = new CloudflareApi({ key: cf.token, fetch: cf.fetch });
    await api.check(ZONE);
    const p = await cfError(api.list(ZONE));
    expect(p.message).toBe('зона example.com в Cloudflare не активна → у регистратора домена поставь серверы имён, которые дал Cloudflare; QED попробует снова сам');
    expect(p.transient).toBe(false);
    expect((await cfError(api.add(ZONE, { type: 'A', host: 'qed', value: '203.0.113.10' }))).detail).toBe('zone status pending');
  });

  it('the shape of a key: a token is one word of 20+ printable characters; a Global API Key is refused with what to make instead', () => {
    expect(cloudflareKeyProblem('cf_Tok3n_0123456789abcdefghijABCDEFGHIJ')).toBeNull();
    expect(cloudflareKeyProblem('0123456789abcdef0123456789abcdef01234')).toBe(`это Global API Key Cloudflare, он открывает весь аккаунт → ${CLOUDFLARE_TOKEN_HELP}`);
    expect(cloudflareKeyProblem('short')).toBe('ключ Cloudflare — одна строка из латинских букв и цифр, без пробелов');
    expect(cloudflareKeyProblem('Bearer cf_Tok3n_0123456789abcdefghij')).toBe('ключ Cloudflare — одна строка из латинских букв и цифр, без пробелов');
    expect(CLOUDFLARE).toMatchObject({ id: 'cloudflare', label: 'Cloudflare', ttl: 60, caaViaApi: true, staleMs: 35 * 60_000 });
  });
});

describe('CloudflareApi: refusals and silence', () => {
  it('no right to change records → a line naming the zone; reading still works', async () => {
    const { cf, api } = setup();
    cf.canWrite = false;
    expect(await api.list(ZONE)).toEqual([]);
    const e = await cfError(api.add(ZONE, { type: 'A', host: 'qed', value: '203.0.113.10' }));
    expect(e).toMatchObject({ status: 403, code: 10000, transient: false });
    expect(e.message).toBe(`ключу Cloudflare нельзя менять записи DNS зоны example.com → ${CLOUDFLARE_TOKEN_HELP}, зона example.com`);
  });

  it('a token revoked mid-run: 401/10000 on the records → the key line', async () => {
    const { cf, api } = setup();
    await api.list(ZONE);
    cf.token = 'another-token-0123456789abcdefghijklmn';
    expect((await cfError(api.list(ZONE))).message).toBe(KEY_REFUSED);
  });

  it('429, 5xx, a dropped connection, a timeout, an unreadable answer: transient, with the reason in the detail', async () => {
    const { cf, api } = setup();
    cf.inject('zones', Response.json({ success: false, errors: [{ code: 971, message: 'Please wait and consider throttling your request speed' }] }, { status: 429, headers: { 'retry-after': '30' } }));
    expect(await cfError(api.list(ZONE))).toMatchObject({ status: 429, transient: true, message: 'Cloudflare просит подождать: слишком много запросов' });
    cf.inject('zones', new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await cfError(api.list(ZONE))).toMatchObject({ status: 502, transient: true, message: 'Cloudflare временно не отвечает (HTTP 502)' });
    cf.inject('zones', 'drop');
    expect(await cfError(api.list(ZONE))).toMatchObject({ status: null, code: null, transient: true, detail: 'ECONNRESET', message: 'Cloudflare не отвечает' });
    cf.inject('zones', new Response('<html>ok?</html>', { status: 200 }));
    expect(await cfError(api.list(ZONE))).toMatchObject({ transient: true, message: 'Cloudflare прислал непонятный ответ' });
    const slow = new CloudflareApi({
      key: cf.token,
      timeoutMs: 20,
      fetch: (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
    });
    expect(await cfError(slow.list(ZONE))).toMatchObject({ transient: true, detail: 'TimeoutError', message: 'Cloudflare не ответил за 0 с' });
  });

  it('a malformed header (6003 with 6111 in error_chain) is the key line', async () => {
    const { cf } = setup();
    const e = await cfError(new CloudflareApi({ key: 'x'.repeat(8), fetch: cf.fetch }).list(ZONE));
    expect(e).toMatchObject({ status: 400, code: 6003, message: KEY_REFUSED });
    expect(e.detail).toContain('6111 Invalid format for Authorization header');
  });

  it('the token never reaches a message, a detail or a stack: not from Cloudflare echoing it, not from a fetch error', async () => {
    const { cf, api } = setup();
    cf.inject('list', Response.json({ success: false, errors: [{ code: 1004, message: `bad request for ${cf.token}` }] }, { status: 400 }));
    const e1 = await cfError(api.list(ZONE));
    expect(e1.detail).toContain('***');
    const leaky = new CloudflareApi({ key: cf.token, fetch: async (input) => Promise.reject(fetchFailed(`${String(input)}?t=${cf.token}`, 'UND_ERR_CONNECT_TIMEOUT')) });
    const e2 = await cfError(leaky.list(ZONE));
    expect(e2.detail).toBe('UND_ERR_CONNECT_TIMEOUT');
    for (const e of [e1, e2]) expect(`${e.message} ${e.detail} ${e.stack ?? ''}`).not.toContain(cf.token);
  });

  it('cloudflareText: by the codes first, then the status', () => {
    expect(cloudflareText(403, [9109], 'zone', ZONE).message).toBe(KEY_REFUSED);
    expect(cloudflareText(401, [10000], 'list', ZONE).message).toBe(KEY_REFUSED);
    expect(cloudflareText(400, [6003, 6111], 'add', ZONE).message).toBe(KEY_REFUSED);
    expect(cloudflareText(403, [], 'verify', ZONE).message).toBe(KEY_REFUSED);
    expect(cloudflareText(403, [10000], 'list', ZONE).message).toBe(`ключу Cloudflare нельзя читать записи DNS зоны example.com → ${CLOUDFLARE_TOKEN_HELP}, зона example.com`);
    expect(cloudflareText(400, [81058], 'add', ZONE)).toEqual({ message: 'Cloudflare не принял изменение записи (код 81058)', transient: false });
    expect(cloudflareText(404, [7003], 'zone', ZONE)).toEqual({ message: 'Cloudflare отказал (код 7003)', transient: false });
    expect(cloudflareText(409, [], 'list', ZONE).message).toBe('Cloudflare отказал (HTTP 409)');
    expect(cloudflareText(503, [], 'add', ZONE).transient).toBe(true);
  });

  it('quoteTxt: one quoted string; an already quoted value stays as it is', () => {
    expect(quoteTxt(VALUE)).toBe(`"${VALUE}"`);
    expect(quoteTxt(`"${VALUE}"`)).toBe(`"${VALUE}"`);
    expect(quoteTxt('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
  });
});

describe('DnsChallenge over Cloudflare', () => {
  it('set stores the TXT quoted with TTL 60; an identical record is reused; a leftover of an interrupted run goes', async () => {
    const { cf, host, logs } = setup();
    cf.add('TXT', FQDN, '"Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx"');
    cf.add('TXT', FQDN, '"v=human-note"');
    const h1 = (await host.set(FQDN, VALUE)) as { id: string };
    expect(cf.records.filter((r) => r.type === 'TXT').map((r) => r.content).sort()).toEqual([`"${VALUE}"`, '"v=human-note"'].sort());
    expect(cf.records.find((r) => r.id === h1.id)).toMatchObject({ ttl: 60, content: `"${VALUE}"` });
    const h2 = (await host.set(`${FQDN}.`, VALUE)) as { id: string };
    expect(h2.id).toBe(h1.id);
    expect(cf.ops('add').length).toBe(1);
    expect(logs).toContain(`Cloudflare: убрал старую запись проверки ${FQDN}`);
    expect(logs.at(-1)).toBe(`Cloudflare: запись ${FQDN} с этим значением уже стоит`);
  });

  it('remove by id; a stale id finds the record by its value; a record already gone is quiet; no answer is heard', async () => {
    const { cf, host } = setup();
    const h = await host.set(FQDN, VALUE);
    await host.remove(h);
    expect(cf.records).toEqual([]);
    await host.set(FQDN, VALUE);
    await host.remove({ id: 'stale-id', fqdn: FQDN, value: VALUE });
    expect(cf.records).toEqual([]);
    await expect(host.remove({ id: 'stale-id', fqdn: FQDN, value: VALUE })).resolves.toBeUndefined();
    const h3 = await host.set(FQDN, VALUE);
    cf.inject('remove', 'drop');
    await expect(host.remove(h3)).rejects.toMatchObject({ transient: true, message: 'Cloudflare не отвечает' });
  });

  it('waits until both name servers show the value — asked every 10 s — then 15 s more; never published → a line after 10 min', async () => {
    const { cf, host, clock, logs } = setup();
    cf.delays = [0, 25_000];
    await host.set(FQDN, VALUE);
    await host.waitVisible(FQDN, VALUE);
    expect(clock.slept).toEqual([10_000, 10_000, 10_000, 15_000]);
    expect(logs.filter((l) => /видна у/.test(l))).toEqual([`Cloudflare: запись ${FQDN} видна у 1 из 2 серверов имён`, `Cloudflare: запись ${FQDN} видна у 2 из 2 серверов имён`]);
    const s = setup();
    s.cf.delays = [0, 60 * 60_000];
    await s.host.set(FQDN, VALUE);
    const e = await s.host.waitVisible(FQDN, VALUE).catch((x: unknown) => x as DnsApiError);
    expect(e).toBeInstanceOf(DnsApiError);
    expect((e as DnsApiError).message).toBe('Cloudflare не опубликовал запись за 10 мин');
  });
});
