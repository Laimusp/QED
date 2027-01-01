/**
 * HTTP + WS integration over a temporary copy of fixtures/repo. The `qed` CLI is replaced by an in-process
 * fake Runner (core/context commands live in other modules); `claude` is fixtures/fake-claude.mjs via QED_CLAUDE_BIN.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import headlessPkg from '@xterm/headless';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { WebSocket } from 'ws';
import type {
  AppState,
  TrustResponse,
  CreateSessionResponse,
  CreateSessionRequest,
  CreateTaskResponse,
  DeleteTaskResponse,
  ErrorResponse,
  HealthResponse,
  LinkWaitResponse,
  ModelsResponse,
  PatchTaskResponse,
  PickRepoResponse,
  ProjectPrefs,
  RecentReposResponse,
  ReleaseRun,
  ServerMessage,
  TaskResponse,
  SessionInfo,
  SettingsResponse,
} from '../shared/api.js';
import { DRAFT_TEXT_MAX, END_REASON_TASK_CLOSED, PINNED_MAX, TASK_TEXT_MAX, agentOf, chatHooks } from '../shared/api.js';
import { trustDeferred } from '../shared/deferred-trust.js';
import { commit, git, gitOk, initTestRepo, isRepo } from '../shared/git.js';
import {
  ensureGitignore,
  ensureLayout,
  listRecordsForTask,
  newTask,
  readRecord,
  readSession,
  readTask,
  releaseDir,
  sessionPath,
  setTaskStatus,
  taskPath,
  textSha,
  writeFileAtomic,
  writeRecord,
  writeRelease,
  writeReview,
  worktreePath,
  writeSession,
  writeTask,
} from '../shared/store.js';
import type { RunSelfResult } from '../shared/self.js';
import { TASK_STATUS_LABEL, taskRef } from '../shared/labels.js';
import { mskIso, startAtFull } from '../shared/startat.js';
import { DONE_MARKER_RE, nowIso, type DecisionRecord, type Task } from '../shared/schema.js';
import { STATE_SETTLE_MS } from './app.js';
import { journalFile } from './chat/paths.js';
import { DIAG_WHAT_MAX } from './diag.js';
import { isLiveState } from './graph.js';
import { ModelsService, parseModels } from './models.js';
import { readProjects } from './projects.js';
import type { FolderPicker, PickOptions, PickResult } from './picker.js';
import type { PtyManager } from './pty.js';
import type { Runner } from './runner.js';
import { resolveServeRoot, startServer, type RunningServer } from './serve.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { FakePty } from './chat-testkit.js';
import {
  FIXTURES,
  FAKE_CLAUDE,
  WIN,
  FAKE_LINKS,
  fakeRunner,
  fakePicker,
  connect,
  wsUpgradeStatus,
  isType,
  api,
  strip,
  makeRepo,
  type Fake,
  type FakePicker,
  type Conn,
} from './server-testkit.js';

describe('qed serve (HTTP + WS)', () => {
  const NONE = { agent_permissions: 'safe' as const, blocked_mcps: [], disabled_skills: [], board_subagents: true, subagent_delivery: 'events' as const, subagent_max_per_parent: 6, protect_home_root: true, projects_dir: null, artifacts_dir: null, git_skip_hooks: false, git_trust_directories: false, updates_enabled: true, update_source: null, auto_restart: true, time_zone: null, agy_bridge_family: null, chat_effort: null, link_model: null, link_effort: null, link_profile: null, chat_model: null, chat_profile: null, limit_sleep: false, idle_sleep: true, idle_sleep_minutes: 240, draft_sync: false, chat_loose: false, claude_notify: true, long_paste_file: true, long_paste_threshold: 1024, long_paste_mode: 'file' as const, answer_style: 'default', chat_agent: 'claude', task_agent: null, analysis_agent: null, project_chat_agent: null, loose_chat_agent: null, codex_model: null, codex_profile: null, codex_effort: null, codex_provider: null, link_agent: null, link_codex_model: null, link_codex_profile: null, link_codex_effort: null, agy_model: null, agy_profile: null, agy_effort: null, agy_provider: null, link_agy_model: null, link_agy_profile: null, link_agy_effort: null, limits_dynamic: true, limits_agent: null, limits_hidden_agents: [], limits_hidden_windows: {}, limits_header_windows: {}, discord_presence: false, discord_app_id: null, discord_project_whitelist: [], discord_games_extra: [], discord_games_ignore: [] };
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  let picker: FakePicker;
  let pty: FakePty;
  const logs: string[] = [];
  const conns: Conn[] = [];
  const savedEnv = { ...process.env };
  const ENV_KEYS = [
    'QED_CLAUDE_BIN',
    'QED_FAKE_SLEEP_MS',
    'QED_FAKE_LOG',
    'QED_PTY_CMD',
    'QED_PTY_ARGS',
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'QED_HOOK_SKIP',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'GIT_CEILING_DIRECTORIES',
    'GIT_TEST_ASSUME_DIFFERENT_OWNER',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'WT_SESSION',
    'WT_PROFILE_ID',
    'QED_HOME',
    'QED_TASK',
  ];

  beforeAll(async () => {
    // cyrillic in the repo path on purpose
    root = makeRepo('qed-сервер-');
    fake = fakeRunner();
    picker = fakePicker();
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: fake,
      pty: pty as unknown as PtyManager,
      staticDir: path.join(root, 'no-ui'),
      recentFile: path.join(root, 'recent.json'),
      // outside the repo: a test that writes it must not show up in git status of the fixture
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: (l) => void logs.push(l),
      picker,
      // the list of the real Claude Code 2.1.309, without starting it
      models: new ModelsService({ cwd: () => root, read: async () => ({ models: parseModels(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')))! }) }),
    });
    base = srv.url;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fake.failLink = false;
    fake.linkGate = null;
    fake.initPlain = false;
  });

  afterAll(async () => {
    for (const c of conns) c.close();
    await srv.close();
  });

  async function ws(query = '', headers?: Record<string, string>): Promise<Conn> {
    const c = await connect(`${base.replace('http', 'ws')}/ws${query}`, headers);
    conns.push(c);
    return c;
  }

  /** Switches `parallel.mode` in the repo's config.yaml and waits until the server applies it. */
  async function setMode(c: Conn, mode: 'worktree' | 'shared'): Promise<void> {
    const cfg = path.join(root, '.qed', 'config.yaml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/mode: (worktree|shared)/, `mode: ${mode}`));
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.config.parallel.mode === mode, 15_000);
  }

  it('POST /api/shutdown guards the last live session check before stopping for an update', async () => {
    const app = srv.app;
    const health = app.health();
    const status = vi.spyOn(app, 'health').mockReturnValue({ ...health, live: 1 });
    const stop = vi.spyOn(app, 'requestShutdown').mockReturnValue(false);
    try {
      for (const query of ['guard=idle', 'guard=idle&keep=1', 'guard=keep']) {
        expect((await api(base, 'POST', `/api/shutdown?${query}`)).status).toBe(409);
      }
      // Session appeared between accepting the request and flushing the reply.
      status.mockReturnValueOnce({ ...health, live: 0 });
      expect((await api(base, 'POST', '/api/shutdown?guard=idle')).status).toBe(202);
      await new Promise(resolve => setImmediate(resolve));
      expect(stop).not.toHaveBeenCalled();
      status.mockReturnValue({ ...health, live: 0 });
      expect((await api(base, 'POST', '/api/shutdown?guard=idle')).status).toBe(202);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledExactlyOnceWith(false));
    } finally {
      status.mockRestore();
      stop.mockRestore();
    }
  });

  it('GET /api/state: repo, 3 tasks, 2 records with summary, graph edges, no linking', async () => {
    const { status, body } = await api<AppState>(base, 'GET', '/api/state');
    expect(status).toBe(200);
    expect(body.repo).toMatchObject({ root, name: path.basename(root), branch: 'main' });
    expect(body.repo!.config.parallel.mode).toBe('shared');
    expect(body.tasks.map((t) => t.id)).toEqual(['T-001', 'T-002', 'T-003']);
    expect(body.records.map((r) => r.id)).toEqual(['D-2026-10-15-T001', 'D-2026-10-18-T002']);
    expect(body.records[0]).toMatchObject({ task: 'T-001', class: 1, status: 'accepted', stale: false, reusable: true });
    expect(body.records[0].summary).toMatch(/^Markdown-файл/);
    expect(body.graph.nodes.map((n) => n.id)).toEqual(['T-001', 'T-002', 'T-003']);
    expect(body.graph.edges).toEqual(expect.arrayContaining([{ from: 'T-002', to: 'T-001', kind: 'parent' }, { from: 'T-003', to: 'T-002', kind: 'depends_on' }]));
    expect(body.linking).toEqual([]);
    expect(body.recent).toEqual([root]);
    expect(body.sessions).toEqual([]);
  });

  it('GET /api/state?records=1 adds record nodes and decision edges', async () => {
    const { body } = await api<AppState>(base, 'GET', '/api/state?records=1');
    expect(body.graph.nodes.some((n) => n.kind === 'record' && n.id === 'D-2026-10-18-T002')).toBe(true);
    expect(body.graph.edges).toEqual(expect.arrayContaining([{ from: 'D-2026-10-18-T002', to: 'T-002', kind: 'decision' }]));
  });

  it('WS: state first, then errors for bad input', async () => {
    const c = await ws('?records=1');
    const st = await c.waitFor(isType('state'));
    expect(st.state.tasks).toHaveLength(3);
    expect(st.state.graph.nodes.some((n) => n.kind === 'record')).toBe(true);
    c.ws.send('{not json');
    expect((await c.waitFor(isType('error'))).message).toMatch(/JSON/);
    c.send({ type: 'fly', session: 'x' });
    expect((await c.waitFor(isType('error'))).message).toMatch(/неизвестный тип/);
    c.send({ type: 'attach', session: 'nope' });
    expect((await c.waitFor(isType('error'))).message).toMatch(/не найдена/);
    c.send({ type: 'input', session: 'nope', data: 'x' });
    expect((await c.waitFor(isType('error'))).message).toMatch(/не принимает ввод/);
  });

  it('POST /api/tasks creates a card (text after `--`), links in background, WS gets state(linking) + task + link-result', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Новая задача из UI', tags: ['ui', ' x '] });
    expect(r.status).toBe(200);
    expect(r.body.task).toMatchObject({ id: 'T-004', status: 'backlog', linked: false, tags: ['ui', 'x'] });
    expect(fake.calls).toContainEqual(['new', '--no-ai', '--json', '--tags', 'ui,x', '--repo', root, '--', 'Новая задача из UI']);
    // every client learns that the link is running (nit: linking is broadcast)
    const linking = await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.linking.includes('T-004'));
    expect(linking.state.linking).toEqual(['T-004']);
    const lr = await c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === 'T-004');
    expect(lr.ok).toBe(true);
    // the linked card is broadcast right before link-result — with the reasons the UI shows next to each link
    const linked = c.all.find((m): m is Extract<ServerMessage, { type: 'task' }> => m.type === 'task' && m.task.id === 'T-004' && m.task.linked);
    expect(linked?.task.parent).toBe('T-002');
    expect(linked?.task.link_reasons).toEqual({ 'T-002': 'тест', 'T-001': 'то же хранилище' });
    expect(readTask(root, 'T-004')).toMatchObject({ linked: true, parent: 'T-002', related: ['T-001'], link_reasons: { 'T-002': 'тест', 'T-001': 'то же хранилище' } });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.linking).toEqual([]);
  });

  it('R5: a task text starting with `-` reaches `qed new` as text, not as an option', async () => {
    const r = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: '-rf всё и сразу', noAi: true });
    expect(r.status, r.text).toBe(200);
    expect(r.body.task.title).toBe('-rf всё и сразу');
    expect(fake.calls.at(-1)).toEqual(['new', '--no-ai', '--json', '--repo', root, '--', '-rf всё и сразу']);
    await api(base, 'PATCH', `/api/tasks/${r.body.task.id}`, { action: 'drop', reason: 'тест' });
  });

  it('POST /api/tasks noAi skips linking; /link retries; failure arrives as link-result ok:false', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Без ИИ', noAi: true });
    expect(r.status).toBe(200);
    expect(r.body.task.id).toBe('T-006');
    await new Promise((res) => setTimeout(res, 200));
    expect(fake.calls.some((a) => a[0] === 'link' && a[1] === 'T-006')).toBe(false);
    fake.failLink = true;
    const l = await api<PatchTaskResponse>(base, 'POST', '/api/tasks/T-006/link');
    expect(l.status).toBe(200);
    expect(l.body.messages).toEqual(['ищу связи…']);
    const st = await api<AppState>(base, 'GET', '/api/state');
    expect(st.body.linking).toEqual(['T-006']);
    const lr = await c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === 'T-006');
    // the CLI lines reach the panel as they are (UI rule: server errors are shown verbatim)
    expect(lr).toEqual({ type: 'link-result', task: 'T-006', ok: false, error: 'T-006: Claude не ответил за 90 с' });
    expect(readTask(root, 'T-006').linked).toBe(false);
    expect((await api(base, 'POST', '/api/tasks', { text: '   ' })).status).toBe(400);
  });

  it('POST /api/tasks/:id/link with `repo` (`qed new` from a session): another project → 409, nothing starts; its own → the search runs', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const before = fake.calls.length;
    const other = await api<ErrorResponse>(base, 'POST', '/api/tasks/T-006/link', { repo: path.join(os.tmpdir(), 'другой-проект') });
    expect(other.status).toBe(409);
    expect(other.body.error).toMatch(/^на доске открыт другой проект/);
    expect((await api(base, 'POST', '/api/tasks/T-006/link', { repo: 42 })).status).toBe(400);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.linking).toEqual([]);
    expect(fake.calls.slice(before).some((a) => a[0] === 'link')).toBe(false);
    const own = await api<PatchTaskResponse>(base, 'POST', '/api/tasks/T-006/link', { repo: root });
    expect(own.status).toBe(200);
    expect(own.body.messages).toEqual(['ищу связи…']);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === 'T-006');
    expect(fake.calls.slice(before).filter((a) => a[0] === 'link' && a[1] === 'T-006')).toHaveLength(1);
  });

  it('PATCH /api/tasks/:id: start refused (409 + messages), force, pause, errors', async () => {
    const r1 = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-003', { action: 'start' });
    expect(r1.status).toBe(409);
    expect(r1.body.task.status).toBe('backlog');
    expect(r1.body.messages.join(' ')).toMatch(/T-002/);
    const r2 = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-003', { action: 'start', force: true });
    expect(r2.status).toBe(200);
    expect(r2.body.task.status).toBe('doing');
    expect(fake.calls.at(-1)).toEqual(['start', 'T-003', '--force', '--json', '--repo', root]);
    const beforeClose = fake.calls.length;
    expect((await api(base, 'POST', '/api/tasks/T-003/close', { repo: root + '-other' })).status).toBe(409);
    expect((await api(base, 'POST', '/api/tasks/T-003/close', { repo: root })).status).toBe(202);
    expect(fake.calls.slice(beforeClose).map((args) => args.slice(0, 3))).toEqual([['close-request', 'T-003', '--json'], ['close-request', 'T-003', '--poll']]);
    const r3 = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-003', { action: 'pause' });
    expect(r3.body.task.status).toBe('backlog');
    expect((await api(base, 'PATCH', '/api/tasks/T-003', { action: 'explode' })).status).toBe(400);
    expect((await api(base, 'PATCH', '/api/tasks/T-999', { action: 'start' })).status).toBe(404);
    expect((await api(base, 'PATCH', '/api/tasks/T-003', {})).status).toBe(400);
    const d = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-003', { action: 'done' });
    expect(d.status).toBe(409);
    expect(d.body.messages[0]).toMatch(/записи/);
    const dr = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-006', { action: 'drop', reason: 'не нужна' });
    expect(dr.status).toBe(200);
    expect(dr.body.task.status).toBe('dropped');
  });

  it('DELETE /api/tasks/:id: the live session closes first, then `qed delete` in the main checkout; the boards get task-removed; its journals go', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const savedHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-home-'));
    try {
      const c = await ws();
      await c.waitFor(isType('state'));
      const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Удалить меня', noAi: true });
      const id = made.body.task.id;
      const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id, cols: 80, rows: 10 });
      expect(r.status, r.text).toBe(201);
      const sid = r.body.session.session_id;
      await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && (m.session.pid ?? 0) > 0);
      // what Claude Code would keep of it: the journal and its agents' folder; another conversation's journal stays
      const journal = journalFile(root, sid);
      const agents = path.join(journal.slice(0, -'.jsonl'.length), 'subagents');
      const other = journalFile(root, '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f');
      fs.mkdirSync(agents, { recursive: true });
      fs.writeFileSync(journal, '{}\n');
      fs.writeFileSync(other, '{}\n');

      const del = await api<DeleteTaskResponse>(base, 'DELETE', `/api/tasks/${id}`);
      expect(del.status, del.text).toBe(200);
      expect(del.body).toEqual({ id, messages: [`${taskRef(id, 'Удалить меня')} удалена насовсем`] });
      expect(fake.calls.at(-1)).toEqual(['delete', id, '--json', '--repo', root]);
      expect(srv.app.pty.isLive(sid)).toBe(false);
      await c.waitFor((m): m is Extract<ServerMessage, { type: 'task-removed' }> => m.type === 'task-removed' && m.id === id);
      expect(fs.existsSync(journal)).toBe(false);
      expect(fs.existsSync(path.dirname(agents))).toBe(false);
      expect(fs.existsSync(other)).toBe(true);
      const st = await api<AppState>(base, 'GET', '/api/state');
      expect(st.body.tasks.some((t) => t.id === id)).toBe(false);
      expect(st.body.sessions.some((x) => x.session_id === sid)).toBe(false);

      // a cancelled task stays: 409 before any CLI call; no task — 404; a malformed number — 400
      const gone = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Отменённая', noAi: true });
      writeTask(root, { ...readTask(root, gone.body.task.id), status: 'dropped' });
      const calls = fake.calls.length;
      const refused = await api<ErrorResponse>(base, 'DELETE', `/api/tasks/${gone.body.task.id}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/отменена — удалить можно только задачу из очереди или в работе$/);
      expect(fake.calls.length).toBe(calls);
      expect((await api(base, 'DELETE', '/api/tasks/T-999')).status).toBe(404);
      expect((await api(base, 'DELETE', '/api/tasks/x')).status).toBe(400);
    } finally {
      if (savedHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = savedHome;
    }
  });

  it('a closing the board runs: the release follows in the background from where qed done says; a failure is a toast', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть с выкладкой', noAi: true });
    const id = made.body.task.id;
    writeTask(root, { ...readTask(root, id), status: 'doing' });
    const recId = `D-2026-10-25-${id.replace('-', '')}`;
    const recFile = path.join(root, '.qed', 'decisions', `${recId}.md`);
    writeFileAtomic(
      recFile,
      `---
id: ${recId}
task: ${id}
date: 2026-10-25
title: "Выкладка после закрытия"
class: 0
status: accepted
supersedes: []
files: []
keywords: [выкладка]
reusable: false
revisit_when: ""
model: test
confidence: medium
human_reviewed: false
---
## Решение
тест
`,
    );
    fake.releaseBase = 'abc123';
    fake.failRelease = true;
    try {
      const d = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'done' });
      expect(d.status, d.text).toBe(200);
      expect(fake.calls.find((a) => a[0] === 'done' && a[1] === id)).toContain('--defer-release');
      await vi.waitFor(() => expect(fake.calls.some((a) => a[0] === 'release')).toBe(true));
      expect(fake.calls.find((a) => a[0] === 'release')).toEqual(['release', 'run', id, '--json', '--repo', root, '--merge-base', 'abc123']);
      const toast = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && /не выложен/.test(m.message));
      expect(toast.message).toBe(`${taskRef(id, 'Закрыть с выкладкой')}: ветка влита, но проект не выложен: шаг «сборка» — код выхода 1`);
    } finally {
      delete fake.releaseBase;
      delete fake.failRelease;
      fs.rmSync(recFile, { force: true });
    }
  });

  it('POST /hook/agents: the rows of the agents panel of a board pty reach every board with its session; 0 or an exit takes them away', async () => {
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', 'setInterval(() => {}, 1000)']);
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 120, rows: 11 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const rowsOf = (n: number | undefined) => (m: ServerMessage): m is Extract<ServerMessage, { type: 'session' }> =>
      m.type === 'session' && m.session.session_id === id && m.session.agent_rows === n;
    // the terminal is told by QED_SESSION of its pty, whatever id Claude Code goes by (after /clear — another one)
    const told = await api<{ ok: boolean }>(base, 'POST', '/hook/agents', { session_id: '0c0c0c0c-0000-4000-8000-00000000000a', qed_session: id, rows: 2 });
    expect(told.status, told.text).toBe(200);
    expect(told.body).toEqual({ ok: true });
    expect((await c.waitFor(rowsOf(2))).session.state).toBe('starting');
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === id)!.agent_rows).toBe(2);
    // by Claude Code's own id too, when the env has no QED_SESSION
    await api(base, 'POST', '/hook/agents', { session_id: id, rows: 3 });
    await c.waitFor(rowsOf(3));
    // the panel is empty: the field goes
    await api(base, 'POST', '/hook/agents', { qed_session: id, rows: 0 });
    const none = await c.waitFor(rowsOf(undefined));
    expect('agent_rows' in none.session).toBe(false);
    // a session the board did not start has no terminal here: nothing changes, no error for the command
    const sid = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e';
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: 'T-002', cwd: root, payload: {} });
    expect((await api(base, 'POST', '/hook/agents', { session_id: sid, rows: 1 })).status).toBe(200);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === sid)).not.toHaveProperty('agent_rows');
    // bodies that are not from the command
    for (const body of [{ rows: 1 }, { session_id: id }, { session_id: id, rows: -1 }, { session_id: id, rows: 1.5 }, { session_id: id, rows: 1001 }, { session_id: '../x', rows: 1 }, [1]])
      expect((await api(base, 'POST', '/hook/agents', body)).status, JSON.stringify(body)).toBe(400);
    expect((await api(base, 'GET', '/hook/agents')).status).toBe(405);
    // the pty exits with its rows on: the ended session has none
    await api(base, 'POST', '/hook/agents', { qed_session: id, rows: 1 });
    await c.waitFor(rowsOf(1));
    srv.app.pty.kill(id);
    const ended = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'ended', 15_000);
    expect('agent_rows' in ended.session).toBe(false);
    expect((await api(base, 'POST', '/hook/agents', { qed_session: id, rows: 1 })).status).toBe(200);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === id)).not.toHaveProperty('agent_rows');
    await api(base, 'DELETE', `/api/sessions/${id}`);
    await api(base, 'DELETE', `/api/sessions/${sid}`);
  });

  it('POST /hook: unknown (manual) session appears, states follow events, task survives null', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const sid = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const h1 = await api<{ ok: boolean; session: SessionInfo }>(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: 'T-002', cwd: root, payload: { prompt: '/task T-002' } });
    expect(h1.status).toBe(200);
    expect(h1.body.session).toMatchObject({ session_id: sid, task: 'T-002', state: 'running', cols: 0, rows: 0, worktree: false });
    const m1 = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid);
    expect(m1.session.state).toBe('running');
    await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: null, cwd: root, payload: { last_assistant_message: 'Посмотрел кэш: TTL 30 с. Какой ставим?' } });
    const m2 = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && m.session.state === 'waiting');
    expect(m2.session.task).toBe('T-002');
    expect(m2.session.last_message).toMatch(/^Посмотрел/);
    // a hook without last_ask (older `qed hook`): the server takes the question from the message itself
    expect(m2.session.last_ask).toBe('Посмотрел кэш: TTL 30 с. Какой ставим?');
    await api(base, 'POST', '/hook', { event: 'notification', session_id: sid, task: null, cwd: root, payload: { notification_type: 'permission_prompt' }, state: 'needs_input' });
    const st = await api<AppState>(base, 'GET', '/api/state');
    expect(st.body.sessions.find((s) => s.session_id === sid)).toMatchObject({ state: 'needs_input', task: 'T-002', last_ask: 'Посмотрел кэш: TTL 30 с. Какой ставим?' });
    expect(st.body.graph.nodes.find((n) => n.id === 'T-002')!.live).toBe('needs_input');
    // the user answers → the question is gone (also from what the next WS client gets)
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: null, cwd: root, payload: { prompt: '60' }, last_ask: '' });
    const m4 = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && m.session.state === 'running');
    expect('last_ask' in m4.session).toBe(false);
    // a Stop whose hook says «asks nothing» ('') wins over a «?» in the message
    await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: null, cwd: root, payload: { last_assistant_message: 'Поставил 60 с. Проверить ещё раз?' }, last_ask: '' });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === sid)).not.toHaveProperty('last_ask');
    // the turn ends with a subagent still running: «ждёт субагентов», live on the board and the graph; it reports back → running
    const subagent = { id: 'a1', type: 'subagent', status: 'running', description: 'Где считается TTL', agent_type: 'Explore' };
    await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: null, cwd: root, payload: { last_assistant_message: 'Жду субагента.', background_tasks: [subagent] }, state: 'background', last_ask: '' });
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && m.session.state === 'background');
    const sb = await api<AppState>(base, 'GET', '/api/state');
    expect(sb.body.sessions.find((s) => s.session_id === sid)).toMatchObject({ state: 'background', last_message: 'Жду субагента.' });
    expect(sb.body.graph.nodes.find((n) => n.id === 'T-002')!.live).toBe('background');
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: null, cwd: root, payload: { prompt: '<task-notification>a1</task-notification>' }, state: 'running', last_ask: '' });
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && m.session.state === 'running');
    // attach to a hook-only session is refused: the task by number and title, no session id
    c.send({ type: 'attach', session: sid });
    const refusedAttach = (await c.waitFor(isType('error'))).message;
    expect(refusedAttach).toBe('T-002 «Кэш ответов API»: терминал не показать — сессию запустили в отдельном окне, не с доски');
    await api(base, 'POST', '/hook', { event: 'session-end', session_id: sid, task: null, cwd: root, payload: { reason: 'prompt_input_exit' } });
    const m3 = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && m.session.state === 'ended');
    expect(m3.session.end_reason).toBe('prompt_input_exit');
    expect((await api(base, 'POST', '/hook', { event: 'bogus', session_id: sid })).status).toBe(400);
    expect((await api(base, 'GET', '/hook')).status).toBe(405);
    // DELETE forgets it
    expect((await api(base, 'DELETE', `/api/sessions/${sid}`)).status).toBe(200);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session-removed' }> => m.type === 'session-removed' && m.id === sid);
  });

  it('POST /api/diag writes the board’s stall events to ~/.qed/diag.jsonl (QED_HOME), the rest is dropped', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-home-'));
    process.env.QED_HOME = home;
    const events = [
      { kind: 'frame-gap', at: '2026-10-22T18:00:00.000Z', ms: 3200.7 },
      { kind: 'webgl-lost', at: 'вчера', session: 'abc' },
      { kind: 'bogus' },
      5,
      { kind: 'board-load', at: '2026-10-24T01:41:41.000Z', ms: 24310.4, page: 22100.6, kb: 1290.2, device: 'чужое' },
      { kind: 'board-load', at: '2026-10-24T01:41:42.000Z', ms: 900, page: -1, kb: 'много' },
    ];
    const r = await api(base, 'POST', '/api/diag', { events });
    expect(r.status, r.text).toBe(204);
    const lines = fs.readFileSync(path.join(home, 'diag.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toEqual({ kind: 'frame-gap', at: '2026-10-22T18:00:00.000Z', ms: 3201, from: 'board' });
    expect(lines[1]).toMatchObject({ kind: 'webgl-lost', session: 'abc', from: 'board' });
    expect(Date.parse(lines[1].at)).not.toBeNaN(); // a bad time becomes the time of arrival
    // how long a page took to show the board; the board on the PC is not a device (a `device` sent by the page is dropped)
    expect(lines[2]).toEqual({ kind: 'board-load', at: '2026-10-24T01:41:41.000Z', ms: 24310, page: 22101, kb: 1290, from: 'board' });
    expect(lines[3]).toEqual({ kind: 'board-load', at: '2026-10-24T01:41:42.000Z', ms: 900, from: 'board' });
    expect((await api(base, 'POST', '/api/diag', { nope: 1 })).status).toBe(400);
    expect((await api(base, 'POST', '/api/diag', { events: [] }, undefined, { Origin: 'http://evil.example' })).status).toBe(403);
  });

  it('T-208: a long task and a frame gap keep what the board was doing (`what`, cut to DIAG_WHAT_MAX), other kinds drop it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-home-'));
    process.env.QED_HOME = home;
    const what = 'frame 557ms script 363 · steps ws:state 1025K 362ms · tasks 172';
    const events = [
      { kind: 'long-task', at: '2026-11-07T12:07:55.968Z', ms: 5500, what },
      { kind: 'frame-gap', at: '2026-11-07T12:07:55.970Z', ms: 5441, what: 'x'.repeat(2000) },
      { kind: 'webgl-lost', at: '2026-11-07T12:08:00.000Z', session: 'abc', what },
      { kind: 'long-task', at: '2026-11-07T12:09:00.000Z', ms: 800, what: '   ' },
      // T-227: back after a while hidden — how long the board showed only what it had, and how the connection came back
      { kind: 'wake', at: '2026-11-17T05:00:00.000Z', ms: 640, what: 'hidden 312s socket open spare' },
    ];
    const r = await api(base, 'POST', '/api/diag', { events });
    expect(r.status, r.text).toBe(204);
    const lines = fs.readFileSync(path.join(home, 'diag.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ kind: 'long-task', at: '2026-11-07T12:07:55.968Z', ms: 5500, what, from: 'board' });
    expect(lines[1].what).toHaveLength(DIAG_WHAT_MAX);
    expect(lines[2]).not.toHaveProperty('what');
    expect(lines[3]).not.toHaveProperty('what');
    expect(lines[4]).toEqual({ kind: 'wake', at: '2026-11-17T05:00:00.000Z', ms: 640, what: 'hidden 312s socket open spare', from: 'board' });
  });

  it('settings: GET shows the inherited effort, PATCH saves the choice, the next session runs with it in CLAUDE_CODE_EFFORT_LEVEL', async () => {
    const file = srv.app.settingsFile;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'max'; // what the owner's Windows environment pins
    const effortOfNewSession = async (): Promise<string> => {
      const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 200, rows: 30 });
      expect(r.status, r.text).toBe(201);
      const id = r.body.session.session_id;
      const env = pty.spawned.at(-1)!.env;
      await api(base, 'DELETE', `/api/sessions/${id}`);
      return env.CLAUDE_CODE_EFFORT_LEVEL ?? 'none';
    };
    // the fixture's config.yaml has no link_* keys: linking takes the defaults (opus, medium) while nothing is chosen
    const LINK = { model: 'opus', effort: 'medium' };
    try {
      const fresh = await api<SettingsResponse>(base, 'GET', '/api/settings');
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({
        settings: NONE,
        system_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        inherited_effort: 'max',
        link_inherited: LINK,
        effective_projects_dir: expect.any(String),
        effective_artifacts_dir: expect.any(String),
        session_agents: expect.arrayContaining(['claude']),
      });
      expect(await effortOfNewSession()).toBe('max'); // nothing chosen: the session inherits the server's value

      const set = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { chat_effort: 'medium' });
      expect(set.status, set.text).toBe(200);
      expect(set.body).toEqual({ ...fresh.body, settings: { ...NONE, chat_effort: 'medium' } });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ chat_effort: 'medium' });
      expect((await api<SettingsResponse>(base, 'GET', '/api/settings')).body.settings.chat_effort).toBe('medium');
      expect(await effortOfNewSession()).toBe('medium'); // no restart: the choice reaches the next session

      // a refused update changes nothing
      for (const bad of [{ chat_effort: 'ultra' }, { chat_effort: 3 }, { theme: 'light' }, [1], { link_effort: 'auto' }, { link_model: 'opus 5' }]) {
        const r = await api<ErrorResponse>(base, 'PATCH', '/api/settings', bad);
        expect(r.status, JSON.stringify(bad)).toBe(400);
        expect(r.body.error).toMatch(/^настройки: /);
      }
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ chat_effort: 'medium' });
      expect((await api(base, 'PATCH', '/api/settings', { chat_effort: 'low' }, undefined, { Origin: 'http://evil.example' })).status).toBe(403);

      // null = not chosen again: the key leaves the file, the session inherits once more
      const cleared = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { chat_effort: null });
      expect(cleared.body.settings.chat_effort).toBeNull();
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({});
      expect(await effortOfNewSession()).toBe('max');
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('only a valid change to the update policy invalidates previous offers', async () => {
    const changed = vi.spyOn(srv.app.update, 'settingsChanged');
    try {
      expect((await api(base, 'PATCH', '/api/settings', { update_source: 'invalid' })).status).toBe(400);
      expect((await api(base, 'PATCH', '/api/settings', { time_zone: 'Asia/Tokyo' })).status).toBe(200);
      expect(changed).not.toHaveBeenCalled();
      const saved = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { updates_enabled: false });
      expect(saved.body.settings).toMatchObject({ updates_enabled: false, time_zone: 'Asia/Tokyo' });
      expect(changed).toHaveBeenCalledTimes(1);
      const source = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { update_source: 'example/board' });
      expect(source.body.settings).toMatchObject({ updates_enabled: false, update_source: 'example/board' });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      changed.mockRestore();
      fs.rmSync(srv.app.settingsFile, { force: true });
    }
  });

  it('models: GET /api/models gives Claude Code’s list; the model of linking is one of it, saved with its effort', async () => {
    const file = srv.app.settingsFile;
    try {
      const list = await api<ModelsResponse>(base, 'GET', '/api/models');
      expect(list.status, list.text).toBe(200);
      expect(list.body.models.map((m) => m.value).slice(0, 5)).toEqual(['default', 'opus', 'fable', 'sonnet', 'haiku']);
      expect(list.body.problem).toBeUndefined();
      expect(list.body.models.find((m) => m.value === 'claude-haiku-4-5-20251001')).toEqual({ value: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', resolved: 'claude-haiku-4-5-20251001', efforts: [] });
      expect((await api(base, 'GET', '/api/models', undefined, undefined, { Origin: 'http://evil.example' })).status).toBe(403);

      const unknown = await api<ErrorResponse>(base, 'PATCH', '/api/settings', { link_model: 'claude-old-1' });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toBe('настройки: модели claude-old-1 нет в списке Claude Code — выбери из списка');
      expect(fs.existsSync(file)).toBe(false);

      logs.length = 0;
      const set = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { link_model: 'claude-opus-4-6', link_effort: 'high' });
      expect(set.status, set.text).toBe(200);
      expect(set.body.settings).toEqual({ ...NONE, link_model: 'claude-opus-4-6', link_effort: 'high' });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ link_model: 'claude-opus-4-6', link_effort: 'high' });
      expect(logs).toEqual(expect.arrayContaining(['модель названий и связей: claude-opus-4-6', 'глубина размышлений названий и связей: высокая']));
      expect(logs.some((l) => l.startsWith('глубина размышлений новых сессий'))).toBe(false); // only what changed is logged

      const cleared = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { link_model: null, link_effort: null });
      expect(cleared.body.settings).toEqual(NONE);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({});
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('T-351: PATCH /api/settings disabled_skills rejects core skills, syncs Claude/Codex skill files without touching skills/, clears command cache and restores on enable', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-skills-srv-'));
    const claudeHome = path.join(tmp, 'claude');
    const settingsFile = path.join(tmp, 'settings.json');
    const { syncClaudeSkills } = await import('../shared/skills.js');
    const { codexSkillRoots, qedSkillsDir } = await import('./codex/session.js');
    const { PACKAGE_ROOT } = await import('../shared/self.js');
    // Seed an installed Claude Code home as `qed install` does
    syncClaudeSkills({ claudeHome, disabledSkills: [] });
    expect(fs.existsSync(path.join(claudeHome, 'skills', 'qed-visual', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(claudeHome, 'output-styles', 'qed-sdvg.md'), 'utf8')).toContain('/qed-visual');

    const s2 = await startServer({
      root,
      port: 0,
      runner: fake,
      staticDir: null,
      watch: false,
      mergeRetryMs: 0,
      recentFile: path.join(tmp, 'recent.json'),
      settingsFile,
      claudeHome,
      log: () => {},
    });
    const clearSpy = vi.spyOn(s2.app.commands, 'clear');
    try {
      expect((await api<SettingsResponse>(s2.url, 'GET', '/api/settings')).body.settings.disabled_skills).toEqual([]);

      // Core skills cannot be disabled
      const badCore = await api<ErrorResponse>(s2.url, 'PATCH', '/api/settings', { disabled_skills: ['qed-task'] });
      expect(badCore.status).toBe(400);
      expect(badCore.body.error).toContain('/qed-task');
      expect(clearSpy).not.toHaveBeenCalled();

      // Disable qed-visual: removed from Claude home + SDVG style + Codex stage, source skills/ untouched
      const off = await api<SettingsResponse>(s2.url, 'PATCH', '/api/settings', { disabled_skills: ['qed-visual'] });
      expect(off.status, off.text).toBe(200);
      expect(off.body.settings.disabled_skills).toEqual(['qed-visual']);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(claudeHome, 'skills', 'qed-visual'))).toBe(false);
      expect(fs.existsSync(path.join(claudeHome, 'skills', 'qed-task', 'SKILL.md'))).toBe(true);
      expect(fs.readFileSync(path.join(claudeHome, 'output-styles', 'qed-sdvg.md'), 'utf8')).not.toMatch(/qed-visual/i);
      const codexStage = path.join(path.dirname(settingsFile), 'codex-skills');
      expect(fs.existsSync(path.join(codexStage, 'qed-visual'))).toBe(false);
      expect(fs.existsSync(path.join(codexStage, 'qed-task', 'SKILL.md'))).toBe(true);
      // Package source files and templates are never deleted
      expect(fs.existsSync(path.join(PACKAGE_ROOT, 'skills', 'qed-visual', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(PACKAGE_ROOT, 'skills', 'qed-visual', 'templates'))).toBe(true);

      // Re-enable qed-visual: restored in Claude home + SDVG style, Codex returns to package skills/, settings file empty
      const on = await api<SettingsResponse>(s2.url, 'PATCH', '/api/settings', { disabled_skills: [] });
      expect(on.status, on.text).toBe(200);
      expect(on.body.settings.disabled_skills).toEqual([]);
      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(path.join(claudeHome, 'skills', 'qed-visual', 'SKILL.md'))).toBe(true);
      expect(fs.readFileSync(path.join(claudeHome, 'output-styles', 'qed-sdvg.md'), 'utf8')).toContain('/qed-visual');
      expect(codexSkillRoots(on.body.settings.disabled_skills, { stageDir: codexStage })).toEqual([qedSkillsDir()]);
      expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toEqual({ disabled_skills: [] });
    } finally {
      clearSpy.mockRestore();
      await s2.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T-364: PATCH /api/settings persists limits visibility/pins and broadcasts live settings over WebSocket', async () => {
    const file = srv.app.settingsFile;
    const client = await ws();
    await client.waitFor(isType('state'));
    try {
      const patch = {
        limits_hidden_agents: ['claude'] as const,
        limits_hidden_windows: { antigravity: ['five_hour:Claude и GPT', 'seven_day:Claude и GPT'] },
        limits_header_windows: { antigravity: ['five_hour:Gemini', 'seven_day:Gemini'] },
      };
      const r = await api<SettingsResponse>(base, 'PATCH', '/api/settings', patch);
      expect(r.status, r.text).toBe(200);
      expect(r.body.settings.limits_hidden_agents).toEqual(['claude']);
      expect(r.body.settings.limits_hidden_windows).toEqual(patch.limits_hidden_windows);
      expect(r.body.settings.limits_header_windows).toEqual(patch.limits_header_windows);

      const pushed = await client.waitFor(isType('settings'));
      expect(pushed.settings.settings.limits_hidden_agents).toEqual(['claude']);
      expect(pushed.settings.settings.limits_hidden_windows).toEqual(patch.limits_hidden_windows);
      expect(pushed.settings.settings.limits_header_windows).toEqual(patch.limits_header_windows);

      const got = await api<SettingsResponse>(base, 'GET', '/api/settings');
      expect(got.status).toBe(200);
      expect(got.body.settings.limits_hidden_agents).toEqual(['claude']);
      expect(got.body.settings.limits_header_windows).toEqual(patch.limits_header_windows);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('T-148: drafts of the chat field — off by default; on: a draft goes to the other boards, its own board gets an ack, a new board gets them all; off forgets them', async () => {
    const file = srv.app.settingsFile;
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', "process.stdout.write('x')"]);
    const isDraft = (m: ServerMessage): m is Extract<ServerMessage, { type: 'draft' }> => m.type === 'draft';
    const ackOf = (id: string) => (m: ServerMessage) => m.type === 'draft-ack' && m.session === id;
    const a = await ws();
    const b = await ws();
    // after `state`, off: nothing to show, nothing to send
    await a.waitFor(isType('state'));
    expect(await a.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: false, drafts: {} });
    expect(await b.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: false, drafts: {} });
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 120, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    try {
      // off: an old board's draft is acked and kept by nobody
      a.send({ type: 'draft', session: id, text: 'не дойдёт' });
      await a.wait(ackOf(id));
      expect(srv.app.drafts.snapshot()).toEqual({ on: false, drafts: {} });

      logs.length = 0;
      const on = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { draft_sync: true });
      expect(on.status, on.text).toBe(200);
      expect(on.body.settings.draft_sync).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ draft_sync: true });
      expect(logs).toContain('черновик поля чата на всех устройствах: включён');
      expect(await a.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: true, drafts: {} });
      expect(await b.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: true, drafts: {} });

      a.send({ type: 'draft', session: id, text: 'привет с телефона' });
      expect(await b.waitFor(isDraft)).toEqual({ type: 'draft', session: id, text: 'привет с телефона' });
      await a.wait(ackOf(id));
      // the same text again: acked, told to nobody
      a.send({ type: 'draft', session: id, text: 'привет с телефона' });
      await a.wait(ackOf(id));
      // a board that connects now gets every draft
      const c = await ws();
      await c.waitFor(isType('state'));
      expect(await c.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: true, drafts: { [id]: 'привет с телефона' } });
      // sent on the PC: '' goes to the others and stays — a board offline till now empties its field too
      b.send({ type: 'draft', session: id, text: '' });
      expect(await a.waitFor(isDraft)).toEqual({ type: 'draft', session: id, text: '' });
      expect(await c.waitFor(isDraft)).toEqual({ type: 'draft', session: id, text: '' });
      await b.wait(ackOf(id));
      expect(srv.app.drafts.snapshot().drafts).toEqual({ [id]: '' });
      // the sender never hears its own text back
      expect(b.all.filter(isDraft)).toEqual([{ type: 'draft', session: id, text: 'привет с телефона' }]);

      // a session the server does not know: acked, kept by nobody; a text too long or not text — refused in words
      a.send({ type: 'draft', session: 'нет-такой', text: 'x' });
      await a.wait(ackOf('нет-такой'));
      expect(Object.keys(srv.app.drafts.snapshot().drafts)).toEqual([id]);
      a.send({ type: 'draft', session: id, text: 'x'.repeat(DRAFT_TEXT_MAX + 1) });
      expect(await a.waitFor(isType('error'))).toEqual({ type: 'error', message: `черновик длиннее ${DRAFT_TEXT_MAX} символов` });
      a.send({ type: 'draft', session: id, text: 5 });
      expect(await a.waitFor(isType('error'))).toEqual({ type: 'error', message: 'черновик: поле text должно быть строкой' });

      // the session goes: its draft too
      a.send({ type: 'draft', session: id, text: 'останется?' });
      await b.waitFor(isDraft);
      expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
      expect(srv.app.drafts.snapshot().drafts).toEqual({});

      // off: every board learns it, the server keeps none
      a.send({ type: 'draft', session: id, text: 'перед выключением' });
      await a.wait(ackOf(id));
      const off = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { draft_sync: false });
      expect(off.body.settings.draft_sync).toBe(false);
      expect(await b.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: false, drafts: {} });
      expect(await c.waitFor(isType('drafts'))).toEqual({ type: 'drafts', on: false, drafts: {} });
      expect(srv.app.drafts.enabled).toBe(false);
    } finally {
      await api(base, 'DELETE', `/api/sessions/${id}`);
      await api(base, 'PATCH', '/api/settings', { draft_sync: false });
      fs.rmSync(file, { force: true });
    }
  });

  it('worktree mode: every task starts in .qed/wt/<task>, the first one too; overlay shows its card', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    try {
      await worktreeModeScenario(c);
    } finally {
      await setMode(c, 'shared');
    }
  });

  it('worktree mode: the board starts a task before it opens the session (drag to «В работе») — the task still gets its worktree', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    try {
      const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Начата доской до сессии', noAi: true });
      const id = made.body.task.id;
      // what the board does: PATCH start (in the main checkout, no worktree yet), then POST /api/sessions
      expect((await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'start' })).status).toBe(200);
      expect(readTask(root, id).status).toBe('doing');
      const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
      expect(opened.status, opened.text).toBe(201);
      const wt = path.join(root, '.qed', 'wt', id);
      expect(opened.body.session).toMatchObject({ task: id, worktree: true, cwd: wt });
      expect(fake.calls.at(-1)).toEqual(['start', id, '--session', opened.body.session.session_id, '--json', '--repo', wt]);
      // its session ran in the worktree: opened again, it goes there too
      await api(base, 'DELETE', `/api/sessions/${opened.body.session.session_id}`);
      const again = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
      expect(again.body.session).toMatchObject({ worktree: true, cwd: wt });
      await api(base, 'DELETE', `/api/sessions/${again.body.session.session_id}`);
    } finally {
      await setMode(c, 'shared');
    }
  });

  it('T-213: the board’s session answers at once — worktree, `qed start` and Claude Code follow; a refused start answers as before; closed while made — no Claude Code', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    const live: string[] = [];
    const make = async (text: string) => (await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text, noAi: true })).body.task.id;
    const open = (task: string) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', '/api/sessions', { task, background: true });
    const startOf = (id: string) => fake.calls.filter((a) => a[0] === 'start' && a[1] === id);
    const waitUntil = async (check: () => boolean) => {
      for (const end = Date.now() + 15_000; !check() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
      expect(check()).toBe(true);
    };
    let release = (): void => undefined;
    try {
      // the start held: what the answer is before the worktree is there and Claude Code runs
      const id = await make('Открыть без ожидания');
      fake.gates.start = new Promise<void>((r) => (release = r));
      const opened = await open(id);
      expect(opened.status, opened.text).toBe(201);
      const sid = opened.body.session.session_id;
      live.push(sid);
      const wt = path.join(root, '.qed', 'wt', id);
      expect(opened.body.session).toMatchObject({ task: id, state: 'starting', worktree: true, cwd: wt });
      await c.wait((m) => m.type === 'session' && m.session.session_id === sid);
      // a terminal attached meanwhile gets no error; a second click — the same session, not a second Claude Code
      c.send({ type: 'attach', session: sid });
      await c.wait((m) => m.type === 'term-scrollback' && m.session === sid);
      const again = await open(id);
      expect(again.status).toBe(200);
      expect(again.body.session.session_id).toBe(sid);
      await waitUntil(() => startOf(id).length === 1);
      // no file of the session yet — not in the main checkout either
      expect(fs.existsSync(path.join(root, '.qed', 'sessions', `${sid}.json`))).toBe(false);
      expect(fs.existsSync(path.join(wt, '.qed', 'sessions', `${sid}.json`))).toBe(false);
      delete fake.gates.start;
      release();
      // Claude Code runs: the terminal attached before gets its screen anew, the session file is in the worktree
      await c.wait((m) => m.type === 'term-scrollback' && m.session === sid, 15_000);
      expect(startOf(id)).toEqual([['start', id, '--session', sid, '--json', '--repo', wt]]);
      expect(fs.existsSync(path.join(wt, '.qed', 'sessions', `${sid}.json`))).toBe(true);
      expect(c.all.filter((m) => m.type === 'error')).toEqual([]);

      // a start refused anyway (T-002, a dependency in work): answered after it, nothing made
      const held = await make('Ждёт основу');
      writeTask(root, { ...readTask(root, held), depends_on: ['T-002'] });
      const refused = await open(held);
      expect(refused.status, refused.text).toBe(409);
      expect(fs.existsSync(path.join(root, '.qed', 'wt', held))).toBe(false);

      // closed while its start runs: the task goes into work, no Claude Code, its file says it ended
      const gone = await make('Закрыта, пока делалась');
      fake.gates.start = new Promise<void>((r) => (release = r));
      const g = await open(gone);
      expect(g.status, g.text).toBe(201);
      const gsid = g.body.session.session_id;
      await waitUntil(() => startOf(gone).length === 1);
      expect((await api(base, 'DELETE', `/api/sessions/${gsid}`)).status).toBe(200);
      delete fake.gates.start;
      release();
      const gwt = path.join(root, '.qed', 'wt', gone);
      const gfile = path.join(gwt, '.qed', 'sessions', `${gsid}.json`);
      await waitUntil(() => fs.existsSync(gfile));
      expect(JSON.parse(fs.readFileSync(gfile, 'utf8'))).toMatchObject({ state: 'ended' });
      expect(readTask(gwt, gone).status).toBe('doing');
      const st = await api<AppState>(base, 'GET', '/api/state');
      expect(st.body.sessions.some((s) => s.session_id === gsid)).toBe(false);
    } finally {
      delete fake.gates.start;
      release();
      for (const s of live) await api(base, 'DELETE', `/api/sessions/${s}`);
      await setMode(c, 'shared');
    }
  });

  it('T-207: `qed open --now --base`: the start goes past an open dependency, the new branch begins on the base task’s; refusals', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    const live: string[] = [];
    const open = async (req: Record<string, unknown>) => {
      const r = await api<CreateSessionResponse & ErrorResponse>(base, 'POST', '/api/sessions', req);
      if (r.status === 201) live.push(r.body.session.session_id);
      return r;
    };
    const make = async (text: string) => (await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text, noAi: true })).body.task.id;
    try {
      // the task in work whose chat says «создай задачу и сразу запусти»: its work committed on its branch
      const from = await make('Основа надстройки');
      expect((await open({ task: from })).status).toBe(201);
      const fromWt = path.join(root, '.qed', 'wt', from);
      fs.writeFileSync(path.join(fromWt, 'osnova.txt'), 'основа\n');
      commit(fromWt, 'основа: начало');

      const id = await make('Надстройка над основой');
      writeTask(root, { ...readTask(root, id), depends_on: [from] });
      const r = await open({ task: id, now: true, base: from });
      expect(r.status, r.text).toBe(201);
      const wt = path.join(root, '.qed', 'wt', id);
      expect(r.body.session).toMatchObject({ task: id, worktree: true, cwd: wt });
      expect(fake.calls.at(-1)).toEqual(['start', id, '--session', r.body.session.session_id, '--now', '--base', from, '--json', '--repo', wt]);
      expect(fs.readFileSync(path.join(wt, 'osnova.txt'), 'utf8')).toBe('основа\n');

      // --now alone: the open dependency does not hold it, the branch is the main one's
      const plain = await make('Сразу без основы');
      writeTask(root, { ...readTask(root, plain), depends_on: [from] });
      const p = await open({ task: plain, now: true });
      expect(p.status, p.text).toBe(201);
      expect(fake.calls.at(-1)).toEqual(['start', plain, '--session', p.body.session.session_id, '--now', '--json', '--repo', path.join(root, '.qed', 'wt', plain)]);
      expect(fs.existsSync(path.join(root, '.qed', 'wt', plain, 'osnova.txt'))).toBe(false);

      // refusals, nothing made
      const other = await make('Ещё одна');
      expect((await open({ task: other, base: other })).status).toBe(400);
      expect((await open({ task: other, base: 'T-999' })).status).toBe(404);
      expect((await open({ task: other, base: 'x' })).status).toBe(400);
      const analysis = await make('Выбрать подход');
      writeTask(root, { ...readTask(root, analysis), kind: 'analysis' });
      const a = await open({ task: other, base: analysis });
      expect(a.status).toBe(409);
      expect(a.body.error).toContain('— анализ: его выводы придут записью при закрытии → открой без base');
      // its own branch already: its copy keeps its own start
      const ownBranch = await open({ task: plain, base: from });
      expect(ownBranch.status).toBe(200); // the live session comes back as it is
      await api(base, 'DELETE', `/api/sessions/${p.body.session.session_id}`);
      const again = await open({ task: plain, base: from });
      expect(again.status, again.text).toBe(409);
      expect(again.body.error).toMatch(/уже есть своя ветка — начать её с правок .* нельзя → открой без base$/);
      expect(fs.existsSync(path.join(root, '.qed', 'wt', other))).toBe(false);
    } finally {
      for (const s of live) await api(base, 'DELETE', `/api/sessions/${s}`);
      await setMode(c, 'shared');
    }
  });

  it('T-225: «создай и сразу запусти» from a chat — `qed open --now` opens the task in .qed/wt/<task>, the main checkout stays clean; a start warning reaches the board', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    const { openTask } = await import('./client.js');
    const orig = console.log;
    console.log = () => {};
    let sid: string | null = null;
    try {
      const id = (await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Сделать из чата', noAi: true })).body.task.id;
      const clean = git(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).qed'], root).stdout;
      // what the chat runs (its refusal of `qed start` names this): the task's project by --repo
      const s = await openTask(id, { port: srv.port, repo: root, now: true });
      sid = s.session_id;
      const wt = path.join(root, '.qed', 'wt', id);
      expect(s).toMatchObject({ task: id, worktree: true, cwd: wt });
      expect(fake.calls.at(-1)).toEqual(['start', id, '--session', s.session_id, '--now', '--json', '--repo', wt]);
      expect(readTask(wt, id).status).toBe('doing');
      expect(git(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).qed'], root).stdout).toBe(clean);
      await api(base, 'DELETE', `/api/sessions/${s.session_id}`);
      sid = null;
      // opened again with work of the task left in the main checkout: started, and the person hears of it
      fake.startWarn = 'в основной папке X незакоммиченные правки, а сессия задачи работала там: a.ts → перенеси их';
      const again = await openTask(id, { port: srv.port, repo: root });
      sid = again.session_id;
      const warn = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.message.includes('в основной папке X'));
      expect(warn).toMatchObject({ level: 'warn', message: `${id} «Сделать из чата»: ${fake.startWarn}` });
    } finally {
      fake.startWarn = undefined;
      console.log = orig;
      if (sid) await api(base, 'DELETE', `/api/sessions/${sid}`);
      await setMode(c, 'shared');
    }
  });

  it('T-202: a deferred task starts by itself at its time (`qed start --timer`); one that waits for none → 409; «Не запускать по времени»', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const make = async (text: string) => (await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text, noAi: true })).body.task.id;
    const sessionOf = (task: string) => srv.app.sessions.liveForIn(root, task);
    const live: string[] = [];
    try {
      const due = await make('Проверить обновления по часам');
      const foreign = await make('Чужая задача с временем');
      const ahead = await make('Проверить обновления через год');
      const plain = await make('Обычная задача в очереди');
      writeTask(root, { ...readTask(root, due), start_at: '2026-01-01T10:00:00+03:00' });
      writeTask(root, { ...readTask(root, foreign), start_at: '2026-01-01T09:00:00+03:00' });
      writeTask(root, { ...readTask(root, ahead), start_at: mskIso(Date.now() + 365 * 24 * 3_600_000) });
      trustDeferred(root, due, '2026-01-01T10:00:00+03:00');
      trustDeferred(root, ahead, readTask(root, ahead).start_at!);
      // a test server starts nothing by itself: only `qed serve` turns the clock on
      expect(sessionOf(due)).toBeUndefined();

      await srv.app.deferred.tick();
      // T-279 K1: untrusted card with past start_at is skipped
      expect(sessionOf(foreign)).toBeUndefined();
      expect(readTask(root, foreign).status).toBe('backlog');
      const s = sessionOf(due);
      expect(s, logs.slice(-5).join(' | ')).toBeDefined();
      live.push(s!.session_id);
      expect(fake.calls.at(-1)).toEqual(['start', due, '--session', s!.session_id, '--timer', '--json', '--repo', root]);
      expect(readTask(root, due)).toMatchObject({ status: 'doing' });
      expect(readTask(root, due).start_at).toBeUndefined();
      expect(logs.some((l) => l.includes(`${due} «Проверить обновления по часам»: запущена по времени (${startAtFull('2026-01-01T10:00:00+03:00')})`))).toBe(true);
      // what is ahead and what has no time stay in the queue; a second pass starts nothing more
      const calls = fake.calls.length;
      await srv.app.deferred.tick();
      expect(fake.calls).toHaveLength(calls);
      expect(sessionOf(ahead)).toBeUndefined();
      expect(readTask(root, ahead).status).toBe('backlog');

      // the clock's request for a task that waits for no time: no session, no `qed start`
      const no = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: plain, timer: true });
      expect(no.status).toBe(409);
      expect(no.body.error).toContain('не ждёт запуска по времени');
      expect(fake.calls).toHaveLength(calls);
      expect(sessionOf(plain)).toBeUndefined();

      // «Не запускать по времени» on the card: the time goes, the card stays in the queue
      const off = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${ahead}`, { action: 'undefer' });
      expect(off.status, off.text).toBe(200);
      expect(fake.calls.at(-1)).toEqual(['defer', ahead, '--off', '--json', '--repo', root]);
      expect(off.body.task.start_at).toBeUndefined();
      expect(off.body.task.status).toBe('backlog');
    } finally {
      for (const id of live) await api(base, 'DELETE', `/api/sessions/${id}`);
    }
  });

  async function worktreeModeScenario(c: Conn): Promise<void> {
    // nothing else is running: T-003 still gets its own worktree, but `qed start` refuses (depends_on T-002 open): no litter left behind
    const refused = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: 'T-003' });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.details?.join(' ')).toMatch(/T-002/);
    // what the server said of it, if the folder stayed (T-150: the watcher recreated its `.qed/` folders while git removed it)
    expect(fs.existsSync(path.join(root, '.qed', 'wt', 'T-003')), logs.filter((l) => l.includes('T-003')).join(' | ')).toBe(false);
    expect(fake.calls.at(-1)).toEqual(['start', 'T-003', '--session', expect.any(String), '--json', '--repo', path.join(root, '.qed', 'wt', 'T-003')]);
    const second = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-004' });
    expect(second.status, second.text).toBe(201);
    const wt = path.join(root, '.qed', 'wt', 'T-004');
    expect(second.body.session).toMatchObject({ task: 'T-004', worktree: true, cwd: wt });
    // the usual case says nothing to the person; the path goes to the server console
    expect(logs).toContain(`сессия T-004: рабочая копия ${wt}, ветка qed/T-004`);
    expect(fs.existsSync(path.join(wt, '.git'))).toBe(true);
    // T-004 was never committed: the server copied its card into the fresh worktree
    expect(fs.existsSync(taskPath(wt, 'T-004'))).toBe(true);
    expect(fake.calls.at(-1)).toEqual(['start', 'T-004', '--session', second.body.session.session_id, '--json', '--repo', wt]);
    expect(fs.existsSync(sessionPath(wt, second.body.session.session_id))).toBe(true);
    // the worktree copy of the card is the effective one → the state shows it (doing, with the session)
    const st = await api<AppState>(base, 'GET', '/api/state');
    const t4 = st.body.tasks.find((t) => t.id === 'T-004')!;
    expect(t4.status).toBe('doing');
    expect(t4.sessions).toContain(second.body.session.session_id);
    expect(readTask(root, 'T-004').status).toBe('backlog'); // main copy untouched until merge
    // B1: main copy rewritten later (newer `updated`) still loses to the worktree copy
    writeTask(root, { ...readTask(root, 'T-004'), tags: ['late-main-write'] });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.tasks.find((t) => t.id === 'T-004')).toMatchObject({ status: 'doing', tags: ['ui', 'x'] });
    // CLI calls for that task now run in the worktree
    const p = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-004', { action: 'pause' });
    expect(p.status).toBe(200);
    expect(fake.calls.at(-1)).toEqual(['pause', 'T-004', '--json', '--repo', wt]);
    // re-open of a task with an existing worktree always goes there
    await api(base, 'DELETE', `/api/sessions/${second.body.session.session_id}`);
    const third = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-004' });
    expect(third.body.session).toMatchObject({ worktree: true, cwd: wt });
    await api(base, 'DELETE', `/api/sessions/${third.body.session.session_id}`);
    // the board shows «ветка не влита» from the main card although the effective card is the worktree copy
    writeTask(root, { ...readTask(root, 'T-004'), merge: 'pending' });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.tasks.find((t) => t.id === 'T-004')).toMatchObject({ status: 'doing', merge: 'pending', tags: ['ui', 'x'] });
    writeTask(root, { ...readTask(root, 'T-004'), merge: 'none' });
  }

  it('B1: a link started in main that finishes after the task moved to a worktree lands in the worktree card; retry-link runs there', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    try {
      await linkLandsInWorktree(c);
    } finally {
      await setMode(c, 'shared');
    }
  });

  async function linkLandsInWorktree(c: Conn): Promise<void> {
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Связи догоняют worktree', noAi: true });
    const id = made.body.task.id;
    let release!: () => void;
    fake.linkGate = new Promise<void>((r) => (release = r));
    expect((await api<PatchTaskResponse>(base, 'POST', `/api/tasks/${id}/link`)).body.messages).toEqual(['ищу связи…']);
    expect(fake.calls.at(-1)).toEqual(['link', id, '--repo', root]); // no worktree yet → main
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    expect(opened.status, opened.text).toBe(201);
    const wt = path.join(root, '.qed', 'wt', id);
    expect(opened.body.session).toMatchObject({ worktree: true, cwd: wt });
    expect(readTask(wt, id).linked).toBe(false);
    release();
    const lr = await c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === id);
    expect(lr.ok).toBe(true);
    expect(logs.some((l) => l.includes(`${id}: связи перенесены в рабочую копию`))).toBe(true);
    const card = readTask(wt, id);
    expect(card).toMatchObject({ linked: true, parent: 'T-002', related: ['T-001'], status: 'doing' });
    // the reasons travel with the links (mergeLinkFields) and survive the file round trip
    expect(card.link_reasons).toEqual({ 'T-002': 'тест', 'T-001': 'то же хранилище' });
    expect(card.sessions).toContain(opened.body.session.session_id);
    expect(card.body).toContain(FAKE_LINKS);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.tasks.find((t) => t.id === id)).toMatchObject({ linked: true, status: 'doing' });
    // a retry for a task that has a worktree runs `qed link` there
    await api(base, 'POST', `/api/tasks/${id}/link`);
    expect(fake.calls.at(-1)).toEqual(['link', id, '--repo', wt]);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === id);
    await api(base, 'DELETE', `/api/sessions/${opened.body.session.session_id}`);
  }

});

