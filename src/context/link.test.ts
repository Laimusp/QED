import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationFailure, buildProgram } from '../cli.js';
import type { ModelLaunch } from '../shared/api.js';
import { LIMITS, claimsDone, type DecisionRecord, type Task } from '../shared/schema.js';
import { configPath, ensureLayout, indexPath, newTask, readTask, writeTask } from '../shared/store.js';
import { parseHeadless, quoteWin } from './claude.js';
import { bodyWithLinks, latestSuccessor, linkLines, titleLookup } from './common.js';
import {
  GIST_CHARS,
  LINK_SCHEMA,
  LINK_SYSTEM_PROMPT,
  LinkError,
  applyResponse,
  buildLinkPrompt,
  indexLinesWithMain,
  linkTask,
  linksSection,
  pickTitle,
  renderLink,
} from './link.js';
import { FAKE_CLAUDE, FIXTURES, fixtureRepo, makeRecord, taskWorktree, tmpDir } from './helpers-testkit.js';

const R_T002 = 'сбрасывает тот же кэш ответов → сначала нужен сам кэш';
const R_T001 = 'ключи кэша лежат в том же хранилище → проверять вместе';
const R_CONFLICT = 'решили держать кэш в памяти процесса → вебхук из другого процесса его не сбросит';

const SAVED: Record<string, string | undefined> = {};
const KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_OUTPUT', 'QED_FAKE_FAIL', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG', 'QED_HOME'];
beforeAll(() => {
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
  // the board's settings of this machine (~/.qed/settings.json) must not choose the model of these runs
  process.env.QED_HOME = tmpDir('qed-home-');
});
afterAll(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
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

function fakeOutput(obj: Record<string, unknown>): string {
  const f = path.join(tmpDir('qed-link-'), 'response.json');
  fs.writeFileSync(f, JSON.stringify({ title: '', parent: null, depends_on: [], related: [], tags: [], reasons: {}, conflicts: [], ...obj }), 'utf8');
  return f;
}

function lastLog(file: string): { argv: string[]; stdin: string; cwd: string; env: Record<string, string> } {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

async function cli(args: string[]): Promise<{ code: number; out: string; lines: string[] }> {
  const chunks: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((c: string | Uint8Array) => {
    chunks.push(String(c));
    return true;
  }) as typeof process.stdout.write;
  try {
    await buildProgram().parseAsync(['node', 'qed', ...args]);
    return { code: 0, out: chunks.join(''), lines: [] };
  } catch (e) {
    if (e instanceof ValidationFailure) return { code: 1, out: chunks.join(''), lines: e.lines };
    throw e;
  } finally {
    process.stdout.write = orig;
  }
}

describe('link with fake claude', () => {
  it('writes parent/depends_on/related/tags/conflicts into the card and asks with the right flags', () => {
    const root = fixtureRepo();
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const o = withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003'));
    // T-003 was linked:false → its own tags (cache, webhook) stay, the AI's Russian ones are added
    expect(o).toMatchObject({ task: 'T-003', parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], tags: ['cache', 'webhook', 'кэш', 'вебхук'], warnings: [] });
    expect(o.conflicts).toEqual([{ decision: 'D-2026-10-18-T002', reason: R_CONFLICT }]);
    expect(o.reasons).toEqual({ 'T-002': R_T002, 'T-001': R_T001 });

    const t = readTask(root, 'T-003');
    expect(t.linked).toBe(true);
    expect(t.parent).toBe('T-002');
    expect(t.title).toBe('Инвалидация кэша по вебхуку');
    expect(t.link_reasons).toEqual({ 'T-002': R_T002, 'T-001': R_T001 });
    expect(t.link_conflicts).toEqual([{ decision: 'D-2026-10-18-T002', reason: R_CONFLICT }]);
    expect(t.body).toContain(
      [
        '## Связи',
        `- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — ${R_CONFLICT}`,
        `- входит в и зависит от T-002 «Кэш ответов API» — ${R_T002}`,
        `- связана с T-001 «Хранилище задач и решений в репо» — ${R_T001}`,
        '',
        '## Критерии готовности',
      ].join('\n'),
    );
    expect(t.body).toContain('## Задача\nКогда внешний сервис шлёт вебхук');
    expect(t.body).not.toMatch(/- (?:parent|depends_on|related) T-/);
    const file = fs.readFileSync(t.path, 'utf8');
    expect(file).toContain(`link_reasons:\n  T-002: ${R_T002}\n  T-001: ${R_T001}\n`);
    expect(file).toContain('link_conflicts:\n  - decision: D-2026-10-18-T002\n');

    const call = lastLog(log);
    // the prompt goes through stdin: on the command line a long one does not start (Windows: 32 767 chars)
    expect(call.argv[0]).toBe('-p');
    const prompt = call.stdin;
    for (const needle of ['T-001', 'T-002', 'T-003', 'D-2026-10-15-T001', 'D-2026-10-18-T002', 'Когда внешний сервис шлёт вебхук', 'parent', 'depends_on', 'conflicts']) {
      expect(prompt).toContain(needle);
    }
    expect(call.argv.join('\n')).not.toContain('Когда внешний сервис шлёт вебхук');
    expect(call.argv.slice(1, 3)).toEqual(['--output-format', 'json']);
    const schema = JSON.parse(call.argv[call.argv.indexOf('--json-schema') + 1]);
    expect(schema).toEqual(LINK_SCHEMA);
    // one answer from the prompt alone: Opus on medium (ai.link_model / ai.link_effort by default, over ai.effort max
    // of the fixture), no tools, none of the user's MCP / skills / CLAUDE.md / memory / output style / hooks, no transcript
    const after = (flag: string) => call.argv[call.argv.indexOf(flag) + 1];
    expect(after('--model')).toBe('opus');
    expect(after('--effort')).toBe('medium');
    expect(after('--tools')).toBe('');
    for (const flag of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) expect(call.argv).toContain(flag);
    expect(after('--system-prompt')).toBe(LINK_SYSTEM_PROMPT);
    expect(JSON.parse(after('--settings'))).toEqual({ outputStyle: 'default', disableAllHooks: true });
    expect(call.argv).not.toContain('--disallowedTools');
    expect(call.argv).not.toContain('--setting-sources');
    expect(call.env).toMatchObject({ CLAUDE_CODE_EFFORT_LEVEL: 'medium', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', QED_HOOK_SKIP: '1' });
    // T-279 H2: runs in an isolated empty temp cwd so repository .claude/ files are never loaded
    expect(call.cwd.toLowerCase()).not.toBe(root.toLowerCase());
    expect(call.cwd.toLowerCase().startsWith(os.tmpdir().toLowerCase())).toBe(true);
  });

  it('takes model and effort from ai.link_model / ai.link_effort, empty ones fall back to ai.model / ai.effort; uses INDEX.md lines', () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, '.qed', 'INDEX.md'), '# INDEX\n15.10.2026 · D-2026-10-15-T001 · 1 · accepted · «Markdown» · T-001\n', 'utf8');
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const run = (yaml: string) => {
      fs.writeFileSync(configPath(root), yaml, 'utf8');
      withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003'));
      return lastLog(log);
    };
    const flag = (argv: string[], f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);

    const own = run('ai:\n  model: haiku\n  effort: max\n  link_model: sonnet\n  link_effort: low\n');
    expect([flag(own.argv, '--model'), flag(own.argv, '--effort'), own.env.CLAUDE_CODE_EFFORT_LEVEL]).toEqual(['sonnet', 'low', 'low']);
    expect(own.stdin).toContain('15.10.2026 · D-2026-10-15-T001 · 1 · accepted · «Markdown» · T-001');

    const fallback = run('ai:\n  model: haiku\n  effort: high\n  link_model: ""\n  link_effort: ""\n');
    expect([flag(fallback.argv, '--model'), flag(fallback.argv, '--effort'), fallback.env.CLAUDE_CODE_EFFORT_LEVEL]).toEqual(['haiku', 'high', 'high']);

    const none = run('ai:\n  model: ""\n  effort: ""\n  link_model: ""\n  link_effort: ""\n');
    expect(none.argv).not.toContain('--model');
    expect(none.argv).not.toContain('--effort');
    expect(flag(none.argv, '--tools')).toBe('');
  });

  it('the board’s choice (~/.qed/settings.json) comes before config.yaml and beats an effort pinned in the environment', () => {
    const root = fixtureRepo();
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const settings = path.join(process.env.QED_HOME!, 'settings.json');
    const flag = (argv: string[], f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
    // what the owner's Windows pins: Claude Code ranks this variable above --effort, so the run must override it
    const run = () => {
      withEnv({ QED_FAKE_LOG: log, CLAUDE_CODE_EFFORT_LEVEL: 'max' }, () => linkTask(root, 'T-003'));
      const c = lastLog(log);
      return [flag(c.argv, '--model'), flag(c.argv, '--effort'), c.env.CLAUDE_CODE_EFFORT_LEVEL];
    };
    try {
      expect(run()).toEqual(['opus', 'medium', 'medium']); // nothing chosen: config.yaml (defaults opus / medium)
      fs.writeFileSync(settings, JSON.stringify({ chat_effort: 'high', link_model: 'claude-opus-4-6', link_effort: 'low' }));
      expect(run()).toEqual(['claude-opus-4-6', 'low', 'low']);
      fs.writeFileSync(settings, JSON.stringify({ link_model: 'fable' }));
      expect(run()).toEqual(['fable', 'medium', 'medium']); // the effort not chosen: config.yaml
      fs.writeFileSync(settings, JSON.stringify({ link_model: 'опус с пробелом', link_effort: 'ultra' }));
      expect(run()).toEqual(['opus', 'medium', 'medium']); // values this version does not take read as «not chosen»
    } finally {
      fs.rmSync(settings, { force: true });
    }
    // the choice can come from the caller too
    withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003', { board: { link_model: 'haiku', link_effort: 'high' } }));
    expect([flag(lastLog(log).argv, '--model'), lastLog(log).env.CLAUDE_CODE_EFFORT_LEVEL]).toEqual(['haiku', 'high']);
  });

  it('T-211: a profile of the board — its model, instructions, the provider’s variables and key command; one that cannot run — config.yaml’s model and a warning', () => {
    const root = fixtureRepo();
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const flag = (argv: string[], f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
    const file = path.join(tmpDir('qed-link-'), 'aa11bb22.md');
    const launch: ModelLaunch = {
      id: 'aa11bb22',
      name: 'DeepSeek (STRICT)',
      model: 'deepseek/deepseek-v4.1-flash',
      provider: 'OpenRouter',
      effort: null,
      env: { QED_PROVIDER: 'abcd1234', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', CLAUDE_CODE_EFFORT_LEVEL: 'high' },
      unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK'],
      key_helper: 'qed provider-key abcd1234',
      prompt_file: file,
    };
    const asked: unknown[] = [];
    const launcher = (id: string, effort: string | null, fallback: string) => (asked.push([id, effort, fallback]), launch);
    withEnv({ QED_FAKE_LOG: log, CLAUDE_CODE_OAUTH_TOKEN: 'подписка', CLAUDE_CODE_EFFORT_LEVEL: 'max' }, () =>
      linkTask(root, 'T-003', { board: { link_model: null, link_effort: 'low', link_profile: 'aa11bb22' }, launcher }),
    );
    // the level chosen for linking over the profile's, config.yaml's when neither has one
    expect(asked).toEqual([['aa11bb22', 'low', 'medium']]);
    const c = lastLog(log);
    expect(flag(c.argv, '--model')).toBe('deepseek/deepseek-v4.1-flash');
    expect(c.argv).not.toContain('--effort');
    expect(flag(c.argv, '--append-system-prompt-file')).toBe(file);
    expect(flag(c.argv, '--system-prompt')).toBe(LINK_SYSTEM_PROMPT);
    expect(JSON.parse(flag(c.argv, '--settings')!)).toEqual({ outputStyle: 'default', disableAllHooks: true, apiKeyHelper: 'qed provider-key abcd1234' });
    // the provider's level wins over the one the environment pins; the subscription's token never goes along
    expect(c.env).toMatchObject({ QED_PROVIDER: 'abcd1234', CLAUDE_CODE_EFFORT_LEVEL: 'high', QED_HOOK_SKIP: '1' });
    expect(c.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();

    // gone, no key, the board down: config.yaml's model, the card says why
    const o = withEnv({ QED_FAKE_LOG: log }, () =>
      linkTask(root, 'T-003', { board: { link_model: null, link_effort: null, link_profile: 'ffffffff' }, launcher: () => ({ problem: 'профиля или модели провайдера «ffffffff» больше нет в настройках → выбери другую модель' }) }),
    );
    expect([flag(lastLog(log).argv, '--model'), lastLog(log).argv.includes('--append-system-prompt-file')]).toEqual(['opus', false]);
    expect(o.warnings).toContain('модель названий и связей из настроек доски не запустить: профиля или модели провайдера «ffffffff» больше нет в настройках → выбери другую модель; взята opus из config.yaml');
    // no profile chosen: the launcher is never asked
    const never = () => {
      throw new Error('asked');
    };
    expect(() => linkTask(root, 'T-003', { runner: () => ({ code: 1, stdout: '', stderr: 'x', timedOut: false }), board: { link_model: 'haiku', link_effort: null }, launcher: never })).toThrow('Claude вышел с кодом 1: x');
  });

  it('T-224: run from a session on a provider — nothing chosen: Claude by the person’s login; a profile chosen: its provider and key command, not the caller’s', () => {
    const root = fixtureRepo();
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const flag = (argv: string[], f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
    // the Bash of a board's session on DeepSeek of Ollama (providerEnv): `qed new` / `qed link` typed there
    const ollama = {
      QED_FAKE_LOG: log,
      QED_PROVIDER: 'abcd1234',
      ANTHROPIC_BASE_URL: 'https://ollama.com',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4.1',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4.1',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4.1',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'deepseek-v4.1',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-v4.1',
    };
    const leftovers = (env: Record<string, string>) => Object.keys(env).filter((k) => k in ollama && k !== 'QED_FAKE_LOG' && env[k] === (ollama as Record<string, string>)[k]);
    withEnv(ollama, () => linkTask(root, 'T-003', { board: { link_model: null, link_effort: null } }));
    let c = lastLog(log);
    expect(flag(c.argv, '--model')).toBe('opus');
    expect(leftovers(c.env)).toEqual([]);
    expect(JSON.parse(flag(c.argv, '--settings')!).apiKeyHelper).toBeUndefined();

    const launch: ModelLaunch = {
      id: 'aa11bb22',
      name: 'Qwen',
      model: 'qwen/qwen3.5',
      provider: 'OpenRouter',
      effort: null,
      env: { QED_PROVIDER: 'ffff0000', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen/qwen3.5' },
      unset: [],
      key_helper: 'qed provider-key ffff0000',
      prompt_file: null,
    };
    withEnv(ollama, () => linkTask(root, 'T-003', { board: { link_model: null, link_effort: null, link_profile: 'aa11bb22' }, launcher: () => launch }));
    c = lastLog(log);
    expect(flag(c.argv, '--model')).toBe('qwen/qwen3.5');
    expect(JSON.parse(flag(c.argv, '--settings')!).apiKeyHelper).toBe('qed provider-key ffff0000');
    expect(c.env).toMatchObject(launch.env);
    // the empty key is the chosen provider's own too
    expect(leftovers(c.env).filter((k) => !(k in launch.env))).toEqual([]);
  });

  it('a model Claude Code refuses: the failure says so in Russian and where to change it', () => {
    const root = fixtureRepo();
    const refused = JSON.stringify({ type: 'result', is_error: true, result: "There's an issue with the selected model (claude-old-1). It may not exist or you may not have access to it. Run --model to pick a different model." });
    const runner = () => ({ code: 1, stdout: refused + '\n', stderr: '', timedOut: false });
    expect(() => linkTask(root, 'T-003', { runner, board: { link_model: 'claude-old-1', link_effort: null } })).toThrow(
      'поиск связей для T-003 «Инвалидация кэша по вебхуку»: Claude Code не принял модель claude-old-1 → выбери другую в окне «Настройки» доски',
    );
    expect(readTask(root, 'T-003').linked).toBe(false);

    // a successful answer that only quotes those words (a task about that very error) is an answer, not a refusal
    const answer = { title: "There's an issue with the selected model — разобраться", parent: null, depends_on: [], related: [], tags: [], reasons: {}, conflicts: [] };
    const ok = () => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(answer), structured_output: answer }) + '\n', stderr: '', timedOut: false });
    expect(linkTask(root, 'T-003', { runner: ok, board: { link_model: 'opus', link_effort: null } }).task).toBe('T-003');
    expect(readTask(root, 'T-003').linked).toBe(true);
  });

  it('replaces the title only when it was the first line of the text (plan-ru §5.1: AI title non-empty, ≤ 60)', () => {
    const root = fixtureRepo();
    const text = 'Сделать очень длинный заголовок задачи для проверки замены на короткий';
    const t1 = newTask(root, { title: text, text });
    const t2 = newTask(root, { title: 'Свой заголовок', text: 'Совсем другой текст задачи' });
    const t3 = newTask(root, { title: 'Коротко', text: 'Коротко' });
    const out = fakeOutput({ title: 'Короткий заголовок' });
    withEnv({ QED_FAKE_OUTPUT: out }, () => {
      linkTask(root, t1.id);
      linkTask(root, t2.id);
      linkTask(root, t3.id);
    });
    expect(readTask(root, t1.id).title).toBe('Короткий заголовок');
    expect(readTask(root, t2.id).title).toBe('Свой заголовок');
    expect(readTask(root, t3.id).title).toBe('Короткий заголовок'); // the whole first line is a derived title too
    // the replaced title is the AI's own now → a later run keeps it
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ title: 'Третий вариант' }) }, () => linkTask(root, t3.id));
    expect(readTask(root, t3.id).title).toBe('Короткий заголовок');
  });

  it('replaces a title cut from a first line longer than the limit (the AI one may be longer than the cut)', () => {
    const root = fixtureRepo();
    const text = 'Ответы внешнего API кэшировать на 60 секунд: иначе упираемся в лимит запросов провайдера и ловим ошибки';
    expect(text.length).toBeGreaterThan(LIMITS.titleChars);
    // as `qed new` cuts it: up to a phrase boundary, no trailing punctuation
    const cut = newTask(root, { title: 'Ответы внешнего API кэшировать на 60 секунд', text });
    const dotted = newTask(root, { title: `${text.slice(0, 45)}…`, text });
    const ai = 'Кэшировать ответы внешнего API на 60 секунд, чтобы не упираться в лимит';
    expect(ai.length).toBeGreaterThan(LIMITS.titleChars);
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ title: ai }) }, () => linkTask(root, cut.id));
    expect(readTask(root, cut.id).title).toBe(cut.title); // the AI title is over the limit → kept
    const okAi = 'Кэш ответов внешнего API на 60 секунд из-за лимита запросов';
    expect(okAi.length).toBeLessThanOrEqual(LIMITS.titleChars);
    expect(okAi.length).toBeGreaterThan(cut.title.length);
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ title: okAi }) }, () => {
      linkTask(root, cut.id);
      linkTask(root, dotted.id);
    });
    expect(readTask(root, cut.id).title).toBe(okAi);
    expect(readTask(root, dotted.id).title).toBe(okAi);
  });

  it('pickTitle keeps titles not taken from the first line and ignores empty/over-limit AI titles', () => {
    const long = 'Сделать так, чтобы ответы внешнего API кэшировались на минуту и не упирались в лимит';
    const base = readTask(fixtureRepo({ git: false }), 'T-003');
    const card = (title: string, text = long): Task => ({ ...base, title, body: `## Задача\n${text}\n` });
    expect(pickTitle(card('Сделать так, чтобы ответы внешнего API кэшировались'), 'Кэш ответов API')).toBe('Кэш ответов API');
    expect(pickTitle(card('Сделать так, чтобы ответы внешнего API кэшировались'), '  Кэш\nответов API ')).toBe('Кэш ответов API');
    expect(pickTitle(card('Кэш на минуту'), 'Кэш ответов API')).toBe('Кэш на минуту'); // set by hand
    expect(pickTitle(card('Сделать'), 'Кэш ответов API')).toBe('Сделать'); // too short to be a cut
    expect(pickTitle(card('Сделать так, чтобы ответы внешнего API кэшировались'), '')).toBe('Сделать так, чтобы ответы внешнего API кэшировались');
    expect(pickTitle(card('Сделать так, чтобы ответы внешнего API кэшировались'), 'а'.repeat(LIMITS.titleChars + 1))).toBe('Сделать так, чтобы ответы внешнего API кэшировались');
    expect(pickTitle(card('Кэш', 'Кэш'), 'Кэш ответов API')).toBe('Кэш ответов API'); // the whole line, short or long
    expect(pickTitle(card('Кэш', 'Кэш ответов внешнего API'), 'Кэш ответов API')).toBe('Кэш'); // a prefix of a line that fits: set by hand
    // core titleFromText drops the closing «,.;:—–-» of a short line too; «?» and «!» stay in its title
    expect(pickTitle(card('Кэш ответов внешнего API', 'Кэш ответов внешнего API.'), 'Кэш ответов API')).toBe('Кэш ответов API');
    expect(pickTitle(card('Кэш ответов внешнего API', 'Кэш ответов внешнего API —'), 'Кэш ответов API')).toBe('Кэш ответов API');
    expect(pickTitle(card('Кэш ответов внешнего API', 'Кэш ответов внешнего API!'), 'Кэш ответов API')).toBe('Кэш ответов внешнего API');
    // a cut keeps double spaces and tabs of the line as they are (no folding), and still counts as derived
    const spaced = 'Ответы  внешнего\tAPI кэшировать на 60 секунд: иначе упираемся в лимит запросов провайдера';
    expect(pickTitle(card('Ответы  внешнего\tAPI кэшировать на 60 секунд', spaced), 'Кэш ответов API')).toBe('Кэш ответов API');
    expect(pickTitle(card('Ответы внешнего API кэшировать на 60 секунд', spaced), 'Кэш ответов API')).toBe('Ответы внешнего API кэшировать на 60 секунд');
    expect(pickTitle(card('Кэш ответов внешнего API', ''), 'Кэш')).toBe('Кэш ответов внешнего API'); // no text
  });

  it('drops a parent that would create a cycle and a depends_on that closes a loop', () => {
    const root = fixtureRepo();
    // T-003.parent = T-002, T-002.parent = T-001 → T-001.parent = T-003 closes the loop
    const o1 = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ parent: 'T-003' }) }, () => linkTask(root, 'T-001'));
    expect(o1.parent).toBeNull();
    expect(o1.warnings).toEqual(['входит в T-003 «Инвалидация кэша по вебхуку» — получился бы цикл, связь отброшена']);
    expect(readTask(root, 'T-001').parent).toBeNull();
    // T-003 depends_on T-002 → T-002 depends_on T-003 is a cycle
    const o2 = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ depends_on: ['T-003', 'T-001'], parent: 'T-002' }) }, () => linkTask(root, 'T-002'));
    expect(o2.depends_on).toEqual(['T-001']);
    expect(o2.parent).toBeNull();
    expect(o2.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/^зависит от T-003 «.+» — получился бы цикл/), 'входит в T-002 — это сама задача, связь отброшена']),
    );
    expect(readTask(root, 'T-002').depends_on).toEqual(['T-001']);
  });

  it('filters unknown ids and applies the related/tags caps', () => {
    const root = fixtureRepo();
    newTask(root, { title: 'Четвёртая' });
    newTask(root, { title: 'Пятая' });
    newTask(root, { title: 'Шестая' });
    const out = fakeOutput({
      parent: 'T-999',
      depends_on: ['T-998', 'T-002'],
      related: ['T-002', 'T-004', 'T-005', 'T-006', 'T-997'],
      tags: ['A', 'b', 'c', 'd', 'e', 'f', 'g'],
      reasons: { 'T-002': 'потому', 'T-004': 'ещё' },
      conflicts: [{ decision: 'D-2026-10-15-T001', reason: 'спорит' }, { decision: 'D-2099-01-01-T001', reason: 'нет такой' }],
    });
    const o = withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-003'));
    // T-003 was linked:false → user-given values (parent T-002, depends T-002, related T-001, tags cache/webhook) are kept and extended;
    // «связана с» T-002 of the answer repeats the parent and the dependency — left out (T-190)
    expect(o.parent).toBe('T-002');
    expect(o.depends_on).toEqual(['T-002']);
    expect(o.related).toEqual(['T-001', 'T-004', 'T-005']);
    expect(o.tags).toEqual(['cache', 'webhook', 'a', 'b', 'c']);
    expect(o.conflicts).toEqual([{ decision: 'D-2026-10-15-T001', reason: 'спорит' }]);
    expect(o.reasons).toEqual({ 'T-002': 'потому', 'T-004': 'ещё' });
    expect(o.warnings).toEqual(
      expect.arrayContaining([
        'входит в T-999 — такой задачи нет, связь отброшена',
        'зависит от T-998 — такой задачи нет, связь отброшена',
        'связана с T-997 — такой задачи нет, связь отброшена',
        'связанных задач больше 3 — лишние отброшены',
        'тегов больше 5 — лишние отброшены',
        'противоречит решению D-2099-01-01-T001 — такой записи нет, отброшено',
      ]),
    );
    expect(o.warnings).toHaveLength(6);
    expect(readTask(root, 'T-003').related).toEqual(['T-001', 'T-004', 'T-005']);

    // a made-up id with a line break and junk length stays one short line in the warning
    const junk = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ related: [`T-0\n01 ${'x'.repeat(100)}`] }) }, () => linkTask(root, 'T-001'));
    expect(junk.warnings).toHaveLength(1);
    expect(junk.warnings[0]).toMatch(/^связана с T-0 01 x+… — такой задачи нет, связь отброшена$/);
    expect(junk.warnings[0].length).toBeLessThanOrEqual(100);
  });

  it('cuts long reasons to the board limits with a warning, keeps them one line without the period, drops reasons of other ids', () => {
    const root = fixtureRepo();
    const long = `общий кэш ответов и общий формат ключей\nв хранилище задач → ${'сначала нужен сам кэш, потом сброс по ключу '.repeat(2)}`;
    const longConflict = `решили держать кэш только в памяти одного процесса ${'и не делить его между процессами '.repeat(3)}.`;
    const out = fakeOutput({
      related: ['T-002'],
      reasons: { 'T-002': long, 'T-003': 'это сама задача', 'T-999': 'такой нет', 'T-777': 'не в связях' },
      conflicts: [{ decision: 'D-2026-10-18-T002', reason: longConflict }],
    });
    const o = withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-001')); // T-001 is linked:true → the answer replaces its links
    expect(Object.keys(o.reasons)).toEqual(['T-002']);
    const r = o.reasons['T-002'];
    expect(r.length).toBeLessThanOrEqual(LIMITS.reasonChars);
    expect(r).not.toMatch(/\n/);
    expect(r.endsWith('…')).toBe(true);
    expect(r.startsWith('общий кэш ответов и общий формат ключей в хранилище задач →')).toBe(true);
    expect(o.conflicts[0].reason.length).toBeLessThanOrEqual(LIMITS.conflictReasonChars);
    expect(o.warnings).toEqual([
      `причина для T-002 длиннее ${LIMITS.reasonChars} символов — обрезана`,
      `причина противоречия D-2026-10-18-T002 длиннее ${LIMITS.conflictReasonChars} символов — обрезана`,
    ]);
    const t = readTask(root, 'T-001');
    expect(t.link_reasons).toEqual({ 'T-002': r });
    expect(t.link_conflicts).toEqual(o.conflicts);
    expect(t.body).toContain(`- связана с T-002 «Кэш ответов API» — ${r}\n`);

    // a short reason: one line, the closing period dropped, an ellipsis kept
    const o2 = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ related: ['T-002', 'T-003'], reasons: { 'T-002': 'общий кэш\n  ответов.', 'T-003': 'ждём сброса...' } }) }, () =>
      linkTask(root, 'T-001'),
    );
    expect(o2.reasons).toEqual({ 'T-002': 'общий кэш ответов', 'T-003': 'ждём сброса...' });
    expect(o2.warnings).toEqual([]);
  });

  it('a repeated run replaces the link fields and «Связи» instead of piling them up', () => {
    const root = fixtureRepo();
    linkTask(root, 'T-003'); // fixture answer, first linking
    const second = fakeOutput({ related: ['T-001'], reasons: { 'T-001': 'то же хранилище → смотреть вместе' }, tags: ['хранилище'] });
    withEnv({ QED_FAKE_OUTPUT: second }, () => linkTask(root, 'T-003'));
    const t = readTask(root, 'T-003');
    expect(t).toMatchObject({ parent: null, depends_on: [], related: ['T-001'], tags: ['хранилище'], link_reasons: { 'T-001': 'то же хранилище → смотреть вместе' } });
    expect(t.link_conflicts).toBeUndefined();
    expect(fs.readFileSync(t.path, 'utf8')).not.toContain('link_conflicts');
    expect(t.body.match(/## Связи/g)).toHaveLength(1);
    expect(t.body).toContain('## Связи\n- связана с T-001 «Хранилище задач и решений в репо» — то же хранилище → смотреть вместе\n\n## Критерии');

    // nothing found → no reason fields at all, «- связей нет»
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({}) }, () => linkTask(root, 'T-003'));
    const empty = readTask(root, 'T-003');
    expect(empty.link_reasons).toBeUndefined();
    expect(fs.readFileSync(empty.path, 'utf8')).not.toMatch(/link_reasons|link_conflicts/);
    expect(empty.body).toContain('## Связи\n- связей нет\n');
  });

  it('a first linking keeps the reasons of the links it keeps from the card', () => {
    const root = fixtureRepo();
    const t = readTask(root, 'T-003');
    writeTask(root, { ...t, link_reasons: { 'T-001': 'причина, записанная раньше' } }); // linked:false, related T-001 given by hand
    const o = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ reasons: { 'T-002': 'новая причина' } }) }, () => linkTask(root, 'T-003'));
    expect(o.reasons).toEqual({ 'T-002': 'новая причина', 'T-001': 'причина, записанная раньше' });
  });

  it('rewrites an old card: English «Связи» lines give way to the new view', () => {
    const root = fixtureRepo();
    expect(readTask(root, 'T-002').body).toContain('- parent T-001 —');
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ parent: 'T-001', reasons: { 'T-001': 'кэш хранится рядом с хранилищем задач' } }) }, () => linkTask(root, 'T-002'));
    const t = readTask(root, 'T-002');
    expect(t.body).toContain('## Связи\n- входит в T-001 «Хранилище задач и решений в репо» — кэш хранится рядом с хранилищем задач\n');
    expect(t.body).not.toContain('- parent');
  });

  it('on failure sets linked:false, keeps the card and throws LinkError', () => {
    const root = fixtureRepo();
    const before = readTask(root, 'T-003');
    expect(() => withEnv({ QED_FAKE_FAIL: '1' }, () => linkTask(root, 'T-003'))).toThrow(LinkError);
    const after = readTask(root, 'T-003');
    expect(after.linked).toBe(false);
    expect(after.body).toBe(before.body);
    expect({ ...after, updated: '', linked: true }).toEqual({ ...before, updated: '', linked: true });
    expect(() => withEnv({ QED_FAKE_FAIL: '1' }, () => linkTask(root, 'T-003'))).toThrow(/кодом 1/);
  });

  it('times out by ai.link_timeout_sec and reports it', () => {
    const root = fixtureRepo();
    fs.writeFileSync(configPath(root), 'ai:\n  link_timeout_sec: 1\n', 'utf8');
    const t0 = Date.now();
    expect(() => withEnv({ QED_FAKE_SLEEP_MS: '5000' }, () => linkTask(root, 'T-003'))).toThrow(
      /^поиск связей для T-003 «Инвалидация кэша по вебхуку»: Claude не ответил за 1 с \(предел ожидания — ai\.link_timeout_sec в config\.yaml\)$/,
    );
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(readTask(root, 'T-003').linked).toBe(false);
  });

  it('rejects non-JSON output and accepts `result` as JSON when structured_output is missing', () => {
    const root = fixtureRepo();
    expect(() => linkTask(root, 'T-003', { runner: () => ({ code: 0, stdout: 'not json at all', stderr: '', timedOut: false }) })).toThrow(/не JSON/);
    expect(readTask(root, 'T-003').linked).toBe(false);
    const resp = { title: '', parent: 'T-002', depends_on: [], related: [], tags: ['x'], reasons: {}, conflicts: [] };
    const o = linkTask(root, 'T-003', {
      runner: () => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(resp) }) + '\n', stderr: '', timedOut: false }),
    });
    expect(o.parent).toBe('T-002');
    expect(readTask(root, 'T-003').linked).toBe(true);
    expect(() => linkTask(root, 'T-003', { runner: () => ({ code: 0, stdout: '{"type":"result","is_error":true,"result":"boom"}', stderr: '', timedOut: false }) })).toThrow(/boom/);
    expect(() => linkTask(root, 'T-003', { runner: () => ({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT spawnSync claude ENOENT' }) })).toThrow(
      /: Claude не запустился: программа claude не найдена \(ENOENT\) — проверь, что Claude Code установлен$/,
    );
  });

  it('does not lose status/sessions changed while claude was running (re-reads before writing)', () => {
    const root = fixtureRepo();
    const resp = { title: 'Инвалидация кэша по вебхуку', parent: 'T-002', depends_on: [], related: [], tags: ['cache'], reasons: {}, conflicts: [] };
    const sid = '11111111-1111-4111-8111-111111111111';
    const runner = () => {
      // `qed start` (server/skill) racing with the minute-long link run
      const t = readTask(root, 'T-003');
      writeTask(root, { ...t, status: 'doing', sessions: [sid] });
      return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(resp) }) + '\n', stderr: '', timedOut: false };
    };
    linkTask(root, 'T-003', { runner });
    const after = readTask(root, 'T-003');
    expect(after.status).toBe('doing');
    expect(after.sessions).toEqual([sid]);
    expect(after.linked).toBe(true);
    expect(after.parent).toBe('T-002');
  });

  it('lines of work outside tasks (conclusions of chats too): shown to the model, the picked ones go into «Заметки» once', () => {
    const root = fixtureRepo();
    const idx = indexPath(root);
    const prev = fs.existsSync(idx) ? fs.readFileSync(idx, 'utf8') : '# QED — записи решений\n';
    fs.writeFileSync(
      idx,
      `${prev.trimEnd()}\n2026-11-03 · вне задач — из чата «Почему не пришёл товар»: факт: фильтр stock > 0 отсекает товар без остатка · файлы: filter.py\n2026-11-02 · вне задач — починили сброс кэша\n`,
    );
    let prompt = '';
    const resp = {
      title: '',
      parent: null,
      depends_on: [],
      related: [],
      tags: [],
      reasons: {},
      conflicts: [],
      builds_on: [],
      outside: [{ n: 1, reason: 'та же выдача товаров → начать с фильтра' }, { n: 9, reason: 'нет такой' }, { n: 1, reason: 'повтор' }],
    };
    const runner = (o: { prompt: string }) => {
      prompt = o.prompt;
      return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: resp }) + '\n', stderr: '', timedOut: false };
    };
    const board = { link_model: null, link_effort: null };
    const o = linkTask(root, 'T-003', { runner, board });
    expect(prompt).toContain('## Работа вне задач и выводы чатов (2)');
    expect(prompt).toContain('[1] 2026-11-03 · вне задач — из чата «Почему не пришёл товар»: факт: фильтр stock > 0');
    expect(prompt).toContain('- outside — строки из «Работа вне задач и выводы чатов»');
    expect(prompt).toContain('не больше 3, обычно одна или ни одной');
    expect(o.outside).toEqual([{ line: expect.stringContaining('фильтр stock > 0'), reason: 'та же выдача товаров → начать с фильтра' }]);
    expect(o.warnings).toContain('строки вне задач с номером 9 нет — пропущена');
    const body = readTask(root, 'T-003').body;
    expect(body).toMatch(/## Заметки\n[\s\S]*\d\d\.\d\d\.\d{4} \d\d:\d\d — из памяти проекта \(поиск связей\): 03\.11\.2026 · из чата «Почему не пришёл товар»: факт: фильтр stock > 0 отсекает товар без остатка · файлы: filter\.py — та же выдача товаров → начать с фильтра\n/);
    expect(renderLink(o)).toContain('из памяти проекта в заметки: 2026-11-03 · вне задач — из чата «Почему не пришёл товар»: факт: фильтр stock > 0 отсекает товар без остатка · файлы: filter.py — та же выдача товаров → начать с фильтра');
    // a repeated search does not write the same line twice; no lines — the section says so
    linkTask(root, 'T-003', { runner, board });
    expect(readTask(root, 'T-003').body.match(/из памяти проекта/g)).toHaveLength(1);
    fs.writeFileSync(idx, prev);
    linkTask(root, 'T-003', { runner, board });
    expect(prompt).toContain('## Работа вне задач и выводы чатов (0)\nСтроки оглавления без записи решения');
  });

  it('works in a repo with a single task and no records', () => {
    const root = tmpDir('qed-link-');
    ensureLayout(root);
    const t = newTask(root, { title: 'Первая и единственная' });
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const o = withEnv({ QED_FAKE_OUTPUT: fakeOutput({ tags: ['solo'] }), QED_FAKE_LOG: log }, () => linkTask(root, t.id));
    expect(o).toMatchObject({ parent: null, depends_on: [], related: [], tags: ['solo'], conflicts: [] });
    expect(lastLog(log).stdin).toContain('других задач нет');
    expect(lastLog(log).stdin).toContain('записей нет');
    expect(readTask(root, t.id).body).toContain('## Связи\n- связей нет');
    expect(() => linkTask(root, 'T-999')).toThrow(/T-999/);
  });

  it('links on a board whose prompt is longer than a Windows command line (32 767 chars): the prompt goes through stdin', () => {
    const root = fixtureRepo();
    const text = 'Длинный текст задачи, его начало попадает в запрос под строкой задачи. '.repeat(4);
    for (let i = 1; i <= 120; i++) newTask(root, { title: `Задача большой доски номер ${i}`, text });
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const o = withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003'));
    expect(o).toMatchObject({ parent: 'T-002', related: ['T-001'] });
    expect(readTask(root, 'T-003').linked).toBe(true);
    const call = lastLog(log);
    expect(call.stdin.length).toBeGreaterThan(32_767);
    expect(call.stdin).toContain('Задача большой доски номер 120');
    expect(call.argv.join(' ').length).toBeLessThan(2_000);
  });

  it.skipIf(process.platform !== 'win32')('runs a claude.cmd shim through the cmd.exe fallback with the prompt on stdin', () => {
    const root = fixtureRepo();
    const dir = tmpDir('qed-cmd-');
    const shim = path.join(dir, 'claude.cmd');
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${FAKE_CLAUDE}" %*\r\n`, 'utf8');
    const log = path.join(dir, 'calls.jsonl');
    const o = withEnv({ QED_CLAUDE_BIN: shim, QED_FAKE_LOG: log }, () => linkTask(root, 'T-003'));
    expect(o.parent).toBe('T-002');
    const call = lastLog(log);
    expect(call.argv.slice(0, 3)).toEqual(['-p', '--output-format', 'json']);
    expect(JSON.parse(call.argv[call.argv.indexOf('--json-schema') + 1])).toEqual(LINK_SCHEMA);
    expect(call.stdin).toContain('## Новая задача T-003');
    // an empty --tools, the JSON of --settings and the system prompt survive cmd.exe → .cmd shim → node's argv parser
    expect(call.argv[call.argv.indexOf('--tools') + 1]).toBe('');
    expect(JSON.parse(call.argv[call.argv.indexOf('--settings') + 1])).toEqual({ outputStyle: 'default', disableAllHooks: true });
    expect(call.argv[call.argv.indexOf('--system-prompt') + 1]).toBe(LINK_SYSTEM_PROMPT);
    expect(quoteWin('a "b" c')).toBe('"a \\"b\\" c"');
  });
});

