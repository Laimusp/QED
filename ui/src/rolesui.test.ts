/**
 * «Настройки» → «Роли агентов» (T-293, ui/design/roles.md): the rows of the roles, the choice of a model or profile in
 * the form, what a session gets in its context, and the badge of a role on a live subagent's plaque.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRole, ChatAgent, ModelProfile } from '@shared/api';
import { presetRole } from '@shared/roles';
import { OwnRoles, PresetRoles, RoleForm, RolesContextPreview, parseRoleChoice, roleChoiceOf, roleChoiceValue, roleFieldsOf, roleHint } from './components/RolesSettings';
import { AgentListRow } from './components/chat/Agents';
import { getState, resetStore, setState } from './store';
import { ApiError, rest } from './api';
import { loadRoleLog, loadRoles } from './roles';

describe('reading the roles and their journal', () => {
  afterEach(() => { vi.restoreAllMocks(); resetStore(); });

  it('does not replace the last successful list on errors and retries after a failure', async () => {
    const roles = vi.spyOn(rest, 'roles')
      .mockRejectedValueOnce(new ApiError(404, 'not found'))
      .mockRejectedValueOnce(new ApiError(503, 'unavailable'))
      .mockResolvedValue({ roles: [], log: 'example.log' });
    setState({ roles: { roles: [designer], log: 'last.log' } });
    const before = getState().roles;
    expect(await loadRoles()).toBe('unavailable');
    expect(getState().roles).toBe(before);
    expect(await loadRoles()).toBe('failed');
    expect(getState().roles).toBe(before);
    await Promise.all([loadRoles(), loadRoles()]);
    expect(roles).toHaveBeenCalledTimes(3);
    expect(getState().roles?.log).toBe('example.log');
  });

  it('only a successful empty response means no calls', async () => {
    vi.spyOn(rest, 'roleLog').mockRejectedValueOnce(new Error()).mockResolvedValue({ entries: [], file: 'example.log' });
    expect(await loadRoleLog()).toBeNull();
    expect(await loadRoleLog()).toEqual({ entries: [], file: 'example.log' });
  });
});

const words = (h: string) =>
  h
    .split(/<[^>]+>/)
    .map((s) => s.trim())
    .filter(Boolean);

const neon: ModelProfile = { id: 'neon', name: 'Gemini Neon', model: 'gemini-4-neon', agent: 'antigravity', prompt: '' };
const designer: AgentRole = { ...presetRole('designer'), enabled: true, model: 'opus' };
const own: AgentRole = { ...presetRole('architect'), id: 'abcd1234', preset: undefined, name: 'Безопасность', enabled: false, profile: 'neon', effort: null, quota: 90 };

beforeEach(() => {
  resetStore();
  setState({ roles: { roles: [designer, presetRole('architect'), own], log: 'C:\\Users\\dev\\.qed\\roles-log.jsonl' }, profiles: { profiles: [neon], dir: '' } });
});

describe('the choice of a role’s model (T-293)', () => {
  it('a profile, an agent’s default and a model of a list go through the select and back', () => {
    for (const c of [{ kind: 'profile', id: 'neon' }, { kind: 'default', agent: 'codex' }, { kind: 'model', choice: { agent: 'antigravity', provider: null, model: 'gemini-4-neon' } }, { kind: 'model', choice: { provider: 'p1', model: 'deepseek/x' } }] as const) {
      expect(parseRoleChoice(roleChoiceValue(c))).toEqual(c);
    }
    expect(parseRoleChoice('p:')).toBeNull();
    expect(parseRoleChoice('d:gpt')).toBeNull();
    expect(roleFieldsOf({ kind: 'profile', id: 'neon' }, [neon])).toEqual({ agent: 'antigravity', profile: 'neon', model: null, provider: null });
    expect(roleFieldsOf({ kind: 'default', agent: 'codex' }, [])).toEqual({ agent: 'codex', profile: null, model: null, provider: null });
    expect(roleFieldsOf({ kind: 'model', choice: { agent: 'antigravity', provider: 'x', model: 'm' } }, [])).toEqual({ agent: 'antigravity', profile: null, model: 'm', provider: 'x' });
    expect(roleChoiceOf(designer)).toEqual({ kind: 'model', choice: { provider: null, model: 'opus' } });
    expect(roleChoiceOf(presetRole('oracle'))).toEqual({ kind: 'default', agent: 'claude' });
    expect(roleChoiceOf(own)).toEqual({ kind: 'profile', id: 'neon' });
  });

  it('a row says where the role runs (T-300): how it is called and its rights are in its form', () => {
    expect(roleHint(designer, [])).toBe('Claude Code · opus · высокая');
    expect(roleHint(own, [neon])).toBe('профиль «Gemini Neon» · Antigravity');
  });
});

describe('the theme «Роли агентов» (T-293)', () => {
  it('the ready-made and own roles use a quiet switch before «Изменить» with «Удалить» moved inside the edit form (T-370)', () => {
    const readyHtml = renderToStaticMarkup(createElement(PresetRoles));
    const ready = words(readyHtml);
    expect(ready).toContain('Дизайнер (UI/UX)');
    expect(ready.join(' ')).not.toContain('Звать:');
    expect(ready).toContain('Архитектор');
    expect(ready.filter((w) => w === 'Изменить')).toHaveLength(2);
    expect(ready).not.toContain('Удалить');
    expect(readyHtml).toMatch(/role="switch" aria-checked="true" aria-label="Роль «Дизайнер \(UI\/UX\)»"/);
    expect(readyHtml).toMatch(/role="switch" aria-checked="false" aria-label="Роль «Архитектор»"/);
    expect(readyHtml.indexOf('role="switch"')).toBeLessThan(readyHtml.indexOf('>Изменить<'));

    const mineHtml = renderToStaticMarkup(createElement(OwnRoles));
    const mine = words(mineHtml);
    expect(mine).toEqual(expect.arrayContaining(['Безопасность', 'Изменить', 'Новая роль', 'Добавить']));
    expect(mine).not.toContain('Удалить');
    expect(mineHtml).toMatch(/role="switch" aria-checked="false" aria-label="Роль «Безопасность»"/);

    // Custom role form has «Удалить» inside the form, top labels, and capitalized segment/select options
    const { id: _id, preset: _p, ...ownStart } = own;
    const ownFormHtml = renderToStaticMarkup(createElement(RoleForm, { role: own, start: ownStart, onDone: () => {} }));
    expect(ownFormHtml).toContain('Удалить');
    expect(ownFormHtml).not.toContain('Вернуть как было');
    expect(ownFormHtml).toContain('По теме');
    expect(ownFormHtml).toContain('Автовызов');
    expect(ownFormHtml).toContain('Правит файлы');
    expect(ownFormHtml).toContain('Никогда');

    // Preset role form has «Вернуть как было» and no «Удалить»
    const { id: _pid, preset: _pp, ...presetStart } = designer;
    const presetFormHtml = renderToStaticMarkup(createElement(RoleForm, { role: designer, start: presetStart, onDone: () => {} }));
    expect(presetFormHtml).toContain('Вернуть как было');
    expect(presetFormHtml).not.toContain('Удалить');
  });

  it('what a session of the main agent gets: the count and the roles on its own model left out', () => {
    setState({ settings: { settings: { chat_agent: 'antigravity' } } as never });
    const h = words(renderToStaticMarkup(createElement(RolesContextPreview)));
    expect(h).toContain('Antigravity получит 1 из 1');
    expect(h).toContain('Показать');
  });

  it('no role on — the main agent works alone', () => {
    setState({ roles: { roles: [presetRole('designer')], log: '' } });
    expect(words(renderToStaticMarkup(createElement(RolesContextPreview)))).toContain('Ни одна роль не включена');
  });

  it('T-302: preview skips default Designer when Claude Code runs on chat_profile Opus 5.5, and shows it on another provider', () => {
    const opus: ModelProfile = { id: '00000001', name: 'Основной', model: 'opus', level: 'max', prompt: '' };
    const ds: ModelProfile = { id: '00000002', name: 'DeepSeek', model: 'deepseek/v4', provider: 'p1', prompt: '' };
    const defaultDesigner: AgentRole = { ...presetRole('designer'), enabled: true, model: null, profile: null };
    setState({
      roles: { roles: [defaultDesigner], log: '' },
      profiles: { profiles: [opus, ds], dir: '' },
      settings: { settings: { chat_agent: 'claude', chat_profile: '00000001', chat_model: null } } as never,
    });
    const skipped = words(renderToStaticMarkup(createElement(RolesContextPreview)));
    expect(skipped).toContain('Claude Code получит 0 из 1');
    expect(skipped).toContain('Роли на модели сессии пропускаются');
    expect(skipped).not.toContain('Показать');

    // Also skips when Designer explicitly names `opus` while chat_profile is Opus 5.5
    setState({ roles: { roles: [{ ...defaultDesigner, model: 'opus' }], log: '' } });
    expect(words(renderToStaticMarkup(createElement(RolesContextPreview)))).toContain('Claude Code получит 0 из 1');

    // Also skips when chat_model is `opus` without a profile
    setState({
      roles: { roles: [defaultDesigner], log: '' },
      settings: { settings: { chat_agent: 'claude', chat_profile: null, chat_model: 'opus' } } as never,
    });
    expect(words(renderToStaticMarkup(createElement(RolesContextPreview)))).toContain('Claude Code получит 0 из 1');

    // Shows Designer (explicit `opus`) when Claude Code default profile is on another provider (DeepSeek)
    setState({
      roles: { roles: [{ ...defaultDesigner, model: 'opus' }], log: '' },
      settings: { settings: { chat_agent: 'claude', chat_profile: '00000002', chat_model: null } } as never,
    });
    const shown = words(renderToStaticMarkup(createElement(RolesContextPreview)));
    expect(shown).toContain('Claude Code получит 1 из 1');
    expect(shown).toContain('Показать');
  });
});

describe('the badge of a role on a live subagent (T-293)', () => {
  it('stands before the description in the list of agents', () => {
    const agent: ChatAgent = { id: 'a1', session_id: 'a1', tool_use: '', description: 'Экран настроек', type: '', state: 'running', started: new Date().toISOString(), background: false, steps: 2, program: 'claude', model: 'Opus 5.5', role: 'Дизайнер (UI/UX)' };
    const h = renderToStaticMarkup(createElement(AgentListRow, { agent, depth: 0, onOpen: () => undefined }));
    expect(h).toContain('class="chip ag-role"');
    const w = words(h);
    expect(w.slice(w.indexOf('Дизайнер (UI/UX)'), w.indexOf('Дизайнер (UI/UX)') + 2)).toEqual(['Дизайнер (UI/UX)', 'Экран настроек']);
  });
});
