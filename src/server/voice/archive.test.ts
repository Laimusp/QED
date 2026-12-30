import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_VOICE_ARCHIVE,
  ROUTES,
  type VoiceArchiveEntry,
  type VoiceArchiveInfo,
  type VoiceArchiveSaveResponse,
  type VoiceStatus,
} from '../../shared/api.js';
import { App } from '../app.js';
import { createRequestHandler } from '../http.js';
import { ensurePcm16Mono16kWav, VoiceArchiveStore } from './archive.js';
import { AsrError, type Bridge, type Reply } from './asr-bridge.js';
import { GIGA } from './asr-install.js';
import { fakeChatgpt, fakeOpenRouter, type FakeChatgpt, type FakeOpenRouter } from './fakes-testkit.js';
import { VoiceService } from './service.js';

function makePcmWav(seconds: number, opts: { rate?: number; channels?: number; amplitude?: number; extraChunk?: boolean } = {}): Buffer {
  const rate = opts.rate ?? 16_000;
  const channels = opts.channels ?? 1;
  const amplitude = opts.amplitude ?? 8000;
  const frames = Math.max(1, Math.round(rate * seconds));
  const dataBytes = frames * channels * 2;
  const extra = opts.extraChunk ? Buffer.concat([Buffer.from('JUNK', 'ascii'), Buffer.from([4, 0, 0, 0, 0, 0, 0, 0])]) : Buffer.alloc(0);
  const out = Buffer.alloc(44 + extra.length + dataBytes);
  out.write('RIFF', 0, 4, 'ascii');
  out.writeUInt32LE(36 + extra.length + dataBytes, 4);
  out.write('WAVE', 8, 4, 'ascii');
  out.write('fmt ', 12, 4, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  let pos = 36;
  if (extra.length) {
    extra.copy(out, pos);
    pos += extra.length;
  }
  out.write('data', pos, 4, 'ascii');
  out.writeUInt32LE(dataBytes, pos + 4);
  pos += 8;
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * amplitude);
    for (let ch = 0; ch < channels; ch++) {
      out.writeInt16LE(v, pos + (i * channels + ch) * 2);
    }
  }
  return out;
}

