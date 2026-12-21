/**
 * CertManager (cert.ts) end to end against FakeAcme + FakeNameSilo / FakeCloudflare + FakePublicDns in a temporary
 * QED_HOME: the setup after the key at either registrar, a restart, renewal at 2/3, a certificate that expired while
 * the PC was off, damaged files, the key file of the time before T-186 (namesilo.json), the retry plan (1 h, 3 h, 12 h,
 * a day; Retry-After), two «Получить сейчас» at once, a stop mid-issue, a dropped connection, a record NameSilo never
 * publishes, refusals of the registrar, another QED process holding the issuing, the DNS and CAA checks (also through
 * node:dns against a real name server on 127.0.0.1). The registrar's key never reaches the journal.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DnsProviderId } from '../../shared/api.js';
import type { RemoteHttps } from '../../shared/remote.js';
import { ACME_STEP } from './acme.js';
import { CertManager, LOCK_RECHECK_MS, RETRY_DELAYS_MS, cloudflareAddedCaa, fmtTime, judgeCaa, renewDue, stepARecord, stepDnsWait, systemPublicDns, type CaaAnswer } from './cert.js';
import { CLOUDFLARE, CLOUDFLARE_TOKEN_HELP } from './cloudflare.js';
import { NAMESILO } from './namesilo.js';
import { CLOUDFLARE_AUTO_CAA, Clock, FakeAcme, FakeCloudflare, FakeNameSilo, FakePublicDns, selfSigned, startDnsServer } from './_cert-fakes.test.js';

const STEP_A_RECORD = stepARecord(NAMESILO);
const STEP_NAMESILO_WAIT = stepDnsWait(NAMESILO);

const CFG: RemoteHttps = { vps: '203.0.113.10', domain: 'qed.example.com', zone: 'example.com', listen: 42443 };
const DAY = 86_400_000;
const HOUR = 3_600_000;
const homes: string[] = [];
afterAll(() => {
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

interface World {
  home?: string;
  clock?: Clock;
  /** whose key setUp saves (default NameSilo) */
  provider?: DnsProviderId;
  ns?: FakeNameSilo;
  cf?: FakeCloudflare;
  acme?: FakeAcme;
  pub?: FakePublicDns;
  cfg?: RemoteHttps;
  directory?: string;
  fetch?: typeof fetch;
}

function harness(w: World = {}) {
  const home = w.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'qed-cert-'));
  if (!w.home) homes.push(home);
  const clock = w.clock ?? new Clock();
  const provider = w.provider ?? 'namesilo';
  const ns = w.ns ?? new FakeNameSilo(clock);
  const cf = w.cf ?? new FakeCloudflare(clock);
  const acme = w.acme ?? new FakeAcme({ txt: (f) => (provider === 'cloudflare' ? cf.visibleEverywhere(f) : ns.visibleEverywhere(f)), now: clock.now });
  const pub = w.pub ?? new FakePublicDns();
  const logs: string[] = [];
  const fetchFn: typeof fetch =
    w.fetch ??
    ((input, init) =>
      String(input).startsWith('https://www.namesilo.com/') ? ns.fetch(input, init) : String(input).startsWith(`${FakeCloudflare.base}/`) ? cf.fetch(input, init) : acme.fetch(input, init));
  const env = { QED_HOME: home };
  const mgr = new CertManager(w.cfg ?? CFG, {
    env,
    log: (l) => logs.push(l),
    fetch: fetchFn,
    now: clock.now,
    directory: w.directory ?? acme.directoryUrl,
    dns: { lookup: provider === 'cloudflare' ? cf.lookup() : ns.lookup(), pub },
    sleep: clock.sleep,
  });
  const events = { changes: 0, steps: [] as string[], states: [] as string[] };
  mgr.on('change', () => {
    events.changes++;
    const i = mgr.info();
    if (i.step && events.steps.at(-1) !== i.step) events.steps.push(i.step);
    if (events.states.at(-1) !== i.state) events.states.push(i.state);
  });
  const dir = path.join(home, 'remote');
  const files = {
    dir,
    acme: path.join(dir, 'acme.json'),
    dnsKey: path.join(dir, 'dns.json'),
    /** the key file before T-186 */
    legacyKey: path.join(dir, 'namesilo.json'),
    cert: path.join(dir, 'tls', 'cert.pem'),
    certKey: path.join(dir, 'tls', 'key.pem'),
    lock: path.join(dir, 'acme.lock'),
  };
  const world: Required<Omit<World, 'cfg' | 'directory' | 'fetch'>> = { home, clock, provider, ns, cf, acme, pub };
  const key = provider === 'cloudflare' ? cf.token : ns.key;
  return { home, clock, provider, key, ns, cf, acme, pub, logs, mgr, events, files, world, fetch: fetchFn };
}

type H = ReturnType<typeof harness>;

/** The key is kept and the setup run is over. */
async function setUp(h: H): Promise<void> {
  await h.mgr.setDnsKey(h.key, h.provider);
  await h.mgr.whenIdle();
}

const read = (f: string): string => fs.readFileSync(f, 'utf8');
const acmeJson = (h: H): Record<string, unknown> => JSON.parse(read(h.files.acme)) as Record<string, unknown>;
const txt = (h: H) => h.ns.records.filter((r) => r.type === 'TXT');
const noKeyIn = (h: H): void => {
  const all = h.logs.join('\n');
  for (const key of [h.ns.key, h.cf.token]) {
    expect(all).not.toContain(key);
    expect(all).not.toContain(encodeURIComponent(key));
    expect(JSON.stringify(h.mgr.info())).not.toContain(key);
  }
};

