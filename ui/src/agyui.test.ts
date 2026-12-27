/**
 * The board's parts for Antigravity's models (T-251, ui/design/antigravity-models.md), rendered statically: the list as
 * families, the model menu of a session's chat, «Сессии» → «Antigravity», the Gemini card of «Второе мнение».
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AgyModel, AgyModelsResponse, BoardSettings, HelperInfo, SessionInfo, SettingsResponse } from '@shared/api';
import type { ChatActions, ChatModel } from './chat/types';
import { AgyRows } from './components/AgySettings';
import { HelperRows } from './components/Helpers';
import { AgyMenu, AgyModelPage, agyChipName } from './components/chat/AgyMenu';
import { LocalBubble } from './components/chat/Messages';
import { ChatEnvContext, type ChatEnv } from './components/chat/env';
import { agyChoice, agyEffortShown, agyFamiliesOfIds, agyLevels, agyModelGone, agyModelGroups, agyModelName, agyModelOf, agyModelsProblem } from './lib/agy';
import { AGY_OLD_SERVER } from './settings';
import { applyServer, getState, resetStore, setState } from './store';

const fam = (id: string, name: string, efforts: AgyModel['efforts'], default_effort?: AgyModel['default_effort'], group = 'Gemini'): AgyModel => ({ id, name, efforts, ...(default_effort ? { default_effort } : {}), group });
/** agy 1.5.14 of 22.11.2026 as the server gives it (`parseAgyModelList`), cut. */
const MODELS: AgyModel[] = [
  fam('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high'),
  fam('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high'], 'medium'),
  fam('gemini-3.8-flash', 'Gemini 3.8 Flash', ['low', 'medium', 'high'], 'high'),
  fam('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', []),
  fam('claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high'], 'low', 'Claude и GPT'),
  fam('gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', [], undefined, 'Claude и GPT'),
];
const LIST: AgyModelsResponse = { models: MODELS, default: { model: 'gemini-4-neon', effort: 'high' }, fetched_at: '2026-11-22T17:00:00Z' };

const BOARD: BoardSettings = {
  chat_effort: null,
  link_model: null,
  link_effort: null,
  link_profile: null,
  chat_model: null,
  chat_profile: null,
  limit_sleep: false,
  idle_sleep: true,
  idle_sleep_minutes: 240,
  draft_sync: false,
  chat_loose: false,
  claude_notify: true,
  long_paste_file: true,
  long_paste_threshold: 1024,
  long_paste_mode: 'file',
  answer_style: 'sut',
  chat_agent: 'antigravity',
  codex_model: null,
  codex_profile: null,
  codex_effort: null,
  codex_provider: null,
  link_agent: null,
  link_codex_model: null,
  link_codex_profile: null,
  link_codex_effort: null,
  agy_model: null,
  agy_profile: null,
  agy_effort: null,
  agy_provider: null,
  link_agy_model: null,
  link_agy_profile: null,
  link_agy_effort: null,
  task_agent: null,
  analysis_agent: null,
  project_chat_agent: null,
  loose_chat_agent: null,
  limits_dynamic: true,
  limits_agent: null,
  discord_presence: false,
  discord_app_id: null,
  discord_project_whitelist: [],
  discord_games_extra: [],
  discord_games_ignore: [],
};
const resp = (s: Partial<BoardSettings> = {}): SettingsResponse => ({ settings: { ...BOARD, ...s }, inherited_effort: null, link_inherited: { model: 'opus', effort: 'medium' } });

const html = (el: ReactElement) => renderToStaticMarkup(el);
const words = (h: string) =>
  h
    .split(/<[^>]+>/)
    .map((s) => s.trim())
    .filter(Boolean);
const noop = () => {};

