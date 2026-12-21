/**
 * Notifications of a paired device when Claude waits for the user (T-034, ui/design/devices.md): switched on only by a press
 * (the browser asks for the permission inside that press — Safari refuses a request that does not come from one):
 * Notification.requestPermission() → the service worker /sw.js → the server's VAPID key (GET /api/push) →
 * pushManager.subscribe → PUT /api/push. Off: DELETE /api/push, then unsubscribe.
 *
 * The browser keeps the subscription across pairings: a device paired again gets it back on the server by itself
 * (`syncPush` at start), without asking — the person said yes on this browser already.
 */
import type { PushSubscriptionJson } from '@shared/api';
import { ApiError } from '../api';
import { errorText, remoteRest } from './api';
import { isStandalone } from './browser';
import { base64UrlToBytes, deviceOs, pushSupport, sameKey, type PushEnv, type PushSupport, type UaFacts } from './device';

export const SW_URL = '/sw.js';

/**
 * The device's service worker (sw.js: the «Нет связи с ПК» page when the PC is out of reach, notifications), registered
 * as soon as /api/me said «device» — not only when notifications are switched on. Silent: without it the browser shows
 * its own error page, and notifications register it again when switched on.
 */
export async function registerWorker(): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) return;
    await navigator.serviceWorker.register(SW_URL, { scope: '/' });
  } catch {
    /* no worker here (private mode, an old browser) */
  }
}

/** The browser's notification APIs as this module uses them (tests pass fakes). */
export interface PushBrowser {
  env: PushEnv;
  facts: UaFacts;
  requestPermission: () => Promise<NotificationPermission>;
  /** registers /sw.js (scope /) and waits for it to be active */
  register: () => Promise<ServiceWorkerRegistration>;
  /** the registration already there, without registering one */
  existing: () => Promise<ServiceWorkerRegistration | undefined>;
}

export function uaFacts(): UaFacts {
  return { ua: navigator.userAgent, touch: navigator.maxTouchPoints ?? 0, standalone: isStandalone() };
}

export function realBrowser(): PushBrowser {
  const sw = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const env: PushEnv = {
    secure: typeof window !== 'undefined' && window.isSecureContext,
    serviceWorker: sw,
    pushManager: typeof window !== 'undefined' && 'PushManager' in window,
    notification: typeof Notification !== 'undefined',
    permission: typeof Notification !== 'undefined' ? Notification.permission : null,
  };
  return {
    env,
    facts: uaFacts(),
    requestPermission: () => Notification.requestPermission(),
    register: async () => {
      await navigator.serviceWorker.register(SW_URL, { scope: '/' });
      return navigator.serviceWorker.ready;
    },
    existing: () => (sw ? navigator.serviceWorker.getRegistration('/') : Promise.resolve(undefined)),
  };
}

/** Why notifications cannot be on, in words for the settings row; null — they can. */
export function supportText(s: PushSupport): string | null {
  if (s === 'ios-app-only') return 'На iPhone уведомления приходят только в приложение: Поделиться → На экран «Домой», потом открой QED оттуда.';
  if (s === 'unsupported') return 'Этот браузер не умеет уведомления.';
  if (s === 'denied') return 'Уведомления запрещены для этого сайта → разреши их в настройках сайта (значок слева от адреса), потом включи здесь.';
  return null;
}

