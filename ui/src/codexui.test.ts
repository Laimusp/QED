/**
 * The board's parts for sessions on Codex (T-229, ui/design/codex.md), rendered statically: «Основной агент» and the
 * «Codex» list of the settings, the theme «Сессии» with its lists, the model menu of a Codex session's chat, the words
 * that name the session's agent, the rewind with Codex's own edits brought back (T-233), the keys under the terminal.
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { AGENT_CAPS, type AgentKind, type AgyModelsResponse, type BoardSettings, type ChatItem, type CodexModelsResponse, type HelperInfo, type ModelsResponse, type SessionInfo, type SettingsResponse } from '@shared/api';
import type { ChatActions, ChatModel } from './chat/types';
import { AgentRow, CodexRows, LinkAgentRows, SETTINGS_THEMES, agentOrder } from './components/Settings';
import { HelperRows, helperOrder } from './components/Helpers';
import { CodexMenu, CodexModelPage, codexChipName } from './components/chat/CodexMenu';
import { codexModelGroups, parseCodexPick } from './lib/codex';
import { ChatEnvContext, type ChatEnv } from './components/chat/env';
import { WorkingLine } from './components/chat/Messages';
import { ChatView } from './components/chat/ChatView';
import { RewindMenu } from './components/chat/RewindMenu';
import { TerminalAskBar } from './components/chat/TerminalAskBar';
import { rewindErrorToast, rewindSuccessToasts } from './chat/actions';
import { keysFor } from './components/TerminalKeys';
import { OLD_SERVER } from './settings';
import { resetStore, setState } from './store';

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
  answer_style: 'sut',
  chat_agent: 'codex',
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
const CODEX: CodexModelsResponse = {
  fetched_at: '2026-11-18T09:00:00Z',
  models: [
    { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: '', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium', is_default: true },
    { value: 'gpt-6-mini', name: 'GPT-6-Mini', description: '', efforts: ['minimal', 'low', 'medium'], default_effort: 'low', is_default: false },
  ],
};

/** A model of a QED provider in the list (T-231). */
const OR_MODEL: CodexModelsResponse['models'][number] = { value: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', description: '', efforts: ['max'], default_effort: 'max', is_default: false, provider: 'f7a238d9', provider_name: 'OpenRouter' };

const html = (el: ReactElement) => renderToStaticMarkup(el);
/** The words of the markup in order, one per piece of text. */
const words = (h: string) =>
  h
    .split(/<[^>]+>/)
    .map((s) => s.trim())
    .filter(Boolean);
const noop = () => {};

describe('settings: «Основной агент» and the list «Codex»', () => {
  it('the theme «Сессии»: the common rows untitled, then «Claude Code» and «Codex»', () => {
    const t = SETTINGS_THEMES.find((x) => x.id === 'claude');
    expect(t?.title).toBe('Сессии');
    // T-243, T-249: one list per agent — the main agent's is drawn first (`agentOrder`)
    expect(t?.sections.map((s) => s.title)).toEqual([undefined, 'Claude Code', 'Codex', 'Antigravity']);
  });

  it('the segment Claude Code · Codex · Antigravity, the chosen one checked; no hint (T-300)', () => {
    const h = html(createElement(AgentRow, { value: 'codex', problem: null, onChange: noop }));
    expect(words(h)).toEqual(['Основной агент', 'Claude Code', 'Codex', 'Antigravity']);
    expect(h).not.toContain('set-hint');
    expect(h).toMatch(/aria-checked="true" class="on"[^>]*>Codex</);
    expect(h).toMatch(/aria-checked="false" class=""[^>]*>Claude Code</);
  });

  it('a server from before Codex: one line instead of the hint, the segment off', () => {
    const h = html(createElement(AgentRow, { value: null, problem: OLD_SERVER, onChange: noop }));
    expect(h).toContain(`<span class="set-err">${OLD_SERVER}</span>`);
    expect((h.match(/disabled=""/g) ?? []).length).toBe(3);
  });

  it('nothing chosen: «Как решит Codex» selected, the slider over the default model’s levels without a knob', () => {
    const h = html(createElement(CodexRows, { settings: resp(), problem: null, models: CODEX, modelsError: null, onModel: noop, onEffort: noop }));
    const w = words(h);
    expect(w.slice(0, 4)).toEqual(['Модель', 'Как решит Codex', 'GPT-6-Astra', 'GPT-6-Mini']);
    expect(h).toMatch(/<option value="" selected="">Как решит Codex<\/option>/);
    expect(h).not.toContain('set-hint');
    expect(w.slice(-4)).toEqual(['низкая', 'средняя', 'высокая', 'очень высокая']);
    expect(h).toContain('step-slider unset');
    expect(h).toContain('aria-label="Модель Codex"');
  });

  it('a model and a level it has: both shown, no hint; a level it lacks — its own level and why', () => {
    const ok = html(createElement(CodexRows, { settings: resp({ codex_model: 'gpt-6-mini', codex_effort: 'medium' }), problem: null, models: CODEX, modelsError: null, onModel: noop, onEffort: noop }));
    expect(ok).toMatch(/<option value="gpt-6-mini" selected="">GPT-6-Mini<\/option>/);
    expect(words(ok).slice(-3)).toEqual(['минимальная', 'низкая', 'средняя']);
    expect(ok).toContain('<span class="on">средняя</span>');
    expect(ok).not.toContain('set-hint');
    const lacking = html(createElement(CodexRows, { settings: resp({ codex_model: 'gpt-6-mini', codex_effort: 'xhigh' }), problem: null, models: CODEX, modelsError: null, onModel: noop, onEffort: noop }));
    expect(words(lacking)).toContain('Нет «очень высокая» — будет «низкая»');
    expect(lacking).toContain('<span class="on">низкая</span>');
  });

  it('T-231: a provider’s model — its group in the select by «модель · провайдер», chosen by its key; the levels are its own', () => {
    const list: CodexModelsResponse = { ...CODEX, models: [...CODEX.models, OR_MODEL] };
    expect(codexModelGroups(list.models)).toEqual([
      { label: 'Codex', options: [{ key: 'gpt-6-astra', label: 'GPT-6-Astra' }, { key: 'gpt-6-mini', label: 'GPT-6-Mini' }] },
      { label: 'OpenRouter', options: [{ key: `f7a238d9 ${OR_MODEL.value}`, label: 'DeepSeek V4.1 Flash · OpenRouter' }] },
    ]);
    expect(parseCodexPick(`f7a238d9 ${OR_MODEL.value}`)).toEqual({ model: OR_MODEL.value, provider: 'f7a238d9' });
    expect(parseCodexPick('gpt-6-mini')).toEqual({ model: 'gpt-6-mini', provider: null });
    expect(parseCodexPick('')).toEqual({ model: null, provider: null });
    const h = html(createElement(CodexRows, { settings: resp({ codex_model: OR_MODEL.value, codex_provider: 'f7a238d9', codex_effort: 'max' }), problem: null, models: list, modelsError: null, onModel: noop, onEffort: noop }));
    expect(h).toMatch(/<option value="f7a238d9 deepseek\/deepseek-v4.1-flash-1017" selected="">DeepSeek V4.1 Flash · OpenRouter<\/option>/);
    expect(h).not.toContain('set-err');
    // the provider gone from the list (no key now): the line says so
    const gone = html(createElement(CodexRows, { settings: resp({ codex_model: OR_MODEL.value, codex_provider: 'f7a238d9' }), problem: null, models: CODEX, modelsError: null, onModel: noop, onEffort: noop }));
    expect(gone).toContain('Этой модели провайдера нет среди доступных Codex → выбери другую.');
  });

  it('no list: Codex’s reason as a line, the choice of «Как решит Codex» still open; an old server — one line, not an error box', () => {
    const none = html(createElement(CodexRows, { settings: resp(), problem: null, models: { models: [], fetched_at: null, problem: 'no-codex' }, modelsError: null, onModel: noop, onEffort: noop }));
    expect(none).toMatch(/<span class="set-err">Codex не найден → /);
    expect(none).not.toMatch(/<select[^>]*disabled/);
    const old = html(createElement(CodexRows, { settings: { ...resp(), settings: { ...BOARD, chat_agent: undefined } as unknown as BoardSettings }, problem: null, models: null, modelsError: 'Сервер старой версии не знает Codex → перезапусти QED.', onModel: noop, onEffort: noop }));
    expect(old).toContain(`<span class="set-err">${OLD_SERVER}</span>`);
    expect(old).toMatch(/<select[^>]*disabled/);
    expect(old).toContain('step-slider unset disabled');
  });
});

const session = (s: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    session_id: 's1',
    task: null,
    state: 'waiting',
    started: '2026-11-18T09:00:00Z',
    updated: '2026-11-18T09:00:00Z',
    agent: 'codex',
    ...s,
  }) as SessionInfo;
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
/** The chat's context with the agent of the session; the actions are never called by a static render. */
const env = (agent: ChatEnv['agent'], el: ReactElement) =>
  createElement(ChatEnvContext.Provider, { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, agent } }, el);