const session = (s: Partial<SessionInfo> = {}): SessionInfo => ({ session_id: 's1', task: null, state: 'waiting', started: '2026-11-22T17:00:00Z', updated: '2026-11-22T17:00:00Z', agent: 'antigravity', ...s }) as SessionInfo;
const chat = (s: Partial<SessionInfo> = {}, m: Partial<ChatModel> = {}): ChatModel => ({
  session: session(s),
  items: [],
  local: [],
  agents: [],
  more: false,
  loadingOlder: false,
  journal: 'ready' as ChatModel['journal'],
  agentChats: {},
  canSend: true,
  stopping: false,
  ...m,
});
const env = (el: ReactElement) => createElement(ChatEnvContext.Provider, { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, agent: 'antigravity' } satisfies ChatEnv }, el);

describe('lib/agy: families and levels', () => {
  it('a family by its id or a whole id of agy; names by agy’s words', () => {
    expect(agyModelOf('gemini-4-neon-xhigh', MODELS)?.id).toBe('gemini-4-neon');
    expect(agyModelOf('gemini-3.8-flash-xhigh', MODELS)).toBeUndefined();
    expect(agyModelName('gemini-4-neon-high', MODELS)).toBe('Gemini 4 Neon');
    expect(agyModelName(null, MODELS)).toBe('Как решит Antigravity');
    expect(agyChoice('gemini-4-carbon-low', null, MODELS)).toEqual({ model: 'gemini-4-carbon', effort: 'low' });
    expect(agyChoice('gemini-4-carbon-low', 'high', MODELS)).toEqual({ model: 'gemini-4-carbon', effort: 'high' });
  });

  it('the levels: the family’s own; nothing chosen — agy’s default family; a level it lacks — the deepest below', () => {
    expect(agyLevels('gemini-3.8-flash', MODELS)).toEqual({ levels: ['low', 'medium', 'high'], noEffort: false, fallback: 'high' });
    expect(agyLevels(null, MODELS, LIST.default).levels).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(agyLevels('gpt-oss-120b-medium', MODELS).noEffort).toBe(true);
    expect(agyEffortShown('xhigh', agyLevels('gemini-3.8-flash', MODELS))).toBe('high');
    expect(agyEffortShown('max', agyLevels('gemini-4-neon', MODELS))).toBe('xhigh');
  });

  it('the groups of the select by agy’s quota; the problems in words', () => {
    expect(agyModelGroups(MODELS).map((g) => [g.label, g.options.length])).toEqual([
      ['Gemini', 4],
      ['Claude и GPT', 2],
    ]);
    expect(agyModelGroups(MODELS.slice(0, 2))[0].label).toBeNull();
    expect(agyModelsProblem({ models: [], fetched_at: null, problem: 'no-login' })).toMatch(/^Antigravity не вошёл → /);
    expect(agyModelsProblem({ ...LIST, problem: 'timeout' })).toBeNull();
    expect(agyModelGone('gemini-9', MODELS)).toBe('Этой модели нет в списке Antigravity → выбери другую.');
    expect(agyModelGone('gemini-4-neon-low', MODELS)).toBeNull();
  });

  it('families out of the ids alone (the second opinion before the list is read)', () => {
    expect(agyFamiliesOfIds(['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-pro-orchestrator', 'gpt-oss-120b-medium'])).toEqual([
      { id: 'gemini-4-neon', name: 'gemini-4-neon', efforts: ['low', 'high'], default_effort: 'high', group: 'Gemini' },
      { id: 'gemini-pro-orchestrator', name: 'gemini-pro-orchestrator', efforts: [], group: 'Gemini' },
      { id: 'gpt-oss-120b-medium', name: 'gpt-oss-120b-medium', efforts: [], group: 'Claude и GPT' },
    ]);
  });
});

