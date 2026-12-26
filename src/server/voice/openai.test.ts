import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { VoiceService } from './service.js';
import { fakeProxy } from './fakes-testkit.js';

describe('OpenAI-compatible speech input', () => {
  let home: string;
  let voice: VoiceService;
  let url: string;
  let server: http.Server;
  let status: number;
  let answer: unknown;
  const logs: string[] = [];
  const calls: { auth?: string; type?: string; path?: string; body: Buffer }[] = [];
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-speech-'));
    voice = new VoiceService({ settingsFile: path.join(home, 'settings.json'), log: (msg) => logs.push(msg), codexFile: path.join(home, 'auth.json') });
    status = 200;
    answer = { text: ' привет ' };
    logs.length = calls.length = 0;
    server = http.createServer((req, res) => {
      const body: Buffer[] = [];
      req.on('data', (b) => body.push(b));
      req.on('end', () => {
        calls.push({ auth: req.headers.authorization, path: req.url, type: req.headers['content-type'], body: Buffer.concat(body) });
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/audio/transcriptions`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('sends one multipart recording for concurrent calls, keeps credentials separate and checks with silence', async () => {
    const key = 'secret-speech-key';
    const proxy = await fakeProxy('http');
    try {
      const saved = voice.update({ engine: 'openai', key: 'secret-openrouter-key', openai: { url, model: 'whisper-large-v3-turbo', key },
        proxy: `http://127.0.0.1:${proxy.port}`, network_mode: 'strict-proxy' });
      expect(saved.openai).toEqual({ url, model: 'whisper-large-v3-turbo', has_key: true });
      const audio = Buffer.from([82, 73, 70, 70, 0, 255, 254]);
      const send = () => voice.transcribe(audio, 'audio/wav', 'same-recording');
      expect(await Promise.all([send(), send()])).toEqual([{ text: 'привет' }, { text: 'привет' }]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ auth: `Bearer ${key}`, path: '/v1/audio/transcriptions', type: expect.stringMatching(/^multipart\/form-data; boundary=/) });
      expect(calls[0].body.toString()).toContain('name="model"\r\n\r\nwhisper-large-v3-turbo\r\n');
      expect(calls[0].body.toString()).toContain('name="file"; filename="voice.wav"\r\nContent-Type: audio/wav');
      expect(calls[0].body.includes(audio)).toBe(true);
      voice.update({ engine: 'openrouter' });
      expect(await voice.check({ engine: 'openai' })).toMatchObject({ ok: true, proxy: { port: proxy.port } });
      expect(proxy.tunnels).toHaveLength(2);
      expect(calls[1].body.includes(Buffer.from('RIFF'))).toBe(true);
      expect(JSON.stringify([voice.status(), logs])).not.toContain(key);
      voice.update({ engine: 'openai', openai: { model: 'whisper-1' } });
      expect(voice.status().openai?.has_key).toBe(true);
      voice.update({ openai: { url: url + '/new' } });
      expect(voice.status().openai?.has_key).toBe(false);
      await voice.transcribe(audio, 'audio/webm');
      expect(calls[2].auth).toBeUndefined();
      expect(calls[2].path).toBe('/v1/audio/transcriptions/new');
    } finally {
      await proxy.close();
    }
  });

  it('never sends to a default cloud URL and accepts a local service without a key', async () => {
    voice.update({ engine: 'openai' });
    const send = () => voice.transcribe(Buffer.from('a'), 'audio/wav');
    await expect(send()).rejects.toMatchObject({ status: 409 });
    voice.update({ openai: { url } });
    await expect(voice.transcribe(Buffer.alloc(0), 'audio/wav')).rejects.toMatchObject({ status: 400 });
    await expect(voice.transcribe(Buffer.from('a'), 'audio/bad')).rejects.toMatchObject({ status: 415 });
    await expect(send()).resolves.toEqual({ text: 'привет' });
    expect(calls).toHaveLength(1);
    expect(calls[0].auth).toBeUndefined();
    expect(calls[0].body.toString()).toContain('name="model"\r\n\r\nwhisper-1');
    voice.update({ proxy: 'http://127.0.0.1:1' });
    await expect(send()).rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
  });

  it('reports the actual fallback route and keeps loopback speech away from a remote proxy', async () => {
    voice.update({ engine: 'openai', openai: { url }, network_mode: 'strict-proxy', proxy: 'http://proxy.example.invalid:9999' });
    expect(await voice.check({ engine: 'openai' })).toMatchObject({ ok: false, error: expect.stringMatching(/локальный адрес/) });
    expect(calls).toHaveLength(0);
    voice.update({ network_mode: 'prefer-proxy' });
    expect(await voice.check({ engine: 'openai' })).toMatchObject({ ok: true, proxy: null });
    voice.update({ proxy: 'http://127.0.0.1:1' });
    expect(await voice.check({ engine: 'openai' })).toMatchObject({ ok: true, proxy: null });
    expect(calls).toHaveLength(2);
  });

  it('rejects malformed or unsafe settings atomically, and hides secrets even on upstream errors', async () => {
    for (const bad of ['', 'http://example.org/stt', sampleLoginUrl('https://host.test/', 'a', 'b'), 'file:///path', 'https://host.test/?key=secret', 'https://host.test/#fragment']) {
      expect(() => voice.update({ engine: 'openai', openai: { url: bad } })).toThrow(/адрес/);
    }
    expect(() => voice.update({ openai: { url, model: 'bad\r\nheader' } })).toThrow(/модел/);
    expect(() => voice.update({ openai: { url, key: 'bad\r\nheader' } })).toThrow(/ключ/);
    expect(voice.status().engine).toBe('openrouter');
    voice.update({ engine: 'openai', openai: { url, key: 'private-key' } });
    for (status of [401, 403, 429, 503, 200]) {
      answer = { error: { message: 'private-key' } };
      const r = await voice.check({ engine: 'openai' });
      expect(r.ok).toBe(false);
      expect(JSON.stringify([r, voice.status(), logs])).not.toContain('private-key');
    }
    voice.update({ openai: { key: null } });
    expect(voice.status().openai?.has_key).toBe(false);
  });
});
