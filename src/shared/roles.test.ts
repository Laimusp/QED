import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROLE_PRESETS, ROLES_OWN_MAX, type AgentRole, type ModelProfile, type RoleCallEntry } from './api.js';
import { claimsDone } from './schema.js';
import { appendRoleCall, readRoleCalls, ROLE_LOG_BYTES } from './rolelog.js';
import {
  ROLES_CONTEXT_MAX,
  ROLES_HEADER,
  defaultSessionChoice,
  findRole,
  parseRoleRulesRequest,
  presetRole,
  roleFromRaw,
  roleSameAsSession,
  rolesContext,
  rolesFromRaw,
  sessionChoiceEnv,
  sessionChoiceFromEnv,
} from './roles.js';

const on = (r: AgentRole, patch: Partial<AgentRole> = {}): AgentRole => ({ ...r, enabled: true, ...patch });
const opus: ModelProfile = { id: 'opus-high', name: 'Opus high', model: 'claude-opus-5-5', level: 'high', prompt: '' };
const neon: ModelProfile = { id: 'neon', name: 'Gemini Neon', model: 'gemini-4-neon', agent: 'antigravity', prompt: '' };

describe('the roles of the settings file (T-293)', () => {
  it('gives the ready-made roles off when the file has none, in their order', () => {
    const roles = rolesFromRaw({});
    expect(roles.map((r) => r.id)).toEqual([...ROLE_PRESETS]);
    expect(roles.every((r) => !r.enabled && r.preset === r.id && r.when.length > 0)).toBe(true);
  });

  it('keeps a changed ready-made role, appends the own ones after the ready-made, skips broken and repeated entries', () => {
    const roles = rolesFromRaw({
      roles: [
        { id: 'abcd1234', name: 'Безопасность', enabled: true, agent: 'codex', model: 'gpt-5.6-sol', trigger: 'topic', call: 'ask', access: 'advice', when: 'права', not: '', handoff: '' },
        { id: 'oracle', preset: 'oracle', enabled: true, name: 'Оракул', agent: 'claude', model: 'opus', effort: 'xhigh' },
        { id: 'abcd1234', name: 'Повтор' },
        { id: 'BAD ID', name: 'x' },
        { id: 'ffff0000' },
        'строка',
      ],
    });
    expect(roles.map((r) => r.id)).toEqual([...ROLE_PRESETS, 'abcd1234']);
    const oracle = roles.find((r) => r.id === 'oracle')!;
    expect(oracle).toMatchObject({ enabled: true, model: 'opus', effort: 'xhigh', trigger: 'stuck', access: 'advice' });
    // the ready-made role's own rules stay when the entry has none
    expect(oracle.when).toBe(presetRole('oracle').when);
    expect(roles.at(-1)).toMatchObject({ name: 'Безопасность', agent: 'codex', model: 'gpt-5.6-sol' });
  });

  it('reads a malformed field as its default and caps the own roles', () => {
    const r = roleFromRaw({ id: 'designer', enabled: 'да', agent: 'gpt', model: 'два слова', effort: 'mega', trigger: 'x', call: 'y', access: 'z', quota: 10 })!;
    expect(r).toMatchObject({ preset: 'designer', enabled: false, agent: 'claude', model: null, effort: 'high', trigger: 'topic', call: 'ask', access: 'edit', quota: null });
    const many = Array.from({ length: ROLES_OWN_MAX + 3 }, (_, i) => ({ id: `a${String(i).padStart(7, '0')}`, name: `Роль ${i}`, enabled: true }));
    expect(rolesFromRaw({ roles: many }).filter((x) => !x.preset)).toHaveLength(ROLES_OWN_MAX);
  });

  it('finds a role by its id, its name and the words of its name', () => {
    const roles = rolesFromRaw({});
    expect(findRole('designer', roles)?.id).toBe('designer');
    expect(findRole('  дизайнер (ui/ux) ', roles)?.id).toBe('designer');
    expect(findRole('Оракул', roles)?.id).toBe('oracle');
    expect(findRole('дизайн', roles)?.id).toBe('designer');
    expect(findRole('нет такой', roles)).toBeNull();
    expect(findRole('', roles)).toBeNull();
  });
});

