/**
 * Regression & contract tests for T-402:
 * - MCP/CLI hints, lists (`list_agents`, `qed agent --list`), and `skills/qed-agent/SKILL.md` distinguish `ultra`,
 *   `max`, and `xhigh` with real per-model effort limits across Claude Code, Codex, Antigravity, and QED providers;
 * - Exact model selection never hijacks a profile or switches provider on start, inference, cold/empty catalog,
 *   name conflicts, roles, or live continuation;
 * - Explicit unsupported effort levels are rejected without silent downgrade or ignoring across all three engines,
 *   and rejected continuations leave child state intact for clean retry/resume.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ROUTES,
  type CodexModel,
  type CreateSessionResponse,
  type CreateTaskResponse,
  type ErrorResponse,
  type ModelOption,
  type Provider,
  type ProviderModel,
  type SubagentStartResponse,
  type SubagentWaitResponse,
} from '../shared/api.js';
import {
  LIST_AGENTS_EFFORT_LEGEND,
  SUBAGENT_EFFORT_HINT,
  unknownEffortError,
} from '../shared/labels.js';
import { claimsDone } from '../shared/schema.js';
import { agentChoices, agentCommand, agentLaunch, pickChoice } from './agentrun.js';
import { AgyModelsService, parseAgyModelList } from './agy/models.js';
import { CodexModelsService } from './codex/models.js';
import { register as registerServerCommands } from './commands.js';
import { QED_MCP_TOOL_DEFS } from './mcp/server.js';
import { ModelsService, parseModels } from './models.js';
import { parseRoleSave } from './roles.js';
import { startServer, type RunningServer } from './serve.js';
import { FAKE_CLAUDE, FIXTURES, api, fakePicker, fakeRunner, makeRepo, type Fake } from './server-testkit.js';

const REPO_ROOT = path.resolve(FIXTURES, '..');
const AGY_LIST = parseAgyModelList(fs.readFileSync(path.join(FIXTURES, 'helpers', 'agy-models-1.5.14.txt'), 'utf8'));
const CLAUDE_MODELS: ModelOption[] = parseModels(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')))!;

const CODEX_MODELS: CodexModel[] = [
  {
    value: 'gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    description: 'Flagship reasoning model',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    default_effort: 'high',
    is_default: true,
  },
  {
    value: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    description: 'Fast reasoning model without ultra',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    default_effort: 'medium',
    is_default: false,
  },
  {
    value: 'gpt-6-bare',
    name: 'GPT-6 Bare',
    description: 'Model without reasoning regulation',
    efforts: [],
    default_effort: null,
    is_default: false,
  },
];

function makeProviderModel(over: Partial<ProviderModel> & Pick<ProviderModel, 'id' | 'name'>): ProviderModel {
  return {
    context: 200_000,
    output: 32_000,
    price: { input: 0.2, output: 0.8, cache_read: null, cache_write: null },
    levels: ['low', 'high', 'max'],
    default_level: 'high',
    sources: {},
    edited: [],
    ...over,
  };
}

function makeProvider(over: Partial<Provider> & Pick<Provider, 'id' | 'name'>): Provider {
  return {
    base_url: 'https://provider.example/v1',
    service: null,
    format: 'openai-responses',
    key_hint: 'sk-test-…1234',
    currency: 'USD',
    proxy: false,
    sticky: false,
    strict: false,
    body: {},
    headers: {},
    models: [],
    missing: [],
    notes: [],
    checked_at: null,
    ...over,
  };
}

const PROV_ALPHA = makeProvider({
  id: 'aaaa1111',
  name: 'Alpha Cloud',
  base_url: 'https://alpha.example/v1',
  format: 'openai-responses',
  models: [
    makeProviderModel({
      id: 'shared/flux-pro',
      name: 'Flux Pro',
      levels: ['off', 'low', 'high', 'max'],
      default_level: 'high',
    }),
    makeProviderModel({
      id: 'alpha/only-max',
      name: 'Alpha Max Only',
      levels: ['max'],
      default_level: 'max',
    }),
    makeProviderModel({
      id: 'alpha/no-think',
      name: 'Alpha Fixed',
      levels: [],
      default_level: null,
    }),
  ],
});

const PROV_BETA = makeProvider({
  id: 'bbbb2222',
  name: 'Beta Gateway',
  base_url: 'https://beta.example/v1',
  format: 'openai-responses',
  models: [
    makeProviderModel({
      id: 'shared/flux-pro',
      name: 'Flux Pro',
      levels: ['low', 'high', 'max'],
      default_level: 'high',
    }),
    makeProviderModel({
      id: 'beta/spark',
      name: 'Beta Spark',
      levels: ['low', 'medium', 'high'],
      default_level: 'medium',
    }),
  ],
});

async function mcpCall(
  base: string,
  session: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const res = await fetch(`${base}${ROUTES.mcp}?session=${encodeURIComponent(session)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
  return { text: body.result?.content?.[0]?.text ?? '', isError: body.result?.isError === true };
}

describe('T-402: effort hints, MCP/CLI schemas, SKILL.md and roles validation', () => {
  it('MCP tool schemas, CLI help, shared hints and SKILL.md distinguish ultra/max/xhigh and omit persistent', () => {
    for (const toolName of ['call_agent', 'start_agent'] as const) {
      const def = QED_MCP_TOOL_DEFS.find((t) => t.name === toolName)!;
      const props = def.inputSchema.properties as Record<string, { description: string }>;
      expect(props.effort.description).toBe(SUBAGENT_EFFORT_HINT);
      expect(props.effort.description).toContain('предельная=ultra');
      expect(props.effort.description).toContain('максимальная=max');
      expect(props.effort.description).toContain('очень высокая=xhigh');
      expect(props.effort.description).not.toContain('persistent');
    }

    const program = new Command();
    registerServerCommands(program);
    const agentCmd = program.commands.find((c) => c.name() === 'agent')!;
    const help = agentCmd.helpInformation();
    expect(help).toContain('--provider');
    expect(help).toContain('--effort');
    expect(help).toContain('предельная=ultra');
    expect(help).toContain('максимальная=max');
    expect(help).toContain('очень высокая=xhigh');
    expect(help).not.toContain('persistent');

    const skillText = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'qed-agent', 'SKILL.md'), 'utf8');
    expect(skillText).toContain('предельная');
    expect(skillText).toContain('ultra');
    expect(skillText).toContain('максимальная');
    expect(skillText).toContain('очень высокая');
    expect(skillText).toContain('--provider');
    expect(skillText).not.toContain('persistent');

    expect(claimsDone(SUBAGENT_EFFORT_HINT)).toBe(false);
    expect(claimsDone(LIST_AGENTS_EFFORT_LEGEND)).toBe(false);
    expect(claimsDone(unknownEffortError('persistent'))).toBe(false);
  });

  it('parseRoleSave rejects ultra on Codex provider roles while allowing ultra on native Codex roles', () => {
    const baseRole = {
      enabled: true,
      name: 'Ревьюер',
      agent: 'codex',
      profile: null,
      model: 'gpt-6.3-astra',
      provider: null,
      effort: 'ultra',
      trigger: 'topic',
      call: 'ask',
      access: 'advice',
      quota: null,
      when: 'Когда нужен разбор',
      not: '',
      handoff: '',
    };
    const okNative = parseRoleSave(baseRole, { providers: [PROV_ALPHA] });
    expect(typeof okNative).toBe('object');

    const badProvider = parseRoleSave(
      { ...baseRole, model: 'shared/flux-pro', provider: PROV_ALPHA.id },
      { providers: [PROV_ALPHA] },
    );
    expect(typeof badProvider).toBe('string');
    expect(badProvider).toMatch(/у провайдера в Codex не знает/);

    const badProfileProvider = parseRoleSave(
      { ...baseRole, model: null, provider: null, profile: 'c0de2222' },
      {
        providers: [PROV_ALPHA],
        profiles: [{ id: 'c0de2222', name: 'Codex Prov', agent: 'codex', model: 'shared/flux-pro', provider: PROV_ALPHA.id }],
      },
    );
    expect(typeof badProfileProvider).toBe('string');
    expect(badProfileProvider).toMatch(/у провайдера в Codex не знает/);
  });

  it('pickChoice & agentLaunch enforce anti-hijack tiers, provider scoping, cold-catalog safety, and strict efforts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t402-unit-'));
    try {
      const sf = path.join(tmp, 'settings.json');
      fs.writeFileSync(
        sf,
        JSON.stringify({
          providers: [PROV_ALPHA, PROV_BETA],
          profiles: [
            { id: '1111aaaa', name: 'Fable Review', model: 'fable', level: 'high' },
            { id: '2222bbbb', name: 'Opus 4.8 Strict', model: 'claude-opus-4-8', level: 'max' },
            { id: '3333cccc', name: 'Flux Custom', model: 'shared/flux-pro', provider: PROV_ALPHA.id, level: 'high' },
            { id: '4444dddd', name: 'Beta Spark', model: 'beta/spark', provider: PROV_ALPHA.id },
          ],
        }),
      );
      fs.mkdirSync(path.join(tmp, 'profiles'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'profiles', '1111aaaa.md'), 'Инструкции Fable.');
      fs.writeFileSync(path.join(tmp, 'profiles', '3333cccc.md'), 'Инструкции Flux.');

      // 1. Cold/empty Claude catalog: `fable` and `claude-opus-4-8` MUST NOT hijack profiles
      const cold = agentChoices(sf, null);
      expect(Array.isArray(pickChoice('fable', cold, { catalogEmpty: true }))).toBe(true);
      expect(Array.isArray(pickChoice('claude-opus-4-8', cold, { catalogEmpty: true }))).toBe(true);
      // Explicit profile ID and exact profile name still work when catalog is empty
      const byId = pickChoice('1111aaaa', cold, { catalogEmpty: true });
      expect(Array.isArray(byId)).toBe(false);
      if (!Array.isArray(byId)) expect(byId.id).toBe('1111aaaa');
      const byName = pickChoice('Fable Review', cold, { catalogEmpty: true });
      expect(Array.isArray(byName)).toBe(false);
      if (!Array.isArray(byName)) expect(byName.id).toBe('1111aaaa');

      // 2. Loaded catalog: exact model id picks plain model, two providers with same model id require disambiguation
      const loaded = agentChoices(sf, CLAUDE_MODELS);
      const fablePick = pickChoice('fable', loaded);
      expect(Array.isArray(fablePick)).toBe(false);
      if (!Array.isArray(fablePick)) expect(fablePick.kind).toBe('claude');

      const resolvedFable = pickChoice('claude-fable-5-1', loaded);
      expect(Array.isArray(resolvedFable)).toBe(false);
      if (!Array.isArray(resolvedFable)) {
        expect(resolvedFable.kind).toBe('claude');
        expect(resolvedFable.id).toBe('fable');
      }

      const sharedAmbig = pickChoice('shared/flux-pro', loaded);
      expect(Array.isArray(sharedAmbig)).toBe(true);
      if (Array.isArray(sharedAmbig)) {
        expect(sharedAmbig[0]).toContain('подходит к нескольким пунктам');
        expect(sharedAmbig.some((l) => l.includes('Alpha Cloud'))).toBe(true);
        expect(sharedAmbig.some((l) => l.includes('Beta Gateway'))).toBe(true);
        // Never includes profile `3333cccc` in exact-model ambiguity
        expect(sharedAmbig.some((l) => l.includes('3333cccc'))).toBe(false);
      }

      const scopedBeta = pickChoice('shared/flux-pro', loaded, { providerId: PROV_BETA.id });
      expect(Array.isArray(scopedBeta)).toBe(false);
      if (!Array.isArray(scopedBeta)) {
        expect(scopedBeta.kind).toBe('provider');
        expect(scopedBeta.providerId).toBe(PROV_BETA.id);
      }

      const byFull = pickChoice(`${PROV_BETA.id}:shared/flux-pro`, loaded);
      expect(Array.isArray(byFull)).toBe(false);
      if (!Array.isArray(byFull)) {
        expect(byFull.kind).toBe('provider');
        expect(byFull.providerId).toBe(PROV_BETA.id);
      }

      // 3. Name conflict between profile `Beta Spark` (on Alpha) and provider model `Beta Spark` (on Beta): refused with ambiguity
      const nameConflict = pickChoice('Beta Spark', loaded);
      expect(Array.isArray(nameConflict)).toBe(true);
      if (Array.isArray(nameConflict)) {
        expect(nameConflict[0]).toContain('подходит к нескольким пунктам');
        expect(nameConflict.some((l) => l.includes('4444dddd'))).toBe(true);
        expect(nameConflict.some((l) => l.includes('Beta Gateway'))).toBe(true);
      }

      // 4. Strict effort validation in agentLaunch (no silent downgrade / no sessionLevel fallback)
      const opus46 = pickChoice('claude-opus-4-6', loaded);
      expect(Array.isArray(opus46)).toBe(false);
      if (!Array.isArray(opus46)) {
        expect(agentLaunch(opus46, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'xhigh', claudeModels: CLAUDE_MODELS })).toEqual({
          problem: expect.stringMatching(/Opus 4\.6.*очень высокая.*xhigh/),
        });
        expect(agentLaunch(opus46, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'ultra', claudeModels: CLAUDE_MODELS })).toEqual({
          problem: expect.stringMatching(/Claude Code не знает/),
        });
      }

      const haiku45 = pickChoice('claude-haiku-4-5-20251001', loaded);
      expect(Array.isArray(haiku45)).toBe(false);
      if (!Array.isArray(haiku45)) {
        expect(agentLaunch(haiku45, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'low', claudeModels: CLAUDE_MODELS })).toEqual({
          problem: expect.stringMatching(/нет регулировки глубины размышлений/),
        });
      }

      const alphaMax = pickChoice('alpha/only-max', loaded);
      expect(Array.isArray(alphaMax)).toBe(false);
      if (!Array.isArray(alphaMax)) {
        // Provider model with levels=['max']: `low` and `ultra` MUST fail instead of falling back to `max`
        expect(agentLaunch(alphaMax, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'low' })).toEqual({
          problem: expect.stringMatching(/Alpha Max Only.*низкая.*low/),
        });
        expect(agentLaunch(alphaMax, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'ultra' })).toEqual({
          problem: expect.stringMatching(/Alpha Max Only.*предельная.*ultra/),
        });
      }

      const alphaFixed = pickChoice('alpha/no-think', loaded);
      expect(Array.isArray(alphaFixed)).toBe(false);
      if (!Array.isArray(alphaFixed)) {
        expect(agentLaunch(alphaFixed, { settingsFile: sf, env: {}, session: 's1', resume: false, effort: 'high' })).toEqual({
          problem: expect.stringMatching(/нет регулировки глубины размышлений/),
        });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('T-402: live subagent model/effort selection, list_agents, roles, continuation and retry across all 3 environments', () => {
  let root: string;
  let settingsFile: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  let claudeCatalogMode: 'loaded' | 'empty' = 'loaded';
  let codexCatalogMode: 'loaded' | 'empty' = 'loaded';
  let agyCatalogMode: 'loaded' | 'empty' = 'loaded';
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG'];

  function writeBoardSettings(extra: Record<string, unknown> = {}): void {
    const profilesDir = path.join(path.dirname(settingsFile), 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const profiles = [
      { id: 'c1a01111', name: 'Fable Review', agent: 'claude', model: 'fable', level: 'high' },
      { id: 'c1a02222', name: 'Flux Claude Profile', agent: 'claude', model: 'shared/flux-pro', provider: PROV_ALPHA.id, level: 'high' },
      { id: 'c0de1111', name: 'Astra Custom', agent: 'codex', model: 'gpt-6.3-astra', level: 'low' },
      { id: 'c0de2222', name: 'Dual Name', agent: 'codex', model: 'gpt-6-luna', level: 'medium' },
      { id: 'a9001111', name: 'Neon Custom', agent: 'antigravity', model: 'gemini-4-neon', level: 'low' },
      { id: 'a9002222', name: 'Dual Name', agent: 'antigravity', model: 'gemini-4-carbon', level: 'medium' },
    ];
    fs.writeFileSync(path.join(profilesDir, 'c1a01111.md'), 'Профильные инструкции Fable.');
    fs.writeFileSync(path.join(profilesDir, 'c1a02222.md'), 'Профильные инструкции Flux.');
    fs.writeFileSync(path.join(profilesDir, 'c0de1111.md'), 'Профильные инструкции Astra.');
    fs.writeFileSync(path.join(profilesDir, 'a9001111.md'), 'Профильные инструкции Neon.');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          providers: [PROV_ALPHA, PROV_BETA],
          profiles,
          roles: [
            {
              id: 'roleagy1',
              enabled: true,
              name: 'Agy Провайдер',
              agent: 'antigravity',
              profile: null,
              model: 'beta/spark',
              provider: PROV_BETA.id,
              effort: 'high',
              trigger: 'topic',
              call: 'auto',
              access: 'advice',
              quota: null,
              when: 'Проверка через провайдера Antigravity',
              not: '',
              handoff: '',
            },
            {
              id: 'rolecdx1',
              enabled: true,
              name: 'Codex Провайдер',
              agent: 'codex',
              profile: null,
              model: 'shared/flux-pro',
              provider: PROV_BETA.id,
              effort: 'max',
              trigger: 'topic',
              call: 'auto',
              access: 'advice',
              quota: null,
              when: 'Проверка через провайдера Codex',
              not: '',
              handoff: '',
            },
          ],
          ...extra,
        },
        null,
        2,
      ),
    );
  }

  beforeAll(async () => {
    root = makeRepo('qed-t402-live-');
    settingsFile = path.join(path.dirname(root), `${path.basename(root)}-settings.json`);
    writeBoardSettings();
    fake = fakeRunner();
    srv = await startServer({
      root,
      port: 0,
      runner: fake,
      staticDir: path.join(root, 'no-ui'),
      recentFile: path.join(root, 'recent.json'),
      settingsFile,
      log: () => undefined,
      picker: fakePicker(),
      models: new ModelsService({
        cwd: () => root,
        read: async () => (claudeCatalogMode === 'loaded' ? { models: CLAUDE_MODELS } : { problem: 'failed', detail: 'offline' }),
      }),
      codexModels: new CodexModelsService({
        read: async () => (codexCatalogMode === 'loaded' ? { models: CODEX_MODELS } : { problem: 'failed', detail: 'offline' }),
      }),
      agyModels: new AgyModelsService({
        read: async () => (agyCatalogMode === 'loaded' ? { list: AGY_LIST } : { problem: 'failed', detail: 'offline' }),
      }),
    });
    base = srv.url;
  });

  afterEach(() => {
    claudeCatalogMode = 'loaded';
    codexCatalogMode = 'loaded';
    agyCatalogMode = 'loaded';
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    writeBoardSettings();
  });

  afterAll(async () => {
    await srv.close();
  });

  async function openParent(): Promise<string> {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const task = await api<CreateTaskResponse>(base, 'POST', ROUTES.tasks, { text: 'Задача T-402', noAi: true });
    expect(task.status, task.text).toBe(200);
    const opened = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: task.body.task.id });
    expect(opened.status, opened.text).toBe(201);
    return opened.body.session.session_id;
  }

  function mockDrivenSpawns() {
    const codexDriver = srv.app.agents.get('codex')!;
    const agyDriver = srv.app.agents.get('antigravity')!;
    const codexSpawns: Array<{ model?: string; provider?: string; effort?: string; profile?: string; noPrompt?: boolean }> = [];
    const agySpawns: Array<{ model?: string; provider?: string; effort?: string; profile?: string; noPrompt?: boolean }> = [];
    const codexSetModels: Array<{ id: string; model: string | null | undefined; effort: string | null | undefined }> = [];
    const agySetModels: Array<{ id: string; model: string | null | undefined; effort: string | null | undefined; provider: string | null | undefined }> = [];
    const fakeCodexMap = new Map<string, { setModel: (m: string | null | undefined, e: string | null | undefined) => unknown; restyle: () => Promise<void> }>();
    const fakeAgyMap = new Map<string, { setModel: (m: string | null | undefined, e: string | null | undefined, p?: string | null) => unknown; restyle: () => Promise<void> }>();

    vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    vi.spyOn(srv.app.codex, 'get').mockImplementation((id: string) => fakeCodexMap.get(id) as never);
    vi.spyOn((agyDriver as unknown as { sessions: { get: (id: string) => unknown } }).sessions, 'get').mockImplementation((id: string) => fakeAgyMap.get(id) as never);

    vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      codexSpawns.push({
        model: info.codex_model,
        provider: info.codex_provider,
        effort: info.codex_effort,
        profile: info.profile,
        noPrompt: opts.noPrompt,
      });
      info.agent = 'codex';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      app.startChat(info);
      // Register minimal mock CodexSession for `setModel` & `restyle`
      const fakeSess = {
        setModel: (m: string | null | undefined, e: string | null | undefined) => {
          codexSetModels.push({ id: info.session_id, model: m, effort: e });
          if (m !== undefined) {
            if (m) info.codex_model = m;
            else delete info.codex_model;
          }
          if (e !== undefined) {
            if (e) info.codex_effort = e as never;
            else delete info.codex_effort;
          }
          return info;
        },
        restyle: async () => undefined,
      };
      fakeCodexMap.set(info.session_id, fakeSess);
      return true;
    });

    vi.spyOn(agyDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      agySpawns.push({
        model: info.agy_model,
        provider: info.agy_provider,
        effort: info.agy_effort,
        profile: info.profile,
        noPrompt: opts.noPrompt,
      });
      info.agent = 'antigravity';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      app.startChat(info);
      const fakeAgy = {
        setModel: (m: string | null | undefined, e: string | null | undefined, p?: string | null) => {
          agySetModels.push({ id: info.session_id, model: m, effort: e, provider: p });
          if (m !== undefined) {
            if (m) info.agy_model = m;
            else delete info.agy_model;
          }
          if (e !== undefined) {
            if (e) info.agy_effort = e as never;
            else delete info.agy_effort;
          }
          if (p !== undefined) {
            if (p) info.agy_provider = p;
            else delete info.agy_provider;
          }
          return info;
        },
        restyle: async () => undefined,
      };
      fakeAgyMap.set(info.session_id, fakeAgy);
      return true;
    });

    vi.spyOn(srv.app, 'sendChat').mockResolvedValue(undefined);
    return { codexSpawns, agySpawns, codexSetModels, agySetModels };
  }

  it('list_agents (MCP) and qed agent --list (CLI) show per-model efforts, profile levels, no-regulation, and legend across all 3 engines', async () => {
    const parentId = await openParent();
    try {
      const mcpRes = await mcpCall(base, parentId, 'list_agents', {});
      expect(mcpRes.isError).toBe(false);
      // Claude profiles (profile level separate from underlying model levels)
      expect(mcpRes.text).toContain('c1a01111 «Fable Review» — fable, с инструкциями · уровень профиля: high (высокая) · уровни модели: low, medium, high, xhigh, max');
      expect(mcpRes.text).toContain('c1a02222 «Flux Claude Profile» — Alpha Cloud, shared/flux-pro, с инструкциями · уровень профиля: high (высокая) · уровни модели: off, low, high, max (по умолчанию: high)');
      // Claude native models with differing limits and no-regulation
      expect(mcpRes.text).toContain('claude-haiku-4-5-20251001 «Haiku 4.5» — уровни: без регулировки');
      expect(mcpRes.text).toContain('claude-opus-4-6 «Opus 4.6» — уровни: low, medium, high, max');
      // Codex profiles and models (ultra vs non-ultra vs no regulation + providers)
      expect(mcpRes.text).toContain('c0de1111 «Astra Custom» — gpt-6.3-astra, с инструкциями · уровень профиля: low (низкая) · уровни модели: low, medium, high, xhigh, max, ultra (по умолчанию: high)');
      expect(mcpRes.text).toContain('gpt-6.3-astra «GPT-6.3 Astra» — gpt-6.3-astra · уровни: low, medium, high, xhigh, max, ultra (по умолчанию: high)');
      expect(mcpRes.text).toContain('gpt-6-luna «GPT-6 Luna» — gpt-6-luna · уровни: low, medium, high, xhigh (по умолчанию: medium)');
      expect(mcpRes.text).toContain('gpt-6-bare «GPT-6 Bare» — gpt-6-bare · уровни: без регулировки');
      expect(mcpRes.text).toContain('alpha/only-max «Alpha Max Only» — Alpha Cloud (provider: aaaa1111), alpha/only-max · уровни: max (по умолчанию: max)');
      // Antigravity profiles and models
      expect(mcpRes.text).toContain('a9001111 «Neon Custom» — gemini-4-neon, с инструкциями · уровень профиля: low (низкая) · уровни модели: low, medium, high, xhigh (по умолчанию: high)');
      expect(mcpRes.text).toContain('gemini-4-neon «Gemini 4 Neon» — уровни: low, medium, high, xhigh (по умолчанию: high)');
      expect(mcpRes.text).toContain('gemini-pro-orchestrator-neon «Orchestrator (Neon)» — уровни: без регулировки');
      // Legend with explicit Russian-to-code mapping and no DONE_MARKER_RE words
      expect(mcpRes.text).toContain('предельная=ultra, максимальная=max, очень высокая=xhigh');
      expect(mcpRes.text).not.toMatch(/готово|сделано|заверш|done/i);
      expect(mcpRes.text).not.toContain('persistent');

      // CLI `qed agent --list` against the same live server
      const port = Number(new URL(base).port);
      let cliOut = '';
      await agentCommand({
        settingsFile,
        cwd: root,
        env: { ...process.env, QED_PORT: String(port), QED_SESSION: parentId, QED_CLAUDE_BIN: FAKE_CLAUDE },
        list: true,
        out: (s) => (cliOut += s),
        err: () => undefined,
      });
      expect(cliOut).toContain('gpt-6.3-astra «GPT-6.3 Astra» — gpt-6.3-astra · уровни: low, medium, high, xhigh, max, ultra (по умолчанию: high)');
      expect(cliOut).toContain('gemini-pro-orchestrator-neon «Orchestrator (Neon)» — уровни: без регулировки');
      expect(cliOut).toContain('предельная=ultra, максимальная=max, очень высокая=xhigh');
      expect(cliOut).not.toMatch(/готово|сделано|заверш|done/i);
    } finally {
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('exact models never hijack profiles, auto-infer engine cleanly, and preserve provider in Antigravity and Codex roles', async () => {
    const parentId = await openParent();
    const { codexSpawns, agySpawns } = mockDrivenSpawns();
    try {
      // Finish a mock Codex/Agy turn the same way real drivers do (state -> waiting before on*TurnEnded)
      const finishDriven = (sid: string, kind: 'codex' | 'agy', answer = 'ок') => {
        const s = srv.app.sessions.get(sid);
        if (s) s.state = 'waiting';
        if (kind === 'codex') srv.app.subagents.onCodexTurnEnded(sid, { status: 'completed', answer });
        else srv.app.subagents.onAgyTurnEnded(sid, { status: 'completed', answer });
      };

      // 1. Codex exact model `gpt-6.3-astra` + `ultra` does NOT hijack profile `c0de1111` (`Astra Custom`, level `low`)
      const codexExact = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'ultra',
        prompt: 'Глубокий анализ',
      });
      expect(codexExact.status, codexExact.text).toBe(201);
      expect(codexExact.body.instructions).toBe(false);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'gpt-6.3-astra', provider: undefined, effort: 'ultra', profile: undefined });
      finishDriven(codexExact.body.session_id, 'codex');

      // 2. Explicit Codex profile ID selects profile with its instructions & level; `no_prompt` drops instructions
      const codexProf = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'c0de1111',
        prompt: 'По профилю',
      });
      expect(codexProf.status, codexProf.text).toBe(201);
      expect(codexProf.body.instructions).toBe(true);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'gpt-6.3-astra', effort: 'low', profile: 'c0de1111', noPrompt: undefined });
      finishDriven(codexProf.body.session_id, 'codex');

      const codexNoPrompt = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'c0de1111',
        no_prompt: true,
        prompt: 'Только модель профиля',
      });
      expect(codexNoPrompt.status, codexNoPrompt.text).toBe(201);
      expect(codexNoPrompt.body.instructions).toBe(false);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'gpt-6.3-astra', effort: 'low', profile: 'c0de1111', noPrompt: true });
      finishDriven(codexNoPrompt.body.session_id, 'codex');

      // 2b. Omitting agent/model/role preserves parent profile inheritance
      const parentInfo = srv.app.sessions.get(parentId)!;
      parentInfo.profile = 'c1a01111';
      try {
        const inherited = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          prompt: 'Наследование профиля',
        });
        expect(inherited.status, inherited.text).toBe(201);
        expect(inherited.body.agent).toBe('claude');
        expect(inherited.body.session.profile).toBe('c1a01111');
        expect(inherited.body.instructions).toBe(true);
        await api(base, 'DELETE', `${ROUTES.subagents}/${inherited.body.session_id}`);
      } finally {
        delete parentInfo.profile;
      }

      // 3. Antigravity exact model `gemini-4-neon` + `xhigh` does NOT hijack profile `a9001111` (`Neon Custom`, level `low`)
      const agyExact = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        prompt: 'Проверь дизайн',
      });
      expect(agyExact.status, agyExact.text).toBe(201);
      expect(agyExact.body.instructions).toBe(false);
      expect(agySpawns.at(-1)).toMatchObject({ model: 'gemini-4-neon', provider: undefined, effort: 'xhigh', profile: undefined });
      finishDriven(agyExact.body.session_id, 'agy');

      // 4. Auto-inference without `agent`: `gpt-6-luna` routes to Codex; ambiguous `Dual Name` returns 400
      const inferredCodex = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        model: 'gpt-6-luna',
        effort: 'xhigh',
        prompt: 'Автовыбор среды',
      });
      expect(inferredCodex.status, inferredCodex.text).toBe(201);
      expect(inferredCodex.body.agent).toBe('codex');
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'gpt-6-luna', effort: 'xhigh', profile: undefined });
      finishDriven(inferredCodex.body.session_id, 'codex');

      const ambigCrossAgent = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        model: 'Dual Name',
        prompt: 'Неоднозначное имя профиля',
      });
      expect(ambigCrossAgent.status).toBe(400);
      expect(ambigCrossAgent.body.error).toContain('подходит для нескольких сред');

      // 5. Role with Antigravity provider preserves `agy_provider`, `agy_model`, `agy_effort`
      const agyRole = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        role: 'Agy Провайдер',
        prompt: 'Разбери кейс',
      });
      expect(agyRole.status, agyRole.text).toBe(201);
      expect(agyRole.body.agent).toBe('antigravity');
      expect(agySpawns.at(-1)).toMatchObject({ model: 'beta/spark', provider: PROV_BETA.id, effort: 'high' });
      finishDriven(agyRole.body.session_id, 'agy');

      // 6. Role with Codex provider preserves `codex_provider`, `codex_model`, `codex_effort`
      const codexRole = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        role: 'Codex Провайдер',
        prompt: 'Проверь код',
      });
      expect(codexRole.status, codexRole.text).toBe(201);
      expect(codexRole.body.agent).toBe('codex');
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'shared/flux-pro', provider: PROV_BETA.id, effort: 'max' });
      finishDriven(codexRole.body.session_id, 'codex');

      // 7. Provider disambiguation by display name & provider:model across Codex & Antigravity
      const ambigCodexProv = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'shared/flux-pro',
        prompt: 'Без провайдера',
      });
      expect(ambigCodexProv.status).toBe(400);
      expect(ambigCodexProv.body.error).toContain('подходит к нескольким моделям Codex');

      const scopedCodexProv = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'shared/flux-pro',
        provider: 'Beta Gateway',
        effort: 'max',
        prompt: 'Через Beta Gateway',
      });
      expect(scopedCodexProv.status, scopedCodexProv.text).toBe(201);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'shared/flux-pro', provider: PROV_BETA.id, effort: 'max', profile: undefined });
      finishDriven(scopedCodexProv.body.session_id, 'codex');

      // 8. Whole Antigravity ID with valid suffix (`gemini-4-neon-xhigh`) launches clean model without profile hijack
      const agyWhole = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        prompt: 'Полный ID с допустимым суффиксом',
      });
      expect(agyWhole.status, agyWhole.text).toBe(201);
      expect(agyWhole.body.instructions).toBe(false);
      expect(agySpawns.at(-1)).toMatchObject({ model: 'gemini-4-neon', provider: undefined, effort: 'xhigh', profile: undefined });
      finishDriven(agyWhole.body.session_id, 'agy');

      // 9. Codex provider supporting `off` accepts `none` and `off` (mapped to `none`); provider without `off` rejects `none`
      const codexNoneOk = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'shared/flux-pro',
        provider: PROV_ALPHA.id,
        effort: 'none',
        prompt: 'Без размышлений у Alpha',
      });
      expect(codexNoneOk.status, codexNoneOk.text).toBe(201);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'shared/flux-pro', provider: PROV_ALPHA.id, effort: 'none', profile: undefined });
      finishDriven(codexNoneOk.body.session_id, 'codex');

      const codexNoneBad = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'shared/flux-pro',
        provider: PROV_BETA.id,
        effort: 'none',
        prompt: 'Без размышлений у Beta (нет off)',
      });
      expect(codexNoneBad.status, codexNoneBad.text).toBe(400);
      expect(codexNoneBad.body.error).toMatch(/Flux Pro.*без размышлений.*none/);

      // 10. CLI `qed agent --provider` forwards provider cleanly in live server mode and refuses provider without model
      const port = Number(new URL(base).port);
      await expect(
        agentCommand({
          settingsFile,
          cwd: root,
          env: { ...process.env, QED_PORT: String(port), QED_SESSION: parentId },
          agent: 'codex',
          provider: 'Beta Gateway',
          text: 'без модели',
          out: () => undefined,
          err: () => undefined,
        }),
      ).rejects.toThrow(/только вместе с моделью/);

      let detachedId = '';
      await agentCommand({
        settingsFile,
        cwd: root,
        env: { ...process.env, QED_PORT: String(port), QED_SESSION: parentId },
        agent: 'codex',
        model: 'shared/flux-pro',
        provider: 'Beta Gateway',
        effort: 'high',
        detach: true,
        text: 'Через CLI --provider',
        out: (s) => (detachedId += s),
        err: () => undefined,
      });
      expect(detachedId.trim()).toMatch(/^[0-9a-f-]{36}$/);
      expect(codexSpawns.at(-1)).toMatchObject({ model: 'shared/flux-pro', provider: PROV_BETA.id, effort: 'high', profile: undefined });
    } finally {
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('rejects unsupported effort levels without silent downgrade across Claude, Codex, Antigravity, and providers', async () => {
    const parentId = await openParent();
    mockDrivenSpawns();
    try {
      const cases: Array<{ name: string; body: Record<string, unknown>; match: RegExp }> = [
        {
          name: 'unknown Codex persistent level',
          body: { parent_session: parentId, agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent', prompt: 'x' },
          match: /уровень размышлений «persistent» не знаю/,
        },
        {
          name: 'Codex ultra on Luna (supports only low..xhigh)',
          body: { parent_session: parentId, agent: 'codex', model: 'gpt-6-luna', effort: 'ultra', prompt: 'x' },
          match: /GPT-6 Luna.*предельная.*ultra/,
        },
        {
          name: 'Codex effort on model without regulation',
          body: { parent_session: parentId, agent: 'codex', model: 'gpt-6-bare', effort: 'high', prompt: 'x' },
          match: /GPT-6 Bare.*нет регулировки глубины размышлений/,
        },
        {
          name: 'Codex ultra on QED provider model (never downgraded to max)',
          body: { parent_session: parentId, agent: 'codex', model: 'shared/flux-pro', provider: PROV_ALPHA.id, effort: 'ultra', prompt: 'x' },
          match: /Flux Pro.*предельная.*ultra/,
        },
        {
          name: 'Codex medium on provider model with low/high/max only',
          body: { parent_session: parentId, agent: 'codex', model: 'shared/flux-pro', provider: PROV_BETA.id, effort: 'medium', prompt: 'x' },
          match: /Flux Pro.*средняя.*medium/,
        },
        {
          name: 'Codex low on max-only provider model',
          body: { parent_session: parentId, agent: 'codex', model: 'alpha/only-max', provider: PROV_ALPHA.id, effort: 'low', prompt: 'x' },
          match: /Alpha Max Only.*низкая.*low/,
        },
        {
          name: 'Claude xhigh on Opus 4.6',
          body: { parent_session: parentId, agent: 'claude', model: 'claude-opus-4-6', effort: 'xhigh', prompt: 'x' },
          match: /Opus 4\.6.*очень высокая.*xhigh/,
        },
        {
          name: 'Claude any effort on Haiku 4.5 (no regulation)',
          body: { parent_session: parentId, agent: 'claude', model: 'claude-haiku-4-5-20251001', effort: 'low', prompt: 'x' },
          match: /Haiku 4\.5.*нет регулировки глубины размышлений/,
        },
        {
          name: 'Claude provider ultra rejected without downgrade',
          body: { parent_session: parentId, agent: 'claude', model: 'shared/flux-pro', provider: PROV_ALPHA.id, effort: 'ultra', prompt: 'x' },
          match: /Flux Pro.*предельная.*ultra/,
        },
        {
          name: 'Claude provider unsupported medium rejected without fallback to default_level',
          body: { parent_session: parentId, agent: 'claude', model: 'shared/flux-pro', provider: PROV_BETA.id, effort: 'medium', prompt: 'x' },
          match: /Flux Pro.*средняя.*medium/,
        },
        {
          name: 'Antigravity whole-ID gemini-4-carbon-xhigh rejected immediately',
          body: { parent_session: parentId, agent: 'antigravity', model: 'gemini-4-carbon-xhigh', prompt: 'x' },
          match: /Gemini 4 Carbon.*очень высокая.*xhigh/,
        },
        {
          name: 'Antigravity max on Neon (low..xhigh only)',
          body: { parent_session: parentId, agent: 'antigravity', model: 'gemini-4-neon', effort: 'max', prompt: 'x' },
          match: /Gemini 4 Neon.*максимальная.*max/,
        },
        {
          name: 'Antigravity ultra on Neon',
          body: { parent_session: parentId, agent: 'antigravity', model: 'gemini-4-neon', effort: 'ultra', prompt: 'x' },
          match: /Antigravity не подходит/,
        },
        {
          name: 'Antigravity effort on Orchestrator (efforts: []) rejected instead of silently ignored',
          body: { parent_session: parentId, agent: 'antigravity', model: 'gemini-pro-orchestrator-neon', effort: 'high', prompt: 'x' },
          match: /Orchestrator \(Neon\).*нет регулировки глубины размышлений/,
        },
        {
          name: 'Antigravity omitted model validates against default model (gemini-4-neon lacks max)',
          body: { parent_session: parentId, agent: 'antigravity', effort: 'max', prompt: 'x' },
          match: /Gemini 4 Neon.*максимальная.*max/,
        },
        {
          name: 'Antigravity provider low on max-only model',
          body: { parent_session: parentId, agent: 'antigravity', model: 'alpha/only-max', provider: PROV_ALPHA.id, effort: 'low', prompt: 'x' },
          match: /Alpha Max Only.*низкая.*low/,
        },
        {
          name: 'Antigravity provider effort on no-regulation model',
          body: { parent_session: parentId, agent: 'antigravity', model: 'alpha/no-think', provider: PROV_ALPHA.id, effort: 'high', prompt: 'x' },
          match: /Alpha Fixed.*нет регулировки глубины размышлений/,
        },
        {
          name: 'provider without model rejected',
          body: { parent_session: parentId, agent: 'codex', provider: PROV_ALPHA.id, prompt: 'x' },
          match: /провайдер \(provider\) указывается только вместе с моделью/,
        },
      ];

      for (const tc of cases) {
        const res = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, tc.body);
        expect(res.status, `${tc.name}: ${res.text}`).toBe(400);
        expect(res.body.error, tc.name).toMatch(tc.match);
      }
    } finally {
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('continueLive validates before mutating state, supports retry after error, clears stale efforts, and switches live Claude children cleanly', async () => {
    const parentId = await openParent();
    const { codexSetModels, agySetModels } = mockDrivenSpawns();
    try {
      const finishCodex = (sid: string, answer: string) => {
        const s = srv.app.sessions.get(sid);
        if (s) s.state = 'waiting';
        srv.app.subagents.onCodexTurnEnded(sid, { status: 'completed', answer });
      };
      const finishAgy = (sid: string, answer: string) => {
        const s = srv.app.sessions.get(sid);
        if (s) s.state = 'waiting';
        srv.app.subagents.onAgyTurnEnded(sid, { status: 'completed', answer });
      };

      // --- 1. Codex live continuation & retry after rejected error ---
      const cdx = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'ultra',
        prompt: 'Шаг 1 Codex',
      });
      expect(cdx.status, cdx.text).toBe(201);
      const cdxId = cdx.body.session_id;
      finishCodex(cdxId, 'Ответ Codex 1');
      const cdxDone = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cdxId}`);
      expect(cdxDone.body).toMatchObject({ status: 'done', result: 'Ответ Codex 1' });

      // Invalid resume: Luna does not support ultra -> 400 AND state stays `done` with old answer/model/effort
      const cdxBad = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: cdxId,
        model: 'gpt-6-luna',
        effort: 'ultra',
        prompt: 'Шаг 2 ошибка',
      });
      expect(cdxBad.status).toBe(400);
      expect(cdxBad.body.error).toMatch(/GPT-6 Luna.*ultra/);
      const cdxAfterBad = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cdxId}`);
      expect(cdxAfterBad.body).toMatchObject({ status: 'done', result: 'Ответ Codex 1' });
      expect(srv.app.sessions.get(cdxId)).toMatchObject({ codex_model: 'gpt-6.3-astra', codex_effort: 'ultra' });

      // Valid retry resume: switch to `gpt-6-luna` without explicit effort -> clears stale `ultra` to Luna's default (`medium`)
      const cdxRetry = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: cdxId,
        model: 'gpt-6-luna',
        prompt: 'Шаг 2 повтор',
      });
      expect(cdxRetry.status, cdxRetry.text).toBe(200);
      expect(cdxRetry.body.instructions).toBe(false);
      expect(codexSetModels.at(-1)).toEqual({ id: cdxId, model: 'gpt-6-luna', effort: 'medium' });
      expect(srv.app.sessions.get(cdxId)).toMatchObject({ codex_model: 'gpt-6-luna', codex_effort: 'medium' });
      finishCodex(cdxId, 'Ответ Codex 2');

      // Live resume back to exact `gpt-6.3-astra` does NOT hijack profile `Astra Custom` (`c0de1111`)
      const cdxBackAstra = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: cdxId,
        model: 'gpt-6.3-astra',
        effort: 'ultra',
        prompt: 'Шаг 3 обратно на чистую Astra',
      });
      expect(cdxBackAstra.status, cdxBackAstra.text).toBe(200);
      expect(cdxBackAstra.body.instructions).toBe(false);
      expect(srv.app.sessions.get(cdxId)?.profile).toBeUndefined();
      expect(srv.app.sessions.get(cdxId)).toMatchObject({ codex_model: 'gpt-6.3-astra', codex_effort: 'ultra' });
      finishCodex(cdxId, 'Ответ Codex 3');

      // --- 2. Antigravity live continuation & retry after rejected error ---
      const agy = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        prompt: 'Шаг 1 Agy',
      });
      expect(agy.status, agy.text).toBe(201);
      const agyId = agy.body.session_id;
      finishAgy(agyId, 'Ответ Agy 1');

      // Invalid resume: Carbon does not support xhigh -> 400 AND state stays `done`
      const agyBad = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: agyId,
        model: 'gemini-4-carbon',
        effort: 'xhigh',
        prompt: 'Шаг 2 ошибка',
      });
      expect(agyBad.status).toBe(400);
      expect(agyBad.body.error).toMatch(/Gemini 4 Carbon.*xhigh/);
      const agyAfterBad = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${agyId}`);
      expect(agyAfterBad.body).toMatchObject({ status: 'done', result: 'Ответ Agy 1' });
      expect(srv.app.sessions.get(agyId)).toMatchObject({ agy_model: 'gemini-4-neon', agy_effort: 'xhigh' });

      // Valid retry resume: switch to `gemini-4-carbon` without explicit effort -> resets stale `xhigh` to `medium` cleanly
      const agyRetry = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: agyId,
        model: 'gemini-4-carbon',
        prompt: 'Шаг 2 повтор',
      });
      expect(agyRetry.status, agyRetry.text).toBe(200);
      expect(agyRetry.body.instructions).toBe(false);
      expect(agySetModels.at(-1)).toEqual({ id: agyId, model: 'gemini-4-carbon', effort: 'medium', provider: null });
      expect(srv.app.sessions.get(agyId)).toMatchObject({ agy_model: 'gemini-4-carbon', agy_effort: 'medium' });
      finishAgy(agyId, 'Ответ Agy 2');

      // --- 3. Claude live continuation: reject invalid effort without corrupting state, then switch model/effort via restartPty ---
      const fakeLog = path.join(os.tmpdir(), `qed-t402-claude-${Date.now()}.log`);
      process.env.QED_FAKE_LOG = fakeLog;
      try {
        const cl = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          agent: 'claude',
          model: 'opus',
          effort: 'high',
          prompt: 'Шаг 1 Claude',
        });
        expect(cl.status, cl.text).toBe(201);
        const clId = cl.body.session_id;
        expect(cl.body.instructions).toBe(false);

        // Complete turn 1 via Stop hook
        const stop1 = await api(base, 'POST', ROUTES.hook, {
          event: 'stop',
          session_id: clId,
          qed_session: clId,
          task: null,
          cwd: root,
          state: 'waiting',
          last_message: 'Ответ Claude 1',
          payload: { last_assistant_message: 'Ответ Claude 1' },
        });
        expect(stop1.status).toBe(200);
        const clDone = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${clId}`);
        expect(clDone.body).toMatchObject({ status: 'done', result: 'Ответ Claude 1' });

        // Invalid live resume: Opus 4.6 lacks xhigh -> 400 AND child stays `done` with live PTY untouched
        const restartSpy = vi.spyOn(srv.app, 'restartPty');
        const clBad = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          resume: clId,
          model: 'claude-opus-4-6',
          effort: 'xhigh',
          prompt: 'Шаг 2 ошибка',
        });
        expect(clBad.status).toBe(400);
        expect(clBad.body.error).toMatch(/Opus 4\.6.*xhigh/);
        expect(restartSpy).not.toHaveBeenCalled();
        const clAfterBad = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${clId}`);
        expect(clAfterBad.body).toMatchObject({ status: 'done', result: 'Ответ Claude 1' });
        expect(srv.app.pty.isLive(clId)).toBe(true);

        // Valid retry resume switching model (`sonnet`) and effort (`max`) -> restarts live Claude child cleanly
        const clSwitch = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          resume: clId,
          model: 'sonnet',
          effort: 'max',
          prompt: 'Шаг 2 Sonnet',
        });
        expect(clSwitch.status, clSwitch.text).toBe(200);
        expect(clSwitch.body.instructions).toBe(false);
        expect(restartSpy).toHaveBeenCalledTimes(1);
        expect(srv.app.pty.isLive(clId)).toBe(true);

        // Wait briefly for fake-claude to record the respawned process args/env
        let calls: Array<{ argv: string[]; env: Record<string, string> }> = [];
        for (let i = 0; i < 30; i++) {
          if (fs.existsSync(fakeLog)) {
            calls = fs
              .readFileSync(fakeLog, 'utf8')
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> });
            if (calls.some((c) => c.argv.includes('--resume') && c.argv.includes('sonnet'))) break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        const respawnCall = calls.find((c) => c.argv.includes('--resume') && c.argv.includes('sonnet'));
        expect(respawnCall).toBeDefined();
        expect(respawnCall!.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
        expect(respawnCall!.argv).not.toContain('--append-system-prompt-file');
      } finally {
        fs.rmSync(fakeLog, { force: true });
      }
    } finally {
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('cold & empty catalogs across all 3 engines never hijack exact models into profiles and show "каталог не загружен" in list_agents', async () => {
    const emptyRoot = makeRepo('qed-t402-cold-');
    const emptySettings = path.join(path.dirname(emptyRoot), `${path.basename(emptyRoot)}-settings.json`);
    const profilesDir = path.join(path.dirname(emptySettings), 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.writeFileSync(path.join(profilesDir, 'c1a01111.md'), 'Инструкции Fable.');
    fs.writeFileSync(path.join(profilesDir, 'c0de1111.md'), 'Инструкции Astra.');
    fs.writeFileSync(path.join(profilesDir, 'a9001111.md'), 'Инструкции Neon.');
    fs.writeFileSync(
      emptySettings,
      JSON.stringify({
        profiles: [
          { id: 'c1a01111', name: 'Fable Review', agent: 'claude', model: 'fable', level: 'high' },
          { id: 'c0de1111', name: 'Astra Custom', agent: 'codex', model: 'gpt-6.3-astra', level: 'low' },
          { id: 'a9001111', name: 'Neon Custom', agent: 'antigravity', model: 'gemini-4-neon', level: 'low' },
        ],
      }),
    );

    const coldSrv = await startServer({
      root: emptyRoot,
      port: 0,
      runner: fakeRunner(),
      staticDir: path.join(emptyRoot, 'no-ui'),
      recentFile: path.join(emptyRoot, 'recent.json'),
      settingsFile: emptySettings,
      log: () => undefined,
      picker: fakePicker(),
      models: new ModelsService({ cwd: () => emptyRoot, read: async () => ({ problem: 'failed', detail: 'offline' }) }),
      codexModels: new CodexModelsService({ read: async () => ({ problem: 'failed', detail: 'offline' }) }),
      agyModels: new AgyModelsService({ read: async () => ({ problem: 'failed', detail: 'offline' }) }),
    });
    const coldBase = coldSrv.url;
    try {
      process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
      process.env.QED_FAKE_SLEEP_MS = '30000';
      const task = await api<CreateTaskResponse>(coldBase, 'POST', ROUTES.tasks, { text: 'Холодный каталог', noAi: true });
      const opened = await api<CreateSessionResponse>(coldBase, 'POST', ROUTES.sessions, { task: task.body.task.id });
      const parentId = opened.body.session.session_id;

      // 1. `list_agents` marks unloaded catalogs clearly on profiles
      const listed = await mcpCall(coldBase, parentId, 'list_agents', {});
      expect(listed.isError).toBe(false);
      expect(listed.text).toContain('c1a01111 «Fable Review» — fable, с инструкциями · уровень профиля: high (высокая) · уровни модели: каталог не загружен');
      expect(listed.text).toContain('c0de1111 «Astra Custom» — gpt-6.3-astra, с инструкциями · уровень профиля: low (низкая) · уровни модели: каталог не загружен');
      expect(listed.text).toContain('a9001111 «Neon Custom» — gemini-4-neon, с инструкциями · уровень профиля: low (низкая) · уровни модели: каталог не загружен');

      // 2. Launching exact model IDs with empty catalogs never hijacks any profile
      vi.spyOn(coldSrv.app.agents, 'available').mockReturnValue(true);
      const codexDriver = coldSrv.app.agents.get('codex')!;
      const agyDriver = coldSrv.app.agents.get('antigravity')!;
      const seenCodex: Array<{ model?: string; profile?: string }> = [];
      const seenAgy: Array<{ model?: string; profile?: string }> = [];
      vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info) => {
        seenCodex.push({ model: info.codex_model, profile: info.profile });
        info.agent = 'codex';
        info.state = 'running';
        app.sessions.register(info, r);
        app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
        return true;
      });
      vi.spyOn(agyDriver, 'spawn').mockImplementation(async (app, r, info) => {
        seenAgy.push({ model: info.agy_model, profile: info.profile });
        info.agent = 'antigravity';
        info.state = 'running';
        app.sessions.register(info, r);
        app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
        return true;
      });

      const clFable = await api<SubagentStartResponse>(coldBase, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        model: 'fable',
        prompt: 'Чистый fable',
      });
      expect(clFable.status, clFable.text).toBe(201);
      expect(clFable.body.instructions).toBe(false);
      expect(clFable.body.session.profile).toBeUndefined();

      const cdxAstra = await api<SubagentStartResponse>(coldBase, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        model: 'gpt-6.3-astra',
        prompt: 'Чистая astra',
      });
      expect(cdxAstra.status, cdxAstra.text).toBe(201);
      expect(cdxAstra.body.instructions).toBe(false);
      expect(seenCodex.at(-1)).toEqual({ model: 'gpt-6.3-astra', profile: undefined });

      const agyNeon = await api<SubagentStartResponse>(coldBase, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'gemini-4-neon',
        prompt: 'Чистый neon',
      });
      expect(agyNeon.status, agyNeon.text).toBe(201);
      expect(agyNeon.body.instructions).toBe(false);
      expect(seenAgy.at(-1)).toEqual({ model: 'gemini-4-neon', profile: undefined });

      await api(coldBase, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    } finally {
      await coldSrv.close();
    }
  });

  it('cold-but-loadable catalog loads before matching profiles (never hijacks on first cold call)', async () => {
    const freshRoot = makeRepo('qed-t402-firstload-');
    const freshSettings = path.join(path.dirname(freshRoot), `${path.basename(freshRoot)}-settings.json`);
    const profilesDir = path.join(path.dirname(freshSettings), 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.writeFileSync(path.join(profilesDir, 'c1a01111.md'), 'Инструкции Fable.');
    fs.writeFileSync(
      freshSettings,
      JSON.stringify({
        profiles: [{ id: 'c1a01111', name: 'Fable Review', agent: 'claude', model: 'fable', level: 'high' }],
      }),
    );

    let loadCount = 0;
    const freshSrv = await startServer({
      root: freshRoot,
      port: 0,
      runner: fakeRunner(),
      staticDir: path.join(freshRoot, 'no-ui'),
      recentFile: path.join(freshRoot, 'recent.json'),
      settingsFile: freshSettings,
      log: () => undefined,
      picker: fakePicker(),
      models: new ModelsService({
        cwd: () => freshRoot,
        read: async () => {
          loadCount++;
          return { models: CLAUDE_MODELS };
        },
      }),
      codexModels: new CodexModelsService({ read: async () => ({ models: CODEX_MODELS }) }),
      agyModels: new AgyModelsService({ read: async () => ({ list: AGY_LIST }) }),
    });
    const freshBase = freshSrv.url;
    try {
      // Confirm catalog is cold (null) before the first call
      expect(freshSrv.app.models.known()).toBeNull();
      process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
      process.env.QED_FAKE_SLEEP_MS = '30000';
      const task = await api<CreateTaskResponse>(freshBase, 'POST', ROUTES.tasks, { text: 'Первый холодный вызов', noAi: true });
      const opened = await api<CreateSessionResponse>(freshBase, 'POST', ROUTES.sessions, { task: task.body.task.id });
      const parentId = opened.body.session.session_id;

      const started = await api<SubagentStartResponse>(freshBase, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        model: 'fable',
        effort: 'xhigh',
        prompt: 'Чистый fable на холодном кэше',
      });
      expect(started.status, started.text).toBe(201);
      expect(loadCount).toBeGreaterThanOrEqual(1);
      expect(started.body.instructions).toBe(false);
      expect(started.body.session.profile).toBeUndefined();

      // And an Antigravity parent on Carbon calling with omitted model + effort: 'xhigh' rejects instead of skipping inheritance
      const agyParent = freshSrv.app.sessions.get(parentId)!;
      agyParent.agent = 'antigravity';
      agyParent.agy_model = 'gemini-4-carbon';
      vi.spyOn(freshSrv.app.agents, 'available').mockReturnValue(true);
      const badInheritEffort = await api<ErrorResponse>(freshBase, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        effort: 'xhigh',
        prompt: 'Сверх предела унаследованной Carbon',
      });
      expect(badInheritEffort.status).toBe(400);
      expect(badInheritEffort.body.error).toMatch(/Gemini 4 Carbon.*xhigh/);

      await api(freshBase, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    } finally {
      await freshSrv.close();
    }
  });
});
