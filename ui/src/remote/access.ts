/**
 * May this page show the board (T-034, ui/design/devices.md)? Asked once before the board starts (start.ts → startAccess):
 * GET /api/me — the PC board, a paired device, or a device without access (401 'unpaired') → the pairing screen instead
 * of the board, no WebSocket at all (the server would refuse it).
 *
 * A device can lose its access while its board is open: revoked on the PC (its WebSockets close with
 * WS_CLOSE_UNPAIRED → `lostAccess`), or while the phone slept — then the reconnect is refused at the HTTP upgrade and the
 * browser reports a plain close (1006), and REST answers 401. So on a device every close of the connection and every
 * 401 of `/api/*` asks /api/me again (at most once per RECHECK_MS); 401 there → the pairing screen.
 *
 * The PC board (http://127.0.0.1) never waits for /api/me longer than PC_WAIT_MS: an old server without the route, a
 * busy one — the board starts as before. A device page without an answer waits for the PC (the «нет связи» screen) and
 * asks again by itself.
 */
import { useSyncExternalStore } from 'react';
import type { DeviceInfo, MeResponse } from '@shared/api';
import { ws } from '../api';
import { errorText, isUnpaired, remoteRest } from './api';
import { isDevicePage } from './device';

/** checking — /api/me not answered yet; offline — a device page that got no answer; pair — the pairing screen; board — the board. */
export type AccessPhase = 'checking' | 'offline' | 'pair' | 'board';
/**
 * Why the pairing screen shows to a device that had access: revoked on the PC; unpaired by itself; or it was approved a
 * moment ago and the reload came back without the cookie (private mode, cookies blocked for the site).
 */
export type LostReason = 'revoked' | 'unpaired' | 'no-cookie';

export interface AccessState {
  phase: AccessPhase;
  /** who this page is to the server; null — unknown (an old server, the PC board without an answer) */
  me: MeResponse | null;
  reason: LostReason | null;
  /** offline: what went wrong the last time */
  problem: string | null;
}

/** The PC board waits for /api/me no longer than this, then starts anyway. */
export const PC_WAIT_MS = 1500;
/** A device asks /api/me again after a close or a 401 no more often than this. */
export const RECHECK_MS = 5000;
/** Wait this long after a WS close before asking /api/me — normal wake reconnects open first and cancel it (T-282). */
export const SOCKET_RECHECK_DELAY_MS = 1500;
/** A device page without an answer asks again after these pauses (the last one repeats). */
export const RETRY_MS = [1000, 2000, 5000, 10_000, 15_000];
/** localStorage hint that this device browser was paired before: lets WS connect in parallel with /api/me (T-282). */
export const PAIRED_HINT = 'qed.paired';

function wasPaired(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PAIRED_HINT) === '1';
  } catch {
    return false;
  }
}
function setPairedHint(on: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (on) localStorage.setItem(PAIRED_HINT, '1');
    else localStorage.removeItem(PAIRED_HINT);
  } catch {
    /* private mode */
  }
}

let state: AccessState = { phase: 'checking', me: null, reason: null, problem: null };
const listeners = new Set<() => void>();

function set(patch: Partial<AccessState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}
export function getAccess(): AccessState {
  return state;
}
export function subscribeAccess(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function useAccess<T>(selector: (a: AccessState) => T): T {
  return useSyncExternalStore(subscribeAccess, () => selector(state), () => selector(state));
}
/** This page is a paired device (its settings show «Это устройство», not the PC's section). */
export const isDevice = (a: AccessState = state): boolean => a.me?.where === 'device';
/** This page may change program settings («Вся программа») and start updates: the PC board, or a paired device with the «Настройки» right (T-341). */
export const canChangeSettings = (a: AccessState = state): boolean =>
  a.me ? a.me.where !== 'device' || a.me.device.permissions?.settings === true : !devicePage;

/** GET /api/me reduced to what the page does next. */
export type MeResult = { kind: 'me'; me: MeResponse } | { kind: 'unpaired' } | { kind: 'failed'; problem: string };

export async function askMe(timeoutMs?: number): Promise<MeResult> {
  const timer = timeoutMs ? new Promise<MeResult>((r) => setTimeout(() => r({ kind: 'failed', problem: 'сервер не ответил' }), timeoutMs)) : null;
  const asked = remoteRest.me().then(
    (me): MeResult => ({ kind: 'me', me }),
    (e): MeResult => (isUnpaired(e) ? { kind: 'unpaired' } : { kind: 'failed', problem: errorText(e) }),
  );
  return timer ? Promise.race([asked, timer]) : asked;
}

/** What the page shows for an answer: a device page without one waits for the PC; the PC board starts regardless. */
export function decide(r: MeResult, devicePage: boolean): AccessPhase {
  if (r.kind === 'unpaired') return 'pair';
  if (r.kind === 'me') return 'board';
  return devicePage ? 'offline' : 'board';
}

let boot: (() => void) | null = null;
let booted = false;
let devicePage = false;
let optimisticClosed = false;
let retries = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let socketRecheckTimer: ReturnType<typeof setTimeout> | null = null;

/** Asks /api/me and shows what it says; `start` runs once, when the board may start (start.ts: boot + the device's guards). */
export async function startAccess(start: () => void, page: Pick<Location, 'protocol' | 'hostname'> = location): Promise<void> {
  boot = start;
  devicePage = isDevicePage(page);
  // Previously-paired device: open WS in parallel with /api/me to save a full RTT on cold launch (T-282).
  // The server authenticates the WS upgrade with the exact same HttpOnly cookie; if /api/me reports unpaired or offline,
  // `apply()` closes the optimistic socket and switches to PairScreen / NoLinkScreen.
  if (devicePage && wasPaired() && !booted) {
    booted = true;
    boot();
  }
  apply(await askMe(devicePage ? undefined : PC_WAIT_MS));
  if (devicePage && typeof window !== 'undefined') {
    window.addEventListener('online', () => void retryAccess());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void retryAccess();
    });
  }
}

