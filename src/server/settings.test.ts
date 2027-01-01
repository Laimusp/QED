import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_SKILLS, CORE_SKILLS, EFFORT_LEVELS, OPTIONAL_SKILLS, canonicalWindowKey, clampEffort, isCoreSkill, isModelValue, isOptionalSkill, isSkillDisabled, isValidLimitWindowKey, type ModelOption, type OptionalSkillName } from '../shared/api.js';
import { BUILTIN_SKILL_HINT, BUILTIN_SKILL_LABEL, CORE_SKILL_BADGE_LABEL, EFFORT_LABEL } from '../shared/labels.js';
import { DEFAULT_CONFIG, claimsDone } from '../shared/schema.js';
import { isDeferredTrusted, trustDeferred } from '../shared/deferred-trust.js';
import { parseStartAt, startAtFull } from '../shared/startat.js';
import { chatEffortEnv, chatModelEnv, inheritedEffort, parseSettingsUpdate, readSettings, settingsLog, settingsPath, settingsResponse, writeHelperSettings, writeSettings } from './settings.js';
import { parseAgyModelList } from './agy/models.js';
import { networkFile, networkFromRaw } from './voice/network.js';

const NONE = { agent_permissions: 'safe' as const, blocked_mcps: [], disabled_skills: [] as OptionalSkillName[], board_subagents: true, subagent_delivery: 'events' as const, subagent_max_per_parent: 6, protect_home_root: true, projects_dir: null, artifacts_dir: null, git_skip_hooks: false, git_trust_directories: false, updates_enabled: true, update_source: null, auto_restart: true, time_zone: null, agy_bridge_family: null, chat_effort: null, link_model: null, link_effort: null, link_profile: null, chat_model: null, chat_profile: null, limit_sleep: false, idle_sleep: true, idle_sleep_minutes: 240, draft_sync: false, chat_loose: false, claude_notify: true, long_paste_file: true, long_paste_threshold: 1024, long_paste_mode: 'file' as const, answer_style: 'default' as const, chat_agent: 'claude' as const, task_agent: null, analysis_agent: null, project_chat_agent: null, loose_chat_agent: null, codex_model: null, codex_profile: null, codex_effort: null, codex_provider: null, link_agent: null, link_codex_model: null, link_codex_profile: null, link_codex_effort: null, agy_model: null, agy_profile: null, agy_effort: null, agy_provider: null, link_agy_model: null, link_agy_profile: null, link_agy_effort: null, limits_dynamic: true, limits_agent: null, limits_hidden_agents: [], limits_hidden_windows: {}, limits_header_windows: {}, discord_presence: false, discord_app_id: null, discord_project_whitelist: [] as string[], discord_games_extra: [] as string[], discord_games_ignore: [] as string[] };

describe('board settings file (~/.qed/settings.json)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-'));
    file = path.join(dir, 'settings.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps new permissions opt-in and accepts a local override without touching other namespaces', () => {
    const network = { mode: 'strict-proxy' };
    fs.writeFileSync(file, JSON.stringify({ network, agent_permissions: true, git_skip_hooks: 1, git_trust_directories: 'yes',
      blocked_mcps: ['*', 'qed'], update_source: 'https://example.org', time_zone: 'Invalid/Place', agy_bridge_family: 42 }));
    expect(readSettings(file)).toEqual(NONE);
    const patch = {
      agent_permissions: 'full', git_skip_hooks: true, git_trust_directories: true, updates_enabled: false, auto_restart: false,
      blocked_mcps: ['demo'], update_source: 'sample/board', time_zone: 'Asia/Tokyo', agy_bridge_family: 'demo-1',
    } as const;
    const update = parseSettingsUpdate({ ...patch, blocked_mcps: ['demo', 'demo'] });
    expect(update).toEqual(patch);
    if (typeof update === 'string') throw new Error(update);
    expect(writeSettings(update, file)).toEqual({ ...NONE, ...patch });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).network).toEqual(network);
    expect(writeSettings({ time_zone: null, update_source: null, agy_bridge_family: null }, file))
      .toMatchObject({ time_zone: null, update_source: null, agy_bridge_family: null });
  });

  it('rejects invalid overrides as a whole', () => {
    for (const invalid of [
      { agent_permissions: true }, { blocked_mcps: ['*'] }, { blocked_mcps: ['QED'] }, { blocked_mcps: Array(101).fill('demo') },
      { update_source: 'a/../b' }, { updates_enabled: 0 }, { auto_restart: 'no' }, { git_skip_hooks: 'false' }, { git_trust_directories: null },
      { time_zone: 'UTC+5' }, { agy_bridge_family: '--flag' },
    ]) expect(parseSettingsUpdate({ ...invalid, chat_agent: 'codex' })).toBeTypeOf('string');
  });

  it('changes the wall clock for new schedules without moving or granting trust to existing tasks', () => {
    const saved = process.env.QED_HOME;
    process.env.QED_HOME = dir;
    try {
      const now = Date.parse('2026-01-01T00:00:00Z');
      const legacy = '2026-01-01T10:00:00+03:00';
      writeSettings({ time_zone: 'Asia/Tokyo' });
      expect(parseStartAt('10:00', now)).toEqual({ ok: true, at: now + 3_600_000 });
      expect(trustDeferred(dir, 'T-001', legacy)).toBe(true);
      writeSettings({ time_zone: 'UTC' });
      expect(startAtFull(legacy)).toContain('07:00');
      expect(isDeferredTrusted(dir, 'T-001', '2026-01-01T07:00:00Z')).toBe(true);
      expect(isDeferredTrusted(dir, 'T-001', '2026-01-01T10:00:00Z')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = saved;
    }
  });

  it('lives in QED_HOME when it is set', () => {
    const saved = process.env.QED_HOME;
    process.env.QED_HOME = dir;
    try {
      expect(settingsPath()).toBe(file);
    } finally {
      if (saved === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = saved;
    }
  });

  it('missing, broken or foreign content reads as «nothing chosen» — a session start or a linking never fails on it', () => {
    expect(readSettings(file)).toEqual(NONE);
    const foreign = [
      '{не json',
      '[]',
      '"max"',
      'null',
      JSON.stringify({ chat_effort: 'ultra' }),
      JSON.stringify({ chat_effort: 'MAX' }),
      JSON.stringify({ link_model: 'opus 5', link_effort: 'auto' }),
      JSON.stringify({ link_model: '', link_effort: 3 }),
      JSON.stringify({ task_agent: 'unknown', analysis_agent: [], project_chat_agent: 1, loose_chat_agent: '' }),
      JSON.stringify({ link_model: '--dangerously-skip-permissions' }),
      JSON.stringify({ link_model: 'x'.repeat(101) }),
    ];
    for (const text of foreign) {
      fs.writeFileSync(file, text);
      expect(readSettings(file), text).toEqual(NONE);
    }
    fs.writeFileSync(file, JSON.stringify({ chat_effort: 'xhigh', link_model: 'claude-opus-4-6', link_effort: 'low' }));
    expect(readSettings(file)).toEqual({ ...NONE, chat_effort: 'xhigh', link_model: 'claude-opus-4-6', link_effort: 'low' });
  });

  it('a write keeps keys a newer server wrote; null removes the choice', () => {
    fs.writeFileSync(file, JSON.stringify({ chat_effort: 'low', future_key: { a: 1 } }));
    expect(writeSettings({ chat_effort: 'max' }, file)).toEqual({ ...NONE, chat_effort: 'max' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ chat_effort: 'max', future_key: { a: 1 } });
    expect(writeSettings({ link_model: 'fable', link_effort: 'high' }, file)).toEqual({ ...NONE, chat_effort: 'max', link_model: 'fable', link_effort: 'high' });
    expect(writeSettings({ chat_effort: null, link_model: null }, file)).toEqual({ ...NONE, link_effort: 'high' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ future_key: { a: 1 }, link_effort: 'high' });
    expect(fs.readdirSync(dir)).toEqual(['settings.json']); // the temp file of the atomic write is gone
  });

  it('a Windows UTF-8 BOM never hides the saved network, update policy or unrelated fields', () => {
    const raw = { network: { mode: 'strict-proxy', proxy: 'http://localhost:8899' }, updates_enabled: false, extra: ['keep'] };
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify(raw));
    expect(readSettings(file).updates_enabled).toBe(false);
    expect(networkFromRaw(networkFile(file))).toMatchObject({ mode: 'strict-proxy', proxy: { port: 8899 } });
    writeSettings({ answer_style: 'default' }, file);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...raw, answer_style: 'default' });
  });

  it('a malformed or unreadable file survives refused writes, while a missing file can be created', () => {
    for (const data of [Buffer.from('{не json'), Buffer.from('[]'), Buffer.from(''), Buffer.from([123, 34, 255, 34, 58, 49, 125])]) {
      fs.writeFileSync(file, data);
      expect(() => writeSettings({ chat_effort: 'high' }, file)).toThrow('settings.json');
      expect(() => writeHelperSettings('codex', { enabled: true }, file)).toThrow('settings.json');
      expect(() => networkFile(file)).toThrow('settings.json');
      expect(fs.readFileSync(file)).toEqual(data);
    }
    expect(() => writeSettings({ chat_effort: 'high' }, dir)).toThrow('settings.json');
    const nested = path.join(dir, 'новая папка', 'settings.json');
    writeSettings({ chat_effort: 'low' }, nested);
    expect(readSettings(nested)).toEqual({ ...NONE, chat_effort: 'low' });
  });
});

