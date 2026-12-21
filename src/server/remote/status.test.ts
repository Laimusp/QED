/**
 * The lines of the section «Доступ с других устройств» (T-034): one check each, «<подпись>: <состояние>», what to do;
 * the self-test through the internet against a local HTTPS server with the test certificate.
 */
import { describe, expect, it } from 'vitest';
import https from 'node:https';
import type net from 'node:net';
import type { CertInfo, RemoteCheck } from '../../shared/api.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import { testTlsCert } from './_cert-fakes.test.js';
import { caaByHand, caaCheck, certCheck, dnsCheck, idleCheck, pathCheck, pingReason, pingThrough, shortDate, tunnelCheck, unconfiguredChecks, type PathFacts } from './status.js';

const { cert: CERT, key: KEY } = testTlsCert(['qed.test', 'localhost']);

const NOW = new Date(2026, 9, 23, 12, 0, 0);
const cert = (patch: Partial<CertInfo>): CertInfo => ({ state: 'valid', not_after: new Date(2027, 0, 21).toISOString(), renew_at: null, step: null, problem: null, ...patch });
const tunnel = (state: 'connecting' | 'up' | 'waiting' | 'off' | 'failed', more: { reason?: string; attention?: boolean; pid?: number } = {}) => ({
  state,
  since: '2026-10-23T10:00:00.000Z',
  reason: more.reason ?? '',
  attention: more.attention ?? false,
  pid: more.pid ?? 1234,
});
const alive = () => true;
const dead = () => false;

/** Every line a person may read: no done-markers (the Stop hook would take them for a claim). */
const lines: RemoteCheck[] = [];
const keep = (c: RemoteCheck): RemoteCheck => {
  lines.push(c);
  return c;
};

