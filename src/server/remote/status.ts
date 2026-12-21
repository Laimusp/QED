/**
 * The checks of the access from other devices (`RemoteStatus.checks`, T-034): one line each for a person — «<подпись>:
 * <состояние>» with the words of labels.ts, and what to do. Pure functions over what the service knows; the service
 * runs the network checks (remote/service.ts) and the self-test through the internet (`pingThrough`).
 */
import https from 'node:https';
import { DNS_PROVIDERS, ROUTES, type CaaRecord, type CertInfo, type DnsProviderId, type RemoteCheck, type RemoteCheckKind, type RemoteCheckState } from '../../shared/api.js';
import { CERT_STATE_LABEL, DNS_PROVIDER_LABEL, REMOTE_CHECK_LABEL, TUNNEL_STATE_LABEL, oneLine } from '../../shared/labels.js';
import type { TunnelStateFile } from '../../shared/remote.js';

const L = REMOTE_CHECK_LABEL;

/** «ключ Cloudflare» of the kept key; «ключ NameSilo или Cloudflare» while there is none. */
function keyOf(provider: DnsProviderId | null): string {
  return `ключ ${provider ? DNS_PROVIDER_LABEL[provider] : DNS_PROVIDERS.map((p) => DNS_PROVIDER_LABEL[p]).join(' или ')}`;
}

function check(kind: RemoteCheckKind, state: RemoteCheckState, text: string, hint = ''): RemoteCheck {
  return { kind, state, text, hint };
}

/** No certificate manager (the access is not set up). */
export const NO_CERT: CertInfo = { state: 'none', not_after: null, renew_at: null, step: null, problem: null };

/** «21.01» this year, «21.01.2027» another one (local time). */
export function shortDate(iso: string | null, now: Date = new Date()): string {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '?';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return d.getFullYear() === now.getFullYear() ? `${dd}.${mm}` : `${dd}.${mm}.${d.getFullYear()}`;
}

const TUNNEL_START_HINT = 'запусти QED с ярлыка — канал поднимет значок у часов';
const ATTENTION_HINT = 'нужен человек → на ПК: qed remote status';

/** tunnel.state (QED.exe --tunnel); a state of a process that is gone reads as «выключен». */
export function tunnelCheck(t: TunnelStateFile | null, alive: (pid: number) => boolean): RemoteCheck {
  if (!t || t.state === 'off' || (t.pid > 0 && !alive(t.pid))) return check('tunnel', 'off', `${L.tunnel}: ${TUNNEL_STATE_LABEL.off}`, TUNNEL_START_HINT);
  const reason = oneLine(t.reason);
  const why = reason ? ` — ${reason}` : '';
  switch (t.state) {
    case 'up':
      return check('tunnel', 'ok', `${L.tunnel}: ${TUNNEL_STATE_LABEL.up}`);
    case 'connecting':
      return check('tunnel', 'wait', `${L.tunnel}: ${TUNNEL_STATE_LABEL.connecting}`);
    case 'waiting':
      return check('tunnel', 'warn', `${L.tunnel}: ${TUNNEL_STATE_LABEL.waiting}${why}`, t.attention ? ATTENTION_HINT : 'канал пробует снова сам');
    case 'failed':
      return check('tunnel', 'fail', `${L.tunnel}: ${TUNNEL_STATE_LABEL.failed}${why}`, t.attention ? ATTENTION_HINT : 'на ПК: qed remote status — покажет причину');
  }
}

/** `CertManager.verifyDns()`, or the failure of the call itself. */
export type DnsResult = { state: 'ok' | 'fail' | 'wait'; addresses: string[]; waitMin?: number } | { error: string };

/** `provider` — whose key is kept (null — none): the hint names it. */
export function dnsCheck(domain: string, r: DnsResult | null, provider: DnsProviderId | null, manual = false): RemoteCheck {
  if (!r) return check('dns', 'wait', `${L.dns}: проверяю`);
  if ('error' in r) return check('dns', 'warn', `${L.dns}: DNS не ответил`, 'проверю позже сам');
  const fix = manual ? `добавь запись A для ${domain} с адресом VPS` : provider ? 'после получения сертификата QED добавит запись A для свободного поддомена' : `для свободного поддомена сохрани ${keyOf(null)}`;
  switch (r.state) {
    case 'ok':
      return check('dns', 'ok', `${L.dns}: ${domain} ведёт на VPS`);
    case 'wait':
      // CertManager changed the A record a moment ago: resolvers keep the old one up to its TTL + the publication
      return check('dns', 'wait', `${L.dns}: запись ${domain} только что поменялась — DNS ещё отдаёт старую`, r.waitMin ? `DNS обновится сам — до ${r.waitMin} мин` : 'DNS обновится сам');
    case 'fail': {
      const hint = r.addresses.some((a) => a.includes(':'))
        ? 'у этого имени есть адрес IPv6 (AAAA) → выбери свободный поддомен для QED'
        : 'QED не заменяет существующие адреса → выбери свободный поддомен';
      return r.addresses.length
        ? check('dns', 'fail', `${L.dns}: ${domain} ведёт не на VPS, а на ${r.addresses.join(', ')}`, hint)
        : check('dns', 'fail', `${L.dns}: ${domain} не найден в DNS`, fix);
    }
  }
}