function apply(r: MeResult): void {
  const phase = decide(r, devicePage);
  if (phase === 'offline') {
    if (booted && !optimisticClosed) {
      optimisticClosed = true;
      ws.close();
    }
    set({ phase, problem: r.kind === 'failed' ? r.problem : null });
    scheduleRetry();
    return;
  }
  retries = 0;
  const justPaired = takeJustPaired();
  if (phase === 'pair') {
    setPairedHint(false);
    if (booted) ws.close();
    set({ phase, problem: null, reason: justPaired ? 'no-cookie' : state.reason });
    return;
  }
  if (r.kind === 'me' && r.me.where === 'device') setPairedHint(true);
  set({ phase, me: r.kind === 'me' ? r.me : null, problem: null });
  if (!booted) {
    booted = true;
    boot?.();
  } else if (optimisticClosed) {
    optimisticClosed = false;
    ws.connect?.();
  }
}

function scheduleRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  const ms = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)];
  retries++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryAccess();
  }, ms);
}

let retrying = false;
/** The offline screen asks again (its button, the network back, the page shown again). */
export async function retryAccess(): Promise<void> {
  if (state.phase !== 'offline' || retrying) return;
  retrying = true;
  try {
    apply(await askMe());
  } finally {
    retrying = false;
  }
}

/** A fresher copy of who this device is (its settings ask again: the push subscription the server keeps). */
export function setMe(me: MeResponse): void {
  set({ me });
}

/** Live update of this device's info (permissions, mini-agent, push) pushed over WS (`{type:'me', device}`, T-341). */
export function updateMeDevice(device: DeviceInfo): void {
  if (state.me?.where !== 'device') return;
  const p = device.permissions;
  set({
    me: {
      ...state.me,
      device: {
        ...device,
        ...(p && {
          permissions: {
            board: p.board === true,
            files: p.files === true,
            commands: p.commands === true,
            settings: p.settings === true,
          },
        }),
      },
    },
  });
}

const JUST_PAIRED = 'qed.justPaired';
/** The PC approved: the reload into the board must come back with the cookie; if not, the pairing screen says why. */
export function markJustPaired(): void {
  try {
    sessionStorage.setItem(JUST_PAIRED, '1');
  } catch {
    /* private mode: no hint then */
  }
}
function takeJustPaired(): boolean {
  try {
    const v = sessionStorage.getItem(JUST_PAIRED);
    sessionStorage.removeItem(JUST_PAIRED);
    return v === '1';
  } catch {
    return false;
  }
}

/**
 * The code of `#pair=<code>` (the QR) — at the start, or later when only the hash changes (the QR scanned again into the
 * same tab: no reload); start.ts takes it out of the address at once, the pairing screen sends it.
 */
let pairCode: string | null = null;
const pairCodeListeners = new Set<() => void>();
export function rememberPairCode(code: string | null): void {
  pairCode = code;
  if (code) for (const l of pairCodeListeners) l();
}
/** The pairing screen hears a code that came while it is open. */
export function onPairCode(fn: () => void): () => void {
  pairCodeListeners.add(fn);
  return () => {
    pairCodeListeners.delete(fn);
  };
}
/** The pairing screen fills it in and sends it once. */
export function takePairCode(): string | null {
  const c = pairCode;
  pairCode = null;
  return c;
}