describe('CertManager: the setup after the key', () => {
  it('manual DNS uses the configured ACME directory, exposes TXT only while needed and never calls the registrar', async () => {
    const h = harness({ cfg: { ...CFG, manual_dns: true, acme_url: 'https://acme.test/dir' }, directory: 'https://unused.example.org/dir' });
    await expect(h.mgr.setDnsKey(h.key, 'namesilo')).rejects.toThrow(/ручная/);
    const seen: string[] = [];
    h.mgr.on('change', () => {
      const current = h.mgr.dnsChallenge();
      if (!current || seen.includes(current.value)) return;
      seen.push(current.value);
      h.ns.add('TXT', current.name, current.value);
    });
    await h.mgr.renewNow();
    await h.mgr.whenIdle();
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null });
    expect(seen).toHaveLength(1);
    expect([...h.logs, ...h.events.steps].join(' ')).not.toContain("Let's Encrypt");
    expect(h.mgr.dnsChallenge()).toBeNull();
    expect(h.ns.calls).toEqual([]);
    expect(h.mgr.caaRecords()).toEqual([]);
    expect(h.mgr.hasDnsKey()).toBe(false);
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
  });

  it('a wrong key is refused and not kept; the right one: account → certificate → new A record, TXT gone, CAA tried once', async () => {
    const h = harness();
    expect(h.mgr.info()).toEqual({ state: 'none', not_after: null, renew_at: null, step: null, problem: null });
    expect(h.mgr.tls()).toBeNull();
    expect(h.mgr.caaRecords()).toEqual([]);
    await expect(h.mgr.setDnsKey('wrongkey0000000000000000', 'namesilo')).rejects.toThrow('NameSilo не принял ключ — проверь его: NameSilo → API Manager');
    await expect(h.mgr.setDnsKey('two words', 'namesilo')).rejects.toThrow('ключ NameSilo — одна строка из латинских букв и цифр, без пробелов');
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
    expect(h.mgr.hasDnsKey()).toBe(false);

    await h.mgr.setDnsKey(`  ${h.ns.key}\n`, 'namesilo');
    expect(h.mgr.hasDnsKey()).toBe(true);
    await h.mgr.whenIdle();

    expect(h.ns.records.filter((r) => r.type === 'A')).toMatchObject([{ host: 'qed.example.com', value: CFG.vps, ttl: 3600 }]);
    expect(h.ns.ops('dnsAddRecord').find((c) => c.params.rrtype === 'A')?.params).toMatchObject({ rrhost: 'qed', rrvalue: CFG.vps, rrttl: '3600' });
    const info = h.mgr.info();
    expect(info.state).toBe('valid');
    expect(info.step).toBeNull();
    expect(info.problem).toBeNull();
    const tls = h.mgr.tls()!;
    const leaf = new crypto.X509Certificate(tls.cert);
    expect(leaf.checkHost(CFG.domain)).toBe(CFG.domain);
    expect(leaf.checkPrivateKey(crypto.createPrivateKey(tls.key))).toBe(true);
    expect(read(h.files.cert)).toBe(tls.cert);
    expect(read(h.files.certKey)).toBe(tls.key);
    expect(info.not_after).toBe(leaf.validToDate.toISOString());
    expect(info.renew_at).toBe(renewDue(leaf.validFromDate, leaf.validToDate).toISOString());
    expect(txt(h)).toEqual([]);

    const aj = acmeJson(h);
    expect(aj).toMatchObject({ version: 1, directory: h.acme.directoryUrl, cert_directory: h.acme.directoryUrl, caa: { account: aj.url, via: 'manual' } });
    expect(aj.url).toMatch(/^https:\/\/acme\.test\/acct\/\d+$/);
    expect(aj.retry).toBeUndefined();
    expect(h.ns.ops('dnsAddRecord').filter((c) => c.params.rrtype === 'CAA').length).toBe(1);
    expect(h.mgr.caaRecords()).toEqual([
      { host: 'qed', flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' },
      { host: 'qed', flags: 0, tag: 'issuewild', value: ';' },
    ]);

    expect(h.events.steps).toEqual([STEP_A_RECORD, ACME_STEP.account, ACME_STEP.order, ACME_STEP.dnsSet, STEP_NAMESILO_WAIT, ACME_STEP.validate, ACME_STEP.finalize]);
    expect(h.events.states).toEqual(['issuing', 'valid']);
    expect(JSON.parse(read(h.files.dnsKey))).toEqual({ provider: 'namesilo', key: h.ns.key });
    expect(h.mgr.dnsProvider()).toBe('namesilo');
    expect(read(h.files.acme)).not.toContain(h.ns.key);
    expect(fs.existsSync(h.files.lock)).toBe(false);
    noKeyIn(h);
    if (process.platform !== 'win32') {
      for (const f of [h.files.dnsKey, h.files.acme, h.files.certKey]) expect(fs.statSync(f).mode & 0o777, f).toBe(0o600);
    }
  });

  it('a CAA the API takes is added once per account, with the two values the board shows', async () => {
    const h = harness();
    h.ns.acceptCaa = true;
    await setUp(h);
    const caa = h.ns.records.filter((r) => r.type === 'CAA').map((r) => r.value);
    const url = String(acmeJson(h).url);
    expect(caa).toEqual(['0:issue:letsencrypt.org; validationmethods=dns-01', '0:issuewild:;']);
    expect(acmeJson(h).caa).toEqual({ account: url, via: 'api', provider: 'namesilo', at: h.clock.now().toISOString() });
    await h.mgr.renewNow();
    await h.mgr.whenIdle();
    expect(h.ns.ops('dnsAddRecord').filter((c) => c.params.rrtype === 'CAA').length).toBe(2);
  });

  it.each([
    ['A', '192.0.2.45', 'другой адрес'],
    ['CNAME', 'elsewhere.example.', 'CNAME'],
    ['AAAA', '2001:db8::1', 'AAAA'],
  ])('refuses an occupied name (%s) before saving a key or ordering a certificate', async (type, value, reason) => {
    const h = harness();
    h.ns.add(type, CFG.domain, value);
    await expect(setUp(h)).rejects.toThrow(reason);
    expect(h.mgr.hasDnsKey()).toBe(false);
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
    expect(h.ns.calls.every((call) => call.op === 'dnsListRecords')).toBe(true);
    expect(h.acme.count('newOrder')).toBe(0);
  });

  it('leaves all addresses untouched even when one matches, on setup and renewal', async () => {
    const h = harness();
    const matching = h.ns.add('A', CFG.domain, CFG.vps);
    h.ns.add('A', CFG.zone, '192.0.2.7');
    await setUp(h);
    expect(h.mgr.info().state).toBe('valid');
    expect(h.ns.records).toContainEqual(matching);
    expect(h.ns.ops('dnsAddRecord').some((c) => c.params.rrtype === 'A')).toBe(false);
    h.ns.add('A', CFG.domain, '192.0.2.8');
    const before = structuredClone(h.ns.records);
    const count = h.ns.calls.length;
    await expect(setUp(h)).rejects.toThrow(/несколько адресов.*свободный поддомен/);
    await h.mgr.renewNow();
    await h.mgr.whenIdle();
    expect(h.mgr.info().problem).toContain('несколько адресов');
    expect(h.ns.calls.slice(count).every((call) => call.op === 'dnsListRecords')).toBe(true);
    expect(h.ns.records).toEqual(before);
    expect(h.acme.count('newOrder')).toBe(1);
  });

  it('a hand-edited or legacy setup cannot trigger automatic changes at the zone apex', async () => {
    const cfg = { ...CFG, domain: CFG.zone };
    const h = harness({ cfg });
    await expect(setUp(h)).rejects.toThrow(/основной домен.*--manual-dns/);
    fs.mkdirSync(h.files.dir, { recursive: true });
    fs.writeFileSync(h.files.dnsKey, JSON.stringify({ key: h.key, provider: h.provider }));
    const restart = harness({ ...h.world, cfg });
    await restart.mgr.checkDue();
    await restart.mgr.whenIdle();
    expect(restart.mgr.info().problem).toContain('основной домен');
    expect(h.ns.calls).toEqual([]);
    expect(h.acme.count('newOrder')).toBe(0);
  });

  it('a VPS given by name is resolved to IPv4; an IPv6 VPS is refused with a line', async () => {
    const h = harness({ cfg: { ...CFG, vps: 'vps.example.net' } });
    h.pub.names.set('vps.example.net', '203.0.113.10');
    await setUp(h);
    expect(h.ns.records.find((r) => r.type === 'A')?.value).toBe('203.0.113.10');
    const h6 = harness({ cfg: { ...CFG, vps: '2001:db8::7' } });
    await setUp(h6);
    expect(h6.mgr.info().problem).toBe('VPS задан адресом IPv6 — QED ставит только запись A (IPv4)');
    const hx = harness({ cfg: { ...CFG, vps: 'nowhere.example.net' } });
    await setUp(hx);
    expect(hx.mgr.info().problem).toBe('адрес VPS nowhere.example.net не находится в DNS');
  });
});

