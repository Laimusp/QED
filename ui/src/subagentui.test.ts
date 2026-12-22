/**
 * Static rendering checks for live inter-environment subagents UI (T-274):
 * AgentMeta program/model badges, AgentCall live-child plaque vs built-in agent, and LiveAgentLayer mounting live ChatView.
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatAgent, ChatAgentItem, SessionInfo } from '@shared/api';
import type { ChatActions } from './chat/types';
import { AgentCall, AgentMeta, agentStateCounts, agentsWords } from './components/chat/Agents';
import { LiveAgentLayer } from './components/chat/LiveAgentLayer';
import { listenAgentEscape } from './components/chat/useAgentEscape';
import { ChatEnvContext, type ChatEnv } from './components/chat/env';
import { applyState, resetStore } from './store';

const html = (el: ReactElement) => renderToStaticMarkup(el);
const noop = () => {};
const withEnv = (el: ReactElement) =>
  createElement(
    ChatEnvContext.Provider,
    { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, agent: 'claude' } satisfies ChatEnv },
    el,
  );

const CHILD_ID = 'sub-live-1';

const childSession = (state: SessionInfo['state'] = 'waiting'): SessionInfo => ({
  session_id: CHILD_ID,
  task: null,
  state,
  started: '2026-11-24T10:00:00Z',
  updated: '2026-11-24T10:00:05Z',
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
  agent: 'codex',
  codex_model: 'gpt-5.3-codex',
  parent_session: 'parent-1',
  subagent_desc: 'Проверить API',
  subagent_depth: 1,
});

const liveAgent: ChatAgent = {
  id: CHILD_ID,
  session_id: CHILD_ID,
  program: 'codex',
  model: 'gpt-5.3-codex',
  tool_use: 'toolu_1',
  description: 'Проверить API',
  type: '',
  state: 'running',
  started: '2026-11-24T10:00:00Z',
  background: false,
  steps: 3,
  last: 'npm test',
};

const agentItem: ChatAgentItem = {
  kind: 'agent',
  id: 'toolu_1',
  at: '2026-11-24T10:00:00Z',
  agent: CHILD_ID,
  description: 'Проверить API',
  type: '',
  background: false,
  status: 'running',
};

describe('Esc over a subagent (T-319)', () => {
  function conversation(mac: boolean, running = true) {
    const actions: string[] = [];
    let above = '';
    const doc = Object.assign(new EventTarget(), {
      querySelector: (selector: string) => ['dialog[open]', '.menu'].includes(above) && selector.includes(above),
    });
    const layer = {
      ownerDocument: doc,
      querySelector: (selector: string) => ['.chat-layer', '.cmp-voice'].includes(above) && selector.includes(above),
    } as unknown as HTMLElement;
    const unmount = listenAgentEscape(layer, () => actions.push('back'), running ? () => actions.push('stop') : undefined, mac);
    const press = (overlay = '', isComposing = false) => {
      above = overlay;
      const e = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', isComposing });
      doc.dispatchEvent(e);
      return e.defaultPrevented;
    };
    return { actions, press, unmount };
  }

  it('on Mac goes back without stopping even a running child, and consumes the key', () => {
    for (const running of [true, false]) {
      const c = conversation(true, running);
      expect(c.press()).toBe(true);
      c.unmount();
      expect(c.press()).toBe(false);
      expect(c.actions).toEqual(['back']);
    }
  });

  it('a dialog, nested agent, menu or voice bar gets the press first, and composition is left alone', () => {
    for (const mac of [true, false]) {
      const c = conversation(mac);
      for (const top of ['dialog[open]', '.chat-layer', '.menu', '.cmp-voice']) expect(c.press(top)).toBe(false);
      expect(c.press('', true)).toBe(false);
      expect(c.actions).toEqual([]);
      expect(c.press()).toBe(true);
      expect(c.actions).toEqual([mac ? 'back' : 'stop']);
    }
  });
});

describe('live inter-environment subagent UI (T-274)', () => {
  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('AgentMeta shows environment badge and model without repeating identical label', () => {
    const m1 = html(createElement(AgentMeta, { state: 'running', type: '', background: false, steps: 3, program: 'codex', model: 'gpt-5.3-codex' }));
    expect(m1).toContain('Codex');
    expect(m1).toContain('gpt-5.3-codex');
    expect(m1).toContain('3 шага');

    const m2 = html(createElement(AgentMeta, { state: 'done', type: '', background: false, steps: 0, program: 'codex', model: 'Codex' }));
    expect(m2.match(/Codex/g)).toHaveLength(1);
  });

  it('AgentCall marks live child subagents with live-child class and chevron, keeping built-in agents expandable', () => {
    const liveHtml = html(withEnv(createElement(AgentCall, { item: agentItem, agent: liveAgent })));
    expect(liveHtml).toContain('live-child');
    expect(liveHtml).toContain('ca-open');
    expect(liveHtml).toContain('Проверить API');
    expect(liveHtml).toContain('Codex');
    expect(liveHtml).toContain('gpt-5.3-codex');

    const builtin: ChatAgent = { ...liveAgent, session_id: undefined, program: undefined, model: undefined, type: 'Explore' };
    const builtinHtml = html(withEnv(createElement(AgentCall, { item: { ...agentItem, type: 'Explore' }, agent: builtin })));
    expect(builtinHtml).not.toContain('live-child');
    expect(builtinHtml).not.toContain('ca-open');
    expect(builtinHtml).toContain('Explore');
  });

  it('LiveAgentLayer mounts real interactive ChatView with input Composer for live child and back button when ended', () => {
    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [childSession('waiting')],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const openHtml = html(createElement(LiveAgentLayer, { sessionId: CHILD_ID, agent: liveAgent, onBack: noop, phone: false, touch: false }));
    expect(openHtml).toContain('chat-layer live');
    expect(openHtml).toContain('Чат');
    expect(openHtml).toContain('Проверить API');
    expect(openHtml).toContain('Codex');
    expect(openHtml).toContain('gpt-5.3-codex');
    expect(openHtml).toContain('<textarea');

    const nestedHtml = html(createElement(LiveAgentLayer, { sessionId: CHILD_ID, agent: liveAgent, onBack: noop, phone: false, touch: false, nested: true }));
    expect(nestedHtml).toContain('Назад');

    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [childSession('ended')],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const endedHtml = html(createElement(LiveAgentLayer, { sessionId: CHILD_ID, agent: { ...liveAgent, state: 'done' }, onBack: noop, phone: false, touch: false }));
    expect(endedHtml).toContain('Назад к чату');
  });

  it('LiveAgentLayer and AgentCall render Antigravity child sessions with agy_model fallback (T-275)', () => {
    const agyId = 'sub-agy-1';
    const agySession: SessionInfo = {
      ...childSession('waiting'),
      session_id: agyId,
      agent: 'antigravity',
      codex_model: undefined,
      agy_model: 'gemini-4-neon',
      subagent_desc: 'Аудит через Neon',
    };
    const agyAgent: ChatAgent = {
      ...liveAgent,
      id: agyId,
      session_id: agyId,
      program: 'antigravity',
      model: undefined,
      description: 'Аудит через Neon',
    };
    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [agySession],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const layerHtml = html(createElement(LiveAgentLayer, { sessionId: agyId, agent: agyAgent, onBack: noop, phone: false, touch: false }));
    expect(layerHtml).toContain('Antigravity');
    expect(layerHtml).toContain('gemini-4-neon');
    expect(layerHtml).toContain('Аудит через Neon');
    // Headless Codex and Antigravity children do not render the «Терминал» switch
    expect(layerHtml).not.toContain('Терминал');
  });

  it('T-302: LiveAgentLayer renders «Чат | Терминал» switch for Claude Code child subagents on PC and compact toggle on phone', () => {
    const claudeId = 'sub-claude-1';
    const claudeSession: SessionInfo = {
      ...childSession('running'),
      session_id: claudeId,
      agent: undefined,
      codex_model: undefined,
      subagent_desc: 'Дизайн раздела',
      subagent_role: 'Дизайнер (UI/UX)',
    };
    const claudeAgent: ChatAgent = {
      ...liveAgent,
      id: claudeId,
      session_id: claudeId,
      program: 'claude',
      model: 'Opus 5.5',
      role: 'Дизайнер (UI/UX)',
      description: 'Дизайн раздела',
    };
    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [claudeSession],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const pcHtml = html(createElement(LiveAgentLayer, { sessionId: claudeId, agent: claudeAgent, onBack: noop, phone: false, touch: false }));
    expect(pcHtml).toContain('aria-label="Вид сессии"');
    expect(pcHtml).toContain('Терминал');
    expect(pcHtml).toContain('Дизайнер (UI/UX)');

    const phoneHtml = html(createElement(LiveAgentLayer, { sessionId: claudeId, agent: claudeAgent, onBack: noop, phone: true, touch: true }));
    expect(phoneHtml).toContain('aria-label="Показать: терминал"');
  });

  it('T-306: hides «Терминал» switch for ended historical Claude Code child subagents', () => {
    const claudeId = 'sub-claude-ended';
    const endedClaude: SessionInfo = {
      ...childSession('ended'),
      session_id: claudeId,
      agent: undefined,
      codex_model: undefined,
      subagent_desc: 'Исторический разбор',
    };
    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [endedClaude],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const out = html(createElement(LiveAgentLayer, { sessionId: claudeId, agent: { ...liveAgent, id: claudeId, session_id: claudeId, program: 'claude', state: 'done', description: 'Исторический разбор' }, onBack: noop, phone: false, touch: false }));
    expect(out).not.toContain('Терминал');
    expect(out).toContain('Исторический разбор');
  });

  it('T-349: AgentCall, agentsWords, agentStateCounts, and LiveAgentLayer surface needs_input with redacted permission summary', () => {
    const waitingAgent: ChatAgent = {
      ...liveAgent,
      id: 'sub-perm-1',
      session_id: 'sub-perm-1',
      program: 'claude',
      model: 'Opus 5.5',
      state: 'needs_input',
      description: 'Проверка API',
      permission: { ask: 'ask-1', tool: 'Bash', title: 'git status -s' },
    };
    const plaqueHtml = html(withEnv(createElement(AgentCall, { item: { ...agentItem, agent: 'sub-perm-1', status: 'running' }, agent: waitingAgent })));
    expect(plaqueHtml).toContain('st-needs_input');
    expect(plaqueHtml).toContain('нужен твой ответ');
    expect(plaqueHtml).toContain('Команда: git status -s');
    expect(plaqueHtml).toContain('открой для подтверждения');

    expect(agentsWords([waitingAgent, liveAgent])).toEqual({
      needsInput: 1,
      running: 1,
      text: 'Агенты · 1 ждёт ответа',
      short: 'Агенты · 1',
    });
    expect(agentStateCounts([waitingAgent, liveAgent])).toContain('1 нужен твой ответ');

    applyState({
      repo: null,
      tasks: [],
      records: [],
      sessions: [],
      subagents: [{ ...childSession('needs_input'), session_id: 'sub-perm-1', agent: undefined, subagent_desc: 'Проверка API' }],
      graph: { nodes: [], edges: [] },
      recent: [],
      linking: [],
      away: [],
    });
    const layerHtml = html(createElement(LiveAgentLayer, { sessionId: 'sub-perm-1', agent: waitingAgent, onBack: noop, phone: false, touch: false }));
    expect(layerHtml).toContain('нужен твой ответ');
  });
});
