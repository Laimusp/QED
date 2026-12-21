/**
 * Pure helpers of the access from other devices (T-034, ui/design/devices.md): which page this is, what the device calls
 * itself, how to install the board as an app, what notifications this browser can do. No DOM access here — callers pass
 * `location`, the user agent and the browser's capabilities, so the tests run in node.
 */

/** The hosts of the board on the PC: everything else opened over https is another device (https://qed.example.com). */
const PC_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The page came from the device listener: https and not the PC's loopback. */
export function isDevicePage(loc: Pick<Location, 'protocol' | 'hostname'>): boolean {
  return loc.protocol === 'https:' && !PC_HOSTS.has(loc.hostname.toLowerCase());
}

/** What the device is, as far as the user agent tells. `touch` — `navigator.maxTouchPoints` (an iPad says «Macintosh»). */
export interface UaFacts {
  ua: string;
  touch?: number;
  /** the page runs as an installed app (display-mode standalone, iOS `navigator.standalone`) */
  standalone?: boolean;
}

export type DeviceOs = 'Android' | 'iPhone' | 'iPad' | 'Mac' | 'Windows' | 'ChromeOS' | 'Linux' | null;

export function deviceOs({ ua, touch = 0 }: UaFacts): DeviceOs {
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  // iPadOS 13+ asks for desktop sites with a Mac user agent; only the touch screen gives it away
  if (/Macintosh|Mac OS X/.test(ua)) return touch > 1 ? 'iPad' : 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Linux|X11/.test(ua)) return 'Linux';
  return null;
}

/** The browser by its own token; order matters: Edge, Opera, Yandex and Samsung also say «Chrome», Chrome also says «Safari». */
export function deviceBrowser(ua: string): string | null {
  if (/YaBrowser\//.test(ua)) return 'Яндекс Браузер';
  if (/SamsungBrowser\//.test(ua)) return 'Samsung Internet';
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\/|OPT\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'Firefox';
  if (/CriOS\/|Chrome\/|Chromium\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua) && /Version\/|Mobile\//.test(ua)) return 'Safari';
  return null;
}

/** The longest name the PC keeps (the server cuts the rest). */
export const DEVICE_NAME_MAX = 40;
/** A device the user agent tells nothing about. */
export const DEVICE_NAME_FALLBACK = 'Устройство';

/**
 * The name the device offers for the PC's list: «Android · Chrome», «iPhone · Safari», «Mac · Safari»; the installed app
 * — «iPhone · приложение» (on an iPhone the app keeps its own data apart from Safari: both can be paired, and the PC
 * must tell them apart). The person may change it on the pairing screen.
 */
export function deviceName(f: UaFacts): string {
  const os = deviceOs(f);
  const browser = f.standalone ? 'приложение' : deviceBrowser(f.ua);
  const name = [os, browser].filter(Boolean).join(' · ');
  return (name || DEVICE_NAME_FALLBACK).slice(0, DEVICE_NAME_MAX);
}

/** The name as typed: one line, no longer than the PC keeps; empty — the suggested one. */
export function cleanDeviceName(typed: string, suggested: string): string {
  const one = typed.replace(/\s+/g, ' ').trim().slice(0, DEVICE_NAME_MAX).trim();
  return one || suggested || DEVICE_NAME_FALLBACK;
}

/**
 * How to put the board on this device as an app, if at all:
 * - `prompt` — the browser offers its own install dialog (`beforeinstallprompt`: Chrome, Edge, Samsung, Yandex);
 * - `ios` — iPhone / iPad: Share → «На экран «Домой»»; the app keeps its own data, so install first, pair in the app;
 * - `mac-safari` — Safari on a Mac: File → «Добавить в Dock»; the same about its data;
 * - null — already an app, or the browser cannot.
 */
export type InstallHint = 'prompt' | 'ios' | 'mac-safari' | null;

export function installHint(f: UaFacts, hasPrompt: boolean): InstallHint {
  if (f.standalone) return null;
  const os = deviceOs(f);
  if (os === 'iPhone' || os === 'iPad') return 'ios';
  if (hasPrompt) return 'prompt';
  if (os === 'Mac' && deviceBrowser(f.ua) === 'Safari') return 'mac-safari';
  return null;
}

/** What the browser has for notifications (the parts of `window` that matter). */
export interface PushEnv {
  secure: boolean;
  serviceWorker: boolean;
  pushManager: boolean;
  notification: boolean;
  /** `Notification.permission`; null — no Notification API */
  permission: NotificationPermission | null;
}

/**
 * - `ios-app-only` — an iPhone / iPad outside the installed app: Safari gives web push only to the app on the home screen;
 * - `unsupported` — no service worker, no push or not https;
 * - `denied` — the person blocked notifications for this site: only the site settings of the browser can undo it;
 * - `ready` — can be switched on (the browser asks for the permission on the first switch).
 */
export type PushSupport = 'ios-app-only' | 'unsupported' | 'denied' | 'ready';

export function pushSupport(env: PushEnv, f: UaFacts): PushSupport {
  const os = deviceOs(f);
  const can = env.secure && env.serviceWorker && env.pushManager && env.notification;
  if (!can) return (os === 'iPhone' || os === 'iPad') && !f.standalone ? 'ios-app-only' : 'unsupported';
  if (env.permission === 'denied') return 'denied';
  return 'ready';
}

/** base64url (the VAPID key of GET /api/push) → bytes for `pushManager.subscribe`; null — not base64url. */
export function base64UrlToBytes(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** The key a subscription was made with equals the server's (the server made a new VAPID key → subscribe again). */
export function sameKey(a: ArrayBuffer | ArrayBufferView | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  if (x.length !== b.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false;
  return true;
}