describe('the chat of a session on Codex', () => {
  beforeEach(() => {
    resetStore();
    setState({ codexModels: CODEX });
  });

  it('the menu: the model and the level by Codex’s names, its compaction; no profiles, no restart of Claude Code', () => {
    const h = html(env('codex', createElement(CodexMenu, { model: chat({ codex_model: 'gpt-6-mini', codex_effort: 'medium' }), onClose: noop, onRewind: noop })));
    expect(words(h)).toEqual([
      'Модель',
      'GPT-6-Mini',
      'Глубина размышлений',
      'средняя',
      'Сжать разговор',
      'Codex перескажет его коротко и продолжит с пересказа',
      'Откатить разговор',
      'Выбрать сообщение — оно и всё после него уйдут; Esc Esc в пустом поле',
    ]);
    expect(h).not.toContain('Claude');
  });

  it('nothing chosen: the model the thread runs on, the level — the model’s own', () => {
    const h = html(env('codex', createElement(CodexMenu, { model: chat({}, { model: 'gpt-6-astra' }), onClose: noop, onRewind: null })));
    expect(words(h).slice(0, 4)).toEqual(['Модель', 'GPT-6-Astra', 'Глубина размышлений', 'как у модели · средняя']);
  });

  it('the chip names the chosen model, else the thread’s, else nothing', () => {
    expect(codexChipName(chat({ codex_model: 'gpt-6-mini' }, { model: 'gpt-6-astra' }), CODEX.models)).toBe('GPT-6-Mini');
    expect(codexChipName(chat({}, { model: 'gpt-6-astra' }), CODEX.models)).toBe('GPT-6-Astra');
    expect(codexChipName(chat(), CODEX.models)).toBe('');
  });

  it('T-231: the models of QED providers — a group per provider after Codex’s own; another provider greyed out once the conversation has a word', () => {
    const list: CodexModelsResponse = { ...CODEX, models: [...CODEX.models, OR_MODEL] };
    const page = (m: ChatModel) => html(createElement(CodexModelPage, { model: m, list, listError: null, onBack: noop, onClose: noop, onPick: noop }));
    const blank = page(chat({ codex_model: 'gpt-6-mini' }));
    expect(words(blank)).toEqual(['Модель', 'Как решит Codex', 'GPT-6-Astra', 'GPT-6-Mini', 'OpenRouter', 'DeepSeek V4.1 Flash']);
    expect(blank).not.toContain('disabled');
    const said: ChatItem = { kind: 'user', id: 'u1', text: 'привет' } as unknown as ChatItem;
    const begun = page(chat({ codex_model: 'gpt-6-mini' }, { items: [said] }));
    expect(words(begun)).toContain('Модель другого провайдера — только в новом разговоре: Codex не меняет провайдера начатого. Открой новый чат или начни разговор заново.');
    expect(begun).toMatch(/disabled=""><span class="main"><span>DeepSeek V4.1 Flash<\/span><span class="sub">в новом разговоре<\/span>/);
    // on the provider: its own rows open, Codex's greyed out
    const onOr = page(chat({ codex_model: OR_MODEL.value, codex_provider: 'f7a238d9' }, { items: [said] }));
    expect(onOr).toMatch(/item cm-pick current"[^>]*><span class="main"><span>DeepSeek V4.1 Flash<\/span><\/span>/);
    expect(onOr).toMatch(/disabled=""><span class="main"><span>GPT-6-Astra<\/span><span class="sub">в новом разговоре/);
    expect(codexChipName(chat({ codex_model: OR_MODEL.value, codex_provider: 'f7a238d9' }), list.models)).toBe('DeepSeek V4.1 Flash');
  });

  it('the end of the feed names Codex: «Codex работает», «Codex пишет», «Codex запускается»; Claude’s session — as before', () => {
    expect(words(html(createElement(WorkingLine, { session: session({ state: 'running' }), writing: false })))[0]).toBe('Codex работает');
    expect(words(html(createElement(WorkingLine, { session: session({ state: 'running' }), writing: true })))[0]).toBe('Codex пишет');
    expect(words(html(createElement(WorkingLine, { session: session({ state: 'starting' }), writing: false })))[0]).toBe('Codex запускается');
    expect(words(html(createElement(WorkingLine, { session: session({ state: 'running', agent: undefined }), writing: false })))[0]).toBe('Claude работает');
    expect(words(html(createElement(WorkingLine, { session: session({ state: 'starting', agent: undefined }), writing: false })))[0]).toBe('Claude Code запускается');
  });

  it('the line over the terminal names the agent; Claude by default', () => {
    expect(words(html(createElement(TerminalAskBar, { kind: 'question', who: 'Codex', onChat: noop, onTerminal: noop })))[0]).toBe('Codex задал вопрос');
    expect(words(html(createElement(TerminalAskBar, { kind: 'plan', onChat: noop, onTerminal: noop })))[0]).toBe('Claude ждёт утверждения плана');
  });

  it('the rewind of a Codex session brings back its edits (T-233) and names Codex; no edits — no «вернуть файлы»', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', at: '2026-11-18T09:00:00Z', text: 'поправь тесты' } as ChatItem,
      { kind: 'tool', id: 't1', at: '2026-11-18T09:00:05Z', name: 'Edit', title: 'src/a.ts', status: 'ok', diff: { path: 'src/a.ts', removed: 'a', added: 'b' } } as ChatItem,
    ];
    const props = { items, start: items[0], available: true, onClose: noop, onDone: noop };
    const claude = html(env('claude', createElement(RewindMenu, props)));
    expect(claude).toContain('Откатить и вернуть файлы');
    expect(claude).toContain('из памяти Claude');
    const codex = html(env('codex', createElement(RewindMenu, props)));
    expect(codex).toContain('Откатить и вернуть файлы');
    expect(codex).toContain('из памяти Codex');
    expect(codex).toContain('Файлы, которые Codex правил после этого сообщения');
    // no command after it: no word about commands
    expect(codex).not.toContain('командами');
    const ran: ChatItem[] = [...items, { kind: 'tool', id: 't2', at: '2026-11-18T09:00:09Z', name: 'Bash', title: 'npm run fmt', status: 'ok' } as ChatItem];
    expect(html(env('codex', createElement(RewindMenu, { ...props, items: ran })))).toContain('Вернуть файлы — только правки Codex; что менялось командами, останется как есть.');
    // only a command, no edit: nothing to bring back — neither the button nor the line
    const only: ChatItem[] = [items[0], ran[2]];
    const none = html(env('codex', createElement(RewindMenu, { ...props, items: only })));
    expect(none).not.toContain('вернуть файлы');
    expect(none).not.toContain('командами');
  });

  it('T-326: rewinding to a Codex item offers «Откатить и вернуть файлы» when edits follow it, names Codex in restart line, and hides «Файлы останутся как есть»', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', at: '2026-11-18T09:00:00Z', text: 'сделай два шага' } as ChatItem,
      { kind: 'text', id: 'x1', at: '2026-11-18T09:00:02Z', text: 'Шаг 1' } as ChatItem,
      { kind: 'tool', id: 't1', at: '2026-11-18T09:00:05Z', name: 'Edit', title: 'src/b.ts', status: 'ok', diff: { path: 'src/b.ts', removed: 'a', added: 'b' } } as ChatItem,
      { kind: 'tool', id: 't2', at: '2026-11-18T09:00:07Z', name: 'Bash', title: 'npm test', status: 'ok' } as ChatItem,
      { kind: 'plan', id: 'p1', at: '2026-11-18T09:00:09Z', plan: '## План' } as ChatItem,
    ];
    // Codex item with edits + commands after it: button shown, no «Файлы останутся как есть», restart names Codex
    const codexMid = html(env('codex', createElement(RewindMenu, { items, start: items[1], available: true, onClose: noop, onDone: noop })));
    expect(codexMid).toContain('Откатить разговор до этого места?');
    expect(codexMid).toContain('Откатить и вернуть файлы');
    expect(codexMid).toContain('Файлы, которые Codex правил после этого места, станут такими, какими были в тот момент');
    expect(codexMid).not.toContain('Файлы останутся как есть.');
    expect(codexMid).toContain('При откате в середину хода Codex ненадолго перезапустится; фоновая работа остановится.');
    expect(codexMid).not.toContain('Claude Code перезапустится');
    expect(codexMid).toContain('Вернуть файлы — только правки Codex; что менялось командами, останется как есть.');
    // User message in Codex also shows the accurate conditional mid-turn restart line (covers steer too)
    const codexUser = html(env('codex', createElement(RewindMenu, { items, start: items[0], available: true, onClose: noop, onDone: noop })));
    expect(codexUser).toContain('При откате в середину хода Codex ненадолго перезапустится; фоновая работа остановится.');
    // Codex item with NO edits after it (plan at the end): no button, «Файлы останутся как есть.», quotes «План Codex»
    const codexEnd = html(env('codex', createElement(RewindMenu, { items, start: items[4], available: true, onClose: noop, onDone: noop })));
    expect(codexEnd).toContain('План Codex');
    expect(codexEnd).not.toContain('Откатить и вернуть файлы');
    expect(codexEnd).toContain('Файлы останутся как есть.');
    // V12: multi-file fileChange (<id>:0 + <id>:1) shows NO false «Откатить и вернуть файлы» when nothing follows it
    const multiItems: ChatItem[] = [
      { kind: 'user', id: 'u1', at: '2026-11-18T09:00:00Z', text: 'правь оба' } as ChatItem,
      { kind: 'tool', id: 'fc1:0', at: '2026-11-18T09:00:02Z', name: 'Edit', title: 'a.ts', status: 'ok', diff: { path: 'a.ts', removed: 'a', added: 'b' } } as ChatItem,
      { kind: 'tool', id: 'fc1:1', at: '2026-11-18T09:00:02Z', name: 'Edit', title: 'b.ts', status: 'ok', diff: { path: 'b.ts', removed: 'c', added: 'd' } } as ChatItem,
    ];
    const codexMulti = html(env('codex', createElement(RewindMenu, { items: multiItems, start: multiItems[1], available: true, onClose: noop, onDone: noop })));
    expect(codexMulti).not.toContain('Откатить и вернуть файлы');
    expect(codexMulti).toContain('Файлы останутся как есть.');
    // Claude item with edits after it: checkpoints cover person messages only → NO button, «Файлы останутся как есть.»
    const claudeMid = html(env('claude', createElement(RewindMenu, { items, start: items[1], available: true, onClose: noop, onDone: noop })));
    expect(claudeMid).not.toContain('Откатить и вернуть файлы');
    expect(claudeMid).toContain('Файлы останутся как есть.');
    expect(claudeMid).toContain('Claude Code перезапустится — несколько секунд; его фоновая работа остановится.');
  });

  it('UI1, UI2 & ВР1: RewindMenu drops stale pre-clear confirmation, ChatView ignores pre-clear open question, and rewindErrorToast avoids false «разговор не откатился» prefix', () => {
    const oldUser: ChatItem = { kind: 'user', id: 'old-u', at: '2026-11-18T09:00:00Z', text: 'до /clear' } as ChatItem;
    const oldText: ChatItem = { kind: 'text', id: 'old-t', at: '2026-11-18T09:00:01Z', text: 'старый ответ' } as ChatItem;
    const oldAsk: ChatItem = {
      kind: 'question',
      id: 'old-q',
      at: '2026-11-18T09:00:02Z',
      questions: [{ question: 'Старый вопрос до clear?', header: 'Q', options: [{ label: 'Да', description: '' }], multiSelect: false }],
      ask: 'old-ask-id',
    } as ChatItem;
    const clearNote: ChatItem = { kind: 'note', id: 'clear:new', at: '2026-11-18T09:01:00Z', note: 'clear', text: 'Новый разговор' } as ChatItem;
    const newUser: ChatItem = { kind: 'user', id: 'new-u', at: '2026-11-18T09:01:05Z', text: 'после /clear' } as ChatItem;
    const itemsAfterClear: ChatItem[] = [oldUser, oldText, oldAsk, clearNote, newUser];

    // UI1: RewindMenu opened with `start = oldText` after `/clear` arrived MUST NOT render stale confirmation for `oldText`!
    const menuHtml = html(env('codex', createElement(RewindMenu, { items: itemsAfterClear, start: oldText, available: true, onClose: noop, onDone: noop })));
    expect(menuHtml).not.toContain('Откатить разговор до этого места?');
    expect(menuHtml).not.toContain('старый ответ');

    // UI2: ChatView ignores `oldAsk` before `clearNote` so the new conversation's composer is NOT hijacked by an answer prompt!
    const baseModel: ChatModel = {
      session: session({ state: 'waiting' }),
      items: itemsAfterClear,
      local: [],
      agents: [],
      more: false,
      loadingOlder: false,
      journal: 'ok',
      agentChats: {},
      canSend: true,
      stopping: false,
    };
    const stubActions = {
      send: async () => true,
      stop: async () => true,
      answer: async () => true,
      toTerminal: async () => true,
      commands: async () => ({ commands: [], fetched_at: '' }),
      rewind: async () => null,
      openFile: async () => true,
    } as unknown as ChatActions;
    const viewNoPending = html(createElement(ChatView, { model: baseModel, actions: stubActions, visible: true, phone: false, touch: false }));
    expect(viewNoPending).not.toContain('Ответить своими словами');
    expect(viewNoPending).not.toContain('Свой ответ: Q');

    // Sanity check: an open question AFTER `clearNote` DOES put ChatView into pending-answer mode!
    const liveAsk: ChatItem = {
      kind: 'question',
      id: 'new-q',
      at: '2026-11-18T09:01:06Z',
      questions: [{ question: 'Живой вопрос?', header: 'Q', options: [{ label: 'Да', description: '' }], multiSelect: false }],
      ask: 'live-ask-id',
    } as ChatItem;
    const viewWithPending = html(createElement(ChatView, { model: { ...baseModel, items: [...itemsAfterClear, liveAsk] }, actions: stubActions, visible: true, phone: false, touch: false }));
    expect(viewWithPending).toContain('Ответить своими словами');
    expect(viewWithPending).toContain('Свой ответ: Q');

    // ВР1: rewindErrorToast keeps «разговор откачен / разговор урезан» truthful without false «разговор не откатился:» prefix!
    expect(rewindErrorToast('Codex', new Error('разговор откачен, но лента чата не обновилась → обнови страницу'))).toEqual({
      kind: 'warn',
      text: 'Codex: разговор откачен, но лента чата не обновилась → обнови страницу',
    });
    expect(rewindErrorToast('Codex', new Error('разговор урезан, но восстановить исходную ветку не удалось'))).toEqual({
      kind: 'warn',
      text: 'Codex: разговор урезан, но восстановить исходную ветку не удалось',
    });
    expect(rewindErrorToast('Codex', new Error('Codex работает'))).toEqual({
      kind: 'error',
      text: 'Codex: разговор не откатился: Codex работает',
    });
    expect(
      rewindSuccessToasts('Codex', {
        text: 'верни текст',
        files: true,
        warning: 'разговор откачен, но лента чата не обновилась → обнови страницу',
      }),
    ).toEqual([
      { kind: 'info', text: 'Codex: файлы стали такими, какими были до сообщения' },
      { kind: 'warn', text: 'Codex: разговор откачен, но лента чата не обновилась → обнови страницу' },
    ]);
  });
});