describe('CertManager: restart, renewal, expiry', () => {
  it('a restart reads tls/: valid at once, nothing asked; due → renewing; expired while off → issuing', async () => {
    const h = harness();
    await setUp(h);
    const first = h.mgr.tls()!.cert;
    h.mgr.stop();

    const h2 = harness(h.world);
    expect(h2.mgr.info().state).toBe('valid');
    expect(h2.mgr.tls()!.cert).toBe(first);
    expect(h2.mgr.hasDnsKey()).toBe(true);
    expect(h2.mgr.caaRecords().length).toBe(2);
    const asked = h.acme.signed.length;
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(h.acme.signed.length).toBe(asked);

    h.clock.t += 61 * DAY; // past 2/3 of 90 days
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(h2.events.states).toEqual(['renewing', 'valid']);
    expect(h2.mgr.tls()!.cert).not.toBe(first);
    expect(read(h2.files.cert)).toBe(h2.mgr.tls()!.cert);
    h2.mgr.stop();

    h.clock.t += 200 * DAY; // the PC was off past the end
    const h3 = harness(h.world);
    expect(h3.mgr.info().state).toBe('expired');
    expect(h3.mgr.tls()).not.toBeNull(); // the old pair serves until the new one, the listener stays open
    await h3.mgr.checkDue();
    await h3.mgr.whenIdle();
    expect(h3.events.states).toEqual(['issuing', 'valid']);
    expect(new crypto.X509Certificate(h3.mgr.tls()!.cert).validToDate.getTime()).toBeGreaterThan(h.clock.t);
  });

  it('expiry without a key: the state turns to expired with an event; the board is told it will not renew', async () => {
    const h = harness();
    await setUp(h);
    h.mgr.forgetDnsKey();
    h.clock.t += 61 * DAY;
    await h.mgr.checkDue();
    expect(h.mgr.info().problem).toBe('нет ключа NameSilo или Cloudflare — сертификат не продлится сам');
    expect(h.mgr.info().renew_at).toBeNull();
    const n = h.events.changes;
    h.clock.t += 40 * DAY;
    await h.mgr.checkDue();
    expect(h.mgr.info().state).toBe('expired');
    expect(h.events.changes).toBeGreaterThan(n);
  });

  it('a certificate another process or a person put into tls/ is picked up; broken files under a running server do not drop the pair in memory', async () => {
    const h = harness();
    await setUp(h);
    const other = selfSigned(CFG.domain, new Date(h.clock.t - DAY), new Date(h.clock.t + 80 * DAY));
    fs.writeFileSync(h.files.certKey, other.keyPem);
    fs.writeFileSync(h.files.cert, other.certPem);
    await h.mgr.checkDue();
    expect(h.mgr.tls()!.cert).toBe(other.certPem);
    expect(h.logs.some((l) => l.startsWith('сертификат: взял из tls/'))).toBe(true);
    fs.writeFileSync(h.files.cert, 'garbage');
    await h.mgr.checkDue();
    expect(h.mgr.tls()!.cert).toBe(other.certPem);
  });
});