/** The browser's own subscription of this page, if any. */
export async function currentSubscription(b: PushBrowser): Promise<PushSubscription | null> {
  const support = pushSupport(b.env, b.facts);
  if (support === 'unsupported' || support === 'ios-app-only') return null;
  try {
    const reg = await b.existing();
    return (await reg?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

/** `PushSubscription.toJSON()` as the server takes it; null — the browser gave no keys (it cannot encrypt for us). */
export function subscriptionJson(sub: Pick<PushSubscription, 'toJSON'>): PushSubscriptionJson | null {
  const j = sub.toJSON();
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) return null;
  return { endpoint: j.endpoint, expirationTime: j.expirationTime ?? null, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } };
}

/** What a refusal of the browser's push service means for the person. */
function subscribeProblem(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError') return 'Браузер не разрешил уведомления → разреши их в настройках сайта и включи снова.';
  if (name === 'AbortError' || name === 'InvalidStateError') return 'Служба уведомлений браузера не ответила → попробуй позже.';
  return `Не включились: ${String((e as Error)?.message ?? e)}`;
}

/**
 * Switches notifications on. Must be called straight from a press: the permission is asked before anything else.
 * null — on; otherwise one line «что не так → что сделать».
 */
export async function enablePush(b: PushBrowser = realBrowser()): Promise<string | null> {
  const support = pushSupport(b.env, b.facts);
  if (support !== 'ready') return supportText(support);
  let permission: NotificationPermission;
  try {
    permission = await b.requestPermission();
  } catch (e) {
    return subscribeProblem(e);
  }
  if (permission === 'denied') return supportText('denied');
  if (permission !== 'granted') return 'Вопрос браузера об уведомлениях закрыт без ответа → включи ещё раз и выбери «Разрешить».';
  let sub: PushSubscription;
  try {
    const reg = await b.register();
    const { public_key } = await remoteRest.pushKey();
    const key = base64UrlToBytes(public_key);
    if (!key || key.length !== 65) return 'Сервер дал неверный ключ уведомлений → перезапусти QED на ПК.';
    let old = await reg.pushManager.getSubscription();
    // made with another key (the PC made a new one): the browser refuses a second subscription until the old one goes
    if (old && !sameKey(old.options.applicationServerKey, key)) {
      await old.unsubscribe().catch(() => false);
      old = null;
    }
    sub = old ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key as BufferSource }));
  } catch (e) {
    return e instanceof ApiError ? `Не включились: ${errorText(e)}` : subscribeProblem(e);
  }
  const json = subscriptionJson(sub);
  if (!json) return 'Браузер не дал ключей подписки → уведомления здесь не заработают.';
  try {
    await remoteRest.pushSave(json);
  } catch (e) {
    return `Не включились: ${errorText(e)}`;
  }
  return null;
}

/** Switches notifications off: the server forgets the subscription first (it is what sends), then the browser. */
export async function disablePush(b: PushBrowser = realBrowser()): Promise<string | null> {
  try {
    await remoteRest.pushDrop();
  } catch (e) {
    return `Не выключились: ${errorText(e)}`;
  }
  const sub = await currentSubscription(b);
  await sub?.unsubscribe().catch(() => false);
  return null;
}

/**
 * At the start of a paired device: the browser has a subscription and the permission, the server has none (a device
 * paired again, the server dropped a stale one) → give it to the server. Silent: nothing to say when it fails.
 */
export async function syncPush(serverHas: boolean, b: PushBrowser = realBrowser()): Promise<boolean> {
  if (serverHas || b.env.permission !== 'granted') return false;
  const sub = await currentSubscription(b);
  const json = sub && subscriptionJson(sub);
  if (!json) return false;
  try {
    await remoteRest.pushSave(json);
    return true;
  } catch {
    return false;
  }
}

/** The soft offer after the first pairing on this browser: set before the reload into the board, asked once. */
const OFFER_KEY = 'qed.pushOffer';
const OFFERED_KEY = 'qed.pushOffered';

function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** The device was just paired: the board offers notifications once (unless this browser was offered them before). */
export function markPushOffer(): void {
  try {
    const s = ls();
    if (s && !s.getItem(OFFERED_KEY)) s.setItem(OFFER_KEY, '1');
  } catch {
    /* private mode */
  }
}

/** Offer now? Only once, only where notifications can be switched on and are not on yet. */
export function pushOfferDue(support: PushSupport, on: boolean): boolean {
  try {
    const s = ls();
    if (!s?.getItem(OFFER_KEY)) return false;
    if (support === 'ready' && !on) return true;
    // nothing to offer here (an iPhone outside the app, blocked notifications, on already): never ask again
    pushOfferAnswered();
    return false;
  } catch {
    return false;
  }
}

export function pushOfferAnswered(): void {
  try {
    const s = ls();
    s?.removeItem(OFFER_KEY);
    s?.setItem(OFFERED_KEY, '1');
  } catch {
    /* private mode */
  }
}

/** An iPhone / iPad (its hints differ: notifications only in the installed app). */
export const isApple = (f: UaFacts): boolean => ['iPhone', 'iPad'].includes(deviceOs(f) ?? '');
