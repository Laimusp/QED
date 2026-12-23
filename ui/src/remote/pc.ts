/**
 * The PC board's side of the access from other devices (T-034): the section «Доступ с других устройств» reads
 * GET /api/remote when it opens and after every action; every change the server makes by itself (a pairing request, a
 * device online, the certificate) comes over WS `{type: 'remote'}` into the store. Each action answers the new
 * RemoteStatus → the store; refused → one line for the row that asked (a toast would lie under the modal window).
 */
import { PAIR_MAX_FAILURES, type DeviceInfo, type DevicePermissions, type PairingInfo, type RemoteCheck, type RemoteCheckState, type RemoteStatus } from '@shared/api';
import { CERT_STATE_LABEL, REMOTE_CHECK_LABEL } from '@shared/labels';
import { DEVICE_PERMISSION_LABEL } from '@shared/remote-labels';
import { ApiError } from '../api';
import { plural } from '../lib/text';
import { relTime } from '../lib/time';
import { setState } from '../store';
import { errorText, remoteRest } from './api';
import { expired, sentence } from './pairing';

/** A board newer than its server (only the interface was swapped): the routes are not there yet. */
export const OLD_SERVER_REMOTE = 'Сервер старой версии не знает доступа с других устройств → перезапусти QED.';

/** A 404 «маршрут … не найден» is a server from before T-034; any other refusal says why in its own words. */
function problem(e: unknown): string {
  if (e instanceof ApiError && e.status === 404 && /маршрут/i.test(e.message)) return OLD_SERVER_REMOTE;
  return errorText(e);
}

/** GET /api/remote → the store; refused → why (null — read). */
export async function loadRemote(): Promise<string | null> {
  try {
    setState({ remote: await remoteRest.status() });
    return null;
  } catch (e) {
    return problem(e);
  }
}

/** Runs one action of the section: its answer goes to the store; refused → why. */
export async function remoteAction(run: () => Promise<RemoteStatus>): Promise<string | null> {
  try {
    setState({ remote: await run() });
    return null;
  } catch (e) {
    return problem(e);
  }
}

let starting: Promise<string | null> | null = null;
/** Opens a pairing window; a second call while the first runs waits for it (a double click, React's double mount in dev). */
export function startPairing(): Promise<string | null> {
  starting ??= remoteAction(remoteRest.startPairing).finally(() => {
    starting = null;
  });
  return starting;
}

/** The pairing window the server holds and its clock still runs; null — none. */
export function livePairing(r: RemoteStatus | null, now: number): PairingInfo | null {
  return r?.pairing && !expired(r.pairing.expires_at, now) ? r.pairing : null;
}

/**
 * Why a pairing window the dialog showed is gone, from what was seen last:
 * approved — a device appeared that was not there when the dialog opened; expired — its time ran out;
 * too-many — one wrong code more would close it and it closed early; closed — someone else closed it (another board).
 */
export type PairingEnd = { kind: 'approved'; device: DeviceInfo } | { kind: 'expired' } | { kind: 'too-many' } | { kind: 'closed' };

export function pairingEnd(last: PairingInfo, before: ReadonlySet<string>, devices: readonly DeviceInfo[], now: number): PairingEnd {
  const added = devices.filter((d) => !before.has(d.id));
  if (added.length) return { kind: 'approved', device: added.at(-1)! };
  if (expired(last.expires_at, now + 1000)) return { kind: 'expired' };
  if (last.failures >= PAIR_MAX_FAILURES - 1) return { kind: 'too-many' };
  return { kind: 'closed' };
}

/** The headline of the section: does the access work, and if not — the first thing that does not. */
export interface Headline {
  state: RemoteCheck['state'];
  label: string;
  hint: string;
}

export function dnsSetupHint(domain: string | null, zone: string | null): string {
  if (domain && domain === zone) return 'Для основного домена настрой DNS вручную (--manual-dns) или выбери свободный поддомен.';
  return `Перед сохранением ключа QED проверит ${domain ?? 'имя доски'}. Если имя свободно, после выдачи сертификата QED добавит запись A. Существующие адреса и проксирование сохранятся.`;
}

export function headline(r: RemoteStatus): Headline {
  if (!r.configured) return { state: 'off', label: 'Доступ с других устройств не настроен', hint: 'Можно подключить свой сервер HTTPS или свой сертификат (qed serve --help) либо настроить канал SSH (qed remote vps).' };
  const where = (r.mode && r.mode !== 'vps-ssh' ? r.url : r.domain) ?? r.url ?? 'адрес';
  const bad = r.checks.find((c) => c.state === 'fail' || c.state === 'warn');
  // the whole way answers (the PC reached itself through the internet): devices get in — what is left (CAA, the extra
  // guard against a broken-into VPS) is an amber dot on «Работает», not «Пока не работает»; its words are in the line
  // «Адрес и сертификат» right under the devices (T-188), not twice
  if (r.checks.find((c) => c.kind === 'path')?.state === 'ok') return { state: bad ? 'warn' : 'ok', label: 'Работает', hint: where };
  if (bad) return { state: bad.state, label: 'Пока не работает', hint: checkLine(bad) };
  const wait = r.checks.find((c) => c.state === 'wait');
  if (wait) return { state: 'wait', label: 'Настраиваю…', hint: checkLine(wait) };
  const off = r.checks.find((c) => c.state === 'off');
  if (off || !r.checks.length) return { state: 'off', label: 'Пока не работает', hint: off ? checkLine(off) : 'Проверок ещё не было.' };
  return { state: 'ok', label: 'Работает', hint: where };
}