describe('qed serve (HTTP + WS): real ConPTY lifecycle and env', () => {
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  const conns: Conn[] = [];
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_PTY_CMD', 'QED_PTY_ARGS', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'QED_HOOK_SKIP', 'CLAUDE_CODE_EFFORT_LEVEL', 'WT_SESSION', 'WT_PROFILE_ID'];

  beforeAll(async () => {
    root = makeRepo('qed-pty-сервер-');
    fake = fakeRunner();
    srv = await startServer({
      root,
      port: 0,
      runner: fake,
      staticDir: null,
      recentFile: path.join(root, 'recent.json'),
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: () => {},
      watch: false,
    });
    base = srv.url;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  afterAll(async () => {
    for (const c of conns) c.close();
    await srv.close();
  });

  async function ws(): Promise<Conn> {
    const c = await connect(`${base.replace('http', 'ws')}/ws`);
    conns.push(c);
    return c;
  }

  it('POST /api/sessions: spawns claude (fake) in a pty, one live pty per task, attach/resize/kill', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 100, rows: 30 });
    expect(r.status).toBe(201);
    const s = r.body.session;
    expect(s).toMatchObject({ task: 'T-002', state: 'starting', cwd: root, cols: 100, rows: 30, worktree: false });
    expect(fake.calls.at(-1)).toEqual(['start', 'T-002', '--session', s.session_id, '--json', '--repo', root]);
    expect(readTask(root, 'T-002').sessions).toContain(s.session_id);
    expect(readSession(root, s.session_id)).toMatchObject({ session_id: s.session_id, task: 'T-002', state: 'starting', cwd: root });
    // pid arrives asynchronously on Windows (ConPTY connect) → a second `session` message carries it
    const withPid = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === s.session_id && (m.session.pid ?? 0) > 0);
    expect(withPid.session.pid).toBeGreaterThan(0);
    expect(readSession(root, s.session_id)!.pid).toBe(withPid.session.pid);
    // one live pty per task
    const again = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(again.status).toBe(200);
    expect(again.body.session.session_id).toBe(s.session_id);
    // B8: /clear inside the pty session ends nothing — the hook says ended/clear, the server keeps the tab alive
    await api(base, 'POST', '/hook', { event: 'session-end', session_id: s.session_id, task: 'T-002', cwd: root, payload: { reason: 'clear' }, state: 'ended' });
    const stClear = await api<AppState>(base, 'GET', '/api/state');
    const afterClear = stClear.body.sessions.find((x) => x.session_id === s.session_id)!;
    expect(afterClear.state).toBe('waiting');
    expect(afterClear.end_reason).toBeUndefined();
    expect(afterClear.ended).toBeUndefined();
    expect(srv.app.pty.isLive(s.session_id)).toBe(true);
    // attach → scrollback, then live frames (ConPTY init sequences arrive at once)
    c.send({ type: 'attach', session: s.session_id });
    const sb = await c.waitFor(isType('term-scrollback'));
    expect(sb.session).toBe(s.session_id);
    // a second client sees the same stream
    const c2 = await ws();
    await c2.waitFor(isType('state'));
    c2.send({ type: 'attach', session: s.session_id });
    await c2.waitFor(isType('term-scrollback'));
    c2.send({ type: 'input', session: s.session_id, data: '' });
    // resize via REST and via WS
    const rs = await api<CreateSessionResponse>(base, 'POST', `/api/sessions/${s.session_id}/resize`, { cols: 132, rows: 40 });
    expect(rs.body.session).toMatchObject({ cols: 132, rows: 40 });
    c.send({ type: 'resize', session: s.session_id, cols: 90, rows: 20 });
    await new Promise((res) => setTimeout(res, 100));
    expect(srv.app.sessions.get(s.session_id)).toMatchObject({ cols: 90, rows: 20 });
    // the same size again (every attach sends it) does not touch the pty: the in-box ConPTY would repaint the screen
    const resizeSpy = vi.spyOn(srv.app.pty, 'resize');
    c.send({ type: 'resize', session: s.session_id, cols: 90, rows: 20 });
    await api(base, 'POST', `/api/sessions/${s.session_id}/resize`, { cols: 90, rows: 20 });
    await new Promise((res) => setTimeout(res, 100));
    expect(resizeSpy).not.toHaveBeenCalled();
    c.send({ type: 'resize', session: s.session_id, cols: 91, rows: 20 });
    await new Promise((res) => setTimeout(res, 100));
    expect(resizeSpy).toHaveBeenCalledTimes(1);
    resizeSpy.mockRestore();
    expect((await api(base, 'POST', `/api/sessions/${s.session_id}/resize`, { cols: 0, rows: 5 })).status).toBe(400);
    // a client that drops mid-stream does not hurt the others
    c2.ws.terminate();
    // kill
    const del = await api<CreateSessionResponse>(base, 'DELETE', `/api/sessions/${s.session_id}`);
    expect(del.status).toBe(200);
    expect(del.body.session.state).toBe('ended');
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session-removed' }> => m.type === 'session-removed' && m.id === s.session_id);
    expect(readSession(root, s.session_id)).toMatchObject({ state: 'ended', end_reason: 'killed' });
    const st = await api<AppState>(base, 'GET', '/api/state');
    expect(st.body.sessions.some((x) => x.session_id === s.session_id)).toBe(false);
    expect((await api(base, 'DELETE', `/api/sessions/${s.session_id}`)).status).toBe(404);
  });

  it('natural exit: term frames carry the output, session ends with exit_code 0 and the file follows', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '0';
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 400, rows: 30, prompt: 'привет' });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    c.send({ type: 'attach', session: id });
    const sb = await c.waitFor(isType('term-scrollback'));
    const ended = await c.waitFor(
      (m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && (m.session.state === 'ended' || m.session.state === 'crashed'),
    );
    expect(ended.session, JSON.stringify(ended.session)).toMatchObject({ state: 'ended', exit_code: 0, end_reason: 'exit' });
    const frames = c.all.filter((m): m is Extract<ServerMessage, { type: 'term' }> => m.type === 'term' && m.session === id);
    const text = strip(Buffer.from(sb.data, 'base64').toString('utf8') + frames.map((f) => Buffer.from(f.data, 'base64').toString('utf8')).join(''));
    expect(text).toContain('fake claude: done');
    const file = readSession(root, id)!;
    expect(file).toMatchObject({ state: 'ended', end_reason: 'exit' });
    expect('exit_code' in file).toBe(false); // SessionFile carries no exit_code (schema.ts)
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === id)!.state).toBe('ended');
    // scrollback of an ended session is still readable after attach
    const c2 = await ws();
    await c2.waitFor(isType('state'));
    c2.send({ type: 'attach', session: id });
    expect(strip(Buffer.from((await c2.waitFor(isType('term-scrollback'))).data, 'base64').toString('utf8'))).toContain('fake claude: done');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('claude not found → 500, session crashed, toast; DELETE keeps it crashed in the file (R11)', async () => {
    process.env.QED_CLAUDE_BIN = WIN ? 'C:\\nonexistent\\claude.exe' : '/nonexistent/claude';
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/^T-002 «Кэш ответов API»: Claude Code не запустился — /);
    if (WIN) expect(r.body.error).toBe('T-002 «Кэш ответов API»: Claude Code не запустился — файл не найден: C:\\nonexistent\\claude.exe');
    const toast = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.level === 'error');
    expect(toast.message).toBe(r.body.error);
    const st = await api<AppState>(base, 'GET', '/api/state');
    const crashed = st.body.sessions.find((s) => s.task === 'T-002' && s.state === 'crashed')!;
    expect(crashed.end_reason).toMatch(/^Claude Code не запустился: /);
    expect(readSession(root, crashed.session_id)!.state).toBe('crashed');
    const del = await api<CreateSessionResponse>(base, 'DELETE', `/api/sessions/${crashed.session_id}`);
    expect(del.body.session.state).toBe('crashed');
    expect(readSession(root, crashed.session_id)).toMatchObject({ state: 'crashed', end_reason: crashed.end_reason });
  });

  it.skipIf(!WIN)('QED_PTY_CMD replaces the claude command line (cmd.exe echo)', async () => {
    process.env.QED_PTY_CMD = 'cmd.exe';
    process.env.QED_PTY_ARGS = JSON.stringify(['/c', 'echo PTYCMD_OK']);
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status).toBe(201);
    const id = r.body.session.session_id;
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'ended');
    expect(strip(srv.app.pty.scrollback(id).toString('utf8'))).toContain('PTYCMD_OK');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('R6: the pty does not inherit Claude Code nesting markers (CLAUDECODE, CLAUDE_CODE_SESSION_ID, QED_HOOK_SKIP) nor Windows Terminal ones; user config stays', async () => {
    process.env.CLAUDECODE = '1';
    process.env.CLAUDE_CODE_SESSION_ID = 'parent-session';
    process.env.QED_HOOK_SKIP = '1';
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'high';
    // a server started from a Windows Terminal tab: Claude in its sessions must not think it runs there
    process.env.WT_SESSION = '0c1d2e3f-wt';
    process.env.WT_PROFILE_ID = '{61c54bbd-c2c6-5271-96e7-009a87ff44bf}';
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify([
      '-e',
      "const e=process.env;process.stdout.write('ENV CC='+(e.CLAUDECODE??'none')+' SID='+(e.CLAUDE_CODE_SESSION_ID??'none')+' SKIP='+(e.QED_HOOK_SKIP??'none')+' EFFORT='+(e.CLAUDE_CODE_EFFORT_LEVEL??'none')+' WT='+(e.WT_SESSION??'none')+'/'+(e.WT_PROFILE_ID??'none')+' TASK='+e.QED_TASK+' END')",
    ]);
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 400, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'ended');
    expect(strip(srv.app.pty.scrollback(id).toString('utf8'))).toContain('ENV CC=none SID=none SKIP=none EFFORT=high WT=none/none TASK=T-002 END');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });
});

