import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_ARCHIVE, DEFAULT_VOICE_CHUNKING, DEFAULT_VOICE_HOTKEY, ROUTES, VOICE_KEEP_MS } from '../../shared/api.js';
import { App } from '../app.js';
import { createRequestHandler } from '../http.js';
import { audioFormat, maskKey, refusalWords, VOICE_KEEP_MAX, VoiceService } from './service.js';
import { fakeOpenRouter, fakeProxy, type FakeOpenRouter, type FakeProxy } from './fakes-testkit.js';

describe('the voice input service', () => {
  let dir: string;
  let file: string;
  let or: FakeOpenRouter;
  let px: FakeProxy | null;
  let logs: string[];
  let voice: VoiceService;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-'));
    file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ chat_effort: 'high', helpers: { codex: { enabled: true } } }));
    or = await fakeOpenRouter();
    px = null;
    logs = [];
    // no Codex login: the PC's own auth.json is never read by the tests
    voice = new VoiceService({ settingsFile: file, log: (l) => void logs.push(l), base: or.base, codexFile: path.join(dir, 'no-codex', 'auth.json') });
  });
  afterEach(async () => {
    await px?.close();
    await or.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

  it('keeps the key, the model and the proxy beside the other settings; the board sees no secret, the log none either', () => {
    const none = { voice_target: expect.stringMatching(/^[a-f0-9]{24}$/), engine: 'openrouter', openai: { url: '', model: 'whisper-1', has_key: false }, codex: { login: 'none', plan: '', email: '' }, hotkey: DEFAULT_VOICE_HOTKEY, chunking: DEFAULT_VOICE_CHUNKING, archive: { ...DEFAULT_VOICE_ARCHIVE, count: 0, bytes: 0 } };
    expect(voice.status()).toEqual({
      network_mode: 'direct',
      network_scope: 'shared',
      network_agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
      key: null,
      model: null,
      default_model: 'openai/gpt-4o-mini-transcribe',
      proxy: null,
      ...none,
    });
    const s = voice.update({ key: ` ${or.key} `, proxy: sampleLoginUrl('socks5://1.2.3.4:1080', 'user', 's3cret'), model: 'openai/whisper-1' });
    expect(s).toEqual({
      network_mode: 'strict-proxy',
      network_scope: 'shared',
      network_agents: { claude: 'proxy', codex: 'proxy', antigravity: 'proxy' },
      key: 'sk-or-v1-…cdef',
      model: 'openai/whisper-1',
      default_model: 'openai/gpt-4o-mini-transcribe',
      proxy: { kind: 'socks5', host: '1.2.3.4', port: 1080, login: true },
      ...none,
    });
    expect(saved()).toEqual({
      chat_effort: 'high',
      helpers: { codex: { enabled: true } },
      openrouter: { key: or.key },
      network: { mode: 'strict-proxy', proxy: sampleLoginUrl('socks5://1.2.3.4:1080', 'user', 's3cret') },
      voice: { model: 'openai/whisper-1' },
    });
    expect(logs.join('\n')).not.toMatch(/s3cret|0123456789abcdef/);
    voice.update({ key: null, proxy: null, model: null });
    expect(saved()).toEqual({ network: { mode: 'direct' }, chat_effort: 'high', helpers: { codex: { enabled: true } } });
  });

  it('inherits a previous proxy without direct fallback, migrates on network edit and keeps the key', async () => {
    fs.writeFileSync(file, JSON.stringify({ openrouter: { key: or.key, proxy: sampleLoginUrl('http://127.0.0.1:1', 'user', 'hidden') } }));
    expect(voice.status()).toMatchObject({ network_mode: 'strict-proxy', proxy: { port: 1, login: true } });
    expect(JSON.stringify(voice.status())).not.toContain('hidden');
    expect((await voice.check({ proxy: null })).ok).toBe(false);
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({ status: 502 });
    expect(or.sent).toHaveLength(0);
    voice.update({ network_mode: 'prefer-proxy' });
    expect(saved().openrouter).toEqual({ key: or.key });
    expect(saved().network).toEqual({ mode: 'prefer-proxy', proxy: sampleLoginUrl('http://127.0.0.1:1', 'user', 'hidden') });
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).resolves.toEqual({ text: 'привет, мир' });
    expect(or.sent).toHaveLength(1);
    px = await fakeProxy('http');
    voice.update({ network_mode: 'direct', proxy: `http://127.0.0.1:${px.port}` });
    await voice.transcribe(Buffer.from('x'), 'audio/wav');
    expect(px.tunnels).toHaveLength(0);
    voice.update({ network_mode: 'prefer-proxy' });
    or.transcribe.status = 503;
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({ status: 502 });
    expect(px.tunnels).toHaveLength(1);
    expect(or.sent).toHaveLength(3);
  });

  it('invalid network input or an unreadable file never enables direct connections or overwrites the file', async () => {
    const original = saved();
    expect(() => voice.update({ network_mode: 'strict-proxy' })).toThrow(/прокси/);
    expect(() => voice.update({ network_mode: 'wrong' as never })).toThrow(/режим/);
    expect(saved()).toEqual(original);
    for (const network of [
      { mode: 'strict-proxy' },
      { mode: 'strict-proxy', proxy: 'invalid' },
      { mode: 'broken' },
      { mode: 'direct', scope: 'broken' },
      { mode: 'direct', scope: 'split', agents: { claude: 'broken' } },
      { mode: 'direct', scope: 'split', agents: [] },
    ]) {
      fs.writeFileSync(file, JSON.stringify({ network, openrouter: { key: or.key } }));
      expect((await voice.check({})).ok).toBe(false);
      await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({ status: 502 });
    }
    fs.writeFileSync(file, '{bad');
    expect(() => voice.update({ key: or.key })).toThrow(/settings.json/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
    expect(or.sent).toHaveLength(0);
  });

  it('supports shared and split network routing, migrates legacy openrouter.proxy and resets agents when proxy is removed', async () => {
    // Cannot set an agent to proxy without a saved proxy
    expect(() => voice.update({ network_scope: 'split', network_agents: { claude: 'proxy' } })).toThrow(/прокси/);
    expect(() => voice.update({ network_scope: 'weird' as never })).toThrow(/маршрут/);
    expect(() => voice.update({ network_agents: { claude: 'weird' as never } })).toThrow(/Claude Code/);
    expect(() => voice.update({ network_agents: { unknown: 'direct' } as never })).toThrow(/неизвестный агент/);

    // Migrating legacy openrouter.proxy directly into split mode keeps key and removes openrouter.proxy
    px = await fakeProxy('http');
    fs.writeFileSync(file, JSON.stringify({ openrouter: { key: or.key, proxy: `http://127.0.0.1:${px.port}` } }));
    const split = voice.update({ network_scope: 'split', network_agents: { claude: 'direct', codex: 'direct' } });
    expect(split).toMatchObject({
      network_mode: 'strict-proxy',
      network_scope: 'split',
      network_agents: { claude: 'direct', codex: 'direct', antigravity: 'proxy' },
      proxy: { kind: 'http', host: '127.0.0.1', port: px.port, login: false },
    });
    expect(saved().openrouter).toEqual({ key: or.key });
    expect(saved().network).toEqual({
      mode: 'strict-proxy',
      proxy: `http://127.0.0.1:${px.port}`,
      scope: 'split',
      agents: { claude: 'direct', codex: 'direct', antigravity: 'proxy' },
    });

    // Services can be direct while an agent keeps proxy:
    // check({}) (proxy row) still tests the saved proxy, while check({ engine: 'openrouter' }) (voice key row) goes direct
    voice.update({ network_mode: 'direct' });
    const tunnelsBefore = px.tunnels.length;
    const checked = await voice.check({});
    expect(checked).toMatchObject({ ok: true, proxy: { kind: 'http', port: px.port } });
    expect(px.tunnels.length).toBeGreaterThan(tunnelsBefore);
    const tunnelsAfterProxyCheck = px.tunnels.length;
    const checkedVoice = await voice.check({ engine: 'openrouter' });
    expect(checkedVoice).toMatchObject({ ok: true, proxy: null, key: { ok: true } });
    expect(px.tunnels.length).toBe(tunnelsAfterProxyCheck);

    // Toggling shared → split remembers per-agent selections
    voice.update({ network_scope: 'shared' });
    expect(voice.status().network_scope).toBe('shared');
    expect((saved().network as Record<string, unknown>).scope).toBeUndefined();
    voice.update({ network_scope: 'split' });
    expect(voice.status().network_agents).toEqual({ claude: 'direct', codex: 'direct', antigravity: 'proxy' });

    // Removing proxy resets all agents to direct so no broken reference remains
    const cleared = voice.update({ proxy: null, network_mode: 'direct' });
    expect(cleared).toMatchObject({
      network_mode: 'direct',
      network_scope: 'split',
      network_agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
      proxy: null,
    });
  });

  it('refuses a field of a wrong form in words', () => {
    expect(() => voice.update({ key: 'short' })).toThrow(/скопируй его целиком/);
    expect(() => voice.update({ key: 'sk-or-v1 with spaces inside' })).toThrow(/без пробелов/);
    expect(() => voice.update({ proxy: 'nonsense' })).toThrow(/прокси: строка не похожа на прокси/);
    expect(() => voice.update({ model: 'bad model' })).toThrow(/имя модели OpenRouter/);
    expect(() => voice.update({ proxy: '1.2.3.4:80', proxy_kind: 'ftp' as never })).toThrow(/вид прокси/);
  });

  it('a proxy line without its kind: the kind the check found is kept', () => {
    voice.update({ proxy: '1.2.3.4:8080:user:pass', proxy_kind: 'http' });
    expect((saved().network as { proxy: string }).proxy).toBe(sampleLoginUrl('http://1.2.3.4:8080', 'user', 'pass'));
    voice.update({ proxy: '1.2.3.4:8080' });
    expect((saved().network as { proxy: string }).proxy).toBe('proxy://1.2.3.4:8080');
    expect(voice.status().proxy).toEqual({ kind: null, host: '1.2.3.4', port: 8080, login: false });
  });

  it('check: directly, the key taken or not, the latency', async () => {
    const r = await voice.check({ proxy: null, key: or.key });
    expect(r).toMatchObject({ proxy: null, ok: true, key: { ok: true } });
    expect(r.latency_ms).toBeGreaterThanOrEqual(0);
    expect((await voice.check({ proxy: null, key: 'sk-or-v1-ffffffffffffffff' })).key).toEqual({ ok: false, error: expect.stringMatching(/не принял ключ/) });
    expect((await voice.check({ proxy: null })).key).toBeUndefined();
  });

  it('check: a pasted line without its kind — each kind is tried, the one that answered comes back', async () => {
    px = await fakeProxy('socks5', { user: 'u', pass: 'p' });
    const r = await voice.check({ proxy: `127.0.0.1:${px.port}:u:p` });
    expect(r).toMatchObject({ ok: true, proxy: { kind: 'socks5', host: '127.0.0.1', port: px.port, login: true } });
    // a login the proxy refuses: its own words, not «another kind»
    const bad = await voice.check({ proxy: `127.0.0.1:${px.port}:u:wrong` });
    expect(bad).toMatchObject({ ok: false, latency_ms: null, error: expect.stringMatching(/не принял логин и пароль/) });
  });

  it('check: a proxy that is down says so; the key is then not known', async () => {
    voice.update({ key: or.key });
    const r = await voice.check({ proxy: 'http://127.0.0.1:1' });
    expect(r).toMatchObject({ ok: false, key: { ok: null }, error: expect.stringMatching(/прокси/) });
  });

  it('transcribe: the recording goes to OpenRouter as base64 with its format and the model; the words come back trimmed', async () => {
    voice.update({ key: or.key });
    const audio = Buffer.from('RIFF-fake-wav');
    expect(await voice.transcribe(audio, 'audio/wav')).toEqual({ text: 'привет, мир' });
    const sent = or.sent.find((s) => s.path === '/api/v1/audio/transcriptions')!;
    expect(sent.auth).toBe(`Bearer ${or.key}`);
    expect(sent.body).toEqual({ model: 'openai/gpt-4o-mini-transcribe', input_audio: { data: audio.toString('base64'), format: 'wav' } });
  });

  it('transcribe through a kept proxy without its kind: found first by a small request, the recording goes once, the kind is written', async () => {
    px = await fakeProxy('socks4');
    voice.update({ key: or.key, proxy: `127.0.0.1:${px.port}` });
    expect(await voice.transcribe(Buffer.from('x'), 'audio/webm;codecs=opus')).toEqual({ text: 'привет, мир' });
    expect(or.sent.filter((s) => s.path === '/api/v1/audio/transcriptions')).toHaveLength(1);
    expect((saved().network as { proxy: string }).proxy).toBe(`socks4://127.0.0.1:${px.port}`);
    expect(logs.join('\n')).toMatch(/оказался SOCKS4/);
  });

  it('transcribe refusals say what to do', async () => {
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/вставь ключ OpenRouter/) });
    voice.update({ key: or.key });
    await expect(voice.transcribe(Buffer.from('x'), 'video/mp4')).rejects.toMatchObject({ status: 415 });
    await expect(voice.transcribe(Buffer.alloc(0), 'audio/wav')).rejects.toMatchObject({ status: 400 });
    or.transcribe = { status: 402, body: { error: { message: 'Insufficient credits', code: 402 } } };
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toThrow(/пополни баланс/);
    or.transcribe = { status: 400, body: { error: { message: 'Unsupported audio format', code: 400 } } };
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toThrow(/OpenRouter отказал \(400\): Unsupported audio format/);
    or.transcribe = { status: 200, body: { usage: {} } };
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toThrow(/без текста/);
    voice.update({ key: 'sk-or-v1-ffffffffffffffff' });
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toThrow(/не принял ключ/);
    voice.update({ key: or.key, proxy: 'http://127.0.0.1:1' });
    await expect(voice.transcribe(Buffer.from('x'), 'audio/wav')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/проверь прокси/) });
  });

  it('transcribe with an id (T-166): the same id joins the recognition going or gets its words kept; a refusal is not kept', async () => {
    let t = 1_000_000;
    voice = new VoiceService({ settingsFile: file, log: (l) => void logs.push(l), base: or.base, now: () => t });
    voice.update({ key: or.key });
    const heard = () => or.sent.filter((s) => s.path === '/api/v1/audio/transcriptions').length;
    const wav = Buffer.from('RIFF-fake-wav');
    // the page asked again while the first ask still went: one recognition, both get its words
    const first = voice.transcribe(wav, 'audio/wav', 'rec-00000001');
    const again = voice.transcribe(wav, 'audio/wav', 'rec-00000001');
    expect(await Promise.all([first, again])).toEqual([{ text: 'привет, мир' }, { text: 'привет, мир' }]);
    expect(heard()).toBe(1);
    // asked after the answer was lost: from memory, OpenRouter is not asked
    or.transcribe = { status: 200, body: { text: 'другие слова' } };
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-00000001')).toEqual({ text: 'привет, мир' });
    expect(heard()).toBe(1);
    // another recording, or none named: heard anew each time
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-00000002')).toEqual({ text: 'другие слова' });
    expect(await voice.transcribe(wav, 'audio/wav')).toEqual({ text: 'другие слова' });
    expect(await voice.transcribe(wav, 'audio/wav')).toEqual({ text: 'другие слова' });
    expect(heard()).toBe(4);
    // a refusal is not kept: «Повторить» with the same id asks OpenRouter again
    or.transcribe = { status: 503, body: { error: { message: 'busy', code: 503 } } };
    await expect(voice.transcribe(wav, 'audio/wav', 'rec-00000003')).rejects.toMatchObject({ status: 502 });
    or.transcribe = { status: 200, body: { text: 'со второго раза' } };
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-00000003')).toEqual({ text: 'со второго раза' });
    expect(heard()).toBe(6);
    // the words go after VOICE_KEEP_MS
    t += VOICE_KEEP_MS - 1;
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-00000001')).toEqual({ text: 'привет, мир' });
    t += 1;
    expect(await voice.transcribe(wav, 'audio/wav', 'rec-00000001')).toEqual({ text: 'со второго раза' });
    expect(heard()).toBe(7);
  });

  it('transcribe with an id: at most VOICE_KEEP_MAX recordings are kept, the oldest go first', async () => {
    voice.update({ key: or.key });
    const heard = () => or.sent.filter((s) => s.path === '/api/v1/audio/transcriptions').length;
    for (let i = 0; i <= VOICE_KEEP_MAX; i++) await voice.transcribe(Buffer.from('x'), 'audio/wav', `rec-${String(i).padStart(8, '0')}`);
    expect(heard()).toBe(VOICE_KEEP_MAX + 1);
    await voice.transcribe(Buffer.from('x'), 'audio/wav', `rec-${String(VOICE_KEEP_MAX).padStart(8, '0')}`);
    expect(heard()).toBe(VOICE_KEEP_MAX + 1);
    await voice.transcribe(Buffer.from('x'), 'audio/wav', 'rec-00000000');
    expect(heard()).toBe(VOICE_KEEP_MAX + 2);
  });

  it('models: OpenRouter’s list of speech to text, kept; the default is the first preferred one listed; a model off the list is refused', async () => {
    const r = await voice.models();
    expect(r.models.map((m) => m.id)).toEqual(['openai/whisper-large-v3-turbo', 'openai/gpt-4o-mini-transcribe']);
    expect(or.sent.filter((s) => s.path.startsWith('/api/v1/models'))[0].path).toBe('/api/v1/models?output_modalities=transcription');
    await voice.models();
    expect(or.sent.filter((s) => s.path.startsWith('/api/v1/models'))).toHaveLength(1);
    expect(voice.status().default_model).toBe('openai/gpt-4o-mini-transcribe');
    expect(() => voice.update({ model: 'openai/whisper-1' })).toThrow(/нет в списке OpenRouter/);
  });

  it('models: OpenRouter not reached — the error in words, an empty list', async () => {
    voice.update({ proxy: 'http://127.0.0.1:1' });
    const r = await voice.models();
    expect(r).toEqual({ models: [], error: expect.stringMatching(/список моделей OpenRouter не прочитан: прокси/) });
  });

  it('words and forms', () => {
    expect(maskKey('sk-or-v1-0123456789abcdef')).toBe('sk-or-v1-…cdef');
    expect(maskKey('abcdefghijklmnopqrstuvwxyz')).toBe('abc…wxyz');
    expect(audioFormat('audio/webm;codecs=opus')).toBe('webm');
    expect(audioFormat('audio/mp4')).toBe('m4a');
    expect(audioFormat('text/plain')).toBeNull();
    expect(refusalWords(429, '', 'm')).toMatch(/подождать/);
    expect(refusalWords(503, 'down', 'm')).toBe('OpenRouter не справился (503): down → повтори позже');
  });

  it('persists voice hotkey presets, custom combos and explicit off; rejects conflicts and tolerates broken file values', () => {
    expect(voice.status().hotkey).toBe(DEFAULT_VOICE_HOTKEY);
    // Custom non-conflicting combo persists under voice.hotkey
    expect(voice.update({ hotkey: 'Ctrl+Shift+Space' }).hotkey).toBe('Ctrl+Shift+Space');
    expect((saved().voice as Record<string, unknown>).hotkey).toBe('Ctrl+Shift+Space');
    // Explicit disable persists as 'off' and reads back as null
    expect(voice.update({ hotkey: null }).hotkey).toBeNull();
    expect((saved().voice as Record<string, unknown>).hotkey).toBe('off');
    // Restoring default cleans voice.hotkey out of settings.json
    expect(voice.update({ hotkey: DEFAULT_VOICE_HOTKEY }).hotkey).toBe(DEFAULT_VOICE_HOTKEY);
    expect(saved().voice).toBeUndefined();
    // Conflicting and invalid shortcuts fail with 400 without touching disk
    const before = saved();
    expect(() => voice.update({ hotkey: 'Ctrl+KeyQ' })).toThrow(/QED/);
    expect(() => voice.update({ hotkey: 'Ctrl+KeyA' })).toThrow(/редактированием/);
    expect(() => voice.update({ hotkey: 'Ctrl+KeyD' })).toThrow(/браузером/);
    expect(() => voice.update({ hotkey: 'KeyQ' })).toThrow(/сочетание/);
    expect(saved()).toEqual(before);
    // Hand-edited broken value on disk falls back safely to default
    fs.writeFileSync(file, JSON.stringify({ voice: { hotkey: 'Ctrl+KeyA' } }));
    expect(voice.status().hotkey).toBe(DEFAULT_VOICE_HOTKEY);
  });
});

