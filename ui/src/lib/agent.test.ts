import { createElement, type MouseEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { END_REASON_IDLE, type BoardSettings, type SessionInfo, type SettingsResponse, type Task } from '@shared/api';
import { AGENT_LABEL, IDLE_ASLEEP_LABEL } from '@shared/labels';
import { claimsDone } from '@shared/schema';
import { AgentLaunchMenu, openAgentMenuFromAnchor, openAgentMenuFromEvent } from '../components/AgentLaunchMenu';
import { isEmptySessionTarget } from '../components/SessionList';
import { HeaderLimitsRow, IdleSleepRow } from '../components/Settings';
import { IcPlus } from '../icons2';
import { OLD_SERVER } from '../settings';
import { getState, openCardMenu, resetStore } from '../store';
import { chatAgentChoices, headerLimitAgent, launchAgentChoices, wantedLimitAgents, type HeaderLimitsContext } from './agent';
import { shownLabel } from './sessionstate';
import { MENU_GAP } from './menu';

const settings = (s: Partial<BoardSettings> = {}): SettingsResponse => ({
  settings: {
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
    chat_agent: 'codex',
    task_agent: null,
    analysis_agent: null,
    project_chat_agent: null,
    loose_chat_agent: null,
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
    limits_dynamic: true,
    limits_agent: null,
    discord_presence: false,
    discord_app_id: null,
    discord_project_whitelist: [],
    discord_games_extra: [],
    discord_games_ignore: [],
    ...s,
  },
  inherited_effort: null,
  link_inherited: { model: 'opus', effort: 'medium' },
});

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    session_id: id,
    task: null,
    cwd: 'C:\\proj',
    cols: 80,
    rows: 24,
    state: 'waiting',
    started: '2026-11-23T10:00:00Z',
    updated: '2026-11-23T10:00:00Z',
    ...extra,
  }) as SessionInfo;

const task = (id: string, kind: Task['kind'] = 'task'): Task =>
  ({
    id,
    title: 'Задача',
    status: 'backlog',
    kind,
  }) as Task;

const ctx = (extra: Partial<HeaderLimitsContext> = {}): HeaderLimitsContext => ({
  settings: settings(),
  sessions: [],
  tasks: [],
  selected: null,
  view: 'board',
  dock: { active: null, open: true, place: 'bottom' },
  phone: false,
  ...extra,
});