describe('checks', () => {
  it('the channel: from tunnel.state; a state of a process that is gone reads as off', () => {
    expect(keep(tunnelCheck(null, alive))).toEqual({ kind: 'tunnel', state: 'off', text: 'Канал до VPS: выключен', hint: 'запусти QED с ярлыка — канал поднимет значок у часов' });
    expect(keep(tunnelCheck(tunnel('up'), alive))).toEqual({ kind: 'tunnel', state: 'ok', text: 'Канал до VPS: работает', hint: '' });
    expect(keep(tunnelCheck(tunnel('up'), dead)).state).toBe('off');
    expect(keep(tunnelCheck(tunnel('connecting'), alive)).state).toBe('wait');
    expect(keep(tunnelCheck(tunnel('waiting', { reason: 'VPS не отвечает' }), alive))).toMatchObject({ state: 'warn', text: 'Канал до VPS: нет связи — VPS не отвечает', hint: 'канал пробует снова сам' });
    expect(keep(tunnelCheck(tunnel('failed', { reason: 'VPS не принимает ключ ПК', attention: true }), alive))).toMatchObject({
      state: 'fail',
      text: 'Канал до VPS: ошибка — VPS не принимает ключ ПК',
      hint: 'нужен человек → на ПК: qed remote status',
    });
    expect(keep(tunnelCheck(tunnel('off'), alive)).state).toBe('off');
  });

  it('the domain: ok / wait / where it points instead; what to do depends on the kept key', () => {
    expect(keep(dnsCheck('qed.example.com', null, 'namesilo'))).toMatchObject({ state: 'wait', text: 'Адрес: проверяю' });
    expect(keep(dnsCheck('qed.example.com', { state: 'ok', addresses: ['203.0.113.10'] }, 'namesilo'))).toEqual({ kind: 'dns', state: 'ok', text: 'Адрес: qed.example.com ведёт на VPS', hint: '' });
    expect(keep(dnsCheck('qed.example.com', { state: 'wait', addresses: ['1.2.3.4'], waitMin: 75 }, 'namesilo'))).toMatchObject({
      state: 'wait',
      text: 'Адрес: запись qed.example.com только что поменялась — DNS ещё отдаёт старую',
      hint: 'DNS обновится сам — до 75 мин',
    });
    expect(keep(dnsCheck('qed.example.com', { state: 'wait', addresses: ['1.2.3.4'], waitMin: 12 }, 'cloudflare')).hint).toBe('DNS обновится сам — до 12 мин');
    expect(keep(dnsCheck('qed.example.com', { state: 'wait', addresses: [] }, 'cloudflare')).hint).toBe('DNS обновится сам');
    expect(keep(dnsCheck('qed.example.com', { state: 'fail', addresses: ['1.2.3.4'] }, null))).toMatchObject({
      state: 'fail',
      text: 'Адрес: qed.example.com ведёт не на VPS, а на 1.2.3.4',
      hint: 'QED не заменяет существующие адреса → выбери свободный поддомен',
    });
    expect(keep(dnsCheck('qed.example.com', { state: 'fail', addresses: [] }, 'cloudflare'))).toMatchObject({ text: 'Адрес: qed.example.com не найден в DNS', hint: 'после получения сертификата QED добавит запись A для свободного поддомена' });
    expect(keep(dnsCheck('qed.example.com', { error: 'нет ответа' }, 'namesilo'))).toMatchObject({ state: 'warn', text: 'Адрес: DNS не ответил' });
    // Never advise deleting the address of an existing site.
    expect(keep(dnsCheck('qed.example.com', { state: 'fail', addresses: ['2001:db8::1'] }, 'cloudflare')).hint).toBe(
      'у этого имени есть адрес IPv6 (AAAA) → выбери свободный поддомен для QED',
    );
    expect(keep(dnsCheck('qed.example.com', { state: 'fail', addresses: ['203.0.113.10', '2001:db8::1'] }, null)).hint).toMatch(/AAAA.*свободный поддомен/);
  });

  it('the certificate: every state, with the date of this year short and of another year in full', () => {
    expect(keep(certCheck(cert({}), 'namesilo', NOW))).toEqual({ kind: 'cert', state: 'ok', text: 'Сертификат: действует до 21.01.2027', hint: '' });
    expect(keep(certCheck(cert({ not_after: new Date(2026, 11, 31).toISOString() }), 'namesilo', NOW)).text).toBe('Сертификат: действует до 31.12');
    expect(keep(certCheck(cert({ problem: 'Let’s Encrypt не ответил' }), 'namesilo', NOW))).toMatchObject({ state: 'warn', hint: 'повторю сам — или нажми «Получить сейчас»' });
    expect(keep(certCheck(cert({ state: 'renewing', step: 'Let’s Encrypt проверяет' }), 'namesilo', NOW))).toMatchObject({ state: 'ok', text: 'Сертификат: действует до 21.01.2027, продлеваю — Let’s Encrypt проверяет' });
    expect(keep(certCheck(cert({ state: 'issuing', not_after: null, step: 'жду, пока NameSilo опубликует запись — до 15 мин' }), 'namesilo', NOW))).toMatchObject({
      state: 'wait',
      text: 'Сертификат: получаю — жду, пока NameSilo опубликует запись — до 15 мин',
    });
    expect(keep(certCheck(cert({ state: 'none', not_after: null }), null, NOW))).toMatchObject({ state: 'off', text: 'Сертификат: нет', hint: 'сохрани ключ NameSilo или Cloudflare — QED получит сертификат сам' });
    expect(keep(certCheck(cert({ state: 'none', not_after: null }), 'namesilo', NOW))).toMatchObject({ state: 'wait' });
    expect(keep(certCheck(cert({ state: 'none', not_after: null, problem: 'ключ не подошёл' }), 'namesilo', NOW))).toMatchObject({ state: 'fail', text: 'Сертификат: не получен — ключ не подошёл' });
    expect(keep(certCheck(cert({ state: 'expired', not_after: new Date(2026, 9, 1).toISOString() }), 'namesilo', NOW))).toMatchObject({ state: 'fail', text: 'Сертификат: истёк 01.10', hint: 'нажми «Получить сейчас»' });
    expect(keep(certCheck(cert({ state: 'failed', not_after: null, problem: 'NameSilo не ответил' }), 'namesilo', NOW))).toMatchObject({
      state: 'fail',
      text: 'Сертификат: не получен — NameSilo не ответил',
      hint: 'проверь ключ NameSilo и нажми «Получить сейчас»',
    });
    expect(keep(certCheck(cert({ state: 'failed', not_after: null, problem: 'Cloudflare не отвечает' }), 'cloudflare', NOW)).hint).toBe('проверь ключ Cloudflare и нажми «Получить сейчас»');
    expect(keep(certCheck(cert({ state: 'expired', not_after: new Date(2026, 9, 1).toISOString() }), null, NOW)).hint).toBe('сохрани ключ NameSilo или Cloudflare — QED получит новый сам');
  });

  it('CAA: off until the account exists; ok / missing / wrong / unknown', () => {
    const recs = [{ host: 'qed', flags: 0 as const, tag: 'issue' as const, value: 'letsencrypt.org' }];
    expect(keep(caaCheck(null, []))).toMatchObject({ state: 'off', text: 'Защита адреса: появится после первого сертификата' });
    expect(keep(caaCheck(null, recs)).state).toBe('wait');
    expect(keep(caaCheck('ok', recs))).toMatchObject({ state: 'ok', text: 'Защита адреса: записи CAA на месте' });
    expect(keep(caaCheck('missing', recs, 'namesilo'))).toMatchObject({ state: 'warn', hint: 'добавь в NameSilo две записи CAA — они ниже' });
    expect(keep(caaCheck('missing', recs, 'cloudflare')).hint).toBe('добавь в Cloudflare две записи CAA — они ниже');
    expect(keep(caaCheck('missing', recs, null)).hint).toBe('добавь в DNS домена две записи CAA — они ниже');
    expect(keep(caaCheck('wrong', recs, 'cloudflare'))).toMatchObject({ state: 'warn', hint: 'поправь записи CAA в Cloudflare по образцу ниже' });
    expect(keep(caaCheck('unknown', recs)).text).toBe('Защита адреса: DNS не ответил');
    expect(keep(caaCheck('wait', recs, 'cloudflare'))).toEqual({
      kind: 'caa',
      state: 'wait',
      text: 'Защита адреса: записи CAA поставлены — DNS ещё отдаёт старое',
      hint: 'DNS обновится сам — делать ничего не нужно',
    });
    expect(keep(caaCheck('cloudflare', recs, 'cloudflare'))).toEqual({
      kind: 'caa',
      state: 'warn',
      text: 'Защита адреса: Cloudflare добавил свои записи CAA — сертификат на адрес может получить не только этот ПК',
      hint: 'выключи Universal SSL: Cloudflare → SSL/TLS → Edge Certificates; сайты этой зоны через Cloudflare потеряют https',
    });
    // the records go to the board only when the person has to add or fix them
    expect((['ok', 'missing', 'wrong', 'unknown', 'wait', 'cloudflare', null] as const).filter(caaByHand)).toEqual(['missing', 'wrong']);
  });

  it('the whole way: broken / busy port / not ready / checking / ok / failed with the reason', () => {
    const f: PathFacts = { url: 'https://qed.example.com', listen: 42443, broken: null, owner: true, ready: true, pending: false, result: { ok: true } };
    expect(keep(pathCheck(f))).toEqual({ kind: 'path', state: 'ok', text: 'Вход снаружи: https://qed.example.com открывается', hint: '' });
    expect(keep(pathCheck({ ...f, result: { ok: false, reason: 'VPS не отвечает' } }))).toMatchObject({
      state: 'fail',
      text: 'Вход снаружи: не работает — VPS не отвечает',
      hint: 'на ПК: qed remote status — покажет, где обрыв',
    });
    expect(keep(pathCheck({ ...f, pending: true })).state).toBe('wait');
    expect(keep(pathCheck({ ...f, result: null })).state).toBe('wait');
    expect(keep(pathCheck({ ...f, ready: false }))).toMatchObject({ state: 'off', text: 'Вход снаружи: проверю, когда заработают канал, адрес и сертификат' });
    expect(keep(pathCheck({ ...f, owner: false }))).toMatchObject({ state: 'fail', text: 'Вход снаружи: порт 42443 на ПК занят другой программой' });
    expect(keep(pathCheck({ ...f, broken: 'модуль не загрузился' }))).toMatchObject({ state: 'fail', text: 'Вход снаружи: не запущен — модуль не загрузился' });
  });

  it('not set up: five checks in their order, only the channel is real', () => {
    const all = unconfiguredChecks(tunnelCheck(null, alive)).map(keep);
    expect(all.map((c) => c.kind)).toEqual(['tunnel', 'dns', 'cert', 'caa', 'path']);
    expect(all.slice(1).every((c) => c.state === 'off')).toBe(true);
    expect(all[4].hint).toBe('на ПК: qed remote vps <сервер>');
    expect(keep(idleCheck('dns')).text).toBe('Адрес: не проверен');
  });

  it('no line says «готово», «сделано», «заверш…»', () => {
    expect(lines.length).toBeGreaterThan(30);
    for (const c of lines) {
      expect(`${c.text} ${c.hint}`).not.toMatch(DONE_MARKER_RE);
      expect(c.text.length).toBeLessThan(140);
    }
  });

  it('dates', () => {
    expect(shortDate(new Date(2026, 0, 5).toISOString(), NOW)).toBe('05.01');
    expect(shortDate(new Date(2027, 0, 5).toISOString(), NOW)).toBe('05.01.2027');
    expect(shortDate(null, NOW)).toBe('?');
    expect(shortDate('мусор', NOW)).toBe('?');
  });
});

