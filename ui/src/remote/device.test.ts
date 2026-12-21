import { describe, expect, it } from 'vitest';
import { DEVICE_NAME_FALLBACK, base64UrlToBytes, cleanDeviceName, deviceName, installHint, isDevicePage, pushSupport, sameKey, type PushEnv } from './device';

const UA = {
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  androidYandex: 'Mozilla/5.0 (Linux; Android 13; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 YaBrowser/24.1.2.86.00 SA/3 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0',
  androidEdge: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
  iphoneFirefox: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/131.0 Mobile/15E148 Safari/605.1.15',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  winChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  winEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  winFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
  winOpera: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 OPR/114.0.0.0',
  linuxChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  chromeos: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
};

describe('which page this is', () => {
  it('a device: https and not the PC loopback; the PC board: http, 127.0.0.1, localhost', () => {
    expect(isDevicePage({ protocol: 'https:', hostname: 'qed.example.com' })).toBe(true);
    expect(isDevicePage({ protocol: 'http:', hostname: '127.0.0.1' })).toBe(false);
    expect(isDevicePage({ protocol: 'http:', hostname: 'localhost' })).toBe(false);
    expect(isDevicePage({ protocol: 'https:', hostname: 'localhost' })).toBe(false);
    expect(isDevicePage({ protocol: 'https:', hostname: '127.0.0.1' })).toBe(false);
    expect(isDevicePage({ protocol: 'http:', hostname: 'qed.example.com' })).toBe(false);
  });
});

describe('the name a device offers for the PC list', () => {
  it('system · browser from the user agent', () => {
    expect(deviceName({ ua: UA.androidChrome })).toBe('Android · Chrome');
    expect(deviceName({ ua: UA.androidSamsung })).toBe('Android · Samsung Internet');
    expect(deviceName({ ua: UA.androidYandex })).toBe('Android · Яндекс Браузер');
    expect(deviceName({ ua: UA.androidFirefox })).toBe('Android · Firefox');
    expect(deviceName({ ua: UA.androidEdge })).toBe('Android · Edge');
    expect(deviceName({ ua: UA.iphoneSafari })).toBe('iPhone · Safari');
    expect(deviceName({ ua: UA.iphoneChrome })).toBe('iPhone · Chrome');
    expect(deviceName({ ua: UA.iphoneFirefox })).toBe('iPhone · Firefox');
    expect(deviceName({ ua: UA.macSafari })).toBe('Mac · Safari');
    expect(deviceName({ ua: UA.macChrome })).toBe('Mac · Chrome');
    expect(deviceName({ ua: UA.winChrome })).toBe('Windows · Chrome');
    expect(deviceName({ ua: UA.winEdge })).toBe('Windows · Edge');
    expect(deviceName({ ua: UA.winFirefox })).toBe('Windows · Firefox');
    expect(deviceName({ ua: UA.winOpera })).toBe('Windows · Opera');
    expect(deviceName({ ua: UA.linuxChrome })).toBe('Linux · Chrome');
    expect(deviceName({ ua: UA.chromeos })).toBe('ChromeOS · Chrome');
  });

  it('an iPad asks for desktop sites with a Mac user agent: the touch screen tells it apart', () => {
    expect(deviceName({ ua: UA.macSafari, touch: 5 })).toBe('iPad · Safari');
    expect(deviceName({ ua: UA.macSafari, touch: 0 })).toBe('Mac · Safari');
  });

  it('the installed app is named as one (on an iPhone it keeps its own data apart from Safari)', () => {
    expect(deviceName({ ua: UA.iphoneSafari, standalone: true })).toBe('iPhone · приложение');
    expect(deviceName({ ua: UA.androidChrome, standalone: true })).toBe('Android · приложение');
  });

  it('nothing known — «Устройство»; never longer than the PC keeps', () => {
    expect(deviceName({ ua: '' })).toBe(DEVICE_NAME_FALLBACK);
    expect(deviceName({ ua: 'curl/8.0' })).toBe(DEVICE_NAME_FALLBACK);
    expect(deviceName({ ua: UA.winChrome }).length).toBeLessThanOrEqual(40);
  });

  it('a typed name: one line, ≤ 40, empty → the suggested one', () => {
    expect(cleanDeviceName('  Мой\n  телефон  ', 'Android · Chrome')).toBe('Мой телефон');
    expect(cleanDeviceName('   ', 'Android · Chrome')).toBe('Android · Chrome');
    expect(cleanDeviceName('', '')).toBe(DEVICE_NAME_FALLBACK);
    expect(cleanDeviceName('x'.repeat(60), 's')).toHaveLength(40);
  });
});