export function certCheck(info: CertInfo, provider: DnsProviderId | null, now: Date = new Date(), manual = false): RemoteCheck {
  const renew = manual ? 'проверь записи DNS и нажми «Получить сейчас»' : `проверь ${keyOf(provider)} и нажми «Получить сейчас»`;
  const until = shortDate(info.not_after, now);
  const step = info.step ? ` — ${oneLine(info.step)}` : '';
  const problem = info.problem ? oneLine(info.problem) : '';
  switch (info.state) {
    case 'valid':
      return problem
        ? check('cert', 'warn', `${L.cert}: ${CERT_STATE_LABEL.valid} до ${until}; продлить не вышло — ${problem}`, manual ? renew : 'повторю сам — или нажми «Получить сейчас»')
        : check('cert', 'ok', `${L.cert}: ${CERT_STATE_LABEL.valid} до ${until}`);
    case 'renewing':
      return check('cert', 'ok', `${L.cert}: ${CERT_STATE_LABEL.valid} до ${until}, ${CERT_STATE_LABEL.renewing}${step}`);
    case 'issuing':
      return check('cert', 'wait', `${L.cert}: ${CERT_STATE_LABEL.issuing}${step}`);
    case 'none':
      if (manual) return check('cert', 'off', `${L.cert}: ${CERT_STATE_LABEL.none}`, renew);
      if (!provider) return check('cert', 'off', `${L.cert}: ${CERT_STATE_LABEL.none}`, `сохрани ${keyOf(null)} — QED получит сертификат сам`);
      return problem
        ? check('cert', 'fail', `${L.cert}: ${CERT_STATE_LABEL.failed} — ${problem}`, renew)
        : check('cert', 'wait', `${L.cert}: ${CERT_STATE_LABEL.none}, скоро получу`);
    case 'expired':
      return check('cert', 'fail', `${L.cert}: ${CERT_STATE_LABEL.expired} ${until}`, provider || manual ? 'нажми «Получить сейчас»' : `сохрани ${keyOf(null)} — QED получит новый сам`);
    case 'failed':
      return check('cert', 'fail', `${L.cert}: ${CERT_STATE_LABEL.failed}${problem ? ` — ${problem}` : ''}`, renew);
  }
}

/**
 * `CertManager.verifyCaa()`; `wait` — QED has just put the records through the API, resolvers may still answer «none»;
 * `cloudflare` — Cloudflare added CAA records of its CAs next to ours (Universal SSL): any method of them is allowed again.
 */
export type CaaResult = 'ok' | 'missing' | 'wrong' | 'unknown' | 'wait' | 'cloudflare';

/** The person adds or fixes the CAA records by hand (the section shows them): only these verdicts ask for it. */
export function caaByHand(r: CaaResult | null): boolean {
  return r === 'missing' || r === 'wrong';
}

/** `provider` — where the person adds the records by hand (null — no key: «в DNS домена»). */
export function caaCheck(r: CaaResult | null, records: CaaRecord[], provider: DnsProviderId | null = null): RemoteCheck {
  const where = provider ? DNS_PROVIDER_LABEL[provider] : 'DNS домена';
  if (!records.length) return check('caa', 'off', `${L.caa}: появится после первого сертификата`);
  switch (r) {
    case null:
      return check('caa', 'wait', `${L.caa}: проверяю`);
    case 'ok':
      return check('caa', 'ok', `${L.caa}: записи CAA на месте`);
    case 'wait':
      return check('caa', 'wait', `${L.caa}: записи CAA поставлены — DNS ещё отдаёт старое`, 'DNS обновится сам — делать ничего не нужно');
    case 'missing':
      return check('caa', 'warn', `${L.caa}: записей CAA нет`, `добавь в ${where} две записи CAA — они ниже`);
    case 'wrong':
      return check('caa', 'warn', `${L.caa}: записи CAA не те`, `поправь записи CAA в ${where} по образцу ниже`);
    case 'cloudflare':
      return check(
        'caa',
        'warn',
        `${L.caa}: Cloudflare добавил свои записи CAA — сертификат на адрес может получить не только этот ПК`,
        'выключи Universal SSL: Cloudflare → SSL/TLS → Edge Certificates; сайты этой зоны через Cloudflare потеряют https',
      );
    case 'unknown':
      return check('caa', 'warn', `${L.caa}: DNS не ответил`, 'проверю позже сам');
  }
}

