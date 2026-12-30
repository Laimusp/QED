/**
 * Regression & contract tests for T-419:
 * - `qed open <task>` accepts `--agent`, `--model`, `--provider`, `--effort` with shared T-402 hints and client validation;
 * - `POST /api/sessions` resolves & strictly validates one-shot model/profile/provider/effort across Claude Code, Codex,
 *   and Antigravity using the shared selection module before creating worktrees or running `qed start`;
 * - Unspecified parameters inherit board settings for the chosen environment (and fall back to the model's default when
 *   the environment's saved effort does not fit the explicitly chosen model);
 * - Preserves board right-click launches, live-session conflicts, idle wake, paused-session resume (including Codex
 *   provider preservation per T-231), new chats, deferred tasks, and skills/context hints without `DONE_MARKER_RE`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValidationFailure, buildProgram } from '../cli.js';
import { BOARD_CHAT_START_RULE, LOOSE_TASK_RULE } from '../context/hook.js';
import {
  END_REASON_IDLE,
  ROUTES,
  agentOf,
  type CodexModel,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ErrorResponse,
  type ModelOption,
  type Provider,
  type ProviderModel,
  type SessionInfo,
} from '../shared/api.js';
import { SUBAGENT_EFFORT_HINT } from '../shared/labels.js';
import { claimsDone } from '../shared/schema.js';
import { newTask, readTask, writeSession, writeTask, worktreePath } from '../shared/store.js';
import type { AgyDriver } from './agy/driver.js';
import { AgyModelsService, parseAgyModelList } from './agy/models.js';
import { openTask } from './client.js';
import type { CodexDriver } from './codex/driver.js';
import { CodexModelsService } from './codex/models.js';
import { register as registerServerCommands } from './commands.js';
import { ModelsService, parseModels } from './models.js';
import type { PtyManager } from './pty.js';
import { FakePty } from './chat-testkit.js';
import { startServer, type RunningServer } from './serve.js';
import { FAKE_CLAUDE, FIXTURES, api, fakeRunner, makeRepo, type Fake } from './server-testkit.js';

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
  ],
});

interface SpawnCapture {
  id: string;
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

class RecordingPty extends FakePty {
  readonly spawns: SpawnCapture[] = [];
  override spawn(opts: { id: string; file: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; cols: number; rows: number }): { pid: number } {
    this.spawns.push({ id: opts.id, file: opts.file, args: [...opts.args], env: { ...(opts.env ?? {}) }, cwd: opts.cwd });
    return super.spawn(opts);
  }
}

interface Harness {
  root: string;
  srv: RunningServer;
  pty: RecordingPty;
  runner: Fake;
  settingsFile: string;
  codexStarts: Array<{ id: string; params: Record<string, unknown>; opts: Record<string, unknown> }>;
  agyStarts: Array<{ id: string; params: Record<string, unknown>; opts: Record<string, unknown> }>;
}

const harnesses: Harness[] = [];

async function makeHarness(settingsData: Record<string, unknown> = {}): Promise<Harness> {
  const root = makeRepo('qed-open-launch-');
  const boardDir = path.join(root, 'board-home');
  const claudeDir = path.join(root, 'claude-home');
  fs.mkdirSync(path.join(boardDir, 'profiles'), { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  vi.stubEnv('QED_HOME', boardDir);
  vi.stubEnv('QED_CLAUDE_HOME', claudeDir);
  vi.stubEnv('QED_KEYSTORE', 'file');
  vi.stubEnv('QED_CLAUDE_BIN', FAKE_CLAUDE);
  vi.stubEnv('QED_CODEX_BIN', path.join(FIXTURES, 'helpers', 'fake-codex.mjs'));
  vi.stubEnv('QED_AGY_ACP_BIN', path.join(FIXTURES, 'helpers', 'fake-agy-acp.mjs'));

  const settingsFile = path.join(boardDir, 'settings.json');
  const baseSettings = {
    providers: [PROV_ALPHA, PROV_BETA],
    profiles: [
      { id: 'c1111111', name: 'Claude Architect', agent: 'claude', model: 'opus', level: 'high' },
      { id: 'c2222222', name: 'Claude Alpha', agent: 'claude', model: 'shared/flux-pro', provider: PROV_ALPHA.id },
      { id: 'd1111111', name: 'Codex Fast', agent: 'codex', model: 'gpt-6-luna', level: 'high' },
      { id: 'd2222222', name: 'Codex Alpha', agent: 'codex', model: 'shared/flux-pro', provider: PROV_ALPHA.id, level: 'max' },
      { id: 'a1111111', name: 'Agy Neon Focus', agent: 'antigravity', model: 'gemini-4-neon', level: 'xhigh' },
      { id: 'a2222222', name: 'Agy Alpha', agent: 'antigravity', model: 'shared/flux-pro', provider: PROV_ALPHA.id },
    ],
    ...settingsData,
  };
  fs.writeFileSync(settingsFile, JSON.stringify(baseSettings, null, 2));
  fs.writeFileSync(path.join(boardDir, 'provider-keys.json'), JSON.stringify({ [PROV_ALPHA.id]: 'sk-alpha-test', [PROV_BETA.id]: 'sk-beta-test' }));
  fs.writeFileSync(path.join(boardDir, 'profiles', 'c1111111.md'), 'Инструкции Claude Architect.');
  fs.writeFileSync(path.join(boardDir, 'profiles', 'd1111111.md'), 'Инструкции Codex Fast.');
  fs.writeFileSync(path.join(boardDir, 'profiles', 'a1111111.md'), 'Инструкции Agy Neon Focus.');

  const pty = new RecordingPty();
  const runner = fakeRunner();
  const models = new ModelsService({ cwd: () => root, read: async () => ({ models: CLAUDE_MODELS }) });
  const codexModels = new CodexModelsService({ read: async () => ({ models: CODEX_MODELS }) });
  const agyModels = new AgyModelsService({ read: async () => ({ list: AGY_LIST }) });
  const srv = await startServer({
    root,
    port: 0,
    runner,
    pty: pty as unknown as PtyManager,
    models,
    codexModels,
    agyModels,
    staticDir: null,
    watch: false,
    mergeRetryMs: 0,
    recentFile: path.join(boardDir, 'recent.json'),
    settingsFile,
    log: () => {},
  });
  await Promise.all([srv.app.models.get(), srv.app.codexModels.get(), srv.app.agyModels.get()]);

  const codexStarts: Harness['codexStarts'] = [];
  const agyStarts: Harness['agyStarts'] = [];
  const codexDriver = srv.app.agents.get('codex') as CodexDriver;
  const agyDriver = srv.app.agents.get('antigravity') as AgyDriver;
  vi.spyOn(codexDriver.sessions, 'start').mockImplementation(async (id, params, opts) => {
    codexStarts.push({ id, params: params as unknown as Record<string, unknown>, opts: (opts ?? {}) as unknown as Record<string, unknown> });
    const info = srv.app.sessions.get(id);
    if (info && !info.codex_thread) {
      info.codex_thread = (opts as { thread?: string } | undefined)?.thread ?? `thr-${id.slice(0, 8)}`;
      srv.app.persistSession(info);
    }
  });
  vi.spyOn(agyDriver.sessions, 'start').mockImplementation(async (id, params, opts) => {
    agyStarts.push({ id, params: params as unknown as Record<string, unknown>, opts: (opts ?? {}) as unknown as Record<string, unknown> });
    const info = srv.app.sessions.get(id);
    if (info && !info.agy_session) {
      info.agy_session = (opts as { conversation?: string } | undefined)?.conversation ?? `agy-${id.slice(0, 8)}`;
      srv.app.persistSession(info);
    }
  });

  const h: Harness = { root, srv, pty, runner, settingsFile, codexStarts, agyStarts };
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.srv.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('T-419: CLI flags, client validation, and skills/context instructions', () => {
  it('qed open --help advertises --agent, --model, --provider, --effort with shared T-402 hint; skills & hints stay marker-free', () => {
    const program = new Command();
    registerServerCommands(program);
    const openCmd = program.commands.find((c) => c.name() === 'open')!;
    const help = openCmd.helpInformation();
    expect(help).toContain('--agent');
    expect(help).toContain('--model');
    expect(help).toContain('--provider');
    expect(help).toContain('--effort');
    expect(help).toContain('предельная=ultra');
    expect(help).toContain('максимальная=max');
    expect(help).toContain('очень высокая=xhigh');
    expect(help).not.toContain('persistent');
    expect(claimsDone(SUBAGENT_EFFORT_HINT)).toBe(false);

    const createSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'qed-task', 'create.md'), 'utf8');
    expect(createSkill).toContain('--agent');
    expect(createSkill).toContain('--model');
    expect(createSkill).toContain('--provider');
    expect(createSkill).toContain('--effort');
    expect(createSkill).toContain('list_agents');
    expect(createSkill).toContain('qed agent --list');
    expect(createSkill).toContain('предельная=ultra');
    expect(createSkill).not.toContain('persistent');

    expect(BOARD_CHAT_START_RULE).toContain('--agent, --model, --provider, --effort');
    expect(BOARD_CHAT_START_RULE).toContain('list_agents');
    expect(LOOSE_TASK_RULE).toContain('--agent, --model, --provider, --effort');
    expect(claimsDone(BOARD_CHAT_START_RULE)).toBe(false);
    expect(claimsDone(LOOSE_TASK_RULE)).toBe(false);
  });

  it('openTask validates bad flags locally before hitting the server', async () => {
    await expect(openTask('T-002', { agent: 'other', port: 1 })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(openTask('T-002', { model: '   ', port: 1 })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(openTask('T-002', { provider: 'aaaa1111', port: 1 })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(openTask('T-002', { effort: 'persistent', port: 1 })).rejects.toBeInstanceOf(ValidationFailure);
  });
});

describe('T-419: POST /api/sessions & qed open across Claude Code, Codex, and Antigravity', () => {
  it('Claude Code: explicit model, profile, provider, board-effort inheritance, incompatible-effort fallback, and strict refusal before mutation', async () => {
    const h = await makeHarness({
      chat_agent: 'codex',
      chat_model: 'opus',
      chat_effort: 'max',
    });

    // 1. Strict refusal on unsupported effort (`claude-opus-4-6` has no `xhigh`) BEFORE creating worktree or calling `qed start`
    const tBad = newTask(h.root, { title: 'Проверка отказа до старта' });
    const badEff = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tBad.id,
      agent: 'claude',
      model: 'claude-opus-4-6',
      effort: 'xhigh',
    });
    expect(badEff.status).toBe(400);
    expect(badEff.body.error).toMatch(/Opus 4\.6.*очень высокая.*xhigh/);
    expect(h.runner.calls.filter((c) => c[0] === 'start')).toEqual([]);
    expect(readTask(h.root, tBad.id).status).toBe('backlog');
    expect(fs.existsSync(worktreePath(h.root, tBad.id))).toBe(false);

    // 1b. `--effort` alone validated strictly against board's `chat_model` (and works when supported)
    const tEffOnly = newTask(h.root, { title: 'Только глубина Claude' });
    const badEffOnly = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tEffOnly.id,
      agent: 'claude',
      effort: 'ultra',
    });
    expect(badEffOnly.status).toBe(400);
    expect(h.runner.calls.filter((c) => c[0] === 'start')).toEqual([]);
    const okEffOnly = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tEffOnly.id,
      agent: 'claude',
      effort: 'low',
    });
    expect(okEffOnly.status).toBe(201);
    const spawnEffOnly = h.pty.spawns.find((s) => s.id === okEffOnly.body.session.session_id)!;
    expect(spawnEffOnly.env.ANTHROPIC_MODEL).toBe('opus');
    expect(spawnEffOnly.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');

    // 2. Cross-engine profile hint (`d1111111` belongs to Codex)
    const crossProf = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'claude',
      model: 'Codex Fast',
    });
    expect(crossProf.status).toBe(400);
    expect(crossProf.body.error).toMatch(/создан для Codex.*--agent codex/);

    // 3. Ambiguous provider model without `--provider` -> 400 with multi-line details
    const ambig = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'claude',
      model: 'shared/flux-pro',
    });
    expect(ambig.status).toBe(400);
    expect(ambig.body.details?.some((l) => l.includes('Alpha Cloud'))).toBe(true);
    expect(ambig.body.details?.some((l) => l.includes('Beta Gateway'))).toBe(true);

    // 4. Plain Claude model with incompatible board effort (`chat_effort: 'max'` on `claude-haiku-4-5-20251001` with no effort levels)
    vi.stubEnv('CLAUDE_CODE_EFFORT_LEVEL', 'max');
    const tHaiku = newTask(h.root, { title: 'Задача на Haiku 4.5' });
    const rHaiku = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tHaiku.id,
      agent: 'claude',
      model: 'claude-haiku-4-5-20251001',
    });
    expect(rHaiku.status).toBe(201);
    expect(agentOf(rHaiku.body.session)).toBe('claude');
    expect(rHaiku.body.session.profile).toBeUndefined();
    const spawnHaiku = h.pty.spawns.find((s) => s.id === rHaiku.body.session.session_id)!;
    expect(spawnHaiku.args).toContain('--model');
    expect(spawnHaiku.args[spawnHaiku.args.indexOf('--model') + 1]).toBe('claude-haiku-4-5-20251001');
    expect(spawnHaiku.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();

    // 5. Plain Claude model where board effort `max` IS supported (`claude-opus-4-6` without `--effort` inherits `chat_effort: 'max'`)
    const tOpus = newTask(h.root, { title: 'Задача на Opus 4.6' });
    const rOpus = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tOpus.id,
      agent: 'claude',
      model: 'claude-opus-4-6',
    });
    expect(rOpus.status).toBe(201);
    const spawnOpus = h.pty.spawns.find((s) => s.id === rOpus.body.session.session_id)!;
    expect(spawnOpus.args[spawnOpus.args.indexOf('--model') + 1]).toBe('claude-opus-4-6');
    expect(spawnOpus.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');

    // 6. Claude profile with instructions + explicit effort override
    const tProf = newTask(h.root, { title: 'Задача на профиле Claude' });
    const rProf = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProf.id,
      agent: 'claude',
      model: 'Claude Architect',
      effort: 'low',
    });
    expect(rProf.status).toBe(201);
    expect(rProf.body.session.profile).toBe('c1111111');
    const spawnProf = h.pty.spawns.find((s) => s.id === rProf.body.session.session_id)!;
    expect(spawnProf.args[spawnProf.args.indexOf('--model') + 1]).toBe('opus');
    expect(spawnProf.args).toContain('--append-system-prompt-file');
    expect(spawnProf.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');

    // 7. Provider model via `--provider` with incompatible board effort (`chat_effort: 'xhigh'` -> falls back to model default `high`)
    await api(h.srv.url, 'PATCH', ROUTES.settings, { chat_effort: 'xhigh' });
    const tProv = newTask(h.root, { title: 'Задача на провайдере Claude' });
    const rProv = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProv.id,
      agent: 'claude',
      model: 'shared/flux-pro',
      provider: 'Alpha Cloud',
    });
    expect(rProv.status).toBe(201);
    const spawnProv = h.pty.spawns.find((s) => s.id === rProv.body.session.session_id)!;
    expect(spawnProv.env.QED_PROVIDER).toBe(PROV_ALPHA.id);
    expect(spawnProv.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');

    // 8. Only `--agent claude` (when default `chat_agent` is `codex`) inherits Claude's board settings (`chat_model`, `chat_effort`)
    const tOnlyAgent = newTask(h.root, { title: 'Только --agent claude' });
    const rOnly = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tOnlyAgent.id,
      agent: 'claude',
    });
    expect(rOnly.status).toBe(201);
    const spawnOnly = h.pty.spawns.find((s) => s.id === rOnly.body.session.session_id)!;
    expect(spawnOnly.env.ANTHROPIC_MODEL).toBe('opus');
    expect(spawnOnly.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('xhigh');
  });

  it('Codex: explicit model/profile/provider/effort, board-default inheritance, incompatible-effort fallback, and strict refusal before mutation', async () => {
    const h = await makeHarness({
      chat_agent: 'claude',
      codex_model: 'gpt-6.3-astra',
      codex_effort: 'ultra',
    });

    // 1. Strict refusal: `gpt-6-luna` has no `ultra`; `shared/flux-pro` on provider has no `ultra`
    const badLuna = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'codex',
      model: 'gpt-6-luna',
      effort: 'ultra',
    });
    expect(badLuna.status).toBe(400);
    expect(badLuna.body.error).toMatch(/GPT-6 Luna.*предельная.*ultra/);
    expect(h.runner.calls.filter((c) => c[0] === 'start')).toEqual([]);

    const badProvUltra = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'codex',
      model: 'shared/flux-pro',
      provider: PROV_ALPHA.id,
      effort: 'ultra',
    });
    expect(badProvUltra.status).toBe(400);
    expect(h.runner.calls.filter((c) => c[0] === 'start')).toEqual([]);

    // 2. Only `--agent codex` inherits Codex board settings (`gpt-6.3-astra` + `ultra`)
    const tInherit = newTask(h.root, { title: 'Наследование настроек Codex' });
    const logsOut: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => void logsOut.push(a.join(' '));
    let sInherit: SessionInfo;
    try {
      sInherit = await openTask(tInherit.id, { port: h.srv.port, repo: h.root, agent: 'codex', now: true });
    } finally {
      console.log = origLog;
    }
    expect(sInherit).toMatchObject({ agent: 'codex', codex_model: 'gpt-6.3-astra', codex_effort: 'ultra' });
    expect(logsOut.some((l) => l.includes('запуск: Codex · модель gpt-6.3-astra · глубина ultra'))).toBe(true);

    // 3. `--agent codex --model gpt-6-luna` without `--effort` while board has `codex_effort: 'ultra'` -> falls back to Luna's default `medium`
    const tLuna = newTask(h.root, { title: 'Codex Luna без глубины' });
    const rLuna = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tLuna.id,
      agent: 'codex',
      model: 'gpt-6-luna',
    });
    expect(rLuna.status).toBe(201);
    expect(rLuna.body.session).toMatchObject({ agent: 'codex', codex_model: 'gpt-6-luna', codex_effort: 'medium' });
    expect(rLuna.body.session.profile).toBeUndefined();

    // 4. `--agent codex --model gpt-6-bare` (no effort regulation) without `--effort` -> clears effort (no stale `ultra`)
    const tBare = newTask(h.root, { title: 'Codex Bare без регулировки' });
    const rBare = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tBare.id,
      agent: 'codex',
      model: 'gpt-6-bare',
    });
    expect(rBare.status).toBe(201);
    expect(rBare.body.session.codex_model).toBe('gpt-6-bare');
    expect(rBare.body.session.codex_effort).toBeUndefined();

    // 5. Codex profile (`Codex Fast`) with instructions + explicit effort override
    const tProf = newTask(h.root, { title: 'Профиль Codex' });
    const rProf = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProf.id,
      agent: 'codex',
      model: 'd1111111',
      effort: 'xhigh',
    });
    expect(rProf.status).toBe(201);
    expect(rProf.body.session).toMatchObject({ agent: 'codex', profile: 'd1111111', codex_model: 'gpt-6-luna', codex_effort: 'xhigh' });
    const startProf = h.codexStarts.find((s) => s.id === rProf.body.session.session_id)!;
    expect(String(startProf.params.developerInstructions ?? '')).toContain('Инструкции Codex Fast.');

    // 6. Codex provider model via `--provider`
    const tProv = newTask(h.root, { title: 'Провайдер Codex' });
    const rProv = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProv.id,
      agent: 'codex',
      model: 'shared/flux-pro',
      provider: 'Beta Gateway',
      effort: 'low',
    });
    expect(rProv.status).toBe(201);
    expect(rProv.body.session).toMatchObject({
      agent: 'codex',
      codex_model: 'shared/flux-pro',
      codex_provider: PROV_BETA.id,
      codex_effort: 'low',
    });
  });

  it('Antigravity: explicit model, verbal name, auto-inferred engine without --agent, incompatible-effort fallback, profile & provider, strict refusal', async () => {
    const h = await makeHarness({
      chat_agent: 'claude',
      agy_model: 'gemini-4-neon',
      agy_effort: 'xhigh',
    });

    // 1. Strict refusals before mutation: Carbon has no xhigh, Neon has no ultra
    const badCarbon = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'antigravity',
      model: 'gemini-4-carbon',
      effort: 'xhigh',
    });
    expect(badCarbon.status).toBe(400);
    expect(badCarbon.body.error).toMatch(/Carbon.*очень высокая.*xhigh/);
    expect(h.runner.calls.filter((c) => c[0] === 'start')).toEqual([]);

    const badSuffix = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'antigravity',
      model: 'gemini-4-carbon-xhigh',
    });
    expect(badSuffix.status).toBe(400);

    const badUltra = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: 'T-002',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'ultra',
    });
    expect(badUltra.status).toBe(400);

    // 2. Auto-infer Antigravity WITHOUT `--agent` when model belongs uniquely to Antigravity («на Неоне с высоким размышлением»)
    const tInfer = newTask(h.root, { title: 'Автовыбор Antigravity по модели' });
    const origLog = console.log;
    console.log = () => {};
    let sInfer: SessionInfo;
    try {
      sInfer = await openTask(tInfer.id, {
        port: h.srv.port,
        repo: h.root,
        model: 'Gemini 4 Neon',
        effort: 'high',
        now: true,
        json: true,
      });
    } finally {
      console.log = origLog;
    }
    expect(sInfer).toMatchObject({ agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'high' });

    // 2b. `--effort` alone with `--agent antigravity`: validates strictly against board's `agy_model` (`gemini-4-neon`) and overrides `agy_effort`
    const tAgyEffOnly = newTask(h.root, { title: 'Только глубина Antigravity' });
    const okAgyEff = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tAgyEffOnly.id,
      agent: 'antigravity',
      effort: 'low',
    });
    expect(okAgyEff.status).toBe(201);
    expect(okAgyEff.body.session).toMatchObject({ agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'low' });

    // 3. Only `--agent antigravity` inherits Antigravity board settings (`gemini-4-neon` + `xhigh`)
    const tOnly = newTask(h.root, { title: 'Только --agent antigravity' });
    const rOnly = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tOnly.id,
      agent: 'antigravity',
    });
    expect(rOnly.status).toBe(201);
    expect(rOnly.body.session).toMatchObject({ agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'xhigh' });

    // 4. `--agent antigravity --model gemini-4-carbon` without `--effort` while board has `agy_effort: 'xhigh'` -> falls back to Carbon's default (`medium`)
    const tCarbon = newTask(h.root, { title: 'Carbon без глубины' });
    const rCarbon = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tCarbon.id,
      agent: 'antigravity',
      model: 'gemini-4-carbon',
    });
    expect(rCarbon.status).toBe(201);
    expect(rCarbon.body.session).toMatchObject({ agent: 'antigravity', agy_model: 'gemini-4-carbon', agy_effort: 'medium' });

    // 5. Antigravity profile & QED provider
    const tProf = newTask(h.root, { title: 'Профиль Antigravity' });
    const rProf = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProf.id,
      model: 'a1111111',
    });
    expect(rProf.status).toBe(201);
    expect(rProf.body.session).toMatchObject({ agent: 'antigravity', profile: 'a1111111', agy_model: 'gemini-4-neon', agy_effort: 'xhigh' });

    const tProv = newTask(h.root, { title: 'Провайдер Antigravity' });
    const rProv = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tProv.id,
      agent: 'antigravity',
      model: 'shared/flux-pro',
      provider: 'Alpha Cloud',
      effort: 'max',
    });
    expect(rProv.status).toBe(201);
    expect(rProv.body.session).toMatchObject({
      agent: 'antigravity',
      agy_model: 'shared/flux-pro',
      agy_provider: PROV_ALPHA.id,
      agy_effort: 'max',
    });
  });

  it('preserves live conflicts, idle wake vs override, paused resume (including Codex T-231 provider rules), new chat overrides, and deferred tasks', async () => {
    const h = await makeHarness({
      chat_agent: 'claude',
      codex_model: 'gpt-6.3-astra',
      codex_effort: 'high',
    });

    // 1. Live session conflicts: no overrides -> 200; same agent + override -> 409; other agent -> 409
    const tLive = newTask(h.root, { title: 'Живая сессия' });
    const first = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, { task: tLive.id, agent: 'claude' });
    expect(first.status).toBe(201);
    expect((await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, { task: tLive.id })).status).toBe(200);
    expect((await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, { task: tLive.id, agent: 'claude' })).status).toBe(200);
    const sameAgentOverride = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tLive.id,
      agent: 'claude',
      model: 'sonnet',
    });
    expect(sameAgentOverride.status).toBe(409);
    const otherAgentInferred = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tLive.id,
      model: 'gemini-4-neon',
    });
    expect(otherAgentInferred.status).toBe(409);
    expect(otherAgentInferred.body.error).toContain('Antigravity');

    // 2. Paused Codex session on provider PROV_ALPHA:
    //    - reopening with `--effort low` resumes the SAME thread and keeps `codex_provider: PROV_ALPHA.id` (T-231);
    //    - reopening with native Codex model (different provider `null`) starts a FRESH conversation cleanly.
    const tCodexPaused = newTask(h.root, { title: 'Пауза Codex на провайдере' });
    const prevSid = randomUUID();
    const prevThread = 'thr-provider-1';
    const stamp = new Date().toISOString();
    writeTask(h.root, { ...readTask(h.root, tCodexPaused.id), status: 'doing', sessions: [prevSid] });
    writeSession(h.root, {
      session_id: prevSid,
      task: tCodexPaused.id,
      agent: 'codex',
      codex_thread: prevThread,
      codex_model: 'shared/flux-pro',
      codex_provider: PROV_ALPHA.id,
      codex_effort: 'high',
      state: 'ended',
      started: stamp,
      updated: stamp,
      cwd: h.root,
    });
    const rResumeSameProv = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tCodexPaused.id,
      effort: 'low',
    });
    expect(rResumeSameProv.status).toBe(201);
    expect(rResumeSameProv.body.session).toMatchObject({
      session_id: prevSid,
      agent: 'codex',
      codex_thread: prevThread,
      codex_model: 'shared/flux-pro',
      codex_provider: PROV_ALPHA.id,
      codex_effort: 'low',
    });
    // End it and reopen with a DIFFERENT provider (`null` = native Codex `gpt-6-luna`) -> fresh conversation
    await api(h.srv.url, 'DELETE', `${ROUTES.sessions}/${prevSid}`);
    const rSwitchProv = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tCodexPaused.id,
      agent: 'codex',
      model: 'gpt-6-luna',
      effort: 'high',
    });
    expect(rSwitchProv.status).toBe(201);
    expect(rSwitchProv.body.session.session_id).not.toBe(prevSid);
    expect(rSwitchProv.body.session).toMatchObject({ agent: 'codex', codex_model: 'gpt-6-luna', codex_effort: 'high' });
    expect(rSwitchProv.body.session.codex_provider).toBeUndefined();

    // 3. Idle-asleep task session: opening WITH `--effort` must NOT bypass override via `wakeIdleSession`
    const tIdle = newTask(h.root, { title: 'Спящая задача' });
    const idleSid = randomUUID();
    writeTask(h.root, { ...readTask(h.root, tIdle.id), status: 'doing', sessions: [idleSid] });
    const idleInfo: SessionInfo = {
      session_id: idleSid,
      task: tIdle.id,
      agent: 'codex',
      codex_thread: 'thr-idle-1',
      codex_model: 'gpt-6.3-astra',
      codex_effort: 'low',
      state: 'ended',
      end_reason: END_REASON_IDLE,
      started: stamp,
      updated: stamp,
      cwd: h.root,
      cols: 120,
      rows: 30,
      worktree: false,
    };
    h.srv.app.sessions.register(idleInfo, h.root);
    writeSession(h.root, idleInfo);
    const wakeSpy = vi.spyOn(h.srv.app, 'wakeIdleSession');
    const rIdleOverride = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tIdle.id,
      effort: 'xhigh',
    });
    expect(rIdleOverride.status).toBe(201);
    expect(wakeSpy).not.toHaveBeenCalled();
    expect(rIdleOverride.body.session).toMatchObject({
      session_id: idleSid,
      agent: 'codex',
      codex_thread: 'thr-idle-1',
      codex_effort: 'xhigh',
    });

    // 4. New chat (`task: null`) accepts one-shot model/effort; resuming past chat rejects model/effort with 400
    const rChat = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: null,
      loose: false,
      model: 'gemini-4-neon',
      effort: 'high',
    });
    expect(rChat.status).toBe(201);
    expect(rChat.body.session).toMatchObject({ task: null, agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'high' });
    const badResumeChat = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: null,
      resume: rChat.body.session.session_id,
      effort: 'low',
    });
    expect(badResumeChat.status).toBe(400);

    // 5. Deferred task (`timer: true`) without overrides still works cleanly
    const tDef = newTask(h.root, { title: 'Отложенная задача' });
    writeTask(h.root, { ...readTask(h.root, tDef.id), start_at: '2026-12-30T18:00:00+03:00' });
    const rDef = await api<CreateSessionResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tDef.id,
      timer: true,
    } satisfies CreateSessionRequest);
    expect(rDef.status).toBe(201);
    expect(h.runner.calls.at(-1)).toContain('--timer');

    // 6. Full CLI argv through `buildProgram()` (`qed open T-NNN --agent --model --provider --effort --now --json`)
    const tCli = newTask(h.root, { title: 'Запуск через buildProgram' });
    const cliOut: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => void cliOut.push(a.join(' '));
    try {
      const program = buildProgram();
      program.exitOverride();
      await program.parseAsync([
        'node',
        'qed',
        '--repo',
        h.root,
        'open',
        tCli.id,
        '--port',
        String(h.srv.port),
        '--agent',
        'codex',
        '--model',
        'shared/flux-pro',
        '--provider',
        'Alpha Cloud',
        '--effort',
        'max',
        '--now',
        '--json',
      ]);
    } finally {
      console.log = origLog;
    }
    const parsed = JSON.parse(cliOut.at(-1)!) as SessionInfo;
    expect(parsed).toMatchObject({
      task: tCli.id,
      agent: 'codex',
      codex_model: 'shared/flux-pro',
      codex_provider: PROV_ALPHA.id,
      codex_effort: 'max',
    });

    // 7. Worktree mode: strict rejection BEFORE creating worktree or git branch
    const cfgPath = path.join(h.root, '.qed', 'config.yaml');
    fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('mode: shared', 'mode: worktree'));
    const tWt = newTask(h.root, { title: 'Отказ до создания worktree' });
    const beforeStarts = h.runner.calls.filter((c) => c[0] === 'start').length;
    const badWt = await api<ErrorResponse>(h.srv.url, 'POST', ROUTES.sessions, {
      task: tWt.id,
      agent: 'codex',
      model: 'gpt-6-luna',
      effort: 'ultra',
    });
    expect(badWt.status).toBe(400);
    expect(h.runner.calls.filter((c) => c[0] === 'start').length).toBe(beforeStarts);
    expect(fs.existsSync(worktreePath(h.root, tWt.id))).toBe(false);
    expect(readTask(h.root, tWt.id).status).toBe('backlog');
  });
});
