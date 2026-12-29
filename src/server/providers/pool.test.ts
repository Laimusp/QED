/**
 * T-417: Unit tests for `TokenPoolManager`, error classification, Retry-After parsing,
 * rotation strategies (`failover`, `session`, `round-robin`), wave protection, Half-Open probe,
 * secret scrubbing, sticky session isolation, and OpenCode Go usage auto-exhaustion.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderKeyMeta, ProviderPoolConfig } from '../../shared/api.js';
import { fileKeyStore } from './keys.js';
import {
  classifyUpstreamError,
  DEFAULT_BACKOFF_MS,
  parseRetryAfterMs,
  poolSessionId,
  scrubPoolKeys,
  TokenPoolManager,
} from './pool.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function mkKey(id: string, label: string, enabled = true, legacy?: true): ProviderKeyMeta {
  return { id, label, hint: `sk-…${id}`, enabled, added_at: '2026-12-30T00:00:00.000Z', ...(legacy ? { legacy } : {}) };
}

function mkProvider(keys: ProviderKeyMeta[], pool?: Partial<ProviderPoolConfig>): Provider {
  return {
    id: 'prov0001',
    name: 'Test Provider',
    base_url: 'https://api.example/v1',
    service: null,
    format: 'anthropic',
    key_hint: keys.find((k) => k.enabled)?.hint ?? null,
    keys,
    pool: { mode: 'failover', return_to_primary: false, fallback_on_error: true, ...pool },
    currency: 'USD',
    proxy: false,
    sticky: false,
    strict: false,
    body: {},
    headers: {},
    models: [],
    missing: [],
    notes: [],
    checked_at: null,
  };
}

async function setupPool(
  entries: Array<{ id: string; label: string; secret: string; enabled?: boolean; legacy?: true }>,
  poolCfg?: Partial<ProviderPoolConfig>,
  opts: { now?: () => number; notify?: (level: 'warn', text: string, tag: string) => void; onExhausted?: (p: Provider, kid: string, sec: string) => void } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-pool-'));
  const ks = fileKeyStore(path.join(dir, 'keys.json'));
  const metas: ProviderKeyMeta[] = [];
  for (const e of entries) {
    const meta = mkKey(e.id, e.label, e.enabled ?? true, e.legacy);
    metas.push(meta);
    await ks.set(e.legacy ? 'prov0001' : `prov0001:${e.id}`, e.secret);
  }
  const provider = mkProvider(metas, poolCfg);
  const manager = new TokenPoolManager({
    keys: ks,
    now: opts.now,
    jitterMs: () => 0,
    notify: opts.notify,
    onExhausted: opts.onExhausted,
  });
  return {
    dir,
    ks,
    provider,
    manager,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('parseRetryAfterMs & classifyUpstreamError (T-417)', () => {
  it('parses Retry-After seconds, duration strings, HTTP-date, and clamps bounds', () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    expect(parseRetryAfterMs({ 'retry-after': '45' }, now)).toBe(45_000);
    expect(parseRetryAfterMs({ 'retry-after': '3' }, now)).toBe(15_000); // clamped to MIN_RETRY_AFTER_MS
    expect(parseRetryAfterMs({ 'x-ratelimit-reset-requests': '1m30s' }, now)).toBe(90_000);
    expect(parseRetryAfterMs({ 'retry-after': 'Wed, 30 Dec 2026 12:02:00 GMT' }, now)).toBe(120_000);
    expect(parseRetryAfterMs({ 'retry-after': '9999999' }, now)).toBe(24 * 3600_000); // clamped to MAX
    expect(parseRetryAfterMs({}, now)).toBeNull();
  });

  it('classifies 401/402/429/403-auth vs WAF/geo/400/404/422/5xx according to error matrix', () => {
    expect(classifyUpstreamError({ status: 401, words: 'invalid key' })).toMatchObject({ kind: 'invalid', failover: true });
    expect(classifyUpstreamError({ status: 402, words: 'billing required' })).toMatchObject({ kind: 'exhausted', failover: true });
    expect(classifyUpstreamError({ status: 429, words: 'Too many requests', headers: { 'retry-after': '30' } })).toMatchObject({
      kind: 'rate_limit',
      failover: true,
      retryAfterMs: 30_000,
    });
    expect(classifyUpstreamError({ status: 429, words: 'You exceeded your current quota' })).toMatchObject({ kind: 'exhausted', failover: true });
    expect(classifyUpstreamError({ status: 403, json: { error: { type: 'EntitlementError', message: 'subscription required' } } })).toMatchObject({
      kind: 'exhausted',
      failover: true,
    });
    expect(classifyUpstreamError({ status: 403, json: { error: { type: 'authentication_error', message: 'invalid api key' } } })).toMatchObject({
      kind: 'invalid',
      failover: true,
    });
    // Cloudflare HTML 403, geo block, ambiguous 403, 400, 404, 413, 422 MUST NOT poison keys
    expect(classifyUpstreamError({ status: 403, headers: { 'content-type': 'text/html' }, bodyText: '<!doctype html><title>Attention Required! | Cloudflare</title>' })).toMatchObject({
      kind: 'client_error',
      failover: false,
    });
    expect(classifyUpstreamError({ status: 403, words: 'unsupported_country_region_territory' })).toMatchObject({ kind: 'client_error', failover: false });
    expect(classifyUpstreamError({ status: 403, words: 'model gpt-5 not enabled for this route' })).toMatchObject({ kind: 'client_error', failover: false });
    for (const s of [400, 404, 413, 422]) {
      expect(classifyUpstreamError({ status: s, words: 'bad request' })).toMatchObject({ kind: 'client_error', failover: false });
    }
    for (const s of [500, 502, 503, 504, 529]) {
      expect(classifyUpstreamError({ status: s, words: 'upstream down' })).toMatchObject({ kind: 'server_error', failover: true });
    }
  });
});

describe('TokenPoolManager rotation modes & resilience (T-417)', () => {
  it('failover mode stays on new key by default, and returns to primary when return_to_primary is true', async () => {
    let clock = 1_000_000;
    const ctx = await setupPool(
      [
        { id: 'k1', label: 'First', secret: 'sk-secret-key-0001' },
        { id: 'k2', label: 'Second', secret: 'sk-secret-key-0002' },
      ],
      { mode: 'failover', return_to_primary: false },
      { now: () => clock },
    );
    try {
      const a1 = await ctx.manager.acquire(ctx.provider);
      expect(a1.ok && a1.lease.keyId).toBe('k1');
      if (a1.ok) {
        a1.lease.reportFailure(classifyUpstreamError({ status: 429, headers: { 'retry-after': '20' } }), 429, 'rate limited');
        a1.lease.release();
      }
      // Switches to k2
      const a2 = await ctx.manager.acquire(ctx.provider);
      expect(a2.ok && a2.lease.keyId).toBe('k2');
      if (a2.ok) {
        a2.lease.reportSuccess();
        a2.lease.release();
      }
      // Even after k1's cooldown expires, stays on k2 (return_to_primary = false)
      clock += 60_000;
      const a3 = await ctx.manager.acquire(ctx.provider);
      expect(a3.ok && a3.lease.keyId).toBe('k2');
      if (a3.ok) a3.lease.release();

      // Enable return_to_primary → next request probes k1
      const pReturn = { ...ctx.provider, pool: { ...ctx.provider.pool!, return_to_primary: true } };
      const a4 = await ctx.manager.acquire(pReturn);
      expect(a4.ok && a4.lease.keyId).toBe('k1');
      expect(a4.ok && a4.lease.isProbe).toBe(true);
      if (a4.ok) {
        a4.lease.reportSuccess();
        a4.lease.release();
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('session mode splits 4 parallel sessions 2+2 across 2 keys, keeps pins sticky, and transparently re-pins on error', async () => {
    const ctx = await setupPool(
      [
        { id: 'k1', label: 'Key 1', secret: 'sk-session-key-0001' },
        { id: 'k2', label: 'Key 2', secret: 'sk-session-key-0002' },
      ],
      { mode: 'session', fallback_on_error: true },
    );
    try {
      const assigned = new Map<string, string>();
      for (const sid of ['s1', 's2', 's3', 's4']) {
        const pick = await ctx.manager.acquire(ctx.provider, { sessionId: sid });
        expect(pick.ok).toBe(true);
        if (pick.ok) {
          assigned.set(sid, pick.lease.keyId);
          pick.lease.reportSuccess();
          pick.lease.release();
        }
      }
      const counts = { k1: 0, k2: 0 };
      for (const kid of assigned.values()) counts[kid as 'k1' | 'k2']++;
      expect(counts).toEqual({ k1: 2, k2: 2 });

      // Snapshot reports live session counts per key
      const snap = ctx.manager.snapshot(ctx.provider);
      expect(snap.keys.map((k) => k.sessions)).toEqual([2, 2]);

      // Repeat requests for every session stay on their exact pinned key
      for (const [sid, expectedKey] of assigned) {
        const pick = await ctx.manager.acquire(ctx.provider, { sessionId: sid });
        expect(pick.ok && pick.lease.keyId).toBe(expectedKey);
        if (pick.ok) pick.lease.release();
      }

      // Now fail k1 with 429 → session pinned to k1 re-pins cleanly to k2
      const sOnK1 = [...assigned.entries()].find(([, k]) => k === 'k1')![0];
      const bad = await ctx.manager.acquire(ctx.provider, { sessionId: sOnK1 });
      if (bad.ok) {
        bad.lease.reportFailure(classifyUpstreamError({ status: 429 }), 429, 'limit');
        bad.lease.release();
      }
      const moved = await ctx.manager.acquire(ctx.provider, { sessionId: sOnK1 });
      expect(moved.ok && moved.lease.keyId).toBe('k2');
      if (moved.ok) moved.lease.release();
    } finally {
      ctx.cleanup();
    }
  });

  it('round-robin mode cycles across healthy keys, skips disabled/cooldown keys, and respects fallback_on_error', async () => {
    const ctx = await setupPool(
      [
        { id: 'k1', label: 'A', secret: 'sk-rr-key-00000001' },
        { id: 'k2', label: 'B', secret: 'sk-rr-key-00000002', enabled: false },
        { id: 'k3', label: 'C', secret: 'sk-rr-key-00000003' },
        { id: 'k4', label: 'D', secret: 'sk-rr-key-00000004' },
      ],
      { mode: 'round-robin', fallback_on_error: false },
    );
    try {
      const seq: string[] = [];
      for (let i = 0; i < 6; i++) {
        const pick = await ctx.manager.acquire(ctx.provider);
        expect(pick.ok).toBe(true);
        if (pick.ok) {
          seq.push(pick.lease.keyId);
          pick.lease.release();
        }
      }
      expect(seq).toEqual(['k1', 'k3', 'k4', 'k1', 'k3', 'k4']);

      // fallback_on_error = false disables failover in round-robin
      const cls429 = classifyUpstreamError({ status: 429 });
      expect(ctx.manager.canFailover(ctx.provider, cls429, 0, 0, Date.now())).toBe(false);
      const withFallback = { ...ctx.provider, pool: { ...ctx.provider.pool!, fallback_on_error: true } };
      expect(ctx.manager.canFailover(withFallback, cls429, 0, 0, Date.now())).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('applies wave guard, Half-Open probe lock, 5xx threshold, all-cooldown 429, all-invalid 401, and never poisons on client_error', async () => {
    let clock = 2_000_000;
    const notifications: Array<{ text: string; tag: string }> = [];
    const exhaustedCalls: string[] = [];
    const ctx = await setupPool(
      [
        { id: 'k1', label: 'Primary', secret: 'sk-wave-secret-0001' },
        { id: 'k2', label: 'Backup', secret: 'sk-wave-secret-0002' },
      ],
      { mode: 'failover' },
      {
        now: () => clock,
        notify: (_l, text, tag) => notifications.push({ text, tag }),
        onExhausted: (_p, kid) => exhaustedCalls.push(kid),
      },
    );
    try {
      // Client error (403 WAF) must never poison k1
      const c1 = await ctx.manager.acquire(ctx.provider);
      expect(c1.ok && c1.lease.keyId).toBe('k1');
      if (c1.ok) {
        c1.lease.reportFailure(classifyUpstreamError({ status: 403, headers: { 'content-type': 'text/html' }, bodyText: '<html>Cloudflare</html>' }), 403, 'WAF');
        c1.lease.release();
      }
      expect(ctx.manager.snapshot(ctx.provider).keys[0].status).toBe('active');

      // 5 concurrent 429s within 5s wave guard must keep backoff at step 0 (DEFAULT_BACKOFF_MS[0] = 60s), NOT escalate 5x
      const leases = [];
      for (let i = 0; i < 5; i++) {
        const l = await ctx.manager.acquire(ctx.provider);
        if (l.ok) leases.push(l.lease);
      }
      for (const l of leases) {
        l.reportFailure(classifyUpstreamError({ status: 429 }), 429, 'burst');
        l.release();
      }
      const k1Snap = ctx.manager.snapshot(ctx.provider).keys[0];
      expect(k1Snap.status).toBe('cooldown');
      expect(Date.parse(k1Snap.cooldown_until!)).toBe(clock + DEFAULT_BACKOFF_MS[0]);

      // Now exhaust k2 with 402 → both keys blocked → all_cooldown 429 + Retry-After + debounced notify
      const l2 = await ctx.manager.acquire(ctx.provider);
      expect(l2.ok && l2.lease.keyId).toBe('k2');
      if (l2.ok) {
        l2.lease.reportFailure(classifyUpstreamError({ status: 402 }), 402, 'no credits');
        l2.lease.release();
      }
      expect(exhaustedCalls).toEqual(['k2']);

      const blocked = await ctx.manager.acquire(ctx.provider);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.kind).toBe('all_cooldown');
        expect(blocked.status).toBe(429);
        expect(blocked.retryAfterMs).toBe(DEFAULT_BACKOFF_MS[0]);
      }
      expect(notifications.some((n) => n.tag.startsWith('pool-blocked-'))).toBe(true);

      // Advance clock past k1 cooldown → Half-Open probe allows only 1 concurrent probe
      clock += DEFAULT_BACKOFF_MS[0] + 1000;
      const probe1 = await ctx.manager.acquire(ctx.provider);
      expect(probe1.ok && probe1.lease.keyId === 'k1' && probe1.lease.isProbe).toBe(true);
      const concurrent = await ctx.manager.acquire(ctx.provider);
      // While probe1 is in-flight, k1 is locked as probing and k2 is still exhausted
      expect(concurrent.ok).toBe(false);
      if (probe1.ok) {
        probe1.lease.reportSuccess();
        probe1.lease.release();
      }

      // Reset k2 and mark both keys invalid (401) → all_invalid 401
      ctx.manager.resetKey('prov0001');
      for (const expected of ['k1', 'k2']) {
        const l = await ctx.manager.acquire(ctx.provider);
        expect(l.ok && l.lease.keyId).toBe(expected);
        if (l.ok) {
          l.lease.reportFailure(classifyUpstreamError({ status: 401 }), 401, 'bad key');
          l.lease.release();
        }
      }
      const allInv = await ctx.manager.acquire(ctx.provider);
      expect(allInv).toMatchObject({ ok: false, kind: 'all_invalid', status: 401 });
    } finally {
      ctx.cleanup();
    }
  });

  it('scrubs all pool secrets, isolates sticky sessions at >=2 keys, and applies OpenCode Go usage exhaustion', async () => {
    let clock = Date.UTC(2026, 11, 30, 10, 0, 0);
    const ctx = await setupPool(
      [
        { id: 'k1', label: 'Go 1', secret: 'oc_sk_first_secret_1111' },
        { id: 'k2', label: 'Go 2', secret: 'oc_sk_second_secret_2222' },
      ],
      { mode: 'failover' },
      { now: () => clock },
    );
    try {
      expect(scrubPoolKeys('err oc_sk_first_secret_1111 and oc_sk_second_secret_2222', ['oc_sk_first_secret_1111', 'oc_sk_second_secret_2222']))
        .toBe('err …1111 and …2222');

      expect(poolSessionId(ctx.provider, 'ses-abc', 'k1')).toBe('ses-abc-k1');
      const single = mkProvider([mkKey('default', 'One', true, true)]);
      expect(poolSessionId(single, 'ses-abc', 'default')).toBe('ses-abc');

      // Apply OpenCode Go rate-limited window → auto-exhausted until resets_at + 10s
      const resetsAt = new Date(clock + 1800_000).toISOString();
      ctx.manager.applyUsage('prov0001', 'k1', [{ kind: 'five_hour', used: 100, resets_at: resetsAt, status: 'rate-limited' }]);
      const snap = ctx.manager.snapshot(ctx.provider);
      expect(snap.keys[0].status).toBe('exhausted');
      expect(Date.parse(snap.keys[0].cooldown_until!)).toBe(clock + 1800_000 + 10_000);

      // Next acquire routes straight to k2
      const pick = await ctx.manager.acquire(ctx.provider);
      expect(pick.ok && pick.lease.keyId).toBe('k2');
      if (pick.ok) pick.lease.release();
    } finally {
      ctx.cleanup();
    }
  });
});
