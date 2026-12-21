import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValidationFailure } from '../cli.js';
import { providerModelProfileId, type ModelLaunch, type Provider, type ProviderModel } from '../shared/api.js';
import { modelLaunch, modelLaunchCommand } from './modellaunch.js';
import { PROVIDER_SET, PROVIDER_UNSET } from './providers/launch.js';

const KEY = (id: string) => `qed provider-key ${id}`;

const model: ProviderModel = {
  id: 'deepseek/deepseek-v4.1-flash',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 393_216,
  price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
  levels: ['off', 'low', 'high', 'max'],
  default_level: 'high',
  sources: {},
  edited: [],
};
const bare: ProviderModel = { ...model, id: 'qwen/qwen-plain', name: 'Qwen Plain', levels: [], default_level: null };

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'abcd1234',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api',
  service: 'openrouter',
  format: 'anthropic',
  key_hint: 'sk-or-v1-…a1b2',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: {},
  models: [model, bare],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

let dir: string;
let settings: string;

/** Profiles: DeepSeek of OpenRouter with instructions, Opus with a level and instructions, a provider without a key. */
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-modellaunch-'));
  settings = path.join(dir, 'settings.json');
  const nokey = provider({ id: 'nokey000', name: 'Без ключа', key_hint: '' });
  fs.writeFileSync(
    settings,
    JSON.stringify({
      profiles: [
        { id: 'aa11bb22', name: 'DeepSeek (STRICT)', model: model.id, provider: 'abcd1234' },
        { id: 'cc33dd44', name: 'Opus строгий', model: 'opus', level: 'high' },
        { id: 'ee55ff66', name: 'Sonnet голый', model: 'sonnet' },
        { id: 'ab12cd34', name: 'Без ключа', model: model.id, provider: 'nokey000' },
      ],
      providers: [provider(), nokey],
    }),
  );
  fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profiles', 'aa11bb22.md'), 'Отвечай строго.');
  fs.writeFileSync(path.join(dir, 'profiles', 'cc33dd44.md'), 'Отвечай прямо.');
  fs.writeFileSync(path.join(dir, 'profiles', 'ee55ff66.md'), '');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const run = (id: string, o: { effort?: 'low' | 'high' | 'max' | 'medium' | null; fallback?: 'medium' | null; env?: NodeJS.ProcessEnv } = {}) =>
  modelLaunch(id, { settingsFile: settings, env: o.env ?? {}, effort: o.effort ?? null, fallback: o.fallback ?? null, keyCommand: KEY });
const ok = (r: ModelLaunch | { problem: string }): ModelLaunch => {
  if ('problem' in r) throw new Error(r.problem);
  return r;
};

describe('qed model-launch (T-211): a one-answer run of linking on a profile or a provider model', () => {
  it('a profile of Claude: its model, its instructions as a file, its level unless the run chose one; nothing of a provider', () => {
    const l = ok(run('cc33dd44', { fallback: 'medium' }));
    expect(l).toEqual({
      id: 'cc33dd44',
      name: 'Opus строгий',
      model: 'opus',
      provider: null,
      effort: 'high',
      env: {},
      unset: [],
      key_helper: null,
      prompt_file: path.join(dir, 'profiles', 'cc33dd44.md'),
    });
    // the level chosen for linking wins over the profile's
    expect(ok(run('cc33dd44', { effort: 'low', fallback: 'medium' })).effort).toBe('low');
    // a profile without a level and without instructions: config.yaml's level, no file
    expect(ok(run('ee55ff66', { fallback: 'medium' }))).toMatchObject({ model: 'sonnet', effort: 'medium', prompt_file: null });
  });

  it('a profile on a provider: its variables, the key by the command — never in the environment —, the level of the run if the model has it', () => {
    const l = ok(run('aa11bb22', { effort: 'max', fallback: 'medium' }));
    expect(l).toMatchObject({ id: 'aa11bb22', name: 'DeepSeek (STRICT)', model: model.id, provider: 'OpenRouter', effort: null, key_helper: KEY('abcd1234') });
    expect(l.prompt_file).toBe(path.join(dir, 'profiles', 'aa11bb22.md'));
    expect(l.env).toMatchObject({ QED_PROVIDER: 'abcd1234', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', CLAUDE_CODE_EFFORT_LEVEL: 'max' });
    expect(l.unset).toEqual(expect.arrayContaining([...PROVIDER_UNSET]));
    expect(Object.values(l.env).join(' ')).not.toContain('sk-or');
    // medium is not a level of this model: the model's default
    expect(ok(run('aa11bb22', { effort: 'medium' })).env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
  });

  it('a model of a provider chosen without a profile: no instructions; a model with no levels — no level at all, the caller’s removed', () => {
    const id = providerModelProfileId('abcd1234', model.id);
    expect(ok(run(id, { fallback: 'medium' }))).toMatchObject({ id, name: model.name, model: model.id, prompt_file: null, key_helper: KEY('abcd1234') });
    const plain = ok(run(providerModelProfileId('abcd1234', bare.id), { effort: 'max', fallback: 'medium' }));
    expect(plain.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    expect(plain.unset).toContain('CLAUDE_CODE_EFFORT_LEVEL');
  });

  it('called from a session on a provider: that provider’s variables go, a profile of Claude never reaches its address', () => {
    const caller = { QED_PROVIDER: 'zzzz0000', ANTHROPIC_BASE_URL: 'https://example.com/api', ANTHROPIC_API_KEY: '' };
    expect(ok(run('cc33dd44', { env: caller })).unset).toEqual([...PROVIDER_SET]);
    // an address with a key of its own is the person's gateway: kept
    expect(ok(run('cc33dd44', { env: { ANTHROPIC_BASE_URL: 'https://gw.local', ANTHROPIC_API_KEY: 'own' } })).unset).toEqual([]);
  });

  it('refuses in words: gone from the settings, a provider without a key', () => {
    expect(run('ffffffff')).toEqual({ problem: 'профиля или модели провайдера «ffffffff» больше нет в настройках → выбери другую модель' });
    expect(run('ab12cd34')).toEqual({ problem: 'Без ключа: ключ не задан → впиши ключ в настройках провайдера' });
  });

  it('the command: one JSON line on stdout; a refusal — ValidationFailure; a level it does not know — refused before anything', async () => {
    const out: string[] = [];
    await modelLaunchCommand('cc33dd44', { fallback: 'medium' }, { settingsFile: settings, env: {}, out: (s) => out.push(s) });
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toMatchObject({ id: 'cc33dd44', model: 'opus', effort: 'high' });
    await expect(modelLaunchCommand('ffffffff', {}, { settingsFile: settings, env: {} })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(modelLaunchCommand('cc33dd44', { effort: 'ultra' }, { settingsFile: settings, env: {} })).rejects.toThrow(ValidationFailure);
  });
});