describe('PATCH /api/settings body', () => {
  const models: ModelOption[] = [
    { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: [...EFFORT_LEVELS] },
    { value: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', resolved: 'claude-haiku-4-5-20251001', efforts: [] },
  ];

  it('takes every level and null, for both efforts', () => {
    for (const level of EFFORT_LEVELS) {
      expect(parseSettingsUpdate({ chat_effort: level })).toEqual({ chat_effort: level });
      expect(parseSettingsUpdate({ link_effort: level })).toEqual({ link_effort: level });
    }
    expect(parseSettingsUpdate({ chat_effort: null, link_effort: null, link_model: null })).toEqual({ chat_effort: null, link_effort: null, link_model: null });
    expect(parseSettingsUpdate({})).toEqual({});
  });

  it('a model: any well-formed name without the list, only one of the list when the server has it', () => {
    for (const v of ['opus', 'default', 'sonnet[1m]', 'claude-opus-4-6', 'us.anthropic.claude-opus-4-6-v1:0', 'claude-opus-4@20250514']) {
      expect(parseSettingsUpdate({ link_model: v }), v).toEqual({ link_model: v, link_profile: null });
    }
    expect(parseSettingsUpdate({ link_model: 'default' }, models)).toEqual({ link_model: 'default', link_profile: null });
    expect(parseSettingsUpdate({ link_model: 'opus' }, models)).toBe('модели opus нет в списке Claude Code — выбери из списка');
    expect(parseSettingsUpdate({ link_model: 'opus' }, [])).toEqual({ link_model: 'opus', link_profile: null }); // an empty list checks nothing
    expect(parseSettingsUpdate({ link_model: null }, models)).toEqual({ link_model: null });
  });

  it('T-211: a profile or a provider model for linking and for the sessions — one the settings have; a model clears the profile of its pair and back', () => {
    const problem = (id: string) => (id === 'a1b2c3d4' || id === 'm-p1-0000abcd' ? null : id === 'b0b0b0b0' ? 'OpenRouter: ключ не задан → впиши ключ в настройках провайдера' : 'такого профиля нет');
    expect(parseSettingsUpdate({ link_profile: 'a1b2c3d4' }, models, problem)).toEqual({ link_profile: 'a1b2c3d4', link_model: null });
    expect(parseSettingsUpdate({ chat_profile: 'm-p1-0000abcd' }, models, problem)).toEqual({ chat_profile: 'm-p1-0000abcd', chat_model: null });
    expect(parseSettingsUpdate({ chat_model: 'default' }, models, problem)).toEqual({ chat_model: 'default', chat_profile: null });
    expect(parseSettingsUpdate({ chat_model: 'opus' }, models)).toBe('модели opus нет в списке Claude Code — выбери из списка');
    // nothing chosen: both cleared, nothing paired
    expect(parseSettingsUpdate({ chat_model: null, chat_profile: null }, models, problem)).toEqual({ chat_model: null, chat_profile: null });
    expect(parseSettingsUpdate({ link_profile: null })).toEqual({ link_profile: null });
    // the words of the server: why the profile cannot run now
    expect(parseSettingsUpdate({ link_profile: 'b0b0b0b0' }, models, problem)).toBe('OpenRouter: ключ не задан → впиши ключ в настройках провайдера');
    expect(parseSettingsUpdate({ chat_profile: 'ffffffff' }, models, problem)).toBe('такого профиля нет');
    for (const bad of ['../x', 'A1', '', 5, 'x'.repeat(41)])
      expect(parseSettingsUpdate({ link_profile: bad }, models, problem), String(bad)).toMatch(/^профиль .+ — нужен номер профиля или модели провайдера \(null — не выбран\)$/);
    expect(parseSettingsUpdate({ link_model: 'default', link_profile: 'a1b2c3d4' }, models, problem)).toBe('link_model и link_profile — что-то одно: модель или профиль');
  });

  it('T-211: a hand edit with a model and a profile of one purpose — the profile wins, the model reads as not chosen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-'));
    try {
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, JSON.stringify({ link_model: 'opus', link_profile: 'a1b2c3d4', chat_model: 'sonnet', chat_profile: '../x' }));
      expect(readSettings(file)).toEqual({ ...NONE, link_profile: 'a1b2c3d4', chat_model: 'sonnet' });
      expect(writeSettings({ chat_profile: 'm-p1-0000abcd', chat_model: null }, file)).toEqual({ ...NONE, link_profile: 'a1b2c3d4', chat_profile: 'm-p1-0000abcd' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses in words: not an object, an unknown key, an unknown level, a model that is not one word', () => {
    expect(parseSettingsUpdate([])).toBe('тело должно быть JSON-объектом');
    expect(parseSettingsUpdate('max')).toBe('тело должно быть JSON-объектом');
    expect(parseSettingsUpdate(null)).toBe('тело должно быть JSON-объектом');
    expect(parseSettingsUpdate({ chat_effort: 'low', theme: 'light' })).toBe('неизвестная настройка theme');
    expect(parseSettingsUpdate({ chat_effort: 'ultra' })).toBe('глубина размышлений "ultra" — нужна одна из: low, medium, high, xhigh, max (null — не выбрана)');
    expect(parseSettingsUpdate({ chat_effort: 3 })).toMatch(/^глубина размышлений 3 — нужна одна из/);
    expect(parseSettingsUpdate({ link_effort: 'auto' })).toMatch(/^глубина размышлений "auto" — нужна одна из/);
    for (const bad of ['opus 5', '', '--model', 5, 'x'.repeat(101), 'опус']) {
      expect(parseSettingsUpdate({ link_model: bad }), String(bad)).toMatch(/^модель .+ — нужно имя модели Claude Code одним словом \(null — не выбрана\)$/);
    }
  });

  it('isModelValue: one argument for --model, never an option or two words', () => {
    expect(isModelValue('claude-sonnet-4-6')).toBe(true);
    expect(isModelValue('-p')).toBe(false);
    expect(isModelValue('a b')).toBe(false);
    expect(isModelValue('a"b')).toBe(false);
    expect(isModelValue(null)).toBe(false);
  });
});