describe('link helpers', () => {
  it('parseHeadless takes the last JSON line and tolerates noise', () => {
    expect(parseHeadless('warning\n{"type":"result","result":"x","structured_output":{"a":1}}\n')?.structured).toEqual({ a: 1 });
    expect(parseHeadless('{"type":"result","result":"{\\"a\\":2}"}')?.structured).toEqual({ a: 2 });
    expect(parseHeadless('{"type":"result","result":"plain"}')?.structured).toBeNull();
    expect(parseHeadless('garbage')).toBeNull();
    expect(parseHeadless('{\n "type": "result",\n "structured_output": {"b": 3}\n}')?.structured).toEqual({ b: 3 });
  });

  it('buildLinkPrompt lists every other task with its fields and the rules', () => {
    const root = fixtureRepo({ git: false });
    const t = readTask(root, 'T-003');
    const p = buildLinkPrompt(t, [readTask(root, 'T-001'), readTask(root, 'T-002'), t], [], ['- line']);
    // the files other tasks changed are not in the prompt (T-190): links by shared files alone were wrong
    expect(p).toContain('- T-001 · готова · «Хранилище задач и решений в репо» · теги: storage, qed · входит в: — · зависит от: —\n');
    expect(p).not.toContain('src/shared/store.ts');
    expect(p).not.toContain('файлы:');
    expect(p).toContain('- T-002 · в работе · «Кэш ответов API» · теги: cache, api · входит в: T-001');
    expect(p).not.toContain('- T-003 ·');
    expect(p).toContain('Сейчас у задачи: теги: cache, webhook; входит в: T-002; зависит от: T-002; связана с: T-001');
    expect(p).toContain('- line');
    expect(p).toContain('новых id не выдумывай');
  });

  it('buildLinkPrompt carries what the model would go reading: the start of each task text and of each «Решение»', () => {
    const root = fixtureRepo({ git: false });
    const t = readTask(root, 'T-003');
    const t1 = readTask(root, 'T-001');
    const long = { ...readTask(root, 'T-002'), body: `## Задача\n${'слово '.repeat(80)}\n\n## Связи\n` };
    const bare = { ...t1, id: 'T-009', title: 'Только название', body: '## Задача\nТолько название\n' };
    const records = [
      { ...makeRecordLike(), status: 'accepted' as const, body: '## Решение\n<!-- что выбрали и почему -->\nMarkdown-файл на сущность:\ngit мержит построчно.\n' },
    ];
    const p = buildLinkPrompt(t, [t1, long, bare, t], records, []);
    const lines = p.split('\n');
    const under = (prefix: string) => lines[lines.findIndex((l) => l.startsWith(prefix)) + 1];
    expect(p).toContain('Все данные — ниже, в этом сообщении: файлов и инструментов у тебя нет');
    expect(under('- T-001 ·')).toBe('  текст: Решить, где и как хранить карточки задач и записи решений, чтобы они жили в репо и мержились git.');
    // a long text is cut to GIST_CHARS with «…»; a text that is only the title adds no line
    const cut = under('- T-002 ·');
    expect(cut.startsWith('  текст: слово слово')).toBe(true);
    expect(cut.length - '  текст: '.length).toBeLessThanOrEqual(GIST_CHARS);
    expect(cut.endsWith('…')).toBe(true);
    expect(under('- T-009 ·')).not.toMatch(/^ {2}текст:/);
    // a record: the start of «Решение» without the hints of `qed draft`, under the record line; the count is of records
    expect(p).toContain('## Записи решений (1)\n- 2026-10-15 · D-2026-10-15-T001 · класс 1 · действует · «Markdown-файл» · T-001\n  решение: Markdown-файл на сущность: git мержит построчно.\n');
    expect(p).not.toContain('что выбрали');
    // with INDEX.md the same line goes under the index line of that record
    const index = '2026-10-15 · D-2026-10-15-T001 · класс 1 · действует · «Markdown-файл» · T-001';
    expect(buildLinkPrompt(t, [t], records, [index])).toContain(`${index}\n  решение: Markdown-файл на сущность: git мержит построчно.\n`);
  });

  it('buildLinkPrompt asks for Russian texts and short reasons, never field names or numbers in them', () => {
    const root = fixtureRepo({ git: false });
    const t = readTask(root, 'T-003');
    const p = buildLinkPrompt(t, [readTask(root, 'T-002'), t], [], []);
    expect(p).not.toMatch(/латиниц/);
    for (const needle of [
      'все тексты в нём — по-русски',
      'ровно одна причина на каждый id из parent, depends_on и related, даже если задача и в parent, и в depends_on',
      `Одна фраза до ${LIMITS.reasonChars} символов, в одну строку, без точки в конце`,
      '«что общего → что из этого следует»',
      'номера задач и записей (T-…, D-…)',
      'имена функций и полей (parent, depends_on, related и другие)',
      'коды символов (U+…)',
      'английские термины',
      'пояснения в скобках',
      '«стоит закрыть»',
      `Причина противоречия — до ${LIMITS.conflictReasonChars} символов, форма «что решили раньше → чем новая задача с этим спорит»`,
      `title — название до ${LIMITS.titleChars} символов: что сделать, без номеров задач и путей к файлам; если текущее хорошее, верни его`,
      'tags — до 5 коротких тегов по-русски в нижнем регистре; названия технологий пиши как пишутся (redis, react, git)',
      'не помнит номера задач',
      'не повторяй их',
      '«дубль»',
    ]) {
      expect(p).toContain(needle);
    }
    // without INDEX.md the records are listed with Russian statuses
    const withRecords = buildLinkPrompt(t, [t], [{ ...makeRecordLike(), status: 'accepted' }], []);
    expect(withRecords).toContain('- 2026-10-15 · D-2026-10-15-T001 · класс 1 · действует · «Markdown-файл» · T-001');
  });

  it('fixtures/link-response.json follows the reason rules (fake answers are the examples tests copy)', () => {
    const j = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'link-response.json'), 'utf8')) as {
      reasons: Record<string, string>;
      conflicts: Array<{ reason: string }>;
      tags: string[];
    };
    for (const r of Object.values(j.reasons)) {
      expect(r.length).toBeLessThanOrEqual(LIMITS.reasonChars);
      expect(r).not.toMatch(/[TD]-\d|\.$|[A-Za-z]/);
    }
    for (const c of j.conflicts) {
      expect(c.reason.length).toBeLessThanOrEqual(LIMITS.conflictReasonChars);
      expect(c.reason).not.toMatch(/[TD]-\d|\.$|[A-Za-z]/);
    }
    for (const tag of j.tags) expect(tag).toMatch(/^[а-яё -]+$/u);
  });

  it('«Связи»: one line per id, kinds joined, contradictions first, then «зависит от» → «входит в» → «связана с», ids with titles', () => {
    const titleOf = titleLookup(
      [
        { id: 'T-002', title: 'Кэш ответов API' },
        { id: 'T-003', title: 'Сброс кэша по вебхуку' },
        { id: 'T-007', title: 'Импорт уведомлений' },
        { id: 'T-009', title: 'Общий формат событий' },
      ] as Task[],
      [{ id: 'D-2026-10-18-T002', title: 'Кэш в памяти процесса' }] as Parameters<typeof titleLookup>[1],
    );
    const o = {
      parent: 'T-007',
      depends_on: ['T-002', 'T-007'],
      related: ['T-003', 'T-404', 'T-009'],
      reasons: { 'T-002': 'логировать нечего, пока нет самого кэша', 'T-007': 'общий формат событий → сначала он', 'T-003': 'те же ключи', 'T-099': 'не в связях' },
      conflicts: [
        { decision: 'D-2026-10-18-T002', reason: 'решили держать кэш в памяти → тут нужен общий' },
        { decision: 'D-2026-01-01-T001', reason: '' },
      ],
    };
    expect(linkLines(o, titleOf)).toEqual([
      '- противоречит решению D-2026-10-18-T002 «Кэш в памяти процесса» — решили держать кэш в памяти → тут нужен общий',
      '- противоречит решению D-2026-01-01-T001',
      '- зависит от T-002 «Кэш ответов API» — логировать нечего, пока нет самого кэша',
      '- входит в и зависит от T-007 «Импорт уведомлений» — общий формат событий → сначала он',
      '- связана с T-003 «Сброс кэша по вебхуку» — те же ключи',
      '- связана с T-404',
      '- связана с T-009 «Общий формат событий»',
    ]);
    // parent alone sits after depends_on; an id both parent and related gets one line
    expect(linkLines({ parent: 'T-007', depends_on: ['T-002'], related: ['T-007'] }, titleOf)).toEqual([
      '- зависит от T-002 «Кэш ответов API»',
      '- входит в и связана с T-007 «Импорт уведомлений»',
    ]);
    // ids written by hand that happen to be Object members get no reason
    expect(linkLines({ parent: null, depends_on: ['constructor'], related: ['toString'], reasons: {} }, titleOf)).toEqual([
      '- зависит от constructor',
      '- связана с toString',
    ]);
    const none = { task: 'T-001', title: 'x', kind: 'task' as const, parent: null, depends_on: [], related: [], tags: [], reasons: {}, conflicts: [], builds_on: [], warnings: [] };
    expect(linksSection(none, titleOf)).toBe('- связей нет');
    expect(renderLink(none, titleOf)).toEqual(['T-001 «x»: связей не нашлось']);
  });

  it('CLI: --json prints the outcome; failure prints ok:false and exits 1', async () => {
    const root = fixtureRepo();
    const ok = await cli(['--repo', root, 'link', 'T-003', '--json']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, task: 'T-003', parent: 'T-002' });
    const bad = await withEnvAsync({ QED_FAKE_FAIL: '1' }, () => cli(['--repo', root, 'link', 'T-003', '--json']));
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, task: 'T-003' });
    expect(bad.lines).toEqual([]);
    const text = await withEnvAsync({ QED_FAKE_FAIL: '1' }, () => cli(['--repo', root, 'link', 'T-003']));
    expect(text.code).toBe(1);
    expect(text.lines).toEqual(['поиск связей для T-003 «Инвалидация кэша по вебхуку»: Claude вышел с кодом 1: fake failure']);
    const human = await cli(['--repo', root, 'link', 'T-003']);
    expect(human.out.split('\n')).toEqual([
      'T-003 «Инвалидация кэша по вебхуку»: связи записаны',
      `- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — ${R_CONFLICT}`,
      `- входит в и зависит от T-002 «Кэш ответов API» — ${R_T002}`,
      `- связана с T-001 «Хранилище задач и решений в репо» — ${R_T001}`,
      'теги: cache, webhook, кэш, вебхук',
      '',
    ]);
  });
});

