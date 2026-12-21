/**
 * A click on a notification (T-034): the service worker opens the board at `/?open=<session id>` (PushPayload.url), or
 * — when a board window is open already — focuses it and posts {type: 'open', url}. Either way the board opens that
 * terminal once its state is loaded (`showSession`: the tab and its terminal; on a phone an open terminal panel takes
 * the whole screen by itself, ui/design/phone.md) and drops `open=` from the address, so a reload does not open it again.
 */
import type { SessionInfo } from '@shared/api';
import { goToSession, showSession } from '../actions';
import { addToast, getState, setSettingsOpen, subscribe, tabDropped } from '../store';

/** The session id of `?open=<id>`; null — none, or not an id (UUIDs and Claude Code session ids are word characters and dashes). */
export function openParam(search: string): string | null {
  const v = new URLSearchParams(search).get('open');
  return v && /^[\w-]{1,128}$/.test(v) ? v : null;
}

/** The same address without `open=` — for history.replaceState. */
export function withoutOpen(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('open');
  return `${u.pathname}${u.search}${u.hash}`;
}

/**
 * What to do with the asked session: open its tab; go to its project first (`away`: a terminal of another project the
 * server runs, T-030); or say it is gone (the server no longer knows it).
 */
export function openTarget(id: string, sessions: readonly SessionInfo[], away: readonly SessionInfo[] = []): 'open' | 'away' | 'missing' {
  const s = sessions.find((x) => x.session_id === id);
  if (s && !tabDropped(s)) return 'open';
  return away.some((a) => a.session_id === id) ? 'away' : 'missing';
}

/** Opens the session's terminal now (the state is loaded); another project's — after the board went there. */
export function openSession(id: string): void {
  const s = getState();
  const target = openTarget(id, s.sessions, s.away);
  if (target === 'missing') {
    addToast('info', 'Эта сессия уже закрыта.');
    return;
  }
  // the settings window covers the terminal; the edit window keeps its unsaved text, so it stays
  setSettingsOpen(false);
  if (target === 'open') showSession(id);
  else void goToSession(id);
}

let pending: string | null = null;
let unsub: (() => void) | null = null;

/** Opens `id` as soon as the board has its state (at once when it has). */
export function requestOpen(id: string): void {
  if (getState().loaded) {
    openSession(id);
    return;
  }
  pending = id;
  unsub ??= subscribe(() => {
    if (!pending || !getState().loaded) return;
    const take = pending;
    pending = null;
    unsub?.();
    unsub = null;
    openSession(take);
  });
}

/** main.tsx, before the board starts: `?open=` of this load, and the clicks that come later through the service worker. */
export function startOpen(): void {
  const id = openParam(location.search);
  if (id) {
    history.replaceState(history.state, '', withoutOpen(location.href));
    requestOpen(id);
  }
  navigator.serviceWorker?.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: unknown; url?: unknown } | null;
    if (d?.type !== 'open' || typeof d.url !== 'string') return;
    let target: string | null = null;
    try {
      target = openParam(new URL(d.url, location.href).search);
    } catch {
      /* not an address */
    }
    if (target) requestOpen(target);
  });
}