describe('T-243: who names tasks, finds links and writes the conclusions of chats', () => {
  it('link_agent: an agent or null (the main one); a model of Codex — of its own list only, its level — one of Codex', () => {
    const codexModels = [
      { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: '', efforts: [], default_effort: null, is_default: true },
      { value: 'deepseek-v4', name: 'DeepSeek', description: '', efforts: [], default_effort: null, is_default: false, provider: 'f7a238d9' },
    ];
    expect(parseSettingsUpdate({ link_agent: 'codex', link_codex_model: 'gpt-6-astra', link_codex_effort: 'ultra' }, null, undefined, codexModels)).toEqual({ link_agent: 'codex', link_codex_model: 'gpt-6-astra', link_codex_profile: null, link_codex_effort: 'ultra' });
    expect(parseSettingsUpdate({ link_agent: null, link_codex_model: null, link_codex_effort: null })).toEqual({ link_agent: null, link_codex_model: null, link_codex_effort: null });
    expect(parseSettingsUpdate({ link_agent: 'gemini' })).toMatch(/кто называет задачи и ищет связи "gemini" — нужен один из: claude, codex/);
    // a provider's model needs the board's relay: a background run has none
    expect(parseSettingsUpdate({ link_codex_model: 'deepseek-v4' }, null, undefined, codexModels)).toMatch(/нет в списке Codex/);
    expect(parseSettingsUpdate({ link_codex_model: 'два слова' })).toMatch(/одним словом/);
    expect(parseSettingsUpdate({ link_codex_effort: 'deepest' })).toMatch(/глубина Codex/);
  });

  it('the file: the main agent unless one is chosen; anything malformed reads as not chosen; the log says who works', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-set-')), 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ link_agent: 'codex', link_codex_model: 'gpt-6-astra', link_codex_effort: 'high' }));
    expect(readSettings(file)).toMatchObject({ link_agent: 'codex', link_codex_model: 'gpt-6-astra', link_codex_effort: 'high' });
    fs.writeFileSync(file, JSON.stringify({ link_agent: 'gpt', link_codex_model: 'a b', link_codex_effort: 'max+' }));
    expect(readSettings(file)).toMatchObject({ link_agent: null, link_codex_model: null, link_codex_effort: null, agy_model: null, agy_effort: null, link_agy_model: null, link_agy_effort: null });
    const s = { ...NONE, chat_agent: 'codex' as const };
    expect(settingsLog({ link_agent: null }, s)).toEqual(['названия, связи и выводы чатов делает: основной агент (Codex)']);
    expect(settingsLog({ link_agent: 'claude', link_codex_model: null }, { ...s, link_agent: 'claude' })).toEqual(['названия, связи и выводы чатов делает: Claude Code', 'модель Codex для названий и связей: не выбрана, как решит Codex']);
  });
});

