/**
 * The start of the page with the access from other devices (T-034) — main.tsx calls it instead of `boot()`:
 * 1. the QR's `#pair=<code>` leaves the address at once (no resend on a reload, not in the history) and waits for the
 *    pairing screen;
 * 2. GET /api/me decides: the board, the pairing screen, or «нет связи» (access.ts);
 * 3. the board starts — on a device with its guards (a 401 or a refused reconnect → /api/me again; WS_CLOSE_UNPAIRED →
 *    the pairing screen), its service worker (sw.js) and the push subscription the browser kept; on the PC with the
 *    access status read on every connection (a pairing request may wait already); `?open=<session>` of a notification
 *    click opens its terminal.
 */
import { getState, subscribe } from '../store';
import { getAccess, guardFetch, guardSocket, lostAccess, rememberPairCode, startAccess, subscribeAccess } from './access';
import { captureInstallPrompt } from './browser';
import { isDevicePage } from './device';
import { startOpen } from './open';
import { codeFromHash, withoutPairHash } from './pairing';
import { loadRemote } from './pc';
import { registerWorker, syncPush } from './push';

/** `boot` of boot.ts: `onUnpaired` — the connection closed with WS_CLOSE_UNPAIRED. */
export function startRemote(boot: (o: { onUnpaired: () => void }) => void): void {
  const onDevicePage = isDevicePage(location);
  captureInstallPrompt(onDevicePage);
  takePairHash(true);
  // the QR scanned again into a tab that is open already: only the hash changes, the page does not reload; on the
  // board of a paired device the code is only taken out (kept, it would be sent long after, when access is lost)
  window.addEventListener('hashchange', () => takePairHash(getAccess().phase !== 'board'));
  let pushSynced = false;
  const syncDeviceWorker = (): void => {
    if (pushSynced) return;
    const me = getAccess().me;
    if (me?.where !== 'device') return;
    pushSynced = true;
    // the «Нет связи с ПК» page of the installed app needs the worker before the PC is ever off
    void registerWorker().then(() => syncPush(me.device.push));
  };
  void startAccess(() => {
    const me = getAccess().me;
    const onUnpaired = () => lostAccess('revoked');
    if (me ? me.where === 'device' : onDevicePage) {
      guardFetch();
      boot({ onUnpaired });
      guardSocket();
      syncDeviceWorker();
      if (!pushSynced) {
        const off = subscribeAccess(() => {
          syncDeviceWorker();
          if (pushSynced) off();
        });
      }
    } else {
      boot({ onUnpaired });
      rereadOnConnect();
    }
    startOpen();
  });
}

/**
 * The PC: the access status is read on every (re)connection — the server sends `{type:'remote'}` only when something
 * changes, so after its restart the board would keep showing a pairing request that is gone.
 */
function rereadOnConnect(): void {
  let was = getState().conn;
  const check = () => {
    const now = getState().conn;
    if (now === 'open' && was !== 'open') void loadRemote();
    was = now;
  };
  subscribe(check);
  check();
}

/** `#pair=<code>` → kept for the pairing screen and out of the address (no resend on a reload, not in the history). */
function takePairHash(keep: boolean): void {
  if (!/(?:^#|[#&])pair=/.test(location.hash)) return;
  const code = codeFromHash(location.hash);
  history.replaceState(history.state, '', `${location.pathname}${location.search}${withoutPairHash(location.hash)}`);
  if (keep) rememberPairCode(code);
}