/** The worse first: the line of «Адрес и сертификат» names the check that needs the person most. */
const TROUBLE_ORDER: readonly RemoteCheckState[] = ['fail', 'warn', 'wait', 'off'];

/**
 * «Адрес и сертификат» in one line (T-188): every check passed — how many; else the worst check with what to do. A
 * Only managed certificates with automatic DNS need a registrar key.
 */
export function setupSummary(r: Pick<RemoteStatus, 'checks' | 'dns_key' | 'mode' | 'manual_dns'>): { state: RemoteCheckState; hint: string } {
  for (const state of TROUBLE_ORDER) {
    const c = r.checks.find((x) => x.state === state);
    if (c) return { state, hint: checkLine(c) };
  }
  if (!r.checks.length) return { state: 'off', hint: 'Проверок ещё не было.' };
  if ((r.mode ?? 'vps-ssh') === 'vps-ssh') {
    if (r.manual_dns) return { state: 'ok', hint: 'DNS вручную. Для продления сертификата понадобится новая запись TXT.' };
    if (!r.dns_key) return { state: 'warn', hint: 'Для продления сертификата выбери службу DNS и добавь её ключ в «Подробнее».' };
  }
  const n = r.checks.length;
  return { state: 'ok', hint: n === 1 ? 'Проверка пройдена.' : `Все ${plural(n, ['проверка', 'проверки', 'проверок'])} пройдены.` };
}

/** «Сертификат: не получен → вставь ключ NameSilo ниже» — the check's own words with what to do. */
export function checkLine(c: RemoteCheck): string {
  const text = c.text || REMOTE_CHECK_LABEL[c.kind];
  return c.hint ? `${text} → ${c.hint}` : text;
}

/**
 * The same under the check's label (its own row): the server's words begin with that label («Канал до VPS: работает»)
 * — the row shows «Работает», not the label twice.
 */
export function checkStateLine(c: RemoteCheck): string {
  const label = REMOTE_CHECK_LABEL[c.kind] ?? '';
  let text = (c.text || '').trim();
  if (label && text.toLowerCase().startsWith(`${label.toLowerCase()}:`)) text = capital(text.slice(label.length + 1).trim());
  if (!c.hint) return text;
  return text ? `${text} → ${c.hint}` : capital(c.hint);
}

/** A capital for a line that starts with a word; an address stays as it is («qed.example.com ведёт на VPS»). */
function capital(s: string): string {
  return /^\S*[./:]/.test(s) ? s : sentence(s);
}

/** dd.mm of an ISO time, local. */
function day(iso: string | null): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** The certificate in one line: «Действует до 21.01, продлится сам», «Получаю: жду, пока NameSilo…», «Не получен: …». */
export function certLine(c: RemoteStatus['cert'], auto = true): string {
  const word = CERT_STATE_LABEL[c.state] ?? c.state;
  const cap = word.charAt(0).toUpperCase() + word.slice(1);
  switch (c.state) {
    case 'valid':
      return `${cap} до ${day(c.not_after)}${auto ? ', продлится сам' : ''}${c.problem ? ` · последняя попытка: ${c.problem}` : ''}`;
    case 'renewing':
      return `Действует до ${day(c.not_after)} · ${word}${c.step ? `: ${c.step}` : ''}`;
    case 'issuing':
      return c.step ? `${cap}: ${c.step}` : `${cap} сертификат`;
    case 'expired':
      return `${cap} ${day(c.not_after)}${c.problem ? ` · ${c.problem}` : ''}`;
    case 'failed':
      return c.problem ? `${cap}: ${c.problem}` : cap;
    default:
      return c.problem ? `Сертификата нет · ${c.problem}` : 'Сертификата нет';
  }
}

/** A device in the PC's list: «на связи · уведомления», «было на связи 5 мин назад», «ещё не заходило». */
export function deviceLine(d: DeviceInfo, now: number = Date.now()): string {
  let seen: string;
  if (d.online) seen = 'на связи';
  else if (!d.last_seen) seen = 'ещё не заходило';
  else {
    const rel = relTime(d.last_seen, now);
    seen = rel === 'только что' ? 'было на связи только что' : /\d\.\d/.test(rel) ? `было на связи ${rel}` : `было на связи ${rel} назад`;
  }
  const added = day(d.added);
  return [seen, d.push ? 'уведомления' : '', added ? `привязано ${added}` : ''].filter(Boolean).join(' · ');
}

export const DEVICE_PERMISSION_KEYS: readonly (keyof DevicePermissions)[] = ['board', 'files', 'commands', 'settings'];

/** Short summary of granted device permissions for the collapsed «Права» row (T-370). */
export function deviceRightsSummary(permissions: DevicePermissions): string {
  const granted = DEVICE_PERMISSION_KEYS.filter((k) => permissions[k]).map((k) => DEVICE_PERMISSION_LABEL[k]);
  return granted.length ? granted.join(' · ') : 'Нет прав';
}