describe('T-251: the model and the level of Antigravity', () => {
  const agy = parseAgyModelList(fs.readFileSync(path.resolve('fixtures/helpers/agy-models-1.5.14.txt'), 'utf8')).models;

  it('a family of its list and a level it has; a whole id of agy becomes its family and its level', () => {
    expect(parseSettingsUpdate({ agy_model: 'gemini-4-neon', agy_effort: 'xhigh' }, null, undefined, null, undefined, agy)).toEqual({ agy_model: 'gemini-4-neon', agy_provider: null, agy_profile: null, agy_effort: 'xhigh' });
    expect(parseSettingsUpdate({ agy_model: 'gemini-4-argon-low' }, null, undefined, null, undefined, agy)).toEqual({ agy_model: 'gemini-4-argon', agy_provider: null, agy_profile: null, agy_effort: 'low' });
    expect(parseSettingsUpdate({ link_agy_model: 'gemini-4-argon-low', link_agy_effort: 'high' }, null, undefined, null, undefined, agy)).toEqual({ link_agy_model: 'gemini-4-argon', link_agy_profile: null, link_agy_effort: 'high' });
    expect(parseSettingsUpdate({ agy_model: null, agy_effort: null, link_agy_model: null, link_agy_effort: null }, null, undefined, null, undefined, agy)).toEqual({ agy_model: null, agy_provider: null, agy_effort: null, link_agy_model: null, link_agy_effort: null });
    // a level alone: the model of the file decides at the turn
    expect(parseSettingsUpdate({ agy_effort: 'max' }, null, undefined, null, undefined, agy)).toEqual({ agy_effort: 'max' });
  });

  it('refused in words: a model outside the list, a level its family lacks, a malformed value', () => {
    expect(parseSettingsUpdate({ agy_model: 'gemini-9-nope' }, null, undefined, null, undefined, agy)).toMatch(/модели gemini-9-nope нет в списке Antigravity → выбери из списка/);
    expect(parseSettingsUpdate({ agy_model: 'gemini-3.8-flash', agy_effort: 'xhigh' }, null, undefined, null, undefined, agy)).toMatch(/у модели Gemini 3.8 Flash нет глубины «очень высокая»/);
    expect(parseSettingsUpdate({ agy_effort: 'ultra' })).toMatch(/^глубина Antigravity "ultra" — нужна одна из: low, medium, high, xhigh, max/);
    expect(parseSettingsUpdate({ link_agy_model: 'два слова' })).toMatch(/модель Antigravity "два слова" — нужно имя модели одним словом/);
    // no list yet: any well-formed name
    expect(parseSettingsUpdate({ agy_model: 'gemini-9-nope', agy_effort: 'low' })).toEqual({ agy_model: 'gemini-9-nope', agy_provider: null, agy_profile: null, agy_effort: 'low' });
  });

  it('T-303: agy_provider pairs with agy_model, validates through agyProblem, persists and logs', () => {
    const agyProblem = (m: string, p: string | null) => (p === 'fbafe487' && m === 'deepseek-v4.1-flash:1017' ? null : p ? 'провайдера больше нет' : null);
    expect(parseSettingsUpdate({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487' }, null, undefined, null, undefined, agy, agyProblem)).toEqual({
      agy_model: 'deepseek-v4.1-flash:1017',
      agy_provider: 'fbafe487',
      agy_profile: null,
    });
    expect(parseSettingsUpdate({ agy_provider: 'fbafe487' })).toMatch(/только вместе с моделью/);
    expect(parseSettingsUpdate({ agy_model: null, agy_provider: 'fbafe487' })).toMatch(/только вместе с моделью/);
    expect(parseSettingsUpdate({ agy_model: 'x', agy_provider: 'gone0000' }, null, undefined, null, undefined, agy, agyProblem)).toMatch(/больше нет/);
    const s = { ...NONE, agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487' };
    expect(settingsLog({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487' }, s, (id) => (id === 'fbafe487' ? 'Ollama' : id))).toEqual([
      'модель Antigravity: deepseek-v4.1-flash:1017 у провайдера Ollama',
    ]);
  });

  it('the log: a line per change', () => {
    const s = { ...NONE, agy_model: 'gemini-4-neon', agy_effort: 'xhigh' as const };
    expect(settingsLog({ agy_model: 'gemini-4-neon', agy_effort: 'xhigh', link_agy_model: null, link_agy_effort: null }, s)).toEqual([
      'модель Antigravity: gemini-4-neon',
      'глубина Antigravity: очень высокая',
      'модель Antigravity для названий и связей: не выбрана, как решит Antigravity',
      'глубина Antigravity для названий и связей: не выбрана, как в config.yaml проекта',
    ]);
  });

  it('T-283: profiles for Codex and Antigravity — mutual exclusion with model/provider, readSettings prefers profile, logged cleanly', () => {
    const check = (id: string, key: string) => (id === 'c1111111' && key.includes('codex') ? null : id === 'a2222222' && key.includes('agy') ? null : `неподходящий профиль для ${key}`);
    expect(parseSettingsUpdate({ codex_profile: 'c1111111' }, null, check)).toEqual({ codex_profile: 'c1111111', codex_model: null, codex_provider: null });
    expect(parseSettingsUpdate({ link_codex_profile: 'c1111111' }, null, check)).toEqual({ link_codex_profile: 'c1111111', link_codex_model: null });
    expect(parseSettingsUpdate({ agy_profile: 'a2222222' }, null, check)).toEqual({ agy_profile: 'a2222222', agy_model: null, agy_provider: null });
    expect(parseSettingsUpdate({ link_agy_profile: 'a2222222' }, null, check)).toEqual({ link_agy_profile: 'a2222222', link_agy_model: null });
    expect(parseSettingsUpdate({ codex_profile: 'a2222222' }, null, check)).toMatch(/неподходящий профиль/);
    expect(parseSettingsUpdate({ agy_model: 'gemini-4-neon', agy_profile: 'a2222222' }, null, check)).toBe('agy_model и agy_profile — что-то одно: модель или профиль');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-set-prof-'));
    try {
      const f = path.join(dir, 'settings.json');
      fs.writeFileSync(f, JSON.stringify({ codex_model: 'gpt-5', codex_provider: 'p1', codex_profile: 'c1111111', agy_model: 'gemini-4-neon', agy_provider: 'fbafe487', agy_profile: 'a2222222' }));
      expect(readSettings(f)).toMatchObject({ codex_profile: 'c1111111', codex_model: null, codex_provider: null, agy_profile: 'a2222222', agy_model: null, agy_provider: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(settingsLog({ codex_profile: 'c1111111', agy_profile: 'a2222222' }, { ...NONE, codex_profile: 'c1111111', agy_profile: 'a2222222' })).toEqual([
      'модель Codex: «c1111111»',
      'модель Antigravity: «a2222222»',
    ]);
  });
});

describe('what the server says and logs', () => {
  it('link_inherited: config.yaml of the open project — link_* first, then model / effort; an effort it does not know → null', () => {
    const resp = settingsResponse(NONE, DEFAULT_CONFIG.ai, { CLAUDE_CODE_EFFORT_LEVEL: 'max' });
    expect(resp).toMatchObject({
      settings: NONE,
      system_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      inherited_effort: 'max',
      link_inherited: { model: 'opus', effort: 'medium' },
    });
    expect(typeof resp.effective_projects_dir).toBe('string');
    expect(typeof resp.effective_artifacts_dir).toBe('string');
    const ai = { ...DEFAULT_CONFIG.ai, model: 'haiku', effort: 'auto', link_model: '', link_effort: '' };
    expect(settingsResponse(NONE, ai, {}).link_inherited).toEqual({ model: 'haiku', effort: null });
    expect(settingsResponse(NONE, { ...ai, model: '' }, {}).link_inherited).toEqual({ model: '', effort: null });
  });

  it('T-376: protect_home_root, projects_dir and artifacts_dir default safely, validate, persist and log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-t376-'));
    const home = path.join(dir, 'home');
    const qedHome = path.join(home, '.qed');
    const file = path.join(qedHome, 'settings.json');
    fs.mkdirSync(qedHome, { recursive: true });
    try {
      expect(readSettings(file)).toMatchObject({ protect_home_root: true, projects_dir: null, artifacts_dir: null });
      expect(parseSettingsUpdate({ protect_home_root: false }, null, undefined, null, undefined, null, undefined, { home, qedHomeDir: qedHome })).toEqual({ protect_home_root: false });
      expect(parseSettingsUpdate({ protect_home_root: 'yes' }, null, undefined, null, undefined, null, undefined, { home, qedHomeDir: qedHome })).toBeTypeOf('string');
      expect(parseSettingsUpdate({ projects_dir: '~/MyProjects', artifacts_dir: '~/my-files' }, null, undefined, null, undefined, null, undefined, { home, qedHomeDir: qedHome })).toEqual({
        projects_dir: '~/MyProjects',
        artifacts_dir: '~/my-files',
      });
      expect(parseSettingsUpdate({ projects_dir: '~' }, null, undefined, null, undefined, null, undefined, { home, qedHomeDir: qedHome })).toBeTypeOf('string');
      expect(parseSettingsUpdate({ artifacts_dir: path.join(qedHome, 'files') }, null, undefined, null, undefined, null, undefined, { home, qedHomeDir: qedHome })).toBeTypeOf('string');
      const saved = writeSettings({ protect_home_root: false, projects_dir: '~/MyProjects', artifacts_dir: '~/my-files' }, file);
      expect(saved).toMatchObject({ protect_home_root: false, projects_dir: '~/MyProjects', artifacts_dir: '~/my-files' });
      const logs = settingsLog({ protect_home_root: false, projects_dir: '~/MyProjects', artifacts_dir: '~/my-files' }, saved);
      expect(logs).toHaveLength(3);
      for (const line of logs) expect(claimsDone(line)).toBe(false);
      const resp = settingsResponse(saved, DEFAULT_CONFIG.ai, {}, { home, qedHomeDir: qedHome });
      expect(resp.effective_projects_dir).toBe(path.join(home, 'MyProjects'));
      expect(resp.effective_artifacts_dir).toBe(path.join(home, 'my-files'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-101: the sleep at the limit — true or false only, off unless the file says true', () => {
    expect(parseSettingsUpdate({ limit_sleep: true })).toEqual({ limit_sleep: true });
    expect(parseSettingsUpdate({ limit_sleep: false })).toEqual({ limit_sleep: false });
    expect(parseSettingsUpdate({ limit_sleep: 'yes' })).toBe('сон у лимита "yes" — нужно true или false');
    expect(parseSettingsUpdate({ limit_sleep: null })).toBe('сон у лимита null — нужно true или false');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-sleep-')), 'settings.json');
    for (const v of [1, 'true', {}, null]) {
      fs.writeFileSync(file, JSON.stringify({ limit_sleep: v }));
      expect(readSettings(file).limit_sleep, String(v)).toBe(false);
    }
    expect(writeSettings({ limit_sleep: true }, file).limit_sleep).toBe(true);
    expect(readSettings(file).limit_sleep).toBe(true);
    expect(writeSettings({ limit_sleep: false }, file).limit_sleep).toBe(false);
    expect(settingsLog({ limit_sleep: true }, { ...NONE, limit_sleep: true })).toEqual(['сон у лимита: включён — при 99 % агенты ждут сброса']);
    expect(settingsLog({ limit_sleep: false }, NONE)).toEqual(['сон у лимита: выключен']);
  });

  it('T-312: idle sleep — on by default (240 min), validates boolean + integer minutes 1..10080, persists and logs', () => {
    expect(parseSettingsUpdate({ idle_sleep: false })).toEqual({ idle_sleep: false });
    expect(parseSettingsUpdate({ idle_sleep: true, idle_sleep_minutes: 120 })).toEqual({ idle_sleep: true, idle_sleep_minutes: 120 });
    expect(parseSettingsUpdate({ idle_sleep_minutes: 1 })).toEqual({ idle_sleep_minutes: 1 });
    expect(parseSettingsUpdate({ idle_sleep_minutes: 10080 })).toEqual({ idle_sleep_minutes: 10080 });
    expect(parseSettingsUpdate({ idle_sleep: 'yes' })).toBe('сон при простое "yes" — нужно true или false');
    expect(parseSettingsUpdate({ idle_sleep: null })).toBe('сон при простое null — нужно true или false');
    for (const bad of [0, -5, 1.5, 10081, '60', null, true]) {
      expect(parseSettingsUpdate({ idle_sleep_minutes: bad }), String(bad)).toMatch(/^время простоя .+ — нужно целое число минут от 1 до 10080$/);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-idle-'));
    try {
      const file = path.join(dir, 'settings.json');
      expect(readSettings(file)).toMatchObject({ idle_sleep: true, idle_sleep_minutes: 240 });
      for (const bad of [
        { idle_sleep: 0, idle_sleep_minutes: 0 },
        { idle_sleep: 'false', idle_sleep_minutes: -10 },
        { idle_sleep: null, idle_sleep_minutes: 1.5 },
        { idle_sleep: {}, idle_sleep_minutes: 99999 },
        { idle_sleep_minutes: '120' },
      ]) {
        fs.writeFileSync(file, JSON.stringify(bad));
        expect(readSettings(file), JSON.stringify(bad)).toMatchObject({ idle_sleep: true, idle_sleep_minutes: 240 });
      }
      expect(writeSettings({ idle_sleep: false, idle_sleep_minutes: 60 }, file)).toEqual({ ...NONE, idle_sleep: false, idle_sleep_minutes: 60 });
      expect(readSettings(file)).toEqual({ ...NONE, idle_sleep: false, idle_sleep_minutes: 60 });
      expect(writeSettings({ idle_sleep: true, idle_sleep_minutes: 720 }, file)).toEqual({ ...NONE, idle_sleep: true, idle_sleep_minutes: 720 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(settingsLog({ idle_sleep: true }, { ...NONE, idle_sleep: true, idle_sleep_minutes: 240 })).toEqual([
      'сон при простое: включён — через 4 ч бездействия',
    ]);
    expect(settingsLog({ idle_sleep: false }, { ...NONE, idle_sleep: false })).toEqual([
      'сон при простое: выключен',
    ]);
    expect(settingsLog({ idle_sleep_minutes: 120 }, { ...NONE, idle_sleep: true, idle_sleep_minutes: 120 })).toEqual([
      'сон при простое: включён — через 2 ч бездействия',
    ]);
    expect(settingsLog({ idle_sleep: true, idle_sleep_minutes: 1440 }, { ...NONE, idle_sleep: true, idle_sleep_minutes: 1440 })).toEqual([
      'сон при простое: включён — через 24 ч бездействия',
    ]);
  });

  it('T-148: the drafts on every board — true or false only, off unless the file says true', () => {
    expect(parseSettingsUpdate({ draft_sync: true })).toEqual({ draft_sync: true });
    expect(parseSettingsUpdate({ draft_sync: false })).toEqual({ draft_sync: false });
    expect(parseSettingsUpdate({ draft_sync: 1 })).toBe('черновик на всех устройствах 1 — нужно true или false');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-drafts-')), 'settings.json');
    expect(readSettings(file).draft_sync).toBe(false);
    for (const v of [1, 'true', {}, null]) {
      fs.writeFileSync(file, JSON.stringify({ draft_sync: v }));
      expect(readSettings(file).draft_sync, String(v)).toBe(false);
    }
    expect(writeSettings({ draft_sync: true }, file).draft_sync).toBe(true);
    expect(readSettings(file)).toEqual({ ...NONE, draft_sync: true });
    expect(settingsLog({ draft_sync: true }, { ...NONE, draft_sync: true })).toEqual(['черновик поля чата на всех устройствах: включён']);
    expect(settingsLog({ draft_sync: false }, NONE)).toEqual(['черновик поля чата на всех устройствах: выключен — черновики остаются на своих устройствах']);
  });

  it('T-201: messages of Claude to the phone — true or false only, on unless the file says false', () => {
    expect(parseSettingsUpdate({ claude_notify: false })).toEqual({ claude_notify: false });
    expect(parseSettingsUpdate({ claude_notify: true })).toEqual({ claude_notify: true });
    expect(parseSettingsUpdate({ claude_notify: 0 })).toBe('сообщения агента на телефон 0 — нужно true или false');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-notify-')), 'settings.json');
    expect(readSettings(file).claude_notify).toBe(true);
    for (const v of [0, 'false', {}, null]) {
      fs.writeFileSync(file, JSON.stringify({ claude_notify: v }));
      expect(readSettings(file).claude_notify, String(v)).toBe(true);
    }
    expect(writeSettings({ claude_notify: false }, file).claude_notify).toBe(false);
    expect(readSettings(file)).toEqual({ ...NONE, claude_notify: false });
    expect(writeSettings({ claude_notify: true }, file).claude_notify).toBe(true);
    expect(settingsLog({ claude_notify: false }, { ...NONE, claude_notify: false })).toEqual(['сообщения агента на телефон: выключены — qed notify отказывает']);
    expect(settingsLog({ claude_notify: true }, NONE)).toEqual(['сообщения агента на телефон: включены']);
  });

  it('T-223: the style of answers — one of the three, the ordinary style unless the file says another', () => {
    expect(parseSettingsUpdate({ answer_style: 'adhd' })).toEqual({ answer_style: 'adhd' });
    expect(parseSettingsUpdate({ answer_style: 'default' })).toEqual({ answer_style: 'default' });
    expect(parseSettingsUpdate({ answer_style: 'Sut' })).toBe('стиль ответов "Sut" — нужен один из: default, sut, adhd');
    expect(parseSettingsUpdate({ answer_style: null })).toBe('стиль ответов null — нужен один из: default, sut, adhd');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-style-')), 'settings.json');
    expect(readSettings(file).answer_style).toBe('default');
    for (const v of ['SDVG', 1, {}, null]) {
      fs.writeFileSync(file, JSON.stringify({ answer_style: v }));
      expect(readSettings(file).answer_style, String(v)).toBe('default');
    }
    expect(writeSettings({ answer_style: 'adhd' }, file).answer_style).toBe('adhd');
    expect(readSettings(file)).toEqual({ ...NONE, answer_style: 'adhd' });
    expect(settingsLog({ answer_style: 'adhd' }, { ...NONE, answer_style: 'adhd' })).toEqual(['стиль ответов новых сессий: «СДВГ»']);
    expect(settingsLog({ answer_style: 'default' }, { ...NONE, answer_style: 'default' })).toEqual(['стиль ответов новых сессий: «Обычный»']);
  });

  it('T-261: header limits switching (limits_dynamic, limits_agent) — defaults on, validates, saves and logs', () => {
    expect(parseSettingsUpdate({ limits_dynamic: false, limits_agent: 'antigravity' })).toEqual({ limits_dynamic: false, limits_agent: 'antigravity' });
    expect(parseSettingsUpdate({ limits_dynamic: true, limits_agent: null })).toEqual({ limits_dynamic: true, limits_agent: null });
    expect(parseSettingsUpdate({ limits_dynamic: 'yes' })).toMatch(/true или false/);
    expect(parseSettingsUpdate({ limits_agent: 'gpt' })).toMatch(/нужен один из/);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-limits-')), 'settings.json');
    // malformed values in the file fall back to defaults (dynamic on, no fixed agent)
    fs.writeFileSync(file, JSON.stringify({ limits_dynamic: 'no', limits_agent: 'unknown' }));
    expect(readSettings(file)).toEqual(NONE);
    expect(writeSettings({ limits_dynamic: false, limits_agent: 'claude' }, file)).toEqual({ ...NONE, limits_dynamic: false, limits_agent: 'claude' });
    expect(settingsLog({ limits_dynamic: false, limits_agent: 'claude' }, { ...NONE, limits_dynamic: false, limits_agent: 'claude' })).toEqual([
      'лимиты в шапке по открытой сессии: выключены',
      'агент лимитов в шапке: Claude Code',
    ]);
    expect(settingsLog({ limits_dynamic: true, limits_agent: null }, { ...NONE, chat_agent: 'codex' })).toEqual([
      'лимиты в шапке по открытой сессии: включены',
      'агент лимитов в шапке: основной агент (Codex)',
    ]);
  });

  it('T-364: limits visibility and header pins — validates keys, drops empties, falls back safely on disk, logs cleanly', () => {
    expect(canonicalWindowKey({ kind: 'seven_day_model', model: 'Opus' })).toBe('seven_day:Opus');
    expect(canonicalWindowKey({ kind: 'seven_day', group: 'Opus' })).toBe('seven_day:Opus');
    expect(isValidLimitWindowKey('five_hour')).toBe(true);
    expect(isValidLimitWindowKey('seven_day:Claude и GPT')).toBe(true);
    expect(isValidLimitWindowKey('five_hour:')).toBe(false);
    expect(isValidLimitWindowKey('other:Gemini')).toBe(false);
    expect(isValidLimitWindowKey('five_hour:a\nb')).toBe(false);

    expect(
      parseSettingsUpdate({
        limits_hidden_agents: ['claude', 'claude', 'codex'],
        limits_hidden_windows: { antigravity: ['five_hour:Claude и GPT', 'five_hour:Claude и GPT'], codex: [] },
        limits_header_windows: { antigravity: ['five_hour:Gemini', 'seven_day:Gemini'] },
      }),
    ).toEqual({
      limits_hidden_agents: ['claude', 'codex'],
      limits_hidden_windows: { antigravity: ['five_hour:Claude и GPT'] },
      limits_header_windows: { antigravity: ['five_hour:Gemini', 'seven_day:Gemini'] },
    });

    for (const bad of [
      { limits_hidden_agents: 'claude' },
      { limits_hidden_agents: ['gpt'] },
      { limits_hidden_windows: [] },
      { limits_hidden_windows: { gpt: ['five_hour'] } },
      { limits_hidden_windows: { codex: 'five_hour' } },
      { limits_hidden_windows: { codex: ['bad_key'] } },
      { limits_header_windows: { antigravity: ['five_hour:'] } },
    ]) {
      expect(parseSettingsUpdate(bad), JSON.stringify(bad)).toBeTypeOf('string');
    }

    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-limvis-')), 'settings.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        limits_hidden_agents: ['claude', 'unknown', 'claude'],
        limits_hidden_windows: { antigravity: [' five_hour : Gemini ', 'bad', 'five_hour:Gemini'], unknown: ['five_hour'] },
        limits_header_windows: 'broken',
      }),
    );
    expect(readSettings(file)).toEqual({
      ...NONE,
      limits_hidden_agents: ['claude'],
      limits_hidden_windows: { antigravity: ['five_hour:Gemini'] },
      limits_header_windows: {},
    });

    const saved = writeSettings(
      {
        limits_hidden_agents: ['claude'],
        limits_hidden_windows: { antigravity: ['five_hour:Claude и GPT'] },
        limits_header_windows: { antigravity: ['five_hour:Gemini', 'seven_day:Gemini'] },
      },
      file,
    );
    expect(
      settingsLog(
        {
          limits_hidden_agents: ['claude'],
          limits_hidden_windows: { antigravity: ['five_hour:Claude и GPT'] },
          limits_header_windows: { antigravity: ['five_hour:Gemini', 'seven_day:Gemini'] },
        },
        saved,
      ),
    ).toEqual([
      'скрытые агенты в лимитах: Claude Code',
      'скрытые окна лимитов: 1 шт.',
      'закреплённые окна в шапке: 2 шт.',
    ]);
  });

  it('T-316: Discord Rich Presence settings — off by default, validates app id and lists, persists and logs', () => {
    expect(parseSettingsUpdate({ discord_presence: true })).toEqual({ discord_presence: true });
    expect(parseSettingsUpdate({ discord_presence: false })).toEqual({ discord_presence: false });
    expect(parseSettingsUpdate({ discord_presence: 'yes' })).toBe('статус в Discord "yes" — нужно true или false');
    expect(parseSettingsUpdate({ discord_app_id: '123456789012345678' })).toEqual({ discord_app_id: '123456789012345678' });
    expect(parseSettingsUpdate({ discord_app_id: '  1234567890123456789  ' })).toEqual({ discord_app_id: '1234567890123456789' });
    expect(parseSettingsUpdate({ discord_app_id: '' })).toEqual({ discord_app_id: null });
    expect(parseSettingsUpdate({ discord_app_id: null })).toEqual({ discord_app_id: null });
    for (const bad of ['12345', 'abc123456789012345', '12345678901234567890123', 123456789012345678]) {
      expect(parseSettingsUpdate({ discord_app_id: bad }), String(bad)).toMatch(/^Discord Application ID — нужно число из 17–22 цифр/);
    }
    expect(parseSettingsUpdate({ discord_project_whitelist: [' QED ', 'qed', 'MyApp', ''] })).toEqual({
      discord_project_whitelist: ['QED', 'MyApp'],
    });
    expect(parseSettingsUpdate({ discord_project_whitelist: 'qed' })).toBe('белый список проектов Discord — нужен список строк');
    expect(parseSettingsUpdate({ discord_project_whitelist: [123] })).toBe('белый список проектов Discord — каждый элемент должен быть строкой');
    expect(parseSettingsUpdate({ discord_games_extra: ['C:\\Games\\Dota2\\dota2.exe', 'DOTA2.EXE', '"valorant/win64/game.exe"'] })).toEqual({
      discord_games_extra: ['dota2.exe', 'game.exe'],
    });
    expect(parseSettingsUpdate({ discord_games_ignore: ['obs64.exe', 'OBS64.EXE'] })).toEqual({
      discord_games_ignore: ['obs64.exe'],
    });
    expect(parseSettingsUpdate({ discord_games_extra: 'dota2.exe' })).toBe('список игр Discord — нужен список строк');
    expect(parseSettingsUpdate({ discord_games_ignore: [42] })).toBe('список исключений игр Discord — каждый элемент должен быть строкой');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-discord-'));
    try {
      const file = path.join(dir, 'settings.json');
      expect(readSettings(file)).toEqual(NONE);
      fs.writeFileSync(
        file,
        JSON.stringify({
          discord_presence: 'yes',
          discord_app_id: 'bad',
          discord_project_whitelist: ['ok', '', 123, 'OK'],
          discord_games_extra: ['C:\\Games\\dota2.exe', '', 'DOTA2.EXE'],
          discord_games_ignore: 'nope',
        }),
      );
      expect(readSettings(file)).toEqual({
        ...NONE,
        discord_project_whitelist: ['ok'],
        discord_games_extra: ['dota2.exe'],
      });
      expect(
        writeSettings(
          {
            discord_presence: true,
            discord_app_id: '123456789012345678',
            discord_project_whitelist: ['qed'],
            discord_games_extra: ['dota2.exe'],
            discord_games_ignore: ['obs64.exe'],
          },
          file,
        ),
      ).toEqual({
        ...NONE,
        discord_presence: true,
        discord_app_id: '123456789012345678',
        discord_project_whitelist: ['qed'],
        discord_games_extra: ['dota2.exe'],
        discord_games_ignore: ['obs64.exe'],
      });
      expect(
        writeSettings(
          {
            discord_presence: false,
            discord_app_id: null,
            discord_project_whitelist: [],
            discord_games_extra: [],
            discord_games_ignore: [],
          },
          file,
        ),
      ).toEqual(NONE);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    expect(
      settingsLog(
        {
          discord_presence: true,
          discord_app_id: '123456789012345678',
          discord_project_whitelist: ['qed', 'bot'],
          discord_games_extra: ['dota2.exe'],
          discord_games_ignore: [],
        },
        {
          ...NONE,
          discord_presence: true,
          discord_app_id: '123456789012345678',
          discord_project_whitelist: ['qed', 'bot'],
          discord_games_extra: ['dota2.exe'],
          discord_games_ignore: [],
        },
      ),
    ).toEqual([
      'статус работы в Discord: включён',
      'Discord Application ID: 123456789012345678',
      'белый список проектов для Discord: 2 шт.',
      'дополнительные игры для Discord: 1 шт.',
      'исключения игр для Discord: 0 шт.',
    ]);
    expect(settingsLog({ discord_presence: false, discord_app_id: null, discord_project_whitelist: [] }, NONE)).toEqual([
      'статус работы в Discord: выключен',
      'Discord Application ID: не задан',
      'белый список проектов для Discord: пуст — названия скрыты',
    ]);
  });

  it('T-351: disabled_skills defaults to empty, protects core skills, validates, persists and logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-skills-'));
    try {
      const file = path.join(dir, 'settings.json');
      expect(readSettings(file)).toEqual(NONE);
      // Hand-edited file with core skills & garbage: only optional skills survive
      fs.writeFileSync(file, JSON.stringify({ disabled_skills: ['qed-visual', 'qed-task', 'qed-done', 'qed-visual', 'unknown', 42] }));
      expect(readSettings(file).disabled_skills).toEqual(['qed-visual']);
      expect(isSkillDisabled(readSettings(file), 'qed-visual')).toBe(true);
      expect(isSkillDisabled(readSettings(file), 'qed-task')).toBe(false);
      // Reject core skills, unknown names, non-arrays, non-strings
      for (const core of CORE_SKILLS) {
        expect(parseSettingsUpdate({ disabled_skills: [core] }), core).toMatch(/отключить нельзя/);
        expect(isCoreSkill(core)).toBe(true);
        expect(isOptionalSkill(core)).toBe(false);
      }
      for (const bad of ['qed-visual', null, 123, ['unknown'], ['qed-visual', 1]]) {
        expect(parseSettingsUpdate({ disabled_skills: bad }), String(bad)).toBeTypeOf('string');
      }
      // Accept optional skills with deduplication
      expect(parseSettingsUpdate({ disabled_skills: ['qed-visual', 'qed-later', 'qed-visual'] })).toEqual({
        disabled_skills: ['qed-visual', 'qed-later'],
      });
      const saved = writeSettings({ disabled_skills: ['qed-visual', 'qed-later'] }, file);
      expect(saved.disabled_skills).toEqual(['qed-visual', 'qed-later']);
      expect(readSettings(file)).toEqual({ ...NONE, disabled_skills: ['qed-visual', 'qed-later'] });
      expect(settingsLog({ disabled_skills: ['qed-visual', 'qed-later'] }, saved)).toEqual([
        'отключённые встроенные навыки: /qed-visual, /qed-later',
      ]);
      const restored = writeSettings({ disabled_skills: [] }, file);
      expect(restored.disabled_skills).toEqual([]);
      expect(settingsLog({ disabled_skills: [] }, restored)).toEqual(['отключённые встроенные навыки: нет — все включены']);
      // All skill labels and hints exist and never trigger Stop closing detection
      for (const name of BUILTIN_SKILLS) {
        expect(BUILTIN_SKILL_LABEL[name], name).toBeTruthy();
        expect(BUILTIN_SKILL_HINT[name], name).toBeTruthy();
        expect(claimsDone(BUILTIN_SKILL_LABEL[name]), name).toBe(false);
        expect(claimsDone(BUILTIN_SKILL_HINT[name]), name).toBe(false);
      }
      expect(claimsDone(CORE_SKILL_BADGE_LABEL)).toBe(false);
      expect(new Set([...CORE_SKILLS, ...OPTIONAL_SKILLS])).toEqual(new Set(BUILTIN_SKILLS));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-373: board_subagents defaults to true, validates booleans, persists and logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-settings-board-sub-'));
    try {
      const file = path.join(dir, 'settings.json');
      expect(readSettings(file).board_subagents).toBe(true);
      fs.writeFileSync(file, JSON.stringify({ board_subagents: 'false' }));
      expect(readSettings(file).board_subagents).toBe(true);
      for (const bad of ['false', 'true', 0, 1, null, {}]) {
        expect(parseSettingsUpdate({ board_subagents: bad }), String(bad)).toBeTypeOf('string');
      }
      expect(parseSettingsUpdate({ board_subagents: false })).toEqual({ board_subagents: false });
      expect(parseSettingsUpdate({ board_subagents: true })).toEqual({ board_subagents: true });
      const off = writeSettings({ board_subagents: false }, file);
      expect(off).toEqual({ ...NONE, board_subagents: false });
      expect(readSettings(file).board_subagents).toBe(false);
      expect(settingsLog({ board_subagents: false }, off)).toEqual([
        'субагенты через доску QED: выключены — своя модель использует встроенных субагентов',
      ]);
      const on = writeSettings({ board_subagents: true }, file);
      expect(on).toEqual(NONE);
      expect(settingsLog({ board_subagents: true }, on)).toEqual([
        'субагенты через доску QED: включены — обычные субагенты идут в живые чаты доски',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-391: subagent_delivery defaults to events, validates events/wait, persists and logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-subagent-delivery-'));
    const file = path.join(dir, 'settings.json');
    try {
      expect(readSettings(file).subagent_delivery).toBe('events');
      expect(parseSettingsUpdate({ subagent_delivery: 'events' })).toEqual({ subagent_delivery: 'events' });
      expect(parseSettingsUpdate({ subagent_delivery: 'wait' })).toEqual({ subagent_delivery: 'wait' });
      for (const bad of ['auto', '', true, 1, null, []]) {
        expect(parseSettingsUpdate({ subagent_delivery: bad })).toBeTypeOf('string');
      }
      const wait = writeSettings({ subagent_delivery: 'wait' }, file);
      expect(wait).toEqual({ ...NONE, subagent_delivery: 'wait' });
      expect(settingsLog({ subagent_delivery: 'wait' }, wait)).toEqual([
        'доставка ответов субагентов (Antigravity и Codex): ожидание через wait_agent',
      ]);
      const events = writeSettings({ subagent_delivery: 'events' }, file);
      expect(events).toEqual(NONE);
      expect(settingsLog({ subagent_delivery: 'events' }, events)).toEqual([
        'доставка ответов субагентов (Antigravity и Codex): события без блокировки хода',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-406: long_paste_file, long_paste_threshold and long_paste_mode default cleanly, validate, persist and log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-long-paste-settings-'));
    const file = path.join(dir, 'settings.json');
    try {
      expect(readSettings(file)).toMatchObject({
        long_paste_file: true,
        long_paste_threshold: 1024,
        long_paste_mode: 'file',
      });
      // Broken hand-edited values fall back to defaults cleanly
      fs.writeFileSync(file, JSON.stringify({ long_paste_file: 'yes', long_paste_threshold: 50, long_paste_mode: 'raw' }));
      expect(readSettings(file)).toMatchObject({
        long_paste_file: true,
        long_paste_threshold: 1024,
        long_paste_mode: 'file',
      });

      expect(parseSettingsUpdate({ long_paste_file: false, long_paste_threshold: 2048, long_paste_mode: 'inline' })).toEqual({
        long_paste_file: false,
        long_paste_threshold: 2048,
        long_paste_mode: 'inline',
      });
      for (const bad of [
        { long_paste_file: 'no' },
        { long_paste_file: null },
        { long_paste_threshold: 99 },
        { long_paste_threshold: 50001 },
        { long_paste_threshold: 512.5 },
        { long_paste_threshold: '1024' },
        { long_paste_mode: 'text' },
        { long_paste_mode: null },
      ]) {
        expect(parseSettingsUpdate(bad)).toBeTypeOf('string');
      }

      const off = writeSettings({ long_paste_file: false, long_paste_threshold: 4096, long_paste_mode: 'inline' }, file);
      expect(off).toEqual({ ...NONE, long_paste_file: false, long_paste_threshold: 4096, long_paste_mode: 'inline' });
      expect(readSettings(file)).toEqual(off);
      expect(settingsLog({ long_paste_file: false, long_paste_threshold: 4096, long_paste_mode: 'inline' }, off)).toEqual([
        'длинная вставка файлом: выключена',
      ]);

      const on = writeSettings({ long_paste_file: true, long_paste_mode: 'file' }, file);
      expect(settingsLog({ long_paste_file: true, long_paste_mode: 'file' }, on)).toEqual([
        'длинная вставка файлом: включена — от 4096 симв., отправка «Файлом»',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-409: subagent_max_per_parent defaults to 6, validates integer bounds 1..50, persists and logs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-subagent-limit-settings-'));
    const file = path.join(dir, 'settings.json');
    try {
      expect(readSettings(file).subagent_max_per_parent).toBe(6);

      // Malformed / out-of-range hand-edited values fall back to default 6
      for (const broken of [0, -2, 51, 6.5, '10', null, true]) {
        fs.writeFileSync(file, JSON.stringify({ subagent_max_per_parent: broken }));
        expect(readSettings(file).subagent_max_per_parent, JSON.stringify(broken)).toBe(6);
      }

      // Valid integer bounds pass validation
      expect(parseSettingsUpdate({ subagent_max_per_parent: 1 })).toEqual({ subagent_max_per_parent: 1 });
      expect(parseSettingsUpdate({ subagent_max_per_parent: 10 })).toEqual({ subagent_max_per_parent: 10 });
      expect(parseSettingsUpdate({ subagent_max_per_parent: 50 })).toEqual({ subagent_max_per_parent: 50 });

      // Invalid values rejected as a string error
      for (const bad of [
        { subagent_max_per_parent: 0 },
        { subagent_max_per_parent: -1 },
        { subagent_max_per_parent: 51 },
        { subagent_max_per_parent: 3.5 },
        { subagent_max_per_parent: '10' },
        { subagent_max_per_parent: null },
        { subagent_max_per_parent: true },
      ]) {
        expect(parseSettingsUpdate(bad), JSON.stringify(bad)).toBeTypeOf('string');
      }

      const saved = writeSettings({ subagent_max_per_parent: 10 }, file);
      expect(saved).toEqual({ ...NONE, subagent_max_per_parent: 10 });
      expect(readSettings(file)).toEqual(saved);
      expect(settingsLog({ subagent_max_per_parent: 10 }, saved)).toEqual([
        'лимит одновременных субагентов на чат: 10',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a line per changed setting, in words', () => {
    const s = { chat_effort: null, link_model: 'fable', link_effort: 'low', limit_sleep: false } as const;
    expect(settingsLog({ link_model: 'fable', link_effort: 'low' }, s)).toEqual(['модель названий и связей: fable', 'глубина размышлений названий и связей: низкая']);
    expect(settingsLog({ chat_effort: null }, s)).toEqual(['глубина размышлений новых сессий: не выбрана, как в окружении']);
    expect(settingsLog({ link_model: null, link_effort: null }, NONE)).toEqual([
      'модель названий и связей: не выбрана, как в config.yaml проекта',
      'глубина размышлений названий и связей: не выбрана, как в config.yaml проекта',
    ]);
    // T-211: a model and its profile — one line, the profile by its name
    const name = (id: string) => (id === 'a1b2c3d4' ? 'Opus строгий' : id);
    expect(settingsLog({ link_profile: 'a1b2c3d4', link_model: null }, { ...NONE, link_profile: 'a1b2c3d4' }, name)).toEqual(['модель названий и связей: «Opus строгий»']);
    expect(settingsLog({ chat_profile: 'a1b2c3d4', chat_model: null }, { ...NONE, chat_profile: 'a1b2c3d4' }, name)).toEqual(['модель сессий: «Opus строгий» — у новых сессий и чатов']);
    expect(settingsLog({ chat_model: 'sonnet', chat_profile: null }, { ...NONE, chat_model: 'sonnet' })).toEqual(['модель сессий: sonnet']);
    expect(settingsLog({ chat_model: null, chat_profile: null }, NONE)).toEqual(['модель сессий: не выбрана, как решит Claude Code']);
  });
});

describe('effort of a new session', () => {
  it('the chosen level goes into CLAUDE_CODE_EFFORT_LEVEL (Claude Code ranks it above --effort); nothing chosen — nothing set', () => {
    expect(chatEffortEnv({ ...NONE, chat_effort: 'medium' })).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'medium' });
    expect(chatEffortEnv({ ...NONE, link_effort: 'low' })).toEqual({});
  });

  it('T-211: the model chosen for the sessions goes into ANTHROPIC_MODEL (below --model, above the setting of Claude Code); a profile or nothing — nothing set', () => {
    expect(chatModelEnv({ ...NONE, chat_model: 'sonnet' })).toEqual({ ANTHROPIC_MODEL: 'sonnet' });
    expect(chatModelEnv({ ...NONE, chat_profile: 'a1b2c3d4' })).toEqual({});
    expect(chatModelEnv({ ...NONE, link_model: 'haiku' })).toEqual({});
  });

  it('inherited = CLAUDE_CODE_EFFORT_LEVEL of the server; auto and unknown values → null', () => {
    expect(inheritedEffort({ CLAUDE_CODE_EFFORT_LEVEL: 'max' })).toBe('max');
    expect(inheritedEffort({ CLAUDE_CODE_EFFORT_LEVEL: 'auto' })).toBeNull();
    expect(inheritedEffort({ CLAUDE_CODE_EFFORT_LEVEL: 'ultra' })).toBeNull();
    expect(inheritedEffort({})).toBeNull();
  });

  it('every level has a label for the slider, shallow to deep', () => {
    expect(EFFORT_LEVELS.map((l) => EFFORT_LABEL[l])).toEqual(['низкая', 'средняя', 'высокая', 'очень высокая', 'максимальная']);
  });

  it('clampEffort: a level the model lacks runs as the nearest lower one (Claude Code: xhigh on Opus 4.6 → high), else its lowest', () => {
    const opus46 = ['low', 'medium', 'high', 'max'] as const;
    expect(clampEffort('xhigh', opus46)).toBe('high');
    expect(clampEffort('max', opus46)).toBe('max');
    expect(clampEffort('low', ['high', 'max'])).toBe('high');
    expect(clampEffort('xhigh', ['max', 'medium'])).toBe('medium'); // order of the list does not matter
    expect(clampEffort('medium', [])).toBe('medium'); // no effort at all: the level stays, Claude Code ignores it
  });
});
