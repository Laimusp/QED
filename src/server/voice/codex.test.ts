/**
 * The `codex` engine of the voice input (T-169): Codex's login read as codex-asr reads it, the recording as multipart to
 * ChatGPT's dictation (a local fake, `_fakes.test.ts`), a refused or lapsing token renewed by Codex, the refusals in words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ROUTES } from '../../shared/api.js';
import { App } from '../app.js';
import { createRequestHandler } from '../http.js';
import {
  authOfToken,
  CODEX_AUDIO,
  CODEX_TRIES,
  codexAuthFile,
  codexHedgeMs,
  codexLoginRefused,
  codexMessage,
  codexRefusalWords,
  codexTimingWords,
  codexTranscribe,
  codexUserAgent,
  codexWarm,
  CodexReachError,
  jwtClaims,
  multipartFile,
  readCodexAuth,
  silenceWav,
  type CodexAnswer,
} from './codex.js';
import { VoiceRefusal, VoiceService } from './service.js';
import { fakeProxy, fakeChatgpt, fakeOpenRouter, type FakeChatgpt, type FakeOpenRouter } from './fakes-testkit.js';

/** A token as ChatGPT's: `header.<claims>.sig`; `exp` — seconds from now (null — none). */
function jwt(name: string, expIn: number | null = 3600, claims: Record<string, unknown> = {}): string {
  const payload: Record<string, unknown> = {
    'https://api.openai.com/auth': { chatgpt_account_id: `acct-of-${name}`, chatgpt_plan_type: 'plus' },
    'https://api.openai.com/profile': { email: `${name}@example.com` },
    ...claims,
  };
  if (expIn !== null) payload.exp = Math.floor(Date.now() / 1000) + expIn;
  return `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig-${name}`;
}

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 1)]);