describe('the self-test through the internet', () => {
  async function server(handler: Parameters<typeof https.createServer>[1]): Promise<{ port: number; close(): void }> {
    const s = https.createServer({ cert: CERT, key: KEY }, handler);
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return { port: (s.address() as net.AddressInfo).port, close: () => s.close() };
  }

  it('T-236: through another address (the forward of the channel over UDP) the name, its certificate and Host stay the domain', async () => {
    const hosts: string[] = [];
    const s = await server((req, res) => {
      hosts.push(String(req.headers.host));
      const n = new URL(req.url ?? '/', 'https://x').searchParams.get('n');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ app: 'qed', n }));
    });
    try {
      expect(await pingThrough('localhost', 'n1', 5_000, { host: '127.0.0.1', port: s.port, ca: CERT })).toEqual({ ok: true });
      expect(hosts).toEqual(['localhost']);
      // the certificate is checked against the domain, not against the address connected to
      const other = await pingThrough('qed.example.com', 'n2', 5_000, { host: '127.0.0.1', port: s.port, ca: CERT });
      expect(other.ok).toBe(false);
      expect(other.ok ? '' : other.reason).toMatch(/сертификат по адресу не принят/);
    } finally {
      s.close();
    }
  });

  it('our answer with our n → ok; another n, not JSON, another code → why; no answer in time → why', async () => {
    let mode: 'echo' | 'other' | 'html' | '503' | 'silent' = 'echo';
    const s = await server((req, res) => {
      const n = new URL(req.url ?? '/', 'https://x').searchParams.get('n');
      if (mode === 'silent') return;
      if (mode === '503') {
        res.writeHead(503);
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(mode === 'html' ? '<html>' : JSON.stringify({ app: 'qed', n: mode === 'echo' ? n : 'другой' }));
    });
    try {
      const o = { port: s.port, ca: CERT };
      expect(await pingThrough('localhost', 'abc123', 5_000, o)).toEqual({ ok: true });
      mode = 'other';
      expect(await pingThrough('localhost', 'abc123', 5_000, o)).toEqual({ ok: false, reason: 'по адресу отвечает не этот сервер QED' });
      mode = 'html';
      expect(await pingThrough('localhost', 'abc123', 5_000, o)).toEqual({ ok: false, reason: 'по адресу отвечает не сервер QED' });
      mode = '503';
      expect(await pingThrough('localhost', 'abc123', 5_000, o)).toEqual({ ok: false, reason: 'адрес ответил кодом 503' });
      mode = 'silent';
      expect(await pingThrough('localhost', 'abc123', 300, o)).toEqual({ ok: false, reason: 'нет ответа за 0 с' });
      // the usual roots do not know the test certificate: another certificate answers
      mode = 'echo';
      const foreign = await pingThrough('localhost', 'abc123', 5_000, { port: s.port });
      expect(foreign.ok).toBe(false);
      expect(foreign.ok ? '' : foreign.reason).toMatch(/сертификат по адресу не принят/);
    } finally {
      s.close();
    }
  });

  it('reasons for a person', () => {
    const e = (code: string, message = code) => Object.assign(new Error(message), { code });
    expect(pingReason(e('ENOTFOUND'))).toBe('адрес не находится в DNS');
    expect(pingReason(e('ECONNREFUSED'))).toBe('VPS не принимает соединения на порт 443');
    expect(pingReason(e('ECONNRESET'))).toMatch(/соединение оборвалось/);
    expect(pingReason(e('ETIMEDOUT'))).toBe('VPS не отвечает');
    expect(pingReason(e('ERR_TLS_CERT_ALTNAME_INVALID'))).toMatch(/сертификат по адресу не принят/);
    expect(pingReason(e('EPROTO', 'SSL alert'))).toMatch(/шифровании/);
  });
});