describe('previous hashed UI chunks fallback (T-437)', () => {
  const dirs: string[] = [];
  const servers: RunningServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('serves replaced hashed assets from .prev-assets, release backups and memory, without mixing index.html or exposing .prev-assets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ui-fallback-'));
    dirs.push(tmp);
    const uiDir = path.join(tmp, 'dist', 'ui');
    fs.mkdirSync(path.join(uiDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(uiDir, '.prev-assets'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'dist.tmp-ui-old-T437-abcdef', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'dist.tmp-old-T436-123456', 'ui', 'assets'), { recursive: true });

    fs.writeFileSync(path.join(uiDir, 'index.html'), '<html>current-v2</html>');
    fs.writeFileSync(path.join(uiDir, 'assets', 'TextStage-22222222.js'), 'export default "current";');
    fs.writeFileSync(path.join(uiDir, 'assets', 'MemChunk-MMMMMMMM.js'), 'export default "in-memory";');
    fs.writeFileSync(path.join(uiDir, '.prev-assets', 'TextStage-11111111.js'), 'export default "from-prev";');
    fs.writeFileSync(path.join(uiDir, '.prev-assets', 'manifest.json'), '{"generations":[]}');
    fs.writeFileSync(path.join(tmp, 'dist.tmp-ui-old-T437-abcdef', 'index.html'), '<html>old-ui-index</html>');
    fs.writeFileSync(path.join(tmp, 'dist.tmp-ui-old-T437-abcdef', 'assets', 'PdfStage-33333333.js'), 'export default "from-ui-backup";');
    fs.writeFileSync(path.join(tmp, 'dist.tmp-ui-old-T437-abcdef', 'assets', 'plain.js'), 'unhashed-backup');
    fs.writeFileSync(path.join(tmp, 'dist.tmp-old-T436-123456', 'ui', 'assets', 'ZipStage-44444444.js'), 'export default "from-full-backup";');

    const s = await startServer({
      root: null,
      port: 0,
      staticDir: uiDir,
      recentFile: path.join(tmp, 'recent.json'),
      settingsFile: path.join(tmp, 'settings.json'),
      watch: false,
      log: () => {},
    });
    servers.push(s);

    // 1. Current index.html is never mixed with old backups
    const idx = await fetch(`${s.url}/`);
    expect(idx.status).toBe(200);
    expect(await idx.text()).toBe('<html>current-v2</html>');

    // 2. Old hashed chunk from .prev-assets is served with immutable cache + ETag + 304
    const fromPrev = await fetch(`${s.url}/assets/TextStage-11111111.js`);
    expect(fromPrev.status).toBe(200);
    expect(fromPrev.headers.get('cache-control')).toContain('immutable');
    expect(await fromPrev.text()).toBe('export default "from-prev";');
    const etag = fromPrev.headers.get('etag');
    expect(etag).toBeTruthy();
    const notMod = await fetch(`${s.url}/assets/TextStage-11111111.js`, { headers: { 'if-none-match': etag! } });
    expect(notMod.status).toBe(304);

    // 3. Old hashed chunks from dist.tmp-ui-old-* and dist.tmp-old-*/ui backups are served
    const fromUiBackup = await fetch(`${s.url}/assets/PdfStage-33333333.js`);
    expect(fromUiBackup.status).toBe(200);
    expect(await fromUiBackup.text()).toBe('export default "from-ui-backup";');

    const fromFullBackup = await fetch(`${s.url}/assets/ZipStage-44444444.js`);
    expect(fromFullBackup.status).toBe(200);
    expect(await fromFullBackup.text()).toBe('export default "from-full-backup";');

    // 4. Previously served hashed chunk stays available from memory even if removed without a backup
    const warmMem = await fetch(`${s.url}/assets/MemChunk-MMMMMMMM.js`);
    expect(warmMem.status).toBe(200);
    expect(await warmMem.text()).toBe('export default "in-memory";');
    fs.unlinkSync(path.join(uiDir, 'assets', 'MemChunk-MMMMMMMM.js'));
    const fromMem = await fetch(`${s.url}/assets/MemChunk-MMMMMMMM.js`);
    expect(fromMem.status).toBe(200);
    expect(fromMem.headers.get('cache-control')).toContain('immutable');
    expect(await fromMem.text()).toBe('export default "in-memory";');

    // 5. Unhashed assets never fall back, and internal .prev-assets is never directly exposed
    expect((await fetch(`${s.url}/assets/plain.js`)).status).toBe(404);
    expect((await fetch(`${s.url}/.prev-assets/manifest.json`)).status).toBe(404);
    expect((await fetch(`${s.url}/.prev-assets/TextStage-11111111.js`)).status).toBe(404);
  });
});
