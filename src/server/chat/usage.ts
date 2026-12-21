/**
 * The tokens of a session's conversation per model (T-134, api.ts `ChatUsage`): what the money of a session on a
 * provider is counted from — Claude Code counts a model it does not know at Claude's prices, ~100× more
 * (D-2026-10-31-T129). Each answer of the model is one `message.id` in the journal: Claude Code writes a line per block
 * of it, every one with the same `usage`, so an answer counts once, its last numbers winning. The session's journal and
 * its agents' journals feed one counter: a fork's journal repeats the lines of the conversation it was forked from —
 * the same ids, counted once; a journal read anew counts nothing twice.
 */
import type { ChatUsage, TokenCount } from '../../shared/api.js';

export interface Tokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export class UsageCounter {
  private readonly seen = new Map<string, { model: string; t: Tokens }>();
  private readonly sum: ChatUsage = {};
  /** grows with every change: the journal sends the totals when it moved */
  version = 0;

  /** One answer's numbers; false — nothing changed (a block of an answer already counted, the same numbers). */
  add(msg: string, model: string, t: Tokens): boolean {
    const was = this.seen.get(msg);
    if (was && was.model === model && was.t.input === t.input && was.t.output === t.output && was.t.cache_read === t.cache_read && was.t.cache_write === t.cache_write) return false;
    if (was) this.apply(was.model, was.t, -1, false);
    this.apply(model, t, 1, !was);
    this.seen.set(msg, { model, t });
    this.version++;
    return true;
  }

  private apply(model: string, t: Tokens, sign: 1 | -1, request: boolean): void {
    const c: TokenCount = (this.sum[model] ??= { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 });
    c.input += sign * t.input;
    c.output += sign * t.output;
    c.cache_read += sign * t.cache_read;
    c.cache_write += sign * t.cache_write;
    if (request) c.requests++;
  }

  /** A copy of the totals: the board keeps it as it got it. */
  totals(): ChatUsage {
    const out: ChatUsage = {};
    for (const [m, c] of Object.entries(this.sum)) if (c.requests) out[m] = { ...c };
    return out;
  }
}
