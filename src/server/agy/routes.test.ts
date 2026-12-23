/**
 * T-251 through the server: the list of Antigravity's models, its settings, the change of a session's model — the way
 * a board asks them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { ROUTES, type AgyModelsResponse, type CreateSessionResponse, type ProfilesResponse, type Provider, type ServerMessage, type SettingsResponse } from '../../shared/api.js';
import { fileKeyStore } from '../providers/keys.js';
import { ProvidersService } from '../providers/service.js';
import { writeProviders } from '../providers/store.js';
import { startServer, type RunningServer } from '../serve.js';
import { AgyModelsService, parseAgyModelList } from './models.js';

const LIST = parseAgyModelList(fs.readFileSync(path.resolve('fixtures/helpers/agy-models-1.5.14.txt'), 'utf8'));

const OLLAMA: Provider = {
  id: 'fbafe487',
  name: 'Ollama',
  base_url: 'https://ollama.com',
  service: null,
  format: 'anthropic',
  key_hint: 'ol-…1234',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: {},
  models: [
    {
      id: 'deepseek-v4.1-flash:1017',
      name: 'DeepSeek V4.1 Flash',
      context: 1_048_576,
      output: 65_536,
      price: { input: null, output: null, cache_read: null, cache_write: null },
      levels: ['low', 'high', 'max'],
      default_level: 'max',
      sources: {},
      edited: [],
    },
  ],
  missing: [],
  notes: [],
  checked_at: null,
};

async function call<T>(srv: RunningServer, method: string, p: string, body?: unknown): Promise<{ status: number; json: T }> {
  const r = await fetch(`${srv.url}${p}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as T };
}

describe('Antigravity models through the server (T-251)', () => {
  let home: string;
  let srv: RunningServer;
  let reads = 0;
  const logs: string[] = [];

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-models-'));
    const settingsFile = path.join(home, 'settings.json');
    writeProviders(settingsFile, [OLLAMA]);
    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: (l) => void logs.push(l),
      watch: false,
      providers: new ProvidersService({ settingsFile, log: (l) => void logs.push(l), keys: fileKeyStore(path.join(home, 'keys.json')), modelsDev: async () => null }),
      agyModels: new AgyModelsService({
        read: async () => {
          reads++;
          return { list: LIST };
        },
      }),
    });
  });
  afterAll(async () => {
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('GET /api/agy/models: the families with their levels and agy’s default, read once', async () => {
    const r = await call<AgyModelsResponse>(srv, 'GET', ROUTES.agyModels);
    expect(r.status).toBe(200);
    expect(r.json.models[0]).toEqual({ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', group: 'Gemini' });
    expect(r.json.default).toEqual({ model: 'gemini-4-neon', effort: 'high' });
    expect(r.json.problem).toBeUndefined();
    await call(srv, 'GET', ROUTES.agyModels);
    expect(reads).toBe(1);
  });

  it('PATCH /api/settings: the model and the level of new sessions on Antigravity, checked by the list', async () => {
    let r = await call<SettingsResponse>(srv, 'PATCH', ROUTES.settings, { agy_model: 'gemini-4-argon-low' });
    expect(r.status).toBe(200);
    expect(r.json.settings).toMatchObject({ agy_model: 'gemini-4-argon', agy_effort: 'low' });
    r = await call<SettingsResponse>(srv, 'PATCH', ROUTES.settings, { agy_model: 'gemini-3.8-flash', agy_effort: 'xhigh' });
    expect(r.status).toBe(400);
    expect((r.json as unknown as { error: string }).error).toMatch(/у модели Gemini 3.8 Flash нет глубины «очень высокая»/);
    r = await call<SettingsResponse>(srv, 'PATCH', ROUTES.settings, { agy_model: null, agy_effort: null });
    expect(r.json.settings).toMatchObject({ agy_model: null, agy_effort: null });
    expect(logs).toContain('модель Antigravity: gemini-4-argon');
  });

  it('POST /api/sessions/:id/agy: the fields of a session on Antigravity; another agent — 409; none — 404', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-sess-'));
    const started = new Date().toISOString();
    srv.app.sessions.register({ session_id: 'agy-1', task: null, state: 'idle', started, updated: started, cwd: root, cols: 120, rows: 30, worktree: false, agent: 'antigravity' }, root);
    srv.app.sessions.register({ session_id: 'cl-1', task: null, state: 'idle', started, updated: started, cwd: root, cols: 120, rows: 30, worktree: false }, root);
    const at = (id: string) => `${ROUTES.sessions}/${id}/agy`;
    let r = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { model: 'gemini-4-neon', effort: 'xhigh' });
    expect(r.status).toBe(200);
    expect(r.json.session).toMatchObject({ agy_model: 'gemini-4-neon', agy_effort: 'xhigh' });
    // a whole id: its family and level; a level alone keeps the model
    r = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { model: 'gemini-3.8-flash-low' });
    expect(r.json.session).toMatchObject({ agy_model: 'gemini-3.8-flash', agy_effort: 'low' });
    r = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { effort: 'high' });
    expect(r.json.session).toMatchObject({ agy_model: 'gemini-3.8-flash', agy_effort: 'high' });
    expect(srv.app.sessions.get('agy-1')).toMatchObject({ agy_model: 'gemini-3.8-flash', agy_effort: 'high' });
    // null — agy's own
    r = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { model: null, effort: null });
    expect(r.json.session.agy_model).toBeUndefined();
    expect(r.json.session.agy_effort).toBeUndefined();
    const bad = await call<{ error: string }>(srv, 'POST', at('agy-1'), { model: 'gemini-3.8-flash', effort: 'xhigh' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('модель Antigravity: у модели Gemini 3.8 Flash нет глубины «очень высокая» → выбери одну из: низкая, средняя, высокая');
    expect((await call<{ error: string }>(srv, 'POST', at('agy-1'), { color: 'red' })).json.error).toMatch(/неизвестное поле color/);
    expect((await call(srv, 'POST', at('cl-1'), { model: 'gemini-4-neon' })).status).toBe(409);
    expect((await call(srv, 'POST', at('nope'), { model: 'gemini-4-neon' })).status).toBe(404);
  });

  it('T-303: GET /api/agy/models, PATCH /api/settings and POST /api/sessions/:id/agy support QED providers (Ollama)', async () => {
    const models = await call<AgyModelsResponse>(srv, 'GET', ROUTES.agyModels);
    expect(models.status).toBe(200);
    expect(models.json.models).toContainEqual({
      id: 'deepseek-v4.1-flash:1017',
      name: 'DeepSeek V4.1 Flash',
      efforts: ['low', 'high', 'max'],
      default_effort: 'max',
      provider: 'fbafe487',
      provider_name: 'Ollama',
    });

    // PATCH /api/settings with QED provider
    const sOk = await call<SettingsResponse>(srv, 'PATCH', ROUTES.settings, { agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487', agy_effort: 'max' });
    expect(sOk.status).toBe(200);
    expect(sOk.json.settings).toMatchObject({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487', agy_effort: 'max' });
    const sBad = await call<{ error: string }>(srv, 'PATCH', ROUTES.settings, { agy_model: 'nope', agy_provider: 'fbafe487' });
    expect(sBad.status).toBe(400);
    expect(sBad.json.error).toMatch(/нет у провайдера/);
    await call<SettingsResponse>(srv, 'PATCH', ROUTES.settings, { agy_model: null, agy_effort: null });

    // POST /api/sessions/:id/agy live switching between Google and QED provider
    const at = (id: string) => `${ROUTES.sessions}/${id}/agy`;
    const toProv = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { model: 'deepseek-v4.1-flash:1017', provider: 'fbafe487' });
    expect(toProv.status).toBe(200);
    expect(toProv.json.session).toMatchObject({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487' });
    // switching back to Google clears agy_provider
    const toGoogle = await call<CreateSessionResponse>(srv, 'POST', at('agy-1'), { model: 'gemini-4-neon', provider: null });
    expect(toGoogle.status).toBe(200);
    expect(toGoogle.json.session.agy_model).toBe('gemini-4-neon');
    expect(toGoogle.json.session.agy_provider).toBeUndefined();
  });

  it('T-321: POST/PUT /api/profiles saves prompt_mode and live switching to chat-only clears prior background instructions', async () => {
    const createdBg = await call<ProfilesResponse>(srv, 'POST', ROUTES.profiles, {
      name: 'Agy фон',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      prompt: 'Фоновое правило',
      prompt_mode: 'background',
    });
    expect(createdBg.status).toBe(200);
    const bgProf = createdBg.json.profiles.find((p) => p.name === 'Agy фон')!;
    expect(bgProf.prompt_mode).toBeUndefined();

    const createdChat = await call<ProfilesResponse>(srv, 'POST', ROUTES.profiles, {
      name: 'Agy чат',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      prompt: 'Только в чат',
      prompt_mode: 'chat',
    });
    expect(createdChat.status).toBe(200);
    const chatProf = createdChat.json.profiles.find((p) => p.name === 'Agy чат')!;
    expect(chatProf.prompt_mode).toBe('chat');

    const updated = await call<ProfilesResponse>(srv, 'PUT', `${ROUTES.profiles}/${chatProf.id}`, {
      name: 'Agy оба',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      prompt: 'В оба канала',
      prompt_mode: 'both',
    });
    expect(updated.status).toBe(200);
    expect(updated.json.profiles.find((p) => p.id === chatProf.id)?.prompt_mode).toBe('both');

    const bad = await call<{ error: string }>(srv, 'POST', ROUTES.profiles, {
      name: 'Плохой',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      prompt: 'x',
      prompt_mode: 'invalid',
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/режим инструкций/);
  });

  it('T-363: pushes updated agy-models (with QED providers merged) over WS to open boards on offer/refresh', async () => {
    const ws = new WebSocket(srv.url.replace(/^http/, 'ws') + '/ws');
    const seen: ServerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      seen.push(JSON.parse(String(raw)) as ServerMessage);
    });
    try {
      srv.app.agyModels.offer('gemini-4-helium-high\tGemini 4 Helium (High)\ngemini-4-helium-low\tGemini 4 Helium (Low)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n');
      const deadline = Date.now() + 5_000;
      while (!seen.some((m) => m.type === 'agy-models') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const msg = seen.find((m) => m.type === 'agy-models');
      expect(msg).toBeDefined();
      if (msg && msg.type === 'agy-models') {
        expect(msg.agy_models.models.map((m) => m.id)).toEqual(['gemini-4-helium', 'gemini-4-hydrogen-low', 'deepseek-v4.1-flash:1017']);
      }
      // Restore full LIST via refresh() and confirm another WS push arrives
      seen.length = 0;
      await srv.app.agyModels.refresh();
      const deadline2 = Date.now() + 5_000;
      while (!seen.some((m) => m.type === 'agy-models') && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const restored = seen.find((m) => m.type === 'agy-models');
      expect(restored && restored.type === 'agy-models' ? restored.agy_models.models.map((m) => m.id) : []).toContain('gemini-4-neon');
    } finally {
      ws.close();
    }
  });
});