describe('Codex login as codex-asr reads it', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-auth-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (v: unknown) => {
    const f = path.join(dir, 'auth.json');
    fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v));
    return f;
  };

  it('a ChatGPT login: the token, the account of auth.json first, the plan and e-mail of the token', () => {
    const token = jwt('a');
    const l = readCodexAuth(write({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: token, account_id: 'acct-file', refresh_token: 'r', id_token: 'i' } }));
    expect(l).toMatchObject({ login: 'ready', token, accountId: 'acct-file', plan: 'plus', email: 'a@example.com' });
    expect(l.login === 'ready' && l.expiresAt! > Date.now()).toBe(true);
    // no account in the file — the token's claim
    expect(readCodexAuth(write({ tokens: { access_token: token } }))).toMatchObject({ login: 'ready', accountId: 'acct-of-a' });
    expect(readCodexAuth(write({ authMode: 'chatgpt_auth_tokens', tokens: { access_token: token } }))).toMatchObject({ login: 'ready' });
  });

  it('no dictation without a ChatGPT login: an API key, no token, no file, a broken file', () => {
    expect(readCodexAuth(write({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' }))).toEqual({ login: 'api-key' });
    expect(readCodexAuth(write({ OPENAI_API_KEY: 'sk-x', tokens: null }))).toEqual({ login: 'api-key' });
    expect(readCodexAuth(write({ auth_mode: 'chatgpt', tokens: { access_token: '  ' } }))).toEqual({ login: 'none' });
    expect(readCodexAuth(write('{ not json'))).toEqual({ login: 'none' });
    expect(readCodexAuth(write('[]'))).toEqual({ login: 'none' });
    expect(readCodexAuth(path.join(dir, 'nope', 'auth.json'))).toEqual({ login: 'none' });
  });

  it('where the login lives, the headers and the body of codex-asr', () => {
    expect(codexAuthFile({ CODEX_HOME: path.join(dir, 'ch') }, '/home/dev')).toBe(path.join(dir, 'ch', 'auth.json'));
    expect(codexAuthFile({ CODEX_HOME: ' ' }, path.join(dir, 'h'))).toBe(path.join(dir, 'h', '.codex', 'auth.json'));
    expect(codexUserAgent('win32', 'x64')).toBe('Codex Desktop/26.429.30905 (windows; x86_64)');
    expect(codexUserAgent('darwin', 'arm64')).toBe('Codex Desktop/26.429.30905 (macos; aarch64)');
    expect(jwtClaims('a.b')).toBeNull();
    expect(jwtClaims(jwt('z'))).toMatchObject({ 'https://api.openai.com/profile': { email: 'z@example.com' } });
    const m = multipartFile(Buffer.from([0, 1, 2]), 'vo"ice.wav', 'audio/wav');
    expect(m.type).toMatch(/^multipart\/form-data; boundary=----qed[0-9a-f]{24}$/);
    expect(m.body.toString('latin1')).toContain('Content-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n\x00\x01\x02\r\n');
    const s = silenceWav();
    expect(s.length).toBe(44 + 4800 * 2);
    expect(s.subarray(0, 4).toString()).toBe('RIFF');
    expect(codexMessage({ detail: 'Unable to determine audio duration' })).toBe('Unable to determine audio duration');
    expect(codexMessage({ error: { message: 'Could not parse' } })).toBe('Could not parse');
    expect(codexMessage(null)).toBe('');
    expect(codexRefusalWords(400, 'Unable to determine audio duration')).toBe('ChatGPT не разобрал звук записи → запиши ещё раз');
    expect(codexRefusalWords(503, 'down')).toBe('ChatGPT не справился (503): down → повтори позже');
  });

  it('a 403 without ChatGPT\'s JSON is the way, not the login (T-195)', () => {
    expect(codexLoginRefused({ status: 401, json: null })).toBe(true);
    expect(codexLoginRefused({ status: 403, json: { detail: 'Forbidden' } })).toBe(true);
    expect(codexLoginRefused({ status: 403, json: null })).toBe(false);
    expect(codexLoginRefused({ status: 400, json: { detail: 'x' } })).toBe(false);
    expect(codexRefusalWords(403, '', null)).toBe('chatgpt.com не пустил запрос: ответ 403 не от ChatGPT, а от защиты сайта → проверь VPN или прокси до chatgpt.com');
    expect(codexRefusalWords(403, '', { detail: 'Forbidden' })).toBe('ChatGPT не принял вход Codex → войди в Codex заново: Настройки → Второе мнение');
  });

  it('the pause before the next send grows with the body; where the time went, in words', () => {
    expect(codexHedgeMs(100 * 1024)).toBe(4293);
    expect(codexHedgeMs(1024 * 1024)).toBe(7000);
    const a = (over: Partial<CodexAnswer>): CodexAnswer => ({
      status: 200,
      json: null,
      ms: 1240,
      tries: 1,
      sentAt: 0,
      timing: { reused: false, connect: 70, tls: 140, sent: 141, answer: 1240 },
      ...over,
    });
    expect(codexTimingWords(a({}))).toBe('ChatGPT ответил за 1,2 с; соединение 0,1 с, TLS 0,1 с, отправка 0,1 с, ответ 1,2 с');
    expect(codexTimingWords(a({ ms: 5540, tries: 2, sentAt: 4300 }))).toBe(
      'ChatGPT ответил за 5,5 с; запись ушла 2 раза, ответил запрос через 4,3 с; соединение 0,1 с, TLS 0,1 с, отправка 0,1 с, ответ 1,2 с',
    );
    expect(codexTimingWords(a({ tries: 2, timing: { reused: true, connect: null, tls: null, sent: 1, answer: 1240 } }))).toBe(
      'ChatGPT ответил за 1,2 с; запись ушла 2 раза, ответил первый запрос; соединение прежнее, отправка 0,0 с, ответ 1,2 с',
    );
  });
});

describe('a hung way to ChatGPT: the recording goes again (T-195)', () => {
  let gpt: FakeChatgpt;
  const token = jwt('me');
  const auth = authOfToken(token);
  beforeEach(async () => {
    gpt = await fakeChatgpt();
    gpt.tokens.add(token);
  });
  afterEach(() => gpt.close());
  const send = (over: { timeoutMs?: number; hedgeMs?: number } = {}) =>
    codexTranscribe({ auth, audio: WAV, format: CODEX_AUDIO.wav, timeoutMs: over.timeoutMs ?? 20_000, url: gpt.url, hedgeMs: over.hedgeMs ?? 100 });

  it('no answer within the pause: the next send over a new connection brings the words', async () => {
    gpt.hang = 1;
    const a = await send();
    expect(a).toMatchObject({ status: 200, tries: 2, json: { text: ' привет из ChatGPT ' } });
    expect(a.sentAt).toBeGreaterThanOrEqual(90);
    expect(a.ms).toBeGreaterThanOrEqual(a.sentAt);
    expect(a.timing.reused).toBe(false);
    expect(a.timing.connect).toEqual(expect.any(Number));
    expect(gpt.sent).toHaveLength(2);
  });

  it('a broken connection is replaced at once, not after the pause', async () => {
    gpt.drop = 1;
    const a = await send({ hedgeMs: 30_000 });
    expect(a).toMatchObject({ status: 200, tries: 2 });
    expect(a.sentAt).toBeLessThan(10_000);
    expect(gpt.sent).toHaveLength(2);
  });

  it('a refusal ends it at once: the hung send is dropped, not waited for', async () => {
    gpt.hang = 1;
    gpt.answer = { status: 429, body: { detail: 'Too many requests' } };
    const a = await send({ timeoutMs: 20_000 });
    expect(a).toMatchObject({ status: 429, tries: 2, json: { detail: 'Too many requests' } });
    expect(a.ms).toBeLessThan(10_000);
  });

  it('every send hung: no answer by the deadline, CODEX_TRIES sends', async () => {
    gpt.hang = 10;
    const e = await send({ timeoutMs: 1500 }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(CodexReachError);
    expect((e as Error).message).toBe('ChatGPT не ответил за 2 с');
    expect(gpt.sent).toHaveLength(CODEX_TRIES);
  });

  it('the warm-up at the press opens the connection the recording then goes by', async () => {
    expect(await codexWarm({ url: gpt.url })).toBe(true);
    expect(gpt.warmed).toBe(1);
    const a = await send();
    expect(a).toMatchObject({ status: 200, tries: 1, timing: { reused: true, connect: null, tls: null } });
    // no way: false, never thrown
    const port = new URL(gpt.url).port;
    await gpt.close();
    expect(await codexWarm({ url: `http://127.0.0.1:${port}/backend-api/transcribe` })).toBe(false);
    gpt = await fakeChatgpt(); // afterEach closes it
  });

  it('every send broken: why, in words, after CODEX_TRIES sends', async () => {
    gpt.drop = 10;
    const e = await send({ hedgeMs: 30_000 }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(CodexReachError);
    expect((e as Error).message).toBe('ChatGPT оборвал соединение (ECONNRESET)');
    expect(gpt.sent).toHaveLength(CODEX_TRIES);
  });
});

describe('the voice input through Codex', () => {
  let dir: string;
  let file: string;
  let authFile: string;
  let gpt: FakeChatgpt;
  let logs: string[];
  let renews: number;
  /** what the next renewal gives (null — Codex could not) */
  let renewTo: string | null;
  let voice: VoiceService;
  const login = (token: string, extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(authFile, JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: token, account_id: 'acct-1', refresh_token: 'r' }, ...extra }));
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-codex-'));
    file = path.join(dir, 'settings.json');
    authFile = path.join(dir, 'codex', 'auth.json');
    fs.mkdirSync(path.dirname(authFile));
    fs.writeFileSync(file, JSON.stringify({ chat_effort: 'high' }));
    gpt = await fakeChatgpt();
    logs = [];
    renews = 0;
    renewTo = null;
    voice = new VoiceService({
      settingsFile: file,
      log: (l) => void logs.push(l),
      codexFile: authFile,
      codexUrl: gpt.url,
      codexRenew: async () => {
        renews++;
        await new Promise((r) => setTimeout(r, 20));
        // Codex writes the renewed login into auth.json itself
        if (renewTo) login(renewTo);
        return renewTo;
      },
    });
  });
  afterEach(async () => {
    await gpt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  const useCodex = () => voice.update({ engine: 'codex' });

  it('the engine is a setting: written only when not OpenRouter; the board sees the login, never the token', () => {
    const t = jwt('me');
    login(t);
    expect(voice.status()).toMatchObject({ engine: 'openrouter', codex: { login: 'ready', plan: 'plus', email: 'me@example.com' } });
    expect(JSON.stringify(voice.status())).not.toContain(t);
    expect(useCodex()).toMatchObject({ engine: 'codex' });
    expect(saved()).toEqual({ chat_effort: 'high', voice: { engine: 'codex' } });
    expect(logs).toContain('голосовой ввод: распознаёт ChatGPT через Codex (экспериментально)');
    voice.update({ engine: 'openrouter' });
    expect(saved()).toEqual({ chat_effort: 'high' });
    expect(() => voice.update({ engine: 'whisper' as never })).toThrow(/нужно одно из: openrouter, codex/);
  });

  it('strict proxy covers the recording and check and suppresses direct warmup and login refresh', async () => {
    const token = jwt('routed');
    login(token);
    gpt.tokens.add(token);
    const proxy = await fakeProxy('http');
    try {
      voice.update({ engine: 'codex', network_mode: 'strict-proxy', proxy: `http://127.0.0.1:${proxy.port}` });
      expect(await voice.warm()).toBe(false);
      expect(gpt.warmed).toBe(0);
      expect(await voice.check({ engine: 'codex' })).toMatchObject({ ok: true, proxy: { port: proxy.port } });
      await expect(voice.transcribe(WAV, 'audio/wav')).resolves.toEqual({ text: 'привет из ChatGPT' });
      expect(proxy.tunnels).toHaveLength(2);
      voice.update({ proxy: 'http://127.0.0.1:1' });
      await expect(voice.transcribe(WAV, 'audio/wav')).rejects.toMatchObject({ status: 502 });
      expect(gpt.sent).toHaveLength(2);
      expect(renews).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it('a recording goes to ChatGPT as codex-asr sends it — no OpenRouter key needed; the words come back trimmed', async () => {
    const t = jwt('me');
    login(t);
    gpt.tokens.add(t);
    useCodex();
    expect(await voice.transcribe(WAV, 'audio/wav')).toEqual({ text: 'привет из ChatGPT' });
    expect(gpt.sent).toHaveLength(1);
    expect(gpt.sent[0]).toMatchObject({ auth: `Bearer ${t}`, account: 'acct-1', originator: 'Codex Desktop', type: 'audio/wav', filename: 'voice.wav' });
    expect(gpt.sent[0].agent).toMatch(/^Codex Desktop\/\S+ \(\w+; \w+\)$/);
    expect(gpt.sent[0].audio.equals(WAV)).toBe(true);
    await voice.transcribe(Buffer.from([1, 2, 3]), 'audio/webm;codecs=opus');
    expect(gpt.sent[1]).toMatchObject({ type: 'audio/webm', filename: 'voice.webm' });
    expect(renews).toBe(0);
    expect(logs.join('\n')).not.toContain(t);
  });

  it('a token ChatGPT refuses: Codex renews it once, the recording goes again; renewals at once are one', async () => {
    const old = jwt('old');
    login(old);
    const fresh = jwt('fresh');
    gpt.tokens.add(fresh);
    renewTo = fresh;
    useCodex();
    const [a, b] = await Promise.all([voice.transcribe(WAV, 'audio/wav'), voice.transcribe(WAV, 'audio/wav')]);
    expect([a.text, b.text]).toEqual(['привет из ChatGPT', 'привет из ChatGPT']);
    expect(renews).toBe(1);
    expect(gpt.sent.map((s) => s.auth)).toEqual([`Bearer ${old}`, `Bearer ${old}`, `Bearer ${fresh}`, `Bearer ${fresh}`]);
    expect(logs).toContain('голосовой ввод: вход Codex обновлён, запись отправлена ещё раз');
    // the renewed login is read from auth.json next time: no renewal
    await voice.transcribe(WAV, 'audio/wav');
    expect(renews).toBe(1);
  });

  it('a token about to lapse is renewed before the recording goes: it is sent once', async () => {
    login(jwt('lapsing', 30));
    const fresh = jwt('fresh2');
    gpt.tokens.add(fresh);
    renewTo = fresh;
    useCodex();
    expect(await voice.transcribe(WAV, 'audio/wav')).toEqual({ text: 'привет из ChatGPT' });
    expect(renews).toBe(1);
    expect(gpt.sent.map((s) => s.auth)).toEqual([`Bearer ${fresh}`]);
  });

  it('Codex cannot renew: the refused token says to log in again — one renewal asked, not two', async () => {
    login(jwt('dead', -10));
    useCodex();
    const e = await voice.transcribe(WAV, 'audio/wav').catch((x: VoiceRefusal) => x);
    expect(e).toBeInstanceOf(VoiceRefusal);
    expect((e as VoiceRefusal).status).toBe(409);
    expect((e as VoiceRefusal).message).toBe('ChatGPT не принял вход Codex → войди в Codex заново: Настройки → Второе мнение');
    expect(renews).toBe(1);
    expect(gpt.sent).toHaveLength(1);
  });

  it('no login or a login by API key: a refusal that points to the settings, nothing is sent', async () => {
    useCodex();
    const none = await voice.transcribe(WAV, 'audio/wav').catch((x: VoiceRefusal) => x);
    expect([(none as VoiceRefusal).status, (none as VoiceRefusal).message]).toEqual([409, 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Второе мнение']);
    fs.writeFileSync(authFile, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-1' }));
    const key = await voice.transcribe(WAV, 'audio/wav').catch((x: VoiceRefusal) => x);
    expect((key as VoiceRefusal).message).toMatch(/^Codex вошёл по ключу API, а распознаванию нужен вход ChatGPT → /);
    expect(gpt.sent).toHaveLength(0);
    expect(voice.status().codex).toEqual({ login: 'api-key', plan: '', email: '' });
  });

  it('refusals of ChatGPT and of the form say what to do', async () => {
    const t = jwt('me');
    login(t);
    gpt.tokens.add(t);
    useCodex();
    const fail = (audio: Buffer, type?: string) => voice.transcribe(audio, type).then(() => null, (x: VoiceRefusal) => [x.status, x.message]);
    expect(await fail(WAV, 'audio/aac')).toEqual([415, 'запись вида audio/aac ChatGPT не примет → нужен звук wav, webm, ogg, mp4 или mp3']);
    expect(await fail(Buffer.alloc(0), 'audio/wav')).toEqual([400, 'запись пустая → скажи что-нибудь']);
    gpt.answer = { status: 400, body: { detail: 'Unable to determine audio duration' } };
    expect(await fail(WAV, 'audio/wav')).toEqual([400, 'ChatGPT не разобрал звук записи → запиши ещё раз']);
    gpt.answer = { status: 429, body: { detail: 'Too many requests' } };
    expect(await fail(WAV, 'audio/wav')).toEqual([400, 'ChatGPT просит подождать → повтори через минуту']);
    gpt.answer = { status: 500, body: { detail: 'Error in ASR API' } };
    expect(await fail(WAV, 'audio/wav')).toEqual([502, 'ChatGPT не справился (500): Error in ASR API → повтори позже']);
    gpt.answer = { status: 200, body: { asset_pointer: 'x' } };
    expect(await fail(WAV, 'audio/wav')).toEqual([502, 'ChatGPT ответил без текста → повтори запись']);
    expect(renews).toBe(0);
  });

  it('a hung send: the words come from the next one, the log says where the time went', async () => {
    const t = jwt('me');
    login(t);
    gpt.tokens.add(t);
    useCodex();
    const quick = new VoiceService({ settingsFile: file, log: (l) => void logs.push(l), codexFile: authFile, codexUrl: gpt.url, codexHedgeMs: 100 });
    gpt.hang = 1;
    expect(await quick.transcribe(WAV, 'audio/wav')).toEqual({ text: 'привет из ChatGPT' });
    expect(gpt.sent).toHaveLength(2);
    expect(logs.filter((l) => l.includes('ответил за'))).toEqual([
      expect.stringMatching(
        /^голосовой ввод: ChatGPT ответил за \d+,\d с; запись ушла 2 раза, ответил запрос через \d+,\d с; соединение \d+,\d с, отправка \d+,\d с, ответ \d+,\d с \(целиком, .+\)$/,
      ),
    ]);
    // a quick one on the first send leaves no line
    await quick.transcribe(WAV, 'audio/wav');
    expect(logs.filter((l) => l.includes('ответил за'))).toHaveLength(1);
  });

  it('a 403 of the site\'s guard, not of ChatGPT: no renewal of the login, the words name the way, «Повторить» stays', async () => {
    const t = jwt('me');
    login(t);
    gpt.tokens.add(t);
    useCodex();
    gpt.answer = { status: 403, body: '<html><title>Just a moment...</title></html>', html: true };
    const e = await voice.transcribe(WAV, 'audio/wav').catch((x: VoiceRefusal) => x);
    expect([(e as VoiceRefusal).status, (e as VoiceRefusal).message]).toEqual([
      502,
      'chatgpt.com не пустил запрос: ответ 403 не от ChatGPT, а от защиты сайта → проверь VPN или прокси до chatgpt.com',
    ]);
    expect(renews).toBe(0);
    expect(gpt.sent).toHaveLength(1);
    expect(await voice.check({ engine: 'codex' })).toMatchObject({ ok: false, error: expect.stringMatching(/^chatgpt\.com не пустил запрос/) });
    expect(renews).toBe(0);
  });

  it('ChatGPT not reached: a refusal 502 in words', async () => {
    const t = jwt('me');
    login(t);
    useCodex();
    await gpt.close();
    const e = await voice.transcribe(WAV, 'audio/wav').catch((x: VoiceRefusal) => x);
    expect((e as VoiceRefusal).status).toBe(502);
    expect((e as VoiceRefusal).message).toMatch(/^ChatGPT не принимает соединения .*→ проверь, что Codex работает на этом ПК$/);
    gpt = await fakeChatgpt(); // afterEach closes it
  });

  it('check: 0.3 s of silence through the whole way; a refusal comes back as words, never thrown', async () => {
    const t = jwt('me');
    login(t);
    gpt.tokens.add(t);
    gpt.answer = { status: 200, body: { text: '' } };
    // the check is asked by name: the saved engine does not matter
    const ok = await voice.check({ engine: 'codex' });
    expect(ok).toMatchObject({ proxy: null, ok: true });
    expect(ok.latency_ms).toEqual(expect.any(Number));
    expect(gpt.sent[0].audio.length).toBe(silenceWav().length);
    fs.rmSync(authFile);
    expect(await voice.check({ engine: 'codex' })).toEqual({ proxy: null, ok: false, latency_ms: null, error: 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Второе мнение' });
    login(jwt('stranger'));
    expect(await voice.check({ engine: 'codex' })).toMatchObject({ ok: false, error: 'ChatGPT не принял вход Codex → войди в Codex заново: Настройки → Второе мнение' });
    await expect(voice.check({ engine: 'nope' as never })).rejects.toThrow(/нужно одно из/);
  });
});

describe('the voice routes with the codex engine', () => {
  let dir: string;
  let gpt: FakeChatgpt;
  let or: FakeOpenRouter;
  let server: http.Server;
  let base: string;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-voice-codex-http-'));
    const settingsFile = path.join(dir, 'settings.json');
    const codexFile = path.join(dir, 'auth.json');
    const t = jwt('me');
    fs.writeFileSync(codexFile, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: t } }));
    gpt = await fakeChatgpt();
    gpt.tokens.add(t);
    or = await fakeOpenRouter();
    const log = () => {};
    const app = new App({ port: 0, recentFile: path.join(dir, 'recent.json'), settingsFile, mergeRetryMs: 0, log, watch: false, voice: new VoiceService({ settingsFile, log, base: or.base, codexFile, codexUrl: gpt.url }) });
    server = http.createServer(createRequestHandler(app, { staticDir: null, log }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await gpt.close();
    await or.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('PATCH the engine, then POST a recording → the words of ChatGPT; OpenRouter is not asked', async () => {
    const patch = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: 'codex' }) });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({ engine: 'codex', key: null, codex: { login: 'ready', email: 'me@example.com' } });
    const res = await fetch(`${base}${ROUTES.voiceTranscribe}?id=3f2a8c1e-0b4d-4e5f`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(WAV) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'привет из ChatGPT' });
    // the same id again — the words kept, ChatGPT hears the recording once (T-166)
    await fetch(`${base}${ROUTES.voiceTranscribe}?id=3f2a8c1e-0b4d-4e5f`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Uint8Array(WAV) });
    expect(gpt.sent).toHaveLength(1);
    expect(or.sent).toHaveLength(0);
    const bad = await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: 'x' }) });
    expect(bad.status).toBe(400);
  });

  it('GET ?warm=1 at the press: with Codex the way to chatgpt.com is opened, with OpenRouter nothing goes', async () => {
    const warm = () => fetch(`${base}${ROUTES.voice}?warm=1`).then((r) => r.json() as Promise<{ engine: string }>);
    expect(await warm()).toMatchObject({ engine: 'openrouter' });
    await fetch(`${base}${ROUTES.voice}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ engine: 'codex' }) });
    expect(gpt.warmed).toBe(0);
    expect(await warm()).toMatchObject({ engine: 'codex' });
    await vi.waitFor(() => expect(gpt.warmed).toBe(1));
    // a plain GET of the status opens nothing
    await fetch(`${base}${ROUTES.voice}`);
    expect(gpt.warmed).toBe(1);
    expect(gpt.sent).toHaveLength(0);
    expect(or.sent).toHaveLength(0);
  });
});