describe('CertManager: damaged files', () => {
  async function withFiles(prep: (h: H) => void): Promise<H> {
    const h = harness();
    fs.mkdirSync(path.join(h.files.dir, 'tls'), { recursive: true });
    // a QED_HOME of the time before T-186: the key of NameSilo alone in namesilo.json
    fs.writeFileSync(h.files.legacyKey, JSON.stringify({ key: h.ns.key }));
    prep(h);
    const h2 = harness(h.world);
    return h2;
  }

  it('broken pem, a key from another pair, a certificate for another name: no certificate in use, a new one is issued', async () => {
    const preps: Array<[string, (h: H) => void, RegExp]> = [
      ['garbage', (h) => (fs.writeFileSync(h.files.cert, 'not a pem'), fs.writeFileSync(h.files.certKey, 'not a key')), /не читаются/],
      [
        'another key',
        (h) => {
          const a = selfSigned(CFG.domain, new Date(h.clock.t), new Date(h.clock.t + 80 * DAY));
          const b = selfSigned(CFG.domain, new Date(h.clock.t), new Date(h.clock.t + 80 * DAY));
          fs.writeFileSync(h.files.cert, a.certPem);
          fs.writeFileSync(h.files.certKey, b.keyPem);
        },
        /не подходят друг к другу/,
      ],
      [
        'another name',
        (h) => {
          const a = selfSigned('old.example.com', new Date(h.clock.t), new Date(h.clock.t + 80 * DAY));
          fs.writeFileSync(h.files.cert, a.certPem);
          fs.writeFileSync(h.files.certKey, a.keyPem);
        },
        /выписан не на qed\.example\.com/,
      ],
    ];
    for (const [why, prep, line] of preps) {
      const h = await withFiles(prep);
      expect(h.mgr.tls(), why).toBeNull();
      expect(h.mgr.info().state, why).toBe('none');
      expect(h.logs.some((l) => line.test(l)), why).toBe(true);
      await h.mgr.checkDue();
      await h.mgr.whenIdle();
      expect(h.mgr.info().state, why).toBe('valid');
      expect(new crypto.X509Certificate(read(h.files.cert)).checkPrivateKey(crypto.createPrivateKey(read(h.files.certKey))), why).toBe(true);
    }
  });

  it('a broken acme.json is moved aside and a new account made; a broken namesilo.json is moved aside and the key asked again', async () => {
    const h = await withFiles((x) => fs.writeFileSync(x.files.acme, '{"url": "https://acme.test/acct/1", "keyPem": '));
    const aside = fs.readdirSync(h.files.dir).filter((f) => f.startsWith('acme.json.bad-'));
    expect(aside.length).toBe(1);
    expect(read(path.join(h.files.dir, aside[0]))).toContain('acct/1');
    await h.mgr.checkDue();
    await h.mgr.whenIdle();
    expect(h.mgr.info().state).toBe('valid');
    expect(acmeJson(h).url).toMatch(/acct\/\d+$/);

    const k = harness();
    fs.mkdirSync(k.files.dir, { recursive: true });
    fs.writeFileSync(k.files.legacyKey, '{"key": 12');
    const k2 = harness(k.world);
    expect(k2.mgr.hasDnsKey()).toBe(false);
    expect(fs.readdirSync(k2.files.dir).some((f) => f.startsWith('namesilo.json.bad-'))).toBe(true);
    expect(k2.logs.some((l) => /сохрани ключ заново/.test(l))).toBe(true);

    // a broken dns.json goes aside too, and namesilo.json next to it is not taken instead: it may be of a registrar left since
    for (const broken of ['{"provider": "cloudflare", "key": 1', '{"provider": "other", "key": "abcdefgh12345678"}', '{"provider": "cloudflare", "key": "short"}']) {
      const d = harness();
      fs.mkdirSync(d.files.dir, { recursive: true });
      fs.writeFileSync(d.files.dnsKey, broken);
      fs.writeFileSync(d.files.legacyKey, JSON.stringify({ key: d.ns.key }));
      const d2 = harness(d.world);
      expect(d2.mgr.hasDnsKey(), broken).toBe(false);
      expect(d2.mgr.dnsProvider(), broken).toBeNull();
      const aside = fs.readdirSync(d2.files.dir).filter((f) => f.startsWith('dns.json.bad-'));
      expect(aside.length, broken).toBe(1);
      expect(d2.logs, broken).toContain(`сертификат: файл ключа регистратора испорчен — отложен как ${aside[0]}; сохрани ключ заново`);
    }

    const bad = await withFiles((x) => fs.writeFileSync(x.files.acme, JSON.stringify({ version: 1, directory: x.acme.directoryUrl, url: 'https://acme.test/acct/1', keyPem: 'nope' })));
    expect(fs.readdirSync(bad.files.dir).some((f) => f.startsWith('acme.json.bad-'))).toBe(true);
    expect(bad.mgr.caaRecords()).toEqual([]);
  });

  it('a disk that refuses tls/ keeps the issued certificate in memory', async () => {
    const h = harness();
    fs.mkdirSync(h.files.dir, { recursive: true });
    fs.writeFileSync(path.join(h.files.dir, 'tls'), 'a file where the folder should be');
    await setUp(h);
    expect(h.mgr.info().state).toBe('valid');
    expect(h.mgr.tls()).not.toBeNull();
    expect(h.logs.some((l) => /получен, но не записан в tls\//.test(l))).toBe(true);
  });
});

describe('CertManager: failures and the retry plan', () => {
  it('a failed attempt: a Russian problem, the CA words in the journal, retries in 1 h, 3 h, 12 h, then daily; the plan survives a restart', async () => {
    const h = harness();
    h.acme.failValidation = { type: 'dns', detail: 'DNS problem: SERVFAIL looking up TXT for _acme-challenge.qed.example.com' };
    await setUp(h);
    let info = h.mgr.info();
    expect(info.state).toBe('failed');
    expect(info.problem).toBe("Let's Encrypt не смог прочитать запись в DNS");
    expect(Date.parse(info.renew_at!) - h.clock.t).toBe(RETRY_DELAYS_MS[0]);
    expect(h.logs.some((l) => l.includes('SERVFAIL') && l.includes('следующая попытка'))).toBe(true);
    expect(txt(h)).toEqual([]);
    expect(acmeJson(h).retry).toMatchObject({ failures: 1, problem: info.problem });

    await h.mgr.checkDue(); // not yet
    await h.mgr.whenIdle();
    expect(h.acme.count('newOrder')).toBe(1);

    for (const want of [3 * HOUR, 12 * HOUR, 24 * HOUR, 24 * HOUR]) {
      h.clock.t = Date.parse(h.mgr.info().renew_at!);
      await h.mgr.checkDue();
      await h.mgr.whenIdle();
      expect(Date.parse(h.mgr.info().renew_at!) - h.clock.t).toBe(want);
    }
    expect(h.acme.count('newOrder')).toBe(5);
    h.mgr.stop();

    const h2 = harness(h.world);
    info = h2.mgr.info();
    expect(info.state).toBe('failed');
    expect(info.problem).toBe("Let's Encrypt не смог прочитать запись в DNS");
    expect(info.renew_at).toBe(h.mgr.info().renew_at);
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(h.acme.count('newOrder')).toBe(5);

    h.acme.failValidation = null;
    h.clock.t = Date.parse(info.renew_at!);
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(h2.mgr.info()).toMatchObject({ state: 'valid', problem: null });
    expect(acmeJson(h2).retry).toBeUndefined();
  });

  it('429 with Retry-After of 3 days: the next attempt not sooner, and the board says until when', async () => {
    const h = harness();
    h.acme.inject('newOrder', () => h.acme.problem(429, 'rateLimited', 'too many certificates already issued', { 'retry-after': String(3 * 86_400) }));
    await setUp(h);
    const info = h.mgr.info();
    const at = new Date(h.clock.t + 3 * DAY);
    expect(info.renew_at).toBe(at.toISOString());
    expect(info.problem).toBe(`Let's Encrypt просит подождать до ${fmtTime(at)}`);
  });

  it('a renewal that fails keeps the certificate in use: valid with a problem and the retry time', async () => {
    const h = harness();
    await setUp(h);
    h.clock.t += 61 * DAY;
    h.acme.failValidation = { type: 'unauthorized', detail: 'Incorrect TXT record' };
    await h.mgr.checkDue();
    await h.mgr.whenIdle();
    const info = h.mgr.info();
    expect(info.state).toBe('valid');
    expect(info.problem).toBe("Let's Encrypt не увидел в DNS нужную запись");
    expect(Date.parse(info.renew_at!) - h.clock.t).toBe(RETRY_DELAYS_MS[0]);
    expect(h.mgr.tls()).not.toBeNull();
  });

  it('a dropped connection mid-order: «не отвечает», then the next attempt goes through', async () => {
    const h = harness();
    h.acme.inject('finalize', 'drop', 'drop', 'drop');
    await setUp(h);
    expect(h.mgr.info()).toMatchObject({ state: 'failed', problem: "Let's Encrypt не отвечает" });
    expect(h.acme.issued).toBe(0);
    h.clock.t = Date.parse(h.mgr.info().renew_at!);
    await h.mgr.checkDue();
    await h.mgr.whenIdle();
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null });
  });

  it('a record NameSilo never publishes: the attempt ends after 30 min; Let\'s Encrypt is never asked to check', async () => {
    const h = harness();
    h.ns.delays = [0, 0, 999 * 60_000];
    await setUp(h);
    expect(h.mgr.info()).toMatchObject({ state: 'failed', problem: 'NameSilo не опубликовал запись за 30 мин' });
    expect(h.acme.count('chall')).toBe(0);
    expect(h.acme.validations).toEqual([]);
    expect(txt(h)).toEqual([]);
  });

  it('NameSilo refusals and silence during the run say what is wrong; the key stays out of every line', async () => {
    const h = harness();
    h.ns.inject('dnsAddRecord', { code: 280, detail: `Invalid record for key ${'x'}` });
    await setUp(h);
    expect(h.mgr.info().problem).toBe('NameSilo не принял изменение записи');
    const h2 = harness();
    h2.ns.inject('dnsAddRecord', 'drop');
    await setUp(h2);
    expect(h2.mgr.info().problem).toBe('NameSilo не отвечает');
    noKeyIn(h);
    noKeyIn(h2);
  });

  it('leftovers of an interrupted run in DNS are cleaned by the next run', async () => {
    const h = harness();
    h.ns.add('TXT', '_acme-challenge.qed.example.com', crypto.randomBytes(32).toString('base64url'));
    await setUp(h);
    expect(h.mgr.info().state).toBe('valid');
    expect(txt(h)).toEqual([]);
  });

  it('a deactivated account: a new account with a new key in the same run; CAA is offered for the new account', async () => {
    const h = harness();
    await setUp(h);
    const before = acmeJson(h);
    h.acme.deactivate(String(before.url));
    await h.mgr.renewNow();
    await h.mgr.whenIdle();
    const after = acmeJson(h);
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null });
    expect(after.url).not.toBe(before.url);
    expect(after.keyPem).not.toBe(before.keyPem);
    expect(after.caa).toEqual({ account: after.url, via: 'manual', provider: 'namesilo' });
    expect(h.mgr.caaRecords()[0].value).toBe('letsencrypt.org; validationmethods=dns-01');
  });

  it('another ACME server (staging → production): a new account there and a new certificate', async () => {
    const h = harness();
    await setUp(h);
    const prod = new FakeAcme({ txt: (f) => h.ns.visibleEverywhere(f), now: h.clock.now, base: 'https://acme-prod.test' });
    const fetchBoth: typeof fetch = (input, init) => (String(input).startsWith(prod.base) ? prod.fetch(input, init) : h.fetch(input, init));
    h.mgr.stop();
    const h2 = harness({ ...h.world, directory: prod.directoryUrl, fetch: fetchBoth });
    expect(h2.mgr.caaRecords()).toEqual([]); // the account belongs to the other server
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(prod.issued).toBe(1);
    expect(acmeJson(h2)).toMatchObject({ directory: prod.directoryUrl, cert_directory: prod.directoryUrl });
    expect(String(acmeJson(h2).url).startsWith(prod.base)).toBe(true);
  });
});

