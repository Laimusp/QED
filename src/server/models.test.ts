import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EFFORT_LEVELS, type ModelOption } from '../shared/api.js';
import { MODELS_ARGS, ModelsService, outcomeOfInit, parseModels, readClaudeModels, type ModelsOutcome } from './models.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');
const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');
const REAL_ANSWER = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')) as unknown[];

const KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_MODELS_MODE', 'QED_FAKE_MODELS', 'QED_FAKE_LOG', 'QED_TASK', 'QED_PORT'];
const SAVED: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
});
afterAll(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qed-models-'));

describe('the list in Claude Code’s answer', () => {
  it('the real answer of 2.1.309: 13 models in its order, effort levels per model, none for Haiku 4.5', () => {
    const models = parseModels(REAL_ANSWER)!;
    expect(models.map((m) => m.value)).toEqual([
      'default',
      'opus',
      'fable',
      'sonnet',
      'haiku',
      'claude-haiku-4-5-20251001',
      'claude-sonnet-5',
      'claude-opus-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
    ]);
    expect(models[0]).toEqual({ value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: [...EFFORT_LEVELS] });
    expect(models.find((m) => m.value === 'claude-haiku-4-5-20251001')?.efforts).toEqual([]);
    expect(models.find((m) => m.value === 'claude-opus-4-6')?.efforts).toEqual(['low', 'medium', 'high', 'max']);
  });

  it('skips what it cannot use: not objects, bad or repeated values; levels it does not know are dropped', () => {
    const models = parseModels([
      null,
      'opus',
      { value: '-p' },
      { value: 'a b', displayName: 'Два слова' },
      { value: 'opus', displayName: '  Opus\n5.5 ', supportedEffortLevels: ['ultra', 'max', 'low', 'max'] },
      { value: 'opus', displayName: 'повтор' },
      { value: 'sonnet', supportsEffort: true },
      { value: 'haiku', supportsEffort: false, supportedEffortLevels: ['low'] },
      { value: 'x', displayName: '', resolvedModel: 'with space' },
    ]);
    expect(models).toEqual<ModelOption[]>([
      { value: 'opus', name: 'Opus 5.5', resolved: '', efforts: ['low', 'max'] },
      { value: 'sonnet', name: 'sonnet', resolved: '', efforts: [...EFFORT_LEVELS] },
      { value: 'haiku', name: 'haiku', resolved: '', efforts: [] },
      { value: 'x', name: 'x', resolved: '', efforts: [] },
    ]);
    expect(parseModels(undefined)).toBeNull();
    expect(parseModels({ opus: {} })).toBeNull();
  });

  it('the `initialize` answer → the list, or why there is none', () => {
    expect(outcomeOfInit({ subtype: 'success', request_id: 'qed-models', response: { models: REAL_ANSWER } })).toMatchObject({ models: expect.any(Array) });
    expect(outcomeOfInit({ subtype: 'success', response: { commands: [] } })).toEqual({ problem: 'old-claude', detail: 'в ответе Claude Code нет списка моделей' });
    expect(outcomeOfInit({ subtype: 'success', response: { models: [] } })).toEqual({ problem: 'failed', detail: 'список моделей Claude Code пуст' });
    expect(outcomeOfInit({ subtype: 'error', error: 'unknown\nrequest' })).toEqual({ problem: 'failed', detail: 'Claude Code отказал: unknown request' });
    expect(outcomeOfInit(null)).toMatchObject({ problem: 'old-claude' });
  });
});

describe('asking Claude Code (fake binary over stream-json)', () => {
  it('starts it with stream-json and no MCP / skills / transcript in an empty temp cwd (T-279 H2), sends `initialize`, takes the list', async () => {
    const log = path.join(tmp(), 'calls.jsonl');
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"hooks":{}}');
    const r = await withEnv({ QED_FAKE_LOG: log, QED_TASK: 'T-009', QED_PORT: '4242' }, () => readClaudeModels({ cwd }));
    expect('models' in r && r.models.length).toBe(13);
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { argv: string[]; cwd: string; env: Record<string, string> };
    expect(call.argv).toEqual(MODELS_ARGS);
    expect(call.cwd.toLowerCase()).not.toBe(cwd.toLowerCase());
    expect(path.basename(call.cwd)).toMatch(/^qed-claude-models-/);
    expect(call.env.QED_HOOK_SKIP).toBe('1');
    expect(call.env.QED_TASK).toBeUndefined();
    expect(call.env.QED_PORT).toBeUndefined();
  });

  it('a list from QED_FAKE_MODELS; no list, a refusal, an exit before the answer — each with its reason', async () => {
    const file = path.join(tmp(), 'models.json');
    fs.writeFileSync(file, JSON.stringify([{ value: 'opus', displayName: 'Opus' }]));
    expect(await withEnv({ QED_FAKE_MODELS: file }, () => readClaudeModels({ cwd: tmp() }))).toEqual({ models: [{ value: 'opus', name: 'Opus', resolved: '', efforts: [] }] });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'nomodels' }, () => readClaudeModels({ cwd: tmp() }))).toMatchObject({ problem: 'old-claude' });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'error' }, () => readClaudeModels({ cwd: tmp() }))).toEqual({ problem: 'failed', detail: 'Claude Code отказал: fake refusal' });
    const gone = await withEnv({ QED_FAKE_MODELS_MODE: 'exit' }, () => readClaudeModels({ cwd: tmp() }));
    expect(gone).toEqual({ problem: 'failed', detail: 'Claude Code вышел с кодом 1 до ответа: fake claude: stream-json is not supported' });
  });

  it('no answer in time → timeout, the process is killed; no binary → no-claude', async () => {
    const t0 = Date.now();
    const hung = await withEnv({ QED_FAKE_MODELS_MODE: 'hang' }, () => readClaudeModels({ cwd: tmp(), timeoutMs: 1_500 }));
    expect(hung).toEqual({ problem: 'timeout', detail: 'Claude Code не ответил за 2 с' });
    expect(Date.now() - t0).toBeLessThan(10_000);
    const missing = path.join(tmp(), process.platform === 'win32' ? 'claude-missing.exe' : 'claude-missing');
    const none = await withEnv({ QED_CLAUDE_BIN: missing }, () => readClaudeModels({ cwd: tmp() }));
    expect(none).toEqual({ problem: 'no-claude', detail: 'программа claude не найдена' });
  });
});

