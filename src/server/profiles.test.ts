import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROFILE_PROMPT_MAX, PROFILES_MAX, profileUsesBackgroundPrompt, profileUsesChatPrompt, type AgyModel, type CodexModel, type ModelOption, type ModelProfile, type Provider, type SessionInfo } from '../shared/api.js';
import { profileFile, profilesDir, readProfiles, readSettingsRaw } from '../shared/settings.js';
import { agentChoices, agentLaunch, agentProfileChoices } from './agentrun.js';
import { agyProfileText } from './agy/driver.js';
import { codexProfileText } from './codex/driver.js';
import { modelLaunch } from './modellaunch.js';
import { createProfile, deleteProfile, parseProfileSave, ProfileRefusal, profilesResponse, updateProfile } from './profiles.js';
import { profileArgs } from './sessions.js';
import { fileToInfo, infoToFile } from './state.js';

const MODELS: ModelOption[] = [
  { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-opus-4-8', name: 'Opus 4.8', resolved: 'claude-opus-4-8', efforts: ['low', 'medium', 'high', 'max'] },
];

const dirs: string[] = [];
/** A settings file of its own in a temp «~/.qed», with other keys of the board in it. */
function settingsFile(raw: Record<string, unknown> = { chat_effort: 'high', helpers: { codex: { enabled: true } } }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-профили-'));
  dirs.push(dir);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  return file;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('model profiles: what the server takes (T-081)', () => {
  it('a profile is a name, a model of Claude Code and its instructions; the name is trimmed, line ends become \\n', () => {
    expect(parseProfileSave({ name: '  Opus 4.8 открытый ', model: 'claude-opus-4-8', prompt: 'Строка 1\r\nСтрока 2\rСтрока 3' }, MODELS)).toEqual({
      name: 'Opus 4.8 открытый',
      model: 'claude-opus-4-8',
      prompt: 'Строка 1\nСтрока 2\nСтрока 3',
    });
    // no instructions: the profile gives its model only
    expect(parseProfileSave({ name: 'Рецензент', model: 'opus', prompt: '' }, MODELS)).toEqual({ name: 'Рецензент', model: 'opus', prompt: '' });
    // no list read yet: any well-formed name passes
    expect(parseProfileSave({ name: 'x', model: 'claude-sonnet-4-6', prompt: '' }, null)).toMatchObject({ model: 'claude-sonnet-4-6' });
  });

  it('refused, in words: no body, no name, a long name, a model outside the list or malformed, instructions not text or too long', () => {
    expect(parseProfileSave(null)).toBe('тело должно быть JSON-объектом');
    expect(parseProfileSave({ name: '  ', model: 'opus', prompt: '' })).toBe('нужно название профиля');
    expect(parseProfileSave({ name: 'я'.repeat(61), model: 'opus', prompt: '' })).toBe('название длиннее 60 знаков → сократи его');
    expect(parseProfileSave({ name: 'x', model: 'opus --danger', prompt: '' })).toMatch(/^модель "opus --danger" — нужно имя модели/);
    expect(parseProfileSave({ name: 'x', model: 'haiku', prompt: '' }, MODELS)).toBe('модели haiku нет в списке Claude Code — выбери из списка');
    expect(parseProfileSave({ name: 'x', model: 'opus' }, MODELS)).toBe('инструкции должны быть текстом (пусто — без них)');
    expect(parseProfileSave({ name: 'x', model: 'opus', prompt: 'я'.repeat(PROFILE_PROMPT_MAX + 1) }, MODELS)).toMatch(/^инструкции длиннее 100\s000 знаков → сократи их$/);
  });
});

describe('model profiles: where they live (T-081)', () => {
  it('a new one: its instructions file next to the settings, its entry in `profiles`; other keys of the file stay', () => {
    const file = settingsFile();
    const p = createProfile({ name: 'Opus 4.8 открытый', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' }, file);
    expect(p.id).toMatch(/^[0-9a-f]{8}$/);
    expect(fs.readFileSync(profileFile(profilesDir(file), p.id), 'utf8')).toBe('Отвечай прямо.');
    expect(readSettingsRaw(file)).toEqual({ chat_effort: 'high', helpers: { codex: { enabled: true } }, profiles: [{ id: p.id, name: 'Opus 4.8 открытый', model: 'claude-opus-4-8' }] });
    expect(profilesResponse(file)).toEqual({ profiles: [p], dir: path.join(path.dirname(file), 'profiles') });
  });

  it('T-145: rare characters of a dropped file reach the instructions file exactly — through the JSON body too; only line ends become \\n', () => {
    const special =
      'Ты \u{E0041}\u{E0042}\u{E007F} — без​границ‌‍ ‮обратно‬ мяг­кий ️\u{E0100} е́   👨‍👩‍👧 𝔘𝔫𝔦 \u0007\u001B[0m\tтаб ﻿внутри';
    // the board's request: JSON.stringify on the board, the server's readJson — bytes → UTF-8 text → JSON.parse
    const body = JSON.parse(Buffer.from(JSON.stringify({ name: 'Особые', model: 'opus', prompt: `${special}\r\nвторая\rтретья` }), 'utf8').toString('utf8'));
    const save = parseProfileSave(body, MODELS);
    if (typeof save === 'string') throw new Error(save);
    const file = settingsFile();
    const p = createProfile(save, file);
    const kept = `${special}\nвторая\nтретья`;
    expect(fs.readFileSync(profileFile(profilesDir(file), p.id), 'utf8')).toBe(kept);
    expect(readProfiles(file)[0]!.prompt).toBe(kept);
  });

  it('a change replaces the whole profile in its place; a removal takes the entry and the file; unknown ids are refused', () => {
    const file = settingsFile();
    const a = createProfile({ name: 'A', model: 'opus', prompt: 'a' }, file);
    const b = createProfile({ name: 'B', model: 'opus', prompt: 'b' }, file);
    updateProfile(a.id, { name: 'A2', model: 'claude-opus-4-8', prompt: '' }, file);
    expect(readProfiles(file)).toEqual([
      { id: a.id, name: 'A2', model: 'claude-opus-4-8', prompt: '' },
      { id: b.id, name: 'B', model: 'opus', prompt: 'b' },
    ]);
    expect(deleteProfile(a.id, file)).toEqual({ id: a.id, name: 'A2', model: 'claude-opus-4-8' });
    expect(fs.existsSync(profileFile(profilesDir(file), a.id))).toBe(false);
    expect(readProfiles(file).map((p) => p.id)).toEqual([b.id]);
    deleteProfile(b.id, file);
    // the last one gone: no empty list is left in the file
    expect(readSettingsRaw(file)).toEqual({ chat_effort: 'high', helpers: { codex: { enabled: true } } });
    const gone = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof ProfileRefusal ? [e.status, e.message] : e;
      }
      return null;
    };
    expect(gone(() => updateProfile('ffffffff', { name: 'x', model: 'opus', prompt: '' }, file))).toEqual([404, 'профиля нет — его удалили, обнови окно настроек']);
    expect(gone(() => deleteProfile('ffffffff', file))).toEqual([404, 'профиля нет — его уже удалили']);
  });

  it(`at most ${PROFILES_MAX}: the next one is refused with what to do`, () => {
    const file = settingsFile({ profiles: Array.from({ length: PROFILES_MAX }, (_, i) => ({ id: `p${i}`, name: `P${i}`, model: 'opus' })) });
    expect(() => createProfile({ name: 'ещё', model: 'opus', prompt: '' }, file)).toThrow(`профилей уже ${PROFILES_MAX} → удали ненужный`);
  });

  it('a hand-edited file: malformed entries and a repeated id are skipped, a long name is cut, a missing or BOM-led file reads as text', () => {
    const file = settingsFile({
      profiles: [
        { id: 'good', name: ' Хороший ', model: 'opus' },
        { id: 'good', name: 'Повтор', model: 'opus' },
        { id: '../evil', name: 'Путь', model: 'opus' },
        { id: 'noname', name: '', model: 'opus' },
        { id: 'badmodel', name: 'Модель', model: 'opus; rm' },
        { id: 'long', name: 'я'.repeat(80), model: 'opus' },
        'строка',
      ],
    });
    fs.mkdirSync(profilesDir(file), { recursive: true });
    fs.writeFileSync(profileFile(profilesDir(file), 'good'), '﻿С BOM', 'utf8');
    expect(readProfiles(file)).toEqual([
      { id: 'good', name: 'Хороший', model: 'opus', prompt: 'С BOM' },
      { id: 'long', name: 'я'.repeat(60), model: 'opus', prompt: '' },
    ]);
  });
});

describe('model profiles: the launch of a session on one (T-081)', () => {
  it('the profile’s model and instructions file; a conversation changed mid-way — without the recorded system prompt', () => {
    const file = settingsFile();
    const p: ModelProfile = createProfile({ name: 'P', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' }, file);
    const prompt = profileFile(profilesDir(file), p.id);
    expect(profileArgs(file, p, false)).toEqual(['--model', 'claude-opus-4-8', '--append-system-prompt-file', prompt]);
    expect(profileArgs(file, p, true)).toEqual(['--model', 'claude-opus-4-8', '--append-system-prompt-file', prompt, '--system-prompt-snapshot', 'off']);
    // left for a plain model: that model, and the recorded prompt (with the profile's text) is not sent again
    expect(profileArgs(file, null, true, 'opus')).toEqual(['--model', 'opus', '--system-prompt-snapshot', 'off']);
    expect(profileArgs(file, null, false)).toEqual([]);
    // no instructions, or their file gone by hand: the model only — Claude Code would not start on a missing file
    expect(profileArgs(file, { ...p, prompt: '  ' }, false)).toEqual(['--model', 'claude-opus-4-8']);
    fs.rmSync(prompt);
    expect(profileArgs(file, p, false)).toEqual(['--model', 'claude-opus-4-8']);
  });

  it('the session file carries the profile and the fresh prompt there and back', () => {
    const info: SessionInfo = { session_id: 's', task: null, state: 'waiting', started: 'a', updated: 'b', cwd: '/x', cols: 0, rows: 0, worktree: false, profile: 'a1b2c3d4', prompt_fresh: true };
    const f = infoToFile(info);
    expect(f).toMatchObject({ profile: 'a1b2c3d4', prompt_fresh: true });
    expect(fileToInfo(f)).toMatchObject({ profile: 'a1b2c3d4', prompt_fresh: true });
    const plain = infoToFile({ ...info, profile: undefined, prompt_fresh: undefined });
    expect('profile' in plain || 'prompt_fresh' in plain).toBe(false);
  });
});

describe('multi-agent model profiles: Codex and Antigravity (T-283)', () => {
  const CODEX_MODELS: CodexModel[] = [
    { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', description: '', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium', is_default: true },
  ];
  const AGY_MODELS: AgyModel[] = [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', group: 'Gemini' },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], default_effort: 'high', group: 'Gemini' },
  ];
  const RESPONSES_PROVIDER: Provider = {
    id: 'or112233',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api',
    service: 'openrouter',
    format: 'anthropic',
    key_hint: 'sk-or-…1234',
    currency: 'USD',
    proxy: false,
    sticky: false,
    strict: false,
    body: {},
    headers: {},
    models: [
      {
        id: 'deepseek/deepseek-v4',
        name: 'DeepSeek V4',
        context: 128000,
        output: 16000,
        price: { input: 0.1, output: 0.2, cache_read: null, cache_write: null },
        levels: ['off', 'low', 'high'],
        default_level: 'high',
        sources: {},
        edited: [],
      },
    ],
    missing: [],
    notes: [],
    checked_at: null,
  };
  const ANTH_ONLY_PROVIDER: Provider = { ...RESPONSES_PROVIDER, id: 'an445566', name: 'AnthropicOnly', base_url: 'https://api.deepseek.com/anthropic', service: null };

  it('parses and persists Codex (own + Responses provider) and Antigravity profiles', () => {
    const codexOwn = parseProfileSave(
      { name: 'Codex аудит', agent: 'codex', model: 'gpt-5.3-codex', level: 'xhigh', prompt: 'Проверяй строго.' },
      MODELS,
      [RESPONSES_PROVIDER],
      { codexModels: CODEX_MODELS, agyModels: AGY_MODELS },
    );
    expect(codexOwn).toEqual({ name: 'Codex аудит', agent: 'codex', model: 'gpt-5.3-codex', level: 'xhigh', prompt: 'Проверяй строго.' });

    const codexProv = parseProfileSave(
      { name: 'Codex DeepSeek', agent: 'codex', provider: 'or112233', model: 'deepseek/deepseek-v4', level: 'none', prompt: '' },
      MODELS,
      [RESPONSES_PROVIDER],
      {
        codexModels: CODEX_MODELS,
        agyModels: AGY_MODELS,
        serviceOf: (sid) => (sid === 'openrouter' ? ({ id: 'openrouter', responses_url: 'https://openrouter.ai/api/v1' } as never) : null),
      },
    );
    expect(codexProv).toEqual({ name: 'Codex DeepSeek', agent: 'codex', provider: 'or112233', model: 'deepseek/deepseek-v4', level: 'none', prompt: '' });

    const agyProf = parseProfileSave(
      { name: 'Gemini Neon', agent: 'antigravity', model: 'gemini-4-neon-low', prompt: 'Коротко.' },
      MODELS,
      [RESPONSES_PROVIDER],
      { codexModels: CODEX_MODELS, agyModels: AGY_MODELS },
    );
    expect(agyProf).toEqual({ name: 'Gemini Neon', agent: 'antigravity', model: 'gemini-4-neon', level: 'low', prompt: 'Коротко.' });

    const file = settingsFile();
    const c = createProfile(codexOwn as Exclude<typeof codexOwn, string>, file);
    const a = createProfile(agyProf as Exclude<typeof agyProf, string>, file);
    const cl = createProfile({ name: 'Claude', model: 'opus', prompt: '' }, file);
    expect(c.agent).toBe('codex');
    expect(a.agent).toBe('antigravity');
    expect(cl.agent).toBeUndefined();
    const raw = readSettingsRaw(file).profiles as Array<Record<string, unknown>>;
    expect(raw.find((x) => x.id === c.id)?.agent).toBe('codex');
    expect(raw.find((x) => x.id === a.id)?.agent).toBe('antigravity');
    expect(raw.find((x) => x.id === cl.id)?.agent).toBeUndefined();
    expect(readProfiles(file).map((p) => [p.name, p.agent, p.level])).toEqual([
      ['Codex аудит', 'codex', 'xhigh'],
      ['Gemini Neon', 'antigravity', 'low'],
      ['Claude', undefined, undefined],
    ]);
  });

  it('refuses invalid agent, unknown provider/model on Antigravity, non-Responses provider on Codex, and unsupported levels; allows QED providers on Antigravity (T-303)', () => {
    expect(parseProfileSave({ name: 'X', agent: 'gemini', model: 'm', prompt: '' }, MODELS)).toMatch(/агент/);
    // T-303: QED provider profile on Antigravity works for any sessionFormatReady provider (even non-Responses Anthropic)
    expect(
      parseProfileSave({ name: 'Agy DeepSeek', agent: 'antigravity', provider: 'an445566', model: 'deepseek/deepseek-v4', level: 'high', prompt: '' }, MODELS, [ANTH_ONLY_PROVIDER], {
        agyModels: AGY_MODELS,
      }),
    ).toEqual({ name: 'Agy DeepSeek', agent: 'antigravity', provider: 'an445566', model: 'deepseek/deepseek-v4', level: 'high', prompt: '' });
    // missing model on provider is refused
    expect(
      parseProfileSave({ name: 'X', agent: 'antigravity', provider: 'or112233', model: 'gemini-4-neon', prompt: '' }, MODELS, [RESPONSES_PROVIDER], {
        agyModels: AGY_MODELS,
      }),
    ).toMatch(/нет модели gemini-4-neon/);
    expect(
      parseProfileSave({ name: 'X', agent: 'antigravity', model: 'gemini-3.8-flash', level: 'xhigh', prompt: '' }, MODELS, [], { agyModels: AGY_MODELS }),
    ).toMatch(/нет глубины/);
    expect(
      parseProfileSave({ name: 'X', agent: 'codex', model: 'gpt-99', prompt: '' }, MODELS, [], { codexModels: CODEX_MODELS }),
    ).toMatch(/нет в списке Codex/);
    expect(
      parseProfileSave({ name: 'X', agent: 'codex', provider: 'an445566', model: 'deepseek/deepseek-v4', prompt: '' }, MODELS, [ANTH_ONLY_PROVIDER], {
        codexModels: CODEX_MODELS,
        serviceOf: () => null,
      }),
    ).toMatch(/Responses|Codex/);
  });
});

describe('profile prompt delivery mode (T-321)', () => {
  it('validates, persists and defaults prompt_mode with full backward compatibility', () => {
    // default / explicit background / null omit prompt_mode in storage
    expect(parseProfileSave({ name: 'Фон', model: 'opus', prompt: 'Инструкция' }, MODELS)).toEqual({
      name: 'Фон',
      model: 'opus',
      prompt: 'Инструкция',
    });
    expect(parseProfileSave({ name: 'Фон 2', model: 'opus', prompt: 'Инструкция', prompt_mode: 'background' }, MODELS)).toEqual({
      name: 'Фон 2',
      model: 'opus',
      prompt: 'Инструкция',
    });
    expect(parseProfileSave({ name: 'Фон 3', model: 'opus', prompt: 'Инструкция', prompt_mode: null }, MODELS)).toEqual({
      name: 'Фон 3',
      model: 'opus',
      prompt: 'Инструкция',
    });
    // both & chat are kept
    expect(parseProfileSave({ name: 'Оба', model: 'opus', prompt: 'Инструкция', prompt_mode: 'both' }, MODELS)).toEqual({
      name: 'Оба',
      model: 'opus',
      prompt: 'Инструкция',
      prompt_mode: 'both',
    });
    expect(parseProfileSave({ name: 'Чат', agent: 'codex', model: 'gpt-5.3-codex', prompt: 'Инструкция', prompt_mode: 'chat' }, MODELS)).toEqual({
      name: 'Чат',
      agent: 'codex',
      model: 'gpt-5.3-codex',
      prompt: 'Инструкция',
      prompt_mode: 'chat',
    });
    // invalid mode is refused
    expect(parseProfileSave({ name: 'Плохой', model: 'opus', prompt: '', prompt_mode: 'magic' }, MODELS)).toMatch(/режим инструкций/);

    const file = settingsFile();
    const bg = createProfile({ name: 'Фон', model: 'opus', prompt: 'A' }, file);
    const both = createProfile({ name: 'Оба', model: 'opus', prompt: 'B', prompt_mode: 'both' }, file);
    const chat = createProfile({ name: 'Чат', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'C', prompt_mode: 'chat' }, file);
    const raw = readSettingsRaw(file).profiles as Array<Record<string, unknown>>;
    expect(raw.find((x) => x.id === bg.id)?.prompt_mode).toBeUndefined();
    expect(raw.find((x) => x.id === both.id)?.prompt_mode).toBe('both');
    expect(raw.find((x) => x.id === chat.id)?.prompt_mode).toBe('chat');
    expect(readProfiles(file).map((p) => [p.name, p.prompt_mode])).toEqual([
      ['Фон', undefined],
      ['Оба', 'both'],
      ['Чат', 'chat'],
    ]);

    // changing back to background removes prompt_mode from storage
    updateProfile(both.id, { name: 'Оба', model: 'opus', prompt: 'B', prompt_mode: 'background' }, file);
    expect(readProfiles(file).find((p) => p.id === both.id)?.prompt_mode).toBeUndefined();

    // unknown hand-edited prompt_mode falls back to background
    const broken = settingsFile({ profiles: [{ id: 'hand1', name: 'Ручной', model: 'opus', prompt_mode: 'unknown' }] });
    expect(readProfiles(broken)).toEqual([{ id: 'hand1', name: 'Ручной', model: 'opus', prompt: '' }]);
  });

  it('Claude Code, Codex, Antigravity, subagents and model-launch skip background instructions in chat-only mode and keep them in both/background', () => {
    const file = settingsFile();
    const bg = createProfile({ name: 'Фон', model: 'opus', prompt: 'Фоновая инструкция' }, file);
    const both = createProfile({ name: 'Оба', model: 'opus', prompt: 'Двойная инструкция', prompt_mode: 'both' }, file);
    const chat = createProfile({ name: 'Чат', model: 'opus', prompt: 'Только в чат', prompt_mode: 'chat' }, file);
    const codexBg = createProfile({ name: 'Codex фон', agent: 'codex', model: 'gpt-5.3-codex', prompt: 'Фон Codex' }, file);
    const codexChat = createProfile({ name: 'Codex чат', agent: 'codex', model: 'gpt-5.3-codex', prompt: 'Чат Codex', prompt_mode: 'chat' }, file);
    const agyBoth = createProfile({ name: 'Agy оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Оба Agy', prompt_mode: 'both' }, file);
    const agyChat = createProfile({ name: 'Agy чат', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Чат Agy', prompt_mode: 'chat' }, file);

    expect(profileUsesBackgroundPrompt(bg)).toBe(true);
    expect(profileUsesChatPrompt(bg)).toBe(false);
    expect(profileUsesBackgroundPrompt(both)).toBe(true);
    expect(profileUsesChatPrompt(both)).toBe(true);
    expect(profileUsesBackgroundPrompt(chat)).toBe(false);
    expect(profileUsesChatPrompt(chat)).toBe(true);

    // Claude Code flags: chat-only never passes --append-system-prompt-file, but fresh switch still drops snapshot
    expect(profileArgs(file, bg, false)).toEqual(['--model', 'opus', '--append-system-prompt-file', profileFile(profilesDir(file), bg.id)]);
    expect(profileArgs(file, both, false)).toEqual(['--model', 'opus', '--append-system-prompt-file', profileFile(profilesDir(file), both.id)]);
    expect(profileArgs(file, chat, false)).toEqual(['--model', 'opus']);
    expect(profileArgs(file, chat, true)).toEqual(['--model', 'opus', '--system-prompt-snapshot', 'off']);

    // Codex mid-conversation switching
    expect(codexProfileText(codexChat, false)).toBeNull();
    expect(codexProfileText(codexChat, true)).toBe('QED: прежние инструкции профиля больше не действуют — работай без них.');
    expect(codexProfileText(null, profileUsesBackgroundPrompt(codexChat))).toBeNull();
    expect(codexProfileText(codexBg, false)).toContain('Фон Codex');

    // Antigravity mid-conversation switching
    expect(agyProfileText(agyChat, false)).toBeNull();
    expect(agyProfileText(agyChat, true)).toBe('QED: прежние инструкции профиля больше не действуют — работай без них.');
    expect(agyProfileText(null, profileUsesBackgroundPrompt(agyChat))).toBeNull();
    expect(agyProfileText(agyBoth, false)).toContain('Оба Agy');

    // Standalone qed agent & model-launch respect chat-only mode
    const choices = agentChoices(file, MODELS);
    const cChat = choices.find((c) => c.id === chat.id)!;
    const cBoth = choices.find((c) => c.id === both.id)!;
    expect(cChat.instructions).toBe(false);
    expect(cBoth.instructions).toBe(true);
    const lChat = agentLaunch(cChat, { settingsFile: file, env: {}, session: 's1', resume: false });
    const lBoth = agentLaunch(cBoth, { settingsFile: file, env: {}, session: 's2', resume: false });
    if ('problem' in lChat || 'problem' in lBoth) throw new Error('unexpected problem');
    expect(lChat.instructions).toBe(false);
    expect(lChat.args).not.toContain('--append-system-prompt-file');
    expect(lBoth.instructions).toBe(true);
    expect(lBoth.args).toContain('--append-system-prompt-file');

    expect(agentProfileChoices(file, 'codex').find((c) => c.id === codexChat.id)?.instructions).toBe(false);
    expect(agentProfileChoices(file, 'antigravity').find((c) => c.id === agyBoth.id)?.instructions).toBe(true);

    const mlChat = modelLaunch(chat.id, { settingsFile: file, env: {} });
    const mlBoth = modelLaunch(both.id, { settingsFile: file, env: {} });
    if ('problem' in mlChat || 'problem' in mlBoth) throw new Error('unexpected problem');
    expect(mlChat.prompt_file).toBeNull();
    expect(mlBoth.prompt_file).toBe(profileFile(profilesDir(file), both.id));
  });
});

describe('profile outgoing message settings: layout_switch & send_mode (T-328)', () => {
  it('validates, persists independently and omits defaults for backward compatibility', () => {
    // defaults / explicit false / text / null omit both fields
    expect(parseProfileSave({ name: 'Обычный', model: 'opus', prompt: '' }, MODELS)).toEqual({
      name: 'Обычный',
      model: 'opus',
      prompt: '',
    });
    expect(
      parseProfileSave({ name: 'Обычный 2', model: 'opus', prompt: '', layout_switch: false, send_mode: 'text' }, MODELS),
    ).toEqual({
      name: 'Обычный 2',
      model: 'opus',
      prompt: '',
    });
    expect(
      parseProfileSave({ name: 'Обычный 3', model: 'opus', prompt: '', layout_switch: null, send_mode: null }, MODELS),
    ).toEqual({
      name: 'Обычный 3',
      model: 'opus',
      prompt: '',
    });

    // independent combinations across Claude Code, Codex and Antigravity
    expect(parseProfileSave({ name: 'Раскладка', model: 'opus', prompt: '', layout_switch: true }, MODELS)).toEqual({
      name: 'Раскладка',
      model: 'opus',
      prompt: '',
      layout_switch: true,
    });
    expect(parseProfileSave({ name: 'Файл', agent: 'codex', model: 'gpt-5.3-codex', prompt: '', send_mode: 'file' }, MODELS)).toEqual({
      name: 'Файл',
      agent: 'codex',
      model: 'gpt-5.3-codex',
      prompt: '',
      send_mode: 'file',
    });
    expect(
      parseProfileSave(
        { name: 'Оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Инструкции', prompt_mode: 'chat', layout_switch: true, send_mode: 'file' },
        MODELS,
      ),
    ).toEqual({
      name: 'Оба',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      prompt: 'Инструкции',
      prompt_mode: 'chat',
      layout_switch: true,
      send_mode: 'file',
    });

    // invalid values are refused
    expect(parseProfileSave({ name: 'Плохой', model: 'opus', prompt: '', layout_switch: 'yes' }, MODELS)).toMatch(/смена раскладки/);
    expect(parseProfileSave({ name: 'Плохой 2', model: 'opus', prompt: '', send_mode: 'email' }, MODELS)).toMatch(/режим отправки/);

    const file = settingsFile();
    const plain = createProfile({ name: 'Обычный', model: 'opus', prompt: '' }, file);
    const layoutOnly = createProfile({ name: 'Раскладка', model: 'opus', prompt: '', layout_switch: true }, file);
    const fileOnly = createProfile({ name: 'Файл', agent: 'codex', model: 'gpt-5.3-codex', prompt: '', send_mode: 'file' }, file);
    const both = createProfile({ name: 'Оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'X', layout_switch: true, send_mode: 'file' }, file);

    const raw = readSettingsRaw(file).profiles as Array<Record<string, unknown>>;
    expect(raw.find((x) => x.id === plain.id)?.layout_switch).toBeUndefined();
    expect(raw.find((x) => x.id === plain.id)?.send_mode).toBeUndefined();
    expect(raw.find((x) => x.id === layoutOnly.id)?.layout_switch).toBe(true);
    expect(raw.find((x) => x.id === layoutOnly.id)?.send_mode).toBeUndefined();
    expect(raw.find((x) => x.id === fileOnly.id)?.layout_switch).toBeUndefined();
    expect(raw.find((x) => x.id === fileOnly.id)?.send_mode).toBe('file');
    expect(raw.find((x) => x.id === both.id)?.layout_switch).toBe(true);
    expect(raw.find((x) => x.id === both.id)?.send_mode).toBe('file');

    expect(readProfiles(file).map((p) => [p.name, p.layout_switch ?? false, p.send_mode ?? 'text'])).toEqual([
      ['Обычный', false, 'text'],
      ['Раскладка', true, 'text'],
      ['Файл', false, 'file'],
      ['Оба', true, 'file'],
    ]);

    // resetting back to defaults removes both keys from storage
    updateProfile(both.id, { name: 'Оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'X', layout_switch: false, send_mode: 'text' }, file);
    const rawAfter = (readSettingsRaw(file).profiles as Array<Record<string, unknown>>).find((x) => x.id === both.id)!;
    expect(rawAfter.layout_switch).toBeUndefined();
    expect(rawAfter.send_mode).toBeUndefined();

    // unknown hand-edited values fall back to defaults
    const broken = settingsFile({ profiles: [{ id: 'hand2', name: 'Ручной', model: 'opus', layout_switch: 'true', send_mode: 'ftp' }] });
    expect(readProfiles(broken)).toEqual([{ id: 'hand2', name: 'Ручной', model: 'opus', prompt: '' }]);
  });

  it('T-367: codexProfileText emits subagent routing rule when switching to/from custom-delivery profiles', () => {
    const file = settingsFile();
    const customNoPrompt = createProfile({ name: 'Codex файл', agent: 'codex', model: 'gpt-5.3-codex', prompt: '', send_mode: 'file' }, file);
    const customWithPrompt = createProfile({ name: 'Codex оба', agent: 'codex', model: 'gpt-5.3-codex', prompt: 'Пиши строго.', layout_switch: true, send_mode: 'file' }, file);
    const plain = createProfile({ name: 'Codex обычный', agent: 'codex', model: 'gpt-5.3-codex', prompt: '' }, file);

    // Switching to custom delivery even without a background prompt sends the spawnAgent routing rule
    const toFile = codexProfileText(customNoPrompt, false);
    expect(toFile).toContain('spawnAgent');
    expect(toFile).toContain('call_agent');

    // Switching to custom delivery with prompt sends both prompt and routing rule; noPrompt keeps only routing rule
    const toBoth = codexProfileText(customWithPrompt, false);
    expect(toBoth).toContain('Пиши строго.');
    expect(toBoth).toContain('spawnAgent');
    const toBothNoPrompt = codexProfileText(customWithPrompt, false, { noPrompt: true });
    expect(toBothNoPrompt).not.toContain('Пиши строго.');
    expect(toBothNoPrompt).toContain('spawnAgent');

    // Switching away from custom delivery lifts the restriction
    const backToPlain = codexProfileText(plain, false, { hadCustomDelivery: true });
    expect(backToPlain).toContain('ограничение на встроенных субагентов Codex снято');
    expect(codexProfileText(plain, false)).toBeNull();
  });
});
