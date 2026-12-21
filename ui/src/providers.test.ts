import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiSetup, DocsJob, Provider, ProvidersResponse } from '@shared/api';

vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    rest: {
      providers: vi.fn(),
      connectProvider: vi.fn(),
      deleteProvider: vi.fn(),
      patchProvider: vi.fn(),
      startDocs: vi.fn(),
      docsJob: vi.fn(),
      stopDocs: vi.fn(),
      providerCatalog: vi.fn(),
      aiSetups: vi.fn(),
      startAiSetup: vi.fn(),
      dropAiSetup: vi.fn(),
      settlePending: vi.fn(),
    },
  };
});

import { ApiError, rest } from './api';
import {
  AI_OLD,
  AI_POLL_MS,
  DOCS_POLL_MS,
  PROVIDERS_OLD,
  connectProvider,
  deleteProvider,
  dropAiSetup,
  loadAiSetups,
  loadCatalog,
  loadProviders,
  patchProvider,
  resetProviders,
  settlePending,
  startAiSetup,
  startDocs,
  stopDocs,
} from './providers';
import { getState, resetStore } from './store';

const P = (id: string, name = id): Provider =>
  ({ id, name, base_url: `https://${id}.example/api`, service: null, format: 'anthropic', key_hint: null, currency: 'USD', proxy: false, sticky: false, strict: false, body: {}, headers: {}, models: [], missing: ['цены'], notes: [], checked_at: null }) as Provider;
const LIST: ProvidersResponse = { providers: [P('aaaa1111', 'OpenRouter'), P('bbbb2222', 'DeepSeek')], proxy: null };
const job = (state: DocsJob['state'], lines: string[] = []): DocsJob => ({ provider: 'aaaa1111', state, started: '2026-10-31T18:00:00Z', lines });
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  resetStore();
  resetProviders();
  vi.mocked(rest.providers).mockReset().mockResolvedValue(LIST);
  vi.mocked(rest.docsJob).mockReset();
  vi.mocked(rest.startDocs).mockReset();
  vi.mocked(rest.stopDocs).mockReset();
  vi.mocked(rest.aiSetups).mockReset();
  vi.mocked(rest.startAiSetup).mockReset();
  vi.mocked(rest.dropAiSetup).mockReset();
  vi.mocked(rest.settlePending).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('providers in the store', () => {
  it('a read fills the list; a server older than the providers says so; a change replaces its provider in place', async () => {
    await loadProviders();
    expect(getState().providers).toEqual(LIST);
    vi.mocked(rest.patchProvider).mockResolvedValueOnce({ ...LIST.providers[0], name: 'OR' });
    expect((await patchProvider('aaaa1111', { name: 'OR' })).ok).toBe(true);
    expect(getState().providers?.providers.map((p) => p.name)).toEqual(['OR', 'DeepSeek']);
    vi.mocked(rest.providers).mockRejectedValueOnce(new ApiError(404, 'нет маршрута'));
    await loadProviders();
    expect(getState().providersError).toBe(PROVIDERS_OLD);
    // the last list stays on screen
    expect(getState().providers?.providers).toHaveLength(2);
  });

  it('«Подключить» puts the new one at the end; a refusal gives the server words; «Удалить» refused (a profile on it) changes nothing', async () => {
    await loadProviders();
    vi.mocked(rest.connectProvider).mockResolvedValueOnce({ provider: P('cccc3333', 'ProxyAPI'), lines: ['формат Anthropic'] });
    expect(await connectProvider({ base_url: 'https://x', key: 'k' })).toMatchObject({ ok: true, value: { lines: ['формат Anthropic'] } });
    expect(getState().providers?.providers.map((p) => p.id)).toEqual(['aaaa1111', 'bbbb2222', 'cccc3333']);
    vi.mocked(rest.connectProvider).mockRejectedValueOnce(new ApiError(400, 'сервис не принял ключ (401) → скопируй ключ заново'));
    expect(await connectProvider({ base_url: 'https://x', key: 'bad' })).toEqual({ ok: false, error: 'сервис не принял ключ (401) → скопируй ключ заново' });
    vi.mocked(rest.deleteProvider).mockRejectedValueOnce(new ApiError(409, 'на этом провайдере профиль «DeepSeek» → сначала смени модель профиля'));
    expect(await deleteProvider('aaaa1111')).toEqual({ ok: false, error: 'на этом провайдере профиль «DeepSeek» → сначала смени модель профиля' });
    expect(getState().providers?.providers).toHaveLength(3);
  });

  it('the service list is kept a while; «Обновить» asks again', async () => {
    const cat = { models: [], fetched_at: '2026-10-31T18:00:00Z', source: 'список сервиса' };
    vi.mocked(rest.providerCatalog).mockReset().mockResolvedValue(cat);
    const t = Date.now();
    await loadCatalog('aaaa1111', false, t);
    await loadCatalog('aaaa1111', false, t + 60_000);
    expect(rest.providerCatalog).toHaveBeenCalledTimes(1);
    await loadCatalog('aaaa1111', true, t + 61_000);
    expect(rest.providerCatalog).toHaveBeenCalledTimes(2);
  });
});