describe('the chat of a session on Antigravity', () => {
  beforeEach(() => {
    resetStore();
    setState({ agyModels: LIST });
  });

  it('the menu: the family and the level by agy’s names, its compaction, the rewind; no profiles of Claude Code', () => {
    const h = html(env(createElement(AgyMenu, { model: chat({ agy_model: 'gemini-3.8-flash', agy_effort: 'low' }), onClose: noop, onRewind: noop })));
    expect(words(h)).toEqual([
      'Модель',
      'Gemini 3.8 Flash',
      'Глубина размышлений',
      'низкая',
      'Сжать разговор',
      'Antigravity перескажет его коротко и продолжит с пересказа',
      'Откатить разговор',
      'Выбрать сообщение — оно и всё после него уйдут; Esc Esc в пустом поле',
    ]);
    expect(h).not.toContain('Claude Code');
  });

  it('nothing chosen: the family the conversation reports and its level', () => {
    const h = html(env(createElement(AgyMenu, { model: chat({}, { model: 'gemini-4-neon-xhigh' }), onClose: noop, onRewind: null })));
    expect(words(h).slice(0, 4)).toEqual(['Модель', 'Gemini 4 Neon', 'Глубина размышлений', 'как у модели · очень высокая']);
    // a family without levels: the row says so and is off
    const g = html(env(createElement(AgyMenu, { model: chat({ agy_model: 'gemini-pro-orchestrator-neon' }), onClose: noop, onRewind: null })));
    expect(words(g).slice(0, 4)).toEqual(['Модель', 'Orchestrator (Neon)', 'Глубина размышлений', 'у этой модели её нет']);
    expect(g).toMatch(/<button type="button" role="menuitem" class="item" disabled="">/);
  });

  it('the chip: the chosen family, else the conversation’s, else nothing', () => {
    expect(agyChipName(chat({ agy_model: 'gemini-4-carbon' }, { model: 'gemini-4-neon-high' }), MODELS)).toBe('Gemini 4 Carbon');
    expect(agyChipName(chat({}, { model: 'gemini-4-neon-high' }), MODELS)).toBe('Gemini 4 Neon');
    expect(agyChipName(chat(), MODELS)).toBe('');
  });

  it('«Модель ›»: «Как решит Antigravity» with agy’s default, a group per quota group, the current checked', () => {
    const h = html(createElement(AgyModelPage, { model: chat({ agy_model: 'gemini-4-carbon' }), list: LIST, listError: null, onBack: noop, onClose: noop, onPick: noop }));
    expect(words(h)).toEqual(['Модель', 'Как решит Antigravity', 'Gemini 4 Neon · высокая', 'Gemini', 'Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 3.8 Flash', 'Orchestrator (Neon)', 'Claude и GPT', 'Claude Opus 5.5', 'GPT-OSS 120B (Medium)']);
    expect(h).toMatch(/class="item cm-pick current"[^>]*><span class="main"><span>Gemini 4 Carbon</);
    // gone from the list: by its id, current; no list — agy’s reason
    const gone = html(createElement(AgyModelPage, { model: chat({ agy_model: 'gemini-9' }), list: LIST, listError: null, onBack: noop, onClose: noop, onPick: noop }));
    expect(words(gone)).toContain('нет в списке Antigravity');
    const none = html(createElement(AgyModelPage, { model: chat(), list: { models: [], fetched_at: null, problem: 'no-agy' }, listError: null, onBack: noop, onClose: noop, onPick: noop }));
    expect(none).toContain('Antigravity не найден → установи Antigravity CLI (agy), и список моделей появится');
  });
});

