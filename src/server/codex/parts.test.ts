import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSettingsUpdate } from '../settings.js';
import { LARGE_OUTPUT_READ_RULE, QED_BOARD_SUBAGENT_RULE, QED_SUBAGENT_RULE } from '../../shared/api.js';
import { claimsDone } from '../../shared/schema.js';
import { settingsFromRaw } from '../../shared/settings.js';
import { codexCommands, CODEX_CHAT_COMMANDS } from './commands.js';
import { hookPayload, parseHookOutput } from './hooks.js';
import { readSpec, readThreadFile } from './host.js';
import { CODEX_PROFILE_SUBAGENT_RULE, CODEX_WIN_NO_WSL_RULE, freePort, hostEnv, hostLaunch, styleInstructions, threadParams, TUI_ARGS, writeHostSpec } from './launch.js';
import { parseCodexModels, readCodexModels } from './models.js';
import { shimScript } from './bin.js';

/** `model/list` of Codex 0.170 as it answered live on 18.11 (one entry, trimmed). */
const MODEL_LIST = {
  data: [
    {
      id: 'gpt-6-astra',
      model: 'gpt-6-astra',
      displayName: 'GPT-6-Astra',
      description: 'Previous generation model for complex coding and professional work.',
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: '' },
        { reasoningEffort: 'medium', description: '' },
        { reasoningEffort: 'high', description: '' },
        { reasoningEffort: 'xhigh', description: '' },
        { reasoningEffort: 'max', description: '' },
        { reasoningEffort: 'ultra', description: '' },
      ],
      defaultReasoningEffort: 'low',
      isDefault: true,
    },
    { id: 'secret', model: 'secret', displayName: 'Hidden', description: '', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: null, isDefault: false },
    { id: 'gpt-5.6-luna', model: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna', description: 'fast', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'max' }, { reasoningEffort: 'low' }, { reasoningEffort: 'weird' }], defaultReasoningEffort: 'medium', isDefault: false },
  ],
  nextCursor: null,
};

describe('the models of Codex', () => {
  it('model/list → the visible models with their levels in order', () => {
    expect(parseCodexModels(MODEL_LIST)).toEqual([
      { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: 'Previous generation model for complex coding and professional work.', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low', is_default: true },
      { value: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', description: 'fast', efforts: ['low', 'max'], default_effort: 'medium', is_default: false },
    ]);
    expect(parseCodexModels({})).toBeNull();
    expect(parseCodexModels(null)).toBeNull();
  });
  it('no login — no list; a failure — its kind', async () => {
    expect(await readCodexModels({ request: async (m: string) => (m === 'account/read' ? { account: null } : MODEL_LIST) } as never)).toEqual({ problem: 'no-login' });
    expect(await readCodexModels({ request: async (m: string) => (m === 'account/read' ? { account: { type: 'chatgpt', planType: 'plus', email: 'a' } } : MODEL_LIST) } as never)).toMatchObject({ models: [{ value: 'gpt-6-astra' }, { value: 'gpt-5.6-luna' }] });
    const slow = await readCodexModels({
      request: async () => {
        throw new Error('Codex не ответил на model/list за 15 с');
      },
    } as never);
    expect(slow).toMatchObject({ problem: 'timeout' });
  });
});

describe("QED's hooks run by the server", () => {
  it('the hook output: context, a block of the Stop, nothing', () => {
    expect(parseHookOutput(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'карточка' } }))).toEqual({ context: 'карточка', block: null });
    expect(parseHookOutput(JSON.stringify({ decision: 'block', reason: 'QED: задача открыта' }))).toEqual({ context: '', block: 'QED: задача открыта' });
    expect(parseHookOutput('')).toEqual({ context: '', block: null });
    expect(parseHookOutput('не JSON')).toEqual({ context: '', block: null });
    expect(parseHookOutput(JSON.stringify({ decision: 'block', reason: '  ' }))).toEqual({ context: '', block: null });
  });
  it('the payload is shaped as Claude Code sends it', () => {
    expect(hookPayload('stop', 'id-1', 'C:/r', { last_assistant_message: 'x' })).toEqual({ session_id: 'id-1', cwd: 'C:/r', hook_event_name: 'Stop', last_assistant_message: 'x' });
    expect(hookPayload('user-prompt-submit', 'id-1', 'C:/r').hook_event_name).toBe('UserPromptSubmit');
  });
});

