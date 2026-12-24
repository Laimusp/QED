import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceInfo, PairingInfo, RemoteCheck, RemoteStatus } from '@shared/api';

vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
      public readonly body: unknown = null,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  }
  return { ApiError, ws: { close: vi.fn(), handlers: {} } };
});

import { getState, resetStore } from '../store';
import { OLD_SERVER_REMOTE, certLine, checkLine, checkStateLine, deviceLine, deviceRightsSummary, dnsSetupHint, headline, livePairing, loadRemote, pairingEnd, setupSummary, startPairing } from './pc';

const check = (kind: RemoteCheck['kind'], state: RemoteCheck['state'], text = '', hint = ''): RemoteCheck => ({ kind, state, text, hint });
const base: RemoteStatus = {
  configured: true,
  url: 'https://qed.example.com',
  domain: 'qed.example.com',
  zone: 'example.com',
  checks: [check('tunnel', 'ok', 'Канал до VPS работает'), check('dns', 'ok'), check('cert', 'ok'), check('caa', 'ok'), check('path', 'ok')],
  dns_key: true,
  dns_provider: 'namesilo',
  cert: { state: 'valid', not_after: '2027-01-21T10:00:00Z', renew_at: '2026-12-22T10:00:00Z', step: null, problem: null },
  caa: [],
  devices: [],
  pairing: null,
  mode: 'vps-ssh',
  manual_dns: false,
  dns_challenge: null,
};
const dev = (id: string, over: Partial<DeviceInfo> = {}): DeviceInfo => ({ id, name: `Устройство ${id}`, added: '2026-10-21T10:00:00Z', last_seen: null, online: false, push: false, ...over });
const pairing = (over: Partial<PairingInfo> = {}): PairingInfo => ({ code: '482913', url: 'https://qed.example.com/#pair=482913', expires_at: '2026-10-23T18:10:00Z', requests: [], failures: 0, ...over });

describe('DNS setup before saving a registrar key', () => {
  it('explains when a new address is published and how an apex must be configured', () => {
    expect(dnsSetupHint('board.example.com', 'example.com')).toMatch(/board\.example\.com.*после выдачи сертификата.*запись A.*проксирование сохранятся/);
    expect(dnsSetupHint('example.com', 'example.com')).toContain('--manual-dns');
  });
});

describe('the headline of the section', () => {
  it('not set up — one line that names the command', () => {
    expect(headline({ ...base, configured: false })).toEqual({ state: 'off', label: 'Доступ с других устройств не настроен', hint: 'Можно подключить свой сервер HTTPS или свой сертификат (qed serve --help) либо настроить канал SSH (qed remote vps).' });
  });
  it('every check ok — «Работает» and where to open it', () => {
    expect(headline(base)).toEqual({ state: 'ok', label: 'Работает', hint: 'qed.example.com' });
  });
  it('the first failing check, in its own words with what to do, wins over one being checked', () => {
    const r = { ...base, checks: [check('tunnel', 'ok'), check('dns', 'wait', 'Проверяю адрес'), check('cert', 'fail', 'Сертификата нет', 'вставь ключ NameSilo ниже'), check('caa', 'off'), check('path', 'off')] };
    expect(headline(r)).toEqual({ state: 'fail', label: 'Пока не работает', hint: 'Сертификата нет → вставь ключ NameSilo ниже' });
    const w = { ...base, checks: [check('tunnel', 'ok'), check('dns', 'wait', 'Получаю сертификат'), check('path', 'off')] };
    expect(headline(w)).toEqual({ state: 'wait', label: 'Настраиваю…', hint: 'Получаю сертификат' });
    expect(headline({ ...base, checks: [] }).label).toBe('Пока не работает');
  });
  it('the way answers but CAA is missing — «Работает» with an amber dot, not «Пока не работает»; the words are the address line’s', () => {
    const r = { ...base, checks: [check('tunnel', 'ok'), check('dns', 'ok'), check('cert', 'ok'), check('caa', 'warn', 'Защита адреса: записей CAA нет', 'добавь в NameSilo две записи CAA — они ниже'), check('path', 'ok')] };
    expect(headline(r)).toEqual({ state: 'warn', label: 'Работает', hint: 'qed.example.com' });
    expect(setupSummary(r)).toEqual({ state: 'warn', hint: 'Защита адреса: записей CAA нет → добавь в NameSilo две записи CAA — они ниже' });
  });
  it('a check without words — its label', () => {
    expect(checkLine(check('caa', 'warn'))).toBe('Защита адреса');
    expect(checkLine(check('caa', 'warn', '', 'добавь записи CAA'))).toBe('Защита адреса → добавь записи CAA');
  });
  it('under its own label the row does not repeat it (the server’s words begin with it)', () => {
    expect(checkStateLine(check('tunnel', 'ok', 'Канал до VPS: работает'))).toBe('Работает');
    expect(checkStateLine(check('caa', 'warn', 'Защита адреса: записей CAA нет', 'добавь их в NameSilo'))).toBe('Записей CAA нет → добавь их в NameSilo');
    expect(checkStateLine(check('dns', 'ok', 'Адрес: qed.example.com ведёт на VPS'))).toBe('qed.example.com ведёт на VPS');
    expect(checkStateLine(check('path', 'ok', 'Вход снаружи: https://qed.example.com открывается'))).toBe('https://qed.example.com открывается');
    expect(checkStateLine(check('dns', 'ok', 'qed.example.com указывает на VPS'))).toBe('qed.example.com указывает на VPS');
    expect(checkStateLine(check('path', 'off', '', 'появится после сертификата'))).toBe('Появится после сертификата');
    expect(checkStateLine(check('path', 'off'))).toBe('');
  });
});

