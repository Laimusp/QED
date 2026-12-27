import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EFFORT_LEVELS, providerModelProfileId, type BoardSettings, type EffortLevel, type ModelOption, type ModelProfile, type Provider, type ProviderModel, type SettingsResponse, type SettingsUpdate } from '@shared/api';
import { modelLabel } from '@shared/labels';
import { LongPasteRow } from './components/Settings';

vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return { ApiError, rest: { settings: vi.fn(), patchSettings: vi.fn(), models: vi.fn(), getCodexModels: vi.fn() } };
});

import { ApiError, rest } from './api';
import { pickEffort, pickGroups, pickKey, pickLevels, pickName, parsePickKey } from './lib/modelchoice';
import {
  CODEX_OLD_SERVER,
  applyServerSettings,
  choose,
  chatPick,
  linkEffortShown,
  linkEffortView,
  linkModelShown,
  linkPick,
  loadCodexModels,
  loadModels,
  loadSettings,
  noChatAgent,
  noClaudeNotify,
  noDisabledSkills,
  noHeaderLimits,
  noIdleSleep,
  noLimitsVisibility,
  noLongPaste,
  noSubagentMaxPerParent,
  oldServer,
  resetLimitsVisibility,
  resetSettingsSync,
  setAgyEffort,
  setAgyModel,
  setChatAgent,
  setChatEffort,
  setChatPick,
  setClaudeNotify,
  setCodexEffort,
  setCodexModel,
  setDisabledSkills,
  setIdleSleep,
  setIdleSleepMinutes,
  setLimitsAgent,
  setLimitsDynamic,
  setLinkAgyEffort,
  setLinkAgyModel,
  setLinkCodexModel,
  setLinkEffort,
  setLinkModel,
  setLinkPick,
  setLongPasteFile,
  setLongPasteMode,
  setLongPasteThreshold,
  setSubagentMaxPerParent,
  toggleBuiltinSkill,
  toggleLimitsAgent,
  toggleLimitsHeaderWindow,
  toggleLimitsWindow,
} from './settings';
import { getState, resetStore } from './store';

const LINK = { model: 'opus', effort: 'medium' as EffortLevel };
const resp = (chat_effort: EffortLevel | null, inherited: EffortLevel | null = 'max', link: Partial<BoardSettings> = {}): SettingsResponse => ({
  settings: { chat_effort, link_model: null, link_effort: null, link_profile: null, chat_model: null, chat_profile: null, limit_sleep: false, idle_sleep: true, idle_sleep_minutes: 240, draft_sync: false, chat_loose: false, claude_notify: true, long_paste_file: true, long_paste_threshold: 1024, long_paste_mode: 'file', limits_dynamic: true, limits_agent: null, discord_presence: false, discord_app_id: null, discord_project_whitelist: [], discord_games_extra: [], discord_games_ignore: [], ...link } as BoardSettings,
  inherited_effort: inherited,
  link_inherited: LINK,
});
const tick = () => new Promise((r) => setTimeout(r, 0));
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const shown = () => getState().settings?.settings.chat_effort;
const get = vi.mocked(rest.settings);
const patch = vi.mocked(rest.patchSettings);

