/**
 * NameSilo (namesilo.ts): the API client against FakeNameSilo (URL shape, the XML-shaped JSON, reply codes → Russian
 * lines, the key kept out of every message, CAA in NameSilo's form), the dns-01 host of dns.ts over it (TXT
 * add/reuse/cleanup) and the wait for publication on every name server (delays per server, a server that never
 * answers, a stop mid-wait). The node:dns path of `systemNsLookup` runs against a real name server on 127.0.0.1.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DnsApiError, DnsChallenge, systemNsLookup, unquote } from './dns.js';
import { DNS_MAX_WAIT_MS, DNS_POLL_MS, DNS_SETTLE_MS, NAMESILO, NAMESILO_TTL, NameSiloApi, NameSiloError, isNameSiloKey, nameSiloText } from './namesilo.js';
import { Clock, FakeNameSilo, fetchFailed, startDnsServer, type DnsServer } from './_cert-fakes.test.js';

const ZONE = 'example.com';
const FQDN = '_acme-challenge.qed.example.com';
const VALUE = 'LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0';

function setup() {
  const clock = new Clock();
  const ns = new FakeNameSilo(clock);
  const logs: string[] = [];
  const api = new NameSiloApi({ key: ns.key, fetch: ns.fetch });
  const host = new DnsChallenge({ api, zone: ZONE, log: (l) => logs.push(l), lookup: ns.lookup(), sleep: clock.sleep });
  return { clock, ns, logs, api, host };
}

async function nsError(p: Promise<unknown>): Promise<DnsApiError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(DnsApiError);
  expect((e as DnsApiError).provider).toBe('namesilo');
  return e as DnsApiError;
}

describe('NameSiloApi', () => {
  it('GET https://www.namesilo.com/api/<op>?version=1&type=json&key=… with the parameters of the operation', async () => {
    const { ns, api } = setup();
    const seen: Array<{ url: URL; method: string }> = [];
    const spy = new NameSiloApi({
      key: ns.key,
      fetch: async (input, init) => {
        seen.push({ url: new URL(String(input)), method: init?.method ?? 'GET' });
        return ns.fetch(input, init);
      },
    });
    const id = await spy.add(ZONE, { type: 'TXT', host: '_acme-challenge.qed', value: VALUE });
    expect(seen[0].method).toBe('GET');
    expect(`${seen[0].url.origin}${seen[0].url.pathname}`).toBe('https://www.namesilo.com/api/dnsAddRecord');
    expect(Object.fromEntries(seen[0].url.searchParams)).toEqual({
      version: '1',
      type: 'json',
      key: ns.key,
      domain: ZONE,
      rrtype: 'TXT',
      rrhost: '_acme-challenge.qed',
      rrvalue: VALUE,
      rrttl: String(NAMESILO_TTL),
    });
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect((await api.list(ZONE))[0]).toMatchObject({ id, type: 'TXT', host: FQDN, value: VALUE, ttl: 3600 });
  });

  it('lists records whatever shape the XML-made JSON has: one object, an array, nothing; code as a string', async () => {
    const { ns, api } = setup();
    expect(await api.list(ZONE)).toEqual([]);
    ns.add('A', 'qed.example.com', '203.0.113.10');
    expect((await api.list(ZONE)).map((r) => r.value)).toEqual(['203.0.113.10']);
    ns.add('TXT', 'EXAMPLE.COM.', 'v=spf1 -all');
    ns.codeAsString = true;
    const all = await api.list(ZONE);
    expect(all.map((r) => [r.type, r.host])).toEqual([
      ['A', 'qed.example.com'],
      ['TXT', 'example.com'],
    ]);
  });

  it('reply codes become Russian lines', async () => {
    const { ns, api } = setup();
    const cases: Array<[number, string]> = [
      [110, 'NameSilo не принял ключ — проверь его: NameSilo → API Manager'],
      [112, 'это ключ дополнительного аккаунта NameSilo — нужен ключ основного аккаунта'],
      [113, 'ключ NameSilo разрешён только с другого IP — в API Manager разреши этот или сними ограничение'],
      [200, 'домена example.com нет в этом аккаунте NameSilo (или он не активен)'],
      [280, 'NameSilo не принял изменение записи'],
      [115, 'NameSilo временно не отвечает'],
      [999, 'NameSilo отказал (код 999)'],
    ];
    for (const [code, text] of cases) {
      ns.inject('dnsListRecords', { code, detail: 'whatever' });
      const e = await nsError(api.list(ZONE));
      expect(e).toBeInstanceOf(NameSiloError);
      expect(e.code).toBe(code);
      expect(e.transient).toBe(false);
      expect(e.message).toBe(text);
      expect(e.op).toBe('dnsListRecords');
      expect(nameSiloText(code, ZONE)).toBe(text);
    }
    const wrong = new NameSiloApi({ key: 'wrongkey0000000000000000', fetch: ns.fetch });
    expect((await nsError(wrong.list(ZONE))).code).toBe(110);
    expect((await nsError(api.list('other.lol'))).message).toBe('домена other.lol нет в этом аккаунте NameSilo (или он не активен)');
  });

  it('the key never reaches a message or a detail: not from NameSilo echoing it, not from a fetch error carrying the URL', async () => {
    const { ns, api } = setup();
    const e1 = await nsError(api.add(ZONE, { type: 'CAA', host: 'qed', value: '0 issue "letsencrypt.org"' }));
    expect(e1.code).toBe(280);
    expect(e1.detail).toContain('***');
    ns.inject('dnsListRecords', 'drop');
    const e2 = await nsError(api.list(ZONE));
    expect(e2.code).toBeNull();
    expect(e2.message).toBe('NameSilo не отвечает');
    expect(e2.detail).toBe('ECONNRESET');
    ns.inject('dnsListRecords', new Response(`<html>error for key=${ns.key}</html>`, { status: 200 }));
    const e3 = await nsError(api.list(ZONE));
    expect(e3.message).toBe('NameSilo прислал непонятный ответ');
    for (const e of [e1, e2, e3]) {
      expect(`${e.message} ${e.detail} ${e.stack ?? ''}`).not.toContain(ns.key);
      expect(`${e.message} ${e.detail}`).not.toContain(encodeURIComponent(ns.key));
    }
    // a fetch whose own error text has the whole URL
    const leaky = new NameSiloApi({ key: ns.key, fetch: async (input) => Promise.reject(fetchFailed(String(input), 'UND_ERR_CONNECT_TIMEOUT')) });
    const e4 = await nsError(leaky.list(ZONE));
    expect(`${e4.message} ${e4.detail}`).not.toContain(ns.key);
    expect(e4.detail).toBe('UND_ERR_CONNECT_TIMEOUT');
  });

  it('HTTP errors and replies without a code', async () => {
    const { ns, api } = setup();
    ns.inject('dnsListRecords', new Response('busy', { status: 503 }));
    expect((await nsError(api.list(ZONE))).message).toBe('NameSilo ответил ошибкой HTTP 503');
    ns.inject('dnsListRecords', Response.json({ reply: { detail: 'no code' } }));
    expect((await nsError(api.list(ZONE))).message).toBe('NameSilo прислал непонятный ответ');
  });

  it('an aborted signal rejects with its reason and sends nothing', async () => {
    const { ns, api } = setup();
    const ac = new AbortController();
    const reason = new DOMException('stop', 'AbortError');
    ac.abort(reason);
    await expect(api.list(ZONE, ac.signal)).rejects.toBe(reason);
    expect(ns.calls.length).toBe(0);
  });

  it('update gives the record a new id (as NameSilo does); delete of an unknown id is a 280 refusal', async () => {
    const { ns, api } = setup();
    const r = ns.add('A', 'qed.example.com', '1.2.3.4');
    const id = await api.update(ZONE, r.id, { host: 'qed', value: '203.0.113.10' });
    expect(id).not.toBe('');
    expect(ns.records[0]).toMatchObject({ id, value: '203.0.113.10', host: 'qed.example.com' });
    expect((await nsError(api.remove(ZONE, 'nope'))).code).toBe(280);
  });

  it('CAA in the form of NameSilo `<flags>:<tag>:<value>`; check() reads the zone; the profile', async () => {
    const { ns, api } = setup();
    ns.acceptCaa = true;
    await api.add(ZONE, { type: 'CAA', host: 'qed', value: 'ignored', caa: { flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' } });
    expect(ns.ops('dnsAddRecord')[0].params).toMatchObject({ rrtype: 'CAA', rrhost: 'qed', rrvalue: '0:issue:letsencrypt.org; validationmethods=dns-01', rrttl: '3600' });
    await api.check(ZONE);
    expect(ns.ops('dnsListRecords').length).toBe(1);
    await expect(new NameSiloApi({ key: 'wrongkey0000000000000000', fetch: ns.fetch }).check(ZONE)).rejects.toThrow('NameSilo не принял ключ');
    expect(NAMESILO).toMatchObject({ id: 'namesilo', label: 'NameSilo', ttl: 3600, pollMs: DNS_POLL_MS, maxWaitMs: DNS_MAX_WAIT_MS, settleMs: DNS_SETTLE_MS, staleMs: 75 * 60_000 });
    expect(NAMESILO.keyProblem('a1b2c3d4e5f60718293a4b5c')).toBeNull();
    expect(NAMESILO.keyProblem('two words here')).toBe('ключ NameSilo — одна строка из латинских букв и цифр, без пробелов');
  });

  it('keys: one word of printable ASCII; TXT values without quotes', () => {
    expect(isNameSiloKey('a1b2c3d4e5f60718293a4b5c')).toBe(true);
    expect(isNameSiloKey('short')).toBe(false);
    expect(isNameSiloKey('has space inside 1234')).toBe(false);
    expect(isNameSiloKey('ключключключключ')).toBe(false);
    expect(unquote('"abc"')).toBe('abc');
    expect(unquote(' abc ')).toBe('abc');
    expect(unquote('"')).toBe('"');
  });
});

describe('DnsChallenge over NameSilo: the TXT record', () => {
  it('set puts TXT at the host relative to the zone with TTL 3600; an identical record is reused', async () => {
    const { ns, host, logs } = setup();
    const h1 = (await host.set(FQDN, VALUE)) as { id: string };
    expect(ns.ops('dnsAddRecord')[0].params).toMatchObject({ rrtype: 'TXT', rrhost: '_acme-challenge.qed', rrvalue: VALUE, rrttl: '3600' });
    const h2 = (await host.set(`${FQDN}.`, VALUE)) as { id: string };
    expect(h2.id).toBe(h1.id);
    expect(ns.ops('dnsAddRecord').length).toBe(1);
    expect(logs.at(-1)).toMatch(/уже стоит/);
  });

  it('set removes leftovers of an interrupted run (other ACME-shaped values on the name) and keeps other TXT', async () => {
    const { ns, host } = setup();
    ns.add('TXT', FQDN, 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx');
    ns.add('TXT', FQDN, 'v=human-note');
    ns.add('TXT', 'qed.example.com', 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx');
    await host.set(FQDN, VALUE);
    const left = ns.records.filter((r) => r.type === 'TXT').map((r) => `${r.host}=${r.value}`);
    expect(left.sort()).toEqual([`${FQDN}=${VALUE}`, `${FQDN}=v=human-note`, 'qed.example.com=Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx'].sort());
  });

  it('remove by id; a stale id finds the record by value; a record already gone is quiet', async () => {
    const { ns, host, api } = setup();
    const h = await host.set(FQDN, VALUE);
    await host.remove(h);
    expect(ns.records).toEqual([]);
    const h2 = (await host.set(FQDN, VALUE)) as { id: string };
    await api.update(ZONE, h2.id, { host: '_acme-challenge.qed', value: VALUE }); // NameSilo gave it a new id
    await host.remove(h2);
    expect(ns.records).toEqual([]);
    await expect(host.remove(h2)).resolves.toBeUndefined();
    await expect(host.remove('not a handle')).resolves.toBeUndefined();
  });

  it('a name outside the zone is refused', async () => {
    const { host } = setup();
    await expect(host.set('_acme-challenge.qed.example.org', VALUE)).rejects.toThrow(/не в зоне example\.com/);
  });
});

describe('DnsChallenge over NameSilo: waiting for publication', () => {
  const total = (c: Clock): number => c.slept.reduce((a, b) => a + b, 0);

  it('waits until every name server shows the value, then 30 s more', async () => {
    const { ns, host, clock, logs } = setup();
    ns.delays = [0, 5 * 60_000, 12 * 60_000];
    await host.set(FQDN, VALUE);
    await host.waitVisible(FQDN, VALUE);
    const polls = Math.ceil((12 * 60_000) / DNS_POLL_MS);
    expect(total(clock)).toBe(polls * DNS_POLL_MS + DNS_SETTLE_MS);
    expect(clock.slept.at(-1)).toBe(DNS_SETTLE_MS);
    expect(logs.filter((l) => /видна у/.test(l))).toEqual([
      `NameSilo: запись ${FQDN} видна у 1 из 3 серверов имён`,
      `NameSilo: запись ${FQDN} видна у 2 из 3 серверов имён`,
      `NameSilo: запись ${FQDN} видна у 3 из 3 серверов имён`,
    ]);
  });

  it('never published on one server: gives up after 30 min with a Russian line', async () => {
    const { ns, host, clock } = setup();
    ns.delays = [0, 0, 40 * 60_000];
    await host.set(FQDN, VALUE);
    const e = await nsError(host.waitVisible(FQDN, VALUE));
    expect(e.message).toBe('NameSilo не опубликовал запись за 30 мин');
    expect(e.detail).toMatch(/visible on 2\/3/);
    expect(total(clock)).toBe(DNS_MAX_WAIT_MS);
  });

  it('a name server that never answers does not block: after 30 min the ones that answer are enough', async () => {
    const { ns, host, clock, logs } = setup();
    ns.down.add('10.0.0.3');
    await host.set(FQDN, VALUE);
    await host.waitVisible(FQDN, VALUE);
    expect(total(clock)).toBe(DNS_MAX_WAIT_MS + DNS_SETTLE_MS);
    expect(logs.some((l) => /1 из 3 серверов имён не отвечают/.test(l))).toBe(true);
  });

  it('name servers unknown for a while: asked again, said once in the journal', async () => {
    const { ns, host, logs } = setup();
    ns.nsFailures = 3;
    await host.set(FQDN, VALUE);
    await host.waitVisible(FQDN, VALUE);
    expect(logs.filter((l) => /не узнать/.test(l)).length).toBe(1);
  });

  it('no name servers ever: gives up after 30 min', async () => {
    const { ns, host } = setup();
    ns.nsFailures = Number.POSITIVE_INFINITY;
    await host.set(FQDN, VALUE);
    expect((await nsError(host.waitVisible(FQDN, VALUE))).message).toBe('NameSilo не опубликовал запись за 30 мин');
  });

  it('a stop while waiting rejects with the reason at once', async () => {
    const { ns, host, clock } = setup();
    ns.delays = [0, 0, 20 * 60_000];
    await host.set(FQDN, VALUE);
    const ac = new AbortController();
    const reason = new DOMException('stop', 'AbortError');
    clock.onSleep = () => ac.abort(reason);
    await expect(host.waitVisible(FQDN, VALUE, ac.signal)).rejects.toBe(reason);
    expect(clock.slept.length).toBe(1);
  });
});

describe('systemNsLookup against a real name server on 127.0.0.1', () => {
  let server: DnsServer;
  beforeAll(async () => {
    server = await startDnsServer((name, type) => {
      if (name === FQDN && type === 16) return { txt: [[VALUE.slice(0, 20), VALUE.slice(20)], ['other']] };
      if (name === FQDN) return {};
      if (name === 'refused.example.com') return { rcode: 5 };
      return undefined;
    });
  });
  afterAll(async () => server.close());

  it('TXT straight from the server: chunks joined; no data and no name → []; a refusing server → an error', async () => {
    const lookup = systemNsLookup({ timeoutMs: 1000 });
    expect(await lookup.txtAt(server.address, FQDN)).toEqual([VALUE, 'other']);
    expect(await lookup.txtAt(server.address, '_acme-challenge.none.example.com')).toEqual([]);
    await expect(lookup.txtAt(server.address, 'refused.example.com')).rejects.toBeTruthy();
    expect(server.queries.some((q) => q.name === FQDN && q.type === 16)).toBe(true);
  });
});
