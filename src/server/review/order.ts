/**
 * The second opinion ordered while Claude works (T-203): «Второе мнение» pressed mid-work, or a request in the chat
 * (`qed review T-NNN --after`). The order is the review's state `queued` in `.qed/review/T-NNN.json` — the one truth the
 * board, the CLI and the server read; the board's server starts it when the task's session ends its work with the offer
 * to close the task (`endsWork`), «Отменить» or the task leaving the work cancel it. No dependencies on the server: the
 * CLI (`qed review --stop`) cancels an order too.
 */
import type { HelperId } from '../../shared/api.js';
import { nowIso, type ReviewRun } from '../../shared/schema.js';
import { readReview, writeReview } from '../../shared/store.js';

/** Why an order went without a review: «Отменить» (the board, `qed review --stop`). */
export const ORDER_CANCELLED = 'заказ отменён';
/** Why an order went without a review: the task left the work (closed, paused, cancelled) before Claude ended it. */
export const ORDER_DROPPED = 'задача уже не в работе';

/** The state of an order: when it was placed, the models that may look (they wait), round 1. */
export function queuedReview(task: string, kind: 'code' | 'analysis', helpers: readonly HelperId[], at: string = nowIso()): ReviewRun {
  return { task, status: 'queued', round: 1, kind, started: at, snapshot: '', base: '', helpers: helpers.map((id) => ({ id, status: 'waiting' as const })) };
}

/**
 * The order of `task` gone without a review: `stopped` with `reason` (nothing ran — no models in it). null — no order
 * now (the review started meanwhile, or there was none). `failed` — the order could not start (no models, no changes).
 */
export function endOrder(mainRoot: string, task: string, reason: string, status: 'stopped' | 'failed' = 'stopped'): ReviewRun | null {
  const now = readReview(mainRoot, task);
  if (now?.status !== 'queued') return null;
  return writeReview(mainRoot, { ...now, status, ended: nowIso(), reason, helpers: [] });
}