describe('a role on the session’s own model is left out (T-293)', () => {
  const designer = presetRole('designer');
  it('compares the agent, the model and the profile', () => {
    expect(roleSameAsSession(on(designer, { model: 'opus' }), { agent: 'claude', model: 'claude-opus-5-5' }, [])).toBe(true);
    expect(roleSameAsSession(on(designer, { model: 'opus' }), { agent: 'antigravity', model: 'gemini-4-neon' }, [])).toBe(false);
    expect(roleSameAsSession(on(designer, { model: 'opus' }), { agent: 'claude', model: 'sonnet' }, [])).toBe(false);
    // both on the agent's default model
    expect(roleSameAsSession(designer, { agent: 'claude' }, [])).toBe(true);
    expect(roleSameAsSession(designer, { agent: 'claude', model: 'default' }, [])).toBe(true);
    // a model chosen on one side only: not known to be the same
    expect(roleSameAsSession(designer, { agent: 'claude', model: 'opus' }, [])).toBe(false);
    // the session on the role's profile, or on its model through a profile
    expect(roleSameAsSession(on(designer, { profile: 'opus-high' }), { agent: 'claude', profile: 'opus-high' }, [opus])).toBe(true);
    expect(roleSameAsSession(on(designer, { model: 'claude-opus-5-5' }), { agent: 'claude', profile: 'opus-high' }, [opus])).toBe(true);
    expect(roleSameAsSession(on(designer, { profile: 'neon' }), { agent: 'antigravity', model: 'gemini-4-neon' }, [neon])).toBe(true);
    // another provider of the same model id is another model
    expect(roleSameAsSession(on(designer, { model: 'x', provider: 'p1' }), { agent: 'claude', model: 'x' }, [])).toBe(false);
  });

  it('reads the session’s choice back from its environment', () => {
    const env = sessionChoiceEnv({ agent: 'claude', profile: 'opus-high', model: null });
    expect(sessionChoiceFromEnv(env)).toEqual({ agent: 'claude', profile: 'opus-high', model: null, provider: null });
    expect(sessionChoiceFromEnv({})).toEqual({ agent: 'claude', profile: null, model: null, provider: null });
  });

  it('expands model: null through chat_profile/chat_model and Codex/Antigravity defaults (T-302)', () => {
    const mainProfile: ModelProfile = { id: '00000001', name: 'Основной', model: 'opus', level: 'max', prompt: '' };
    const deepseek: ModelProfile = { id: '00000002', name: 'DeepSeek', model: 'deepseek/v4', provider: 'openrouter', prompt: '' };
    const codexProf: ModelProfile = { id: '00000003', name: 'Codex Pro', model: 'gpt-5.6-sol', agent: 'codex', prompt: '' };
    const profiles = [mainProfile, deepseek, codexProf, neon];
    const defaults = { chat_profile: '00000001', codex_profile: '00000003', agy_model: 'gemini-4-neon' };

    // Claude session on Opus 5.5 profile vs Designer on default model (model: null) → same model, skipped
    expect(roleSameAsSession(on(designer), { agent: 'claude', profile: '00000001', model: 'opus' }, profiles, defaults)).toBe(true);
    // Claude session reporting resolved snapshot model `claude-opus-5-5` → same model as default `opus`
    expect(roleSameAsSession(on(designer), { agent: 'claude', model: 'claude-opus-5-5' }, profiles, defaults)).toBe(true);
    // Preview session (`{ agent: 'claude', model: null }`) vs Designer on explicit `opus` → same via chat_profile
    expect(roleSameAsSession(on(designer, { model: 'opus' }), defaultSessionChoice('claude', profiles, defaults), profiles, defaults)).toBe(true);
    // Claude session on DeepSeek provider profile vs Designer on default Opus 5.5 → NOT same
    expect(roleSameAsSession(on(designer), { agent: 'claude', profile: '00000002' }, profiles, defaults)).toBe(false);
    // Claude default chat_model (without profile)
    expect(roleSameAsSession(on(designer), { agent: 'claude', model: 'claude-opus-5-5' }, [], { chat_model: 'opus' })).toBe(true);
    expect(roleSameAsSession(on(designer), { agent: 'claude', model: 'sonnet' }, [], { chat_model: 'opus' })).toBe(false);
    // Codex and Antigravity defaults
    const cxRole = on(presetRole('architect'), { agent: 'codex', model: null, profile: null });
    expect(roleSameAsSession(cxRole, { agent: 'codex', model: 'gpt-5.6-sol' }, profiles, defaults)).toBe(true);
    const agyRole = on(presetRole('researcher'), { agent: 'antigravity', model: null, profile: null });
    expect(roleSameAsSession(agyRole, { agent: 'antigravity', model: 'gemini-4-neon' }, profiles, defaults)).toBe(true);
    // Designer preset handoff asks for a visual check and ROLES_RULES affirms unified priority over autostart without Stop-triggering words
    expect(presetRole('designer').handoff).toContain('проверь экран');
    const ctx = rolesContext([on(designer)], { agent: 'antigravity', model: 'gemini-4-neon' }, profiles, undefined, defaults);
    expect(ctx.text).toContain('--now');
    expect(ctx.text).toContain('по времени');
    expect(ctx.text).toContain('«тихого старта»');
    expect(ctx.text).toContain('по умолчанию без обычных субагентов');
    expect(ctx.text).toContain('едины для всех задач');
    expect(ctx.text).not.toContain('запрета субагентов');
    expect(claimsDone(ctx.text)).toBe(false);
  });
});

