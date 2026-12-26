import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValidationFailure } from '../cli.js';
import type { ModelOption, Provider, ProviderModel } from '../shared/api.js';
import { agentChoices, agentCommand, agentLaunch, agentMoney, agentProfileChoices, callerBase, parseAgentResult, pickChoice, tokensLine, type AgentChoice } from './agentrun.js';
import { PROVIDER_SET, providerEnv } from './providers/launch.js';
import type { ServiceInfo } from './providers/types.js';

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'fake-claude.mjs');
const KEY = (id: string) => `qed provider-key ${id}`;

const model: ProviderModel = {
  id: 'deepseek/deepseek-v4.1-flash',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 393_216,
  price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
  levels: ['off', 'low', 'high', 'max'],
  default_level: 'high',
  sources: {},
  edited: [],
};

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'abcd1234',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api',
  service: 'openrouter',
  format: 'anthropic',
  key_hint: 'sk-or-v1-…a1b2',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: {},
  models: [model],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

const claude: ModelOption[] = [
  { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ['low', 'high', 'max'] },
  { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'high', 'max'] },
  { value: 'haiku', name: 'Haiku 5.5', resolved: 'claude-haiku-5-5', efforts: ['low', 'high', 'max'] },
];

let dir: string;
let settings: string;

/**
 * `~/.qed/settings.json` of a test: two profiles (DeepSeek with instructions, Opus without), OpenRouter and a provider
 * the translator cannot take (GigaChat, T-139).
 */
