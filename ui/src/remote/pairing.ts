/**
 * Pairing a device with the board on the PC (T-034, ui/design/devices.md) — the pure part: the code as typed or as it came in
 * the address (`#pair=<code>` of the QR), the code shown big on the PC, the countdown of the window, and what the device
 * says when the PC refuses («что не так → что сделать»).
 */
import { PAIR_CHECK_DIGITS, PAIR_CODE_DIGITS, PAIR_WINDOW_MS, type ErrorResponse, type PairState } from '@shared/api';
import { PAIR_STATE_LABEL } from '@shared/labels';

/**
 * The digits of a typed or pasted code: spaces, dashes, a pasted address around it — all ignored; full-width digits of
 * some keyboards count (NFKC). null — not exactly PAIR_CODE_DIGITS digits.
 */
export function normalizeCode(raw: string): string | null {
  const digits = raw.normalize('NFKC').replace(/\D/g, '');
  return digits.length === PAIR_CODE_DIGITS ? digits : null;
}

/** How many digits the field holds now (for the hint «ещё N цифр»). */
export function codeDigits(raw: string): number {
  return raw.normalize('NFKC').replace(/\D/g, '').length;
}

/** `#pair=482913` of the address the QR holds → the code; null — no code there. */
export function codeFromHash(hash: string): string | null {
  const m = /(?:^#|[#&])pair=([^&]*)/.exec(hash);
  if (!m) return null;
  let v = m[1];
  try {
    v = decodeURIComponent(v);
  } catch {
    /* as is */
  }
  return normalizeCode(v);
}

/** The address without `pair=…` in its hash (the code must not stay in the history and be sent again on reload). */
export function withoutPairHash(hash: string): string {
  const rest = hash
    .replace(/^#/, '')
    .split('&')
    .filter((p) => p && !p.startsWith('pair='));
  return rest.length ? `#${rest.join('&')}` : '';
}

/** «482 913»: groups of three, the way the PC shows the code and the way it is read aloud. */
export function formatCode(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, '$1 ');
}

/**
 * The check digits of a claim (`PairClaimResponse.check`, `PairRequest.check`): the device shows them while it waits,
 * the PC shows them by the request — «Разрешить» only when both screens show the same. null — none or not
 * PAIR_CHECK_DIGITS digits (a server before them): nothing is shown, the pairing works as before.
 */
export function checkOf(x: unknown): string | null {
  return typeof x === 'string' && x.length === PAIR_CHECK_DIGITS && /^\d+$/.test(x) ? x : null;
}

/** A claim waiting for «Разрешить», as the device keeps it to come back to it after a reload of the page. */
export interface PendingClaim {
  /** the claim's secret (`PairClaimResponse.request`): asks /api/pair/status, gets the cookie once approved */
  request: string;
  check: string | null;
  name: string;
  /** when it was sent, ms */
  since: number;
}

/** sessionStorage (this tab only, gone with it): a page reloaded or brought back by the phone keeps waiting. */
const CLAIM_KEY = 'qed.pairClaim';
type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
function tabStore(): KeyStore | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function saveClaim(c: PendingClaim, store: KeyStore | null = tabStore()): void {
  try {
    store?.setItem(CLAIM_KEY, JSON.stringify(c));
  } catch {
    /* private mode: a reload then starts over */
  }
}

/** The claim this tab sent and still waits for; null — none, unreadable, or older than its window (+30 s). */
export function loadClaim(now: number, store: KeyStore | null = tabStore()): PendingClaim | null {
  try {
    const raw = store?.getItem(CLAIM_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<PendingClaim>;
    if (typeof c.request !== 'string' || !c.request || typeof c.since !== 'number' || now - c.since > PAIR_WINDOW_MS + 30_000 || c.since > now + 60_000) {
      store?.removeItem(CLAIM_KEY);
      return null;
    }
    return { request: c.request, check: checkOf(c.check), name: typeof c.name === 'string' ? c.name : '', since: c.since };
  } catch {
    return null;
  }
}

export function clearClaim(store: KeyStore | null = tabStore()): void {
  try {
    store?.removeItem(CLAIM_KEY);
  } catch {
    /* nothing kept */
  }
}

/** The time left of a pairing window: «9:41»; «0:00» once it is over. */
export function countdown(expiresAt: string, now: number): string {
  const t = Date.parse(expiresAt);
  const left = Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : 0;
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/** The window is over by its clock. */
export function expired(expiresAt: string, now: number): boolean {
  const t = Date.parse(expiresAt);
  return !Number.isFinite(t) || t <= now;
}

const PAIR_PATH = 'на ПК: Настройки → Устройства → «Привязать устройство»';

/** The device asked while the PC has no pairing window open. */
export const PROBLEM_NOT_OPEN = `Привязка на ПК не включена → ${PAIR_PATH}.`;
export const PROBLEM_TOO_MANY = 'Слишком много неверных кодов → начни привязку на ПК заново.';
export const PROBLEM_TOO_FAST = 'Слишком часто → подожди пару секунд и попробуй снова.';
export const PROBLEM_WRONG = 'Код не подошёл → проверь цифры на экране ПК.';
export const PROBLEM_OFFLINE = 'Нет связи с ПК → проверь интернет и попробуй снова.';
export const PROBLEM_DIGITS = `Код — ${PAIR_CODE_DIGITS} цифр с экрана ПК.`;

/** What a failed answer to the device says (an ApiError-like: HTTP status, the server's words, its machine code). */
export interface Failure {
  status: number;
  message?: string;
  code?: ErrorResponse['code'];
}

/**
 * POST /api/pair/claim refused → one line «что не так → что сделать». The server's own words win where they exist (its
 * lines already say what to do); the fallbacks name the same steps. 0 — the PC could not be reached at all.
 */
export function claimProblem(f: Failure): string {
  if (f.status === 0) return PROBLEM_OFFLINE;
  // the server's 403 / 429 say what to do themselves; one 429 has several reasons (too fast, too many claims waiting)
  if (f.message && !/^HTTP \d+$/.test(f.message)) return sentence(f.message);
  if (f.code === 'too-many') return PROBLEM_TOO_MANY;
  if (f.status === 429) return PROBLEM_TOO_FAST;
  if (f.status === 403) return PROBLEM_NOT_OPEN;
  if (f.status === 400 || f.status === 404) return PROBLEM_WRONG;
  return `ПК не принял код (ошибка ${f.status}) → попробуй снова.`;
}

/** A state of the claim as the device shows it, from PAIR_STATE_LABEL: «Ждёт разрешения на ПК», «Привязано». */
export function stateLabel(state: PairState): string {
  return sentence(PAIR_STATE_LABEL[state]);
}

/** What the device says once the PC decided against it, or the window closed. null — nothing wrong (waiting / approved). */
export function stateProblem(state: PairState): string | null {
  // the PC refused the claim — «Отклонить», or the pairing window closed there while the device waited
  if (state === 'rejected') return `${stateLabel('rejected')} или привязку там закрыли → начни её на ПК заново и введи новый код.`;
  if (state === 'expired') return `${stateLabel('expired')} или привязку на ПК закрыли → начни привязку на ПК заново.`;
  return null;
}

/** A line of the server starts with a capital (it may come lowercase: «привязка не включена — …»). */
export function sentence(s: string): string {
  const t = s.trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}