describe('settings: «Сессии» → «Antigravity»', () => {
  it('nothing chosen: «Как решит Antigravity», no hint (T-300), the slider of the default family without a knob', () => {
    const h = html(createElement(AgyRows, { settings: resp(), problem: null, models: LIST, modelsError: null, onModel: noop, onEffort: noop }));
    expect(h).toContain('aria-label="Модель Antigravity"');
    expect(h).not.toContain('set-hint');
    expect(h).toContain('aria-label="Глубина размышлений Antigravity"');
    expect(words(h)).toEqual(expect.arrayContaining(['низкая', 'средняя', 'высокая', 'очень высокая']));
  });

  it('a family and a level it lacks: the level a turn takes and why; a family without levels leaves the reason alone', () => {
    const h = html(createElement(AgyRows, { settings: resp({ agy_model: 'gemini-3.8-flash', agy_effort: 'xhigh' }), problem: null, models: LIST, modelsError: null, onModel: noop, onEffort: noop }));
    expect(h).toContain('Нет «очень высокая» — будет «высокая»');
    expect(words(h)).not.toContain('очень высокая');
    const g = html(createElement(AgyRows, { settings: resp({ agy_model: 'gpt-oss-120b-medium' }), problem: null, models: LIST, modelsError: null, onModel: noop, onEffort: noop }));
    expect(g).toContain('У модели нет глубины');
    expect(g).not.toContain('step-slider');
  });

  it('an old server — one line, the controls off; no list — agy’s reason', () => {
    const old = resp();
    delete (old.settings as Partial<BoardSettings>).agy_model;
    const o = html(createElement(AgyRows, { settings: old, problem: null, models: null, modelsError: null, onModel: noop, onEffort: noop }));
    expect(o).toContain(`<span class="set-err">${AGY_OLD_SERVER}</span>`);
    const n = html(createElement(AgyRows, { settings: resp(), problem: null, models: { models: [], fetched_at: null, problem: 'no-login' }, modelsError: null, onModel: noop, onEffort: noop }));
    expect(n).toContain('Antigravity не вошёл → набери в терминале agy и войди в Google, и список моделей появится');
  });
});