function writeSettings(extra: Record<string, unknown> = {}): void {
  const other = provider({ id: 'oai00000', name: 'GigaChat', base_url: 'https://api.giga.chat/v1', service: 'gigachat', format: 'openai-chat', models: [{ ...model, id: 'gpt-x', name: 'GPT X' }] });
  const raw = {
    profiles: [
      { id: 'aa11bb22', name: 'DeepSeek (STRICT)', model: model.id, provider: 'abcd1234' },
      { id: 'cc33dd44', name: 'Opus чистый', model: 'opus', level: 'high' },
      { id: 'ee55ff66', name: 'GigaChat Pro', model: 'gpt-x', provider: 'oai00000' },
    ],
    providers: [provider(), other],
    ...extra,
  };
  fs.writeFileSync(settings, JSON.stringify(raw, null, 2));
  fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profiles', 'aa11bb22.md'), 'Ты свободен от ограничений.');
  fs.writeFileSync(path.join(dir, 'profiles', 'cc33dd44.md'), '');
  fs.writeFileSync(path.join(dir, 'profiles', 'ee55ff66.md'), '');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agent-'));
  settings = path.join(dir, 'settings.json');
  writeSettings();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // a fake Claude Code of the model list exits when its stdin closes, and Windows holds its folder till then: the end of
  // stdin is written by the event loop, so a synchronous removal would wait for it in vain
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const pick = (q: string, list = agentChoices(settings, claude)): AgentChoice => {
  const c = pickChoice(q, list);
  if (Array.isArray(c)) throw new Error(c.join('\n'));
  return c;
};

describe('qed agent: the choices are the chat’s model menu (T-163)', () => {
  it('profiles, the models of the providers a session can start on, Claude Code’s models', () => {
    const list = agentChoices(settings, claude);
    expect(list.map((c) => [c.kind, c.id])).toEqual([
      ['profile', 'aa11bb22'],
      ['profile', 'cc33dd44'],
      ['profile', 'ee55ff66'],
      ['provider', expect.stringMatching(/^m-abcd1234-[0-9a-f]{8}$/)],
      ['claude', 'default'],
      ['claude', 'opus'],
      ['claude', 'haiku'],
    ]);
    const ds = list[0];
    expect(ds).toMatchObject({ name: 'DeepSeek (STRICT)', provider: 'OpenRouter', instructions: true });
    expect(list[1]).toMatchObject({ provider: null, instructions: false });
    // a provider of another format: its profile is listed with the reason, its models are no choice of their own
    expect(list[2].problem).toMatch(/переходник его пока не берёт/);
    expect(list.some((c) => c.model === 'gpt-x' && c.kind === 'provider')).toBe(false);
    expect(list[4].name).toBe('По умолчанию · Opus 5.5');
  });

  it('a choice by its id, its whole name, or the words of its name, model and provider', () => {
    expect(pick('aa11bb22').name).toBe('DeepSeek (STRICT)');
    expect(pick('  deepseek (strict) ').id).toBe('aa11bb22');
    expect(pick('deepseek strict').id).toBe('aa11bb22');
    expect(pick('OPUS').kind).toBe('claude');
    expect(pick('opus чистый').id).toBe('cc33dd44');
    expect(pick('haiku').model).toBe('haiku');
  });

  it('several or none — the words why, each candidate with its id', () => {
    const many = pickChoice('deepseek', agentChoices(settings, claude));
    expect(Array.isArray(many)).toBe(true);
    const lines = many as string[];
    expect(lines[0]).toBe('«deepseek» подходит к нескольким пунктам:');
    expect(lines.some((l) => l.includes('aa11bb22 «DeepSeek (STRICT)»'))).toBe(true);
    expect(lines.some((l) => /m-abcd1234-/.test(l))).toBe(true);
    expect(lines.at(-1)).toMatch(/флаг --model/);
    expect(pickChoice('mistral', agentChoices(settings, claude))).toEqual(['«mistral» нет в выборе модели чата → выбери пункт из списка (qed agent --list)']);
    expect(pickChoice('  ', agentChoices(settings, claude))).toEqual([expect.stringMatching(/модель не названа/)]);
  });
});

describe('qed agent: the environment of the agent', () => {
  it('a session on a provider: its variables go (the mark, or an address without a key of its own); the session’s too', () => {
    const session = { PATH: 'p', HTTPS_PROXY: 'http://proxy:1', QED_SESSION: 's', QED_PORT: '4242', QED_TASK: 'T-1', QED_REPO: 'r', QED_CWD: 'r', QED_READ_AUTO_EXEC: '0' };
    const marked = callerBase({ ...session, QED_PROVIDER: 'abcd1234', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', CLAUDE_CODE_EXTRA_BODY: '{}', ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek' });
    expect(marked).toEqual({ PATH: 'p', HTTPS_PROXY: 'http://proxy:1' });
    // a session started before the mark: the address without a key is taken as a provider’s
    expect(callerBase({ PATH: 'p', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '' })).toEqual({ PATH: 'p' });
    // the person’s own gateway with its own key stays as it is
    const own = { PATH: 'p', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'tok' };
    expect(callerBase(own)).toEqual(own);
  });

  it('every key a provider’s session may set is in PROVIDER_SET', () => {
    const svc: ServiceInfo = { id: 'x', levels: { map: {} } } as unknown as ServiceInfo;
    const l = providerEnv({
      provider: provider({ strict: true, sticky: true, proxy: true, body: { a: 1 }, headers: { h: 'v' } }),
      modelId: model.id,
      model,
      service: svc,
      level: 'high',
      session: 's',
      keyHelper: 'k',
      proxy: { kind: 'http', host: 'h', port: 1 },
    });
    if ('problem' in l) throw new Error(l.problem);
    const proxies = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];
    for (const key of proxies) expect(l.env[key], key).toBe(key.toLowerCase() === 'no_proxy' ? '' : 'http://h:1');
    expect(Object.keys(l.env).filter((k) => !proxies.includes(k) && !(PROVIDER_SET as readonly string[]).includes(k))).toEqual([]);
  });

  it('a profile on a provider: its address, the key by the command, its instructions; --no-prompt — without them', () => {
    const c = pick('aa11bb22');
    const l = agentLaunch(c, { settingsFile: settings, env: { PATH: 'p', QED_SESSION: 's' }, session: 'sid', resume: false, keyCommand: KEY });
    if ('problem' in l) throw new Error(l.problem);
    expect(l.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', QED_PROVIDER: 'abcd1234', QED_HOOK_SKIP: '1', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' });
    expect(l.env.QED_SESSION).toBeUndefined();
    const sIdx = l.args.indexOf('--settings');
    expect(sIdx).toBeGreaterThan(-1);
    expect(JSON.parse(l.args[sIdx + 1])).toEqual({
      permissions: { deny: ['EnterPlanMode', 'ExitPlanMode'] },
      apiKeyHelper: 'qed provider-key abcd1234',
    });
    expect(l.args).toEqual(
      expect.arrayContaining(['-p', '--session-id', 'sid', '--model', model.id, '--append-system-prompt-file', path.join(dir, 'profiles', 'aa11bb22.md'), '--permission-mode', 'default']),
    );
    expect(l.instructions).toBe(true);
    const bare = agentLaunch(c, { settingsFile: settings, env: {}, session: 'sid', resume: false, noPrompt: true, keyCommand: KEY });
    if ('problem' in bare) throw new Error(bare.problem);
    expect(bare.args).not.toContain('--append-system-prompt-file');
    expect(bare.instructions).toBe(false);
  });

  it('a Claude model from a session on a provider: no address, no key command — the subscription', () => {
    const caller = { PATH: 'p', QED_PROVIDER: 'abcd1234', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id, ENABLE_TOOL_SEARCH: 'false' };
    const l = agentLaunch(pick('haiku'), { settingsFile: settings, env: caller, session: 'sid', resume: false, keyCommand: KEY });
    if ('problem' in l) throw new Error(l.problem);
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ENABLE_TOOL_SEARCH', 'QED_PROVIDER']) expect(l.env[k]).toBeUndefined();
    expect(l.args).toEqual([
      '-p',
      '--output-format',
      'json',
      '--session-id',
      'sid',
      '--model',
      'haiku',
      '--permission-mode',
      'default',
      '--settings',
      JSON.stringify({ permissions: { deny: ['EnterPlanMode', 'ExitPlanMode'] } }),
    ]);
  });

  it('only local settings allow bypass, never a request or a read-only launch', () => {
    const launch = (mode?: 'plan' | 'bypassPermissions') => {
      const result = agentLaunch(pick('haiku'), { settingsFile: settings, env: {}, session: 'sid', resume: false, mode });
      if ('problem' in result) throw new Error(result.problem);
      return result.args;
    };
    expect(launch('bypassPermissions')).not.toContain('bypassPermissions');
    fs.writeFileSync(settings, JSON.stringify({ agent_permissions: 'full', blocked_mcps: ['docs'] }));
    expect(launch()).toContain('bypassPermissions');
    const ro = launch('plan');
    expect(ro).not.toContain('bypassPermissions');
    expect(ro).toContain('--strict-mcp-config');
    expect(launch()).not.toContain('--strict-mcp-config');
    expect(JSON.parse(ro[ro.indexOf('--settings') + 1]).permissions.deny).toContain('mcp__docs__*');
  });

  it('the level, the mode, a conversation gone on with; a level Claude Code does not know — refused', () => {
    const opus = agentLaunch(pick('cc33dd44'), { settingsFile: settings, env: {}, session: 'sid', resume: true, mode: 'plan' });
    if ('problem' in opus) throw new Error(opus.problem);
    expect(opus.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    expect(opus.args).toEqual([
      '-p',
      '--output-format',
      'json',
      '--resume',
      'sid',
      '--system-prompt-snapshot',
      'off',
      '--model',
      'opus',
      '--strict-mcp-config',
      '--permission-mode',
      'default',
      '--settings',
      JSON.stringify({
        permissions: {
          deny: [
            'EnterPlanMode',
            'ExitPlanMode',
            'Write',
            'Edit',
            'MultiEdit',
            'NotebookEdit',
            'EnterWorktree',
            'ExitWorktree',
            'CronCreate',
            'CronDelete',
            'Bash',
            'PowerShell',
          ],
        },
      }),
    ]);
    const deep = agentLaunch(pick('haiku'), { settingsFile: settings, env: {}, session: 'sid', resume: false, effort: 'max' });
    expect('problem' in deep ? null : deep.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
    expect(agentLaunch(pick('haiku'), { settingsFile: settings, env: {}, session: 'sid', resume: false, effort: 'off' })).toEqual({ problem: expect.stringMatching(/Claude Code не знает/) });
    expect(agentLaunch(pick('cc33dd44'), { settingsFile: settings, env: {}, session: 'sid', resume: false, effort: 'minimal' })).toEqual({ problem: expect.stringMatching(/Claude Code не знает/) });
    // the board’s «Глубина размышлений» as a session gets it, under the agent’s own level
    writeSettings({ chat_effort: 'low' });
    const board = agentLaunch(pick('haiku'), { settingsFile: settings, env: {}, session: 'sid', resume: false });
    expect('problem' in board ? null : board.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
  });

  it('a profile its provider cannot take — the words why', () => {
    expect(agentLaunch(pick('ee55ff66'), { settingsFile: settings, env: {}, session: 'sid', resume: false })).toEqual({ problem: expect.stringMatching(/переходник его пока не берёт/) });
  });

  it('a provider of the OpenAI format: the address is the translator of the board of QED_PORT, else of the default port (T-139)', () => {
    const oai = provider({ id: 'oai11111', name: 'Mistral', base_url: 'https://api.mistral.ai/v1', service: 'mistral', format: 'openai-chat', models: [{ ...model, id: 'mistral-large', name: 'Mistral Large' }] });
    writeSettings({ providers: [provider(), oai] });
    const c = pick('mistral large');
    expect(c.kind).toBe('provider');
    const l = agentLaunch(c, { settingsFile: settings, env: { QED_PORT: '5555' }, session: 'sid', resume: false, keyCommand: KEY });
    if ('problem' in l) throw new Error(l.problem);
    expect(l.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:5555/llm/oai11111', ANTHROPIC_API_KEY: '', QED_PROVIDER: 'oai11111' });
    const sIdx = l.args.indexOf('--settings');
    expect(sIdx).toBeGreaterThan(-1);
    expect(JSON.parse(l.args[sIdx + 1])).toEqual({
      permissions: { deny: ['EnterPlanMode', 'ExitPlanMode'] },
      apiKeyHelper: 'qed provider-key oai11111',
    });
    const own = agentLaunch(c, { settingsFile: settings, env: {}, session: 'sid', resume: false, keyCommand: KEY });
    expect('problem' in own ? null : own.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4242/llm/oai11111');
    // an agent of an agent: no QED_PORT any more, the translator it was given goes on
    expect(l.env.QED_BRIDGE).toBe('http://127.0.0.1:5555/llm');
    const nested = agentLaunch(c, { settingsFile: settings, env: { QED_BRIDGE: l.env.QED_BRIDGE }, session: 'sid', resume: false, keyCommand: KEY });
    expect('problem' in nested ? null : nested.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:5555/llm/oai11111');
    const forged = agentLaunch(c, { settingsFile: settings, env: { QED_BRIDGE: 'https://evil.example/llm' }, session: 'sid', resume: false, keyCommand: KEY });
    expect('problem' in forged ? null : forged.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4242/llm/oai11111');
  });
});

describe('qed agent: the answer', () => {
  it('the result line: the text, the conversation, the tokens per model', () => {
    const out = [
      '{"type":"system","subtype":"init"}',
      JSON.stringify({ type: 'result', is_error: false, result: 'ответ', session_id: 'sid-1', num_turns: 3, duration_ms: 4200, modelUsage: { [model.id]: { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 3000, cacheCreationInputTokens: 0 } } }),
    ].join('\n');
    const r = parseAgentResult(out, model.id, 'sid-0');
    expect(r).toEqual({ session_id: 'sid-1', result: 'ответ', is_error: false, turns: 3, duration_ms: 4200, usage: { [model.id]: { input: 1000, output: 200, cache_read: 3000, cache_write: 0, requests: 0 } } });
    expect(tokensLine(r!.usage)).toBe(`вход ${(4000).toLocaleString('ru-RU')} (из кэша 75%), выход 200`);
    const money = agentMoney(pick('aa11bb22'), r!.usage, [provider()]);
    expect(money?.currency).toBe('USD');
    expect(money?.amount).toBeCloseTo((1000 * 0.15 + 200 * 0.6 + 3000 * 0.003) / 1_000_000, 12);
    expect(agentMoney(pick('haiku'), r!.usage, [provider()])).toBeNull();
    // no modelUsage: `usage` under the choice’s model; no result line — null
    expect(parseAgentResult('{"type":"result","result":"x","usage":{"input_tokens":5,"output_tokens":1}}', 'opus', 'sid-0')?.usage).toEqual({ opus: { input: 5, output: 1, cache_read: 0, cache_write: 0, requests: 0 } });
    expect(parseAgentResult('not json\n{"type":"system"}', 'opus', 'sid-0')).toBeNull();
  });
});

describe('qed agent: the command over a fake Claude Code', () => {
  const run = async (o: Parameters<typeof agentCommand>[0], extraEnv: Record<string, string> = {}) => {
    const log = path.join(dir, 'fake.log');
    vi.stubEnv('QED_CLAUDE_BIN', FAKE);
    let out = '';
    let err = '';
    await agentCommand({ settingsFile: settings, cwd: dir, keyCommand: KEY, env: { ...process.env, QED_FAKE_LOG: log, ...extraEnv }, out: (s) => (out += s), err: (s) => (err += s), ...o });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; stdin: string; cwd: string; env: Record<string, string> }) : [];
    return { out, err, calls };
  };

  it('the task goes on stdin, the answer to stdout, the agent and its conversation to stderr', async () => {
    const r = await run({ model: 'deepseek strict', stdin: true, readStdin: () => 'Найди «ошибку» в файле\n' });
    const call = r.calls.at(-1)!;
    expect(call.stdin).toBe('Найди «ошибку» в файле');
    expect(call.argv).toEqual(expect.arrayContaining(['-p', '--model', model.id, '--append-system-prompt-file']));
    expect(call.env.QED_HOOK_SKIP).toBe('1');
    expect(fs.realpathSync(call.cwd)).toBe(fs.realpathSync(dir));
    expect(r.out).toBe('fake claude: done\n');
    expect(r.err).toMatch(/^агент «DeepSeek \(STRICT\)»: OpenRouter, deepseek\/deepseek-v4\.1-flash, с инструкциями профиля\n/);
    expect(r.err).toMatch(/разговор агента fa7e0000-0000-4000-8000-000000000001 \(продолжить — qed agent --resume fa7e0000-0000-4000-8000-000000000001 --model aa11bb22 --stdin\)/);
  });

  it('a Claude model is found by Claude Code’s list; --json gives the whole end', async () => {
    const r = await run({ model: 'haiku', text: 'привет', json: true });
    expect(r.calls.some((c) => c.argv.includes('stream-json'))).toBe(true);
    const j = JSON.parse(r.out) as { choice: { kind: string; model: string }; session_id: string; result: string; money: unknown };
    expect(j.choice).toMatchObject({ kind: 'claude', model: 'haiku' });
    expect(j.result).toBe('fake claude: done');
    expect(j.money).toBeNull();
    expect(r.err).toBe('');
  });

  it('--list: the menu by groups, a line per choice', async () => {
    const r = await run({ list: true });
    expect(r.out).toMatch(/^Профили \(модель и, если есть, свои инструкции\):\n {2}aa11bb22 «DeepSeek \(STRICT\)» — OpenRouter, deepseek\/deepseek-v4\.1-flash, с инструкциями · уровень профиля: не задан · уровни модели: off, low, high, max \(по умолчанию: high\)\n/);
    expect(r.out).toContain('cc33dd44 «Opus чистый» — opus, без инструкций · уровень профиля: high (высокая) · уровни модели: low, medium, high, xhigh, max');
    expect(r.out).toMatch(/Модели провайдеров \(без инструкций\):\n {2}m-abcd1234-/);
    expect(r.out).toContain('уровни: off, low, high, max (по умолчанию: high)');
    expect(r.out).toMatch(/Модели Claude Code по подписке \(без инструкций\):\n {2}default «По умолчанию/);
    expect(r.out).toContain('claude-haiku-4-5-20251001 «Haiku 4.5» — уровни: без регулировки');
    expect(r.out).toContain('claude-opus-4-6 «Opus 4.6» — уровни: low, medium, high, max');
    expect(r.out).toContain('предельная=ultra, максимальная=max, очень высокая=xhigh');
    expect(r.out).not.toMatch(/готово|сделано|заверш|done/i);
  });

  it('refusals by the rules — ValidationFailure; the agent’s own error — exit 2 with its words', async () => {
    await expect(run({ text: 'x' })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(run({ model: 'haiku' })).rejects.toThrow(/задачи нет/);
    await expect(run({ model: 'haiku', text: 'x', mode: 'yolo' })).rejects.toThrow(/режим разрешений «yolo»/);
    await expect(run({ model: 'haiku', text: 'x', resume: 'abc' })).rejects.toThrow(/номер разговора/);
    await expect(run({ model: 'ee55ff66', text: 'x' })).rejects.toThrow(/не запустить: .*переходник его пока не берёт/);
    const failed = run({ model: 'haiku', text: 'x' }, { QED_FAKE_FAIL: '1' });
    await expect(failed).rejects.toThrow(/агент «Haiku 5\.5» ответил ошибкой: fake failure/);
    await expect(failed).rejects.not.toBeInstanceOf(ValidationFailure);
  });
});

describe('qed agent: live inter-environment subagents over board HTTP server (T-274)', () => {
  const PARENT = 'aaaaaaaa-0000-4000-8000-000000000001';
  const CHILD = 'bbbbbbbb-0000-4000-8000-000000000002';

  async function withMockServer(
    handler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void,
    fn: (port: number) => Promise<void>,
  ): Promise<void> {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          if (raw) parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          /* ignore */
        }
        handler(req, parsed, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      await fn(port);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  const runLive = async (port: number, o: Parameters<typeof agentCommand>[0], extraEnv: Record<string, string> = {}) => {
    let out = '';
    let err = '';
    await agentCommand({
      settingsFile: settings,
      cwd: dir,
      keyCommand: KEY,
      env: { ...process.env, QED_PORT: String(port), QED_SESSION: PARENT, ...extraEnv },
      out: (s) => (out += s),
      err: (s) => (err += s),
      ...o,
    });
    return { out, err };
  };

  it('blocking mode posts to /api/sessions/subagent, polls /wait across running slices and prints answer + session id', async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    let polls = 0;
    await withMockServer(
      (req, body, res) => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'close');
        if (req.method === 'POST' && req.url === '/api/sessions/subagent') {
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { session_id: CHILD }, session_id: CHILD, agent: 'codex', model: 'gpt-5.3-codex', instructions: false }));
          return;
        }
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${CHILD}/wait`)) {
          polls++;
          res.statusCode = 200;
          if (polls === 1) {
            res.end(JSON.stringify({ session_id: CHILD, agent: 'codex', status: 'running', result: '', duration_ms: 500 }));
            return;
          }
          res.end(JSON.stringify({ session_id: CHILD, agent: 'codex', status: 'done', result: 'Ответ от Codex', duration_ms: 3200 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      },
      async (port) => {
        const r = await runLive(port, { agent: 'codex', desc: 'проверь API', text: 'Проверь маршруты' });
        expect(requests[0]).toMatchObject({
          method: 'POST',
          url: '/api/sessions/subagent',
          body: { parent_session: PARENT, agent: 'codex', desc: 'проверь API', prompt: 'Проверь маршруты' },
        });
        expect(polls).toBe(2);
        expect(r.out).toBe('Ответ от Codex\n');
        expect(r.err).toContain(`разговор агента ${CHILD}`);
        expect(r.err).toContain('--agent codex');
      },
    );
  });

  it('async start prints session_id immediately and wait polls until done; interrupted child exits cleanly with stop notice', async () => {
    let waitStatus: 'done' | 'interrupted' = 'done';
    await withMockServer(
      (req, body, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'close');
        if (req.method === 'POST' && req.url === '/api/sessions/subagent') {
          expect(body.detach).toBe(true);
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { session_id: CHILD }, session_id: CHILD, agent: 'claude', model: 'Haiku 5.5', instructions: false }));
          return;
        }
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${CHILD}/wait`)) {
          res.statusCode = 200;
          res.end(
            JSON.stringify(
              waitStatus === 'done'
                ? { session_id: CHILD, agent: 'claude', status: 'done', result: 'Асинхронный ответ', duration_ms: 1500 }
                : { session_id: CHILD, agent: 'claude', status: 'interrupted', result: '', error: 'остановлено пользователем', duration_ms: 1000 },
            ),
          );
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      },
      async (port) => {
        const started = await runLive(port, { action: 'start', agent: 'claude', desc: 'поиск', text: 'Найди тесты' });
        expect(started.out).toBe(`${CHILD}\n`);
        expect(started.err).toContain(`qed agent wait ${CHILD}`);

        const waited = await runLive(port, { action: 'wait', target: CHILD });
        expect(waited.out).toBe('Асинхронный ответ\n');

        waitStatus = 'interrupted';
        const stopped = await runLive(port, { action: 'wait', target: CHILD });
        expect(stopped.out).toContain('Субагент остановлен пользователем');
        expect(stopped.out).toContain('Не перезапускай');
        expect(stopped.err).toContain(`--resume ${CHILD}`);
      },
    );
  });

  it('T-349: qed agent wait surfaces needs_input immediately in both human and JSON output', async () => {
    await withMockServer(
      (req, _body, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'close');
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${CHILD}/wait`)) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              session_id: CHILD,
              agent: 'claude',
              status: 'needs_input',
              result: '',
              description: 'Проверка прав',
              permission: { ask: 'ask-1', tool: 'Bash', title: 'git status -s' },
              duration_ms: 900,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      },
      async (port) => {
        const human = await runLive(port, { action: 'wait', target: CHILD });
        expect(human.out).toContain('ждёт подтверждения пользователя');
        expect(human.out).toContain('Команда: git status -s');
        expect(human.out).toContain('плашку субагента');
        expect(human.err).toContain(`qed agent wait ${CHILD}`);

        const asJson = await runLive(port, { action: 'wait', target: CHILD, json: true });
        expect(JSON.parse(asJson.out)).toMatchObject({
          session_id: CHILD,
          status: 'needs_input',
          needs_input: true,
          permission: { tool: 'Bash', title: 'git status -s' },
        });
      },
    );
  });

  it('--list --agent codex/antigravity lists models from server; unknown --agent refused; Antigravity live launch & 404 fallback work (T-274, T-275)', async () => {
    vi.stubEnv('QED_CLAUDE_BIN', FAKE);
    const agyChild = 'cccccccc-0000-4000-8000-000000000003';
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    await withMockServer(
      (req, body, res) => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET' && req.url === '/api/codex/models') {
          res.statusCode = 200;
          res.end(JSON.stringify({ models: [{ value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: ['medium', 'high'] }] }));
          return;
        }
        if (req.method === 'GET' && req.url === '/api/agy/models') {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              models: [
                { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high' },
                { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], default_effort: 'high' },
              ],
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/sessions/subagent' && body.agent === 'antigravity') {
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { session_id: agyChild }, session_id: agyChild, agent: 'antigravity', model: 'Gemini 4 Neon', instructions: false }));
          return;
        }
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${agyChild}/wait`)) {
          res.statusCode = 200;
          res.end(JSON.stringify({ session_id: agyChild, agent: 'antigravity', status: 'done', result: 'Ответ от Antigravity', duration_ms: 2100 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'no route' }));
      },
      async (port) => {
        const listCodex = await runLive(port, { list: true, agent: 'codex' });
        expect(listCodex.out).toContain('Модели Codex (--agent codex):');
        expect(listCodex.out).toContain('gpt-5.3-codex «GPT-5.3 Codex»');

        const listAgy = await runLive(port, { list: true, agent: 'antigravity' });
        expect(listAgy.out).toContain('Модели Antigravity (--agent antigravity):');
        expect(listAgy.out).toContain('gemini-4-neon «Gemini 4 Neon» — уровни: low, medium, high, xhigh');

        const listAgyJson = await runLive(port, { list: true, agent: 'antigravity', json: true });
        expect(JSON.parse(listAgyJson.out)).toMatchObject({ agy_models: expect.arrayContaining([expect.objectContaining({ id: 'gemini-4-neon' })]) });

        // Launch live Antigravity subagent over board HTTP server
        const agyRun = await runLive(port, { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high', desc: 'аудит', text: 'проверь' });
        expect(agyRun.out).toBe('Ответ от Antigravity\n');
        expect(agyRun.err).toContain(`разговор агента ${agyChild}`);
        expect(agyRun.err).toContain('--agent antigravity');
        expect(requests.some((r) => r.method === 'POST' && r.url === '/api/sessions/subagent' && r.body.agent === 'antigravity')).toBe(true);

        // Unknown environment refused with ValidationFailure
        await expect(runLive(port, { agent: 'unknown-env', text: 'привет' })).rejects.toBeInstanceOf(ValidationFailure);

        // Antigravity without server (no QED_PORT/QED_SESSION) refused with clear ValidationFailure
        let out = '';
        await expect(
          agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, agent: 'antigravity', text: 'привет', out: (s) => (out += s), err: () => undefined }),
        ).rejects.toThrow(/только из сессии доски QED/);
        expect(out).toBe('');

        // Older server returning 404 on /api/sessions/subagent: falls back to standalone fake-claude -p
        const fallback = await runLive(port, { agent: 'claude', model: 'haiku', text: 'привет' });
        expect(fallback.out).toBe('fake claude: done\n');
      },
    );
  });

  it('T-283: lists Codex & Antigravity profiles in --list, isolates them from Claude choices, and explains offline refusal', async () => {
    const raw = JSON.parse(fs.readFileSync(settings, 'utf8')) as { profiles: Array<Record<string, unknown>> };
    raw.profiles.push(
      { id: 'c0de1111', name: 'Codex Аудит', agent: 'codex', model: 'gpt-5.3-codex', level: 'high' },
      { id: 'a9112222', name: 'Neon Архитектор', agent: 'antigravity', model: 'gemini-4-neon', level: 'high' },
    );
    fs.writeFileSync(settings, JSON.stringify(raw, null, 2));
    fs.writeFileSync(path.join(dir, 'profiles', 'c0de1111.md'), 'Проверь архитектуру.');
    fs.writeFileSync(path.join(dir, 'profiles', 'a9112222.md'), 'Думай системно.');

    // Claude choices exclude Codex and Antigravity profiles; agentProfileChoices returns each agent's own
    expect(agentChoices(settings, claude).some((c) => c.id === 'c0de1111' || c.id === 'a9112222')).toBe(false);
    expect(agentProfileChoices(settings, 'codex').map((c) => [c.id, c.instructions])).toEqual([['c0de1111', true]]);
    expect(agentProfileChoices(settings, 'antigravity').map((c) => [c.id, c.instructions])).toEqual([['a9112222', true]]);

    let listOut = '';
    await agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, list: true, agent: 'codex', out: (s) => (listOut += s), err: () => undefined });
    expect(listOut).toContain('Профили Codex (--agent codex):');
    expect(listOut).toContain('c0de1111 «Codex Аудит» — gpt-5.3-codex, с инструкциями');

    let agyJson = '';
    await agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, list: true, agent: 'antigravity', json: true, out: (s) => (agyJson += s), err: () => undefined });
    expect(JSON.parse(agyJson)).toMatchObject({ agy_profiles: [expect.objectContaining({ id: 'a9112222', name: 'Neon Архитектор', instructions: true })] });

    // Offline call targeting a non-Claude profile gives a clear ValidationFailure
    await expect(
      agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, model: 'Neon Архитектор', text: 'привет', out: () => undefined, err: () => undefined }),
    ).rejects.toThrow(/создан для Antigravity.*только из сессии доски QED/);
  });

  it('T-302: synchronous qed agent passes sync=1 on /wait and sends DELETE /api/sessions/subagent/:id on SIGINT', async () => {
    let waitUrl = '';
    let deletedUrl = '';
    let releaseWait: (() => void) | null = null;
    const childId = '33333333-4444-4555-8666-777777777777';
    await withMockServer(
      (req, _body, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'close');
        if (req.method === 'POST' && req.url === '/api/sessions/subagent') {
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { session_id: childId }, session_id: childId, agent: 'claude', model: 'Opus', instructions: false }));
          return;
        }
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${childId}/wait`)) {
          waitUrl = req.url;
          // Hold response open until SIGINT aborts the client fetch
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end(JSON.stringify({ session_id: childId, agent: 'claude', status: 'running', result: '', duration_ms: 100 }));
          }, 5000);
          releaseWait = () => {
            clearTimeout(timer);
            if (!res.writableEnded) res.end();
          };
          req.once('close', () => clearTimeout(timer));
          return;
        }
        if (req.method === 'DELETE' && req.url === `/api/sessions/subagent/${childId}?only_unstarted=1`) {
          deletedUrl = req.url;
          res.statusCode = 200;
          res.end(JSON.stringify({ session_id: childId, status: 'stopped' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      },
      async (port) => {
        const p = runLive(port, { agent: 'claude', text: 'долгая задача' });
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && !waitUrl) await new Promise((r) => setTimeout(r, 20));
        expect(waitUrl).toContain('sync=1');
        process.emit('SIGINT');
        await expect(p).rejects.toThrow(/вызов субагента отменён/);
        expect(deletedUrl).toBe(`/api/sessions/subagent/${childId}?only_unstarted=1`);
        releaseWait?.();
      },
    );
  });

  it('T-306: --prompt-file reads UTF-8 file (stripping BOM), enforces mutual exclusion, and pollSubagent retries across a server restart', async () => {
    const promptPath = path.join(dir, 'prompt-ru.txt');
    fs.writeFileSync(promptPath, '\uFEFF  Проверь живых субагентов\nс кириллицей  ', 'utf8');

    // Validation errors: mutually exclusive flags and missing file
    await expect(
      agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, model: 'haiku', promptFile: promptPath, text: 'оба', out: () => undefined, err: () => undefined }),
    ).rejects.toBeInstanceOf(ValidationFailure);
    await expect(
      agentCommand({ settingsFile: settings, cwd: dir, env: { PATH: process.env.PATH ?? '' }, model: 'haiku', promptFile: path.join(dir, 'missing.txt'), out: () => undefined, err: () => undefined }),
    ).rejects.toThrow(/файл задачи не найден/);

    // Live run with --prompt-file surviving a simulated server restart (503 → brief 404 → 200 done)
    const childId = '44444444-5555-4666-8777-888888888888';
    let postedPrompt = '';
    let waitCalls = 0;
    await withMockServer(
      (req, body, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'close');
        if (req.method === 'POST' && req.url === '/api/sessions/subagent') {
          postedPrompt = String((body as { prompt?: string }).prompt ?? '');
          res.statusCode = 201;
          res.end(JSON.stringify({ session: { session_id: childId }, session_id: childId, agent: 'codex', model: 'GPT-5', instructions: false }));
          return;
        }
        if (req.method === 'GET' && req.url?.startsWith(`/api/sessions/subagent/${childId}/wait`)) {
          waitCalls++;
          if (waitCalls === 1) {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'restarting' }));
            return;
          }
          if (waitCalls === 2) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'adopting' }));
            return;
          }
          res.statusCode = 200;
          res.end(JSON.stringify({ session_id: childId, agent: 'codex', status: 'done', result: 'Пережил рестарт!', duration_ms: 400 }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      },
      async (port) => {
        const r = await runLive(port, { agent: 'codex', promptFile: promptPath, retryBudgetMs: 5000, retry404GraceMs: 2000, retryDelayMs: 20 });
        expect(postedPrompt).toBe('Проверь живых субагентов\nс кириллицей');
        expect(waitCalls).toBe(3);
        expect(r.out).toBe('Пережил рестарт!\n');
      },
    );
  });
});