function jwt(name: string): string {
  const payload = {
    'https://api.openai.com/auth': { chatgpt_account_id: `acct-${name}`, chatgpt_plan_type: 'plus' },
    'https://api.openai.com/profile': { email: `${name}@example.com` },
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig-${name}`;
}

describe('voice dictation archive (T-421)', () => {
  let dir: string;
  let file: string;
  let archiveDir: string;
  let codexFile: string;
  let or: FakeOpenRouter;
  let cg: FakeChatgpt;
  let openaiSrv: http.Server;
  let openaiUrl: string;
  let openaiReply: { status: number; text: string };
  let localText: string;
  let localError: Error | null;
  let customHash: string;
  let logs: string[];
  let clock: number;
  let voice: VoiceService;
  let server: http.Server;
  let base: string;

  const readManifest = (): VoiceArchiveEntry[] => {
    const mp = path.join(archiveDir, 'manifest.jsonl');
    if (!fs.existsSync(mp)) return [];
    return fs
      .readFileSync(mp, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as VoiceArchiveEntry);
  };
  const savedSettings = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-archive-'));
    file = path.join(dir, 'settings.json');
    archiveDir = path.join(dir, 'voice-archive');
    codexFile = path.join(dir, 'auth.json');
    fs.writeFileSync(file, '{}');
    const token = jwt('alice');
    fs.writeFileSync(codexFile, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, account_id: 'acct-alice' } }));
    or = await fakeOpenRouter();
    cg = await fakeChatgpt();
    cg.tokens.add(token);

    openaiReply = { status: 200, text: 'ответ openai' };
    openaiSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(openaiReply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: openaiReply.text }));
      });
    });
    await new Promise<void>((r) => openaiSrv.listen(0, '127.0.0.1', r));
    openaiUrl = `http://127.0.0.1:${(openaiSrv.address() as net.AddressInfo).port}/v1/audio/transcriptions`;

    localText = 'локальная фраза';
    localError = null;
    customHash = 'b'.repeat(64);
    const asr: Bridge = {
      close: () => {},
      request: async (op, _params, _audio, signal): Promise<Reply> => {
        switch (op) {
          case 'models':
            return {
              models: [
                { id: GIGA, name: 'GigaAM-Dev-Q8_0.gguf', languages: ['ru'] },
                { id: customHash, name: 'GigaAM-Custom-Q8_0.gguf', languages: ['ru'] },
              ],
            };
          case 'devices':
            return { devices: [{ id: 'gpu0', name: 'GPU' }] };
          case 'status':
            return { verbaConnected: false, loaded: true, shared: false, device: 'gpu0' };
          case 'check':
            return { device: 'gpu0', runMs: 12 };
          case 'transcribe':
            if (signal?.aborted) throw new AsrError('Отмена', 499);
            if (localError) throw localError;
            return { text: localText };
          default:
            return {};
        }
      },
    };

    logs = [];
    clock = Date.parse('2026-12-30T14:00:00.000Z');
    voice = new VoiceService({
      settingsFile: file,
      log: (l) => void logs.push(l),
      now: () => clock,
      base: or.base,
      codexFile,
      codexUrl: cg.url,
      asr: { connect: async () => asr, legacy: async () => false },
    });
    const app = new App({
      port: 0,
      recentFile: path.join(dir, 'recent.json'),
      settingsFile: file,
      mergeRetryMs: 0,
      log: () => {},
      watch: false,
      voice,
    });
    server = http.createServer(createRequestHandler(app, { staticDir: null, log: () => {} }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  afterEach(async () => {
    voice.local.close();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => openaiSrv.close(() => r()));
    await cg.close();
    await or.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to disabled, creates no folder on disk, ignores corrupt config, and validates updates strictly', async () => {
    expect(voice.status().archive).toEqual({ ...DEFAULT_VOICE_ARCHIVE, count: 0, bytes: 0 });
    expect(fs.existsSync(archiveDir)).toBe(false);

    // Corrupt or partial voice.archive on disk never enables archiving
    for (const bad of [{ enabled: true }, { enabled: true, max_mb: 10 }, { enabled: true, max_mb: 99_999 }, { enabled: true, max_mb: 100.5 }, 'bad', []]) {
      fs.writeFileSync(file, JSON.stringify({ voice: { archive: bad } }));
      expect(voice.status().archive?.enabled).toBe(false);
    }

    // Recognition while disabled writes nothing to disk
    fs.writeFileSync(file, '{}');
    voice.update({ key: or.key });
    or.transcribe.body = { text: 'не должно сохраниться' };
    const wav = makePcmWav(0.5);
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-disabled-1')).toEqual({ text: 'не должно сохраниться' });
    expect(fs.existsSync(archiveDir)).toBe(false);

    // Persists custom max_mb across off/on toggle and cleans settings.json when returned to default
    const on = voice.update({ archive: { enabled: true, max_mb: 250 } });
    expect(on.archive).toEqual({ enabled: true, max_mb: 250, count: 0, bytes: 0 });
    const off = voice.update({ archive: { enabled: false } });
    expect(off.archive).toEqual({ enabled: false, max_mb: 250, count: 0, bytes: 0 });
    expect((savedSettings().voice as { archive: unknown }).archive).toEqual({ enabled: false, max_mb: 250 });
    const def = voice.update({ archive: { enabled: false, max_mb: 500 } });
    expect(def.archive).toEqual({ enabled: false, max_mb: 500, count: 0, bytes: 0 });
    expect((savedSettings().voice as Record<string, unknown> | undefined)?.archive).toBeUndefined();

    // Invalid updates rejected with 400 without modifying disk
    const before = savedSettings();
    for (const patch of [
      { max_mb: 49 },
      { max_mb: 10_241 },
      { max_mb: 100.5 },
      { max_mb: '100' as never },
      { enabled: 'yes' as never },
    ]) {
      expect(() => voice.update({ archive: patch })).toThrow();
    }
    expect(savedSettings()).toEqual(before);
  });

  it('archives 16 kHz mono WAV and JSONL manifest rows across all four engines without logging speech or secrets', async () => {
    const wav = makePcmWav(1.0);
    voice.update({ archive: { enabled: true } });

    // 1. OpenRouter (also tests deduplication of repeated ?id= and non-archiving of empty/failed)
    voice.update({ engine: 'openrouter', key: or.key, model: 'openai/whisper-1' });
    or.transcribe.body = { text: 'привет из openrouter' };
    await voice.transcribe(wav, 'audio/wav', 'id-or-1');
    await voice.transcribe(wav, 'audio/wav', 'id-or-1'); // cache hit — must NOT duplicate
    or.transcribe.body = { text: '   ' };
    await voice.transcribe(wav, 'audio/wav', 'id-or-empty'); // empty — must NOT archive
    or.transcribe.status = 500;
    await expect(voice.transcribe(wav, 'audio/wav', 'id-or-fail')).rejects.toThrow();
    or.transcribe.status = 200;

    // 2. OpenAI-compatible (also tests POST /api/voice/check does NOT archive silence)
    clock += 1000;
    voice.update({ engine: 'openai', openai: { url: openaiUrl, model: 'whisper-large-v3', key: 'secret-oai-key' } });
    expect((await voice.check({ engine: 'openai' })).ok).toBe(true);
    openaiReply = { status: 200, text: 'текст с openai' };
    await voice.transcribe(wav, 'audio/wav', 'id-oai-1');

    // 3. Codex (also tests POST /api/voice/check does NOT archive silence)
    clock += 1000;
    voice.update({ engine: 'codex' });
    cg.answer = { status: 200, body: { text: '' } };
    expect((await voice.check({ engine: 'codex' })).ok).toBe(true);
    cg.answer = { status: 200, body: { text: 'диктовка через codex' } };
    await voice.transcribe(wav, 'audio/wav', 'id-codex-1');

    // 4. Local QED-ASR with custom model hash resolved to readable GGUF name (even before opening settings snapshot)
    clock += 1000;
    voice.update({ engine: 'local' });
    fs.writeFileSync(
      file,
      JSON.stringify({
        voice: {
          engine: 'local',
          archive: { enabled: true, max_mb: 500 },
          local: { model: customHash, device: 'gpu0', language: 'ru', idle: 15 },
        },
      }),
    );
    localText = 'локальное распознавание';
    const localTarget = voice.status().voice_target!;
    await voice.transcribe(wav, 'audio/wav', 'id-local-1', undefined, { client: 'pc', local: true, target: localTarget });

    // Local failure must NOT archive
    localError = new AsrError('Ошибка модели', 503);
    await expect(
      voice.transcribe(wav, 'audio/wav', 'id-local-err', undefined, { client: 'pc', local: true, target: localTarget }),
    ).rejects.toThrow();
    localError = null;

    const entries = readManifest();
    expect(entries).toHaveLength(4);
    expect(entries.map((e) => ({ engine: e.engine, model: e.model, text: e.text, mode: e.mode, duration: e.duration }))).toEqual([
      { engine: 'openrouter', model: 'openai/whisper-1', text: 'привет из openrouter', mode: 'whole', duration: 1 },
      { engine: 'openai', model: 'whisper-large-v3', text: 'текст с openai', mode: 'whole', duration: 1 },
      { engine: 'codex', model: 'chatgpt-transcribe', text: 'диктовка через codex', mode: 'whole', duration: 1 },
      { engine: 'local', model: 'GigaAM-Custom-Q8_0.gguf', text: 'локальное распознавание', mode: 'whole', duration: 1 },
    ]);

    for (const e of entries) {
      expect(e.audio_filepath).toMatch(/^audio\/.+\.wav$/);
      expect(e.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const abs = path.join(archiveDir, e.audio_filepath);
      const buf = fs.readFileSync(abs);
      expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
      expect(buf.readUInt16LE(22)).toBe(1); // mono
      expect(buf.readUInt32LE(24)).toBe(16_000); // 16 kHz
      expect(buf.readUInt16LE(34)).toBe(16); // 16-bit
    }

    // No speech text or credentials in server.log or manifest
    const allLogs = logs.join('\n');
    expect(allLogs).not.toMatch(/привет из openrouter|текст с openai|диктовка через codex|локальное распознавание|secret-oai-key|alice@example\.com/);
    const rawManifest = fs.readFileSync(path.join(archiveDir, 'manifest.jsonl'), 'utf8');
    expect(rawManifest).not.toMatch(/secret-oai-key|alice@example\.com|acct-alice/);

    // GET /api/voice and GET /api/voice/archive reflect exact counts and folder
    const st = voice.status();
    expect(st.archive?.count).toBe(4);
    expect(st.archive?.bytes).toBeGreaterThan(4 * wav.length);

    const infoRes = await fetch(`${base}${ROUTES.voiceArchive}`);
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as VoiceArchiveInfo;
    expect(info.count).toBe(4);
    expect(info.bytes).toBe(st.archive?.bytes);
    expect(info.dir).toBe(archiveDir);

    // Manual deletion of one WAV is detected on GET /api/voice/archive refresh
    fs.unlinkSync(path.join(archiveDir, entries[0].audio_filepath));
    const refreshed = (await (await fetch(`${base}${ROUTES.voiceArchive}`)).json()) as VoiceArchiveInfo;
    expect(refreshed.count).toBe(3);

    // DELETE /api/voice/archive clears everything cleanly
    const clearRes = await fetch(`${base}${ROUTES.voiceArchive}`, { method: 'DELETE' });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ count: 0, bytes: 0, dir: archiveDir });
    expect(fs.existsSync(archiveDir)).toBe(false);
    expect(voice.status().archive?.count).toBe(0);
    expect(voice.status().archive?.bytes).toBe(0);
  });

  it('archives chunked dictation once with full WAV and server-verified assembled text, and avoids duplicates on auto-fallback', async () => {
    voice.update({ engine: 'openrouter', key: or.key, chunking: { enabled: true, seconds: 5, pause_split: true }, archive: { enabled: true } });
    const chunkTarget = voice.status().chunk_target!;
    const partWav = makePcmWav(0.4);
    const fullWav = makePcmWav(1.5);

    // Individual ?chunk=1 requests must NOT write partial files to disk
    or.transcribe.body = { text: 'первая фраза' };
    const c0 = await fetch(`${base}${ROUTES.voiceTranscribe}?id=dictbase1_c000&chunk=1&target=${chunkTarget}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(partWav),
    });
    expect(c0.status).toBe(200);

    // Chunk #1 skipped locally (silence); chunk #2 transcribed
    or.transcribe.body = { text: 'вторая фраза' };
    const c2 = await fetch(`${base}${ROUTES.voiceTranscribe}?id=dictbase1_c002&chunk=1&target=${chunkTarget}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(partWav),
    });
    expect(c2.status).toBe(200);
    expect(fs.existsSync(archiveDir)).toBe(false);

    // Invalid chunk list or forged baseId is rejected / ignored cleanly
    const forged = await fetch(`${base}${ROUTES.voiceArchiveSave}?id=unknown99&target=${chunkTarget}&chunks=0,2`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(fullWav),
    });
    expect(forged.status).toBe(200);
    expect(await forged.json()).toEqual({ saved: false });
    expect(fs.existsSync(archiveDir)).toBe(false);

    const badParams = await fetch(`${base}${ROUTES.voiceArchiveSave}?id=dictbase1&target=${chunkTarget}&chunks=2,0`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(fullWav),
    });
    expect(badParams.status).toBe(400);

    // Valid commit saves full 1.5 s WAV + assembled text once
    const commit = await fetch(`${base}${ROUTES.voiceArchiveSave}?id=dictbase1&target=${chunkTarget}&chunks=0,2`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(fullWav),
    });
    expect(commit.status).toBe(200);
    const body = (await commit.json()) as VoiceArchiveSaveResponse;
    expect(body.saved).toBe(true);
    expect(body.count).toBe(1);

    // Duplicate commit of the same baseId is idempotent and does not write a second row
    const dup = await fetch(`${base}${ROUTES.voiceArchiveSave}?id=dictbase1&target=${chunkTarget}&chunks=0,2`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(fullWav),
    });
    expect(await dup.json()).toEqual({ saved: false });

    // Auto-fallback (?fallback=1) archives directly on the server with mode: 'fallback'
    clock += 1000;
    or.transcribe.body = { text: 'полный текст автоотката' };
    const fb = await fetch(`${base}${ROUTES.voiceTranscribe}?id=dictfb001&fallback=1&target=${chunkTarget}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: new Uint8Array(fullWav),
    });
    expect(fb.status).toBe(200);

    const entries = readManifest();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      text: 'первая фраза вторая фраза',
      duration: 1.5,
      engine: 'openrouter',
      mode: 'chunked',
    });
    expect(entries[1]).toMatchObject({
      text: 'полный текст автоотката',
      duration: 1.5,
      engine: 'openrouter',
      mode: 'fallback',
    });
  });

  it('normalizes stereo 48 kHz WAV with extra RIFF chunks to 16 kHz mono and skips non-WAV safely', () => {
    const stereo48 = makePcmWav(0.5, { rate: 48_000, channels: 2, extraChunk: true });
    const norm = ensurePcm16Mono16kWav(stereo48);
    expect(norm).not.toBeNull();
    expect(norm!.duration).toBeCloseTo(0.5, 2);
    expect(norm!.wav.readUInt16LE(22)).toBe(1);
    expect(norm!.wav.readUInt32LE(24)).toBe(16_000);
    expect(norm!.wav.readUInt16LE(34)).toBe(16);

    expect(ensurePcm16Mono16kWav(Buffer.from('not-a-wav-webm-bytes'))).toBeNull();
    expect(ensurePcm16Mono16kWav(Buffer.alloc(20))).toBeNull();
  });

  it('enforces FIFO size quota on save and when lowering max_mb, and blocks path traversal on prune', () => {
    const smallDir = path.join(dir, 'quota-archive');
    let t = Date.parse('2026-12-30T15:00:00.000Z');
    const store = new VoiceArchiveStore({ dir: smallDir, log: (l) => void logs.push(l), now: () => (t += 1000), bytesPerMb: 1000 });
    // Each 0.25 s 16 kHz mono WAV is 8044 bytes (~8.2 KB with manifest line)
    const clip = makePcmWav(0.25);

    // Limit = 20 * 1000 = 20_000 bytes → holds 2 clips (~16.4 KB), 3rd clip evicts the 1st (FIFO)
    expect(store.save({ audio: clip, text: 'один', engine: 'local', model: 'm1', mode: 'whole', maxMb: 20 })).toBe(true);
    expect(store.save({ audio: clip, text: 'два', engine: 'local', model: 'm1', mode: 'whole', maxMb: 20 })).toBe(true);
    expect(store.cachedStats().count).toBe(2);

    expect(store.save({ audio: clip, text: 'три', engine: 'local', model: 'm1', mode: 'whole', maxMb: 20 })).toBe(true);
    const afterThird = fs
      .readFileSync(path.join(smallDir, 'manifest.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as VoiceArchiveEntry);
    expect(afterThird.map((e) => e.text)).toEqual(['два', 'три']);
    expect(fs.readdirSync(path.join(smallDir, 'audio'))).toHaveLength(2);

    // Path traversal line injected into manifest must never delete files outside audio/
    const outsideFile = path.join(dir, 'keep-me.txt');
    fs.writeFileSync(outsideFile, 'important');
    const manifestPath = path.join(smallDir, 'manifest.jsonl');
    const poisoned = JSON.stringify({
      audio_filepath: '../keep-me.txt',
      text: 'bad',
      duration: 0.1,
      engine: 'local',
      model: 'm1',
      timestamp: '2026-12-30T14:00:00.000Z',
      mode: 'whole',
    });
    fs.writeFileSync(manifestPath, poisoned + '\n' + fs.readFileSync(manifestPath, 'utf8'));

    // Lowering limit to 10_000 bytes prunes down to the newest 1 clip without touching outsideFile
    store.prune(10);
    expect(fs.existsSync(outsideFile)).toBe(true);
    const afterLower = fs
      .readFileSync(manifestPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as VoiceArchiveEntry);
    expect(afterLower.map((e) => e.text)).toEqual(['три']);
    expect(store.cachedStats().count).toBe(1);
    expect(store.cachedStats().bytes).toBeLessThanOrEqual(10_000);
  });

  it('prunes archive immediately when PATCH /api/voice lowers max_mb', async () => {
    const quotaVoice = new VoiceService({
      settingsFile: file,
      log: (l) => void logs.push(l),
      now: () => (clock += 1000),
      base: or.base,
      codexFile,
      codexUrl: cg.url,
      archiveBytesPerMb: 1000,
    });
    quotaVoice.update({ engine: 'openrouter', key: or.key, archive: { enabled: true, max_mb: 200 } });
    const clip = makePcmWav(0.5); // ~16 KB each
    for (let i = 1; i <= 5; i++) {
      or.transcribe.body = { text: `фраза ${i}` };
      await quotaVoice.transcribe(clip, 'audio/wav', `clip-${i}-id`);
    }
    expect(quotaVoice.status().archive?.count).toBe(5);
    // Lower limit to 50 (50_000 bytes) → fits at most 3 clips
    const updated: VoiceStatus = quotaVoice.update({ archive: { max_mb: 50 } });
    expect(updated.archive?.max_mb).toBe(50);
    expect(updated.archive?.count).toBeLessThanOrEqual(3);
    expect(updated.archive?.bytes).toBeLessThanOrEqual(50_000);
  });
});