describe('T-261: dynamic and fixed header limit agent', () => {
  it('dynamic on: follows the active session on screen across all chat and task types', () => {
    const looseAgy = session('s-loose', { chat: true, loose: true, agent: 'antigravity' });
    const projClaude = session('s-proj', { chat: true });
    const taskCodex = session('s-task', { task: 'T-101', agent: 'codex' });
    const analysisAgy = session('s-an', { task: 'T-102', agent: 'antigravity' });
    const sessions = [looseAgy, projClaude, taskCodex, analysisAgy];

    expect(headerLimitAgent(ctx({ sessions, dock: { active: 's-loose', open: true, place: 'bottom' } }))).toBe('antigravity');
    expect(headerLimitAgent(ctx({ sessions, dock: { active: 's-proj', open: true, place: 'right' } }))).toBe('claude');
    expect(headerLimitAgent(ctx({ sessions, dock: { active: 's-task', open: true, place: 'bottom' } }))).toBe('codex');
    expect(headerLimitAgent(ctx({ sessions, view: 'sessions', dock: { active: 's-an', open: false, place: 'tab' } }))).toBe('antigravity');
    // phone: active session leads while open, falls back when closed
    expect(headerLimitAgent(ctx({ sessions, phone: true, dock: { active: 's-loose', open: true, place: 'bottom' } }))).toBe('antigravity');
    expect(headerLimitAgent(ctx({ sessions, phone: true, dock: { active: 's-loose', open: false, place: 'bottom' } }))).toBe('codex');
  });

  it('dynamic on without a session on screen: uses selected task session or launch rule, else falls back to main agent', () => {
    const s = settings({ chat_agent: 'codex', analysis_agent: 'antigravity', task_agent: 'claude' });
    const closedDock = { active: 's-loose', open: false, place: 'bottom' as const };
    const sessions = [
      session('s-loose', { chat: true, loose: true, agent: 'antigravity' }),
      session('s-t1', { task: 'T-1', state: 'ended', updated: '2026-11-23T10:00:00Z' }),
      session('s-t1-live', { task: 'T-1', agent: 'antigravity', state: 'running', updated: '2026-11-23T09:00:00Z' }),
    ];
    const tasks = [task('T-1', 'task'), task('T-2', 'analysis'), task('T-3', 'task')];

    // selected task with a live session takes the live session's agent
    expect(headerLimitAgent(ctx({ settings: s, sessions, tasks, selected: 'T-1', dock: closedDock }))).toBe('antigravity');
    // selected task without a session takes its launch rule by kind
    expect(headerLimitAgent(ctx({ settings: s, sessions, tasks, selected: 'T-2', dock: closedDock }))).toBe('antigravity');
    expect(headerLimitAgent(ctx({ settings: s, sessions, tasks, selected: 'T-3', dock: closedDock }))).toBe('claude');
    // nothing open and nothing selected → fallback to main agent
    expect(headerLimitAgent(ctx({ settings: s, sessions, tasks, selected: null, dock: closedDock }))).toBe('codex');
    // place = 'tab' on the board does not show the dock → fallback to main agent
    expect(headerLimitAgent(ctx({ settings: s, sessions, tasks, selected: null, dock: { active: 's-loose', open: true, place: 'tab' } }))).toBe('codex');
  });

  it('dynamic off: stays fixed to limits_agent (or main agent when unset) regardless of active chat', () => {
    const sessions = [session('s-ag', { chat: true, agent: 'antigravity' })];
    const fixedClaude = settings({ chat_agent: 'codex', limits_dynamic: false, limits_agent: 'claude' });
    expect(headerLimitAgent(ctx({ settings: fixedClaude, sessions, dock: { active: 's-ag', open: true, place: 'bottom' } }))).toBe('claude');

    const fixedAgy = settings({ chat_agent: 'claude', limits_dynamic: false, limits_agent: 'antigravity' });
    expect(headerLimitAgent(ctx({ settings: fixedAgy, sessions: [], dock: { active: null, open: false, place: 'bottom' } }))).toBe('antigravity');

    const fixedMain = settings({ chat_agent: 'codex', limits_dynamic: false, limits_agent: null });
    expect(headerLimitAgent(ctx({ settings: fixedMain, sessions, dock: { active: 's-ag', open: true, place: 'bottom' } }))).toBe('codex');
  });

  it('wantedLimitAgents collects main, launch rules, fixed agent and sessions', () => {
    expect([...wantedLimitAgents({ settings: settings({ chat_agent: 'claude' }), sessions: [] })]).toEqual(['claude']);
    const many = wantedLimitAgents({
      settings: settings({ chat_agent: 'codex', analysis_agent: 'antigravity', limits_dynamic: false, limits_agent: 'claude' }),
      sessions: [],
    });
    expect([...many].sort()).toEqual(['antigravity', 'claude', 'codex']);
    const withSession = wantedLimitAgents({
      settings: settings({ chat_agent: 'claude' }),
      sessions: [session('s1', { agent: 'antigravity' })],
    });
    expect([...withSession].sort()).toEqual(['antigravity', 'claude']);
  });

  it('settings UI row: dynamic on hides fixed selector, dynamic off shows all agents, old server disables controls', () => {
    const noop = () => {};
    const onHtml = renderToStaticMarkup(createElement(HeaderLimitsRow, { dynamic: true, agent: 'codex', problem: null, onDynamic: noop, onAgent: noop }));
    expect(onHtml).toContain('Лимиты в шапке');
    // T-300: the segment names both ways, «По сессии» checked
    expect(onHtml).toMatch(/aria-checked="true" class="on"[^>]*>По сессии</);
    expect(onHtml).not.toContain('Агент в шапке');
    expect(claimsDone(onHtml)).toBe(false);

    const offHtml = renderToStaticMarkup(createElement(HeaderLimitsRow, { dynamic: false, agent: 'claude', problem: null, onDynamic: noop, onAgent: noop }));
    expect(offHtml).toContain('Агент в шапке');
    expect(offHtml).toMatch(/aria-checked="true" class="on"[^>]*><svg[^>]*ic-harness-claude[\s\S]*?<\/svg><span>Claude Code<\/span></);
    expect(offHtml).toContain('ic-harness-codex');
    expect(offHtml).toContain('ic-harness-antigravity');
    expect(offHtml).toContain('Codex');
    expect(offHtml).toContain('Antigravity');
    expect(claimsDone(offHtml)).toBe(false);

    const oldHtml = renderToStaticMarkup(createElement(HeaderLimitsRow, { dynamic: null, agent: 'claude', problem: OLD_SERVER, onDynamic: noop, onAgent: noop }));
    expect(oldHtml).toContain(OLD_SERVER);
    expect((oldHtml.match(/disabled=""/g) ?? []).length).toBe(2);
  });
});

