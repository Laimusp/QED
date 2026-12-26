/**
 * The agent roles on the server (T-293): the save of a role, the routes of the settings, and a live subagent called by a
 * role — its agent, model, level and rights from the settings, the badge of its plaque, the journal of its calls and
 * the refusals (off, on the parent's model, a role with a model named).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ROLE_PRESETS, ROUTES, type CreateSessionResponse, type CreateTaskResponse, type ErrorResponse, type RoleLogResponse, type RoleRulesResponse, type RoleSave, type RolesResponse, type SubagentStartResponse, type SubagentWaitResponse } from '../shared/api.js';
import { presetRole } from '../shared/roles.js';
import { readRoleCalls, roleLogNextTo } from '../shared/rolelog.js';
import { readRoles, readSettingsRaw } from '../shared/settings.js';
import { ModelsService, parseModels } from './models.js';
import { createRole, deleteRole, parseRoleSave, RoleRefusal, updateRole } from './roles.js';
import { startServer, type RunningServer } from './serve.js';
import { FAKE_CLAUDE, FIXTURES, api, fakePicker, fakeRunner, makeRepo, type Fake } from './server-testkit.js';

const save = (patch: Partial<RoleSave> = {}): RoleSave => {
  const { id: _i, preset: _p, ...s } = presetRole('designer');
  return { ...s, ...patch };
};

function settingsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qed-roles-home-'));
}

describe('the save of a role (T-293)', () => {
  it('takes a whole role and refuses what is wrong in words', () => {
    expect(parseRoleSave({ ...save(), name: '  Дизайнер  ' })).toMatchObject({ name: 'Дизайнер', agent: 'claude', effort: 'high' });
    expect(parseRoleSave({ ...save(), name: '' })).toBe('нужно название роли');
    expect(parseRoleSave({ ...save(), agent: 'gpt' })).toMatch(/^агент "gpt"/);
    expect(parseRoleSave({ ...save(), profile: 'p1', model: 'opus' })).toBe('профиль или модель — что-то одно');
    expect(parseRoleSave({ ...save(), agent: 'antigravity', model: 'deepseek-v4.1-flash:1017', provider: 'fbafe487' })).toMatchObject({ agent: 'antigravity', model: 'deepseek-v4.1-flash:1017', provider: 'fbafe487' });
    expect(parseRoleSave({ ...save(), agent: 'antigravity', model: null, provider: 'fbafe487' })).toMatch(/только вместе с моделью/);
    expect(parseRoleSave({ ...save(), effort: 'ultra' })).toMatch(/Claude Code не знает/);
    expect(parseRoleSave({ ...save(), agent: 'codex', effort: 'ultra' })).toMatchObject({ effort: 'ultra' });
    expect(parseRoleSave({ ...save(), quota: 30 })).toMatch(/порог лимита/);
    expect(parseRoleSave({ ...save(), trigger: 'всегда' })).toMatch(/^когда звать/);
    expect(parseRoleSave({ ...save(), enabled: true, when: '' })).toMatch(/нужно «Когда звать»/);
    expect(parseRoleSave({ ...save(), when: 'x'.repeat(401) })).toMatch(/длиннее 400/);
  });

  it('gives a profile its own agent and refuses a profile that is gone', () => {
    const profiles = [{ id: 'neon', name: 'Neon', model: 'gemini-4-neon', agent: 'antigravity' as const, prompt: '' }];
    expect(parseRoleSave({ ...save(), effort: null, profile: 'neon' }, { profiles })).toMatchObject({ agent: 'antigravity', profile: 'neon', model: null });
    expect(parseRoleSave({ ...save(), profile: 'gone' }, { profiles })).toMatch(/профиля нет/);
  });

  it('creates, changes and deletes own roles; a ready-made one comes back as it came; other keys of the file stay', () => {
    const file = path.join(settingsDir(), 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ chat_agent: 'antigravity' }));
    const own = createRole(save({ name: 'Безопасность', access: 'advice' }), file);
    expect(own.id).toMatch(/^[0-9a-f]{8}$/);
    expect(() => createRole(save({ name: 'безопасность' }), file)).toThrow(RoleRefusal);
    updateRole('designer', save({ enabled: true, model: 'opus' }), file);
    expect(readRoles(file).find((r) => r.id === 'designer')).toMatchObject({ enabled: true, model: 'opus', preset: 'designer' });
    expect(() => updateRole('designer', save({ name: 'Безопасность' }), file)).toThrow(/уже есть/);
    expect(deleteRole('designer', file)).toMatchObject({ reset: true });
    expect(readRoles(file).find((r) => r.id === 'designer')).toEqual(presetRole('designer'));
    expect(deleteRole(own.id, file)).toMatchObject({ reset: false });
    expect(readRoles(file).map((r) => r.id)).toEqual([...ROLE_PRESETS]);
    expect(() => deleteRole(own.id, file)).toThrow(/уже удалили/);
    expect(readSettingsRaw(file).chat_agent).toBe('antigravity');
  });
});

describe('the roles through the board’s server (T-293)', () => {
  let root: string;
  let home: string;
  let settingsFile: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  const saved = { ...process.env };
  const KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG'];

  beforeAll(async () => {
    root = makeRepo('qed-roles-');
    home = settingsDir();
    settingsFile = path.join(home, 'settings.json');
    fake = fakeRunner();
    const rulesRunner: Fake = {
      ...fake,
      run: async (args, opts) => {
        if (args.at(-1) !== 'role-rules') return fake.run(args, opts);
        const req = JSON.parse(String(opts?.stdin ?? '{}')) as { about?: string };
        if (req.about === 'сломай') return { code: 2, stdout: '', stderr: 'qed: условия роли не получены от opus' };
        return { code: 0, stdout: JSON.stringify({ when: `Когда ${req.about}`, not: 'Не тогда', handoff: 'Передать то', by: 'opus' }), stderr: '' };
      },
    };
    srv = await startServer({
      root,
      port: 0,
      runner: rulesRunner,
      staticDir: path.join(root, 'no-ui'),
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      picker: fakePicker(),
      models: new ModelsService({
        cwd: () => root,
        read: async () => ({ models: parseModels(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')))! }),
      }),
    });
    base = srv.url;
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  afterAll(async () => {
    await srv.close();
  });

  async function openParent(): Promise<string> {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const task = await api<CreateTaskResponse>(base, 'POST', ROUTES.tasks, { text: 'Экран настроек', noAi: true });
    expect(task.status, task.text).toBe(200);
    const opened = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: task.body.task.id });
    expect(opened.status, opened.text).toBe(201);
    return opened.body.session.session_id;
  }

  it('distinguishes an absent log from a read failure and never reports defaults for unreadable roles', async () => {
    const file = roleLogNextTo(settingsFile);
    const empty = await api<RoleLogResponse>(base, 'GET', ROUTES.roleLog);
    expect(empty.status).toBe(200);
    expect(empty.body.entries).toEqual([]);

    // A directory in place of a file fails reliably even as an administrator.
    fs.mkdirSync(file);
    try {
      const bad = await api<ErrorResponse>(base, 'GET', ROUTES.roleLog);
      expect(bad.status).toBe(500);
      expect(bad.body.error).toBe('Не удалось прочитать журнал');
    } finally {
      fs.rmdirSync(file);
    }

    const previous = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null;
    fs.writeFileSync(settingsFile, '{', 'utf8');
    try {
      expect((await api(base, 'GET', ROUTES.roles)).status).toBe(500);
    } finally {
      if (previous) fs.writeFileSync(settingsFile, previous);
      else fs.unlinkSync(settingsFile);
    }
    expect((await api(base, 'GET', ROUTES.roles)).status).toBe(200);
  });

  it('lists, saves, refuses and puts back the roles; writes the rules by the background model', async () => {
    const list = await api<RolesResponse>(base, 'GET', ROUTES.roles);
    expect(list.status).toBe(200);
    expect(list.body.roles.map((r) => r.id)).toEqual([...ROLE_PRESETS]);
    expect(list.body.log).toBe(roleLogNextTo(settingsFile));

    const bad = await api<ErrorResponse>(base, 'PUT', `${ROUTES.roles}/designer`, { ...save(), effort: 'ultra' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/^роль: уровень/);
    const missing = await api<ErrorResponse>(base, 'PUT', `${ROUTES.roles}/abcdef12`, save());
    expect(missing.status).toBe(404);

    const created = await api<RolesResponse>(base, 'POST', ROUTES.roles, save({ name: 'SQL и база', access: 'advice' }));
    expect(created.status, created.text).toBe(200);
    const own = created.body.roles.find((r) => r.name === 'SQL и база')!;
    expect(own.preset).toBeUndefined();
    const gone = await api<RolesResponse>(base, 'DELETE', `${ROUTES.roles}/${own.id}`);
    expect(gone.body.roles.some((r) => r.id === own.id)).toBe(false);

    const rules = await api<RoleRulesResponse>(base, 'POST', ROUTES.roleRules, { name: 'Дизайнер', about: 'новый экран', examples: ['экран настроек'], trigger: 'topic' });
    expect(rules.status, rules.text).toBe(200);
    expect(rules.body).toEqual({ when: 'Когда новый экран', not: 'Не тогда', handoff: 'Передать то', by: 'opus' });
    const empty = await api<ErrorResponse>(base, 'POST', ROUTES.roleRules, { name: 'x', about: '', examples: [] });
    expect(empty.status).toBe(400);
    const failed = await api<ErrorResponse>(base, 'POST', ROUTES.roleRules, { about: 'сломай' });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toBe('условия не получены: qed: условия роли не получены от opus');
  });

  it('calls a live subagent by a role: its model, level and rights, the badge on the plaque, a line in the journal; refuses an off role, one on the parent’s model, a role with --model', async () => {
    const log = roleLogNextTo(settingsFile);
    fs.rmSync(log, { force: true });
    const off = await api<RolesResponse>(base, 'PUT', `${ROUTES.roles}/designer`, save({ enabled: false, model: 'opus' }));
    expect(off.status, off.text).toBe(200);
    const parentId = await openParent();
    try {
      const refusedOff = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'дизайнер', prompt: 'Сверстай экран' });
      expect(refusedOff.status).toBe(409);
      expect(refusedOff.body.error).toBe('роль «Дизайнер (UI/UX)» пропущена: она выключена в настройках → сделай работу сам');

      await api(base, 'PUT', `${ROUTES.roles}/designer`, save({ enabled: true, model: 'opus', effort: 'high' }));
      await api(base, 'PUT', `${ROUTES.roles}/architect`, { ...save({ enabled: true }), name: 'Архитектор', trigger: 'architecture', access: 'advice', model: null });
      const withModel = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'designer', model: 'opus', prompt: 'x' });
      expect(withModel.status).toBe(400);
      const unknown = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'никто', prompt: 'x' });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toMatch(/^роли «никто» нет в настройках → включены: «Дизайнер \(UI\/UX\)», «Архитектор»/);
      // the parent runs on Claude Code's default model, as the architect: left out
      const same = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'architect', prompt: 'x' });
      expect(same.status).toBe(409);
      expect(same.body.error).toBe('роль «Архитектор» пропущена: сессия уже идёт на модели роли → сделай работу сам');

      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'designer', desc: 'Экран настроек', prompt: 'Сверстай экран настроек' });
      expect(started.status, started.text).toBe(201);
      expect(started.body.role).toBe('Дизайнер (UI/UX)');
      expect(started.body.session.subagent_role).toBe('Дизайнер (UI/UX)');
      const childId = started.body.session_id;
      expect(srv.app.chat.snapshot(parentId)!.agents.find((a) => a.id === childId)).toMatchObject({ role: 'Дизайнер (UI/UX)', description: 'Экран настроек' });

      const waitReq = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 40));
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        last_message: 'Свёрстан',
        payload: { last_assistant_message: 'Экран свёрстан' },
      });
      expect((await waitReq).body).toMatchObject({ status: 'done', result: 'Экран свёрстан' });

      const lines = readRoleCalls(log);
      expect(lines.map((l) => l.status)).toEqual(['done', 'skipped', 'skipped']);
      expect(lines[0]).toMatchObject({ role: 'designer', role_name: 'Дизайнер (UI/UX)', agent: 'claude', mode: 'edit', reason: 'Экран настроек', child: childId, result: 'Экран свёрстан', session: parentId });
      expect(lines[0].task).toMatch(/^T-\d{3}$/);
      expect(lines[0].task_title).toBe('Экран настроек');
      expect(lines[1]).toMatchObject({ role: 'architect', status: 'skipped', result: 'сессия уже идёт на модели роли' });
      expect(lines[1].model).toBe('Claude Code · модель по умолчанию · высокая');
      expect(lines[2].model).toBe('Claude Code · opus · высокая');
      const shown = await api<RoleLogResponse>(base, 'GET', ROUTES.roleLog);
      expect(shown.body.entries.map((e) => e.status)).toEqual(['done', 'skipped', 'skipped']);
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('T-302: skips default-model Designer when parent Claude session runs on chat_profile Opus 5.5 and logs non-empty model', async () => {
    const log = roleLogNextTo(settingsFile);
    fs.rmSync(log, { force: true });
    // Create Opus 5.5 profile and set it as default chat_profile
    const profRes = await api<{ profiles: Array<{ id: string; name: string }> }>(base, 'POST', ROUTES.profiles, {
      name: 'Основной',
      model: 'opus',
      level: 'max',
      prompt: '',
    });
    expect(profRes.status, profRes.text).toBe(200);
    const opusProf = profRes.body.profiles.find((p) => p.name === 'Основной')!;
    const setRes = await api(base, 'PATCH', ROUTES.settings, { chat_profile: opusProf.id });
    expect(setRes.status, setRes.text).toBe(200);
    await api(base, 'PUT', `${ROUTES.roles}/designer`, save({ enabled: true, model: null, profile: null, effort: 'high' }));

    const parentId = await openParent();
    try {
      expect(srv.app.sessions.get(parentId)?.profile).toBe(opusProf.id);
      const skipped = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        role: 'designer',
        desc: 'Новый экран',
        prompt: 'Сверстай экран',
      });
      expect(skipped.status).toBe(409);
      expect(skipped.body.error).toBe('роль «Дизайнер (UI/UX)» пропущена: сессия уже идёт на модели роли → сделай работу сам');
      const entries = readRoleCalls(log);
      expect(entries[0]).toMatchObject({ role: 'designer', status: 'skipped', result: 'сессия уже идёт на модели роли' });
      expect(entries[0].model).toBe('Claude Code · модель по умолчанию · высокая');
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      await api(base, 'PATCH', ROUTES.settings, { chat_profile: null });
      await api(base, 'DELETE', `${ROUTES.profiles}/${opusProf.id}`);
    }
  });

  it('runs a role of advice with default permissions and read-only restrictions and refuses another mode for it', async () => {
    await api(base, 'PUT', `${ROUTES.roles}/oracle`, { ...save({ enabled: true, model: 'opus' }), name: 'Оракул', trigger: 'stuck', access: 'advice' });
    const parentId = await openParent();
    const logFile = path.join(home, 'fake-claude.log');
    process.env.QED_FAKE_LOG = logFile;
    try {
      const wrong = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'oracle', mode: 'bypassPermissions', prompt: 'x' });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('роль «Оракул» только советует → без --mode или --mode read-only / sandbox');
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'oracle', prompt: 'Копай: проверены гипотезы A и B' });
      expect(started.status, started.text).toBe(201);
      expect(srv.app.subagents.isReadOnly(started.body.session_id)).toBe(true);
      expect(srv.app.subagents.accessLevelOf(started.body.session_id)).toBe('read-only');

      // Advice role also allows tightening to sandbox / plan
      const tightened = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, role: 'oracle', mode: 'sandbox', prompt: 'В песочнице' });
      expect(tightened.status, tightened.text).toBe(201);
      expect(srv.app.subagents.accessLevelOf(tightened.body.session_id)).toBe('sandbox');
      const deadline = Date.now() + 15_000;
      let line: { argv: string[] } | undefined;
      while (Date.now() < deadline && !line) {
        try {
          line = fs
            .readFileSync(logFile, 'utf8')
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => {
              try {
                return JSON.parse(l) as { argv: string[] };
              } catch {
                return null;
              }
            })
            .find((c): c is { argv: string[] } => !!c && Array.isArray(c.argv) && c.argv.includes(started.body.session_id) && c.argv.includes('--permission-mode'));
        } catch {
          /* not yet */
        }
        if (!line) await new Promise((r) => setTimeout(r, 50));
      }
      expect(line).toBeDefined();
      const argv = line!.argv;
      expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('default');
      expect(argv).not.toContain('plan');
      expect(argv).toEqual(expect.arrayContaining(['--model', 'opus']));
      const settingsJson = JSON.parse(argv[argv.indexOf('--settings') + 1]) as { permissions?: { deny?: string[] } };
      expect(settingsJson.permissions?.deny).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode', 'Write', 'Edit', 'NotebookEdit']));
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });
});