/** set while the device unpairs itself: the 4401 that comes with it means «unpaired here», not «revoked on the PC» */
let unpairing = false;

/** The device has no access any more: no reconnects (the server refuses them), the pairing screen instead of the board. */
export function lostAccess(reason: LostReason = 'revoked'): void {
  setPairedHint(false);
  if (socketRecheckTimer) {
    clearTimeout(socketRecheckTimer);
    socketRecheckTimer = null;
  }
  if (state.phase === 'pair') return;
  ws.close();
  set({ phase: 'pair', reason: unpairing ? 'unpaired' : reason });
}

let checking = false;
let checkedAt = -Infinity;
/**
 * A device lost its connection or got a 401: ask /api/me (at most once per RECHECK_MS); 401 → the pairing screen.
 * Not while the page is hidden (a sleeping phone drops its socket): back in sight, the transport reconnects at once, and
 * a refused reconnect closes again — the check comes then.
 */
export async function recheckAccess(now: number = Date.now()): Promise<void> {
  if (state.phase !== 'board' || !isDevice() || checking || now - checkedAt < RECHECK_MS) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  checking = true;
  checkedAt = now;
  try {
    const r = await askMe();
    if (r.kind === 'unpaired') lostAccess('revoked');
    else if (r.kind === 'me') set({ me: r.me });
  } finally {
    checking = false;
  }
}

/** «Отвязать это устройство»: the server forgets the device, then the pairing screen. Refused → why. */
export async function unpairSelf(): Promise<string | null> {
  unpairing = true;
  try {
    await remoteRest.unpairSelf();
  } catch (e) {
    unpairing = false;
    // gone already (revoked meanwhile) — the same outcome
    if (!isUnpaired(e)) return errorText(e);
  }
  lostAccess('unpaired');
  unpairing = false;
  return null;
}

/** The path of a fetch argument, '' when it is not this page's origin. */
export function apiPath(input: RequestInfo | URL, base: string): string {
  try {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, base);
    return u.origin === new URL(base).origin ? u.pathname : '';
  } catch {
    return '';
  }
}

/** A 401 here means the device lost its access; /api/me and the pairing routes answer 401 / refuse on their own terms. */
export function guardedPath(path: string): boolean {
  return path.startsWith('/api/') && path !== '/api/me' && !path.startsWith('/api/pair/');
}

/**
 * The device's guards, before the board starts: every 401 of the board's REST asks /api/me again. The answer itself
 * passes on untouched — the callers see it as before.
 */
export function guardFetch(win: Pick<Window, 'fetch'> & { location: { href: string } } = window): void {
  const orig = win.fetch.bind(win);
  win.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await orig(input, init);
    if (res.status === 401 && guardedPath(apiPath(input, win.location.href))) void recheckAccess();
    return res;
  };
}

/**
 * After the board started (boot.ts set the handlers; WS_CLOSE_UNPAIRED reaches `lostAccess` through boot's
 * `onUnpaired`): a close of the connection schedules `/api/me` after `delayMs` (cancelled if the socket reopens first,
 * avoiding a wasted HTTPS round-trip on normal mobile wakes while still catching revoked devices whose reconnect fails, T-282).
 */
export function guardSocket(delayMs: number = SOCKET_RECHECK_DELAY_MS): void {
  const prevClose = ws.handlers.onClose;
  const prevOpen = ws.handlers.onOpen;
  ws.handlers.onOpen = () => {
    if (socketRecheckTimer) {
      clearTimeout(socketRecheckTimer);
      socketRecheckTimer = null;
    }
    prevOpen?.();
  };
  ws.handlers.onClose = () => {
    prevClose?.();
    if (delayMs <= 0) {
      void recheckAccess();
      return;
    }
    if (socketRecheckTimer) return;
    socketRecheckTimer = setTimeout(() => {
      socketRecheckTimer = null;
      void recheckAccess();
    }, delayMs);
  };
}

/** test helper */
export function resetAccess(next: Partial<AccessState> = {}): void {
  state = { phase: 'checking', me: null, reason: null, problem: null, ...next };
  boot = null;
  booted = false;
  devicePage = false;
  optimisticClosed = false;
  retries = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  if (socketRecheckTimer) clearTimeout(socketRecheckTimer);
  socketRecheckTimer = null;
  retrying = false;
  unpairing = false;
  checking = false;
  checkedAt = -Infinity;
  pairCode = null;
  for (const l of listeners) l();
}
