import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'react';
import {
  clearStageCache,
  getLoadedStage,
  importWithRetry,
  isChunkLoadError,
  loadStageModule,
  recoverChunkFailure,
} from './lazyStage';
import type { StageProps } from './stage';

const DummyStage: ComponentType<StageProps> = () => null;
const noSleep = async () => {};

describe('resilient lazy viewer stage loader (T-437)', () => {
  beforeEach(() => {
    clearStageCache();
  });

  it('recognises JS and CSS dynamic chunk load errors across browsers and Vite', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/TextStage-12345678.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: /assets/PdfStage-12345678.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/TextStage-12345678.css'))).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('chunk 1'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkLoadError(new Error('Unexpected token in JSON'))).toBe(false);
  });

  it('retries transient chunk/network failures and succeeds without sticking', async () => {
    let calls = 0;
    const importer = async () => {
      calls++;
      if (calls < 3) throw new TypeError('Failed to fetch dynamically imported module: /assets/TextStage-12345678.js');
      return { default: DummyStage };
    };
    const mod = await importWithRetry(importer, { delays: [1, 1], sleep: noSleep });
    expect(mod.default).toBe(DummyStage);
    expect(calls).toBe(3);
  });

  it('never caches rejected stage imports so a later retry opens the format without F5', async () => {
    let fail = true;
    const importer = vi.fn(async () => {
      if (fail) throw new TypeError('Failed to fetch dynamically imported module: /assets/ZipStage-12345678.js');
      return { default: DummyStage };
    });

    await expect(loadStageModule(importer, { delays: [1], sleep: noSleep })).rejects.toThrow(/dynamically imported/);
    expect(getLoadedStage(importer)).toBeNull();
    expect(importer).toHaveBeenCalledTimes(2);

    fail = false;
    const comp = await loadStageModule(importer, { delays: [1], sleep: noSleep });
    expect(comp).toBe(DummyStage);
    expect(getLoadedStage(importer)).toBe(DummyStage);
    // Subsequent opens reuse the resolved component without calling importer again
    expect(await loadStageModule(importer, { delays: [1], sleep: noSleep })).toBe(DummyStage);
    expect(importer).toHaveBeenCalledTimes(3);
  });

  it('aborts retry backoff cleanly without hanging', async () => {
    const ctl = new AbortController();
    const importer = vi.fn(async () => {
      ctl.abort();
      throw new TypeError('Failed to fetch dynamically imported module: /assets/PdfStage-12345678.js');
    });
    await expect(importWithRetry(importer, { delays: [5000], signal: ctl.signal })).rejects.toThrow();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('distinguishes offline network drops, stale server builds, and genuine missing chunks', async () => {
    const chunkErr = new TypeError('Failed to fetch dynamically imported module: /assets/TextStage-12345678.js');
    const reopen = { sessionId: 's1', filePath: 'C:/demo/a.txt', itemId: 'm1' };

    // Offline / unreachable server → never reloads, offers retry
    const reloadOffline = vi.fn(() => true);
    const offline = await recoverChunkFailure(chunkErr, { reopen }, { probeHealth: async () => false, isStale: () => false, reload: reloadOffline });
    expect(offline).toEqual({ kind: 'fail', why: 'нет связи с доской — проверь подключение и попробуй ещё раз', retryable: true });
    expect(reloadOffline).not.toHaveBeenCalled();

    // Server running older build (build.stale) → never loads new UI over incompatible server
    const reloadStale = vi.fn(() => true);
    const stale = await recoverChunkFailure(chunkErr, { reopen }, { probeHealth: async () => true, isStale: () => true, reload: reloadStale });
    expect(stale).toEqual({ kind: 'fail', why: 'сервер QED обновляется — попробуй открыть файл чуть позже', retryable: true });
    expect(reloadStale).not.toHaveBeenCalled();

    // Reachable compatible server + missing chunk → triggers one guarded reload with reopen snapshot
    const reloadOk = vi.fn(() => true);
    const reloading = await recoverChunkFailure(chunkErr, { reopen }, { probeHealth: async () => true, isStale: () => false, reload: reloadOk });
    expect(reloading).toEqual({ kind: 'reloading' });
    expect(reloadOk).toHaveBeenCalledWith(reopen);

    // Loop guard or unsaved edits refused reload → retryable fallback message
    const refused = await recoverChunkFailure(chunkErr, { reopen }, { probeHealth: async () => true, isStale: () => false, reload: () => false });
    expect(refused).toEqual({ kind: 'fail', why: 'просмотр этого вида не загрузился — обнови доску', retryable: true });

    // Local composer blob preview → never reloads the page
    const reloadLocal = vi.fn(() => true);
    const localOut = await recoverChunkFailure(chunkErr, { reopen, local: true }, { probeHealth: async () => true, isStale: () => false, reload: reloadLocal });
    expect(localOut.kind).toBe('fail');
    expect(reloadLocal).not.toHaveBeenCalled();
  });
});