describe('«Адрес и сертификат» in one line (T-188)', () => {
  it('every check passed — how many, in words', () => {
    expect(setupSummary(base)).toEqual({ state: 'ok', hint: 'Все 5 проверок пройдены.' });
    expect(setupSummary({ ...base, checks: base.checks.slice(0, 3) }).hint).toBe('Все 3 проверки пройдены.');
    expect(setupSummary({ ...base, checks: base.checks.slice(0, 1) }).hint).toBe('Проверка пройдена.');
  });
  it('the worst check wins, whatever its place: fail over warn over a running one over one not started', () => {
    const r = {
      ...base,
      checks: [check('tunnel', 'off'), check('dns', 'wait', 'Проверяю адрес'), check('caa', 'warn', 'Защита адреса: записей CAA нет', 'добавь их в NameSilo'), check('cert', 'fail', 'Сертификат: не получен', 'сохрани ключ NameSilo')],
    };
    expect(setupSummary(r)).toEqual({ state: 'fail', hint: 'Сертификат: не получен → сохрани ключ NameSilo' });
    expect(setupSummary({ ...r, checks: r.checks.slice(0, 3) })).toEqual({ state: 'warn', hint: 'Защита адреса: записей CAA нет → добавь их в NameSilo' });
    expect(setupSummary({ ...r, checks: r.checks.slice(0, 2) })).toEqual({ state: 'wait', hint: 'Проверяю адрес' });
    expect(setupSummary({ ...r, checks: r.checks.slice(0, 1) })).toEqual({ state: 'off', hint: 'Канал до VPS' });
  });
  it('no checks yet; every check passed but no DNS key — the certificate will not renew itself', () => {
    for (const mode of ['reverse-proxy', 'byo-tls'] as const) {
      expect(setupSummary({ ...base, mode, dns_key: false }).state).toBe('ok');
    }
    expect(setupSummary({ ...base, manual_dns: true, dns_key: false }).hint).toContain('TXT');
    expect(certLine(base.cert, false)).not.toContain('продлится сам');
    expect(setupSummary({ ...base, checks: [] })).toEqual({ state: 'off', hint: 'Проверок ещё не было.' });
    expect(setupSummary({ ...base, dns_key: false })).toEqual({ state: 'warn', hint: 'Для продления сертификата выбери службу DNS и добавь её ключ в «Подробнее».' });
  });
});

