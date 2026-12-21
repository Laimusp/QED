import { describe, expect, it } from 'vitest';
import { profileEntriesFromRaw } from '../../shared/settings.js';
import { parseProfileSave } from '../profiles.js';
import { providersFromRaw } from './store.js';

describe('providers in settings.json (T-134)', () => {
  it('a hand-edited file never stops anything: bad entries are skipped, bad fields read as not known', () => {
    const list = providersFromRaw({
      providers: [
        { id: 'ok000001', base_url: 'https://openrouter.ai/api', format: 'anthropic', currency: 'EUR', models: [{ id: 'm/x', levels: ['max', 'bogus', 'off', 'max'], default_level: 'medium', price: { input: -1, output: 0.6 }, context: 1.5, edited: ['price', 'nope'] }, { id: 'm/x' }, { id: '' }] },
        { id: 'ok000001', base_url: 'https://dup' },
        { id: '../evil', base_url: 'https://x' },
        { id: 'noaddr01', base_url: 'not a url' },
        'junk',
      ],
    });
    expect(list).toHaveLength(1);
    const p = list[0];
    expect(p).toMatchObject({ id: 'ok000001', name: 'openrouter.ai', format: 'anthropic', currency: 'USD', key_hint: null, proxy: false, sticky: false, body: {}, headers: {} });
    expect(p.models).toHaveLength(1);
    expect(p.models[0]).toMatchObject({ id: 'm/x', name: 'm/x', levels: ['off', 'max'], default_level: null, context: null, price: { input: null, output: 0.6, cache_read: null, cache_write: null }, edited: ['price'] });
  });

  it('the service levels are kept only beside levels set by hand (T-146), in the order of the scale', () => {
    const [p] = providersFromRaw({
      providers: [
        {
          id: 'or000001',
          base_url: 'https://openrouter.ai/api',
          models: [
            { id: 'a', levels: ['max'], edited: ['levels'], found_levels: ['max', 'bogus', 'off', 'low'] },
            { id: 'b', levels: ['max'], edited: ['levels'], found_levels: [] },
            { id: 'c', levels: ['max'], edited: ['levels'] },
            { id: 'd', levels: ['low', 'high'], edited: [], found_levels: ['low'] },
          ],
        },
      ],
    });
    expect(p.models.map((m) => m.found_levels)).toEqual([['off', 'low', 'max'], [], undefined, undefined]);
  });

  it('a profile keeps its provider and level; malformed ones read as none', () => {
    expect(profileEntriesFromRaw({ profiles: [{ id: 'p1', name: 'DS', model: 'deepseek/x', provider: 'or000001', level: 'high' }, { id: 'p2', name: 'Q', model: 'opus', provider: '../x', level: 'loud' }] })).toEqual([
      { id: 'p1', name: 'DS', model: 'deepseek/x', provider: 'or000001', level: 'high' },
      { id: 'p2', name: 'Q', model: 'opus' },
    ]);
  });

  it('a Claude profile takes Claude Code’s levels only', () => {
    expect(parseProfileSave({ name: 'O', model: 'opus', prompt: '', level: 'xhigh' })).toEqual({ name: 'O', model: 'opus', prompt: '', level: 'xhigh' });
    expect(parseProfileSave({ name: 'O', model: 'opus', prompt: '', level: 'off' })).toBe('уровень «без размышлений» Claude Code не знает → выбери от низкой до максимальной');
    expect(parseProfileSave({ name: 'O', model: 'opus', prompt: '', provider: 'gone0000' })).toBe('провайдера нет — его удалили, обнови окно настроек');
  });
});