describe('the registry of the roles in a session’s context (T-293)', () => {
  const all = rolesFromRaw({});
  it('is empty while no role is on', () => {
    expect(rolesContext(all, { agent: 'claude' }, []).text).toBe('');
  });

  it('lists the enabled roles with their rules, says the rule of each trigger once, leaves out the ones on the session’s model', () => {
    const roles = all.map((r) => (r.id === 'designer' ? on(r, { model: 'opus' }) : r.id === 'oracle' ? on(r, { model: 'opus' }) : r.id === 'tester' ? on(r) : r));
    const ctx = rolesContext(roles, { agent: 'antigravity', model: 'gemini-4-neon' }, []);
    expect(ctx.text.startsWith(ROLES_HEADER)).toBe(true);
    expect(ctx.shown.map((r) => r.id)).toEqual(['designer', 'oracle', 'tester']);
    expect(ctx.text).toContain('qed agent --role');
    expect(ctx.text).toContain('«Второго мнения»');
    expect(ctx.text).toContain('- «Дизайнер (UI/UX)» — по теме · по согласию · правит файлы · Claude Code · opus · высокая');
    expect(ctx.text).toContain(`  Звать: ${presetRole('designer').when}`);
    expect(ctx.text).toContain('  Передать: ');
    expect(ctx.text).toContain('Глухой тупик — только после того');
    expect(ctx.text).not.toContain('Перепись архитектуры — только');
    // Claude repeats the registry: it never reads as a claim of a closed task
    const every = rolesContext(all.map((r) => on(r, { model: 'opus' })), { agent: 'antigravity' }, []);
    expect(every.shown).toHaveLength(ROLE_PRESETS.length);
    expect(claimsDone(every.text)).toBe(false);
    // the session on Claude Code's default model: the tester (default model too) is left out with a line of why
    const own = rolesContext(roles, { agent: 'claude' }, []);
    expect(own.shown.map((r) => r.id)).toEqual(['designer', 'oracle']);
    expect(own.text).toContain('Пропущены: «Тестировщик» — сессия уже на её модели.');
  });

  it('says a role’s profile is gone instead of listing it', () => {
    const roles = all.map((r) => (r.id === 'architect' ? on(r, { profile: 'gone' }) : r.id === 'designer' ? on(r, { model: 'opus' }) : r));
    const ctx = rolesContext(roles, { agent: 'antigravity' }, []);
    expect(ctx.shown.map((r) => r.id)).toEqual(['designer']);
    expect(ctx.text).toContain('«Архитектор» — её профиль удалён');
  });

  it('stays within its limit: the short form, then as many roles as fit', () => {
    const long = 'очень длинное условие '.repeat(17).slice(0, 380);
    const many: AgentRole[] = Array.from({ length: 12 }, (_, i) => ({ ...presetRole('designer'), id: `r${String(i).padStart(7, '0')}`, preset: undefined, name: `Роль ${i}`, enabled: true, model: 'opus', when: long, not: long, handoff: long }));
    const ctx = rolesContext(many, { agent: 'antigravity' }, []);
    expect(ctx.text.length).toBeLessThanOrEqual(ROLES_CONTEXT_MAX);
    expect(ctx.text).not.toContain('Не звать:');
    expect(ctx.text).toMatch(/… и ещё \d+ — список: qed agent --list/);
  });
});