describe('the certificate in one line', () => {
  const at = (iso: string) => {
    const d = new Date(iso);
    return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  it('each state, with the words of CERT_STATE_LABEL', () => {
    expect(certLine(base.cert)).toBe(`Действует до ${at('2027-01-21T10:00:00Z')}, продлится сам`);
    expect(certLine({ ...base.cert, state: 'renewing', step: 'Let’s Encrypt проверяет' })).toBe(`Действует до ${at('2027-01-21T10:00:00Z')} · продлеваю: Let’s Encrypt проверяет`);
    expect(certLine({ state: 'issuing', not_after: null, renew_at: null, step: 'жду, пока NameSilo опубликует запись — до 15 мин', problem: null })).toBe(
      'Получаю: жду, пока NameSilo опубликует запись — до 15 мин',
    );
    expect(certLine({ state: 'issuing', not_after: null, renew_at: null, step: null, problem: null })).toBe('Получаю сертификат');
    expect(certLine({ state: 'failed', not_after: null, renew_at: null, step: null, problem: 'NameSilo не принял ключ' })).toBe('Не получен: NameSilo не принял ключ');
    expect(certLine({ state: 'none', not_after: null, renew_at: null, step: null, problem: null })).toBe('Сертификата нет');
    expect(certLine({ ...base.cert, state: 'expired', problem: 'нет связи с Let’s Encrypt' })).toBe(`Истёк ${at('2027-01-21T10:00:00Z')} · нет связи с Let’s Encrypt`);
  });
});

describe('a device in the PC list', () => {
  const now = Date.parse('2026-10-23T18:00:00Z');
  it('online / seen N ago / never; notifications; the day it was paired', () => {
    expect(deviceLine(dev('a', { online: true, push: true }), now)).toMatch(/^на связи · уведомления · привязано \d\d\.10$/);
    expect(deviceLine(dev('b', { last_seen: '2026-10-23T17:55:00Z' }), now)).toMatch(/^было на связи 5 мин назад · привязано/);
    expect(deviceLine(dev('c', { last_seen: '2026-10-23T17:59:50Z' }), now)).toMatch(/^было на связи только что/);
    expect(deviceLine(dev('d', { last_seen: '2026-10-01T10:00:00Z' }), now)).toMatch(/^было на связи \d\d\.10 · /);
    expect(deviceLine(dev('e'), now)).toMatch(/^ещё не заходило/);
  });
  it('T-370 / T-385: deviceRightsSummary joins granted permission labels with commas or falls back to «Нет прав»', () => {
    expect(deviceRightsSummary({ board: true, files: false, commands: false, settings: false })).toBe('Доска');
    expect(deviceRightsSummary({ board: true, files: true, commands: false, settings: false })).toBe('Доска, Приём файлов');
    expect(deviceRightsSummary({ board: true, files: false, commands: true, settings: true })).toBe('Доска, Выполнение команд, Настройки');
    expect(deviceRightsSummary({ board: false, files: false, commands: false, settings: false })).toBe('Нет прав');
  });
});

describe('a pairing window', () => {
  const now = Date.parse('2026-10-23T18:05:00Z');
  it('live while its clock runs', () => {
    expect(livePairing({ ...base, pairing: pairing() }, now)?.code).toBe('482913');
    expect(livePairing({ ...base, pairing: pairing({ expires_at: '2026-10-23T18:04:59Z' }) }, now)).toBe(null);
    expect(livePairing(null, now)).toBe(null);
  });
  it('why it went: a new device — approved; the clock — expired; one wrong code from the limit — too many; else closed elsewhere', () => {
    const before = new Set(['a']);
    expect(pairingEnd(pairing(), before, [dev('a'), dev('b', { name: 'iPhone · Safari' })], now)).toEqual({ kind: 'approved', device: dev('b', { name: 'iPhone · Safari' }) });
    expect(pairingEnd(pairing({ expires_at: '2026-10-23T18:05:00Z' }), before, [dev('a')], now)).toEqual({ kind: 'expired' });
    expect(pairingEnd(pairing({ failures: 4 }), before, [dev('a')], now)).toEqual({ kind: 'too-many' });
    expect(pairingEnd(pairing({ failures: 1 }), before, [dev('a')], now)).toEqual({ kind: 'closed' });
  });
});

describe('the section reads and acts', () => {
  beforeEach(() => resetStore());
  afterEach(() => vi.unstubAllGlobals());

  it('GET /api/remote → the store; an old server (404) → the line to restart QED', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(base), { status: 200 })));
    expect(await loadRemote()).toBe(null);
    expect(getState().remote).toEqual(base);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'маршрут GET /api/remote не найден' }), { status: 404 })));
    expect(await loadRemote()).toBe(OLD_SERVER_REMOTE);
    // a server of this version without the access service (its tests) says so itself
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'доступ с других устройств на этом сервере не включён' }), { status: 404 })));
    expect(await loadRemote()).toBe('доступ с других устройств на этом сервере не включён');
  });

  it('a double click on «Привязать устройство» opens one window: the second call waits for the first', async () => {
    let release!: () => void;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((r) => {
          release = () => r(new Response(JSON.stringify({ ...base, pairing: pairing() }), { status: 200 }));
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const a = startPairing();
    const b = startPairing();
    release();
    expect(await a).toBe(null);
    expect(await b).toBe(null);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getState().remote?.pairing?.code).toBe('482913');
    // after it answered, a new press asks again
    const c = startPairing();
    release();
    await c;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('WS {type:"remote"} replaces the copy in the store', async () => {
    const { applyServer } = await import('../store');
    applyServer({ type: 'remote', remote: { ...base, manual_dns: true } });
    expect(getState().remote?.manual_dns).toBe(true);
  });
});