describe('the kept list (ModelsService)', () => {
  const list = (...values: string[]): ModelOption[] => values.map((value) => ({ value, name: value, resolved: '', efforts: [] }));
  function rig() {
    let now = 1_000_000;
    const reads: Array<{ resolve: (o: ModelsOutcome) => void }> = [];
    const svc = new ModelsService({
      cwd: () => 'C:/repo',
      now: () => now,
      ttlMs: 60_000,
      retryMs: 5_000,
      read: () => new Promise<ModelsOutcome>((resolve) => reads.push({ resolve })),
    });
    return { svc, reads, tick: (ms: number) => (now += ms) };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('the first request waits for the read; requests meanwhile share it; within the TTL nothing is read again', async () => {
    const { svc, reads, tick } = rig();
    expect(svc.known()).toBeNull();
    const a = svc.get();
    const b = svc.get();
    expect(reads).toHaveLength(1);
    reads[0].resolve({ models: list('default', 'opus') });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual({ models: list('default', 'opus'), fetched_at: new Date(1_000_000).toISOString() });
    expect(rb).toEqual(ra);
    expect(svc.known()).toEqual(list('default', 'opus'));
    tick(59_000);
    expect(await svc.get()).toEqual(ra);
    expect(reads).toHaveLength(1);
  });

  it('after the TTL: the kept list at once, a new read in the background, its list on the next request', async () => {
    const { svc, reads, tick } = rig();
    const first = svc.get();
    reads[0].resolve({ models: list('opus') });
    await first;
    tick(60_000);
    expect((await svc.get()).models).toEqual(list('opus')); // not waiting for the read
    expect(reads).toHaveLength(2);
    expect((await svc.get()).models).toEqual(list('opus')); // the read in flight is not started twice
    expect(reads).toHaveLength(2);
    reads[1].resolve({ models: list('opus', 'fable') });
    await settle();
    expect((await svc.get()).models).toEqual(list('opus', 'fable'));
  });

  it('a failed read keeps the last list with the reason; it is repeated only after the pause', async () => {
    const { svc, reads, tick } = rig();
    const first = svc.get();
    reads[0].resolve({ models: list('opus') });
    await first;
    tick(60_000);
    void svc.get();
    reads[1].resolve({ problem: 'timeout', detail: 'Claude Code не ответил за 20 с' });
    await settle();
    expect(await svc.get()).toMatchObject({ models: list('opus'), problem: 'timeout' });
    expect(reads).toHaveLength(2);
    tick(5_000);
    void svc.get();
    expect(reads).toHaveLength(3);
    reads[2].resolve({ models: list('opus') });
    await settle();
    expect((await svc.get()).problem).toBeUndefined();
  });

  it('no list at all: the reason at once, no second read before the pause; a read that throws counts as failed', async () => {
    let calls = 0;
    let now = 0;
    const svc = new ModelsService({
      cwd: () => 'C:/repo',
      now: () => now,
      retryMs: 5_000,
      read: async () => {
        calls++;
        throw new Error('сломалось');
      },
    });
    expect(await svc.get()).toEqual({ models: [], fetched_at: null, problem: 'failed' });
    expect(await svc.get()).toEqual({ models: [], fetched_at: null, problem: 'failed' });
    expect(calls).toBe(1);
    now += 5_000;
    await svc.get();
    expect(calls).toBe(2);
    expect(svc.known()).toBeNull();
  });
});
