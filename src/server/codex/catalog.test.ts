/**
 * T-323: per-session Codex model catalog JSON for QED providers — real context windows (> 272K and < 272K),
 * built-in OpenAI models left untouched, cold resume, provider switch via startOver, and graceful fallback
 * if a newer Codex CLI rejects the catalog schema.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { Provider, ProviderModel, SessionInfo } from '../../shared/api.js';
import { buildProviderCatalog, CODEX_EFFECTIVE_CONTEXT_PERCENT, pickBundledTemplate, writeProviderCatalog } from './catalog.js';
import { threadParams } from './launch.js';
import { CodexSession, dropHostFiles, hostFiles, type CodexApp } from './session.js';

const model = (over: Partial<ProviderModel> = {}): ProviderModel => ({
  id: 'deepseek-v4.1-flash:1214',
  name: 'DeepSeek V4 Flash',
  context: 1_048_576,
  output: 393_216,
  price: { input: null, output: null, cache_read: null, cache_write: null },
  levels: ['low', 'high', 'max'],
  default_level: 'max',
  sources: {},
  edited: [],
  ...over,
});

const provider = (models: ProviderModel[]): Pick<Provider, 'models'> => ({ models });

async function fakeRpcServer(onReq: (method: string, params: Record<string, unknown>) => unknown) {
  const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/readyz') {
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (!msg.method) return;
      const params = msg.params ?? {};
      seen.push({ method: msg.method, params });
      if (msg.id === undefined) return;
      try {
        const result = onReq(msg.method, params);
        ws.send(JSON.stringify({ id: msg.id, result }));
      } catch (e) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: -32600, message: (e as Error).message } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('Codex provider model catalog (T-323)', () => {
  const dirs: string[] = [];
  const sessions: string[] = [];

  afterEach(() => {
    for (const sid of sessions.splice(0)) dropHostFiles(sid);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('builds catalog entries for models with positive context window, strips OpenAI-only flags, and skips models without context', () => {
    const template = {
      slug: 'gpt-5.5',
      display_name: 'GPT-5.5',
      base_instructions: 'Bundled Codex instructions.',
      tool_mode: 'code_mode_only',
      apply_patch_tool_type: 'freeform',
      support_verbosity: true,
      default_verbosity: 'low',
      use_responses_lite: true,
      supports_search_tool: true,
      include_skills_usage_instructions: true,
      upgrade: { model: 'gpt-6' },
      service_tiers: [{ id: 'priority' }],
      additional_speed_tiers: ['fast'],
      experimental_supported_tools: ['clock'],
      model_messages: { instructions_template: 'Template text' },
      future_required_field: 'kept-from-bundled',
    };
    const cat = buildProviderCatalog(
      provider([
        model(),
        model({ id: 'small-128k', name: 'Small 128K', context: 128_000, levels: ['off', 'low'], default_level: null }),
        model({ id: 'no-window', name: 'No Window', context: null }),
        model({ id: 'deepseek-v4.1-flash:1214', name: 'Duplicate', context: 500_000 }),
      ]),
      template,
    );
    expect(cat).not.toBeNull();
    expect(cat!.models).toHaveLength(2);
    expect(cat!.models[0]).toMatchObject({
      slug: 'deepseek-v4.1-flash:1214',
      display_name: 'DeepSeek V4 Flash',
      context_window: 1_048_576,
      max_context_window: 1_048_576,
      effective_context_window_percent: CODEX_EFFECTIVE_CONTEXT_PERCENT,
      auto_compact_token_limit: null,
      shell_type: 'unified_exec',
      base_instructions: 'Bundled Codex instructions.',
      apply_patch_tool_type: null,
      support_verbosity: false,
      supports_search_tool: false,
      use_responses_lite: false,
      tool_mode: null,
      upgrade: null,
      service_tiers: [],
      additional_speed_tiers: [],
      experimental_supported_tools: [],
      include_skills_usage_instructions: false,
      default_reasoning_level: 'max',
      supported_reasoning_levels: [
        { effort: 'low', description: '' },
        { effort: 'high', description: '' },
        { effort: 'max', description: '' },
      ],
      future_required_field: 'kept-from-bundled',
    });
    expect(cat!.models[0]).not.toHaveProperty('default_verbosity');
    expect(cat!.models[0]).not.toHaveProperty('model_messages');
    expect(cat!.models[1]).toMatchObject({
      slug: 'small-128k',
      context_window: 128_000,
      max_context_window: 128_000,
      supported_reasoning_levels: [
        { effort: 'none', description: '' },
        { effort: 'low', description: '' },
      ],
    });
    expect(cat!.models[1]).not.toHaveProperty('default_reasoning_level');
  });

  it('returns null when no model of the provider declares a context window', () => {
    expect(buildProviderCatalog(provider([model({ context: null })]), null)).toBeNull();
    expect(buildProviderCatalog(provider([]), null)).toBeNull();
  });

  it('pickBundledTemplate prefers non-code_mode models and falls back to model_messages.instructions_template', () => {
    const picked = pickBundledTemplate({
      models: [
        { slug: 'gpt-6', tool_mode: 'code_mode_only', model_messages: { instructions_template: 't6' } },
        { slug: 'gpt-5.5', tool_mode: null, model_messages: { instructions_template: 't55' } },
      ],
    });
    expect(picked).toMatchObject({ slug: 'gpt-5.5', base_instructions: 't55' });
    expect(pickBundledTemplate({ models: [] })).toBeNull();
  });

  it('writeProviderCatalog writes atomically and removes stale file when provider loses known context windows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-cat-test-'));
    dirs.push(dir);
    const written = writeProviderCatalog('sess-1', provider([model()]), { dir, template: null });
    expect(written).toBe(path.join(dir, 'sess-1.catalog.json'));
    const json = JSON.parse(fs.readFileSync(written!, 'utf8')) as { models: Array<{ slug: string; context_window: number }> };
    expect(json.models[0]).toMatchObject({ slug: 'deepseek-v4.1-flash:1214', context_window: 1_048_576 });

    const removed = writeProviderCatalog('sess-1', provider([model({ context: null })]), { dir, template: null });
    expect(removed).toBeNull();
    expect(fs.existsSync(written!)).toBe(false);
  });

  it('threadParams attaches model_catalog_json only for QED provider sessions, never for built-in OpenAI models', () => {
    const prov = threadParams({ cwd: 'C:/r', codex_model: 'deepseek-v4.1-flash:1214', codex_provider: 'ff43f738', answer_style: 'default' }, undefined, undefined, undefined, undefined, 'C:/tmp/s.catalog.json');
    expect(prov.config).toEqual({ project_doc_fallback_filenames: ['CLAUDE.md'], model_catalog_json: 'C:/tmp/s.catalog.json' });

    const openai = threadParams({ cwd: 'C:/r', codex_model: 'gpt-6.3-astra', answer_style: 'default' }, undefined, undefined, undefined, undefined, 'C:/tmp/s.catalog.json');
    expect(openai.config).toEqual({ project_doc_fallback_filenames: ['CLAUDE.md'] });
    expect(openai.config).not.toHaveProperty('model_catalog_json');
  });

  it('CodexSession passes model_catalog_json on start, cold resume, and startOver — and falls back gracefully if rejected', async () => {
    const id = `cat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    sessions.push(id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-cat-sess-'));
    dirs.push(dir);
    const catFile = writeProviderCatalog(id, provider([model()]), { dir, template: null })!;
    let rejectCatalogOnce = false;
    let catalogCalls = 0;

    const srv = await fakeRpcServer((method, params) => {
      if (method === 'initialize') return { userAgent: 'fake' };
      if (method === 'skills/extraRoots/set' || method === 'thread/inject_items' || method === 'thread/name/set') return {};
      if (method === 'thread/start' || method === 'thread/resume') {
        const cfg = (params.config ?? {}) as Record<string, unknown>;
        if (rejectCatalogOnce && 'model_catalog_json' in cfg) {
          rejectCatalogOnce = false;
          throw new Error('failed to load configuration: failed to parse model_catalog_json');
        }
        return { thread: { id: method === 'thread/resume' ? String(params.threadId) : 'thr-new' }, model: params.model ?? 'gpt-6.3-astra', modelProvider: params.modelProvider ?? 'openai' };
      }
      return {};
    });

    const info: SessionInfo = {
      session_id: id,
      task: 'T-323',
      state: 'starting',
      started: '2026-12-18T00:00:00Z',
      updated: '2026-12-18T00:00:00Z',
      cwd: 'C:/repo',
      cols: 120,
      rows: 40,
      worktree: true,
      agent: 'codex',
      codex_model: 'deepseek-v4.1-flash:1214',
      codex_provider: 'ff43f738',
    };
    const logs: string[] = [];
    const app: CodexApp = {
      log: (l) => void logs.push(l),
      version: 'test',
      info: () => info,
      changed: () => undefined,
      hookEnv: () => ({}),
      live: () => true,
      markIdle: () => undefined,
      runHook: async () => ({ context: '', block: null }),
      threadParams: (i) => threadParams(i, undefined, undefined, undefined, undefined, i.codex_provider ? catFile : undefined),
      providerCatalog: (i) => {
        catalogCalls++;
        return i.codex_provider ? catFile : undefined;
      },
    };

    try {
      // 1. Cold resume on a provider thread: passes model_catalog_json on thread/resume
      const s1 = new CodexSession(app, id, srv.port);
      await s1.connect();
      await s1.begin(threadParams(info), { thread: 'thr-resumed' });
      const resCall = srv.seen.find((x) => x.method === 'thread/resume');
      expect(resCall?.params.config).toMatchObject({ model_catalog_json: catFile });
      expect(catalogCalls).toBe(1);

      // 2. Switch to built-in OpenAI before first message (startOver): omits model_catalog_json
      s1.setModel('gpt-6.3-astra', undefined, null);
      await s1.startOver();
      const openaiStart = srv.seen.filter((x) => x.method === 'thread/start').at(-1);
      expect(openaiStart?.params.config).toEqual({ project_doc_fallback_filenames: ['CLAUDE.md'] });
      expect(openaiStart?.params.config).not.toHaveProperty('model_catalog_json');
      s1.close();

      // 3. Schema mismatch fallback on thread/resume: retries thread/resume without model_catalog_json
      info.codex_model = 'deepseek-v4.1-flash:1214';
      info.codex_provider = 'ff43f738';
      rejectCatalogOnce = true;
      srv.seen.length = 0;
      const s2 = new CodexSession(app, id, srv.port);
      await s2.connect();
      await s2.begin(threadParams(info), { thread: 'thr-sleep-wake' });
      const resumes = srv.seen.filter((x) => x.method === 'thread/resume');
      expect(resumes).toHaveLength(2);
      expect(resumes[0].params.config).toMatchObject({ model_catalog_json: catFile });
      expect(resumes[1].params.config).not.toHaveProperty('model_catalog_json');
      expect(srv.seen.filter((x) => x.method === 'thread/start')).toHaveLength(0);
      expect(logs.some((l) => /каталог моделей Codex не принят/.test(l))).toBe(true);
      s2.close();

      // 4. Built-in OpenAI thread on fresh begin never invokes providerCatalog
      delete info.codex_provider;
      info.codex_model = 'gpt-6.3-astra';
      const callsBefore = catalogCalls;
      srv.seen.length = 0;
      const s3 = new CodexSession(app, id, srv.port);
      await s3.connect();
      await s3.begin(threadParams(info), {});
      expect(catalogCalls).toBe(callsBefore);
      expect(srv.seen.find((x) => x.method === 'thread/start')?.params.config).toEqual({ project_doc_fallback_filenames: ['CLAUDE.md'] });
      s3.close();

      // 5. dropHostFiles cleans up hostFiles(id).catalog
      fs.mkdirSync(path.dirname(hostFiles(id).catalog), { recursive: true });
      fs.writeFileSync(hostFiles(id).catalog, '{}');
      expect(fs.existsSync(hostFiles(id).catalog)).toBe(true);
      dropHostFiles(id);
      expect(fs.existsSync(hostFiles(id).catalog)).toBe(false);
    } finally {
      await srv.close();
    }
  });
});