describe('the keys under the terminal', () => {
  it('Shift+Tab switches Claude Code’s modes: a Codex or Antigravity session has no such key, Esc stays', () => {
    expect(keysFor(AGENT_CAPS.claude).map((k) => k.key)).toContain('shift-tab');
    for (const agent of ['codex', 'antigravity'] as const) {
      const keys = keysFor(AGENT_CAPS[agent]).map((k) => k.key);
      expect(keys).not.toContain('shift-tab');
      expect(keys[0]).toBe('esc');
      expect(keys.length).toBe(keysFor(AGENT_CAPS.claude).length - 1);
    }
  });
});

describe('T-243: the settings by the main agent', () => {
  const shownSections = (main: AgentKind) => {
    setState({ settings: resp({ chat_agent: main }) });
    const t = SETTINGS_THEMES.find((x) => x.id === 'claude')!;
    const Probe = () => createElement('i', null, agentOrder(t.sections, main).filter((s) => (s.useShown ?? (() => true))()).map((s) => s.title ?? '—').join(','));
    return words(html(createElement(Probe)))[0];
  };

  it('«Сессии»: the common rows, then the main agent’s list first; the sleep at the limit is a common row', () => {
    resetStore();
    expect(shownSections('codex')).toBe('—,Codex,Claude Code,Antigravity');
    expect(shownSections('claude')).toBe('—,Claude Code,Codex,Antigravity');
    // T-251: Antigravity's own list (its model and level) — first with a main Antigravity, the others keep their order
    expect(shownSections('antigravity')).toBe('—,Antigravity,Claude Code,Codex');
  });

  it('T-249: the order of the agents’ lists is the main agent first, then the table’s order', () => {
    const s = (id: string, agent?: AgentKind) => ({ id, Body: () => null, ...(agent ? { agent } : {}) });
    const list = [s('common'), s('claude', 'claude'), s('codex', 'codex'), s('antigravity', 'antigravity'), s('tail')];
    expect(agentOrder(list, 'antigravity').map((x) => x.id)).toEqual(['common', 'antigravity', 'claude', 'codex', 'tail']);
    expect(agentOrder(list, 'codex').map((x) => x.id)).toEqual(['common', 'codex', 'claude', 'antigravity', 'tail']);
    expect(agentOrder(list, 'claude').map((x) => x.id)).toEqual(['common', 'claude', 'codex', 'antigravity', 'tail']);
  });

  it('T-249: «Основной агент» offers the three agents', () => {
    const h = html(createElement(AgentRow, { value: 'antigravity', problem: null, onChange: noop }));
    expect(words(h).slice(1, 4)).toEqual(['Claude Code', 'Codex', 'Antigravity']);
    expect(h).toMatch(/aria-checked="true" class="on"[^>]*>Antigravity</);
  });

  const OPUS: ModelsResponse = { models: [{ value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high'] }], fetched_at: null };
  const LINK = { settingsError: null, models: OPUS, modelsError: null, codexModelsError: null, onModel: noop, onEffort: noop, onAgent: noop, onCodexModel: noop, onCodexEffort: noop };

  it('«Названия и связи» on a main Codex: «Агент» names the main one in the choice, Codex’s own models (no provider’s), config.yaml’s level', () => {
    const list: CodexModelsResponse = { ...CODEX, models: [...CODEX.models, OR_MODEL] };
    const h = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'codex' }), codexModels: list }));
    const w = words(h);
    // T-253: a list of the four, not a segment (four names do not fit a row of the phone)
    expect(w.slice(0, 5)).toEqual(['Агент', 'Основной · Codex', 'Claude Code', 'Codex', 'Antigravity']);
    expect(h).toContain('<option value="" selected="">Основной · Codex</option>');
    expect(w).toContain('Как решит Codex');
    expect(h).toContain('GPT-6-Mini');
    expect(h).not.toContain('DeepSeek');
    expect(h).not.toContain('Opus 5.5');
    // nothing chosen: config.yaml's «medium» on the slider, Codex has it
    expect(h).toMatch(/aria-valuetext="средняя"/);
  });

  it('Claude chosen over a main Codex — Claude Code’s rows; a server before T-243 — one line, Claude’s rows', () => {
    const h = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'codex', link_agent: 'claude' }), codexModels: CODEX }));
    expect(words(h)[1]).toBe('Основной · Codex');
    expect(h).toContain('<option value="claude" selected="">Claude Code</option>');
    expect(h).toContain('Opus 5.5');
    expect(h).not.toContain('GPT-6-Mini');
    const old = { ...resp({ chat_agent: 'codex' }), settings: { ...BOARD, link_agent: undefined } as unknown as BoardSettings };
    const o = html(createElement(LinkAgentRows, { ...LINK, settings: old, codexModels: CODEX }));
    expect(o).toContain(`<span class="set-err">${OLD_SERVER}</span>`);
    expect(o).not.toContain('GPT-6-Mini');
  });

  it('T-253: on a main Antigravity — agy’s families with «Как решит Antigravity», config.yaml’s level; a level it lacks said so', () => {
    const AGY: AgyModelsResponse = {
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', group: 'Gemini' },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], group: 'Gemini' },
      ],
      default: { model: 'gemini-4-neon', effort: 'high' },
      fetched_at: '2026-11-22T17:00:00Z',
    };
    const h = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'antigravity' }), codexModels: CODEX, agyModels: AGY }));
    const w = words(h);
    expect(w[1]).toBe('Основной · Antigravity');
    expect(w).toContain('Как решит Antigravity');
    expect(h).toContain('Gemini 3.8 Flash');
    expect(h).not.toContain('GPT-6-Mini');
    expect(h).not.toContain('Opus 5.5');
    // nothing chosen: config.yaml's «medium» on the slider
    expect(h).toMatch(/aria-valuetext="средняя"/);
    expect(h).toContain('aria-label="Модель Antigravity для названий и связей"');
    const xhigh = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'claude', link_agent: 'antigravity', link_agy_model: 'gemini-3.8-flash', link_agy_effort: 'xhigh' }), codexModels: CODEX, agyModels: AGY }));
    expect(xhigh).toContain('<option value="antigravity" selected="">Antigravity</option>');
    expect(words(xhigh)).toContain('Нет «очень высокая» — будет «высокая»');
    // the list not read yet: the rows wait, no other agent's list in their place
    const none = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'antigravity' }), codexModels: CODEX }));
    expect(none).not.toContain('GPT-6-Mini');
    expect(none).not.toContain('Opus 5.5');
  });

  it('«Второе мнение» on a main Codex: three cards in order, each with its own settings', () => {
    const info = (id: HelperInfo['id'], over: Partial<HelperInfo> = {}): HelperInfo => ({ id, state: 'off', enabled: false, version: '1', plan: '', account: '', checked_at: null, ...over });
    const helpers = [
      info('codex', { model: 'gpt-6-mini', effort: 'medium', full_access: false }),
      info('antigravity', { state: 'ready', enabled: true, model: 'gemini-flash', models: ['gemini-flash'] }),
      info('claude', { model: null, effort: null }),
    ];
    const h = html(createElement(HelperRows, { helpers, limits: null, now: 0, onAction: noop, onModel: noop, onEffort: noop, claudeModels: LINK.models.models, codexModels: CODEX.models, mainAgent: 'codex' }));
    const cards = h.split(/<div class="set-list hl-card" role="group"[^>]*>/).slice(1);
    expect(cards.map((card) => words(card)[0])).toEqual(['Claude', 'Gemini', 'GPT']);
    expect(helperOrder(helpers, 'codex').map((x) => x.id)).toEqual(['claude', 'antigravity', 'codex']);
    expect(helperOrder(helpers, 'claude').map((x) => x.id)).toEqual(['codex', 'antigravity', 'claude']);
    expect(cards[0]).toContain('aria-label="Модель Claude для второго мнения"');
    expect(cards[1]).toContain('aria-label="Модель Antigravity для второго мнения"');
    expect(cards[1]).toMatch(/<option value="gemini-flash" selected="">gemini-flash<\/option>/);
    expect(cards[2]).toMatch(/<option value="gpt-6-mini" selected="">GPT-6-Mini<\/option>/);
    expect(cards[2]).toMatch(/aria-label="Глубина размышлений Codex для второго мнения"/);
    // an older server says no level: the old rows only (Claude's model while connected)
    const old = html(createElement(HelperRows, { helpers: [info('claude', { model: null })], limits: null, now: 0, onAction: noop, onModel: noop }));
    expect(old).not.toContain('aria-label="Модель Claude для второго мнения"');
  });

  it('T-283: Codex profiles show in CodexRows, CodexModelPage, codexChipName, and LinkAgentRows (excluding provider profiles)', () => {
    const profs = [
      { id: 'c0001111', name: 'Codex Строгий', agent: 'codex' as const, model: 'gpt-6-astra', level: 'high' as const, prompt: 'Строго.' },
      { id: 'c0002222', name: 'Codex Провайдер', agent: 'codex' as const, provider: 'f7a238d9', model: 'deepseek/deepseek-v4.1-flash-1017', prompt: '' },
      { id: 'a0003333', name: 'Agy Профиль', agent: 'antigravity' as const, model: 'gemini-4-neon', prompt: '' },
    ];
    const list: CodexModelsResponse = { ...CODEX, models: [...CODEX.models, OR_MODEL] };
    expect(codexChipName(chat({ profile: 'c0001111', codex_model: 'gpt-6-astra' }), list.models, profs)).toBe('Codex Строгий');
    const menu = html(createElement(CodexModelPage, { model: chat({ profile: 'c0001111', codex_model: 'gpt-6-astra' }), list, listError: null, profiles: profs, onBack: noop, onClose: noop, onPick: noop }));
    expect(menu).toContain('Codex Строгий');
    expect(menu).toContain('Codex Провайдер');
    expect(menu).not.toContain('Agy Профиль');
    expect(menu).toMatch(/class="item cm-pick current"[^>]*><span class="main"><span>Codex Строгий</);

    const rows = html(createElement(CodexRows, { settings: resp({ codex_profile: 'c0001111' }), problem: null, models: list, modelsError: null, profiles: profs, onModel: noop, onEffort: noop }));
    expect(rows).toContain('<option value="p:c0001111" selected="">Codex Строгий</option>');
    expect(rows).toContain('Codex Провайдер');
    expect(rows).not.toContain('Agy Профиль');

    const link = html(createElement(LinkAgentRows, { ...LINK, settings: resp({ chat_agent: 'codex', link_codex_profile: 'c0001111' }), codexModels: list, profiles: profs }));
    expect(link).toContain('<option value="p:c0001111" selected="">Codex Строгий</option>');
    expect(link).not.toContain('Codex Провайдер');
  });
});