describe('T-289: agent context menu on «В работу» when creating a task', () => {
  it('orders installed agents with the common default first, omits default when task and analysis differ', () => {
    const all: SettingsResponse = { ...settings({ chat_agent: 'codex' }), session_agents: ['claude', 'codex', 'antigravity'] };
    expect(launchAgentChoices(all)).toEqual([
      { agent: 'codex', isDefault: true },
      { agent: 'claude', isDefault: false },
      { agent: 'antigravity', isDefault: false },
    ]);

    const split: SettingsResponse = {
      ...settings({ chat_agent: 'claude', task_agent: 'codex', analysis_agent: 'antigravity' }),
      session_agents: ['claude', 'codex', 'antigravity'],
    };
    expect(launchAgentChoices(split)).toEqual([
      { agent: 'claude', isDefault: false },
      { agent: 'codex', isDefault: false },
      { agent: 'antigravity', isDefault: false },
    ]);

    const missingDefault: SettingsResponse = { ...settings({ chat_agent: 'codex' }), session_agents: ['claude', 'antigravity'] };
    expect(launchAgentChoices(missingDefault)).toEqual([
      { agent: 'claude', isDefault: false },
      { agent: 'antigravity', isDefault: false },
    ]);

    expect(launchAgentChoices(null)).toEqual([]);
    expect(launchAgentChoices(settings())).toEqual([]);
  });

  it('renders the same agent labels and «По умолчанию» hint as the queued card menu', () => {
    const choices = launchAgentChoices({ ...settings({ chat_agent: 'claude' }), session_agents: ['claude', 'codex', 'antigravity'] });
    const trigger = { current: null };
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(AgentLaunchMenu, { at: { x: 100, y: 80, keys: false, seq: 1 }, choices, trigger, onPick: noop, onClose: noop }),
    );
    expect(html).toContain('role="menu"');
    expect(html).toContain('menu sm ctx-menu');
    expect(html).toContain('В работу с Claude Code');
    expect(html).toContain('В работу с Codex');
    expect(html).toContain('В работу с Antigravity');
    expect((html.match(/По умолчанию/g) ?? []).length).toBe(1);
    expect(claimsDone(html)).toBe(false);

    expect(renderToStaticMarkup(createElement(AgentLaunchMenu, { at: null, choices, trigger, onPick: noop, onClose: noop }))).toBe('');
    expect(
      renderToStaticMarkup(createElement(AgentLaunchMenu, { at: { x: 100, y: 80, keys: false, seq: 2 }, choices: [], trigger, onPick: noop, onClose: noop })),
    ).toBe('');
  });

  it('opens on mouse/keyboard contextmenu, ignores touch/disabled, and closes an open card menu', () => {
    resetStore();
    openCardMenu({ task: 'T-001', x: 10, y: 10, keys: false });
    const fakeEvent = (over: { pointerType?: string; button?: number; clientX?: number; clientY?: number } = {}) => {
      const preventDefault = vi.fn();
      const ev = {
        preventDefault,
        button: over.button ?? 2,
        clientX: over.clientX ?? 240,
        clientY: over.clientY ?? 120,
        nativeEvent: { pointerType: over.pointerType ?? 'mouse' },
        currentTarget: { getBoundingClientRect: () => ({ left: 200, bottom: 90 }) },
      } as unknown as MouseEvent<HTMLButtonElement>;
      return { ev, preventDefault };
    };

    const disabled = fakeEvent();
    expect(openAgentMenuFromEvent(disabled.ev, false)).toBe(null);
    expect(disabled.preventDefault).not.toHaveBeenCalled();

    const touch = fakeEvent({ pointerType: 'touch' });
    expect(openAgentMenuFromEvent(touch.ev, true)).toBe(null);
    expect(touch.preventDefault).not.toHaveBeenCalled();

    const mouse = fakeEvent({ pointerType: 'mouse', clientX: 310, clientY: 64 });
    const atMouse = openAgentMenuFromEvent(mouse.ev, true);
    expect(mouse.preventDefault).toHaveBeenCalledTimes(1);
    expect(atMouse).toMatchObject({ x: 310, y: 64, keys: false });
    expect(getState().cardMenu).toBe(null);

    const kbd = fakeEvent({ pointerType: '', clientX: 0, clientY: 0 });
    const atKbd = openAgentMenuFromEvent(kbd.ev, true);
    expect(kbd.preventDefault).toHaveBeenCalledTimes(1);
    expect(atKbd).toMatchObject({ x: 200, y: 90 + MENU_GAP, keys: true });
    const shifted = fakeEvent({ pointerType: 'mouse', button: -1 });
    expect(openAgentMenuFromEvent(shifted.ev, true)).toMatchObject({ x: 200, y: 90 + MENU_GAP, keys: true });
  });
});

