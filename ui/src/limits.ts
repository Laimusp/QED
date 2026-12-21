/**
 * Polls GET /api/limits once a minute while the tab is visible (the server keeps a one-minute copy, so any number of
 * open boards cost Anthropic one request a minute). A hidden tab does not ask; coming back asks at once. Right after
 * the nearest reset the board asks again on its own — «100 %» must not hang for a minute after the window reopened.
 */
import { ApiError, rest } from './api';
import { nextReset } from './lib/limits';
import { getState, setLimits, subscribe } from './store';

export const LIMITS_POLL_MS = 60_000;
/** Defer background limit refresh slightly on wake so WS sync & active chat take the mobile radio first (T-282). */
const WAKE_DEFER_MS = 600;
/** Ask this long after a reset: Anthropic needs a moment to roll the window over. */
const AFTER_RESET_MS = 5_000;
/** Farther resets are left to the regular poll (a timer for days ahead is pointless). */
const RESET_TIMER_MAX_MS = 6 * 3600_000;

let last = 0;
let inflight: Promise<void> | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function armResetTimer(at: number | null): void {
  if (resetTimer) clearTimeout(resetTimer);
  resetTimer = null;
  if (at == null) return;
  const delay = at - Date.now() + AFTER_RESET_MS;
  if (delay <= 0 || delay > RESET_TIMER_MAX_MS) return;
  resetTimer = setTimeout(() => {
    resetTimer = null;
    void refreshLimits(true);
  }, delay);
}

/** `force` = the «обновить» button or a reset: the server asks Anthropic now (it still keeps its own minimum interval). */
export function refreshLimits(force = false): Promise<void> {
  if (inflight && !force) return inflight;
  last = Date.now();
  const p = rest
    .limits(force)
    .then((r) => {
      setLimits(r);
      armResetTimer(nextReset(r.windows, Date.now()));
    })
    .catch((e) => {
      // the board has no server (status 0) or an old server without the route (404): keep the last numbers, say why
      if (e instanceof ApiError) setLimits(null);
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Sessions of the board stopped on the limit (`limit`, T-100): its own project's and the others'. */
export function limitedSessions(): Set<string> {
  const s = getState();
  const ids = new Set<string>();
  for (const x of [...s.sessions, ...s.away]) if (x.state === 'limit') ids.add(x.session_id);
  return ids;
}

export function startLimits(): () => void {
  const initTimer = setTimeout(() => {
    if (document.visibilityState === 'visible') void refreshLimits();
  }, 250);
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearWake = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
  };
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void refreshLimits();
  }, LIMITS_POLL_MS);
  const onVisible = () => {
    clearWake();
    if (document.visibilityState === 'visible' && Date.now() - last > LIMITS_POLL_MS / 2) {
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (document.visibilityState === 'visible') void refreshLimits();
      }, WAKE_DEFER_MS);
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  // a session just stopped on the limit: the server reads the numbers anew at that moment — ask now, not in a minute;
  // the answer waits for that read (T-100)
  let limited = limitedSessions();
  const unsubscribe = subscribe(() => {
    const now = limitedSessions();
    const fresh = [...now].some((id) => !limited.has(id));
    limited = now;
    if (fresh) void refreshLimits();
  });
  return () => {
    clearTimeout(initTimer);
    clearWake();
    clearInterval(timer);
    armResetTimer(null);
    document.removeEventListener('visibilitychange', onVisible);
    unsubscribe();
  };
}
