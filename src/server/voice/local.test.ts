import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROUTES } from '../../shared/api.js';
import { AsrError, type Bridge, type Reply } from './asr-bridge.js';
import { GIGA, uploadInfo, verified, type Upload } from './asr-install.js';
import { silenceWav } from './codex.js';
import { fakeOpenRouter, type FakeOpenRouter } from './fakes-testkit.js';
import { voiceRoute, type VoiceRequest } from './routes.js';
import { VoiceService } from './service.js';

describe('local voice', () => {
  let dir: string;
  let file: string;
  let voice: VoiceService;
  let cloud: FakeOpenRouter;
  let logs: string[];
  let calls: string[];
  let legacy: boolean;
  let asr: Bridge;
  let recognize: (signal?: AbortSignal) => Promise<Reply>;
  const get = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const post = (override: Partial<VoiceRequest> = {}) => voiceRoute(voice, {
    method: 'POST', path: ROUTES.voiceLocalTranscribe, body: silenceWav(), type: 'audio/wav',
    id: 'recording-1', target: voice.status().voice_target, ...override,
  });
  const install = () => voice.local.settings({ op: 'install' });
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-speech-'));
    file = path.join(dir, 'settings.json');
    logs = [];
    calls = [];
    legacy = false;
    cloud = await fakeOpenRouter();
    recognize = async () => ({ text: 'тестовая фраза' });
    asr = {
      close: () => { calls.push('close'); },
      request: async (op, params, audio, signal) => {
        calls.push(op);
        switch (op) {
          case 'models': return { models: [{ id: GIGA, name: 'Speech', languages: ['ru'] }] };
          case 'devices': return { devices: [{ id: 'gpu', name: 'Card' }, { id: 'bad', name: 'Other' }] };
          case 'status': return { verbaConnected: !legacy, loaded: true, shared: true, device: 'gpu' };
          case 'check':
            if (params?.device === 'bad') throw new AsrError('Мало памяти');
            return { device: 'gpu', runMs: 42 };
          case 'transcribe':
            expect(audio).toEqual(silenceWav());
            return recognize(signal);
          default: return {};
        }
      },
    };
    voice = new VoiceService({ settingsFile: file, log: line => logs.push(line), base: cloud.base,
      codexFile: path.join(dir, 'no-login'), asr: { connect: async () => asr, legacy: async () => legacy } });
    voice.update({ key: cloud.key, engine: 'codex', chunking: { enabled: true } });
    voice.update({ engine: 'local' });
  });
  afterEach(async () => {
    voice.local.close();
    vi.useRealTimers();
    await cloud.close();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(cloud.sent).toEqual([]);
    expect(logs.join(' ')).not.toContain('тестовая фраза');
  });

  it('disarms the legacy OpenRouter default, preserves settings and never changes recipient on retry', async () => {
    expect(get().openrouter?.key).toBeUndefined();
    expect(voice.status().key).toBeNull();
    expect(await voice.warm()).toBe(false);
    expect(await voice.models()).toEqual({ models: [] });
    await expect(post()).rejects.toMatchObject({ status: 409 });
    const status = await install();
    expect(status.shared).toBe(true);
    expect(status.checkMs).toBe(42);
    expect(calls).not.toContain('import');
    const target = voice.status().voice_target;
    const chunkTarget = voice.status().chunk_target!;
    expect(chunkTarget).toMatch(/^[a-f0-9]{24}$/);
    await expect(post({ path: ROUTES.voiceTranscribe, target: null })).rejects.toMatchObject({ status: 409 });
    await expect(post({ path: ROUTES.voiceTranscribe, chunk: true, target: chunkTarget, id: 'rec-online-c000' })).rejects.toMatchObject({
      status: 409,
      body: { code: 'chunk_engine_changed' },
    });
    await expect(post({ chunk: true, target: null })).rejects.toMatchObject({ status: 400 });
    await expect(post({ chunk: true, fallback: true, target: chunkTarget })).rejects.toMatchObject({ status: 400 });
    await expect(post({ chunk: true, target: chunkTarget, id: 'rec-local_c000' })).resolves.toMatchObject({ body: { text: 'тестовая фраза' } });
    await expect(post({ fallback: true, target: chunkTarget, id: 'rec-local_fb01' })).resolves.toMatchObject({ body: { text: 'тестовая фраза' } });
    await expect(post({ target: null })).rejects.toMatchObject({ status: 409 });
    await expect(post({ type: 'audio/webm' })).rejects.toMatchObject({ status: 415 });
    await expect(post()).resolves.toMatchObject({ body: { text: 'тестовая фраза' } });
    voice.update({ engine: 'openrouter' });
    expect(get().openrouter.key).toBe(cloud.key);
    expect(voice.status().chunking?.enabled).toBe(true);
    await expect(post({ target })).rejects.toMatchObject({ status: 409 });
    await expect(post({ chunk: true, target: chunkTarget, id: 'rec-local_c001' })).rejects.toMatchObject({
      status: 409,
      body: { code: 'chunk_engine_changed' },
    });
    await expect(post({ path: ROUTES.voiceTranscribe, target })).rejects.toMatchObject({ status: 409 });
    voice.update({ engine: 'local' });
    await voice.local.settings({ op: 'select', selection: { ...status.selection, language: 'ru' } });
    await expect(post({ target })).rejects.toMatchObject({ status: 409 });
    await expect(post({ chunk: true, target: chunkTarget, id: 'rec-local_c002' })).rejects.toMatchObject({
      status: 409,
      body: { code: 'chunk_target_changed' },
    });
    fs.writeFileSync(file, JSON.stringify({ voice: { engine: 'future' }, openrouter: { key: cloud.key } }));
    await expect(voice.transcribe(silenceWav(), 'audio/wav')).rejects.toMatchObject({ status: 409 });
  });

  it('keeps the previous selection on broken or unsupported models and devices', async () => {
    const { selection } = await install();
    for (const patch of [{ device: 'bad' }, { model: 'a'.repeat(64) }, { language: 'unsupported' }, { idle: 42 }]) {
      await expect(voice.local.settings({ op: 'select', selection: { ...selection, ...patch } })).rejects.toBeInstanceOf(AsrError);
      expect(voice.status().local).toEqual(selection);
    }
    await expect(voice.local.settings({ op: 'import', path: 'input.gguf' })).rejects.toBeInstanceOf(AsrError);
    await expect(post({ path: ROUTES.voiceImport, client: 'device:one' })).rejects.toMatchObject({ status: 403 });
    recognize = async () => ({ text: 'обрыв', truncated: true });
    await expect(post()).rejects.toMatchObject({ status: 409 });
    recognize = async () => { throw new AsrError('Нет связи'); };
    await expect(post()).rejects.toMatchObject({ status: 409 });
    recognize = async () => ({ text: '' });
    await expect(post()).resolves.toMatchObject({ body: { text: '' } });
  });

  it('deduplicates within one device only and cancels only its own recording', async () => {
    await install();
    const pending = new Map<AbortSignal, (r: Reply) => void>();
    recognize = async signal => new Promise((resolve, reject) => {
      pending.set(signal!, resolve);
      signal!.addEventListener('abort', () => reject(new AsrError('Отмена', 499)));
    });
    const first = Promise.allSettled([post(), post()]);
    const other = post({ client: 'device:two' });
    await vi.waitFor(() => expect(pending.size).toBe(2));
    await post({ path: ROUTES.voiceLocalCancel, body: { id: 'recording-1' } });
    for (const [signal, resolve] of pending) if (!signal.aborted) resolve({ text: 'ответ' });
    expect((await first).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect((await other).body).toEqual({ text: 'ответ' });
    expect(calls.filter(op => op === 'transcribe')).toHaveLength(2);
  });

  it('requires explicit consent for a separate copy and releases only this client after idle', async () => {
    legacy = true;
    expect((await voice.local.settings()).paused).toBe(true);
    await expect(install()).rejects.toThrow(/Верба/);
    await voice.local.settings({ op: 'continue' });
    vi.useFakeTimers();
    const { selection } = await install();
    vi.advanceTimersByTime(14 * 60_000);
    expect(calls).not.toContain('release');
    await post();
    vi.advanceTimersByTime(15 * 60_000);
    expect(calls.filter(c => c === 'release')).toHaveLength(1);
    await voice.local.settings({ op: 'select', selection: { ...selection, idle: -1 } });
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls.at(-1)).not.toBe('release');
    await voice.local.settings({ op: 'select', selection: { ...selection, idle: 0 } });
    expect(calls.filter(c => c === 'release')).toHaveLength(2);
  });

  it('defers release on idle=0 until concurrent local chunks finish and cancels inflight chunks cleanly', async () => {
    const { selection } = await install();
    await voice.local.settings({ op: 'select', selection: { ...selection, idle: 0 } });
    const chunkTarget = voice.status().chunk_target!;
    calls.length = 0;
    const pending: Array<{ signal: AbortSignal; resolve: (r: Reply) => void }> = [];
    recognize = async (signal) =>
      new Promise((resolve, reject) => {
        pending.push({ signal: signal!, resolve });
        signal!.addEventListener('abort', () => reject(new AsrError('Отмена', 499)));
      });
    const c0 = post({ chunk: true, target: chunkTarget, id: 'dict-loc_c000' });
    const c1 = post({ chunk: true, target: chunkTarget, id: 'dict-loc_c001' });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[0].resolve({ text: 'первая часть' });
    expect(await c0).toMatchObject({ body: { text: 'первая часть' } });
    // Second chunk is still running: idle=0 must NOT release the model underneath it.
    expect(calls.filter((c) => c === 'release')).toHaveLength(0);
    await post({ path: ROUTES.voiceLocalCancel, body: { id: 'dict-loc_c001' } });
    await expect(c1).rejects.toMatchObject({ status: 499 });
    expect(calls.filter((c) => c === 'release')).toHaveLength(1);
  });

  it('rejects invalid names, sizes and unverified binaries', async () => {
    const upload = (name: string, size = 100) => uploadInfo({ name: encodeURIComponent(name), stream: { headers: { 'content-length': size } } } as Upload);
    for (const name of ['', '../x.gguf', 'C:\\bad.gguf', 'aux.gguf', 'x.gguf.exe']) expect(() => upload(name)).toThrow();
    for (const bytes of [0, -1, 8 * 1024 ** 3 + 1]) expect(() => upload('x.gguf', bytes)).toThrow();
    expect(upload('проверка.gguf').bytes).toBe(100);
    await expect(verified(file, { bytes: fs.statSync(file).size, sha256: GIGA, url: '' })).rejects.toThrow(/повреждён/);
  });
});