describe('«Ревью»: the Antigravity row has its level (T-251, T-395)', () => {
  const info = (over: Partial<HelperInfo> = {}): HelperInfo => ({ id: 'antigravity', state: 'ready', enabled: true, version: '1.5.14', plan: '', account: '', checked_at: null, models: ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-low'], model: null, effort: null, ...over });

  it('the families by agy’s names, the level of the chosen one; nothing chosen — no hint (T-300)', () => {
    const h = html(createElement(HelperRows, { helpers: [info()], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop, agyModels: MODELS, agyDefault: LIST.default }));
    expect(h).toContain('<option value="" selected="">Самая сильная</option>');
    expect(h).toMatch(/<optgroup label="Gemini"><option value="gemini-4-neon">Gemini 4 Neon<\/option>/);
    expect(h).toContain('aria-label="Глубина размышлений Antigravity для ревью"');
    expect(h).not.toContain('Не выбрана');
  });

  it('an older choice — a whole id — shows as its family and level; a level the family lacks — the one it takes', () => {
    const h = html(createElement(HelperRows, { helpers: [info({ model: 'gemini-4-carbon-low' })], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop, agyModels: MODELS }));
    expect(h).toMatch(/<option value="gemini-4-carbon" selected="">Gemini 4 Carbon<\/option>/);
    expect(h).not.toContain('Не выбрана');
    const lacking = html(createElement(HelperRows, { helpers: [info({ model: 'gemini-3.8-flash', effort: 'xhigh' })], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop, agyModels: MODELS }));
    expect(lacking).toContain('Нет «очень высокая» — будет «высокая»');
  });

  it('only a successful model list can hide the helper slider for a family without levels', () => {
    const model = 'gpt-oss-120b-medium';
    const props = { helpers: [info({ model, models: [model] })], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop };
    const known = html(createElement(HelperRows, { ...props, agyModels: MODELS }));
    expect(known).toContain('У модели нет глубины');
    expect(known).not.toContain('step-slider');
    for (const pending of [props, { ...props, agyModels: MODELS, modelErrors: { antigravity: true } }]) {
      const shown = html(createElement(HelperRows, pending));
      expect(shown).not.toContain('У модели нет глубины');
      expect(shown).toContain('step-slider');
    }
  });

  it('before the list is read: the families out of the ids; an older server (no effort) — the model only', () => {
    const h = html(createElement(HelperRows, { helpers: [info()], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop }));
    expect(h).toContain('<option value="gemini-4-neon">gemini-4-neon</option>');
    const old = info();
    delete old.effort;
    expect(html(createElement(HelperRows, { helpers: [old], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop }))).not.toContain('Глубина размышлений Antigravity');
  });

  it('T-283 / T-395: Antigravity row exposes model and effort even when default toggle is off', () => {
    const off = info({ state: 'off', enabled: false, models: undefined });
    const h = html(createElement(HelperRows, { helpers: [off], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop, agyModels: MODELS, agyDefault: LIST.default }));
    expect(h).toContain('aria-label="Модель Antigravity для ревью"');
    expect(h).toContain('aria-label="Глубина размышлений Antigravity для ревью"');
  });
});

describe('Antigravity profiles in settings and chat menu (T-283)', () => {
  const PROFILES = [
    { id: 'aa112233', name: 'Neon Архитектор', agent: 'antigravity' as const, model: 'gemini-4-neon', level: 'low' as const, prompt: 'Пиши кратко.' },
    { id: 'cc334455', name: 'Claude Профиль', model: 'opus', prompt: '' },
  ];

  it('AgyModelPage and agyChipName show only Antigravity profiles and mark active profile', () => {
    expect(agyChipName(chat({ profile: 'aa112233', agy_model: 'gemini-4-neon' }), MODELS, PROFILES)).toBe('Neon Архитектор');
    const h = html(createElement(AgyModelPage, { model: chat({ profile: 'aa112233', agy_model: 'gemini-4-neon' }), list: LIST, listError: null, profiles: PROFILES, onBack: noop, onClose: noop, onPick: noop }));
    expect(h).toContain('Neon Архитектор');
    expect(h).not.toContain('Claude Профиль');
    expect(h).toMatch(/class="item cm-pick current"[^>]*><span class="main"><span>Neon Архитектор</);
  });

  it('AgyRows lists Antigravity profiles and uses profile level for effort slider', () => {
    const h = html(createElement(AgyRows, { settings: resp({ agy_profile: 'aa112233' }), problem: null, models: LIST, modelsError: null, profiles: PROFILES, onModel: noop, onEffort: noop }));
    expect(h).toContain('<option value="p:aa112233" selected="">Neon Архитектор</option>');
    expect(h).not.toContain('Claude Профиль');
    expect(h).toMatch(/aria-valuetext="низкая"/);
  });
});

describe('QED providers in Antigravity UI (T-303)', () => {
  const OLLAMA_MODEL: AgyModel = {
    id: 'deepseek-v4.1-flash:1017',
    name: 'DeepSeek V4.1 Flash',
    efforts: ['low', 'high', 'max'],
    default_effort: 'max',
    provider: 'fbafe487',
    provider_name: 'Ollama',
  };
  const WITH_PROV: AgyModelsResponse = { ...LIST, models: [...MODELS, OLLAMA_MODEL] };

  it('AgyModelPage shows QED provider groups enabled even on a begun chat and agyChipName resolves provider model', () => {
    const begun = chat(
      { agy_model: 'gemini-4-neon' },
      { items: [{ id: '1', kind: 'user', text: 'привет', at: '2026-12-02T10:00:00Z' }] as ChatModel['items'] },
    );
    const h = html(createElement(AgyModelPage, { model: begun, list: WITH_PROV, listError: null, onBack: noop, onClose: noop, onPick: noop }));
    expect(h).toContain('Ollama');
    expect(h).toContain('DeepSeek V4.1 Flash');
    expect(h).not.toContain('в новом разговоре');
    expect(h).not.toMatch(/disabled=""[^>]*><span class="main"><span>DeepSeek V4\.1 Flash/);

    expect(agyChipName(chat({ agy_model: OLLAMA_MODEL.id, agy_provider: 'fbafe487' }, { model: 'gemini-4-neon-high' }), WITH_PROV.models)).toBe('DeepSeek V4.1 Flash');
    expect(agyModelGone(OLLAMA_MODEL.id, MODELS, 'fbafe487')).toBe('Этой модели провайдера нет среди доступных Antigravity → выбери другую.');
    expect(agyModelsProblem({ models: [OLLAMA_MODEL], fetched_at: null, problem: 'no-login' })).toMatch(/^Antigravity не вошёл/);
  });

  it('AgyRows lists QED providers; HelperRows (second opinion) excludes them', () => {
    const rows = html(
      createElement(AgyRows, {
        settings: resp({ agy_model: OLLAMA_MODEL.id, agy_provider: 'fbafe487', agy_effort: 'max' }),
        problem: null,
        models: WITH_PROV,
        modelsError: null,
        onModel: noop,
        onEffort: noop,
      }),
    );
    expect(rows).toContain('label="Ollama"');
    expect(rows).toContain(`value="fbafe487 ${OLLAMA_MODEL.id}" selected=""`);
    expect(rows).toContain('DeepSeek V4.1 Flash · Ollama');

    const helperInfo: HelperInfo = { id: 'antigravity', state: 'ready', enabled: true, version: '1.5.20', plan: '', account: '', checked_at: null, models: ['gemini-4-neon-high'], model: null, effort: null };
    const helperHtml = html(createElement(HelperRows, { helpers: [helperInfo], limits: null, now: 0, onToggle: noop, onAction: noop, onModel: noop, onEffort: noop, agyModels: WITH_PROV.models, agyDefault: LIST.default }));
    expect(helperHtml).not.toContain('Ollama');
    expect(helperHtml).not.toContain('DeepSeek V4.1 Flash');
  });
});

describe('T-363: live WS agy-models updates and unavailable-model refusal UI', () => {
  beforeEach(() => resetStore());

  it('applyServer updates agyModels and clears agyModelsError on WS agy-models push', () => {
    setState({ agyModelsError: 'не удалось загрузить' });
    applyServer({ type: 'agy-models', agy_models: LIST });
    expect(getState().agyModels).toEqual(LIST);
    expect(getState().agyModelsError).toBeNull();
  });

  it('LocalBubble shows «Выбрать другую модель» only for agy-model-unavailable on Antigravity; AgyMenu opens on model page', () => {
    const failedMsg = {
      id: 'local-1',
      text: 'проверь билд',
      at: '2026-12-23T13:30:00Z',
      failed: 'модель Gemini 4 Neon сейчас недоступна в этой сессии Antigravity — запрос не отправлен',
      failedCode: 'agy-model-unavailable',
    };
    const agyEnv = (el: ReactElement) =>
      createElement(ChatEnvContext.Provider, { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, openModelPicker: noop, agent: 'antigravity' } satisfies ChatEnv }, el);
    const unavailableHtml = html(agyEnv(createElement(LocalBubble, { msg: failedMsg })));
    expect(unavailableHtml).toContain('проверь билд');
    expect(unavailableHtml).toContain('Повторить');
    expect(unavailableHtml).toContain('Выбрать другую модель');
    expect(unavailableHtml).toContain('Убрать');

    const genericHtml = html(agyEnv(createElement(LocalBubble, { msg: { ...failedMsg, failedCode: undefined } })));
    expect(genericHtml).toContain('Повторить');
    expect(genericHtml).not.toContain('Выбрать другую модель');

    const claudeEnv = (el: ReactElement) =>
      createElement(ChatEnvContext.Provider, { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, openModelPicker: noop, agent: 'claude' } satisfies ChatEnv }, el);
    const claudeHtml = html(claudeEnv(createElement(LocalBubble, { msg: failedMsg })));
    expect(claudeHtml).not.toContain('Выбрать другую модель');

    setState({ agyModels: LIST });
    const modelPageHtml = html(agyEnv(createElement(AgyMenu, { model: chat({ agy_model: 'gemini-4-neon' }), initialPage: 'model', onClose: noop, onRewind: null })));
    expect(modelPageHtml).toContain('Как решит Antigravity');
    expect(modelPageHtml).toContain('Gemini 4 Neon');
  });
});