describe('T-304: agent context menu for a new chat in «Сессии» and «+»', () => {
  it('orders installed agents with the default agent for project or loose chats first', () => {
    const s: SettingsResponse = {
      ...settings({ chat_agent: 'claude', project_chat_agent: 'codex', loose_chat_agent: 'antigravity' }),
      session_agents: ['claude', 'codex', 'antigravity'],
    };
    expect(chatAgentChoices(s, false)).toEqual([
      { agent: 'codex', isDefault: true },
      { agent: 'claude', isDefault: false },
      { agent: 'antigravity', isDefault: false },
    ]);
    expect(chatAgentChoices(s, true)).toEqual([
      { agent: 'antigravity', isDefault: true },
      { agent: 'claude', isDefault: false },
      { agent: 'codex', isDefault: false },
    ]);

    const inherited: SettingsResponse = {
      ...settings({ chat_agent: 'codex', project_chat_agent: null, loose_chat_agent: null }),
      session_agents: ['claude', 'codex'],
    };
    expect(chatAgentChoices(inherited, false)).toEqual([
      { agent: 'codex', isDefault: true },
      { agent: 'claude', isDefault: false },
    ]);

    const missingDefault: SettingsResponse = {
      ...settings({ chat_agent: 'codex', project_chat_agent: 'codex' }),
      session_agents: ['claude', 'antigravity'],
    };
    expect(chatAgentChoices(missingDefault, false)).toEqual([
      { agent: 'claude', isDefault: false },
      { agent: 'antigravity', isDefault: false },
    ]);

    expect(chatAgentChoices(null, false)).toEqual([]);
    expect(chatAgentChoices(settings(), true)).toEqual([]);
  });

  it('renders chat agent menu with heading, agent names, and «По умолчанию» hint', () => {
    const choices = chatAgentChoices(
      { ...settings({ chat_agent: 'claude', loose_chat_agent: 'antigravity' }), session_agents: ['claude', 'codex', 'antigravity'] },
      true,
    );
    const trigger = { current: null };
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(AgentLaunchMenu, {
        at: { x: 40, y: 200, keys: false, seq: 3 },
        choices,
        trigger,
        heading: 'Новый чат без проекта',
        ariaLabel: 'Новый чат без проекта',
        itemLabel: (a) => AGENT_LABEL[a],
        icon: createElement(IcPlus),
        onPick: noop,
        onClose: noop,
      }),
    );
    expect(html).toContain('role="menu"');
    expect(html).toContain('aria-label="Новый чат без проекта"');
    expect(html).toContain('class="menu-label"');
    expect(html).toContain('Новый чат без проекта');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect((html.match(/По умолчанию/g) ?? []).length).toBe(1);
    expect(claimsDone(html)).toBe(false);
  });

  it('recognizes empty list space and excludes session rows and group headings', () => {
    const el = (match: string | null) => ({ closest: (sel: string) => (match && sel.includes(match) ? {} : null) }) as unknown as EventTarget;
    expect(isEmptySessionTarget(el(null))).toBe(true);
    expect(isEmptySessionTarget(el('.sess-row'))).toBe(false);
    expect(isEmptySessionTarget(el('.sess-proj'))).toBe(false);
    expect(isEmptySessionTarget({ parentElement: el(null) } as unknown as EventTarget)).toBe(true);
    expect(isEmptySessionTarget({ parentElement: el('.sess-row') } as unknown as EventTarget)).toBe(false);
    expect(isEmptySessionTarget(null)).toBe(false);
  });
});

