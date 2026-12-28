import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_CHUNKING, ROUTES, VOICE_CHUNK_MAX_INFLIGHT } from '../../shared/api.js';
import { App } from '../app.js';
import { createRequestHandler } from '../http.js';
import { codexChunkTarget, codexTranscribe, readCodexAuth, UpstreamLimiter } from './codex.js';
import { VoiceService } from './service.js';
import { fakeChatgpt, fakeOpenRouter, type FakeChatgpt, type FakeOpenRouter } from './fakes-testkit.js';

function jwt(name: string, expIn: number | null = 3600): string {
  const payload: Record<string, unknown> = {
    'https://api.openai.com/auth': { chatgpt_account_id: `acct-${name}`, chatgpt_plan_type: 'plus' },
    'https://api.openai.com/profile': { email: `${name}@example.com` },
  };
  if (expIn !== null) payload.exp = Math.floor(Date.now() / 1000) + expIn;
  return `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig-${name}`;
}

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 2)]);

describe('chunked voice dictation settings and server guards (T-359)', () => {
  let dir: string;
  let file: string;
  let codexFile: string;
  let or: FakeOpenRouter;
  let cg: FakeChatgpt;
  let voice: VoiceService;
  let server: http.Server;
  let base: string;
  let logs: string[];
  let renewToken: string | null;

    const writeAuth = (name: string) => {
    const token = jwt(name);
    fs.writeFileSync(
      codexFile,
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, account_id: `acct-${name}` } }),
    );
    return token;
  };
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-chunk-'));
    file = path.join(dir, 'settings.json');
    codexFile = path.join(dir, 'auth.json');
    fs.writeFileSync(file, '{}');
    const initialToken = writeAuth('alice');
    or = await fakeOpenRouter();
    cg = await fakeChatgpt();
    cg.tokens.add(initialToken);
    logs = [];
    renewToken = null;
    voice = new VoiceService({
      settingsFile: file,
      log: (l) => void logs.push(l),
      base: or.base,
      codexFile,
      codexUrl: cg.url,
      // Keep default hedge timer (~4 s) so slow local HTTP under parallel load does not trigger spurious retries in guard count assertions.
      codexRenew: async () => {
        if (!renewToken) return null;
        const fresh = writeAuth(renewToken);
        cg.tokens.add(fresh);
        return fresh;
      },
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
    await new Promise<void>((r) => server.close(() => r()));
    await cg.close();
    await or.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to whole-recording mode and never enables early transmission on old or broken config', () => {
    const clean = voice.status();
    expect(clean.chunking).toEqual(DEFAULT_VOICE_CHUNKING);
    expect(clean.chunk_target).toBeUndefined();

    for (const bad of [
      { enabled: true },
      { enabled: true, seconds: 5 },
      { enabled: true, pause_split: true },
      { enabled: true, seconds: 3, pause_split: true },
      { enabled: true, seconds: 61, pause_split: true },
      { enabled: true, seconds: 5.5, pause_split: true },
      { enabled: true, seconds: 10, pause_split: 'yes' },
      'corrupt',
      [],
    ]) {
      fs.writeFileSync(file, JSON.stringify({ voice: { engine: 'codex', chunking: bad } }));
      const st = voice.status();
      expect(st.chunking?.enabled).toBe(false);
      expect(st.chunk_target).toBeUndefined();
    }
  });

  it('persists seconds and pause_split across disable/re-enable and rejects invalid patches', () => {
    const s1 = voice.update({ engine: 'codex', chunking: { enabled: true, seconds: 5, pause_split: false } });
    expect(s1.chunking).toEqual({ enabled: true, seconds: 5, pause_split: false });
    expect(s1.chunk_target).toMatch(/^[a-f0-9]{16,64}$/);

    // Disabling keeps seconds and pause_split
    const s2 = voice.update({ chunking: { enabled: false } });
    expect(s2.chunking).toEqual({ enabled: false, seconds: 5, pause_split: false });
    expect(s2.chunk_target).toBeUndefined();
    expect((saved().voice as { chunking: unknown }).chunking).toEqual({ enabled: false, seconds: 5, pause_split: false });

    // Re-enabling restores both preferences
    const s3 = voice.update({ chunking: { enabled: true } });
    expect(s3.chunking).toEqual({ enabled: true, seconds: 5, pause_split: false });
    expect(s3.chunk_target).toBe(s1.chunk_target);

    // Returning every field to default cleans voice.chunking out of settings.json
    const s4 = voice.update({ chunking: { enabled: false, seconds: 10, pause_split: true } });
    expect(s4.chunking).toEqual(DEFAULT_VOICE_CHUNKING);
    expect((saved().voice as Record<string, unknown>).chunking).toBeUndefined();

    // Invalid seconds or non-boolean flags fail with 400 without touching disk
    const before = saved();
    for (const patch of [
      { seconds: 4 },
      { seconds: 61 },
      { seconds: 5.5 },
      { seconds: '10' as never },
      { enabled: 'true' as never },
      { pause_split: 1 as never },
    ]) {
      expect(() => voice.update({ chunking: patch })).toThrow();
    }
    expect(saved()).toEqual(before);
  });

  it('exposes chunk_target only for ready Codex login with valid network route', () => {
    voice.update({ engine: 'openrouter', chunking: { enabled: true } });
    expect(voice.status().chunk_target).toBeUndefined();

    voice.update({ engine: 'codex' });
    const tDirect = voice.status().chunk_target;
    expect(tDirect).toMatch(/^[a-f0-9]{16,64}$/);

    // Switching network route changes chunk_target
    voice.update({ proxy: 'http://127.0.0.1:8080', network_mode: 'prefer-proxy' });
    const tProxy = voice.status().chunk_target;
    expect(tProxy).toMatch(/^[a-f0-9]{16,64}$/);
    expect(tProxy).not.toBe(tDirect);

    // Broken mandatory proxy hides chunk_target
    fs.writeFileSync(file, JSON.stringify({ voice: { engine: 'codex', chunking: { enabled: true } }, network: { mode: 'strict-proxy' } }));
    expect(voice.status().chunk_target).toBeUndefined();

    // Missing Codex login hides chunk_target
    fs.writeFileSync(file, JSON.stringify({ voice: { engine: 'codex', chunking: { enabled: true } } }));
    fs.rmSync(codexFile);
    expect(voice.status().chunk_target).toBeUndefined();
  });

  it('verifies id, target, engine, enabled state, account and rate limits on every chunk request', async () => {
    const patch = await fetch(`${base}${ROUTES.voice}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'codex', chunking: { enabled: true, seconds: 5, pause_split: false } }),
    });
    const st = (await patch.json()) as { chunk_target: string };
    const postChunk = (id?: string, target?: string) => {
      const qs = new URLSearchParams({ chunk: '1' });
      if (id) qs.set('id', id);
      if (target) qs.set('target', target);
      return fetch(`${base}${ROUTES.voiceTranscribe}?${qs.toString()}`, {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: new Uint8Array(WAV),
      });
    };

    // Missing id or target → 400
    expect((await postChunk(undefined, st.chunk_target)).status).toBe(400);
    expect((await postChunk('chunkjob_c000', undefined)).status).toBe(400);

    // Valid chunk request → 200; repeat with same id hits ChatGPT only once
    cg.answer = { status: 200, body: { text: 'первая часть' } };
    const ok1 = await postChunk('chunkjob_c000', st.chunk_target);
    const ok2 = await postChunk('chunkjob_c000', st.chunk_target);
    expect([ok1.status, ok2.status]).toEqual([200, 200]);
    expect([await ok1.json(), await ok2.json()]).toEqual([{ text: 'первая часть' }, { text: 'первая часть' }]);
    expect(cg.sent).toHaveLength(1);

    // Account changed → 409 chunk_target_changed, no extra upstream call
    const bobToken = writeAuth('bob');
    cg.tokens.add(bobToken);
    const changed = await postChunk('chunkjob_c001', st.chunk_target);
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ code: 'chunk_target_changed' });
    expect(cg.sent).toHaveLength(1);
    const aliceAgain = writeAuth('alice');
    cg.tokens.add(aliceAgain);

    // Disabled chunking → 409 chunk_disabled
    voice.update({ chunking: { enabled: false } });
    const disabled = await postChunk('chunkjob_c002', st.chunk_target);
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({ code: 'chunk_disabled' });
    expect(cg.sent).toHaveLength(1);

    // Engine switched → 409 chunk_engine_changed
    voice.update({ engine: 'openrouter', chunking: { enabled: true } });
    const eng = await postChunk('chunkjob_c003', st.chunk_target);
    expect(eng.status).toBe(409);
    expect(await eng.json()).toMatchObject({ code: 'chunk_engine_changed' });
    expect(cg.sent).toHaveLength(1);

    // Upstream 429 → HTTP 429 chunk_rate_limited
    voice.update({ engine: 'codex', chunking: { enabled: true } });
    cg.answer = { status: 429, body: { detail: 'rate limit' } };
    const rl = await postChunk('chunkjob_c004', st.chunk_target);
    expect(rl.status).toBe(429);
    expect(await rl.json()).toMatchObject({ code: 'chunk_rate_limited' });

    // Token renewal that switches account stops before re-sending the chunk
    cg.tokens.delete(aliceAgain);
    cg.answer = { status: 200, body: { text: 'should not resend' } };
    renewToken = 'mallory';
    const switched = await postChunk('chunkjob_c005', st.chunk_target);
    expect(switched.status).toBe(409);
    expect(await switched.json()).toMatchObject({ code: 'chunk_target_changed' });
    expect(cg.sent).toHaveLength(3);

    // Preemptive renewal (token expiring soon) that switches account stops BEFORE the first upstream send
    const expiringAlice = jwt('alice', 5);
    fs.writeFileSync(
      codexFile,
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: expiringAlice, account_id: 'acct-alice' } }),
    );
    renewToken = 'eve';
    const preempt = await postChunk('chunkjob_c006', st.chunk_target);
    expect(preempt.status).toBe(409);
    expect(await preempt.json()).toMatchObject({ code: 'chunk_target_changed' });
    expect(cg.sent).toHaveLength(3);
  });

  it('re-checks target inside beforeSend when a queued chunk acquires its slot after settings changed', async () => {
    const login = readCodexAuth(codexFile);
    if (login.login !== 'ready') throw new Error('expected ready login');
    const limiter = new UpstreamLimiter(1);
    let releaseFirst!: () => void;
    const hold = await limiter.acquire();
    if (!hold) throw new Error('expected permit');
    releaseFirst = hold;
    let called = 0;
    let allowed = true;
    const pending = codexTranscribe({
      auth: login,
      audio: WAV,
      format: { type: 'audio/wav', ext: 'wav' },
      timeoutMs: 2000,
      url: cg.url,
      upstreamLimit: limiter,
      beforeSend: () => {
        called++;
        if (!allowed) throw new Error('target revoked');
      },
    });
    allowed = false;
    releaseFirst();
    await expect(pending).rejects.toThrow('target revoked');
    expect(called).toBe(1);
    expect(limiter.inFlight).toBe(0);
    expect(cg.sent).toHaveLength(0);
  });

  it('caps total concurrent upstream Codex chunk requests at VOICE_CHUNK_MAX_INFLIGHT (2) even with hedging enabled', async () => {
    let active = 0;
    let peak = 0;
    const slow = http.createServer((req, res) => {
      active++;
      if (active > peak) peak = active;
      req.resume();
      req.on('end', () => {
        setTimeout(() => {
          active--;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: 'ok' }));
        }, 80);
      });
    });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const slowUrl = `http://127.0.0.1:${(slow.address() as net.AddressInfo).port}/transcribe`;
    try {
      const login = readCodexAuth(codexFile);
      if (login.login !== 'ready') throw new Error('expected ready login');
      const limiter = new UpstreamLimiter(VOICE_CHUNK_MAX_INFLIGHT);
      // Launch 4 chunk requests simultaneously with an aggressive 15 ms hedge timer
      const answers = await Promise.all(
        [0, 1, 2, 3].map(() =>
          codexTranscribe({
            auth: login,
            audio: WAV,
            format: { type: 'audio/wav', ext: 'wav' },
            timeoutMs: 5000,
            url: slowUrl,
            hedgeMs: 15,
            upstreamLimit: limiter,
          }),
        ),
      );
      expect(answers.every((a) => a.status === 200)).toBe(true);
      expect(peak).toBeLessThanOrEqual(VOICE_CHUNK_MAX_INFLIGHT);
      expect(limiter.inFlight).toBe(0);
      // Target fingerprint helper is stable across calls
      const target = codexChunkTarget(login, {
        mode: 'direct',
        scope: 'shared',
        agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
        proxy: null,
      });
      expect(target).toMatch(/^[a-f0-9]{24}$/);
    } finally {
      await new Promise<void>((r) => slow.close(() => r()));
    }
  });

  it('logs empty chunks, fallback outcomes and chunk-event diagnostics to server.log without speech text or audio (T-388)', async () => {
    const patch = await fetch(`${base}${ROUTES.voice}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'codex', chunking: { enabled: true, seconds: 10, pause_split: true } }),
    });
    const st = (await patch.json()) as { chunk_target: string };

    // Build a valid canonical 16 kHz mono WAV (~400 ms) so duration & byte size are logged accurately
    const dataBytes = 12_800; // 400 ms at 32 KB/s
    const realWav = Buffer.alloc(44 + dataBytes);
    realWav.write('RIFF', 0, 'ascii');
    realWav.writeUInt32LE(36 + dataBytes, 4);
    realWav.write('WAVE', 8, 'ascii');
    realWav.write('fmt ', 12, 'ascii');
    realWav.writeUInt32LE(16, 16);
    realWav.writeUInt16LE(1, 20);
    realWav.writeUInt16LE(1, 22);
    realWav.writeUInt32LE(16_000, 24);
    realWav.writeUInt32LE(32_000, 28);
    realWav.writeUInt16LE(2, 32);
    realWav.writeUInt16LE(16, 34);
    realWav.write('data', 36, 'ascii');
    realWav.writeUInt32LE(dataBytes, 40);

    // 1. Empty ?chunk=1 answer logs chunk index, duration and size to server.log
    logs.length = 0;
    cg.answer = { status: 200, body: { text: '   ' } };
    const emptyChunkRes = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=dictation1_c001&chunk=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(emptyChunkRes.status).toBe(200);
    expect(await emptyChunkRes.json()).toEqual({ text: '' });
    expect(logs.some((l) => l.includes('пустой ответ ChatGPT на часть #1') && l.includes('400 мс') && l.includes('13 КБ'))).toBe(true);

    // 2. ?fallback=1 verifies target/id, rejects chunk=1&fallback=1, and logs outcome WITHOUT speech text
    const bothRes = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=dictation2&chunk=1&fallback=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(bothRes.status).toBe(400);

    logs.length = 0;
    const secretSpeech = 'СЕКРЕТНАЯ_ФРАЗА_НЕ_В_ЛОГ_9911';
    cg.answer = { status: 200, body: { text: secretSpeech } };
    const fbOk = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=fallback01&fallback=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(fbOk.status).toBe(200);
    expect(await fbOk.json()).toEqual({ text: secretSpeech });
    expect(logs.some((l) => l.includes('автооткат целиком — слова получены') && l.includes('400 мс'))).toBe(true);
    expect(logs.join('\n')).not.toContain(secretSpeech);

    // 3. ?fallback=1 returning empty logs 'снова пустой ответ'
    logs.length = 0;
    cg.answer = { status: 200, body: { text: '' } };
    const fbEmpty = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=fallback02&fallback=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(fbEmpty.status).toBe(200);
    expect(logs.some((l) => l.includes('автооткат целиком — снова пустой ответ'))).toBe(true);

    // 4. ?fallback=1 respects target/settings change without sending audio upstream
    const sentBefore = cg.sent.length;
    logs.length = 0;
    voice.update({ chunking: { enabled: false } });
    const fbDisabled = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=fallback03&fallback=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(fbDisabled.status).toBe(409);
    expect(await fbDisabled.json()).toMatchObject({ code: 'chunk_disabled' });
    expect(cg.sent).toHaveLength(sentBefore);
    expect(logs.some((l) => l.includes('автооткат целиком остановлен') && l.includes('chunk_disabled'))).toBe(true);

    // 5. ?fallback=1 propagates 429 as chunk_rate_limited and logs refusal
    voice.update({ chunking: { enabled: true } });
    logs.length = 0;
    cg.answer = { status: 429, body: { detail: 'rate limit' } };
    const fb429 = await fetch(
      `${base}${ROUTES.voiceTranscribe}?id=fallback04&fallback=1&target=${st.chunk_target}`,
      { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(realWav) },
    );
    expect(fb429.status).toBe(429);
    expect(await fb429.json()).toMatchObject({ code: 'chunk_rate_limited' });
    expect(logs.some((l) => l.includes('автооткат целиком — отказ 429'))).toBe(true);

    // 6. POST /api/voice/chunk-event writes tail_skipped, empty_chunk, auto_fallback_whole to server.log,
    // rejects malformed payloads, and strips any stray speech/audio fields
    logs.length = 0;
    const ev1 = await fetch(`${base}${ROUTES.voiceChunkEvent}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'tail_skipped',
        chunk_index: 1,
        duration_ms: 350,
        bytes: 11244,
        pause_split: true,
        reason: 'click',
        max_run_ms: 20,
        peak_db: -14,
        threshold_db: -36,
        text: 'НЕ_ПИСАТЬ_В_ЛОГ',
        audio: 'UklGRg==',
      }),
    });
    expect(ev1.status).toBe(200);
    expect(logs.some((l) => l.includes('хвост #1 пропущен') && l.includes('щелчок') && l.includes('350 мс') && l.includes('11 КБ'))).toBe(true);
    expect(logs.join('\n')).not.toContain('НЕ_ПИСАТЬ_В_ЛОГ');
    expect(logs.join('\n')).not.toContain('UklGRg==');

    const ev2 = await fetch(`${base}${ROUTES.voiceChunkEvent}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'auto_fallback_whole',
        chunk_index: 0,
        duration_ms: 5000,
        bytes: 160044,
        full_duration_ms: 10800,
        full_bytes: 345644,
        pause_split: false,
        outcome: 'started',
      }),
    });
    expect(ev2.status).toBe(200);
    expect(logs.some((l) => l.includes('автооткат целиком запущен') && l.includes('часть #0') && l.includes('10,8 с'))).toBe(true);

    const badEv = await fetch(`${base}${ROUTES.voiceChunkEvent}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'unknown_kind', chunk_index: 0, duration_ms: 100 }),
    });
    expect(badEv.status).toBe(400);
  });

  it('logs active_ms in tail_skipped, chunk_skipped, acoustics on empty_chunk/auto_fallback_whole, dictation_summary, and request kind/size on slow ChatGPT replies (T-411)', async () => {
    const patch = await fetch(`${base}${ROUTES.voice}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: 'codex', chunking: { enabled: true, seconds: 10, pause_split: true } }),
    });
    const st = (await patch.json()) as { chunk_target: string };

    const postEv = (payload: Record<string, unknown>) =>
      fetch(`${base}${ROUTES.voiceChunkEvent}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

    // 1. tail_skipped prints active_ms alongside max_run_ms and peak/threshold
    logs.length = 0;
    expect(
      (
        await postEv({
          kind: 'tail_skipped',
          chunk_index: 2,
          duration_ms: 780,
          bytes: 25_004,
          pause_split: true,
          reason: 'click',
          active_ms: 40,
          max_run_ms: 20,
          peak_db: -34,
          threshold_db: -38,
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): хвост #2 пропущен (щелчок, 780 мс, 24 КБ, активно 40 мс, подряд 20 мс, пик -34 дБ / порог -38 дБ, паузы вкл)',
    );

    // 2. chunk_skipped logs skipped non-speech intermediate chunk with acoustics
    expect(
      (
        await postEv({
          kind: 'chunk_skipped',
          chunk_index: 1,
          duration_ms: 5000,
          bytes: 160_044,
          pause_split: false,
          reason: 'noise',
          active_ms: 0,
          max_run_ms: 0,
          peak_db: -44,
          threshold_db: -36,
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): часть #1 пропущена (шум, 5,0 с, 156 КБ, активно 0 мс, пик -44 дБ / порог -36 дБ, строго по времени)',
    );

    // 3. empty_chunk logs acoustics (active_ms, max_run_ms, peak_db, threshold_db) without text/audio
    expect(
      (
        await postEv({
          kind: 'empty_chunk',
          chunk_index: 5,
          duration_ms: 10_200,
          bytes: 326_444,
          pause_split: true,
          may_speak: true,
          active_ms: 240,
          max_run_ms: 120,
          peak_db: -34,
          threshold_db: -38,
          transcript: 'СЕКРЕТ_НЕ_В_ЛОГ',
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): пустая часть #5 (возможная речь, 10,2 с, 319 КБ, активно 240 мс, подряд 120 мс, пик -34 дБ / порог -38 дБ, паузы вкл)',
    );
    expect(logs.join('\n')).not.toContain('СЕКРЕТ_НЕ_В_ЛОГ');

    // 4. auto_fallback_whole logs triggering chunk acoustics
    expect(
      (
        await postEv({
          kind: 'auto_fallback_whole',
          chunk_index: 5,
          duration_ms: 10_200,
          bytes: 326_444,
          full_duration_ms: 48_300,
          full_bytes: 1_545_644,
          pause_split: true,
          outcome: 'started',
          active_ms: 240,
          max_run_ms: 120,
          peak_db: -34,
          threshold_db: -38,
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): автооткат целиком запущен (часть #5 (10,2 с, 319 КБ, активно 240 мс, подряд 120 мс, пик -34 дБ / порог -38 дБ), вся запись 48,3 с / 1509 КБ, паузы вкл)',
    );

    // 5. dictation_summary logs concise numeric summary without text or audio
    expect(
      (
        await postEv({
          kind: 'dictation_summary',
          chunk_index: 0,
          duration_ms: 95_400,
          bytes: 3_052_844,
          pause_split: true,
          chunks_sent: 7,
          chunks_skipped: 1,
          wait_ms: 1400,
          tail_skipped: true,
          fallback_used: false,
          outcome: 'ok',
          text: 'ЛИШНЕЕ_ПОЛЕ',
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): итог — слова получены (частей 7, пропущено 1, запись 95,4 с, 2981 КБ, ожидание 1,4 с, хвост пропущен, паузы вкл)',
    );
    expect(logs.join('\n')).not.toContain('ЛИШНЕЕ_ПОЛЕ');

    expect(
      (
        await postEv({
          kind: 'dictation_summary',
          chunk_index: 0,
          duration_ms: 48_300,
          bytes: 1_545_644,
          pause_split: true,
          chunks_sent: 4,
          chunks_skipped: 0,
          wait_ms: 4900,
          tail_skipped: false,
          fallback_used: true,
          outcome: 'ok',
        })
      ).status,
    ).toBe(200);
    expect(logs.at(-1)).toBe(
      'голосовой ввод (по частям): итог — слова получены (частей 4, запись 48,3 с, 1509 КБ, ожидание 4,9 с, автооткат, паузы вкл)',
    );

    // Validation rejects out-of-range summary metrics
    expect((await postEv({ kind: 'dictation_summary', chunk_index: 0, duration_ms: 1000, wait_ms: -1 })).status).toBe(400);
    expect((await postEv({ kind: 'dictation_summary', chunk_index: 0, duration_ms: 1000, chunks_sent: 99_999 })).status).toBe(400);
    expect((await postEv({ kind: 'dictation_summary', chunk_index: 0, duration_ms: 1000, tail_skipped: 'yes' })).status).toBe(400);

    // 6. Slow/retried ChatGPT replies include request kind (целиком / часть #N / автооткат) and audio duration/size
    const slowLogs: string[] = [];
    const slowVoice = new VoiceService({
      settingsFile: file,
      log: (l) => void slowLogs.push(l),
      base: or.base,
      codexFile,
      codexUrl: cg.url,
      codexHedgeMs: 60,
    });
    const dataBytes = 12_800; // 400 ms at 16 kHz mono 16-bit
    const realWav = Buffer.alloc(44 + dataBytes);
    realWav.write('RIFF', 0, 'ascii');
    realWav.writeUInt32LE(36 + dataBytes, 4);
    realWav.write('WAVE', 8, 'ascii');
    realWav.write('fmt ', 12, 'ascii');
    realWav.writeUInt32LE(16, 16);
    realWav.writeUInt16LE(1, 20);
    realWav.writeUInt16LE(1, 22);
    realWav.writeUInt32LE(16_000, 24);
    realWav.writeUInt32LE(32_000, 28);
    realWav.writeUInt16LE(2, 32);
    realWav.writeUInt16LE(16, 34);
    realWav.write('data', 36, 'ascii');
    realWav.writeUInt32LE(dataBytes, 40);

    cg.answer = { status: 200, body: { text: 'ок' } };
    cg.hang = 1;
    await slowVoice.transcribe(realWav, 'audio/wav');
    expect(slowLogs.some((l) => l.includes('ChatGPT ответил за') && l.endsWith('(целиком, 400 мс, 13 КБ)'))).toBe(true);

    slowLogs.length = 0;
    cg.hang = 1;
    await slowVoice.transcribe(realWav, 'audio/wav', 'dictslow_c002', { target: st.chunk_target });
    expect(slowLogs.some((l) => l.includes('ChatGPT ответил за') && l.endsWith('(часть #2, 400 мс, 13 КБ)'))).toBe(true);

    slowLogs.length = 0;
    cg.hang = 1;
    await slowVoice.transcribe(realWav, 'audio/wav', 'dictslow_fb1', { target: st.chunk_target, fallback: true });
    expect(slowLogs.some((l) => l.includes('ChatGPT ответил за') && l.endsWith('(автооткат, 400 мс, 13 КБ)'))).toBe(true);
  });
});
