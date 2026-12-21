import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SlashCommand } from '../shared/api.js';
import { COMMANDS_ARGS, COMMANDS_FOLDERS, CommandsService, outcomeOfCommands, parseCommands, readClaudeCommands, stageCommandsDir, type CommandsOutcome } from './slash.js';
import { MODELS_ARGS } from './models.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');
const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');
const REAL_ANSWER = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'commands-response.json'), 'utf8')) as unknown[];

const KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_MODELS_MODE', 'QED_FAKE_COMMANDS', 'QED_FAKE_LOG', 'QED_TASK', 'QED_PORT'];
const SAVED: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
});
afterAll(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qed-commands-'));
const cmd = (name: string, more: Partial<SlashCommand> = {}): SlashCommand => ({ name, description: '', hint: '', aliases: [], builtin: false, ...more });

describe('the list in Claude Code’s answer', () => {
  it('the real rows of 2.1.312: hints, aliases, own commands marked; the rows its own list hides are dropped', () => {
    const list = parseCommands(REAL_ANSWER)!;
    expect(list.map((c) => c.name)).toEqual(['qed-task', 'deep-research', 'code-review', 'clear', 'compact', 'model', 'usage', 'heapdump', 'docs', 'anthropic-skills:deep-research']);
    expect(list.find((c) => c.name === 'usage')).toEqual({
      name: 'usage',
      description: "Show session cost, plan usage, and what's contributing to your limits",
      hint: '',
      aliases: ['cost', 'stats'],
      builtin: true,
    });
    expect(list.find((c) => c.name === 'model')).toMatchObject({ hint: '<model>', builtin: true });
    expect(list.find((c) => c.name === 'qed-task')).toMatchObject({ builtin: false, aliases: [] });
    // a skill's description is a paragraph: one line, cut
    expect(list.find((c) => c.name === 'qed-task')!.description.length).toBeLessThanOrEqual(400);
    expect(list.every((c) => !/\n/.test(c.description))).toBe(true);
  });

  it('a name shared by rows: Claude Code’s own one stays, in the place of the first; malformed rows are skipped', () => {
    const list = parseCommands([
      { name: 'review', description: 'мой навык' },
      { name: 'review', description: 'свой', builtin: true },
      { name: 'review', description: 'ещё один' },
      { name: 'plan', description: 'свой', builtin: true },
      { name: 'plan', description: 'навык' },
      null,
      'compact',
      { name: 'two words' },
      { name: '/slash' },
      { name: '' },
      { description: 'без имени' },
      { name: 'ok', description: 42, argumentHint: ['x'], aliases: ['ok', 'okay', 'bad alias', 7, 'okay'] },
    ]);
    expect(list).toEqual([cmd('review', { description: 'свой', builtin: true }), cmd('plan', { description: 'свой', builtin: true }), cmd('ok', { aliases: ['okay'] })]);
    expect(parseCommands({ commands: [] })).toBeNull();
    expect(parseCommands([])).toEqual([]);
  });

  it('the `initialize` answer → the list, or why there is none', () => {
    expect(outcomeOfCommands({ subtype: 'success', response: { commands: REAL_ANSWER } })).toMatchObject({ commands: expect.any(Array) });
    expect(outcomeOfCommands({ subtype: 'success', response: { models: [] } })).toEqual({ problem: 'old-claude', detail: 'в ответе Claude Code нет списка команд' });
    expect(outcomeOfCommands({ subtype: 'error', error: 'unknown\nrequest' })).toEqual({ problem: 'failed', detail: 'Claude Code отказал: unknown request' });
    expect(outcomeOfCommands(undefined)).toMatchObject({ problem: 'old-claude' });
  });
});

describe('asking Claude Code (fake binary over stream-json)', () => {
  it('starts it in an isolated staging dir (T-279 H2) with skills on, no settings/MCP/hooks or transcript; QED_HOOK_SKIP, no task', async () => {
    const log = path.join(tmp(), 'calls.jsonl');
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, '.claude', 'commands'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.claude', 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"hooks":{"SessionStart":[]}}');
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"permissions":{}}');
    fs.writeFileSync(path.join(cwd, '.mcp.json'), '{"mcpServers":{}}');
    fs.writeFileSync(path.join(cwd, '.claude', 'commands', 'ping.md'), '# Ping');
    fs.writeFileSync(path.join(cwd, '.claude', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n');

    // Stage copies ONLY .md commands and SKILL.md, never settings or .mcp.json
    const stage = stageCommandsDir(cwd);
    try {
      expect(fs.existsSync(path.join(stage, '.claude', 'commands', 'ping.md'))).toBe(true);
      expect(fs.existsSync(path.join(stage, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(stage, '.claude', 'settings.json'))).toBe(false);
      expect(fs.existsSync(path.join(stage, '.claude', 'settings.local.json'))).toBe(false);
      expect(fs.existsSync(path.join(stage, '.mcp.json'))).toBe(false);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }

    const r = await withEnv({ QED_FAKE_LOG: log, QED_TASK: 'T-078', QED_PORT: '4242' }, () => readClaudeCommands({ cwd }));
    expect('commands' in r && r.commands.length).toBe(10);
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { argv: string[]; cwd: string; env: Record<string, string> };
    expect(call.argv).toEqual(COMMANDS_ARGS);
    // the model list turns skills off; the commands need them
    expect(MODELS_ARGS).toContain('--disable-slash-commands');
    expect(call.argv).not.toContain('--disable-slash-commands');
    expect(call.argv).toContain('--strict-mcp-config');
    expect(JSON.parse(call.argv[call.argv.indexOf('--settings') + 1])).toEqual({ disableAllHooks: true });
    expect(call.cwd.toLowerCase()).not.toBe(cwd.toLowerCase());
    expect(path.basename(call.cwd)).toMatch(/^qed-claude-cmds-/);
    expect(call.env.QED_HOOK_SKIP).toBe('1');
    expect(call.env.QED_TASK).toBeUndefined();
    expect(call.env.QED_PORT).toBeUndefined();
  });

  it('a list from QED_FAKE_COMMANDS; no list, a refusal, an exit before the answer — each with its reason', async () => {
    const file = path.join(tmp(), 'commands.json');
    fs.writeFileSync(file, JSON.stringify([{ name: 'compact', description: 'Сжать', argumentHint: '<что оставить>', builtin: true }]));
    expect(await withEnv({ QED_FAKE_COMMANDS: file }, () => readClaudeCommands({ cwd: tmp() }))).toEqual({
      commands: [cmd('compact', { description: 'Сжать', hint: '<что оставить>', builtin: true })],
    });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'nocommands' }, () => readClaudeCommands({ cwd: tmp() }))).toMatchObject({ problem: 'old-claude' });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'error' }, () => readClaudeCommands({ cwd: tmp() }))).toEqual({ problem: 'failed', detail: 'Claude Code отказал: fake refusal' });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'exit' }, () => readClaudeCommands({ cwd: tmp() }))).toMatchObject({ problem: 'failed' });
    expect(await withEnv({ QED_FAKE_MODELS_MODE: 'hang' }, () => readClaudeCommands({ cwd: tmp(), timeoutMs: 1_500 }))).toEqual({ problem: 'timeout', detail: 'Claude Code не ответил за 2 с' });
  });
});

