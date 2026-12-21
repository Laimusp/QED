/**
 * Browser bits of the access from other devices that are not React: the install prompt the browser offers once per page
 * (`beforeinstallprompt` comes early — before React draws anything — so main.tsx starts listening first), and copying a
 * line to the clipboard (the CAA values, the line for the Mac's Terminal).
 */
import { useSyncExternalStore } from 'react';

/** Chrome's install prompt (not in TypeScript's DOM types). */
export interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let installEvent: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

/**
 * Keeps the browser's install prompt for the pairing screen («Установить приложение»). Not on the PC board: it is
 * installed from the address bar (ui/design/app-window.md), and its page has no use for the event.
 */
export function captureInstallPrompt(devicePage: boolean): void {
  if (!devicePage || typeof window === 'undefined') return;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // no mini-infobar: the pairing screen offers its own button
    installEvent = e as InstallPromptEvent;
    changed();
  });
  window.addEventListener('appinstalled', () => {
    installEvent = null;
    changed();
  });
}

export function useInstallPrompt(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => installEvent !== null,
    () => false,
  );
}

/** Shows the browser's install dialog; the event works once — it is dropped either way. */
export async function promptInstall(): Promise<boolean> {
  const e = installEvent;
  if (!e) return false;
  installEvent = null;
  changed();
  try {
    await e.prompt();
    return (await e.userChoice).outcome === 'accepted';
  } catch {
    return false;
  }
}

/** Puts `text` on the clipboard; the old way (a selected textarea) where the Clipboard API is missing or refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* the old way below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** The page runs as an installed app (the iPhone's home screen, the Mac's Dock, an installed Chrome app). */
export function isStandalone(): boolean {
  return (
    (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches) ||
    (typeof navigator !== 'undefined' && (navigator as Navigator & { standalone?: boolean }).standalone === true)
  );
}