describe('«Разобрать документацию»: the board asks while it runs', () => {
  it('asks every few seconds; at the end reads the providers again (the job filled their fields)', async () => {
    vi.useFakeTimers();
    vi.mocked(rest.startDocs).mockResolvedValueOnce(job('running'));
    vi.mocked(rest.docsJob).mockResolvedValueOnce(job('running', ['Ищу документацию'])).mockResolvedValueOnce(job('done', ['Ищу документацию', 'Цены — из документации']));
    expect((await startDocs('aaaa1111')).ok).toBe(true);
    expect(getState().docsJobs.aaaa1111.state).toBe('running');
    vi.mocked(rest.providers).mockClear();
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS);
    expect(getState().docsJobs.aaaa1111.lines).toEqual(['Ищу документацию']);
    expect(rest.providers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS);
    expect(getState().docsJobs.aaaa1111.state).toBe('done');
    expect(rest.providers).toHaveBeenCalledTimes(1);
    // no more asks after the end
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS * 3);
    expect(rest.docsJob).toHaveBeenCalledTimes(2);
  });

  it('the server forgot the job (started anew): the board stops asking and drops it; a network blip is asked again', async () => {
    vi.useFakeTimers();
    vi.mocked(rest.startDocs).mockResolvedValueOnce(job('running'));
    vi.mocked(rest.docsJob).mockRejectedValueOnce(new ApiError(0, 'сервер недоступен')).mockRejectedValueOnce(new ApiError(404, 'разбор не запускался'));
    await startDocs('aaaa1111');
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS);
    expect(getState().docsJobs.aaaa1111?.state).toBe('running');
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS);
    expect(getState().docsJobs.aaaa1111).toBeUndefined();
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS * 3);
    expect(rest.docsJob).toHaveBeenCalledTimes(2);
  });

  it('«Остановить» stops the asks at once and shows the stopped job', async () => {
    vi.useFakeTimers();
    vi.mocked(rest.startDocs).mockResolvedValueOnce(job('running'));
    vi.mocked(rest.stopDocs).mockResolvedValueOnce(job('stopped', ['остановлено с доски']));
    await startDocs('aaaa1111');
    expect((await stopDocs('aaaa1111')).ok).toBe(true);
    await flush();
    expect(getState().docsJobs.aaaa1111.state).toBe('stopped');
    await vi.advanceTimersByTimeAsync(DOCS_POLL_MS * 3);
    expect(rest.docsJob).not.toHaveBeenCalled();
  });
});

describe('«Пояснить нейронке»: the run goes on the server, the board asks until it ends (T-143)', () => {
  const run = (state: AiSetup['state'], provider: string | null = null, lines: string[] = []): AiSetup => ({ id: 'r1', text: 'хочу OpenRouter', state, started: '2026-11-01T10:00:00Z', lines, provider });

  it('«Готово» starts it; the board asks every few seconds; the end reads the providers again and stops the asks', async () => {
    vi.useFakeTimers();
    vi.mocked(rest.startAiSetup).mockResolvedValueOnce(run('running'));
    vi.mocked(rest.aiSetups)
      .mockResolvedValueOnce({ setups: [run('running')] })
      .mockResolvedValueOnce({ setups: [run('done', 'aaaa1111', ['модели: m/one'])] });
    expect((await startAiSetup({ text: 'хочу OpenRouter' })).ok).toBe(true);
    expect(getState().aiSetups.map((x) => x.state)).toEqual(['running']);
    vi.mocked(rest.providers).mockClear();
    await vi.advanceTimersByTimeAsync(AI_POLL_MS);
    expect(rest.providers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AI_POLL_MS);
    expect(getState().aiSetups[0]).toMatchObject({ state: 'done', provider: 'aaaa1111' });
    expect(rest.providers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AI_POLL_MS * 3);
    expect(rest.aiSetups).toHaveBeenCalledTimes(2);
  });

  it('a server before T-143 answers 405 — its words; the section opened reads the runs and asks while one goes', async () => {
    vi.useFakeTimers();
    vi.mocked(rest.startAiSetup).mockRejectedValueOnce(new ApiError(405, 'только PATCH или DELETE'));
    expect(await startAiSetup({ text: 'x' })).toEqual({ ok: false, error: AI_OLD });
    vi.mocked(rest.aiSetups).mockResolvedValueOnce({ setups: [run('running')] }).mockResolvedValueOnce({ setups: [run('failed', null, ['нейросеть не нашла такой сервис'])] });
    await loadAiSetups();
    await vi.advanceTimersByTimeAsync(AI_POLL_MS);
    expect(getState().aiSetups[0].state).toBe('failed');
  });

  it('«Убрать» drops the run; «Вернуть как было» of a provider the network made drops it from the list', async () => {
    vi.mocked(rest.dropAiSetup).mockResolvedValueOnce({ setups: [] });
    expect((await dropAiSetup('r1')).ok).toBe(true);
    expect(getState().aiSetups).toEqual([]);
    await loadProviders();
    vi.mocked(rest.settlePending).mockResolvedValueOnce({ providers: [LIST.providers[1]], proxy: null });
    expect((await settlePending('aaaa1111', false)).ok).toBe(true);
    expect(rest.settlePending).toHaveBeenCalledWith('aaaa1111', { keep: false });
    expect(getState().providers!.providers.map((x) => x.id)).toEqual(['bbbb2222']);
    vi.mocked(rest.settlePending).mockRejectedValueOnce(new ApiError(409, 'на модели m профиль «A»'));
    expect(await settlePending('bbbb2222', true)).toEqual({ ok: false, error: 'на модели m профиль «A»' });
  });
});