describe('the host of a session in its pty', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-host-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the spec is checked; the thread file says the thread, an error, or not yet', () => {
    const spec = path.join(dir, 's.json');
    fs.writeFileSync(spec, JSON.stringify({ port: 4567, threadFile: path.join(dir, 't.json'), serverArgs: ['-c', 'a=1'], tuiArgs: TUI_ARGS }));
    expect(readSpec(spec)).toMatchObject({ port: 4567, serverArgs: ['-c', 'a=1'], tuiArgs: TUI_ARGS });
    fs.writeFileSync(spec, JSON.stringify({ port: 0, threadFile: 'x' }));
    expect(() => readSpec(spec)).toThrow(/порт/);
    const t = path.join(dir, 't.json');
    expect(readThreadFile(t)).toBeNull();
    fs.writeFileSync(t, '{"thr');
    expect(readThreadFile(t)).toBeNull();
    fs.writeFileSync(t, JSON.stringify({ thread: 'abc' }));
    expect(readThreadFile(t)).toEqual({ thread: 'abc' });
    fs.writeFileSync(t, JSON.stringify({ error: 'нет входа' }));
    expect(readThreadFile(t)).toEqual({ error: 'нет входа' });
  });

  it("Codex's terminal never asks to update itself", () => {
    expect(TUI_ARGS).toEqual(['-c', 'check_for_update_on_startup=false']);
  });

  it('the pty runs this CLI as codex-host; QED_PTY_CMD replaces it in tests', () => {
    const l = hostLaunch('C:/s.json', {});
    expect(l.args.slice(-3)).toEqual(['codex-host', '--spec', 'C:/s.json']);
    expect(hostLaunch('C:/s.json', { QED_PTY_CMD: 'node', QED_PTY_ARGS: '["fake.mjs"]' })).toEqual({ file: 'node', args: ['fake.mjs', 'codex-host', '--spec', 'C:/s.json'] });
  });

  it("the pty's environment: the session's QED variables and its id for qed start; Claude Code's nesting marks gone", () => {
    const env = hostEnv({ task: 'T-1', session_id: 'sid', cwd: 'C:/r' }, 4242, { PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'other', QED_TASK: 'T-9' });
    expect(env).toMatchObject({ PATH: 'p', QED_TASK: 'T-1', QED_SESSION: 'sid', QED_PORT: '4242', QED_REPO: 'C:/r', CLAUDE_CODE_SESSION_ID: 'sid' });
    expect(env.CLAUDECODE).toBeUndefined();
    expect(hostEnv({ task: null, session_id: 'sid', cwd: 'C:/r' }, 4242, {}).QED_TASK).toBeUndefined();
  });

  it('T-231: the relay of the providers is on this PC — a proxy of the environment never takes Codex there', () => {
    expect(hostEnv({ task: null, session_id: 'sid', cwd: 'C:/r' }, 4242, {}).NO_PROXY).toBe('127.0.0.1,localhost');
    expect(hostEnv({ task: null, session_id: 'sid', cwd: 'C:/r' }, 4242, { no_proxy: 'corp.lan' }).NO_PROXY).toBe('corp.lan,127.0.0.1,localhost');
  });

  it('T-231, T-339: writeHostSpec separates serverArgs from tuiArgs and passes only TUI_ARGS + provider overrides to the terminal', () => {
    const providerArgs = ['-c', 'model_providers.qed-a.name="A"'];
    const serverArgs = [
      ...providerArgs,
      '-c', 'sandbox_mode="workspace-write"',
      '-c', 'approval_policy="on-request"',
      '-c', 'mcp_servers.legacy.enabled=false',
      '-c', 'mcp_servers.qed.url="http://127.0.0.1:4242/mcp?session=s1"',
    ];
    const file = writeHostSpec(`t231-${process.pid}`, 4321, serverArgs, { tuiArgs: providerArgs });
    const defaultFile = writeHostSpec(`t339-default-${process.pid}`, 4322, serverArgs);
    try {
      const spec = readSpec(file);
      expect(spec.serverArgs).toEqual(serverArgs);
      expect(spec.tuiArgs).toEqual([...TUI_ARGS, ...providerArgs]);
      expect(spec.tuiArgs.join(' ')).not.toMatch(/sandbox_mode|approval_policy|mcp_servers/);

      // Without explicit tuiArgs, serverArgs must never leak into the terminal's arguments
      const def = readSpec(defaultFile);
      expect(def.serverArgs).toEqual(serverArgs);
      expect(def.tuiArgs).toEqual(TUI_ARGS);
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(defaultFile, { force: true });
    }
  });

  it('a free port is never one fetch refuses', async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect([5060, 6000, 6666, 10080]).not.toContain(p);
  });

  it('npm codex.cmd is run as node + its codex.js (no cmd /c: Ctrl+C would ask to end a batch job)', () => {
    const js = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(js), { recursive: true });
    fs.writeFileSync(js, '');
    expect(shimScript(path.join(dir, 'codex.cmd'))).toBe(js);
    expect(shimScript(path.join(dir, 'other', 'codex.cmd'))).toBeNull();
  });
});

