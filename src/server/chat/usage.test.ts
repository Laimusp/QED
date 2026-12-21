import { describe, expect, it } from 'vitest';
import { usageMoney, type ProviderModel } from '../../shared/api.js';
import { parseLine } from './parse.js';
import { UsageCounter } from './usage.js';

const line = (id: string, model: string, usage: Record<string, number>, block = 'text') =>
  JSON.stringify({ type: 'assistant', uuid: `u-${id}-${block}`, parentUuid: null, timestamp: '2026-10-31T10:00:00Z', message: { id, model, role: 'assistant', content: [{ type: block, text: 'x' }], usage } });

describe('session usage (T-134)', () => {
  it('a line of an answer gives its tokens; Claude Code’s own lines give none', () => {
    const rec = parseLine(line('msg_1', 'deepseek-v4-flash', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 20 }));
    expect(rec?.r === 'msg' && rec.evs.find((e) => e.e === 'usage')).toEqual({ e: 'usage', msg: 'msg_1', model: 'deepseek-v4-flash', tokens: { input: 10, output: 5, cache_read: 900, cache_write: 20 } });
    const synthetic = parseLine(line('msg_2', '<synthetic>', { input_tokens: 0, output_tokens: 0 }));
    expect(synthetic?.r === 'msg' && synthetic.evs.some((e) => e.e === 'usage')).toBe(false);
  });

  it('an answer counts once whatever its lines; its last numbers win; a fork’s copy counts nothing', () => {
    const c = new UsageCounter();
    const t = { input: 10, output: 5, cache_read: 900, cache_write: 0 };
    expect(c.add('m1', 'ds', t)).toBe(true);
    expect(c.add('m1', 'ds', t)).toBe(false);
    expect(c.add('m1', 'ds', { ...t, output: 7 })).toBe(true);
    c.add('m2', 'ds', { input: 1, output: 1, cache_read: 0, cache_write: 0 });
    c.add('m3', 'claude-opus-5-5', { input: 2, output: 2, cache_read: 0, cache_write: 0 });
    expect(c.totals()).toEqual({ ds: { input: 11, output: 8, cache_read: 900, cache_write: 0, requests: 2 }, 'claude-opus-5-5': { input: 2, output: 2, cache_read: 0, cache_write: 0, requests: 1 } });
  });

  it('the money: the provider’s prices, the cache at its own price, Claude’s answers free (the subscription)', () => {
    const m: ProviderModel = { id: 'deepseek/deepseek-v4.1-flash', name: 'DS', context: null, output: null, price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null }, levels: [], default_level: null, sources: {}, edited: [] };
    const usage = {
      // the service answers with its own name of the model: the profile's model prices it
      'deepseek-v4-flash': { input: 1_000_000, output: 1_000_000, cache_read: 1_000_000, cache_write: 0, requests: 3 },
      'claude-opus-5-5': { input: 5_000_000, output: 1_000_000, cache_read: 0, cache_write: 0, requests: 1 },
    };
    const r = usageMoney(usage, [m], m.id);
    expect(r.amount).toBeCloseTo(0.15 + 0.6 + 0.003, 6);
    expect(r.cached).toBeCloseTo(0.5, 6);
    expect(usageMoney(usage, [{ ...m, price: { input: null, output: 0.6, cache_read: null, cache_write: null } }], m.id).amount).toBeNull();
    expect(usageMoney({}, [m]).amount).toBe(0);
  });
});