/** A card in memory for `applyResponse` / `buildLinkPrompt`. */
function card(id: string, title: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title,
    status: 'backlog',
    created: '2026-10-20T10:00:00+03:00',
    updated: '2026-10-20T10:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: false,
    merge: 'none',
    body: `## Задача\n${title}\n`,
    path: '',
    ...over,
  };
}

/** A record in memory: accepted, class 1, its date from the id. */
function rec(id: string, task: string, over: Partial<DecisionRecord> = {}): DecisionRecord {
  return { ...makeRecordLike(), id, task, date: id.slice(2, 12), title: `Запись ${id}`, status: 'accepted', body: '## Решение\nвыбор\n', ...over };
}

/** An answer of the link search with nothing in it but `over`. */
const answer = (over: Record<string, unknown> = {}) => ({ title: '', parent: null, depends_on: [], related: [], tags: [], reasons: {}, conflicts: [], ...over });

describe('link: the kind of a task and the records it builds on (T-025)', () => {
  it('the schema asks for kind (task | analysis) and builds_on [{decision, reason}], both required', () => {
    expect(LINK_SCHEMA.properties.kind).toEqual({ type: 'string', enum: ['task', 'analysis'] });
    expect(LINK_SCHEMA.properties.builds_on).toEqual({
      type: 'array',
      items: { type: 'object', properties: { decision: { type: 'string' }, reason: { type: 'string' } }, required: ['decision', 'reason'] },
    });
    expect(LINK_SCHEMA.required).toEqual(expect.arrayContaining(['kind', 'builds_on']));
  });

  it('the prompt marks analyses (a task after its status, a record at the end), lists records INDEX.md misses, tells the kind and what the task builds on', () => {
    const t = card('T-020', 'Кэш на диске', {
      kind: 'analysis',
      kind_manual: true,
      builds_on: [{ decision: 'D-2026-10-10-T010', reason: 'выбрали redis' }],
    });
    const tasks = [
      t,
      card('T-010', 'Выбрать хранилище кэша', { status: 'done', kind: 'analysis' }),
      card('T-012', 'Сделать кэш', { status: 'doing' }),
    ];
    const records = [
      rec('D-2026-10-10-T010', 'T-010', { title: 'Кэш в redis' }), // its task is an analysis
      rec('D-2026-10-11-T012', 'T-012', { title: 'Разбор очередей', files: ['src/x.ts', '.qed/analysis/T-012.md'] }), // its write-up is among its files
      rec('D-2026-10-12-T012', 'T-012', { title: 'Обычный выбор' }),
      rec('D-2026-10-12-T012-2', 'T-012', { title: 'Второй выбор того же дня' }),
    ];
    const index = ['2026-10-10 · D-2026-10-10-T010 · класс 1 · действует · «Кэш в redis» · T-010', '2026-10-12 · D-2026-10-12-T012 · класс 1 · действует · «Обычный выбор» · T-012'];
    const p = buildLinkPrompt(t, tasks, records, index);
    expect(p).toContain('- T-010 · готова · анализ · «Выбрать хранилище кэша» · теги:');
    expect(p).toContain('- T-012 · в работе · «Сделать кэш» · теги:');
    expect(p).toContain(`${index[0]} · анализ\n  решение: выбор\n`);
    expect(p).toContain(`${index[1]}\n  решение: выбор\n`);
    // records missing from INDEX.md get their own lines; a «-2» record is told apart from its namesake
    expect(p).toContain('## Записи решений (4)');
    expect(p).toContain('- 2026-10-11 · D-2026-10-11-T012 · класс 1 · действует · «Разбор очередей» · T-012 · анализ\n');
    expect(p).toContain('- 2026-10-12 · D-2026-10-12-T012-2 · класс 1 · действует · «Второй выбор того же дня» · T-012\n');
    expect(p.match(/D-2026-10-12-T012 ·/g)).toHaveLength(1);
    expect(p).toContain('; опирается на: D-2026-10-10-T010\nВид сейчас: анализ, выбран вручную\n');
    expect(buildLinkPrompt(card('T-020', 'x'), tasks, [], [])).toContain('опирается на: —\nВид сейчас: реализация\n');
    for (const needle of [
      '- kind — «analysis», если задача — выяснить, сравнить варианты, выбрать подход, исследовать: итог — разбор и запись решения, код проекта не меняется; иначе «task» (сделать, добавить, починить, изменить).',
      '- builds_on — записи решений (D-…), на выводы которых T-020 правда опирается: прежде всего закрытые анализы (помечены «анализ»)',
      // an empty list is the norm: three of three were filled up to the cap (T-062)
      `не больше ${LIMITS.maxBuildsOn}, обычно одна-две; пустой список — норма, если таких нет, до ${LIMITS.maxBuildsOn} не добирай; у каждой — причина по тем же правилам, что у reasons. Запись, которой задача противоречит, — только в conflicts.`,
      `пустой список — норма, если таких нет, до ${LIMITS.maxRelated} не добирай. Задача, которая повторяет T-020, — тоже related`,
      '- Задачу-анализ (помечена «анализ») не ставь в parent и depends_on — анализ задачу не держит: закрытый анализ → его запись в builds_on, идущий → задача в related.',
    ]) {
      expect(p).toContain(needle);
    }
  });

  it('applyResponse: kind — one of task | analysis, else the card keeps its own; a kind chosen by hand stays', () => {
    const t = card('T-020', 'x');
    const tasks = [t];
    expect(applyResponse(t, tasks, [], answer({ kind: 'analysis' }))).toMatchObject({ kind: 'analysis', outcome: { kind: 'analysis' } });
    expect(applyResponse(t, tasks, [], answer({ kind: ' Analysis ' })).kind).toBe('analysis');
    expect(applyResponse(t, tasks, [], answer({ kind: 'task' })).outcome.kind).toBe('task');
    const analysis = card('T-020', 'x', { kind: 'analysis' });
    for (const junk of [undefined, 'исследование', 42, null]) {
      const a = applyResponse(analysis, [analysis], [], answer({ kind: junk }));
      expect([a.kind, a.outcome.kind]).toEqual([null, 'analysis']);
    }
    const manual = card('T-020', 'x', { kind_manual: true });
    expect(applyResponse(manual, [manual], [], answer({ kind: 'analysis' }))).toMatchObject({ kind: 'analysis', outcome: { kind: 'task' } });
  });

  it('applyResponse: «связана с» does not repeat the parent or a dependency of the answer (T-190)', () => {
    const t = card('T-020', 'x');
    const tasks = [t, card('T-001', 'a'), card('T-002', 'b'), card('T-003', 'c')];
    const a = applyResponse(t, tasks, [], answer({ parent: 'T-001', depends_on: ['T-002'], related: ['T-001', 'T-002', 'T-003'], reasons: { 'T-001': 'р', 'T-002': 'р', 'T-003': 'р' } }));
    expect([a.outcome.parent, a.outcome.depends_on, a.outcome.related]).toEqual(['T-001', ['T-002'], ['T-003']]);
    expect(a.outcome.warnings).toEqual([]);
  });

  it('applyResponse: builds_on takes standing records of other tasks, swaps a replaced one for its replacement, drops the rest with a warning', () => {
    const t = card('T-020', 'Кэш на диске', { linked: true });
    const tasks = [t, card('T-010', 'Выбрать хранилище кэша', { status: 'done', kind: 'analysis' }), card('T-012', 'Другая')];
    const records = [
      rec('D-2026-10-10-T010', 'T-010', { title: 'Кэш в redis', files: ['.qed/analysis/T-010.md'] }),
      rec('D-2026-10-11-T012', 'T-012', { status: 'rejected', title: 'Отклонённый' }),
      rec('D-2026-10-12-T012', 'T-012', { status: 'draft', title: 'Черновой' }),
      rec('D-2026-10-13-T012', 'T-012', { status: 'superseded', title: 'Старый выбор' }),
      rec('D-2026-10-14-T012', 'T-012', { title: 'Новый выбор', supersedes: ['D-2026-10-13-T012'] }),
      rec('D-2026-10-15-T020', 'T-020', { title: 'Свой выбор' }),
      rec('D-2026-10-16-T012', 'T-012', { title: 'Спорный выбор' }),
      rec('D-2026-10-17-T012', 'T-012', { title: 'Третий' }),
      rec('D-2026-10-18-T012', 'T-012', { title: 'Четвёртый' }),
    ];
    const long = `выбрали формат и место хранения кэша ${'и это определяет всё остальное '.repeat(3)}`;
    const a = applyResponse(
      t,
      tasks,
      records,
      answer({
        conflicts: [{ decision: 'D-2026-10-16-T012', reason: 'решили иначе → спорит' }],
        builds_on: [
          { decision: 'D-2026-10-10-T010', reason: 'выбрали redis → кэш строим на нём.' },
          { decision: 'D-2099-01-01-T001', reason: 'выдуманная' },
          { decision: 'D-2026-10-11-T012', reason: 'x' },
          { decision: 'D-2026-10-12-T012', reason: 'x' },
          { decision: 'D-2026-10-13-T012', reason: 'тот же выбор места' },
          { decision: 'D-2026-10-15-T020', reason: 'своя' },
          { decision: 'D-2026-10-16-T012', reason: 'спорит' },
          { decision: 'D-2026-10-10-T010', reason: 'дубль' },
          { decision: 'D-2026-10-17-T012', reason: long },
          { decision: 'D-2026-10-18-T012', reason: 'четвёртая' },
          { reason: 'без записи' },
          'D-2026-10-18-T012',
        ],
      }),
    );
    const cut = a.outcome.builds_on[2].reason;
    expect(a.outcome.builds_on).toEqual([
      { decision: 'D-2026-10-10-T010', reason: 'выбрали redis → кэш строим на нём' },
      { decision: 'D-2026-10-14-T012', reason: 'тот же выбор места' },
      { decision: 'D-2026-10-17-T012', reason: cut },
    ]);
    expect(cut.length).toBeLessThanOrEqual(LIMITS.reasonChars);
    expect(cut.endsWith('…')).toBe(true);
    expect(a.outcome.warnings).toEqual([
      'опирается на D-2099-01-01-T001 — такой записи нет, отброшено',
      'опирается на D-2026-10-11-T012 «Отклонённый» — запись отклонена, отброшено',
      'опирается на D-2026-10-12-T012 «Черновой» — черновик, отброшено',
      'опирается на D-2026-10-13-T012 «Старый выбор» — запись заменена, взята D-2026-10-14-T012 «Новый выбор»',
      'опирается на D-2026-10-15-T020 «Свой выбор» — это запись самой задачи, отброшено',
      'опирается на D-2026-10-16-T012 «Спорный выбор» — она же в противоречиях, отброшено',
      `причина для D-2026-10-17-T012 длиннее ${LIMITS.reasonChars} символов — обрезана`,
      `записей, на которые задача опирается, больше ${LIMITS.maxBuildsOn} — лишние отброшены`,
    ]);
    expect(a.outcome.conflicts.map((c) => c.decision)).toEqual(['D-2026-10-16-T012']);
    // no builds_on in the answer (an older one) → nothing, no warning
    expect(applyResponse(t, tasks, records, answer()).outcome).toMatchObject({ builds_on: [], warnings: [] });
  });

  it('latestSuccessor follows the chain of replacements to the newest standing record; none → null', () => {
    const chain = [
      rec('D-2026-10-01-T001', 'T-001', { status: 'superseded' }),
      rec('D-2026-10-02-T001', 'T-001', { status: 'superseded', supersedes: ['D-2026-10-01-T001'] }),
      rec('D-2026-10-03-T001', 'T-001', { supersedes: ['D-2026-10-02-T001'] }),
      rec('D-2026-10-03-T001-2', 'T-001', { supersedes: ['D-2026-10-02-T001'] }), // the same day, later
      rec('D-2026-10-04-T001', 'T-001', { status: 'draft', supersedes: ['D-2026-10-03-T001-2'] }), // a draft replaces nothing
    ];
    expect(latestSuccessor(chain, 'D-2026-10-01-T001')?.id).toBe('D-2026-10-03-T001-2');
    expect(latestSuccessor(chain, 'D-2026-10-03-T001')).toBeNull();
    const loop = [rec('D-2026-10-01-T001', 'T-001', { status: 'superseded', supersedes: ['D-2026-10-02-T001'] }), rec('D-2026-10-02-T001', 'T-001', { status: 'superseded', supersedes: ['D-2026-10-01-T001'] })];
    expect(latestSuccessor(loop, 'D-2026-10-01-T001')).toBeNull();
    // the newest replacement was replaced in turn by a rejected one: an older replacement still stands
    const forked = [
      rec('D-2026-10-01-T001', 'T-001', { status: 'superseded' }),
      rec('D-2026-10-02-T001', 'T-001', { supersedes: ['D-2026-10-01-T001'] }),
      rec('D-2026-10-03-T001', 'T-001', { status: 'superseded', supersedes: ['D-2026-10-01-T001'] }),
      rec('D-2026-10-04-T001', 'T-001', { status: 'rejected', supersedes: ['D-2026-10-03-T001'] }),
    ];
    expect(latestSuccessor(forked, 'D-2026-10-01-T001')?.id).toBe('D-2026-10-02-T001');
    // the same day: the number after the id counts as a number (-10 is newer than -9)
    const sameDay = [rec('D-2026-10-05-T001-9', 'T-001', { supersedes: ['D-2026-10-01-T001'] }), rec('D-2026-10-05-T001-10', 'T-001', { supersedes: ['D-2026-10-01-T001'] })];
    expect(latestSuccessor(sameDay, 'D-2026-10-01-T001')?.id).toBe('D-2026-10-05-T001-10');
    // the answer names a replaced record nothing standing replaced
    const t = card('T-020', 'x');
    const a = applyResponse(t, [t], loop, answer({ builds_on: [{ decision: 'D-2026-10-01-T001', reason: 'x' }] }));
    expect(a.outcome.builds_on).toEqual([]);
    expect(a.outcome.warnings).toEqual(['опирается на D-2026-10-01-T001 «Запись D-2026-10-01-T001» — запись заменена, а действующей замены нет, отброшено']);
  });

  it('applyResponse: a record replaced by a standing one counts as replaced even when its copy says it stands; a bare id is taken', () => {
    const t = card('T-020', 'x');
    const records = [
      // the copy of a task worktree: made before the main checkout closed T-012 with its replacement
      rec('D-2026-10-10-T010', 'T-010', { title: 'Старый выбор' }),
      rec('D-2026-10-22-T012', 'T-012', { title: 'Новый выбор', supersedes: ['D-2026-10-10-T010'] }),
      rec('D-2026-10-11-T010', 'T-010', { title: 'Другой выбор' }),
    ];
    const a = applyResponse(t, [t], records, answer({ builds_on: [{ decision: 'D-2026-10-10-T010', reason: 'тот же выбор' }, 'D-2026-10-11-T010'] }));
    expect(a.outcome.builds_on).toEqual([
      { decision: 'D-2026-10-22-T012', reason: 'тот же выбор' },
      { decision: 'D-2026-10-11-T010', reason: '' },
    ]);
    expect(a.outcome.warnings).toEqual(['опирается на D-2026-10-10-T010 «Старый выбор» — запись заменена, взята D-2026-10-22-T012 «Новый выбор»']);
  });

  it('applyResponse: «входит в» / «зависит от» an analysis from the answer becomes «связана с», no room — dropped; links a person gave stay', () => {
    const others = [
      card('T-010', 'Анализ кэша', { kind: 'analysis', status: 'doing' }),
      card('T-011', 'Анализ очередей', { kind: 'analysis', status: 'done' }),
      card('T-002', 'Кэш'),
      card('T-003', 'Сброс'),
      card('T-004', 'Логи'),
      card('T-005', 'Метрики'),
    ];
    const t = card('T-020', 'Кэш на диске', { linked: true });
    const a = applyResponse(
      t,
      [t, ...others],
      [],
      answer({
        parent: 'T-010',
        depends_on: ['T-010', 'T-011', 'T-002'],
        related: ['T-003'],
        reasons: { 'T-010': 'тот же кэш → смотреть вместе', 'T-011': 'очередь сброса → смотреть вместе', 'T-002': 'нужен сам кэш → сначала он' },
      }),
    );
    expect(a.outcome).toMatchObject({ parent: null, depends_on: ['T-002'], related: ['T-010', 'T-011', 'T-003'] });
    expect(a.outcome.reasons).toEqual({ 'T-002': 'нужен сам кэш → сначала он', 'T-010': 'тот же кэш → смотреть вместе', 'T-011': 'очередь сброса → смотреть вместе' });
    expect(a.outcome.warnings).toEqual([
      'входит в и зависит от T-010 «Анализ кэша» — это анализ, связь заменена на «связана с»',
      'зависит от T-011 «Анализ очередей» — это анализ, связь заменена на «связана с»',
    ]);
    for (const w of a.outcome.warnings) expect(claimsDone(w)).toBe(false);

    // first search: «связана с» a person gave fills the places → the analysis is dropped; the person's parent stays
    const first = card('T-020', 'Кэш на диске', { parent: 'T-011', depends_on: ['T-011'], related: ['T-003', 'T-004', 'T-005'] });
    const b = applyResponse(first, [first, ...others], [], answer({ parent: 'T-011', depends_on: ['T-010'], related: ['T-002'] }));
    expect(b.outcome).toMatchObject({ parent: 'T-011', depends_on: ['T-011'], related: ['T-003', 'T-004', 'T-005'] });
    expect(b.outcome.warnings).toEqual(['зависит от T-010 «Анализ кэша» — это анализ, связь отброшена', 'связанных задач больше 3 — лишние отброшены']);
  });
});