describe('the voice routes over HTTP', () => {
  let dir: string;
  let or: FakeOpenRouter;
  let server: http.Server;
  let base: string;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-http-'));
    const settingsFile = path.join(dir, 'settings.json');
    or = await fakeOpenRouter();
    const log = () => {};
    const app = new App({ port: 0, recentFile: path.join(dir, 'recent.json'), settingsFile, mergeRetryMs: 0, log, watch: false, voice: new VoiceService({ settingsFile, log, base: or.base, codexFile: path.join(dir, 'no-codex', 'auth.json') }) });
    server = http.createServer(createRequestHandler(app, { staticDir: null, log }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await or.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('PATCH the key, then POST a recording as it is → its words', async () => {
    const patch = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: or.key }) });
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as { key: string }).key).toBe('sk-or-v1-…cdef');
    const wav = new Uint8Array([82, 73, 70, 70, 1, 2, 3]);
    const res = await fetch(`${base}${ROUTES.voiceTranscribe}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'привет, мир' });
    expect((or.sent.at(-1)!.body as { input_audio: { data: string } }).input_audio.data).toBe(Buffer.from(wav).toString('base64'));
  });

  it('POST a recording with an id twice → one recognition; an id of a wrong form → 400', async () => {
    await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: or.key }) });
    const post = (id: string) => fetch(`${base}${ROUTES.voiceTranscribe}?id=${encodeURIComponent(id)}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array([82, 73, 70, 70]) });
    const heard = () => or.sent.filter((s) => s.path === '/api/v1/audio/transcriptions').length;
    const a = await post('3f2a8c1e-0b4d-4e5f-9a6b-7c8d9e0f1a2b');
    const b = await post('3f2a8c1e-0b4d-4e5f-9a6b-7c8d9e0f1a2b');
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([await a.json(), await b.json()]).toEqual([{ text: 'привет, мир' }, { text: 'привет, мир' }]);
    expect(heard()).toBe(1);
    const bad = await post('a/b');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/id записи/);
    expect(heard()).toBe(1);
  });

  it('a refusal is JSON with the words; an unknown route 404', async () => {
    const res = await fetch(`${base}${ROUTES.voiceTranscribe}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array([1]) });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/вставь ключ OpenRouter/);
    expect((await fetch(`${base}${ROUTES.voice}/nope`)).status).toBe(404);
    expect((await fetch(`${base}${ROUTES.voiceCheck}`)).status).toBe(405);
  });

  it('PATCH /api/voice saves and disables hotkey and rejects conflicts with 400', async () => {
    const initial = (await (await fetch(`${base}${ROUTES.voice}`)).json()) as { hotkey: string | null };
    expect(initial.hotkey).toBe(DEFAULT_VOICE_HOTKEY);
    const set = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hotkey: 'Alt+KeyS' }) });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { hotkey: string | null }).hotkey).toBe('Alt+KeyS');
    const off = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hotkey: null }) });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { hotkey: string | null }).hotkey).toBeNull();
    const bad = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hotkey: 'Ctrl+KeyD' }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/браузером/);
  });
});