describe('T-312: IdleSleepRow settings UI and sleeping session label', () => {
  it('renders toggle and 6-step duration slider when enabled, hides slider when off, shows custom minutes hint and disables on old server', () => {
    const noop = () => {};
    const onHtml = renderToStaticMarkup(createElement(IdleSleepRow, { on: true, minutes: 240, problem: null, onToggle: noop, onMinutes: noop }));
    expect(onHtml).toContain('Сон при простое');
    expect(onHtml).toContain('Время бездействия');
    expect(onHtml).toContain('4 ч');
    expect(onHtml).toContain('24 ч');
    expect(onHtml).not.toContain('Сейчас:');
    expect(claimsDone(onHtml)).toBe(false);

    const customHtml = renderToStaticMarkup(createElement(IdleSleepRow, { on: true, minutes: 90, problem: null, onToggle: noop, onMinutes: noop }));
    expect(customHtml).toContain('Сейчас: 1 ч 30 мин');
    expect(claimsDone(customHtml)).toBe(false);

    const offHtml = renderToStaticMarkup(createElement(IdleSleepRow, { on: false, minutes: 240, problem: null, onToggle: noop, onMinutes: noop }));
    expect(offHtml).toContain('Сон при простое');
    expect(offHtml).not.toContain('Время бездействия');
    expect(claimsDone(offHtml)).toBe(false);

    const oldHtml = renderToStaticMarkup(createElement(IdleSleepRow, { on: null, minutes: null, problem: OLD_SERVER, onToggle: noop, onMinutes: noop }));
    expect(oldHtml).toContain(OLD_SERVER);
    expect(oldHtml).toMatch(/role="switch"[^>]*data-state="unknown"[^>]*disabled=""/);
    expect((oldHtml.match(/disabled=""/g) ?? []).length).toBe(1);
  });

  it('shownLabel formats idle-asleep sessions as «спит после простоя»', () => {
    expect(shownLabel(session('s-sleep', { state: 'ended', end_reason: END_REASON_IDLE }), null)).toBe(IDLE_ASLEEP_LABEL);
  });
});

describe('T-325: phone anchored AgentLaunchMenu (long-press «+ Чат»)', () => {
  it('openAgentMenuFromAnchor returns anchored coords with pointerId, closes card menu, and ignores disabled/missing trigger', () => {
    resetStore();
    openCardMenu({ task: 'T-001', x: 10, y: 10, keys: false });
    const fakeEl = { getBoundingClientRect: () => ({ top: 788.4, bottom: 828.4, right: 374.2, left: 290 }) } as unknown as HTMLElement;

    expect(openAgentMenuFromAnchor(null, true, 5)).toBe(null);
    expect(openAgentMenuFromAnchor(fakeEl, false, 5)).toBe(null);
    expect(getState().cardMenu).not.toBe(null);

    const at = openAgentMenuFromAnchor(fakeEl, true, 5);
    expect(at).toMatchObject({ x: 374, y: 788, keys: false, anchor: true, pointerId: 5 });
    expect(getState().cardMenu).toBe(null);
  });

  it('renders menu-shield and over-sheet layer classes when anchored over phone sheets', () => {
    const choices = chatAgentChoices(
      { ...settings({ chat_agent: 'claude', project_chat_agent: 'codex' }), session_agents: ['claude', 'codex', 'antigravity'] },
      false,
    );
    const trigger = { current: null };
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(AgentLaunchMenu, {
        at: { x: 374, y: 788, keys: false, seq: 9, anchor: true, pointerId: 3 },
        choices,
        trigger,
        heading: 'Новый чат без задачи',
        ariaLabel: 'Новый чат без задачи',
        itemLabel: (a) => AGENT_LABEL[a],
        icon: createElement(IcPlus),
        portal: true,
        overSheet: true,
        onPick: noop,
        onClose: noop,
      }),
    );
    const shieldAt = html.indexOf('menu-shield over-sheet');
    const menuAt = html.indexOf('menu sm ctx-menu over-sheet');
    expect(shieldAt).toBeGreaterThan(-1);
    expect(menuAt).toBeGreaterThan(shieldAt);
    expect(html).toContain('Новый чат без задачи');
    expect(html).toContain('Codex');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Antigravity');
    expect((html.match(/По умолчанию/g) ?? []).length).toBe(1);
    expect(claimsDone(html)).toBe(false);
  });
});