describe('CertManager: concurrency and stopping', () => {
  it('two «Получить сейчас» at once → one issue; during a run that issues anyway → joined', async () => {
    const h = harness();
    await setUp(h);
    expect(h.acme.count('newOrder')).toBe(1);
    await Promise.all([h.mgr.renewNow(), h.mgr.renewNow()]);
    await h.mgr.whenIdle();
    expect(h.acme.count('newOrder')).toBe(2);
    h.clock.t += 61 * DAY;
    await h.mgr.checkDue(); // a renewal starts
    await h.mgr.renewNow(); // joins it
    await h.mgr.whenIdle();
    expect(h.acme.count('newOrder')).toBe(3);
  });

  it('«Получить сейчас» during a run that does not issue: one more run, forced', async () => {
    const h = harness();
    await setUp(h);
    await h.mgr.setDnsKey(h.ns.key, 'namesilo'); // a setup run: the certificate is valid, nothing to issue
    await h.mgr.renewNow();
    await h.mgr.whenIdle(); // waits for the queued run too
    expect(h.acme.count('newOrder')).toBe(2);
  });

  it('a listener that throws does not break the issuing', async () => {
    const h = harness();
    h.mgr.on('change', () => {
      throw new Error('listener bug');
    });
    await setUp(h);
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null });
    expect(h.logs.some((l) => l.includes('обработчик изменений упал — listener bug'))).toBe(true);
  });

  it('«Удалить» pressed while a new key is being checked wins: the key is not saved', async () => {
    const h = harness();
    let mgr: CertManager | null = null;
    const slow: typeof fetch = async (input, init) => {
      mgr?.forgetDnsKey(); // the person removes the key while NameSilo answers
      return h.fetch(input, init);
    };
    const h2 = harness({ ...h.world, fetch: slow });
    mgr = h2.mgr;
    await expect(h2.mgr.setDnsKey(h.ns.key, 'namesilo')).rejects.toThrow('ключ NameSilo не сохранён: его удалили или заменили, пока шла проверка');
    expect(fs.existsSync(h2.files.dnsKey)).toBe(false);
    expect(h2.mgr.hasDnsKey()).toBe(false);
  });

  it('stop() while waiting for DNS: the run ends, the TXT goes, no problem, no retry, no events after it', async () => {
    const h = harness();
    h.ns.delays = [0, 0, 10 * 60_000];
    let atStop = -1;
    h.clock.onSleep = () => {
      if (h.mgr.info().step === STEP_NAMESILO_WAIT && atStop < 0) {
        h.mgr.stop();
        atStop = h.events.changes;
      }
    };
    await h.mgr.setDnsKey(h.ns.key, 'namesilo');
    await h.mgr.whenIdle();
    expect(atStop).toBeGreaterThan(0);
    expect(h.events.changes).toBe(atStop);
    expect(txt(h)).toEqual([]);
    expect(h.acme.count('chall')).toBe(0);
    expect(h.mgr.info().problem).toBeNull();
    expect(fs.existsSync(h.files.acme) ? acmeJson(h).retry : undefined).toBeUndefined();
    expect(h.logs).toContain('сертификат: получение прервано');
    expect(fs.existsSync(h.files.lock)).toBe(false);
    await expect(h.mgr.renewNow()).rejects.toThrow('сервер останавливается');
    await expect(h.mgr.setDnsKey(h.ns.key, 'namesilo')).rejects.toThrow('сервер останавливается');
  });

  it.each(['dnsKey', 'legacyKey'] as const)('forgetDnsKey: a locked %s cannot silently restore a key on restart', (locked) => {
    const h = harness({ provider: 'cloudflare' });
    fs.mkdirSync(h.files.dir, { recursive: true });
    fs.writeFileSync(h.files.legacyKey, JSON.stringify({ key: h.ns.key }));
    fs.writeFileSync(h.files.dnsKey, JSON.stringify({ provider: 'cloudflare', key: h.cf.token }));
    const current = harness(h.world);
    const remove = fs.rmSync;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((file, opts) => {
      if (file === h.files[locked]) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      remove(file, opts);
    });
    try {
      expect(() => current.mgr.forgetDnsKey()).toThrow(/ключ регистратора не удалён/);
      expect(current.mgr.hasDnsKey()).toBe(true);
      expect(current.mgr.dnsProvider()).toBe('cloudflare');
      expect(JSON.parse(read(h.files.dnsKey)).key).toBe(h.cf.token);
      expect(current.logs.join(' ')).not.toContain('ключ Cloudflare удалён');
      noKeyIn(current);
      expect(harness(h.world).mgr.dnsProvider()).toBe('cloudflare');
    } finally {
      spy.mockRestore();
    }
    current.mgr.forgetDnsKey();
    current.mgr.forgetDnsKey();
    expect(current.mgr.hasDnsKey()).toBe(false);
    expect(fs.existsSync(h.files.legacyKey)).toBe(false);
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
    expect(harness(h.world).mgr.hasDnsKey()).toBe(false);
  });

  it('forgetDnsKey: the file goes, renewNow refuses, no renewal is planned; a run in progress stops and cleans up', async () => {
    const h = harness();
    await setUp(h);
    h.mgr.forgetDnsKey();
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
    expect(h.mgr.hasDnsKey()).toBe(false);
    expect(h.mgr.info().renew_at).toBeNull();
    await expect(h.mgr.renewNow()).rejects.toThrow('сначала сохрани ключ NameSilo или Cloudflare — без него сертификат не получить');

    const r = harness();
    r.ns.delays = [0, 0, 10 * 60_000];
    r.clock.onSleep = () => {
      if (r.mgr.info().step === STEP_NAMESILO_WAIT && r.mgr.hasDnsKey()) r.mgr.forgetDnsKey();
    };
    await setUp(r);
    expect(txt(r)).toEqual([]);
    expect(r.mgr.info().problem).toBeNull();
    expect(r.acme.count('chall')).toBe(0);
  });

  it('another QED process holding the issuing: no issue now, a look again in 15 min; a leftover lock is taken over', async () => {
    const h = harness();
    fs.mkdirSync(h.files.dir, { recursive: true });
    fs.writeFileSync(h.files.lock, JSON.stringify({ pid: process.ppid, at: h.clock.now().toISOString() }));
    await setUp(h);
    expect(h.acme.count('newOrder')).toBe(0);
    expect(h.mgr.info()).toMatchObject({ state: 'none', problem: null });
    expect(h.logs.some((l) => l.includes(`другой процесс QED (pid ${process.ppid})`))).toBe(true);
    await h.mgr.checkDue(); // before 15 min: still waiting
    await h.mgr.whenIdle();
    expect(h.acme.count('newOrder')).toBe(0);
    fs.writeFileSync(h.files.lock, JSON.stringify({ pid: 2_147_483_646, at: h.clock.now().toISOString() })); // its process is gone
    h.clock.t += LOCK_RECHECK_MS;
    await h.mgr.checkDue();
    await h.mgr.whenIdle();
    expect(h.mgr.info().state).toBe('valid');
    expect(fs.existsSync(h.files.lock)).toBe(false);
  });

  it('start() plans the first check on a timer that does not hold the process; stop() clears it', async () => {
    const h = harness();
    await setUp(h);
    const asked = h.acme.signed.length;
    h.mgr.start();
    h.mgr.start();
    await new Promise((r) => setTimeout(r, 20));
    await h.mgr.whenIdle();
    expect(h.acme.signed.length).toBe(asked);
    expect(h.logs.some((l) => l.startsWith('сертификат: qed.example.com, действует до'))).toBe(true);
    h.mgr.stop();
    h.mgr.stop();
  });
});