describe('the request of «Сгенерировать условия» (T-293)', () => {
  it('takes a description or an example, refuses neither', () => {
    expect(parseRoleRulesRequest(JSON.stringify({ name: 'Дизайнер', about: 'экраны', examples: ['новый экран', '', 'третий', 'четвёртый'], trigger: 'stuck' }))).toEqual({
      name: 'Дизайнер',
      about: 'экраны',
      examples: ['новый экран', 'третий', 'четвёртый'],
      trigger: 'stuck',
    });
    expect(parseRoleRulesRequest(JSON.stringify({ name: 'x', examples: [] }))).toBe('опиши роль или дай пример задачи');
    expect(parseRoleRulesRequest('не json')).toBe('запрос не JSON');
    expect(parseRoleRulesRequest(JSON.stringify({ about: 'a', trigger: 'zzz' }))).toMatchObject({ trigger: 'topic' });
  });
});

describe('the journal of the roles’ calls (T-293)', () => {
  const entry = (i: number): RoleCallEntry => ({
    at: new Date(Date.UTC(2026, 10, 28, 0, i)).toISOString(),
    project: 'C:\\repo',
    task: 'T-001',
    session: 's',
    role: 'designer',
    role_name: 'Дизайнер',
    agent: 'claude',
    model: 'Opus',
    mode: 'edit',
    reason: 'экран',
    status: 'done',
    duration_ms: 1000,
    result: `ответ\n${'x'.repeat(500)}`,
  });

  it('appends lines, reads the newest first, cuts the answer and skips a broken line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-rolelog-'));
    const file = path.join(dir, 'roles-log.jsonl');
    expect(readRoleCalls(file)).toEqual([]);
    appendRoleCall(entry(1), file);
    fs.appendFileSync(file, '{"оборвано\n');
    appendRoleCall(entry(2), file);
    const read = readRoleCalls(file);
    expect(read.map((e) => e.at)).toEqual([entry(2).at, entry(1).at]);
    expect(read[0].result.length).toBe(300);
    expect(read[0].result.startsWith('ответ x')).toBe(true);
    expect(readRoleCalls(file, 1)).toHaveLength(1);
  });

  it('moves a full journal aside', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-rolelog-'));
    const file = path.join(dir, 'roles-log.jsonl');
    fs.writeFileSync(file, 'x'.repeat(ROLE_LOG_BYTES + 1));
    appendRoleCall(entry(3), file);
    expect(fs.existsSync(path.join(dir, 'roles-log.old.jsonl'))).toBe(true);
    expect(readRoleCalls(file).map((e) => e.at)).toEqual([entry(3).at]);
  });
});
