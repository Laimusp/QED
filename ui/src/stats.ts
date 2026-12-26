/**
 * Lightweight polling for GET /api/stats/summary (T-401): feeds the header streak button and LimitsCard footer
 * without blocking initial board load. Polls faster while background indexing is active, then every 2 minutes.
 */
import { ApiError, rest } from './api';
import { setStatsSummary } from './store';

export const STATS_SUMMARY_POLL_MS = 120_000;
const INDEXING_RETRY_MS = 4_000;

let last = 0;
let inflight: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

export function refreshStatsSummary(): Promise<void> {
  if (inflight) return inflight;
  last = Date.now();
  const p = rest
    .statsSummary()
    .then((r) => {
      setStatsSummary(r);
      clearRetry();
      if (r.indexing && document.visibilityState === 'visible') {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (document.visibilityState === 'visible') void refreshStatsSummary();
        }, INDEXING_RETRY_MS);
      }
    })
    .catch((e) => {
      // Older server without /api/stats/summary (404) or unreachable (0): stay silent.
      if (e instanceof ApiError && e.status === 404) clearRetry();
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

export function startStatsSummary(): () => void {
  const initTimer = setTimeout(() => {
    if (document.visibilityState === 'visible') void refreshStatsSummary();
  }, 450);
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void refreshStatsSummary();
  }, STATS_SUMMARY_POLL_MS);
  const onVisible = () => {
    if (document.visibilityState === 'visible' && Date.now() - last > STATS_SUMMARY_POLL_MS / 2) {
      void refreshStatsSummary();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    clearTimeout(initTimer);
    clearRetry();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
