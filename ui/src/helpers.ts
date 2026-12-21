/**
 * The models of the second opinion on the board's side (T-072, ui/design/other-models.md): the actions of «Настройки» →
 * «Второе мнение» and the limits of the connected models. The server sends the models with the state and in WS
 * `helpers`; their limits it pushes (WS `helper-limits`) whenever it reads them — the board asks itself (GET
 * /api/helpers/limits) when a model becomes usable or Codex or Antigravity becomes the main agent (T-241, T-252: its
 * numbers are the main gauge), and then only if no push came for a minute while the tab is visible. Nothing connected
 * and a main Claude — nothing asked.
 */
import type { HelperId, HelperInfo } from '@shared/api';
import { HELPER_LABEL } from '@shared/labels';
import { ApiError, rest } from './api';
import { wantedLimitAgents } from './lib/agent';
import { usableHelpers } from './lib/helpers';
import { addToast, getState, setHelperLimits, setState, subscribe, upsertHelper } from './store';

export const HELPER_LIMITS_POLL_MS = 60_000;
const WAKE_DEFER_MS = 700;

let inflight: Promise<void> | null = null;

/** `force` — «обновить» in the card: the server asks the providers now (it keeps its own minimum interval). */
export function refreshHelperLimits(force = false): Promise<void> {
  if (inflight && !force) return inflight;
  const p = rest
    .helperLimits(force)
    .then((r) => setHelperLimits(r))
    .catch((e) => {
      // no server (status 0), an old one without the route (404), a refusal: the last numbers stay, marked as old
      if (e instanceof ApiError) setHelperLimits(null);
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/**
 * The connected models and active non-Claude agents (T-241, T-252, T-261) as a key: a change of it (connected,
 * disconnected, logged in, settings or sessions switched to another agent) asks for limits at once.
 */
const usableKey = (): string => {
  const s = getState();
  const ids = new Set<string>(usableHelpers(s.helpers).map((h) => h.id));
  for (const a of wantedLimitAgents(s)) if (a !== 'claude') ids.add(`agent:${a}`);
  return [...ids].sort().join(',');
};

export function startHelperLimits(): () => void {
  let key = usableKey();
  if (key) void refreshHelperLimits();
  const unsubscribe = subscribe(() => {
    const next = usableKey();
    if (next === key) return;
    key = next;
    if (next) void refreshHelperLimits();
  });
  const due = () => !!key && document.visibilityState === 'visible' && Date.now() - getState().helperLimitsAt > HELPER_LIMITS_POLL_MS;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearWake = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
  };
  const timer = setInterval(() => {
    if (due()) void refreshHelperLimits();
  }, HELPER_LIMITS_POLL_MS / 2);
  const onVisible = () => {
    clearWake();
    if (due()) {
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (due()) void refreshHelperLimits();
      }, WAKE_DEFER_MS);
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    unsubscribe();
    clearWake();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * The models as the server sees them now — it looks again whether each program is installed (~0.3 s, no network): the
 * settings window asks on every open, the state may be from before a program was installed. An older server (404) or
 * none — nothing changes (the section stays hidden on a server that does not know them).
 */
export async function loadHelpers(): Promise<void> {
  try {
    const r = await rest.helpers();
    if (Array.isArray(r.helpers)) setState({ helpers: r.helpers });
  } catch {
    /* an old server or none: what the state said stays */
  }
}

/** The server's lines of a refusal (lists stay lists), else its message. */
function errorText(e: unknown): string {
  return e instanceof ApiError ? (e.lines.length ? e.lines.join('\n') : e.message) : String((e as Error)?.message ?? e);
}

/**
 * One request of a row: the model as the server answered it goes to the store at once (the WS echo follows); a refusal
 * is the row's own line — and a toast, which stays under the modal window and is seen when it closes. null — done.
 */
async function act(id: HelperId, what: string, call: () => Promise<HelperInfo>): Promise<string | null> {
  try {
    upsertHelper(await call());
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${HELPER_LABEL[id]}: ${what}: ${msg}`);
    return msg;
  }
}

/** «Подключить» and «Проверить снова»: enabled, and the login checked now. */
export const connectHelper = (id: HelperId) => act(id, 'не подключён', () => rest.connectHelper(id));

/** «Отключить»: the model leaves the second opinion and the limits; its own login stays with the program. */
export const disconnectHelper = (id: HelperId) => act(id, 'не отключён', () => rest.patchHelper(id, { enabled: false }));

/** The model Antigravity looks with; null — the strongest `agy models` lists. */
export const setHelperModel = (id: HelperId, model: string | null) => act(id, 'модель не сохранена', () => rest.patchHelper(id, { model }));

/** Codex in the second opinion: full access (files and commands) or read-only — the default (T-185). */
export const setCodexAccess = (full: boolean) => act('codex', 'доступ не сохранён', () => rest.patchHelper('codex', { full_access: full }));

/** The level of Claude or Codex in the second opinion (T-243): Claude's `--effort`, Codex's `model_reasoning_effort`; null — the model's own. */
export const setHelperEffort = (id: HelperId, effort: string | null) => act(id, 'глубина не сохранена', () => rest.patchHelper(id, { effort }));

/**
 * «Войти» of Codex. On the PC the board opens the page of the login in a new window — opened at the click, before the
 * answer (a window opened after a request is a popup the browser blocks), and pointed at the page when the answer
 * comes; a board on another device (`device`) gets a code to type on any device instead, the row shows it.
 */
export async function codexLogin(device: boolean): Promise<string | null> {
  let win: Window | null = null;
  if (!device) {
    try {
      win = window.open('', '_blank');
    } catch {
      win = null;
    }
  }
  let url = '';
  const failed = await act('codex', 'вход не начат', async () => {
    const h = await rest.codexLogin(device);
    url = h.login?.url ?? '';
    return h;
  });
  if (win) {
    if (!failed && url) {
      try {
        win.opener = null;
        win.location.href = url;
      } catch {
        /* the window went meanwhile: the row has the link */
      }
    } else win.close();
  }
  return failed;
}

export const cancelCodexLogin = () => act('codex', 'вход не отменён', () => rest.cancelCodexLogin());