describe('the kept lists (CommandsService)', () => {
  /** a read per call, answered when the test says; `reads` — the folders asked */
  function fakeRead() {
    const reads: string[] = [];
    const waiting: Array<(o: CommandsOutcome) => void> = [];
    const read = (cwd: string) => {
      reads.push(cwd);
      return new Promise<CommandsOutcome>((resolve) => waiting.push(resolve));
    };
    const answer = (o: CommandsOutcome) => waiting.shift()!(o);
    return { reads, read, answer };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  it('per folder: the first request waits for the read, requests meanwhile share it; one folder in other spelling is the same', async () => {
    const f = fakeRead();
    let now = 1_000;
    const svc = new CommandsService({ read: f.read, now: () => now });
    const a = svc.get('C:\\Repo\\wt\\T-1');
    const b = svc.get(process.platform === 'win32' ? 'c:\\repo\\wt\\T-1\\' : 'C:\\Repo\\wt\\T-1');
    const other = svc.get('C:\\Repo');
    expect(f.reads).toHaveLength(2);
    f.answer({ commands: [cmd('compact')] });
    f.answer({ commands: [cmd('clear')] });
    expect((await a).commands).toEqual([cmd('compact')]);
    expect((await b).commands).toEqual([cmd('compact')]);
    expect((await other).commands).toEqual([cmd('clear')]);
    expect((await a).fetched_at).toBe(new Date(1_000).toISOString());
    now += 59_000;
    expect((await svc.get('C:\\Repo\\wt\\T-1')).commands).toEqual([cmd('compact')]);
    expect(f.reads).toHaveLength(2);
  });

  it('after the TTL: the kept list at once, a new read in the background, its list next time; a failure keeps the list, retried after the pause', async () => {
    const f = fakeRead();
    let now = 0;
    const logs: string[] = [];
    const svc = new CommandsService({ read: f.read, now: () => now, log: (l) => void logs.push(l) });
    const first = svc.get('/p');
    f.answer({ commands: [cmd('compact')] });
    await first;
    now = 60_000;
    expect(await svc.get('/p')).toMatchObject({ commands: [cmd('compact')] });
    expect(f.reads).toHaveLength(2);
    f.answer({ commands: [cmd('compact'), cmd('новый-навык')] });
    await flush();
    expect((await svc.get('/p')).commands.map((c) => c.name)).toEqual(['compact', 'новый-навык']);
    now = 120_000;
    void svc.get('/p');
    f.answer({ problem: 'timeout', detail: 'Claude Code не ответил за 20 с' });
    await flush();
    expect(await svc.get('/p')).toMatchObject({ commands: [cmd('compact'), cmd('новый-навык')], problem: 'timeout' });
    expect(logs).toEqual([`команды Claude Code в /p: список не получен — Claude Code не ответил за 20 с`]);
    expect(f.reads).toHaveLength(3);
    now += 9_000;
    void svc.get('/p');
    expect(f.reads).toHaveLength(3); // no second read before the pause
    now += 1_000;
    void svc.get('/p');
    expect(f.reads).toHaveLength(4);
    f.answer({ commands: [cmd('compact')] });
    await flush();
    expect(await svc.get('/p')).toEqual({ commands: [cmd('compact')], fetched_at: new Date(now).toISOString() });
    expect(logs.at(-1)).toBe('команды Claude Code в /p: список снова получен, в нём 1');
  });

  it('no list at all: the reason at once; a read that throws counts as failed', async () => {
    const svc = new CommandsService({
      read: async () => {
        throw new Error('сломалось');
      },
    });
    expect(await svc.get('/p')).toEqual({ commands: [], fetched_at: null, problem: 'failed' });
  });

  it(`keeps the last ${COMMANDS_FOLDERS} folders used; the one used longest ago is read anew`, async () => {
    const reads: string[] = [];
    const svc = new CommandsService({
      read: async (cwd) => {
        reads.push(cwd);
        return { commands: [cmd('compact')] };
      },
    });
    for (let i = 0; i <= COMMANDS_FOLDERS; i++) await svc.get(`/p${i}`);
    expect(reads).toHaveLength(COMMANDS_FOLDERS + 1);
    await svc.get(`/p${COMMANDS_FOLDERS}`);
    await svc.get('/p1');
    expect(reads).toHaveLength(COMMANDS_FOLDERS + 1);
    await svc.get('/p0');
    expect(reads.at(-1)).toBe('/p0');
  });
});