describe('board settings: shown at once, saved one request at a time, the last choice wins', () => {
  beforeEach(async () => {
    resetStore();
    resetSettingsSync();
    get.mockReset();
    patch.mockReset();
    get.mockResolvedValue(resp(null));
    await loadSettings();
  });

  it('a read fills the store; a choice shows before the server answers and stays after', async () => {
    expect(getState().settings).toEqual(resp(null));
    const d = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(d.promise);
    setChatEffort('low');
    expect(shown()).toBe('low');
    expect(patch).toHaveBeenCalledWith({ chat_effort: 'low' });
    d.resolve(resp('low'));
    await tick();
    expect(getState().settings).toEqual(resp('low'));
  });

  it('never sends an unsupported time zone to a rendering calendar while saving preferences', async () => {
    const request = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(request.promise);
    setChatEffort('low');
    choose({ time_zone: 'Invalid/Place' });
    expect(getState().settings?.settings.time_zone).toBeUndefined();
    expect(getState().settingsSaveError?.keys).toEqual(['time_zone']);
    request.resolve(resp('low'));
    await tick();
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('queues a policy change independently of the time zone, preserving unrelated preferences', async () => {
    const first = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(first.promise);
    const preferences = { ...resp(null).settings, agent_permissions: 'safe' as const, blocked_mcps: ['example'] };
    patch.mockResolvedValueOnce({ ...resp(null), settings: { ...preferences, time_zone: 'Asia/Tokyo' } });
    choose({ blocked_mcps: ['example'] });
    choose({ time_zone: 'Asia/Tokyo' });
    expect(patch).toHaveBeenCalledTimes(1);
    first.resolve({ ...resp(null), settings: preferences });
    await tick();
    expect(patch).toHaveBeenLastCalledWith({ time_zone: 'Asia/Tokyo' });
    expect(getState().settings?.settings).toMatchObject({ ...preferences, time_zone: 'Asia/Tokyo' });
  });

  it('a drag across the steps: one request in flight, then only the last choice; no step back in between', async () => {
    const first = deferred<SettingsResponse>();
    const second = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setChatEffort('low');
    setChatEffort('medium');
    setChatEffort('high');
    expect(patch).toHaveBeenCalledTimes(1);
    first.resolve(resp('low'));
    await tick();
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenLastCalledWith({ chat_effort: 'high' });
    expect(shown()).toBe('high'); // the server's «low» does not flash back while «high» is on its way
    second.resolve(resp('high'));
    await tick();
    expect(getState().settings).toEqual(resp('high'));
    expect(patch).toHaveBeenCalledTimes(2);
  });

  it('a refused save puts back what the server holds and says so in an error that stays', async () => {
    patch.mockResolvedValueOnce(resp('medium'));
    setChatEffort('medium');
    await tick();
    patch.mockRejectedValueOnce(new ApiError(500, 'настройки не сохранены: EACCES'));
    setChatEffort('max');
    expect(shown()).toBe('max');
    await tick();
    expect(shown()).toBe('medium');
    const toast = getState().toasts.at(-1)!;
    expect(toast).toMatchObject({ level: 'error', message: 'Глубина размышлений сессий не сохранена: настройки не сохранены: EACCES' });
    // the toast stays under the modal window: the reason is in the row too, until the next choice
    expect(getState().settingsSaveError).toEqual({ keys: ['chat_effort'], message: 'настройки не сохранены: EACCES' });
    patch.mockResolvedValueOnce(resp('low'));
    setChatEffort('low');
    expect(getState().settingsSaveError).toBeNull();
  });

  it('the level already chosen sends nothing; the inherited one is saved as a choice', async () => {
    patch.mockResolvedValueOnce(resp('max'));
    setChatEffort('max'); // shown as inherited (max), clicking it makes it a choice
    await tick();
    expect(patch).toHaveBeenCalledTimes(1);
    setChatEffort('max');
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('a read that began before a choice does not undo it', async () => {
    const late = deferred<SettingsResponse>();
    get.mockReturnValueOnce(late.promise);
    const reading = loadSettings();
    patch.mockResolvedValueOnce(resp('xhigh'));
    setChatEffort('xhigh');
    await tick();
    late.resolve(resp(null));
    await reading;
    expect(shown()).toBe('xhigh');
  });

  it('read errors in words: a server without the route (only the board was updated), no server', async () => {
    get.mockRejectedValueOnce(new ApiError(404, 'маршрут GET /api/settings не найден'));
    await loadSettings();
    expect(getState().settingsError).toBe('Сервер старой версии не знает этой настройки → перезапусти QED.');
    get.mockRejectedValueOnce(new ApiError(0, 'сервер недоступен (fetch failed)'));
    await loadSettings();
    expect(getState().settingsError).toBe('Настройки не прочитаны: сервер недоступен (fetch failed)');
    get.mockResolvedValueOnce(resp('low'));
    await loadSettings();
    expect(getState().settingsError).toBeNull();
    expect(shown()).toBe('low');
  });

  it('T-201: «Сообщения на телефон» — выключение сразу на экране и в запросе; отказ возвращает как было с уведомлением; сервер без поля — старый', async () => {
    const off = { ...resp(null), settings: { ...resp(null).settings, claude_notify: false } };
    patch.mockResolvedValueOnce(off);
    setClaudeNotify(false);
    expect(getState().settings?.settings.claude_notify).toBe(false);
    expect(patch).toHaveBeenCalledWith({ claude_notify: false });
    await tick();
    expect(getState().settings).toEqual(off);
    patch.mockRejectedValueOnce(new Error('диск полон'));
    setClaudeNotify(true);
    await tick();
    expect(getState().settings?.settings.claude_notify).toBe(false);
    expect(getState().settingsSaveError).toEqual({ keys: ['claude_notify'], message: 'диск полон' });
    expect(getState().toasts.at(-1)?.message).toBe('Сообщения на телефон не сохранены: диск полон');
    expect(noClaudeNotify(resp(null))).toBe(false);
    const { claude_notify: _gone, ...older } = resp(null).settings;
    expect(noClaudeNotify({ ...resp(null), settings: older as BoardSettings })).toBe(true);
  });

  it('T-261: header limits switching — saves limits_dynamic and limits_agent, names failures, detects older server', async () => {
    const off = resp(null, 'max', { limits_dynamic: false });
    patch.mockResolvedValueOnce(off);
    setLimitsDynamic(false);
    expect(getState().settings?.settings.limits_dynamic).toBe(false);
    expect(patch).toHaveBeenCalledWith({ limits_dynamic: false });
    await tick();

    const fixed = resp(null, 'max', { limits_dynamic: false, limits_agent: 'antigravity' });
    patch.mockResolvedValueOnce(fixed);
    setLimitsAgent('antigravity');
    expect(getState().settings?.settings.limits_agent).toBe('antigravity');
    expect(patch).toHaveBeenCalledWith({ limits_agent: 'antigravity' });
    await tick();

    patch.mockRejectedValueOnce(new Error('диск полон'));
    setLimitsAgent('codex');
    await tick();
    expect(getState().settings?.settings.limits_agent).toBe('antigravity');
    expect(getState().toasts.at(-1)?.message).toBe('Агент в шапке не сохранён: диск полон');

    expect(noHeaderLimits(resp(null))).toBe(false);
    const { limits_dynamic: _gone, ...older } = resp(null).settings;
    expect(noHeaderLimits({ ...resp(null), settings: older as BoardSettings })).toBe(true);
  });
});

describe('T-229: the main agent and Codex’s model and level', () => {
  const codex = vi.mocked(rest.getCodexModels);
  const board = (s: Partial<BoardSettings> = {}): SettingsResponse => ({ ...resp(null), settings: { ...resp(null).settings, answer_style: 'sut', chat_agent: 'claude', codex_model: null, codex_effort: null, ...s } });
  beforeEach(async () => {
    resetStore();
    resetSettingsSync();
    get.mockReset();
    patch.mockReset();
    codex.mockReset();
    get.mockResolvedValue(board());
    await loadSettings();
  });

  it('the agent: shown at once and sent; refused — back as the server holds it, the toast names it', async () => {
    patch.mockResolvedValueOnce(board({ chat_agent: 'codex' }));
    setChatAgent('codex');
    expect(getState().settings?.settings.chat_agent).toBe('codex');
    expect(patch).toHaveBeenCalledWith({ chat_agent: 'codex' });
    await tick();
    patch.mockRejectedValueOnce(new ApiError(400, 'не тот агент'));
    setChatAgent('claude');
    await tick();
    expect(getState().settings?.settings.chat_agent).toBe('codex');
    expect(getState().settingsSaveError).toEqual({ keys: ['chat_agent'], message: 'не тот агент' });
    expect(getState().toasts.at(-1)?.message).toBe('Основной агент не сохранён: не тот агент');
  });

  it('a server from before Codex: no `chat_agent` in its settings', () => {
    expect(noChatAgent(board())).toBe(false);
    const { chat_agent: _gone, ...older } = board().settings;
    expect(noChatAgent({ ...board(), settings: older as BoardSettings })).toBe(true);
  });

  it('Codex’s model: an empty choice clears it (Codex decides); the level is kept; refusals are named', async () => {
    patch.mockResolvedValueOnce(board({ codex_model: 'gpt-6-astra' }));
    setCodexModel('gpt-6-astra');
    expect(patch).toHaveBeenLastCalledWith({ codex_model: 'gpt-6-astra' });
    await tick();
    patch.mockResolvedValueOnce(board({ codex_model: 'gpt-6-astra', codex_effort: 'xhigh' }));
    setCodexEffort('xhigh');
    expect(patch).toHaveBeenLastCalledWith({ codex_effort: 'xhigh' });
    await tick();
    patch.mockRejectedValueOnce(new ApiError(400, 'нет в списке'));
    setCodexModel('');
    expect(patch).toHaveBeenLastCalledWith({ codex_model: null });
    await tick();
    expect(getState().settings?.settings.codex_model).toBe('gpt-6-astra');
    expect(getState().settings?.settings.codex_effort).toBe('xhigh');
    expect(getState().toasts.at(-1)?.message).toBe('Модель Codex не сохранена: нет в списке');
    patch.mockRejectedValueOnce(new ApiError(500, 'EACCES'));
    setCodexEffort('low');
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Глубина размышлений Codex не сохранена: EACCES');
  });

  it('Codex’s list: into the store; an old server — one line for the rows; no server — in words', async () => {
    const list = { models: [], fetched_at: null, problem: 'no-login' as const };
    codex.mockResolvedValueOnce(list);
    await loadCodexModels();
    expect(getState().codexModels).toEqual(list);
    expect(getState().codexModelsError).toBeNull();
    codex.mockRejectedValueOnce(new ApiError(404, 'маршрут GET /api/codex/models не найден'));
    await loadCodexModels();
    expect(getState().codexModelsError).toBe(CODEX_OLD_SERVER);
    expect(getState().codexModels).toEqual(list);
    codex.mockRejectedValueOnce(new ApiError(0, 'сервер недоступен (fetch failed)'));
    await loadCodexModels();
    expect(getState().codexModelsError).toBe('Список моделей Codex не прочитан: сервер недоступен (fetch failed)');
  });
});

describe('model and effort of linking', () => {
  const ALL = [...EFFORT_LEVELS];
  const MODELS: ModelOption[] = [
    { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ALL },
    { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ALL },
    { value: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', resolved: 'claude-haiku-4-5-20251001', efforts: [] },
    { value: 'claude-opus-4-6', name: 'Opus 4.6', resolved: 'claude-opus-4-6', efforts: ['low', 'medium', 'high', 'max'] },
  ];
  const link = () => getState().settings?.settings;
  const models = vi.mocked(rest.models);

  beforeEach(async () => {
    resetStore();
    resetSettingsSync();
    get.mockReset();
    patch.mockReset();
    models.mockReset();
    get.mockResolvedValue(resp(null));
    await loadSettings();
  });

  it('what linking runs with: the board’s choice, else config.yaml, else the server’s environment', () => {
    expect([linkModelShown(resp(null)), linkEffortShown(resp(null))]).toEqual(['opus', 'medium']);
    expect([linkModelShown(resp(null, 'max', { link_model: 'fable', link_effort: 'low' })), linkEffortShown(resp(null, 'max', { link_effort: 'low' }))]).toEqual(['fable', 'low']);
    const bare: SettingsResponse = { ...resp(null), link_inherited: { model: '', effort: null } };
    expect([linkModelShown(bare), linkEffortShown(bare)]).toEqual(['', 'max']);
    expect(linkEffortShown({ ...bare, inherited_effort: null })).toBeNull();
    // a server from before this setting: no link_inherited, nothing to show
    const old = { settings: { chat_effort: null }, inherited_effort: 'max' } as unknown as SettingsResponse;
    expect([oldServer(old), oldServer(resp(null)), linkModelShown(old)]).toEqual([true, false, '']);
  });

  it('the slider for the model shown: its own levels, a level it lacks shown as the one Claude Code runs; none without effort', () => {
    const at = (s: SettingsResponse, value: string) => linkEffortView(s, MODELS.find((m) => m.value === value));
    const xhigh = resp(null, 'max', { link_effort: 'xhigh' });
    expect(at(xhigh, 'opus')).toEqual({ levels: ALL, value: 'xhigh', noEffort: false });
    expect(at(xhigh, 'claude-opus-4-6')).toEqual({ levels: ['low', 'medium', 'high', 'max'], value: 'high', noEffort: false });
    expect(at(xhigh, 'claude-haiku-4-5-20251001')).toEqual({ levels: ALL, value: null, noEffort: true });
    expect(at(xhigh, 'gone')).toEqual({ levels: ALL, value: 'xhigh', noEffort: false }); // not in the list: all levels
    expect(linkEffortView(null, undefined)).toEqual({ levels: ALL, value: null, noEffort: false }); // not read yet
    const nothing = { ...resp(null, null), link_inherited: { model: 'opus', effort: null } };
    expect(at(nothing, 'opus').value).toBeNull(); // nothing anywhere: Claude Code decides
  });

  it('a choice of model shows at once and keeps the chosen effort — back on a model that has it, it is still there', async () => {
    get.mockResolvedValueOnce(resp(null, 'max', { link_effort: 'xhigh' }));
    await loadSettings();
    patch.mockResolvedValueOnce(resp(null, 'max', { link_model: 'claude-opus-4-6', link_effort: 'xhigh' }));
    setLinkModel('claude-opus-4-6');
    expect(link()).toMatchObject({ link_model: 'claude-opus-4-6', link_effort: 'xhigh' });
    expect(patch).toHaveBeenCalledWith({ link_model: 'claude-opus-4-6' });
    await tick();
    expect(getState().settings).toEqual(resp(null, 'max', { link_model: 'claude-opus-4-6', link_effort: 'xhigh' }));
  });

  it('choices of several settings while a save is in flight go together in the next request, the last of each wins', async () => {
    const first = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(first.promise).mockResolvedValueOnce(resp('low', 'max', { link_model: 'opus', link_effort: 'max' }));
    setLinkEffort('high');
    setChatEffort('low');
    setLinkModel('opus');
    setLinkEffort('max');
    expect(patch).toHaveBeenCalledTimes(1);
    first.resolve(resp(null, 'max', { link_effort: 'high' }));
    await tick();
    expect(patch).toHaveBeenLastCalledWith({ chat_effort: 'low', link_model: 'opus', link_effort: 'max' });
    await tick();
    expect(link()).toEqual({ chat_effort: 'low', link_model: 'opus', link_effort: 'max', link_profile: null, chat_model: null, chat_profile: null, limit_sleep: false, idle_sleep: true, idle_sleep_minutes: 240, draft_sync: false, chat_loose: false, claude_notify: true, long_paste_file: true, long_paste_threshold: 1024, long_paste_mode: 'file', limits_dynamic: true, limits_agent: null, discord_presence: false, discord_app_id: null, discord_project_whitelist: [], discord_games_extra: [], discord_games_ignore: [] });
  });

  it('a refused model goes back to what the server holds, with an error that names it', async () => {
    patch.mockRejectedValueOnce(new ApiError(400, 'настройки: модели gone нет в списке Claude Code — выбери из списка'));
    setLinkModel('gone');
    expect(link()?.link_model).toBe('gone');
    await tick();
    expect(link()?.link_model).toBeNull();
    expect(getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'Модель для названий и связей не сохранена: настройки: модели gone нет в списке Claude Code — выбери из списка' });
    expect(getState().settingsSaveError?.keys).toEqual(['link_model']);
  });

  it('the error toast names what was refused: one setting by name, several together', async () => {
    patch.mockRejectedValueOnce(new ApiError(500, 'EACCES'));
    setLinkEffort('low');
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Глубина размышлений для названий и связей не сохранена: EACCES');
    const first = deferred<SettingsResponse>();
    patch.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new ApiError(500, 'EACCES'));
    setLinkEffort('high');
    setChatEffort('low');
    setLinkModel('opus');
    first.resolve(resp(null, 'max', { link_effort: 'high' }));
    await tick();
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Настройки не сохранены: EACCES');
    expect(getState().settingsSaveError?.keys).toEqual(['chat_effort', 'link_model']);
  });

  it('the list: into the store; an old server or no server — in words', async () => {
    models.mockResolvedValueOnce({ models: MODELS, fetched_at: '2026-10-23T02:00:00.000Z' });
    await loadModels();
    expect(getState().models?.models).toEqual(MODELS);
    expect(getState().modelsError).toBeNull();
    models.mockRejectedValueOnce(new ApiError(404, 'маршрут GET /api/models не найден'));
    await loadModels();
    expect(getState().modelsError).toBe('Сервер старой версии не знает списка моделей → перезапусти QED.');
    expect(getState().models?.models).toEqual(MODELS); // the list read before stays
    models.mockRejectedValueOnce(new ApiError(0, 'сервер недоступен (fetch failed)'));
    await loadModels();
    expect(getState().modelsError).toBe('Список моделей не прочитан: сервер недоступен (fetch failed)');
  });

  it('names: Claude Code’s own, «По умолчанию · <model behind it>», a name outside the list as it is', () => {
    expect(MODELS.map((m) => modelLabel(m.value, MODELS))).toEqual(['По умолчанию · Opus 5.5', 'Opus 5.5', 'Haiku 4.5', 'Opus 4.6']);
    expect(modelLabel('default', [])).toBe('По умолчанию');
    expect(modelLabel('sonnet', [])).toBe('Sonnet');
    expect(modelLabel('claude-old-1', MODELS)).toBe('claude-old-1');
    expect(modelLabel('', MODELS)).toBe('Как в настройках Claude Code'); // no --model at all: not the `default` entry
  });
});

describe('T-211: the model of linking and of the sessions — the chat menu’s list', () => {
  const ALL = [...EFFORT_LEVELS];
  const MODELS: ModelOption[] = [
    { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ALL },
    { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ALL },
    { value: 'claude-opus-4-6', name: 'Opus 4.6', resolved: 'claude-opus-4-6', efforts: ['low', 'medium', 'high', 'max'] },
  ];
  const deepseek: ProviderModel = {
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
  const OR = {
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
    models: [deepseek],
    missing: [],
    notes: [],
    checked_at: null,
  } as Provider;
  // a profile id that looks like a model's name: the keys keep them apart
  const PROFILES: ModelProfile[] = [
    { id: 'opus', name: 'Опус строгий', model: 'claude-opus-4-6', prompt: 'Прямо.', level: 'xhigh' },
    { id: 'ds000001', name: 'DeepSeek строгий', model: deepseek.id, prompt: '', provider: 'abcd1234' },
  ];
  const auto = providerModelProfileId('abcd1234', deepseek.id);

  beforeEach(async () => {
    resetStore();
    resetSettingsSync();
    get.mockReset();
    patch.mockReset();
    get.mockResolvedValue(resp(null));
    await loadSettings();
  });

  it('the list: profiles, a group per provider, Claude Code’s models, «Прежние версии»; nothing but Claude Code — no labels', () => {
    const g = pickGroups(MODELS, PROFILES, [OR]);
    expect(g.map((x) => x.label)).toEqual(['Профили', 'OpenRouter', 'Claude Code', 'Прежние версии']);
    expect(g[0].options).toEqual([
      { key: 'p:opus', label: 'Опус строгий' },
      { key: 'p:ds000001', label: 'DeepSeek строгий' },
    ]);
    expect(g[1].options).toEqual([{ key: `p:${auto}`, label: 'DeepSeek V4.1 Flash · OpenRouter' }]);
    expect(g[2].options.map((o) => o.key)).toEqual(['m:default', 'm:opus']);
    expect(pickGroups(MODELS, [], []).map((x) => x.label)).toEqual([null, 'Прежние версии']);
    // a provider without a key is no choice (a session could not start on it)
    expect(pickGroups([], [], [{ ...OR, key_hint: null } as unknown as Provider])).toEqual([]);
    expect([parsePickKey('p:opus'), parsePickKey('m:opus'), parsePickKey(''), parsePickKey('p:')]).toEqual([{ profile: 'opus' }, { model: 'opus' }, null, null]);
    expect(pickKey(null)).toBe('');
  });

  it('names and levels: a profile of Claude — its model’s efforts and its own level; a provider’s model — its levels exactly, else its default', () => {
    expect(pickName({ profile: auto }, MODELS, PROFILES, [OR])).toBe('DeepSeek V4.1 Flash');
    expect(pickName({ profile: 'gone0000' }, MODELS, PROFILES, [OR])).toBe('Профиля больше нет');
    expect(pickName({ model: '' }, MODELS, PROFILES, [OR])).toBe('Как в настройках Claude Code');
    const claude = pickLevels({ profile: 'opus' }, MODELS, PROFILES, [OR]);
    expect(claude).toEqual({ levels: ['low', 'medium', 'high', 'max'], noEffort: false, exact: false, own: 'xhigh', fallback: null });
    // nothing chosen for linking: the profile's level, as Claude Code runs it on Opus 4.6
    expect(pickEffort(null, claude, 'medium')).toBe('high');
    expect(pickEffort('low', claude, 'medium')).toBe('low');
    const ds = pickLevels({ profile: auto }, MODELS, PROFILES, [OR]);
    expect(ds).toEqual({ levels: ['low', 'high', 'max'], noEffort: false, exact: true, own: null, fallback: 'high' });
    expect(pickEffort('medium', ds, null)).toBe('high'); // a level it lacks: its default, not the nearest
    expect(pickEffort('max', ds, null)).toBe('max');
    expect(pickLevels({ profile: auto }, MODELS, PROFILES, [{ ...OR, models: [{ ...deepseek, levels: [], default_level: null }] }]).noEffort).toBe(true);
  });

  it('a choice keeps one of the pair: a profile clears the model, a model the profile; «Как в настройках Claude Code» clears both', async () => {
    patch.mockImplementation(async (u: SettingsUpdate) => resp(null, 'max', u));
    setLinkPick('p:opus');
    expect(patch).toHaveBeenLastCalledWith({ link_profile: 'opus' });
    await tick();
    expect(linkPick(getState().settings!)).toEqual({ profile: 'opus' });
    setLinkPick('m:claude-opus-4-6');
    expect(patch).toHaveBeenLastCalledWith({ link_model: 'claude-opus-4-6', link_profile: null });
    await tick();
    setChatPick(`p:${auto}`);
    expect(patch).toHaveBeenLastCalledWith({ chat_profile: auto });
    await tick();
    expect(chatPick(getState().settings!)).toEqual({ profile: auto });
    const calls = patch.mock.calls.length;
    setChatPick('');
    expect(patch).toHaveBeenCalledTimes(calls + 1);
    expect(patch).toHaveBeenLastCalledWith({ chat_profile: null });
  });

  it('a server from before T-211: clearing a field it does not have sends nothing for it', async () => {
    const { link_profile: _l, chat_model: _c, chat_profile: _p, ...older } = resp(null).settings;
    get.mockResolvedValueOnce({ ...resp(null), settings: older as BoardSettings });
    await loadSettings();
    patch.mockResolvedValueOnce(resp(null, 'max', { link_model: 'opus' }));
    setLinkModel('opus');
    expect(patch).toHaveBeenLastCalledWith({ link_model: 'opus' });
  });

  it('T-283: Codex and Antigravity profile picks clear model/provider and report accurate failure toasts', async () => {
    const full = resp(null, 'max', {
      codex_model: 'gpt-5',
      codex_profile: null,
      codex_provider: null,
      link_codex_model: null,
      link_codex_profile: null,
      agy_model: 'gemini-4-neon',
      agy_profile: null,
      agy_effort: null,
      agy_provider: null,
      link_agy_model: null,
      link_agy_profile: null,
      link_agy_effort: null,
    });
    get.mockResolvedValueOnce(full);
    await loadSettings();
    patch.mockImplementation(async (u: SettingsUpdate) => ({ ...full, settings: { ...full.settings, ...u } }));

    setCodexModel('p:c0001111');
    expect(patch).toHaveBeenLastCalledWith({ codex_profile: 'c0001111', codex_model: null });
    await tick();

    setAgyModel('p:a0002222');
    expect(patch).toHaveBeenLastCalledWith({ agy_profile: 'a0002222', agy_model: null });
    await tick();

    setAgyModel('fbafe487 deepseek-v4.1-flash:1017');
    expect(patch).toHaveBeenLastCalledWith({ agy_model: 'deepseek-v4.1-flash:1017', agy_provider: 'fbafe487', agy_profile: null });
    await tick();

    setAgyModel('p:a0002222');
    expect(patch).toHaveBeenLastCalledWith({ agy_profile: 'a0002222', agy_model: null, agy_provider: null });
    await tick();

    setLinkCodexModel('p:c0001111');
    expect(patch).toHaveBeenLastCalledWith({ link_codex_profile: 'c0001111' });
    await tick();

    setLinkAgyModel('p:a0002222');
    expect(patch).toHaveBeenLastCalledWith({ link_agy_profile: 'a0002222' });
    await tick();

    patch.mockRejectedValueOnce(new ApiError(400, 'нет модели'));
    setAgyModel('gemini-9');
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Модель Antigravity не сохранена: нет модели');

    patch.mockRejectedValueOnce(new ApiError(500, 'EACCES'));
    setAgyEffort('high');
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Глубина размышлений Antigravity не сохранена: EACCES');

    patch.mockRejectedValueOnce(new ApiError(500, 'EACCES'));
    setLinkAgyEffort('low');
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Глубина Antigravity для названий и связей не сохранена: EACCES');
  });

  it('T-312: setIdleSleep and setIdleSleepMinutes patch settings, detect old server, and surface failure toasts', async () => {
    const full = resp(null, 'max', { idle_sleep: true, idle_sleep_minutes: 240 });
    get.mockResolvedValueOnce(full);
    await loadSettings();
    expect(noIdleSleep(full)).toBe(false);
    const { idle_sleep: _is, idle_sleep_minutes: _im, ...older } = full.settings;
    expect(noIdleSleep({ ...full, settings: older as BoardSettings })).toBe(true);

    patch.mockImplementation(async (u: SettingsUpdate) => ({ ...full, settings: { ...full.settings, ...u } }));
    setIdleSleep(false);
    expect(patch).toHaveBeenLastCalledWith({ idle_sleep: false });
    await tick();
    expect(getState().settings?.settings.idle_sleep).toBe(false);

    setIdleSleepMinutes(120);
    expect(patch).toHaveBeenLastCalledWith({ idle_sleep_minutes: 120 });
    await tick();
    expect(getState().settings?.settings.idle_sleep_minutes).toBe(120);

    patch.mockRejectedValueOnce(new ApiError(400, 'плохое число'));
    setIdleSleepMinutes(60);
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Сон при простое не сохранён: плохое число');
  });

  it('T-351: toggleBuiltinSkill and setDisabledSkills patch disabled_skills, detect old server, and surface failure toasts', async () => {
    const full = resp(null, 'max', { disabled_skills: [] });
    get.mockResolvedValueOnce(full);
    await loadSettings();
    expect(noDisabledSkills(full)).toBe(false);
    const { disabled_skills: _ds, ...older } = full.settings;
    expect(noDisabledSkills({ ...full, settings: older as BoardSettings })).toBe(true);

    patch.mockImplementation(async (u: SettingsUpdate) => ({ ...full, settings: { ...full.settings, ...u } }));
    toggleBuiltinSkill('qed-visual', false);
    expect(patch).toHaveBeenLastCalledWith({ disabled_skills: ['qed-visual'] });
    await tick();
    expect(getState().settings?.settings.disabled_skills).toEqual(['qed-visual']);

    toggleBuiltinSkill('qed-notify', false);
    expect(patch).toHaveBeenLastCalledWith({ disabled_skills: ['qed-visual', 'qed-notify'] });
    await tick();
    expect(getState().settings?.settings.disabled_skills).toEqual(['qed-visual', 'qed-notify']);

    toggleBuiltinSkill('qed-visual', true);
    expect(patch).toHaveBeenLastCalledWith({ disabled_skills: ['qed-notify'] });
    await tick();
    expect(getState().settings?.settings.disabled_skills).toEqual(['qed-notify']);

    setDisabledSkills([]);
    expect(patch).toHaveBeenLastCalledWith({ disabled_skills: [] });
    await tick();
    expect(getState().settings?.settings.disabled_skills).toEqual([]);

    patch.mockRejectedValueOnce(new ApiError(400, 'базовый навык нельзя выключить'));
    toggleBuiltinSkill('qed-visual', false);
    await tick();
    expect(getState().toasts.at(-1)?.message).toBe('Настройки встроенных навыков не сохранены: базовый навык нельзя выключить');
  });

  it('T-364: limits visibility/pinning helpers detect old server, preserve absent keys, reset cleanly and apply live WS sync', async () => {
    const full = resp(null, 'max', {
      limits_hidden_agents: [],
      limits_hidden_windows: { antigravity: ['seven_day:Gemini 4 Argon'] },
      limits_header_windows: {},
    });
    get.mockResolvedValueOnce(full);
    await loadSettings();
    expect(noLimitsVisibility(full)).toBe(false);
    expect(noLimitsVisibility(resp(null))).toBe(true);

    patch.mockImplementation(async (u: SettingsUpdate) => {
      const cur = getState().settings ?? full;
      return { ...cur, settings: { ...cur.settings, ...u } };
    });

    // Hiding Claude does not erase Antigravity's per-window settings
    toggleLimitsAgent('claude', false);
    expect(patch).toHaveBeenLastCalledWith({ limits_hidden_agents: ['claude'] });
    await tick();
    expect(getState().settings?.settings.limits_hidden_agents).toEqual(['claude']);
    expect(getState().settings?.settings.limits_hidden_windows).toEqual({ antigravity: ['seven_day:Gemini 4 Argon'] });

    // Toggling another Antigravity window preserves the temporarily absent Gemini 4 Argon key
    toggleLimitsWindow('antigravity', 'five_hour:Claude и GPT', false);
    expect(patch).toHaveBeenLastCalledWith({
      limits_hidden_windows: { antigravity: ['seven_day:Gemini 4 Argon', 'five_hour:Claude и GPT'] },
    });
    await tick();

    // Pinning Gemini windows in header
    toggleLimitsHeaderWindow('antigravity', 'five_hour:Gemini', true);
    expect(patch).toHaveBeenLastCalledWith({ limits_header_windows: { antigravity: ['five_hour:Gemini'] } });
    await tick();

    // Reset clears all three maps in one PATCH
    resetLimitsVisibility();
    expect(patch).toHaveBeenLastCalledWith({
      limits_hidden_agents: [],
      limits_hidden_windows: {},
      limits_header_windows: {},
    });
    await tick();

    // Live WebSocket settings sync updates store when idle
    const pushed = resp(null, 'max', {
      limits_hidden_agents: ['codex'],
      limits_hidden_windows: {},
      limits_header_windows: { antigravity: ['seven_day:Gemini'] },
    });
    applyServerSettings(pushed);
    expect(getState().settings?.settings.limits_hidden_agents).toEqual(['codex']);
    expect(getState().settings?.settings.limits_header_windows).toEqual({ antigravity: ['seven_day:Gemini'] });

    // Refused save rolls back and shows limits visibility toast
    patch.mockRejectedValueOnce(new ApiError(403, 'нужно право Настройки'));
    toggleLimitsAgent('claude', false);
    await tick();
    expect(getState().settings?.settings.limits_hidden_agents).toEqual(['codex']);
    expect(getState().toasts.at(-1)?.message).toBe('Настройка отображения лимитов не сохранена: нужно право Настройки');
  });

  it('T-373: choose({ board_subagents }) patches setting and surfaces dedicated failure toast', async () => {
    const full = resp(null, 'max', { board_subagents: true });
    get.mockResolvedValueOnce(full);
    await loadSettings();

    patch.mockImplementation(async (u: SettingsUpdate) => {
      const cur = getState().settings ?? full;
      return { ...cur, settings: { ...cur.settings, ...u } };
    });

    choose({ board_subagents: false });
    expect(patch).toHaveBeenLastCalledWith({ board_subagents: false });
    await tick();
    expect(getState().settings?.settings.board_subagents).toBe(false);

    patch.mockRejectedValueOnce(new ApiError(403, 'нужно право Настройки'));
    choose({ board_subagents: true });
    await tick();
    expect(getState().settings?.settings.board_subagents).toBe(false);
    expect(getState().toasts.at(-1)?.message).toBe('Приоритет субагентов доски не сохранён: нужно право Настройки');
  });

  it('T-391: choose({ subagent_delivery }) patches events/wait delivery mode and surfaces dedicated failure toast', async () => {
    const full = resp(null, 'max', { board_subagents: true, subagent_delivery: 'events' });
    get.mockResolvedValueOnce(full);
    await loadSettings();

    patch.mockImplementation(async (u: SettingsUpdate) => {
      const cur = getState().settings ?? full;
      return { ...cur, settings: { ...cur.settings, ...u } };
    });

    choose({ subagent_delivery: 'wait' });
    expect(patch).toHaveBeenLastCalledWith({ subagent_delivery: 'wait' });
    await tick();
    expect(getState().settings?.settings.subagent_delivery).toBe('wait');

    patch.mockRejectedValueOnce(new ApiError(403, 'нужно право Настройки'));
    choose({ subagent_delivery: 'events' });
    await tick();
    expect(getState().settings?.settings.subagent_delivery).toBe('wait');
    expect(getState().toasts.at(-1)?.message).toBe('Режим ожидания субагентов не сохранён: нужно право Настройки');
  });

  it('T-406: patches long_paste_file, threshold and mode, detects old server, and renders LongPasteRow', async () => {
    const full = resp(null, 'max', { long_paste_file: true, long_paste_threshold: 1024, long_paste_mode: 'file' });
    get.mockResolvedValueOnce(full);
    await loadSettings();

    const { long_paste_file: _f, long_paste_threshold: _t, long_paste_mode: _m, ...older } = full.settings;
    expect(noLongPaste(full)).toBe(false);
    expect(noLongPaste({ ...full, settings: older as BoardSettings })).toBe(true);

    patch.mockImplementation(async (u: SettingsUpdate) => {
      const cur = getState().settings ?? full;
      return { ...cur, settings: { ...cur.settings, ...u } };
    });

    setLongPasteThreshold(2048);
    expect(patch).toHaveBeenLastCalledWith({ long_paste_threshold: 2048 });
    await tick();
    expect(getState().settings?.settings.long_paste_threshold).toBe(2048);

    setLongPasteMode('inline');
    expect(patch).toHaveBeenLastCalledWith({ long_paste_mode: 'inline' });
    await tick();
    expect(getState().settings?.settings.long_paste_mode).toBe('inline');

    setLongPasteFile(false);
    expect(patch).toHaveBeenLastCalledWith({ long_paste_file: false });
    await tick();
    expect(getState().settings?.settings.long_paste_file).toBe(false);

    patch.mockRejectedValueOnce(new ApiError(400, 'порог вне диапазона'));
    setLongPasteThreshold(50);
    await tick();
    expect(getState().settings?.settings.long_paste_threshold).toBe(2048);
    expect(getState().toasts.at(-1)?.message).toBe('Настройка длинной вставки не сохранена: порог вне диапазона');

    // SSR markup: enabled reveals threshold + mode controls; disabled hides them
    const noop = () => {};
    const htmlOn = renderToStaticMarkup(
      createElement(LongPasteRow, {
        on: true,
        threshold: 1024,
        mode: 'file',
        problem: null,
        thresholdProblem: null,
        modeProblem: null,
        onToggle: noop,
        onThreshold: noop,
        onMode: noop,
      }),
    );
    expect(htmlOn).toContain('Длинная вставка файлом');
    expect(htmlOn).toContain('Порог длины');
    expect(htmlOn).toContain('Отправлять агенту');
    expect(htmlOn).toContain('Файлом');
    expect(htmlOn).toContain('Текстом');

    const htmlOff = renderToStaticMarkup(
      createElement(LongPasteRow, {
        on: false,
        threshold: 1024,
        mode: 'file',
        problem: null,
        thresholdProblem: null,
        modeProblem: null,
        onToggle: noop,
        onThreshold: noop,
        onMode: noop,
      }),
    );
    expect(htmlOff).toContain('Длинная вставка файлом');
    expect(htmlOff).not.toContain('Порог длины');
    expect(htmlOff).not.toContain('Отправлять агенту');
  });

  it('T-409: setSubagentMaxPerParent patches setting, detects old server and surfaces dedicated failure toast', async () => {
    const full = resp(null, 'max', { board_subagents: true, subagent_delivery: 'events', subagent_max_per_parent: 6 });
    get.mockResolvedValueOnce(full);
    await loadSettings();

    const { subagent_max_per_parent: _m, ...older } = full.settings;
    expect(noSubagentMaxPerParent(full)).toBe(false);
    expect(noSubagentMaxPerParent({ ...full, settings: older as BoardSettings })).toBe(true);

    patch.mockImplementation(async (u: SettingsUpdate) => {
      const cur = getState().settings ?? full;
      return { ...cur, settings: { ...cur.settings, ...u } };
    });

    setSubagentMaxPerParent(10);
    expect(patch).toHaveBeenLastCalledWith({ subagent_max_per_parent: 10 });
    await tick();
    expect(getState().settings?.settings.subagent_max_per_parent).toBe(10);

    patch.mockRejectedValueOnce(new ApiError(400, 'лимит вне диапазона'));
    setSubagentMaxPerParent(99);
    await tick();
    expect(getState().settings?.settings.subagent_max_per_parent).toBe(10);
    expect(getState().toasts.at(-1)?.message).toBe('Лимит субагентов на чат не сохранён: лимит вне диапазона');
  });
});
