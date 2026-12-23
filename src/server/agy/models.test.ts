import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HelperRun } from '../helpers/proc.js';
import { AgyModelsService, agyChoiceProblem, agyTurnConfig, agyEffortFor, agyModelCommand, agyModelOf, agyModelsOutcome, agyRunModel, agySplitChoice, applyAgyChange, orderAgyModels, parseAgyModelList, splitAgyLevel } from './models.js';

/** `agy models` of agy 1.5.14, 22.11.2026 — stdout as it printed it («Fetching available models...» went to stderr). */
const AGY_MODELS_1514 = fs.readFileSync(path.resolve('fixtures/helpers/agy-models-1.5.14.txt'), 'utf8');

const LIST = parseAgyModelList(AGY_MODELS_1514);

const run = (o: Partial<HelperRun>): HelperRun => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...o });

describe('agy models → families', () => {
  it('a family per line of levels, its levels shallow → deep, its own level the first line', () => {
    expect(LIST.ids).toHaveLength(27);
    const neon = agyModelOf('gemini-4-neon', LIST.models)!;
    expect(neon).toEqual({ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', group: 'Gemini' });
    // Flash has no xhigh, as ACP's thought_level
    expect(agyModelOf('gemini-3.8-flash', LIST.models)!.efforts).toEqual(['low', 'medium', 'high']);
    expect(agyModelOf('gemini-4-carbon', LIST.models)!.default_effort).toBe('medium');
    // a line alone keeps its whole id, as ACP lists it; an orchestrator has no level
    expect(agyModelOf('gpt-oss-120b-medium', LIST.models)).toEqual({ id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [], group: 'Claude и GPT' });
    expect(agyModelOf('gemini-pro-orchestrator-neon', LIST.models)).toMatchObject({ name: 'Orchestrator (Neon)', efforts: [] });
    expect(LIST.default).toEqual({ model: 'gemini-4-neon', effort: 'high' });
  });

  it('the order: Gemini 4 in agy order, Flash, orchestrators, then Claude and GPT', () => {
    expect(LIST.models.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gpt-oss-120b-medium',
    ]);
    expect(orderAgyModels(LIST.models)).toEqual(LIST.models);
    // the code names follow agy's own order; the class and the version do not
    expect(orderAgyModels([...LIST.models].reverse()).map((m) => m.id).slice(0, 6)).toEqual(['gemini-4-hydrogen', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-3.8-flash', 'gemini-pro-orchestrator-argon']);
  });

  it('headers, markers, colours and errors are not models; an id without a name is its own name', () => {
    const l = parseAgyModelList('Available models:\n\x1b[1m* gemini-3.8-flash-high\x1b[0m (default)\n- gemini-3.8-flash-low\nError: not logged in\n');
    expect(l.ids).toEqual(['gemini-3.8-flash-high', 'gemini-3.8-flash-low']);
    expect(l.models).toEqual([{ id: 'gemini-3.8-flash', name: 'gemini-3.8-flash', efforts: ['low', 'high'], default_effort: 'high', group: 'Gemini' }]);
    expect(parseAgyModelList('').models).toEqual([]);
    expect(parseAgyModelList('Error: not logged in').models).toEqual([]);
  });

  it('levels in ids', () => {
    expect(splitAgyLevel('gemini-4-neon-xhigh')).toEqual({ base: 'gemini-4-neon', level: 'xhigh' });
    expect(splitAgyLevel('gemini-pro-orchestrator')).toBeNull();
  });
});

describe('choices', () => {
  it('a level the family lacks: the deepest below it, else its own', () => {
    const flash = agyModelOf('gemini-3.8-flash', LIST.models);
    expect(agyEffortFor(flash, 'xhigh')).toBe('high');
    expect(agyEffortFor(flash, 'max')).toBe('high');
    expect(agyEffortFor(flash, 'low')).toBe('low');
    expect(agyEffortFor(flash, null)).toBeNull();
    expect(agyEffortFor(agyModelOf('gpt-oss-120b-medium', LIST.models), 'high')).toBeNull();
    expect(agyEffortFor(undefined, 'high')).toBe('high');
  });

  it('a choice against the list: the model, the level of its family', () => {
    expect(agyChoiceProblem({ model: 'gemini-4-neon', effort: 'xhigh' }, LIST.models)).toBeNull();
    expect(agyChoiceProblem({ model: 'gemini-4-neon-high' }, LIST.models)).toBeNull();
    expect(agyChoiceProblem({ model: null, effort: null }, LIST.models)).toBeNull();
    expect(agyChoiceProblem({ model: 'gemini-9-nope' }, LIST.models)).toMatch(/нет в списке Antigravity → выбери из списка/);
    expect(agyChoiceProblem({ model: 'gemini-3.8-flash', effort: 'xhigh' }, LIST.models)).toBe('у модели Gemini 3.8 Flash нет глубины «очень высокая» → выбери одну из: низкая, средняя, высокая');
    expect(agyChoiceProblem({ effort: 'ultra' as never }, LIST.models)).toMatch(/^глубина "ultra" — нужна одна из: low, medium, high, xhigh, max/);
    expect(agyChoiceProblem({ model: 'два слова' }, LIST.models)).toMatch(/одним словом/);
    // no list yet: any name, agy says the rest
    expect(agyChoiceProblem({ model: 'gemini-9-nope', effort: 'max' }, null)).toBeNull();
  });

  it('a whole id splits into the family and its level', () => {
    expect(agySplitChoice('gemini-4-argon-high', null, LIST.models)).toEqual({ model: 'gemini-4-argon', effort: 'high' });
    expect(agySplitChoice('gemini-4-argon-high', 'low', LIST.models)).toEqual({ model: 'gemini-4-argon', effort: 'low' });
    expect(agySplitChoice('gemini-4-neon', null, LIST.models)).toEqual({ model: 'gemini-4-neon', effort: null });
    expect(agySplitChoice(null, 'high', LIST.models)).toEqual({ model: null, effort: 'high' });
  });

  it('the id the second opinion runs: the family at the level', () => {
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-4-neon', 'xhigh')).toBe('gemini-4-neon-xhigh');
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-4-neon', null)).toBe('gemini-4-neon-high');
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-3.8-flash', 'xhigh')).toBe('gemini-3.8-flash-high');
    // an older setting: a whole id; a level chosen apart wins
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-4-argon-low', null)).toBe('gemini-4-argon-low');
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-4-argon-low', 'high')).toBe('gemini-4-argon-high');
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-pro-orchestrator', 'high')).toBe('gemini-pro-orchestrator');
    expect(agyRunModel(LIST.ids, LIST.models, 'gemini-9-nope', 'high')).toBe('gemini-9-nope');
  });

  it('/model of a chat', () => {
    expect(agyModelCommand('gemini-4-neon xhigh', LIST.models)).toEqual({ model: 'gemini-4-neon', provider: null, effort: 'xhigh' });
    expect(agyModelCommand('neon', LIST.models)).toEqual({ model: 'gemini-4-neon', provider: null });
    expect(agyModelCommand('Gemini 3.8 Flash low', LIST.models)).toEqual({ model: 'gemini-3.8-flash', provider: null, effort: 'low' });
    expect(agyModelCommand('gemini-4-argon-high', LIST.models)).toEqual({ model: 'gemini-4-argon', provider: null, effort: 'high' });
    expect(agyModelCommand('extra', LIST.models)).toEqual({ effort: 'xhigh' });
    expect(agyModelCommand('opus', LIST.models)).toEqual({ model: 'claude-opus-5-5', provider: null });
    expect(agyModelCommand('gpt-oss-120b-medium high', LIST.models)).toEqual({ model: 'gpt-oss-120b-medium', provider: null });
    expect(() => agyModelCommand('flash xhigh', LIST.models)).toThrow(/нет глубины «очень высокая»/);
    expect(() => agyModelCommand('', LIST.models)).toThrow(/модель не названа → \/model <модель> \[глубина\]/);
    expect(() => agyModelCommand('nope', LIST.models)).toThrow(/модели «nope» нет в списке Antigravity/);
    expect(agyModelCommand('gemini-9 high', [])).toEqual({ model: 'gemini-9', provider: null, effort: 'high' });
    // T-303: QED provider model in /model
    const withProv = [
      ...LIST.models,
      { id: 'deepseek-v4.1-flash:1017', name: 'DeepSeek V4.1 Flash', efforts: ['max' as const], default_effort: 'max' as const, provider: 'fbafe487', provider_name: 'Ollama' },
    ];
    expect(agyModelCommand('deepseek', withProv)).toEqual({ model: 'deepseek-v4.1-flash:1017', provider: 'fbafe487' });
    expect(agyModelCommand('deepseek max', withProv)).toEqual({ model: 'deepseek-v4.1-flash:1017', provider: 'fbafe487', effort: 'max' });
    expect(() => agyModelCommand('deepseek low', withProv)).toThrow(/нет глубины «низкая»/);
  });
});

describe('the live session (T-250 sets them before a turn)', () => {
  it('the family and the level it takes', () => {
    expect(agyTurnConfig('gemini-4-neon', 'xhigh', LIST.models)).toEqual({ model: 'gemini-4-neon', effort: 'xhigh' });
    expect(agyTurnConfig('gemini-3.8-flash', 'xhigh', LIST.models)).toEqual({ model: 'gemini-3.8-flash', effort: 'high' });
    expect(agyTurnConfig('gemini-4-argon-low', null, LIST.models)).toEqual({ model: 'gemini-4-argon', effort: 'low' });
    expect(agyTurnConfig('gemini-pro-orchestrator', 'high', LIST.models)).toEqual({ model: 'gemini-pro-orchestrator', effort: null });
    expect(agyTurnConfig(null, 'low', LIST.models)).toEqual({ model: null, effort: 'low' });
    expect(agyTurnConfig(undefined, undefined, null)).toEqual({ model: null, effort: null });
    // no list: as chosen
    expect(agyTurnConfig('gemini-9', 'max', null)).toEqual({ model: 'gemini-9', effort: 'max' });
  });
});

describe('the read', () => {
  it('a run → the list, or why not', async () => {
    const no = async () => false;
    expect('list' in (await agyModelsOutcome(run({ stdout: AGY_MODELS_1514 }), no))).toBe(true);
    expect(await agyModelsOutcome(run({ code: null, timedOut: true }), no)).toEqual({ problem: 'timeout' });
    expect(await agyModelsOutcome(run({ code: 1, stderr: 'Error: not logged in. Run agy to sign in.' }), no)).toMatchObject({ problem: 'no-login' });
    expect(await agyModelsOutcome(run({ code: 1, stderr: 'boom' }), async () => true)).toMatchObject({ problem: 'no-login', detail: 'boom' });
    expect(await agyModelsOutcome(run({ code: 1, stderr: 'boom' }), no)).toEqual({ problem: 'failed', detail: 'boom' });
    expect(await agyModelsOutcome(run({ code: 0, stdout: 'nothing here' }), async () => Promise.reject(new Error('ps')))).toMatchObject({ problem: 'failed' });
  });

  it('kept MODELS_TTL_MS, a failure retried sooner, the kept list served meanwhile, a run elsewhere offered', async () => {
    let now = 1_000;
    let reads = 0;
    let fail = false;
    const svc = new AgyModelsService({
      now: () => now,
      ttlMs: 100,
      retryMs: 10,
      read: async () => {
        reads++;
        return fail ? { problem: 'failed', detail: 'x' } : { list: LIST };
      },
    });
    expect(svc.known()).toBeNull();
    const first = await svc.get();
    expect(first.models).toHaveLength(11);
    expect(first.default).toEqual({ model: 'gemini-4-neon', effort: 'high' });
    expect(first.fetched_at).toBe(new Date(1_000).toISOString());
    expect(svc.knownIds()).toHaveLength(27);
    await svc.get();
    expect(reads).toBe(1);
    now += 200;
    fail = true;
    const kept = await svc.get(); // the kept list at once, the read goes on
    expect(kept.models).toHaveLength(11);
    await new Promise((r) => setTimeout(r, 0));
    const after = await svc.get();
    expect(after.problem).toBe('failed');
    expect(after.models).toHaveLength(11);
    expect(reads).toBe(2);
    svc.offer(AGY_MODELS_1514);
    expect((await svc.get()).problem).toBeUndefined();
    expect(reads).toBe(2);
    svc.offer('Error: not logged in');
    expect(svc.known()).toHaveLength(11);
  });

  it('no list yet and the read fails: the problem', async () => {
    const svc = new AgyModelsService({ read: async () => ({ problem: 'no-agy' }) });
    expect(await svc.get()).toEqual({ models: [], fetched_at: null, problem: 'no-agy' });
  });

  it('T-363: refresh bypasses TTL, deduplicates parallel calls, runs one follow-up on mid-flight invalidate, notifies onChange, and handles network failures cleanly', async () => {
    let now = 1_000;
    let reads = 0;
    let release!: () => void;
    let currentList = parseAgyModelList('gemini-4-helium-high\tGemini 4 Helium (High)\ngemini-4-helium-low\tGemini 4 Helium (Low)\n');
    let fail = false;
    let gate: Promise<void> | null = null;
    const updates: string[][] = [];
    const svc = new AgyModelsService({
      now: () => now,
      ttlMs: 30 * 60_000,
      retryMs: 60_000,
      read: async () => {
        reads++;
        if (gate) {
          const g = gate;
          gate = null;
          await g;
        }
        return fail ? { problem: 'failed', detail: 'offline' } : { list: currentList };
      },
      onChange: (res) => updates.push(res.models.map((m) => m.id)),
    });

    await svc.get();
    expect(reads).toBe(1);
    expect(updates).toEqual([['gemini-4-helium']]);

    // Parallel refresh calls share ONE read past TTL
    currentList = LIST;
    gate = new Promise<void>((r) => {
      release = r;
    });
    const p1 = svc.refresh();
    const p2 = svc.refresh();
    const p3 = svc.refresh();
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(reads).toBe(2);
    expect(r1.models.map((m) => m.id)).toContain('gemini-4-neon');
    expect(r2.models).toEqual(r1.models);
    expect(r3.models).toEqual(r1.models);
    expect(updates).toHaveLength(2);

    // minIntervalMs throttles rapid background discrepancy refreshes
    const throttled = await svc.refresh({ minIntervalMs: 60_000 });
    expect(reads).toBe(2);
    expect(throttled.models).toHaveLength(11);

    // Mid-flight invalidate causes at most ONE follow-up read
    gate = new Promise<void>((r) => {
      release = r;
    });
    const inFlight = svc.refresh();
    svc.invalidate();
    const followerA = svc.refresh();
    const followerB = svc.refresh();
    release();
    await Promise.all([inFlight, followerA, followerB]);
    expect(reads).toBe(4); // 3 (inFlight) + 1 follow-up shared by followerA & followerB

    // Network failure keeps previous list, sets problem, and notifies once without looping
    fail = true;
    const failed = await svc.refresh();
    expect(reads).toBe(5);
    expect(failed.problem).toBe('failed');
    expect(failed.models).toHaveLength(11);
    expect(updates).toHaveLength(3);

    // Leaving a third-party provider without naming a Google model clears the orphaned provider model
    const info: { agy_model?: string; agy_provider?: string; agy_effort?: 'high' } = {
      agy_model: 'deepseek-v4.1-flash:1017',
      agy_provider: 'fbafe487',
      agy_effort: 'high',
    };
    applyAgyChange(info, { provider: null });
    expect(info.agy_provider).toBeUndefined();
    expect(info.agy_model).toBeUndefined();
    expect(info.agy_effort).toBe('high');
  });
});