/** The self-test through the internet: GET https://<domain>/api/ping came back with our `n`. */
export type PathResult = { ok: true } | { ok: false; reason: string };

export interface PathFacts {
  url: string;
  listen: number;
  /** the parts did not start (a reason for a person) */
  broken: string | null;
  /** this process holds the device listener's port */
  owner: boolean;
  /** the channel works, the domain points to the VPS, the certificate is in use */
  ready: boolean;
  /** a test is running */
  pending: boolean;
  result: PathResult | null;
}

export function pathCheck(f: PathFacts): RemoteCheck {
  if (f.broken) return check('path', 'fail', `${L.path}: не запущен — ${f.broken}`, 'перезапусти QED');
  if (!f.owner) return check('path', 'fail', `${L.path}: порт ${f.listen} на ПК занят другой программой`, 'закрой её (или второй сервер QED) и перезапусти QED');
  if (!f.ready) return check('path', 'off', `${L.path}: проверю, когда заработают канал, адрес и сертификат`);
  if (f.pending || !f.result) return check('path', 'wait', `${L.path}: проверяю`);
  if (f.result.ok) return check('path', 'ok', `${L.path}: ${f.url} открывается`);
  return check('path', 'fail', `${L.path}: не работает — ${f.result.reason}`, 'на ПК: qed remote status — покажет, где обрыв');
}

/** The checks while the access is not set up: only the channel is real. */
export function unconfiguredChecks(tunnel: RemoteCheck): RemoteCheck[] {
  return [
    tunnel,
    check('dns', 'off', `${L.dns}: не настроен`),
    check('cert', 'off', `${L.cert}: ${CERT_STATE_LABEL.none}`),
    check('caa', 'off', `${L.caa}: не настроена`),
    check('path', 'off', `${L.path}: не настроен`, 'на ПК: qed remote vps <сервер>'),
  ];
}

/** A check this process does not run while another one holds the port. */
export function idleCheck(kind: 'dns' | 'caa'): RemoteCheck {
  return check(kind, 'off', `${L[kind]}: не проверен`);
}

/**
 * GET https://<domain>/api/ping?n=… through the internet with the usual root certificates: the answer must be ours
 * (`{app:'qed', n}`). Never throws; the reason is one line for a person. `o.host` + `o.port` — the connection goes there
 * while the name in the TLS hello, the certificate check and Host stay the domain (the channel over UDP, T-236: the
 * client's forward on the PC to the VPS's 443); `o.ca` — tests: their own root.
 */
export function pingThrough(domain: string, n: string, timeoutMs = 10_000, o: { host?: string; port?: number; ca?: string } = {}): Promise<PathResult> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: PathResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const target = new URL(`https://${domain}`);
    const name = target.hostname.replace(/^\[|\]$/g, '');
    const headers = { 'user-agent': 'qed-self-check', host: target.host };
    const req = https.get({ host: o.host ?? name, port: o.port ?? (Number(target.port) || 443), path: `${ROUTES.ping}?n=${encodeURIComponent(n)}`, agent: false, servername: name, headers, ...(o.ca ? { ca: o.ca } : {}) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        body += d;
        if (body.length > 4096) req.destroy();
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return finish({ ok: false, reason: `адрес ответил кодом ${res.statusCode}` });
        try {
          const j = JSON.parse(body) as { app?: unknown; n?: unknown };
          finish(j && j.app === 'qed' && j.n === n ? { ok: true } : { ok: false, reason: 'по адресу отвечает не этот сервер QED' });
        } catch {
          finish({ ok: false, reason: 'по адресу отвечает не сервер QED' });
        }
      });
      res.on('error', (e) => finish({ ok: false, reason: pingReason(e as NodeJS.ErrnoException) }));
    });
    const timer = setTimeout(() => {
      finish({ ok: false, reason: `нет ответа за ${Math.round(timeoutMs / 1000)} с` });
      req.destroy();
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (e) => finish({ ok: false, reason: pingReason(e as NodeJS.ErrnoException) }));
  });
}

/** Why the self-test failed, for a person. */
export function pingReason(e: NodeJS.ErrnoException): string {
  const code = e.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'адрес не находится в DNS';
  if (code === 'ECONNREFUSED') return 'VPS не принимает соединения на порт 443';
  if (code === 'ECONNRESET' || code === 'EPIPE' || /socket hang up/i.test(e.message)) return 'соединение оборвалось — маршрут на VPS или канал до ПК не пропускает';
  if (code === 'ETIMEDOUT' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'VPS не отвечает';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) return `сертификат по адресу не принят (${code}) — отвечает не этот ПК`;
  if (code === 'EPROTO' || /SSL|TLS/i.test(e.message)) return 'не удалось договориться о шифровании — отвечает не этот ПК';
  return oneLine(e.message) || 'неизвестная ошибка';
}