describe('link with fake claude: kind and builds_on in the card (T-025)', () => {
  /** An accepted analysis record of T-001 with «Не проверено» and its write-up among the files. */
  const analysisRecord = (root: string, id = 'D-2026-10-20-T001') =>
    makeRecord(root, {
      id,
      task: 'T-001',
      title: 'Формат хранения задач — markdown',
      class: 1,
      files: ['.qed/analysis/T-001.md'],
      body: '## Решение\nMarkdown на сущность.\nРазбор — .qed/analysis/T-001.md\n\n## Не проверено\nскорость на HDD\n\n## Доказательства\ntest: x → exit 0\n',
    });

  it('writes the kind and builds_on; «Связи» gets «опирается на» before the tasks, keeps a line written by hand, never repeats a line', () => {
    const root = fixtureRepo();
    analysisRecord(root);
    const t = readTask(root, 'T-003');
    writeTask(root, { ...t, body: t.body.replace('## Связи\n', '## Связи\n- см. обсуждение в чате\n') });
    const R = 'выбрали формат хранения → кэш хранится так же';
    const out = fakeOutput({
      title: 'Инвалидация кэша по вебхуку',
      kind: 'analysis',
      parent: 'T-002',
      depends_on: ['T-002'],
      related: ['T-001'],
      reasons: { 'T-002': 'тот же кэш → сначала он' },
      conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → вебхук его не сбросит' }],
      builds_on: [{ decision: 'D-2026-10-20-T001', reason: R }],
    });
    const o = withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-003'));
    expect(o).toMatchObject({ kind: 'analysis', builds_on: [{ decision: 'D-2026-10-20-T001', reason: R }], warnings: [] });
    const after = readTask(root, 'T-003');
    expect(after.kind).toBe('analysis');
    expect(after.kind_manual).toBeUndefined();
    expect(after.builds_on).toEqual([{ decision: 'D-2026-10-20-T001', reason: R }]);
    const file = fs.readFileSync(after.path, 'utf8');
    expect(file).toContain('\nkind: analysis\n');
    expect(file).toContain(`builds_on:\n  - decision: D-2026-10-20-T001\n    reason: ${R}\n`);
    const links = [
      '## Связи',
      '- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — кэш в памяти → вебхук его не сбросит',
      `- опирается на D-2026-10-20-T001 «Формат хранения задач — markdown» — ${R}`,
      '- входит в и зависит от T-002 «Кэш ответов API» — тот же кэш → сначала он',
      '- связана с T-001 «Хранилище задач и решений в репо»',
      '- см. обсуждение в чате',
      '',
      '## Критерии готовности',
    ].join('\n');
    expect(after.body).toContain(links);
    // a repeated search and the rebuild of the hook give the same section, one line each
    withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-003'));
    const again = readTask(root, 'T-003');
    expect(again.body).toContain(links);
    const titleOf = titleLookup([readTask(root, 'T-001'), readTask(root, 'T-002'), again], [{ id: 'D-2026-10-20-T001', title: 'Формат хранения задач — markdown' }, { id: 'D-2026-10-18-T002', title: 'Map с TTL внутри процесса вместо Redis' }] as DecisionRecord[]);
    const once = bodyWithLinks(again, titleOf);
    expect(bodyWithLinks({ ...again, body: once }, titleOf)).toBe(once);
    expect(once.match(/- опирается на /g)).toHaveLength(1);
    expect(once.match(/- см\. обсуждение в чате/g)).toHaveLength(1);
    // the human output names the kind of an analysis right after the main line
    expect(renderLink(o, titleOf).slice(0, 3)).toEqual([
      'T-003 «Инвалидация кэша по вебхуку»: связи записаны',
      'вид: анализ',
      '- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — кэш в памяти → вебхук его не сбросит',
    ]);
    expect(renderLink({ ...o, kind: 'task' }, titleOf)[1]).not.toMatch(/^вид:/);
    // the answer says «task» now: the kind is written back (the field leaves the card)
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ kind: 'task' }) }, () => linkTask(root, 'T-003'));
    expect(readTask(root, 'T-003').kind).toBeUndefined();
    expect(fs.readFileSync(after.path, 'utf8')).not.toMatch(/^kind:/m);
  });

  it('a first search keeps every builds_on of the card, a repeated one only those added by hand; a kind chosen by hand stays', () => {
    const root = fixtureRepo();
    analysisRecord(root);
    analysisRecord(root, 'D-2026-10-21-T001');
    analysisRecord(root, 'D-2026-10-22-T001');
    const t = readTask(root, 'T-003'); // linked: false
    writeTask(root, {
      ...t,
      kind_manual: true, // a person said «реализация»
      builds_on: [
        { decision: 'D-2026-10-20-T001', reason: '', manual: true },
        { decision: 'D-2026-10-21-T001', reason: 'было до поиска' },
      ],
    });
    const out = fakeOutput({
      kind: 'analysis',
      builds_on: [
        { decision: 'D-2026-10-20-T001', reason: 'причина из ответа' },
        { decision: 'D-2026-10-22-T001', reason: 'новая запись' },
      ],
    });
    const o = withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-003'));
    const expected = [
      { decision: 'D-2026-10-20-T001', reason: 'причина из ответа', manual: true },
      { decision: 'D-2026-10-21-T001', reason: 'было до поиска' },
      { decision: 'D-2026-10-22-T001', reason: 'новая запись' },
    ];
    expect(o.builds_on).toEqual(expected);
    expect(o.kind).toBe('task');
    let card = readTask(root, 'T-003');
    expect(card).toMatchObject({ kind_manual: true, builds_on: expected, linked: true });
    expect(card.kind).toBeUndefined();
    // repeated search: only the entry added by hand survives, the answer adds its own
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({ kind: 'analysis', builds_on: [] }) }, () => linkTask(root, 'T-003'));
    card = readTask(root, 'T-003');
    expect(card.builds_on).toEqual([{ decision: 'D-2026-10-20-T001', reason: 'причина из ответа', manual: true }]);
    expect(card.body.match(/- опирается на /g)).toHaveLength(1);
    // nothing left → no field at all
    writeTask(root, { ...card, builds_on: [{ decision: 'D-2026-10-21-T001', reason: 'x' }] });
    withEnv({ QED_FAKE_OUTPUT: fakeOutput({}) }, () => linkTask(root, 'T-003'));
    expect(fs.readFileSync(readTask(root, 'T-003').path, 'utf8')).not.toContain('builds_on');
  });

  it('T-244: a record built on by hand is no conflict; a task given «связана с» that the answer makes the parent or a dependency is that link alone', () => {
    const root = fixtureRepo();
    analysisRecord(root);
    const t = readTask(root, 'T-003'); // linked: false, parent T-002
    writeTask(root, { ...t, parent: null, depends_on: [], related: ['T-002', 'T-001'], builds_on: [{ decision: 'D-2026-10-20-T001', reason: '', manual: true }] });
    const out = fakeOutput({
      parent: 'T-002',
      related: ['T-001'],
      reasons: { 'T-002': 'тот же кэш → его продолжение', 'T-001': 'то же хранилище → смотреть вместе' },
      conflicts: [
        { decision: 'D-2026-10-20-T001', reason: 'спорит с выбором' },
        { decision: 'D-2026-10-15-T001', reason: 'спорит по делу' },
      ],
    });
    const o = withEnv({ QED_FAKE_OUTPUT: out }, () => linkTask(root, 'T-003'));
    expect(o).toMatchObject({ parent: 'T-002', related: ['T-001'] });
    expect(o.conflicts.map((c) => c.decision)).toEqual(['D-2026-10-15-T001']);
    expect(o.warnings).toContain('противоречит решению D-2026-10-20-T001 «Формат хранения задач — markdown» — задача на неё опирается, отброшено');
    const card = readTask(root, 'T-003');
    expect(card).toMatchObject({ parent: 'T-002', related: ['T-001'] });
    expect(card.link_conflicts?.map((c) => c.decision)).toEqual(['D-2026-10-15-T001']);
    expect(card.body.match(/T-002 «/g)).toHaveLength(1);
  });

  it('T-244: the prompt — the records of the parent and dependencies first among footings; no padding of the lines outside tasks', () => {
    const t = card('T-020', 'Кэш на диске');
    const prompt = buildLinkPrompt(t, [t], [], [], ['2026-11-03 · вне задач — из чата «Кэш»: факт: ключ по URL']);
    expect(prompt).toContain('первым смотри записи задачи из parent и depends_on');
    expect(prompt).toContain('пустой список — норма, до 3 не добирай');
  });

  it('a kind a person chose while the search was running stays', () => {
    const root = fixtureRepo();
    const runner = () => {
      const t = readTask(root, 'T-003');
      writeTask(root, { ...t, kind: 'analysis', kind_manual: true }); // «Сделать анализом» from the board meanwhile
      const resp = answer({ kind: 'task' });
      return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(resp), structured_output: resp }) + '\n', stderr: '', timedOut: false };
    };
    expect(linkTask(root, 'T-003', { runner }).kind).toBe('analysis');
    expect(readTask(root, 'T-003')).toMatchObject({ kind: 'analysis', kind_manual: true });
  });

  it('T-207: a dependency put on the card while the search was running (`qed start --base`) stays, out of «связана с»', () => {
    const root = fixtureRepo();
    writeTask(root, { ...readTask(root, 'T-003'), depends_on: [], related: [] });
    const runner = () => {
      const t = readTask(root, 'T-003');
      writeTask(root, { ...t, depends_on: [...t.depends_on, 'T-001'] }); // the session opened with base T-001 meanwhile
      const resp = answer({ kind: 'task', depends_on: ['T-002'], related: ['T-001'], reasons: { 'T-002': 'тот же кэш', 'T-001': 'хранилище' } });
      return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(resp), structured_output: resp }) + '\n', stderr: '', timedOut: false };
    };
    const o = linkTask(root, 'T-003', { runner });
    expect(o.depends_on).toEqual(['T-002', 'T-001']);
    expect(o.related).toEqual([]);
    expect(readTask(root, 'T-003')).toMatchObject({ depends_on: ['T-002', 'T-001'], related: [] });
  });

  it('in a task worktree: the main checkout’s records and INDEX.md lines join the prompt, and builds_on may name them', () => {
    const main = fixtureRepo();
    fs.writeFileSync(indexPath(main), '# INDEX\n2026-10-15 · D-2026-10-15-T001 · класс 1 · действует · «Markdown-файл» · T-001\n', 'utf8');
    const wt = taskWorktree(main, 'T-003');
    // an analysis closed in the main checkout after the worktree was made
    analysisRecord(main);
    fs.appendFileSync(indexPath(main), '2026-10-20 · D-2026-10-20-T001 · класс 1 · действует · «Формат хранения задач — markdown» · T-001\n', 'utf8');
    expect(indexLinesWithMain(wt)).toEqual([
      '2026-10-15 · D-2026-10-15-T001 · класс 1 · действует · «Markdown-файл» · T-001',
      '2026-10-20 · D-2026-10-20-T001 · класс 1 · действует · «Формат хранения задач — markdown» · T-001',
    ]);
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const out = fakeOutput({ builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат уже выбран' }] });
    const o = withEnv({ QED_FAKE_OUTPUT: out, QED_FAKE_LOG: log }, () => linkTask(wt, 'T-003'));
    expect(o).toMatchObject({ builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат уже выбран' }], warnings: [] });
    expect(lastLog(log).stdin).toContain('2026-10-20 · D-2026-10-20-T001 · класс 1 · действует · «Формат хранения задач — markdown» · T-001 · анализ\n  решение: Markdown на сущность. Разбор — .qed/analysis/T-001.md\n');
    expect(readTask(wt, 'T-003').body).toContain('- опирается на D-2026-10-20-T001 «Формат хранения задач — markdown» — формат уже выбран\n');
    expect(fs.existsSync(path.join(wt, '.qed', 'decisions', 'D-2026-10-20-T001.md'))).toBe(false);
  });
});

/** A record as `buildLinkPrompt` reads it (no INDEX.md). */
function makeRecordLike(): Parameters<typeof buildLinkPrompt>[2][number] {
  return {
    id: 'D-2026-10-15-T001',
    task: 'T-001',
    date: '2026-10-15',
    title: 'Markdown-файл',
    class: 1,
    status: 'draft',
    supersedes: [],
    files: [],
    tags: [],
    reusable: false,
    revisit_when: '',
    model: '',
    confidence: 'medium',
    human_reviewed: false,
    body: '',
    path: '',
  };
}

describe('link: the text of a task (T-020)', () => {
  /** A runner that answers `resp` — and first runs `meanwhile`, as a change of the card while Claude thinks. */
  const runnerOf = (resp: Record<string, unknown>, seen: { prompt?: string } = {}, meanwhile?: () => void) => (o: { prompt: string }) => {
    seen.prompt = o.prompt;
    meanwhile?.();
    return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(resp), structured_output: resp }) + '\n', stderr: '', timedOut: false };
  };

  it('the prompt carries the whole «Задача», the lines under its ### headers too, and the other tasks’ gists likewise', () => {
    const root = fixtureRepo();
    const body = (text: string) => `## Задача\n${text}\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;
    writeTask(root, { ...readTask(root, 'T-003'), body: body('Первая строка\n\n### Подробнее\n- перевести логи на JSON\n<!-- подсказка -->\n- убрать старый формат') });
    writeTask(root, { ...readTask(root, 'T-002'), body: body('### Контекст\nОтветы внешнего API кэшировать на 60 секунд') });
    const seen: { prompt?: string } = {};
    linkTask(root, 'T-003', { runner: runnerOf(answer({ kind: 'task' }), seen) });
    expect(seen.prompt).toContain('Текст:\nПервая строка\n### Подробнее\n- перевести логи на JSON\n- убрать старый формат\nСейчас у задачи:');
    expect(seen.prompt).not.toContain('подсказка');
    expect(seen.prompt).toContain('  текст: ### Контекст Ответы внешнего API кэшировать на 60 секунд\n');
  });

  it('a title from a first line that is a ### header or a comment is still the derived one: the AI title replaces it', () => {
    const root = fixtureRepo();
    const header = newTask(root, { title: '### Контекст', text: '### Контекст\nСбрасывать кэш по событию очереди' });
    const comment = newTask(root, { title: '<!-- черновик -->', text: '<!-- черновик -->\nСбрасывать кэш по событию очереди' });
    for (const t of [header, comment]) linkTask(root, t.id, { runner: runnerOf(answer({ title: 'Сброс кэша по очереди', kind: 'task' })) });
    expect(readTask(root, header.id).title).toBe('Сброс кэша по очереди');
    expect(readTask(root, comment.id).title).toBe('Сброс кэша по очереди');
  });

  it('the text changed while Claude was thinking: the answer is dropped and nothing written — the card may hold a newer search', () => {
    const root = fixtureRepo();
    const before = readTask(root, 'T-003');
    const changed = `## Задача\nДругой текст: сброс по очереди\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;
    const meanwhile = () => writeTask(root, { ...readTask(root, 'T-003'), title: 'Другой текст', body: changed, linked: true, tags: ['очередь'] });
    expect(() => linkTask(root, 'T-003', { runner: runnerOf(answer({ title: 'Инвалидация кэша', parent: 'T-002', tags: ['вебхук'] }), {}, meanwhile) })).toThrow(
      /^поиск связей для T-003 «Инвалидация кэша по вебхуку»: текст задачи изменился, пока искались связи — ответ по прежнему тексту отброшен \(повторить — qed link T-003\)$/,
    );
    // what the change wrote stays as it is: no AI title, no links of the old text, not marked unlinked over it
    expect(readTask(root, 'T-003')).toMatchObject({ title: 'Другой текст', linked: true, tags: ['очередь'], parent: before.parent });
    expect(readTask(root, 'T-003').body).toBe(changed);
    // a change elsewhere in the card is no change of the text: the answer is written
    const notes = () => writeTask(root, { ...readTask(root, 'T-003'), body: `${readTask(root, 'T-003').body}заметка\n` });
    expect(linkTask(root, 'T-003', { runner: runnerOf(answer({ title: 'Сброс кэша по очереди', tags: ['очередь'] }), {}, notes) }).tags).toEqual(['очередь']);
  });
});