describe('how to install the board as an app', () => {
  it('iPhone / iPad — the home screen first, whatever the browser; already an app — nothing', () => {
    expect(installHint({ ua: UA.iphoneSafari }, false)).toBe('ios');
    expect(installHint({ ua: UA.iphoneChrome }, false)).toBe('ios');
    expect(installHint({ ua: UA.macSafari, touch: 5 }, false)).toBe('ios');
    expect(installHint({ ua: UA.iphoneSafari, standalone: true }, false)).toBe(null);
  });
  it('Chrome with its own install dialog — the button; Safari on a Mac — the Dock; the rest — nothing', () => {
    expect(installHint({ ua: UA.androidChrome }, true)).toBe('prompt');
    expect(installHint({ ua: UA.macChrome }, true)).toBe('prompt');
    expect(installHint({ ua: UA.macSafari }, false)).toBe('mac-safari');
    expect(installHint({ ua: UA.winFirefox }, false)).toBe(null);
    expect(installHint({ ua: UA.androidChrome, standalone: true }, true)).toBe(null);
  });
});

describe('what notifications this browser can do', () => {
  const full: PushEnv = { secure: true, serviceWorker: true, pushManager: true, notification: true, permission: 'default' };
  it('everything there — ready; blocked by the person — denied', () => {
    expect(pushSupport(full, { ua: UA.androidChrome })).toBe('ready');
    expect(pushSupport({ ...full, permission: 'granted' }, { ua: UA.androidChrome })).toBe('ready');
    expect(pushSupport({ ...full, permission: 'denied' }, { ua: UA.androidChrome })).toBe('denied');
  });
  it('Safari on an iPhone has no PushManager outside the installed app — it says so; elsewhere — unsupported', () => {
    const safari: PushEnv = { ...full, pushManager: false, notification: false, permission: null };
    expect(pushSupport(safari, { ua: UA.iphoneSafari })).toBe('ios-app-only');
    expect(pushSupport(safari, { ua: UA.iphoneSafari, standalone: true })).toBe('unsupported');
    expect(pushSupport(safari, { ua: UA.winFirefox })).toBe('unsupported');
    expect(pushSupport({ ...full, secure: false }, { ua: UA.androidChrome })).toBe('unsupported');
  });
});

describe('the VAPID key', () => {
  it('base64url → 65 bytes; not base64url → null', () => {
    const raw = new Uint8Array(65).map((_, i) => (i === 0 ? 4 : i));
    const b64url = btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(base64UrlToBytes(b64url)).toEqual(raw);
    expect(base64UrlToBytes('abc$')).toBe(null);
    expect(base64UrlToBytes('a')).toBe(null);
    expect(base64UrlToBytes('')).toEqual(new Uint8Array(0));
  });
  it('the key of a subscription equals the server key — byte for byte, any buffer shape', () => {
    const k = new Uint8Array([4, 1, 2, 3]);
    expect(sameKey(new Uint8Array([4, 1, 2, 3]).buffer, k)).toBe(true);
    expect(sameKey(new Uint8Array([9, 4, 1, 2, 3]).subarray(1), k)).toBe(true);
    expect(sameKey(new Uint8Array([4, 1, 2, 4]).buffer, k)).toBe(false);
    expect(sameKey(new Uint8Array([4, 1, 2]).buffer, k)).toBe(false);
    expect(sameKey(null, k)).toBe(false);
  });
});