describe('CertManager at Cloudflare (T-186)', () => {
  it('the key of Cloudflare: A outside the proxy with TTL 60 → account → certificate, TXT gone, CAA put through data; dns.json keeps whose key', async () => {
    const h = harness({ provider: 'cloudflare' });
    await expect(h.mgr.setDnsKey('Zz9'.repeat(14), 'cloudflare')).rejects.toThrow(`Cloudflare не принял ключ → ${CLOUDFLARE_TOKEN_HELP}`);
    await expect(h.mgr.setDnsKey('0123456789abcdef0123456789abcdef01234', 'cloudflare')).rejects.toThrow('это Global API Key Cloudflare');
    expect(fs.existsSync(h.files.dnsKey)).toBe(false);
    expect(h.mgr.hasDnsKey()).toBe(false);

    await setUp(h);
    expect(h.mgr.dnsProvider()).toBe('cloudflare');
    expect(JSON.parse(read(h.files.dnsKey))).toEqual({ provider: 'cloudflare', key: h.cf.token });
    expect(h.cf.records.filter((r) => r.type === 'A')).toMatchObject([{ name: 'qed.example.com', content: CFG.vps, ttl: 60, proxied: false }]);
    expect(h.cf.ops('add').find((c) => c.body?.type === 'A')?.body).toEqual({ type: 'A', name: 'qed.example.com', content: CFG.vps, ttl: 60, proxied: false });
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null, step: null });
    expect(h.cf.records.filter((r) => r.type === 'TXT')).toEqual([]);
    // the TXT went to Cloudflare quoted and Let's Encrypt saw the value itself
    expect(h.cf.ops('add').filter((c) => c.body?.type === 'TXT').map((c) => String(c.body?.content))).toEqual([expect.stringMatching(/^"[A-Za-z0-9_-]{43}"$/)]);
    expect(h.cf.records.filter((r) => r.type === 'CAA').map((r) => r.content)).toEqual(['0 issue "letsencrypt.org; validationmethods=dns-01"', '0 issuewild ";"']);
    const aj = acmeJson(h);
    expect(aj.caa).toEqual({ account: aj.url, via: 'api', provider: 'cloudflare', at: h.clock.now().toISOString() });
    expect(h.events.steps).toEqual([stepARecord(CLOUDFLARE), ACME_STEP.account, ACME_STEP.order, ACME_STEP.dnsSet, stepDnsWait(CLOUDFLARE), ACME_STEP.validate, ACME_STEP.finalize]);
    expect(stepDnsWait(CLOUDFLARE)).toBe('жду, пока Cloudflare опубликует запись — до 5 мин');
    expect(h.logs).toContain(`Cloudflare: адрес qed.example.com → ${CFG.vps} поставлен`);
    expect(h.logs).toContain('Cloudflare: записи CAA для qed.example.com поставлены');
    expect(h.logs.some((l) => l.includes('NameSilo'))).toBe(false);
    expect(h.ns.calls).toEqual([]);
    for (const c of h.cf.calls) expect(c.url.href).not.toContain(h.cf.token);
    noKeyIn(h);

    // a restart: the key and its registrar come back from dns.json; nothing to do while the certificate is fresh
    h.mgr.stop();
    const h2 = harness(h.world);
    expect(h2.mgr.dnsProvider()).toBe('cloudflare');
    const asked = h.cf.calls.length;
    await h2.mgr.checkDue();
    await h2.mgr.whenIdle();
    expect(h.cf.calls.length).toBe(asked);
  });

  it.each([false, true])('refuses a proxied address without disabling the proxy or removing extra addresses (extra=%s)', async (extra) => {
    const h = harness({ provider: 'cloudflare' });
    h.cf.add('A', CFG.domain, CFG.vps, { proxied: true, ttl: 1 });
    if (extra) h.cf.add('A', CFG.domain, '192.0.2.90');
    const before = structuredClone(h.cf.records);
    await expect(setUp(h)).rejects.toThrow(/проксирование.*свободный поддомен/);
    expect(h.mgr.hasDnsKey()).toBe(false);
    expect(h.cf.records).toEqual(before);
    expect(h.cf.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(h.acme.count('newOrder')).toBe(0);
  });

  it('certificate refusal leaves the address unpublished and an existing site unchanged', async () => {
    const h = harness({ provider: 'cloudflare' });
    h.cf.add('A', CFG.zone, '192.0.2.55', { proxied: true });
    const before = structuredClone(h.cf.records);
    h.acme.inject('newOrder', () => h.acme.problem(429, 'rateLimited', 'try later'));
    await setUp(h);
    expect(h.mgr.info().state).toBe('failed');
    expect(h.cf.records).toEqual(before);
    expect(h.cf.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('rechecks just before adding A when a site appears during DNS-01', async () => {
    const h = harness({ provider: 'cloudflare' });
    h.mgr.on('change', () => {
      if (h.mgr.info().step === ACME_STEP.finalize && !h.cf.records.some((r) => r.type === 'A'))
        h.cf.add('A', CFG.domain, '192.0.2.55', { proxied: true });
    });
    await setUp(h);
    expect(h.mgr.info().problem).toContain('проксирование');
    expect(h.cf.ops('update')).toHaveLength(0);
    expect(h.cf.ops('add').every((c) => c.body?.type === 'TXT')).toBe(true);
    expect(h.cf.records).toMatchObject([{ type: 'A', content: '192.0.2.55', proxied: true }]);
  });

  it('a zone not active at Cloudflare: the key is kept, the run fails with what to do and is planned again', async () => {
    const h = harness({ provider: 'cloudflare' });
    h.cf.zoneStatus = 'pending';
    await setUp(h);
    expect(h.mgr.hasDnsKey()).toBe(true);
    expect(h.mgr.info()).toMatchObject({
      state: 'failed',
      problem: 'зона example.com в Cloudflare не активна → у регистратора домена поставь серверы имён, которые дал Cloudflare; QED попробует снова сам',
    });
    expect(Date.parse(h.mgr.info().renew_at!) - h.clock.t).toBe(RETRY_DELAYS_MS[0]);
    h.cf.zoneStatus = 'active';
    h.clock.t = Date.parse(h.mgr.info().renew_at!);
    await h.mgr.checkDue();
    await h.mgr.whenIdle();
    expect(h.mgr.info()).toMatchObject({ state: 'valid', problem: null });
  });

  it('a token without the right to change records: the run says so and names the zone; the token stays out of every line', async () => {
    const h = harness({ provider: 'cloudflare' });
    h.cf.canWrite = false;
    await setUp(h);
    expect(h.mgr.info().problem).toBe(`ключу Cloudflare нельзя менять записи DNS зоны example.com → ${CLOUDFLARE_TOKEN_HELP}, зона example.com`);
    // DNS-01 is attempted first. The rejected TXT write must not create an A record.
    expect(h.acme.count('newOrder')).toBe(1);
    expect(h.cf.ops('add').every((c) => c.body?.type === 'TXT')).toBe(true);
    noKeyIn(h);
  });

  it('CAA at Cloudflare: «wait» while resolvers may still answer «none»; Cloudflare\'s own CAs next to ours (Universal SSL) — «cloudflare»', async () => {
    const h = harness({ provider: 'cloudflare' });
    await setUp(h);
    expect(await h.mgr.verifyCaa()).toBe('wait'); // public DNS has not caught up yet
    h.clock.t += CLOUDFLARE.staleMs;
    expect(await h.mgr.verifyCaa()).toBe('missing'); // long after: the records really are not there
    h.pub.override = (_s, kind, host) => (kind === 'caa' ? h.cf.caaOf(host) : undefined);
    expect(await h.mgr.verifyCaa()).toBe('ok');
    h.cf.universalSsl = true;
    expect(await h.mgr.verifyCaa()).toBe('cloudflare');
  });

  it('cloudflareAddedCaa: ours next to the CAs of Cloudflare; not without ours, not for a bare foreign record alone', () => {
    const ours: CaaAnswer[] = [
      { critical: 0, issue: 'letsencrypt.org; validationmethods=dns-01' },
      { critical: 0, issuewild: ';' },
    ];
    expect(cloudflareAddedCaa([...ours, ...CLOUDFLARE_AUTO_CAA])).toBe(true);
    expect(cloudflareAddedCaa(ours)).toBe(false);
    expect(cloudflareAddedCaa(CLOUDFLARE_AUTO_CAA)).toBe(false);
    expect(cloudflareAddedCaa([...ours, { critical: 0, issue: 'letsencrypt.org; validationmethods=http-01' }])).toBe(false);
    expect(judgeCaa([...ours, ...CLOUDFLARE_AUTO_CAA], 'https://acme.test/acct/1')).toBe('wrong');
  });
});

describe('CertManager: the key of the time before T-186 (namesilo.json)', () => {
  it('namesilo.json {key} works as the key of NameSilo with nothing to do; a new save moves it into dns.json', async () => {
    const h = harness();
    fs.mkdirSync(h.files.dir, { recursive: true });
    fs.writeFileSync(h.files.legacyKey, `${JSON.stringify({ key: h.ns.key })}\n`);
    const h2 = harness(h.world);
    expect(h2.mgr.hasDnsKey()).toBe(true);
    expect(h2.mgr.dnsProvider()).toBe('namesilo');
    await h2.mgr.checkDue(); // no certificate yet: the run goes through NameSilo
    await h2.mgr.whenIdle();
    expect(h2.mgr.info()).toMatchObject({ state: 'valid', problem: null });
    expect(h.ns.records.filter((r) => r.type === 'A')).toMatchObject([{ host: 'qed.example.com', value: CFG.vps }]);
    expect(fs.existsSync(h2.files.legacyKey)).toBe(true); // reading never rewrites it
    expect(fs.existsSync(h2.files.dnsKey)).toBe(false);

    await h2.mgr.setDnsKey(h.ns.key, 'namesilo');
    await h2.mgr.whenIdle();
    expect(JSON.parse(read(h2.files.dnsKey))).toEqual({ provider: 'namesilo', key: h.ns.key });
    expect(fs.existsSync(h2.files.legacyKey)).toBe(false);
  });

  it('a CAA try of the time before T-186 (no provider) counts as NameSilo\'s; a move to Cloudflare tries CAA there once', async () => {
    const h = harness();
    await setUp(h);
    const aj = acmeJson(h);
    fs.writeFileSync(h.files.acme, JSON.stringify({ ...aj, caa: { account: aj.url, via: 'manual' } }));
    h.mgr.stop();
    const h2 = harness(h.world);
    await h2.mgr.renewNow();
    await h2.mgr.whenIdle();
    expect(h.ns.ops('dnsAddRecord').filter((c) => c.params.rrtype === 'CAA').length).toBe(1); // only the first run of the first harness

    await h2.mgr.setDnsKey(h.cf.token, 'cloudflare');
    await h2.mgr.whenIdle();
    expect(h2.mgr.dnsProvider()).toBe('cloudflare');
    expect(h.cf.records.filter((r) => r.type === 'CAA').length).toBe(2);
    expect(h.cf.records.filter((r) => r.type === 'A')).toMatchObject([{ content: CFG.vps, proxied: false }]);
    expect(acmeJson(h2).caa).toMatchObject({ account: aj.url, via: 'api', provider: 'cloudflare' });
    expect(fs.existsSync(h2.files.legacyKey)).toBe(false);
    h2.mgr.forgetDnsKey();
    expect(fs.existsSync(h2.files.dnsKey)).toBe(false);
    expect(h2.logs).toContain('сертификат: ключ Cloudflare удалён');
  });
});

describe('CertManager: checks of DNS and CAA', () => {
  it('verifyDns: ok only when every answer is the VPS and there is no AAAA; otherwise the wrong addresses', async () => {
    const h = harness();
    h.pub.a4.set(CFG.domain, [CFG.vps]);
    expect(await h.mgr.verifyDns()).toEqual({ state: 'ok', addresses: [CFG.vps] });
    h.pub.a6.set(CFG.domain, ['2001:db8::1']);
    expect(await h.mgr.verifyDns()).toEqual({ state: 'fail', addresses: ['2001:db8::1'] });
    h.pub.a6.clear();
    h.pub.a4.set(CFG.domain, ['1.2.3.4']);
    expect(await h.mgr.verifyDns()).toEqual({ state: 'fail', addresses: ['1.2.3.4'] });
    h.pub.a4.clear();
    expect(await h.mgr.verifyDns()).toEqual({ state: 'fail', addresses: [] });
    h.pub.override = (server, kind) => (kind === 'a4' ? (server === '1.1.1.1' ? [CFG.vps] : ['1.2.3.4']) : undefined);
    expect(await h.mgr.verifyDns()).toEqual({ state: 'fail', addresses: ['1.2.3.4'] });
    h.pub.override = null;
    h.pub.a4.set(CFG.domain, [CFG.vps]);
    h.pub.down.add('8.8.8.8');
    expect((await h.mgr.verifyDns()).state).toBe('ok');
    h.pub.down.add('1.1.1.1');
    expect(await h.mgr.verifyDns()).toEqual({ state: 'fail', addresses: [] });
  });

  it('verifyDns: right after QED changed the A record the old answer is «wait», not «fail»', async () => {
    const h = harness();
    h.pub.a4.set(CFG.domain, ['1.2.3.4']);
    await setUp(h);
    expect(await h.mgr.verifyDns()).toEqual({ state: 'wait', addresses: ['1.2.3.4'], waitMin: 75 });
    h.clock.t += NAMESILO.staleMs - 60_000;
    expect((await h.mgr.verifyDns()).waitMin).toBe(1);
    h.clock.t += 60_000;
    expect((await h.mgr.verifyDns()).state).toBe('fail');
  });

  it('verifyCaa: unknown without an account; ok / missing / wrong by the records; unknown when DNS does not answer', async () => {
    const h = harness();
    expect(await h.mgr.verifyCaa()).toBe('unknown');
    await setUp(h);
    const url = String(acmeJson(h).url);
    expect(await h.mgr.verifyCaa()).toBe('missing');
    h.pub.caa.set(CFG.domain, [
      { critical: 0, issue: `letsencrypt.org; accounturi=${url}; validationmethods=dns-01` },
      { critical: 0, issuewild: ';' },
    ]);
    expect(await h.mgr.verifyCaa()).toBe('ok');
    h.pub.caa.set(CFG.domain, [{ critical: 0, issue: 'letsencrypt.org' }, { critical: 0, issuewild: ';' }]);
    expect(await h.mgr.verifyCaa()).toBe('wrong');
    h.pub.down.add('1.1.1.1');
    h.pub.down.add('8.8.8.8');
    expect(await h.mgr.verifyCaa()).toBe('unknown');
  });

  it('judgeCaa: only our account, only dns-01, issuewild ";", no foreign issuer, no unknown critical tag', () => {
    const url = 'https://acme-v02.api.letsencrypt.org/acme/acct/123';
    const ours: CaaAnswer = { critical: 0, issue: `letsencrypt.org; accounturi=${url}; validationmethods=dns-01` };
    const wild: CaaAnswer = { critical: 0, issuewild: ';' };
    expect(judgeCaa([], url)).toBe('missing');
    expect(judgeCaa([{ critical: 0, iodef: 'mailto:x@y.z' }], url)).toBe('missing');
    expect(judgeCaa([ours, wild], url)).toBe('ok');
    expect(judgeCaa([{ critical: 0, issue: `LetsEncrypt.org ;accounturi=${url} ; validationmethods = dns-01` }, wild, { critical: 0, iodef: 'mailto:x@y.z' }], url)).toBe('ok');
    expect(judgeCaa([ours], url)).toBe('wrong');
    expect(judgeCaa([wild], url)).toBe('wrong');
    expect(judgeCaa([ours, wild, { critical: 0, issue: 'sectigo.com' }], url)).toBe('wrong');
    expect(judgeCaa([{ critical: 0, issue: `letsencrypt.org; accounturi=${url}/9; validationmethods=dns-01` }, wild], url)).toBe('wrong');
    expect(judgeCaa([{ critical: 0, issue: `letsencrypt.org; accounturi=${url}; validationmethods=dns-01,http-01` }, wild], url)).toBe('wrong');
    expect(judgeCaa([{ critical: 0, issue: `letsencrypt.org; accounturi=${url}` }, wild], url)).toBe('wrong');
    // the record NameSilo can hold: no accounturi — only dns-01 is what matters
    expect(judgeCaa([{ critical: 0, issue: 'letsencrypt.org; validationmethods=dns-01' }, wild], url)).toBe('ok');
    expect(judgeCaa([{ critical: 0, issue: 'letsencrypt.org' }, wild], url)).toBe('wrong');
    expect(judgeCaa([ours, { critical: 0, issuewild: 'letsencrypt.org' }], url)).toBe('wrong');
    expect(judgeCaa([ours, wild, { critical: 128, tbs: 'unknown' }], url)).toBe('wrong');
    expect(judgeCaa([ours, wild, { critical: 0, tbs: 'unknown' }], url)).toBe('ok');
    expect(judgeCaa([{ ...ours, critical: 128, type: 'CAA' }, { ...wild, type: 'CAA' }], url)).toBe('ok');
  });

  it('node:dns gives CAA in the shape judgeCaa reads (a real name server on 127.0.0.1); NXDOMAIN → []', async () => {
    const url = 'https://acme.test/acct/7';
    const server = await startDnsServer((name) =>
      name === CFG.domain
        ? {
            a: [CFG.vps],
            aaaa: ['2001:db8::1'],
            caa: [
              { flags: 0, tag: 'issue', value: `letsencrypt.org; accounturi=${url}; validationmethods=dns-01` },
              { flags: 0, tag: 'issuewild', value: ';' },
            ],
          }
        : undefined,
    );
    try {
      const pub = systemPublicDns({ timeoutMs: 2000 });
      expect(await pub.resolve4(server.address, CFG.domain)).toEqual([CFG.vps]);
      expect(await pub.resolve6(server.address, CFG.domain)).toEqual(['2001:db8::1']);
      const caa = await pub.resolveCaa(server.address, CFG.domain);
      // the tag is a key; Node 24 also adds `type: 'CAA'`
      expect(caa).toEqual([
        expect.objectContaining({ critical: 0, issue: `letsencrypt.org; accounturi=${url}; validationmethods=dns-01` }),
        expect.objectContaining({ critical: 0, issuewild: ';' }),
      ]);
      expect(judgeCaa(caa, url)).toBe('ok');
      expect(judgeCaa(caa.map((r) => ({ ...r, critical: 128 })), url)).toBe('ok');
      expect(await pub.resolve4(server.address, 'none.example.com')).toEqual([]);
      expect(await pub.resolveCaa(server.address, 'none.example.com')).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