describe('the style of answers as instructions of Codex', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-style-'));
    fs.mkdirSync(path.join(home, 'output-styles'));
    fs.writeFileSync(path.join(home, 'output-styles', 'qed-sdvg.md'), '---\nname: SDVG\ndescription: x\n---\n# Стиль «СДВГ»\nКарточка до 3 строк.\n');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('the text of the style file by its name; «Обычный» and a missing file — none', () => {
    expect(styleInstructions('adhd', home)).toBe('# Стиль «СДВГ»\nКарточка до 3 строк.');
    expect(styleInstructions('default', home)).toBeUndefined();
    expect(styleInstructions('sut', home)).toBeUndefined();
    expect(styleInstructions(undefined, home)).toBeUndefined();
  });

  it('the thread: its folder, model, QED subagent rule, and CLAUDE.md read where no AGENTS.md is', () => {
    expect(threadParams({ cwd: 'C:/r', codex_model: 'gpt-x', answer_style: 'default' }, home)).toEqual({
      cwd: 'C:/r',
      model: 'gpt-x',
      developerInstructions: `${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`,
      config: { project_doc_fallback_filenames: ['CLAUDE.md'] },
    });
    expect(threadParams({ cwd: 'C:/r', codex_model: 'gpt-x', answer_style: 'default' }, home, undefined, undefined, undefined, undefined, undefined, false, false)).toEqual({
      cwd: 'C:/r',
      model: 'gpt-x',
      developerInstructions: `${QED_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`,
      config: { project_doc_fallback_filenames: ['CLAUDE.md'] },
    });
  });

  it('T-276: developerInstructions overrides global CLAUDE.md/AGENTS.md defaults (and the 6-line start summary for «СДВГ»)', () => {
    fs.writeFileSync(path.join(home, 'output-styles', 'sut.md'), '---\nname: Sut\ndescription: x\n---\n# Стиль «Суть»\nПлотный ответ.\n');
    const adhd = threadParams({ cwd: 'C:/r', answer_style: 'adhd' }, home);
    expect(adhd.developerInstructions).toBe(
      `${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}\n\nСтиль ответов человеку (QED — отменяет стили по умолчанию из CLAUDE.md/AGENTS.md и шаблон 6-строчного старта):\n# Стиль «СДВГ»\nКарточка до 3 строк.`,
    );
    const sut = threadParams({ cwd: 'C:/r', answer_style: 'sut' }, home);
    expect(sut.developerInstructions).toBe(
      `${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}\n\nСтиль ответов человеку (QED — отменяет стили по умолчанию из CLAUDE.md/AGENTS.md):\n# Стиль «Суть»\nПлотный ответ.`,
    );
    expect(threadParams({ cwd: 'C:/r', answer_style: 'default' }, home).developerInstructions).toBe(`${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);
  });

  it('T-351: omits /qed-visual lines from SDVG instructions when qed-visual is disabled', () => {
    fs.writeFileSync(
      path.join(home, 'output-styles', 'qed-sdvg.md'),
      '---\nname: SDVG\ndescription: x\n---\n# Стиль «СДВГ»\n- Коротко.\n  - Предложить макет из `/qed-visual`.\n',
    );
    expect(styleInstructions('adhd', home, [])).toContain('/qed-visual');
    expect(styleInstructions('adhd', home, ['qed-visual'])).not.toMatch(/qed-visual/i);
    expect(styleInstructions('adhd', home, ['qed-visual'])).toContain('- Коротко.');
    const tp = threadParams({ cwd: 'C:/r', answer_style: 'adhd' }, home, undefined, undefined, undefined, undefined, ['qed-visual']);
    expect(tp.developerInstructions).toContain('# Стиль «СДВГ»');
    expect(tp.developerInstructions).not.toMatch(/qed-visual/i);
  });

  it('T-231: a model of a QED provider — the thread names Codex own id of that provider; a provider without a model — none', () => {
    expect(threadParams({ cwd: 'C:/r', codex_model: 'deepseek/x', codex_provider: 'f7a238d9', answer_style: 'default' })).toMatchObject({ model: 'deepseek/x', modelProvider: 'qed-f7a238d9' });
    expect(threadParams({ cwd: 'C:/r', codex_provider: 'f7a238d9', answer_style: 'default' }).modelProvider).toBeUndefined();
  });

  it('T-367: includes CODEX_PROFILE_SUBAGENT_RULE only when profile uses custom delivery and subagents are allowed', () => {
    const plain = threadParams({ cwd: 'C:/r', answer_style: 'default' }, home, undefined, undefined, undefined, undefined, undefined, false, false);
    expect(plain.developerInstructions).toBe(`${QED_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);
    expect(plain.developerInstructions).not.toContain(CODEX_PROFILE_SUBAGENT_RULE);

    const customMain = threadParams({ cwd: 'C:/r', answer_style: 'default' }, home, undefined, undefined, undefined, undefined, undefined, true, false);
    expect(customMain.developerInstructions).toContain(QED_SUBAGENT_RULE);
    expect(customMain.developerInstructions).toContain(CODEX_PROFILE_SUBAGENT_RULE);

    const customChildDepth1 = threadParams({ cwd: 'C:/r', answer_style: 'default', parent_session: 'p1', subagent_depth: 1 }, home, 'workspace-write', undefined, undefined, undefined, undefined, true, false);
    expect(customChildDepth1.developerInstructions).toBe(`${CODEX_PROFILE_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);

    const customReadOnly = threadParams({ cwd: 'C:/r', answer_style: 'default', parent_session: 'p1', subagent_depth: 1 }, home, 'read-only', undefined, undefined, undefined, undefined, true, false);
    expect(customReadOnly.developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);

    const customMaxDepth = threadParams({ cwd: 'C:/r', answer_style: 'default', parent_session: 'p1', subagent_depth: 2 }, home, 'workspace-write', undefined, undefined, undefined, undefined, true, false);
    expect(customMaxDepth.developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);
  });

  it('T-410: injects CODEX_WIN_NO_WSL_RULE only when windowsNoWsl is true and keeps rules free of closing markers', () => {
    expect(claimsDone(CODEX_WIN_NO_WSL_RULE)).toBe(false);
    expect(claimsDone(LARGE_OUTPUT_READ_RULE)).toBe(false);
    const withWsl = threadParams({ cwd: 'C:/r', answer_style: 'default' }, home, undefined, undefined, undefined, undefined, undefined, false, true, undefined, undefined, true, false);
    expect(withWsl.developerInstructions).not.toContain(CODEX_WIN_NO_WSL_RULE);
    expect(withWsl.developerInstructions).toContain(LARGE_OUTPUT_READ_RULE);

    const withoutWsl = threadParams({ cwd: 'C:/r', answer_style: 'default' }, home, undefined, undefined, undefined, undefined, undefined, false, true, undefined, undefined, true, true);
    expect(withoutWsl.developerInstructions).toContain(CODEX_WIN_NO_WSL_RULE);
    expect(withoutWsl.developerInstructions).toContain(LARGE_OUTPUT_READ_RULE);

    // Child subagents on Windows without WSL also receive the PowerShell/no-WSL rule
    const roChildNoWsl = threadParams({ cwd: 'C:/r', answer_style: 'adhd', parent_session: 'p1', subagent_depth: 1 }, home, 'read-only', undefined, undefined, undefined, undefined, false, true, undefined, 'read-only', true, true);
    expect(roChildNoWsl.developerInstructions).toContain(CODEX_WIN_NO_WSL_RULE);
    expect(roChildNoWsl.developerInstructions).toContain(LARGE_OUTPUT_READ_RULE);
    expect(roChildNoWsl.developerInstructions).not.toContain('СДВГ');
  });
});

describe('the commands of the chat on Codex', () => {
  it('the server ones and the skills Codex sees', async () => {
    const r = await codexCommands({ skillList: async () => [{ name: 'qed-task', description: 'старт' }, { name: 'compact', description: 'тот же' }] } as never);
    expect(r.commands.map((c) => c.name)).toEqual([...CODEX_CHAT_COMMANDS.map((c) => c.name), 'qed-task']);
    expect(r.commands.at(-1)).toMatchObject({ name: 'qed-task', builtin: false });
    expect((await codexCommands(undefined)).commands).toHaveLength(CODEX_CHAT_COMMANDS.length);
  });
});

describe('the settings of the agent', () => {
  it('read: Claude Code unless Codex is chosen; malformed values read as not chosen', () => {
    expect(settingsFromRaw({})).toMatchObject({ chat_agent: 'claude', codex_model: null, codex_effort: null });
    expect(settingsFromRaw({ chat_agent: 'codex', codex_model: 'gpt-6-astra', codex_effort: 'ultra' })).toMatchObject({ chat_agent: 'codex', codex_model: 'gpt-6-astra', codex_effort: 'ultra' });
    expect(settingsFromRaw({ chat_agent: 'gpt', codex_model: 'a b', codex_effort: 'huge' })).toMatchObject({ chat_agent: 'claude', codex_model: null, codex_effort: null });
  });
  it('change: checked, a model outside the list of Codex refused', () => {
    const models = parseCodexModels(MODEL_LIST);
    expect(parseSettingsUpdate({ chat_agent: 'codex', codex_model: 'gpt-6-astra', codex_effort: 'max' }, null, undefined, models)).toEqual({ chat_agent: 'codex', codex_model: 'gpt-6-astra', codex_profile: null, codex_effort: 'max', codex_provider: null });
    expect(parseSettingsUpdate({ codex_model: 'gpt-9' }, null, undefined, models)).toMatch(/нет в списке Codex/);
    expect(parseSettingsUpdate({ chat_agent: 'gemini' })).toMatch(/основной агент/);
    expect(parseSettingsUpdate({ codex_effort: 'huge' })).toMatch(/глубина Codex/);
    expect(parseSettingsUpdate({ codex_model: null, codex_effort: null })).toEqual({ codex_model: null, codex_effort: null, codex_provider: null });
  });
  it('a model of a QED provider (T-231): named with its provider, checked by the server, never without a model', () => {
    const seen: Array<[string, string | null]> = [];
    const problem = (m: string, p: string | null) => {
      seen.push([m, p]);
      return p === 'gone0000' ? 'провайдера модели больше нет' : null;
    };
    expect(parseSettingsUpdate({ codex_model: 'deepseek/deepseek-v4.1-flash-1017', codex_provider: 'f7a238d9' }, null, undefined, null, problem)).toEqual({
      codex_model: 'deepseek/deepseek-v4.1-flash-1017',
      codex_profile: null,
      codex_provider: 'f7a238d9',
    });
    expect(parseSettingsUpdate({ codex_model: 'x', codex_provider: 'gone0000' }, null, undefined, null, problem)).toMatch(/больше нет/);
    // a model of Codex's own: the provider goes
    expect(parseSettingsUpdate({ codex_model: 'gpt-6-astra' }, null, undefined, null, problem)).toEqual({ codex_model: 'gpt-6-astra', codex_profile: null, codex_provider: null });
    expect(seen).toEqual([
      ['deepseek/deepseek-v4.1-flash-1017', 'f7a238d9'],
      ['x', 'gone0000'],
      ['gpt-6-astra', null],
    ]);
    expect(parseSettingsUpdate({ codex_provider: 'f7a238d9' })).toMatch(/только вместе с моделью/);
    expect(parseSettingsUpdate({ codex_model: null, codex_provider: 'f7a238d9' })).toMatch(/только вместе с моделью/);
    expect(parseSettingsUpdate({ codex_model: 'x', codex_provider: 'A B' })).toMatch(/номер провайдера/);
    // the list of Codex's own does not take a provider's model as its own
    const models = [...(parseCodexModels(MODEL_LIST) ?? []), { value: 'm1', name: 'M1', description: '', efforts: [], default_effort: null, is_default: false, provider: 'f7a238d9' }];
    expect(parseSettingsUpdate({ codex_model: 'm1' }, null, undefined, models)).toMatch(/нет в списке Codex/);
    expect(settingsFromRaw({ codex_model: 'm1', codex_provider: 'f7a238d9' })).toMatchObject({ codex_model: 'm1', codex_provider: 'f7a238d9' });
    expect(settingsFromRaw({ codex_provider: 'f7a238d9' })).toMatchObject({ codex_model: null, codex_provider: null });
  });
});