describe('link: the point a conflict disputes and conflicts settled already (T-177)', () => {
  const BASIS = '## Решение\nКэш в памяти процесса.\n\n## На чём стоит\n- вкус: кэш живёт в процессе — так сказал владелец\n- факт: два процесса делят один ключ (замер 21.10)\n- допущение: второй процесс не появится\n';

  it('the schema asks every conflict for its point; the prompt numbers the points of a record under it', () => {
    expect(LINK_SCHEMA.properties.conflicts.items.properties.point).toEqual({ type: 'integer' });
    expect(LINK_SCHEMA.properties.conflicts.items.required).toEqual(['decision', 'reason', 'point']);
    const t = card('T-020', 'Кэш на диске');
    const p = buildLinkPrompt(t, [t], [rec('D-2026-10-10-T010', 'T-010', { body: BASIS }), rec('D-2026-10-11-T011', 'T-011')], []);
    expect(p).toContain(
      [
        '  решение: Кэш в памяти процесса.',
        '  основа 1 — вкус: кэш живёт в процессе — так сказал владелец',
        '  основа 2 — факт: два процесса делят один ключ (замер 21.10)',
        '  основа 3 — допущение: второй процесс не появится',
      ].join('\n'),
    );
    // a record without the section gets no such lines
    // the next block follows right after it, whatever it is
    expect(p).toMatch(/D-2026-10-11-T011 · класс 1 · действует · «Запись D-2026-10-11-T011» · T-011\n {2}решение: выбор\n\n## /);
    expect(p).toContain('- conflicts[].point — номер строки «основа N» этой записи, с которой задача спорит');
  });

  it('applyResponse: the point named by its number brings its text, basis and source; a number out of range or 0 — no basis', () => {
    const t = card('T-020', 'x');
    const records = [rec('D-2026-10-10-T010', 'T-010', { body: BASIS }), rec('D-2026-10-11-T011', 'T-011')];
    const a = applyResponse(t, [t], records, answer({ conflicts: [{ decision: 'D-2026-10-10-T010', reason: 'один процесс → тут два', point: 2 }] }));
    expect(a.outcome.conflicts).toEqual([
      { decision: 'D-2026-10-10-T010', reason: 'один процесс → тут два', point: 'два процесса делят один ключ', basis: 'fact', source: 'замер 21.10' },
    ]);
    expect(a.outcome.warnings).toEqual([]);
    // a point given as text of a number is read too; a taste has no source
    const b = applyResponse(t, [t], records, answer({ conflicts: [{ decision: 'D-2026-10-10-T010', reason: 'r', point: '1' }] }));
    expect(b.outcome.conflicts[0]).toEqual({ decision: 'D-2026-10-10-T010', reason: 'r', point: 'кэш живёт в процессе — так сказал владелец', basis: 'taste' });
    const c = applyResponse(
      t,
      [t],
      records,
      answer({
        conflicts: [
          { decision: 'D-2026-10-10-T010', reason: 'r', point: 7 },
          { decision: 'D-2026-10-11-T011', reason: 'r', point: 0 },
        ],
      }),
    );
    expect(c.outcome.conflicts).toEqual([
      { decision: 'D-2026-10-10-T010', reason: 'r' },
      { decision: 'D-2026-10-11-T011', reason: 'r' },
    ]);
    expect(c.outcome.warnings).toEqual(['противоречит решению D-2026-10-10-T010 «Запись D-2026-10-10-T010» — у записи нет строки основы 7, противоречие без основы']);
    // an old answer without the point
    expect(applyResponse(t, [t], records, answer({ conflicts: [{ decision: 'D-2026-10-11-T011', reason: 'r' }] })).outcome.conflicts).toEqual([{ decision: 'D-2026-10-11-T011', reason: 'r' }]);
  });

  it('linkTask: the card keeps the point; a conflict with a record the task builds on has revised is settled — «Связи» say where', () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Кэш общий для процессов', body: '## Решение\nОбщий кэш.\n\n## Пересматривает\n- D-2026-10-18-T002: кэш теперь общий\n\n## Доказательства\ntest: x → exit 0\n' });
    const fresh = fs.readFileSync(path.join(root, '.qed', 'decisions', 'D-2026-10-18-T002.md'), 'utf8');
    fs.writeFileSync(path.join(root, '.qed', 'decisions', 'D-2026-10-18-T002.md'), fresh.replace('## Решение\n', '## На чём стоит\n- факт: один процесс приложения (код)\n\n## Решение\n'));
    const out = (builds: unknown[]) =>
      fakeOutput({ conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → вебхук его не сбросит', point: 1 }], builds_on: builds });
    // live: the point and its basis in the card, «спорит с фактом» in «Связи»
    const live = withEnv({ QED_FAKE_OUTPUT: out([]) }, () => linkTask(root, 'T-003'));
    expect(live.settled).toEqual({});
    const a = readTask(root, 'T-003');
    expect(a.link_conflicts).toEqual([{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → вебхук его не сбросит', point: 'один процесс приложения', basis: 'fact', source: 'код' }]);
    expect(fs.readFileSync(a.path, 'utf8')).toContain('link_conflicts:\n  - decision: D-2026-10-18-T002\n    reason: кэш в памяти → вебхук его не сбросит\n    point: один процесс приложения\n    basis: fact\n    source: код\n');
    expect(a.body).toContain('- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» · спорит с фактом — кэш в памяти → вебхук его не сбросит\n');
    // the task builds on the record that revised it: the conflict is settled, the card still keeps it
    const settled = withEnv({ QED_FAKE_OUTPUT: out([{ decision: 'D-2026-10-20-T001', reason: 'общий кэш' }]) }, () => linkTask(root, 'T-003'));
    expect(settled.settled).toEqual({ 'D-2026-10-18-T002': 'D-2026-10-20-T001' });
    const b = readTask(root, 'T-003');
    expect(b.link_conflicts?.[0].basis).toBe('fact');
    expect(b.body).toContain('- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» · уже пересмотрено в D-2026-10-20-T001 «Кэш общий для процессов» — кэш в памяти → вебхук его не сбросит\n');
    expect(b.body).toContain('- опирается на D-2026-10-20-T001 «Кэш общий для процессов» — общий кэш\n');
    // «qed unuse» of that record makes the conflict live again
    const program = buildProgram();
    program.exitOverride();
    return program.parseAsync(['node', 'qed', '--repo', root, 'unuse', 'T-003', 'D-2026-10-20-T001'], { from: 'node' }).then(() => {
      expect(readTask(root, 'T-003').body).toContain('· спорит с фактом — кэш в памяти');
    });
  });
});

describe('link on Codex (T-243): the board gives the work to Codex — the main agent or the one chosen', () => {
  const FAKE_CODEX = path.join(FIXTURES, 'fake-codex-answer.mjs');
  // the answer of Codex in the strict shape: the map of reasons as [{key, value}]
  const answer = JSON.stringify({
    title: 'Инвалидация кэша по вебхуку',
    kind: 'task',
    parent: 'T-002',
    depends_on: ['T-002'],
    related: ['T-001'],
    tags: ['кэш'],
    reasons: [
      { key: 'T-002', value: R_T002 },
      { key: 'T-001', value: R_T001 },
    ],
    conflicts: [],
    builds_on: [],
    outside: [],
  });

  it('the main Codex: codex exec on its own model and config.yaml’s level; the links land in the card; Claude is not asked', () => {
    const root = fixtureRepo();
    const dump = tmpDir('qed-link-codex-');
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const o = withEnv({ QED_CODEX_BIN: FAKE_CODEX, FAKE_CODEX_DUMP: dump, FAKE_CODEX_ANSWER: answer, FAKE_CODEX_MODE: undefined, QED_FAKE_LOG: log, CODEX_HOME: tmpDir('qed-codex-home-') }, () =>
      linkTask(root, 'T-003', { board: { link_model: 'haiku', link_effort: 'high', chat_agent: 'codex', link_agent: null, link_codex_model: null, link_codex_effort: null } }),
    );
    expect(o).toMatchObject({ parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], reasons: { 'T-002': R_T002, 'T-001': R_T001 } });
    expect(readTask(root, 'T-003').title).toBe('Инвалидация кэша по вебхуку');
    const argv = JSON.parse(fs.readFileSync(path.join(dump, 'argv.json'), 'utf8')) as string[];
    expect(argv).not.toContain('-m');
    // config.yaml's link effort of fixtures/repo — Codex has that level
    expect(argv).toContain('model_reasoning_effort=medium');
    expect(fs.readFileSync(path.join(dump, 'stdin.txt'), 'utf8')).toContain('T-003');
    expect(fs.readFileSync(path.join(dump, 'instructions.md'), 'utf8')).toBe(LINK_SYSTEM_PROMPT);
    // Claude's choice (haiku) is Claude's: it is not used, Claude is not run
    expect(fs.existsSync(log)).toBe(false);
  });

  it('Codex chosen over a main Claude: its model and level; Claude chosen over a main Codex: claude -p as before', () => {
    const root = fixtureRepo();
    const dump = tmpDir('qed-link-codex-');
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    withEnv({ QED_CODEX_BIN: FAKE_CODEX, FAKE_CODEX_DUMP: dump, FAKE_CODEX_ANSWER: answer, QED_FAKE_LOG: log, CODEX_HOME: tmpDir('qed-codex-home-') }, () =>
      linkTask(root, 'T-003', { board: { link_model: null, link_effort: null, chat_agent: 'claude', link_agent: 'codex', link_codex_model: 'gpt-6-mini', link_codex_effort: 'xhigh' } }),
    );
    const argv = JSON.parse(fs.readFileSync(path.join(dump, 'argv.json'), 'utf8')) as string[];
    expect(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2)).toEqual(['-m', 'gpt-6-mini']);
    expect(argv).toContain('model_reasoning_effort=xhigh');
    expect(fs.existsSync(log)).toBe(false);
    withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003', { board: { link_model: 'haiku', link_effort: null, chat_agent: 'codex', link_agent: 'claude', link_codex_model: 'gpt-6-mini', link_codex_effort: null } }));
    const c = lastLog(log);
    expect(c.argv[c.argv.indexOf('--model') + 1]).toBe('haiku');
  });

  it('refusals name Codex: its error, a model it does not take, an answer not by the schema', () => {
    const root = fixtureRepo();
    const board = { link_model: null, link_effort: null, chat_agent: 'codex' as const, link_agent: null, link_codex_model: 'gpt-0', link_codex_effort: null };
    const run = (env: Record<string, string | undefined>) => withEnv({ QED_CODEX_BIN: FAKE_CODEX, CODEX_HOME: tmpDir('qed-codex-home-'), FAKE_CODEX_DUMP: undefined, ...env }, () => linkTask(root, 'T-003', { board }));
    expect(() => run({ FAKE_CODEX_MODE: 'fail', FAKE_CODEX_ERROR: 'stream disconnected' })).toThrow('поиск связей для T-003 «Инвалидация кэша по вебхуку»: Codex вышел с кодом 1: stream disconnected');
    expect(readTask(root, 'T-003').linked).toBe(false);
    expect(() => run({ FAKE_CODEX_MODE: 'fail', FAKE_CODEX_ERROR: "The 'gpt-0' model is not supported when using Codex with a ChatGPT account." })).toThrow('Codex не принял модель gpt-0 → выбери другую в окне «Настройки» доски');
    expect(() => run({ FAKE_CODEX_MODE: 'answer', FAKE_CODEX_ANSWER: 'не JSON' })).toThrow('в ответе Codex нет JSON по схеме связей');
    expect(() => run({ FAKE_CODEX_MODE: 'empty' })).toThrow(/ответ Codex не JSON/);
    expect(() => withEnv({ QED_CODEX_BIN: path.join(tmpDir('qed-none-'), 'nope.cmd') }, () => linkTask(root, 'T-003', { board, codexRunner: () => ({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT spawn codex ENOENT', answer: null }) }))).toThrow(
      'Codex не запустился: программа codex не найдена (ENOENT) — проверь, что Codex установлен',
    );
  });
});

describe('link on Antigravity (T-253): the board gives the work to Antigravity — the main agent or the one chosen', () => {
  const FAKE_AGY = path.join(FIXTURES, 'fake-agy-answer.mjs');
  // agy takes the schema as it is: the map of reasons stays a map
  const answer = JSON.stringify({
    title: 'Инвалидация кэша по вебхуку',
    kind: 'task',
    parent: 'T-002',
    depends_on: ['T-002'],
    related: ['T-001'],
    tags: ['кэш'],
    reasons: { 'T-002': R_T002, 'T-001': R_T001 },
    conflicts: [],
    builds_on: [],
    outside: [],
  });

  it('the main Antigravity: agy -p on its own model and level; the links land in the card; Claude is not asked', () => {
    const root = fixtureRepo();
    const dump = tmpDir('qed-link-agy-');
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    const o = withEnv({ QED_AGY_BIN: FAKE_AGY, FAKE_AGY_DUMP: dump, FAKE_AGY_ANSWER: answer, FAKE_AGY_MODE: undefined, QED_FAKE_LOG: log }, () =>
      linkTask(root, 'T-003', { board: { link_model: 'haiku', link_effort: 'high', chat_agent: 'antigravity', link_agent: null, link_agy_model: 'gemini-4-neon', link_agy_effort: 'low' } }),
    );
    expect(o).toMatchObject({ parent: 'T-002', depends_on: ['T-002'], related: ['T-001'], reasons: { 'T-002': R_T002, 'T-001': R_T001 } });
    expect(readTask(root, 'T-003').title).toBe('Инвалидация кэша по вебхуку');
    const argv = JSON.parse(fs.readFileSync(path.join(dump, 'argv.json'), 'utf8')) as string[];
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 4)).toEqual(['--model', 'gemini-4-neon', '--effort', 'low']);
    expect(JSON.parse(fs.readFileSync(path.join(dump, 'schema.json'), 'utf8'))).toEqual(LINK_SCHEMA);
    const content = (JSON.parse(fs.readFileSync(path.join(dump, 'stdin.txt'), 'utf8')) as { message: { content: string } }).message.content;
    expect(content).toContain(LINK_SYSTEM_PROMPT);
    expect(content).toContain('T-003');
    expect(fs.existsSync(log)).toBe(false);
  });

  it('nothing chosen — agy’s default model and config.yaml’s level; Claude chosen over a main Antigravity — claude -p', () => {
    const root = fixtureRepo();
    const dump = tmpDir('qed-link-agy-');
    const log = path.join(tmpDir('qed-link-'), 'calls.jsonl');
    withEnv({ QED_AGY_BIN: FAKE_AGY, FAKE_AGY_DUMP: dump, FAKE_AGY_ANSWER: answer, FAKE_AGY_MODE: undefined, QED_FAKE_LOG: log }, () =>
      linkTask(root, 'T-003', { board: { link_model: null, link_effort: null, chat_agent: 'claude', link_agent: 'antigravity', link_agy_model: null, link_agy_effort: null } }),
    );
    const argv = JSON.parse(fs.readFileSync(path.join(dump, 'argv.json'), 'utf8')) as string[];
    expect(argv).not.toContain('--model');
    // config.yaml's link effort of fixtures/repo — one of agy's levels
    expect(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2)).toEqual(['--effort', 'medium']);
    expect(fs.existsSync(log)).toBe(false);
    withEnv({ QED_FAKE_LOG: log }, () => linkTask(root, 'T-003', { board: { link_model: 'haiku', link_effort: null, chat_agent: 'antigravity', link_agent: 'claude', link_agy_model: 'gemini-4-neon', link_agy_effort: null } }));
    const c = lastLog(log);
    expect(c.argv[c.argv.indexOf('--model') + 1]).toBe('haiku');
  });

  it('refusals name Antigravity: its error (exit 0 too), a model it does not take, an answer not by the schema', () => {
    const root = fixtureRepo();
    const board = { link_model: null, link_effort: null, chat_agent: 'antigravity' as const, link_agent: null, link_agy_model: 'gemini-0', link_agy_effort: null };
    const run = (env: Record<string, string | undefined>) => withEnv({ QED_AGY_BIN: FAKE_AGY, FAKE_AGY_DUMP: undefined, ...env }, () => linkTask(root, 'T-003', { board }));
    expect(() => run({ FAKE_AGY_MODE: 'error', FAKE_AGY_ERROR: 'You have exhausted your quota on this model.' })).toThrow('поиск связей для T-003 «Инвалидация кэша по вебхуку»: Antigravity вернул ошибку: You have exhausted your quota on this model.');
    expect(readTask(root, 'T-003').linked).toBe(false);
    expect(() => run({ FAKE_AGY_MODE: 'refuse', FAKE_AGY_ERROR: 'invalid model selection (--model "gemini-0" --effort "medium"): model gemini-0 is not recognized as a known model or custom model in settings' })).toThrow(
      'Antigravity не принял модель gemini-0 → выбери другую в окне «Настройки» доски',
    );
    expect(() => run({ FAKE_AGY_MODE: 'answer', FAKE_AGY_ANSWER: 'не JSON' })).toThrow('в ответе Antigravity нет JSON по схеме связей');
    expect(() => run({ FAKE_AGY_MODE: 'empty' })).toThrow(/ответ Antigravity не JSON/);
    expect(() => linkTask(root, 'T-003', { board, agyRunner: () => ({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT spawn agy ENOENT' }) })).toThrow(
      'Antigravity не запустился: программа agy не найдена (ENOENT) — проверь, что Antigravity установлен',
    );
  });
});
