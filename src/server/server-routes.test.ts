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
import { commit, git, gitOk, isRepo } from '../shared/git.js';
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
import { mskIso } from '../shared/startat.js';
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
import { copyCachedRepo, initCachedTestRepo } from '../../test/helpers/repo.js';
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

describe('qed serve (HTTP + WS): lifecycle, static, repos and routes', () => {
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  let picker: FakePicker;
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
    srv = await startServer({
      root,
      port: 0,
      runner: fake,
      pty: new FakePty() as unknown as PtyManager,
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


  it('a task closed in its own session: after the last word QED types /exit; a later look at the closed task is left alone', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть и выйти', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    expect(opened.status, opened.text).toBe(201);
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    const hook = (event: string, state: string) => api(base, 'POST', '/hook', { event, session_id: sid, task: id, cwd: root, payload: {}, state });
    const exits = () => write.mock.calls.filter(([s, d]) => s === sid && d === '/exit\r').length;
    try {
      // «Готово» → /qed-done → qed done in this turn → the last word
      await hook('user-prompt-submit', 'running');
      writeTask(root, { ...readTask(root, id), status: 'done' });
      await hook('stop', 'waiting');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(1);
      expect(logs.some((l) => l.includes('закрыта — QED закрыл её сессию'))).toBe(true);
      // the person opens the closed task again to ask something: its answers end nothing
      await hook('user-prompt-submit', 'running');
      await hook('stop', 'waiting');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(1);
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('the end that /exit brings is «задача закрыта» whatever SessionEnd and the exit code say: no crash notice, the file keeps it', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть — вкладка уходит', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    expect(opened.status, opened.text).toBe(201);
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    const hook = (event: string, state: string, payload: Record<string, unknown> = {}) => api(base, 'POST', '/hook', { event, session_id: sid, task: id, cwd: root, payload, state });
    const update = (pred: (s: SessionInfo) => boolean) =>
      c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === sid && pred(m.session));
    try {
      await hook('user-prompt-submit', 'running');
      writeTask(root, { ...readTask(root, id), status: 'done' });
      await hook('stop', 'waiting');
      await vi.waitFor(() => expect(write.mock.calls.some(([s, d]) => s === sid && d === '/exit\r')).toBe(true));
      // Claude Code names the /exit its own way; the end is «задача закрыта» — the board takes the tab away by it
      await hook('session-end', 'ended', { reason: 'prompt_input_exit' });
      expect((await update((s) => s.state === 'ended')).session.end_reason).toBe(END_REASON_TASK_CLOSED);
      // the process goes with a code that reads as a crash: it is that end all the same
      srv.app.pty.emit('exit', sid, 1);
      expect((await update((s) => s.exit_code !== undefined)).session).toMatchObject({ state: 'ended', end_reason: END_REASON_TASK_CLOSED, exit_code: 1 });
      expect(readSession(root, sid)).toMatchObject({ state: 'ended', end_reason: END_REASON_TASK_CLOSED });
      expect(c.all.filter((m) => m.type === 'toast' && /упал/.test(m.message))).toEqual([]);
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('a task closed while background work still runs: its last word ends the session all the same', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть, пока работает фон', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    try {
      await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: id, cwd: root, payload: {}, state: 'running' });
      writeTask(root, { ...readTask(root, id), status: 'done' });
      const server = { id: 'b1', type: 'shell', status: 'running', description: 'Сервер интерфейса', command: 'npm run dev:ui' };
      await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: id, cwd: root, payload: { background_tasks: [server] }, state: 'background' });
      await new Promise((r) => setTimeout(r, 400));
      expect(write.mock.calls.filter(([s, d]) => s === sid && d === '/exit\r')).toHaveLength(1);
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('T-162: a closing still running in the background keeps the session; the turn that reads its result ends it', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть в фоне', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    const hook = (event: string, state: string, payload: Record<string, unknown> = {}) => api(base, 'POST', '/hook', { event, session_id: sid, task: id, cwd: root, payload, state });
    const exits = () => write.mock.calls.filter(([s, d]) => s === sid && d === '/exit\r').length;
    try {
      // /qed-done: the closing waits for the merge lock and Claude Code moved it into the background
      await hook('user-prompt-submit', 'running');
      writeTask(root, { ...readTask(root, id), status: 'done', merge: 'waiting' });
      const closing = { id: 'b1', type: 'shell', status: 'running', description: 'qed done', command: `qed done ${id} --json` };
      await hook('stop', 'background', { background_tasks: [closing] });
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(0);
      // it reported back: merged — the turn that reads it ends the session
      writeTask(root, { ...readTask(root, id), merge: 'none' });
      await hook('user-prompt-submit', 'running', { prompt: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>' });
      await hook('stop', 'waiting');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(1);
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('a closed task whose branch did not merge keeps its session', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть, но ветка не влита', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    try {
      await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: id, cwd: root, payload: {}, state: 'running' });
      writeTask(root, { ...readTask(root, id), status: 'done', merge: 'pending' });
      await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: id, cwd: root, payload: {}, state: 'waiting' });
      await new Promise((r) => setTimeout(r, 400));
      expect(write.mock.calls.some(([s, d]) => s === sid && d === '/exit\r')).toBe(false);
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('a closed task whose release failed keeps its session; the turn that releases it ends it, and so does a release after the last word', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    process.env.QED_EXIT_DELAY_MS = '50';
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Закрыть, но выкладка упала', noAi: true });
    const id = made.body.task.id;
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
    const sid = opened.body.session.session_id;
    const write = vi.spyOn(srv.app.pty, 'write');
    const hook = (event: string, state: string) => api(base, 'POST', '/hook', { event, session_id: sid, task: id, cwd: root, payload: {}, state });
    const exits = () => write.mock.calls.filter(([s, d]) => s === sid && d === '/exit\r').length;
    const run = (status: ReleaseRun['status']): ReleaseRun => ({ task: id, status, started: new Date().toISOString(), base: '', head: '', ...(status === 'running' ? { pid: process.pid } : {}), ...(status === 'failed' ? { step: 'сборка', reason: 'код выхода 1' } : {}) });
    try {
      await hook('user-prompt-submit', 'running');
      writeTask(root, { ...readTask(root, id), status: 'done' });
      writeRelease(root, run('failed'));
      // the board learns of it: the card says «не выложено»
      const msg = await c.waitFor((m): m is Extract<ServerMessage, { type: 'release' }> => m.type === 'release' && m.task === id);
      expect(msg.release).toMatchObject({ status: 'failed', step: 'сборка' });
      expect((await api<AppState>(base, 'GET', '/api/state')).body.releases).toEqual([expect.objectContaining({ task: id, status: 'failed' })]);
      await hook('stop', 'waiting');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(0);
      // Claude fixes it in the next turn and releases again: that turn's last word ends the session
      await hook('user-prompt-submit', 'running');
      writeRelease(root, run('running'));
      await hook('stop', 'background');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(0);
      // the release ends after the last word (a background command): the session goes now
      writeRelease(root, run('ok'));
      await vi.waitFor(() => expect(exits()).toBe(1), { timeout: 5000 });
    } finally {
      write.mockRestore();
      delete process.env.QED_EXIT_DELAY_MS;
      fs.rmSync(releaseDir(root), { recursive: true, force: true });
      await api(base, 'DELETE', `/api/sessions/${sid}`);
    }
  });

  it('B3: two parallel POST /api/sessions for one task → one pty; the second answers 200 with the same session', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Двойной клик', noAi: true });
    const id = made.body.task.id;
    const startsBefore = fake.calls.filter((a) => a[0] === 'start' && a[1] === id).length;
    const [r1, r2] = await Promise.all([
      api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id }),
      api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    expect(r1.body.session.session_id).toBe(r2.body.session.session_id);
    const sid = r1.body.session.session_id;
    expect(fake.calls.filter((a) => a[0] === 'start' && a[1] === id).length - startsBefore).toBe(1);
    expect(srv.app.pty.liveIds().filter((x) => x === sid)).toHaveLength(1);
    expect(srv.app.effectiveTask(id)!.sessions).toEqual([sid]);
    await api(base, 'DELETE', `/api/sessions/${sid}`);
  });

  it('watcher: task/session files written outside the server are broadcast', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const t = newTask(root, { title: 'Из консоли', text: 'написано qed new в терминале' });
    const m = await c.waitFor((x): x is Extract<ServerMessage, { type: 'task' }> => x.type === 'task' && x.task.id === t.id, 15_000);
    expect(m.task.title).toBe('Из консоли');
    const sid = '2b2b2b2b-0000-4000-8000-000000000009';
    writeSession(root, { session_id: sid, task: t.id, state: 'running', started: nowIso(), updated: nowIso(), cwd: root });
    const sm = await c.waitFor((x): x is Extract<ServerMessage, { type: 'session' }> => x.type === 'session' && x.session.session_id === sid, 15_000);
    expect(sm.session).toMatchObject({ task: t.id, state: 'running', cols: 0 });
    fs.rmSync(taskPath(root, t.id));
    await c.waitFor((x): x is Extract<ServerMessage, { type: 'task-removed' }> => x.type === 'task-removed' && x.id === t.id, 15_000);
    await api(base, 'DELETE', `/api/sessions/${sid}`);
    // a card without a header: one notification — what is wrong first, the file (relative to the project) last
    const broken = path.join(root, '.qed', 'tasks', 'T-090.md');
    fs.writeFileSync(broken, 'без шапки\n');
    try {
      const warn = await c.waitFor((x): x is Extract<ServerMessage, { type: 'toast' }> => x.type === 'toast' && x.message.startsWith('файл пропущен'), 15_000);
      expect(warn).toMatchObject({ level: 'warn', message: `файл пропущен: нет шапки: файл должен начинаться со строки --- (${path.join('.qed', 'tasks', 'T-090.md')})` });
      expect(warn.message).not.toContain(root);
    } finally {
      fs.rmSync(broken, { force: true });
    }
  });

  it('nit: config.yaml edited by hand is applied without a restart (parallel.mode)', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const cfg = path.join(root, '.qed', 'config.yaml');
    const orig = fs.readFileSync(cfg, 'utf8');
    expect(orig).toContain('mode: shared');
    fs.writeFileSync(cfg, orig.replace('mode: shared', 'mode: worktree'));
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.config.parallel.mode === 'worktree', 15_000);
    expect(srv.app.config.parallel.mode).toBe('worktree');
    fs.writeFileSync(cfg, orig);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.config.parallel.mode === 'shared', 15_000);
    // broken YAML: defaults are used, one line about it — the first line of the parser error, no absolute path
    fs.writeFileSync(cfg, 'classes: [\n');
    try {
      const warn = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.message.startsWith('config.yaml'), 15_000);
      expect(warn.level).toBe('warn');
      expect(warn.message).toMatch(/^config\.yaml не прочитан — взяты настройки по умолчанию \(.+\)$/);
      expect(warn.message).not.toContain(root);
      expect(warn.message).not.toMatch(/\n/);
    } finally {
      fs.writeFileSync(cfg, orig);
    }
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.config.parallel.mode === 'shared', 15_000);
  });

  it('records, static hint, 404/400/413, R12 bad percent-encoding → 400', async () => {
    const rec = await api<{ record: { id: string; title: string; body: string } }>(base, 'GET', '/api/records/D-2026-10-15-T001');
    expect(rec.status).toBe(200);
    expect(rec.body.record.title).toMatch(/Markdown/);
    expect(rec.body.record.body).toMatch(/## Решение/);
    expect((await api(base, 'GET', '/api/records/D-2000-01-01-T001')).status).toBe(404);
    const bad = await api<ErrorResponse>(base, 'GET', '/api/records/%E0%A4%A');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/percent/);
    expect((await api(base, 'DELETE', '/api/sessions/%ZZ')).status).toBe(400);
    const home = await api(base, 'GET', '/');
    expect(home.status).toBe(200);
    expect(home.text).toMatch(/npm run build/);
    expect((await api(base, 'GET', '/some/spa/route')).status).toBe(404);
    const nf = await api<ErrorResponse>(base, 'GET', '/api/nope');
    expect(nf.status).toBe(404);
    expect(nf.body.error).toMatch(/не найден/);
    expect((await api(base, 'POST', '/api/tasks', undefined, '{broken')).status).toBe(400);
    expect((await api(base, 'POST', '/api/tasks', undefined, '[1,2]')).status).toBe(400);
    // a new task may bring its pictures (T-094): its body has the room of a chat message (28 МБ); a text that long is
    // refused by its length, a body over that room — by its size
    expect((await api(base, 'POST', '/api/tasks', undefined, JSON.stringify({ text: 'x'.repeat(1024 * 1024 + 10) }))).status).toBe(400);
    expect((await api(base, 'POST', '/api/tasks', undefined, JSON.stringify({ text: 'x', images: ['A'.repeat(29 * 1024 * 1024)] }))).status).toBe(413);
  });

  it('static dir: index, assets, SPA fallback, traversal stays inside, bad percent-encoding → 400', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-static-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>QED</title>');
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
    const s = await startServer({ root: null, port: 0, runner: fake, staticDir: dir, recentFile: path.join(dir, 'recent.json'), settingsFile: path.join(dir, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    try {
      expect((await api(s.url, 'GET', '/')).text).toContain('<title>QED</title>');
      const js = await api(s.url, 'GET', '/assets/app.js');
      expect(js.status).toBe(200);
      expect(js.text).toBe('console.log(1)');
      expect((await api(s.url, 'GET', '/board/T-001')).text).toContain('<title>QED</title>'); // SPA fallback
      expect((await api(s.url, 'GET', '/assets/missing.js')).status).toBe(404);
      expect((await api(s.url, 'GET', '/..%2f..%2fetc%2fpasswd')).text).toContain('<title>QED</title>');
      const bad = await api(s.url, 'GET', '/%E0%A4%A');
      expect(bad.status).toBe(400);
      expect(bad.text).toMatch(/percent/);
    } finally {
      await s.close();
    }
  });

  it('static dir caching (T-041): a hashed asset is kept a year; the page and the rest ask with an ETag → 304; the board on the PC gets no compression', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-static-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>QED</title>');
    fs.mkdirSync(path.join(dir, 'assets'));
    const js = `console.log(${JSON.stringify('доска '.repeat(1000))});`;
    fs.writeFileSync(path.join(dir, 'assets', 'index-AbC_d-12.js'), js);
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dir, 'index-AbC_d-12.js'), js); // a hash-like name outside assets/: not trusted as one
    const s = await startServer({ root: null, port: 0, runner: fake, staticDir: dir, recentFile: path.join(dir, 'recent.json'), settingsFile: path.join(dir, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    try {
      const hashed = await fetch(`${s.url}/assets/index-AbC_d-12.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
      expect(hashed.status).toBe(200);
      expect(hashed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(hashed.headers.get('content-encoding')).toBeNull();
      expect(hashed.headers.get('vary')).toBeNull();
      expect(hashed.headers.get('content-length')).toBe(String(Buffer.byteLength(js)));
      expect(await hashed.text()).toBe(js);
      for (const p of ['/assets/app.js', '/index-AbC_d-12.js', '/assets/..%2findex-AbC_d-12.js']) expect((await fetch(`${s.url}${p}`)).headers.get('cache-control'), p).toBe('no-cache');

      const page = await fetch(`${s.url}/`);
      expect(page.headers.get('cache-control')).toBe('no-cache');
      const etag = page.headers.get('etag')!;
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
      const same = await fetch(`${s.url}/`, { headers: { 'If-None-Match': etag } });
      expect(same.status).toBe(304);
      expect(same.headers.get('etag')).toBe(etag);
      expect(same.headers.get('cache-control')).toBe('no-cache');
      expect(await same.text()).toBe('');
      expect((await fetch(`${s.url}/`, { headers: { 'If-None-Match': `"x", W/${etag}` } })).status).toBe(304);
      expect((await fetch(`${s.url}/`, { headers: { 'If-None-Match': '"something-else"' } })).status).toBe(200);
      // the SPA fallback is the page: the same ETag, never kept a year
      const fallback = await fetch(`${s.url}/board/T-001`);
      expect(fallback.headers.get('cache-control')).toBe('no-cache');
      expect(fallback.headers.get('etag')).toBe(etag);
      // HEAD: the headers of GET, no body
      const head = await fetch(`${s.url}/assets/index-AbC_d-12.js`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(js)));
      expect(await head.text()).toBe('');

      // a rebuilt page: a new ETag, the old one gets the new content
      fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>QED 2</title>');
      const rebuilt = await fetch(`${s.url}/`, { headers: { 'If-None-Match': etag } });
      expect(rebuilt.status).toBe(200);
      expect(await rebuilt.text()).toContain('QED 2');
      expect(rebuilt.headers.get('etag')).not.toBe(etag);
      // a file gone after it was served once: 404, not the old bytes
      fs.rmSync(path.join(dir, 'assets', 'app.js'));
      expect((await fetch(`${s.url}/assets/app.js`)).status).toBe(404);
    } finally {
      await s.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-185: no answer of the board on the PC goes into a frame of another page', async () => {
    for (const p of ['/', '/api/state', '/api/health', '/nope']) {
      const r = await fetch(`${base}${p}`);
      await r.arrayBuffer();
      expect(r.headers.get('x-frame-options'), p).toBe('DENY');
      expect(r.headers.get('content-security-policy'), p).toBe("frame-ancestors 'none'");
      expect(r.headers.get('x-content-type-options'), p).toBe('nosniff');
    }
  });

  it('B7: a foreign browser Origin is refused on WS and on /api + /hook; no Origin and local origins pass', async () => {
    const wsUrl = `${base.replace('http', 'ws')}/ws`;
    await expect(wsUpgradeStatus(wsUrl, 'http://evil.example')).resolves.toBe(403);
    await expect(wsUpgradeStatus(wsUrl, 'null')).resolves.toBe(403);
    const own = new URL(base).port;
    const local = await ws('', { Origin: `http://localhost:${own}` });
    await local.waitFor(isType('state'));
    // T-185: another local port — a dev server of another project — is no board
    await expect(wsUpgradeStatus(wsUrl, 'http://localhost:5173')).resolves.toBe(403);
    expect((await api(base, 'GET', '/api/state', undefined, undefined, { Origin: 'http://127.0.0.1:5173' })).status).toBe(403);
    const evil = { Origin: 'http://evil.example' };
    const refused = await api<ErrorResponse>(base, 'POST', '/api/tasks', { text: 'чужая вкладка' }, undefined, evil);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/Origin/);
    expect((await api(base, 'POST', '/hook', { event: 'stop', session_id: 'x' }, undefined, evil)).status).toBe(403);
    expect((await api(base, 'POST', '/hook/agents', { session_id: 'x', rows: 1 }, undefined, evil)).status).toBe(403);
    expect((await api(base, 'GET', '/api/state', undefined, undefined, evil)).status).toBe(403);
    expect((await api(base, 'GET', '/api/state', undefined, undefined, { Origin: `http://127.0.0.1:${own}` })).status).toBe(200);
    expect((await api(base, 'GET', '/', undefined, undefined, evil)).status).toBe(200); // static is not gated
    expect((await api<AppState>(base, 'GET', '/api/state')).body.tasks.some((t) => t.title === 'чужая вкладка')).toBe(false);
  });

  it('repos: switch requires .qed, GET lists recent, switch broadcasts state', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const bad = await api<ErrorResponse>(base, 'POST', '/api/repos', { path: os.tmpdir() });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: expect.stringMatching(/нет \.qed/), code: 'no-qed' });
    const other = makeRepo('qed-второй-');
    const ok = await api<RecentReposResponse>(base, 'POST', '/api/repos', { path: other });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ recent: [other, root], current: other }); // RecentReposResponse; the full state comes over WS
    const st = await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.root === other);
    expect(st.state.recent).toEqual([other, root]);
    const list = await api<{ recent: string[]; current: string }>(base, 'GET', '/api/repos');
    expect(list.body).toEqual({ recent: [other, root], current: other });
    // back
    await api(base, 'POST', '/api/repos', { path: root });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.repo!.root).toBe(root);
  });

  it('POST /api/repos: folder without .qed → 400 code no-qed; init:true → qed init + open + warn toast when not git', async () => {
    process.env.GIT_CEILING_DIRECTORIES = os.tmpdir(); // a temp folder must not count as part of some repo above it
    const c = await ws();
    await c.waitFor(isType('state'));
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-plain-'));
    const bad = await api<ErrorResponse>(base, 'POST', '/api/repos', { path: plain });
    expect(bad.status).toBe(400);
    // no absolute path: the UI knows which folder it asked about
    expect(bad.body).toEqual({ error: 'папка не подключена к QED: внутри нет .qed/', details: ['папка не подключена к QED — подключить?'], code: 'no-qed' });
    expect(fs.existsSync(path.join(plain, '.qed'))).toBe(false);
    const missing = await api<ErrorResponse>(base, 'POST', '/api/repos', { path: path.join(plain, 'nope'), init: true });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBeUndefined();
    const ok = await api<RecentReposResponse>(base, 'POST', '/api/repos', { path: plain, init: true });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.current).toBe(plain);
    expect(ok.body.recent[0]).toBe(plain);
    expect(fake.calls.at(-1)).toEqual(['init', '--json', '--repo', plain]);
    expect(fs.existsSync(path.join(plain, '.qed', 'config.yaml'))).toBe(true);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.root === plain);
    const toast = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && /не репозиторий git/.test(m.message));
    expect(toast).toMatchObject({ level: 'warn', message: 'папка не репозиторий git: коммиты и слияние веток работать не будут' });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.tasks).toEqual([]);
    // an initialised folder opens without init
    const n = fake.calls.length;
    expect((await api<RecentReposResponse>(base, 'POST', '/api/repos', { path: plain })).status).toBe(200);
    expect(fake.calls.length).toBe(n);
    // `qed init` without JSON: the warning text alone still yields the toast (old «не git-репо» wording too)
    fake.initPlain = true;
    const plain2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-plain2-'));
    expect((await api<RecentReposResponse>(base, 'POST', '/api/repos', { path: plain2, init: true })).status).toBe(200);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.root === plain2);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.message === 'папка не репозиторий git: коммиты и слияние веток работать не будут');
    await api(base, 'POST', '/api/repos', { path: root });
  });

  it('T-061: a project git refuses for its folder owner is trusted on open with explicit permission — one info toast, then git works; a failed trust warns with the command', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    // made while git still works here; `parallel.mode: shared` keeps the sessions of the suite out of it
    const owned = makeRepo('qed-чужой-');
    const failing = makeRepo('qed-чужой2-');
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-чужой3-'));
    initCachedTestRepo(fresh);
    const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-gitconfig-')), 'gitconfig');
    const isTrustToast = (m: ServerMessage): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && /доверенные git/.test(m.message);
    // git's own switch for «another account owns this folder»; the global config is a file of the test
    process.env.QED_HOME = path.dirname(cfg);
    const trusted = JSON.stringify({ git_trust_directories: true });
    fs.writeFileSync(path.join(process.env.QED_HOME, 'settings.json'), trusted);
    fs.writeFileSync(path.join(path.dirname(root), `${path.basename(root)}-settings.json`), trusted);
    Object.assign(process.env, { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: os.tmpdir() });
    expect((await api(base, 'POST', '/api/repos', { path: owned })).status).toBe(200);
    const toast = await c.waitFor(isTrustToast);
    expect(toast).toEqual({
      type: 'toast',
      level: 'info',
      message: `${path.basename(owned)}: QED внёс папку в доверенные git — она принадлежит другой учётной записи Windows, и git в ней не работал`,
    });
    expect(fs.readFileSync(cfg, 'utf8')).toContain(path.basename(owned));
    expect(isRepo(owned)).toBe(true);
    // the same project again: git works, nothing more to say
    expect((await api(base, 'POST', '/api/repos', { path: owned })).status).toBe(200);
    // connecting a folder: the board trusts it before `qed init` (whose own trust would be silent) — no «не репозиторий git»
    expect((await api(base, 'POST', '/api/repos', { path: fresh, init: true })).status).toBe(200);
    expect((await c.waitFor(isTrustToast)).message).toMatch(new RegExp(`^${path.basename(fresh)}: QED внёс папку в доверенные git`));
    expect(fake.calls.at(-1)).toEqual(['init', '--json', '--repo', fresh]);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.root === fresh);
    expect(c.all.some((m) => m.type === 'toast' && /не репозиторий git/.test(m.message))).toBe(false);
    // the global config cannot be written → the warning with the command, and the next open asks again
    process.env.GIT_CONFIG_GLOBAL = path.join(path.dirname(cfg), 'нет', 'gitconfig');
    expect((await api(base, 'POST', '/api/repos', { path: failing })).status).toBe(200);
    const warn = await c.waitFor(isTrustToast);
    expect(warn.level).toBe('warn');
    expect(warn.message).toMatch(new RegExp(`^${path.basename(failing)}: git не работает — папка принадлежит другой учётной записи Windows → внеси её в доверенные git \\(git config --global --add safe\\.directory .+\\)$`));
    await api(base, 'POST', '/api/repos', { path: owned });
    expect((await api(base, 'POST', '/api/repos', { path: failing })).status).toBe(200);
    expect((await c.waitFor(isTrustToast)).level).toBe('warn');
    expect(c.all.filter(isTrustToast).map((m) => m.level)).toEqual(['info', 'info', 'warn', 'warn']);
    for (const k of ['GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const) delete process.env[k];
    await api(base, 'POST', '/api/repos', { path: root });
  });

  it('POST /api/repos/pick: cancel, choose (init), choose an existing repo, dialog error, 409 while open, 405', async () => {
    process.env.GIT_CEILING_DIRECTORIES = os.tmpdir();
    const c = await ws();
    await c.waitFor(isType('state'));
    picker.next = { path: null };
    const cancel = await api<PickRepoResponse>(base, 'POST', '/api/repos/pick');
    expect(cancel.status).toBe(200);
    expect(cancel.body).toEqual({ path: null, inited: false });
    expect(picker.calls.at(-1)).toMatchObject({ initial: root, description: expect.stringContaining('QED') });
    expect((await api<AppState>(base, 'GET', '/api/state')).body.repo!.root).toBe(root);
    // a folder without .qed → init + open, state broadcast
    const chosen = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-picked-'));
    picker.next = { path: chosen };
    const pick = await api<PickRepoResponse>(base, 'POST', '/api/repos/pick');
    expect(pick.status, pick.text).toBe(200);
    expect(pick.body).toEqual({ path: chosen, inited: true });
    expect(fs.existsSync(path.join(chosen, '.qed', 'config.yaml'))).toBe(true);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.repo?.root === chosen);
    // an existing repo → no init; the dialog opened in the current repo
    picker.next = { path: root };
    expect((await api<PickRepoResponse>(base, 'POST', '/api/repos/pick')).body).toEqual({ path: root, inited: false });
    expect(picker.calls.at(-1)!.initial).toBe(chosen);
    // dialog failure → 200 with error, repo unchanged
    picker.next = { path: null, error: 'диалог не закрыт за 5 мин — отменён' };
    expect((await api<PickRepoResponse>(base, 'POST', '/api/repos/pick')).body).toEqual({ path: null, inited: false, error: 'диалог не закрыт за 5 мин — отменён' });
    // one dialog at a time
    let open!: () => void;
    picker.gate = new Promise<void>((r) => (open = r));
    picker.next = { path: null };
    const first = api<PickRepoResponse>(base, 'POST', '/api/repos/pick');
    await new Promise((r) => setTimeout(r, 50));
    const second = await api<ErrorResponse>(base, 'POST', '/api/repos/pick');
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/уже открыт/);
    picker.gate = null;
    open();
    expect((await first).body).toEqual({ path: null, inited: false });
    expect((await api(base, 'GET', '/api/repos/pick')).status).toBe(405);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.repo!.root).toBe(root);
  });

  it('POST /api/repos/pick → 501 where no native dialog exists', async () => {
    const none: FolderPicker = { available: false, pick: async () => ({ path: null }) };
    const s = await startServer({ root: null, port: 0, runner: fake, staticDir: null, recentFile: path.join(root, 'recent.json'), settingsFile: path.join(root, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false, picker: none });
    try {
      const r = await api<ErrorResponse>(s.url, 'POST', '/api/repos/pick');
      expect(r.status).toBe(501);
      expect(r.body.error).toMatch(/Windows/);
    } finally {
      await s.close();
    }
  });

  it("PATCH accept: qed accept in the task's checkout, the record must belong to the task, `record` is broadcast", async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    expect((await api(base, 'PATCH', '/api/tasks/T-001', { action: 'accept' })).status).toBe(400);
    expect((await api(base, 'PATCH', '/api/tasks/T-001', { action: 'accept', record: 'D-2000-01-01-T001' })).status).toBe(404);
    const wrong = await api<ErrorResponse>(base, 'PATCH', '/api/tasks/T-002', { action: 'accept', record: 'D-2026-10-15-T001' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('запись D-2026-10-15-T001 относится к задаче T-001 «Хранилище задач и решений в репо», а не к T-002 «Кэш ответов API»');
    writeRecord(root, { ...readRecord(root, 'D-2026-10-15-T001'), human_reviewed: false }); // the fixture ships it accepted
    expect(readRecord(root, 'D-2026-10-15-T001').human_reviewed).toBe(false);
    const ok = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-001', { action: 'accept', record: 'D-2026-10-15-T001' });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.task.id).toBe('T-001');
    // `qed accept --json` printed nothing for a person → the server's line: the record by number and title, no field names
    const title = readRecord(root, 'D-2026-10-15-T001').title;
    expect(ok.body.messages).toEqual([`${taskRef('D-2026-10-15-T001', title)}: запись отмечена — проверено тобой`]);
    expect(ok.body.messages[0]).toMatch(/^D-2026-10-15-T001 «Markdown-файл/);
    expect(fake.calls.at(-1)).toEqual(['accept', 'D-2026-10-15-T001', '--json', '--repo', root]);
    expect(readRecord(root, 'D-2026-10-15-T001').human_reviewed).toBe(true);
    const rm = await c.waitFor((m): m is Extract<ServerMessage, { type: 'record' }> => m.type === 'record' && m.record.id === 'D-2026-10-15-T001');
    expect(rm.record.task).toBe('T-001');
    expect((await api<{ record: DecisionRecord }>(base, 'GET', '/api/records/D-2026-10-15-T001')).body.record.human_reviewed).toBe(true);
  });

  it('PATCH kind / unuse: a bad kind or record number → 400 before any CLI call; qed kind / qed unuse in the task checkout; a refusal → 409', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Сравнить способы хранения', noAi: true });
    const id = made.body.task.id;
    const calls = fake.calls.length;
    const bad = await api<ErrorResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'kind', kind: 'research' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('вид задачи: «research» — бывает analysis или task');
    const missing = await api<ErrorResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'kind' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('не указан вид задачи (поле kind) — бывает analysis или task');
    expect((await api(base, 'PATCH', `/api/tasks/${id}`, { action: 'kind', kind: 'Analysis' })).status).toBe(400); // machine values only
    for (const record of ['', '  ', undefined, 42, 'D-1\nD-2']) {
      const r = await api<ErrorResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'unuse', record });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('не указана запись, которую убрать (поле record)');
    }
    expect(fake.calls.length).toBe(calls);

    const a = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'kind', kind: 'analysis' });
    expect(a.status, a.text).toBe(200);
    expect(fake.calls.at(-1)).toEqual(['kind', id, 'analysis', '--json', '--repo', root]);
    expect(a.body.task).toMatchObject({ id, kind: 'analysis', kind_manual: true });
    expect(a.body.messages).toEqual([]); // `--json` output is the card, not lines for a person
    const sent = await c.waitFor((m): m is Extract<ServerMessage, { type: 'task' }> => m.type === 'task' && m.task.id === id && m.task.kind === 'analysis');
    expect(sent.task.kind_manual).toBe(true);
    const t = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'kind', kind: 'task' });
    expect(t.status).toBe(200);
    expect(fake.calls.at(-1)).toEqual(['kind', id, 'task', '--json', '--repo', root]);
    expect(t.body.task).not.toHaveProperty('kind');
    expect(t.body.task.kind_manual).toBe(true);

    writeTask(root, {
      ...readTask(root, id),
      builds_on: [
        { decision: 'D-2026-10-15-T001', reason: 'то же хранилище' },
        { decision: 'D-2026-10-18-T002', reason: '', manual: true },
        // written by hand in a wrong shape: the board must still be able to remove it
        { decision: '-D-кривой', reason: '' },
      ],
    });
    const odd = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'unuse', record: '-D-кривой' });
    expect(odd.status, odd.text).toBe(200);
    expect(fake.calls.at(-1)).toEqual(['unuse', id, '--json', '--repo', root, '--', '-D-кривой']);
    const u = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'unuse', record: ' D-2026-10-15-T001 ' });
    expect(u.status, u.text).toBe(200);
    expect(fake.calls.at(-1)).toEqual(['unuse', id, '--json', '--repo', root, '--', 'D-2026-10-15-T001']);
    expect(u.body.task.builds_on).toEqual([{ decision: 'D-2026-10-18-T002', reason: '', manual: true }]);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'task' }> => m.type === 'task' && m.task.id === id && m.task.builds_on?.length === 1);
    // a record the task no longer builds on: the CLI refuses → 409 with its line and the card as it is
    const again = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'unuse', record: 'D-2026-10-15-T001' });
    expect(again.status).toBe(409);
    expect(again.body.messages).toEqual([`${id} «Сравнить способы хранения» не опирается на D-2026-10-15-T001`]);
    expect(again.body.task.builds_on).toEqual([{ decision: 'D-2026-10-18-T002', reason: '', manual: true }]);
    // a closed task keeps its kind: the CLI refuses → 409
    const closed = await api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-001', { action: 'kind', kind: 'analysis' });
    expect(closed.status).toBe(409);
    expect(closed.body.messages).toEqual(['T-001 «Хранилище задач и решений в репо» готова — вид можно менять, только пока задача в очереди или в работе']);
    expect(closed.body.task).not.toHaveProperty('kind');
    await api(base, 'PATCH', `/api/tasks/${id}`, { action: 'drop', reason: 'тест' });
  });

  it('PATCH edit: 400 before any CLI call; refused while links are searched; `qed edit` then a search in the background; a refusal frees the search', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Исходный текст задачи', noAi: true });
    const id = made.body.task.id;
    const linkResult = () => c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === id);
    const edit = (text: unknown) => api<PatchTaskResponse & ErrorResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text });
    const calls = fake.calls.length;
    for (const text of [undefined, 42, '', '   \n ']) {
      const r = await edit(text);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('текст задачи пустой');
    }
    const long = await edit('я'.repeat(TASK_TEXT_MAX + 1));
    expect(long.status).toBe(400);
    expect(long.body.error).toBe('текст задачи длиннее 10 000 символов');
    // a command-line argument cannot carry a NUL: a 400, not a failed CLI call (the same for a new task)
    const nul = await edit('до\0после');
    expect(nul.status).toBe(400);
    expect(nul.body.error).toBe('в тексте задачи нулевой символ — убери его');
    expect((await api(base, 'POST', '/api/tasks', { text: 'до\0после' })).status).toBe(400);
    expect(fake.calls.length).toBe(calls);

    // a search over the old text is running: the edit is refused — that search would write over the new text
    let release!: () => void;
    fake.linkGate = new Promise<void>((r) => (release = r));
    await api(base, 'POST', `/api/tasks/${id}/link`);
    const busy = await edit('Новый текст');
    expect(busy.status).toBe(409);
    expect(busy.body.messages).toEqual([`${id} «Исходный текст задачи»: связи ещё ищутся — изменить текст можно, когда поиск закончится`]);
    expect(fake.calls.some((a) => a[0] === 'edit')).toBe(false);
    release();
    expect((await linkResult()).ok).toBe(true);
    expect(readTask(root, id)).toMatchObject({ linked: true, parent: 'T-002' });

    // the edit: the text after `--` (it may start with a dash), the card in the answer and over WS, then the search
    fake.linkGate = new Promise<void>((r) => (release = r));
    const text = '- Новый текст\nс пояснением';
    const e = await edit(text);
    expect(e.status, e.text).toBe(200);
    expect(e.body.task).toMatchObject({ id, title: '- Новый текст', linked: false, parent: null, related: [] });
    expect(e.body.task.link_reasons).toBeUndefined();
    const i = fake.calls.findIndex((a) => a[0] === 'edit');
    expect(fake.calls[i]).toEqual(['edit', id, '--no-ai', '--json', '--repo', root, '--', text]);
    expect(fake.calls[i + 1]).toEqual(['link', id, '--repo', root]);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'task' }> => m.type === 'task' && m.task.id === id && m.task.title === '- Новый текст' && !m.task.linked);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state' && m.state.linking.includes(id));
    // another edit while this search runs waits for it, like a «повторить»
    expect((await edit('Ещё один текст')).status).toBe(409);
    expect((await api<PatchTaskResponse>(base, 'POST', `/api/tasks/${id}/link`)).body.messages).toEqual(['связи уже ищутся']);
    release();
    fake.linkGate = null;
    expect((await linkResult()).ok).toBe(true);
    expect(readTask(root, id)).toMatchObject({ title: '- Новый текст', linked: true, parent: 'T-002', related: ['T-001'] });

    // a refusal of the CLI (the same text) → 409 with its line; the search is not left held, and every board hears so
    // (a `state` sent while the CLI ran may have shown «ищу связи…»)
    const seen = c.all.length;
    const same = await edit(text);
    expect(same.status).toBe(409);
    expect(same.body.messages).toEqual([`${id} «- Новый текст»: текст не изменился — сохранять нечего`]);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.linking).toEqual([]);
    await vi.waitFor(() => expect(c.all.slice(seen).some((m) => m.type === 'state' && !m.state.linking.includes(id))).toBe(true));

    // the editor opened over another text (changed elsewhere meanwhile): the CLI gets its hash and refuses; a base that is
    // the card's text passes; a base that is no string is a 400
    const staleBase = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text: 'Поверх чужой правки', base: 'Исходный текст задачи' });
    expect(staleBase.status).toBe(409);
    expect(staleBase.body.messages).toEqual([`${id} «- Новый текст»: текст задачи изменили, пока его правили → открой правку заново`]);
    expect(fake.calls.at(-1)).toEqual(['edit', id, '--no-ai', '--json', '--repo', root, '--base-sha', textSha('Исходный текст задачи'), '--', 'Поверх чужой правки']);
    expect((await api<ErrorResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text: 'x', base: 42 })).status).toBe(400);
    fake.linkGate = new Promise<void>((r) => (release = r));
    const fromCard = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text: 'С правильной основой', base: `${text}\n` });
    expect(fromCard.status, fromCard.text).toBe(200);
    release();
    fake.linkGate = null;
    expect((await linkResult()).ok).toBe(true);

    // two boards save at once: one edit goes, the other one is told the search runs
    fake.linkGate = new Promise<void>((r) => (release = r));
    const both = await Promise.all([edit('Вариант А'), edit('Вариант Б')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    release();
    fake.linkGate = null;
    expect((await linkResult()).ok).toBe(true);

    // in work the CLI refuses: 409 with its line, nothing held
    await api(base, 'PATCH', `/api/tasks/${id}`, { action: 'start', force: true });
    const doing = await edit('Текст для задачи в работе');
    expect(doing.status).toBe(409);
    expect(doing.body.messages[0]).toMatch(/в работе — текст меняют, только пока задача в очереди$/);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.linking).toEqual([]);
    await api(base, 'PATCH', `/api/tasks/${id}`, { action: 'drop', reason: 'тест' });
  });

  it('PATCH edit in worktree mode: a session opened during the search gets what it found; a paused task is edited in its worktree', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    await setMode(c, 'worktree');
    try {
      const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Правка до старта', noAi: true });
      const id = made.body.task.id;
      const wt = path.join(root, '.qed', 'wt', id);
      const linkResult = () => c.waitFor((m): m is Extract<ServerMessage, { type: 'link-result' }> => m.type === 'link-result' && m.task === id);
      let release!: () => void;
      fake.linkGate = new Promise<void>((r) => (release = r));
      const e = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text: 'Правка до старта, с пояснением' });
      expect(e.status, e.text).toBe(200);
      expect(fake.calls.at(-1)).toEqual(['link', id, '--repo', root]); // no worktree yet → main
      // the session opens while the search runs: its copy has the new text and is unlinked
      const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: id });
      expect(opened.status, opened.text).toBe(201);
      expect(readTask(wt, id)).toMatchObject({ title: 'Правка до старта, с пояснением', linked: false, status: 'doing' });
      release();
      fake.linkGate = null;
      expect((await linkResult()).ok).toBe(true);
      expect(logs.some((l) => l.includes(`${id}: связи перенесены в рабочую копию`))).toBe(true);
      expect(readTask(wt, id)).toMatchObject({ title: 'Правка до старта, с пояснением', linked: true, parent: 'T-002', status: 'doing' });
      expect(readTask(wt, id).body).toContain('## Задача\nПравка до старта, с пояснением\n');

      // paused, the task keeps its worktree: the next edit and its search go there
      await api(base, 'DELETE', `/api/sessions/${opened.body.session.session_id}`);
      expect((await api(base, 'PATCH', `/api/tasks/${id}`, { action: 'pause' })).status).toBe(200);
      const again = await api<PatchTaskResponse>(base, 'PATCH', `/api/tasks/${id}`, { action: 'edit', text: 'Вторая правка' });
      expect(again.status, again.text).toBe(200);
      const n = fake.calls.map((a) => a[0]).lastIndexOf('edit');
      expect(fake.calls[n]).toEqual(['edit', id, '--no-ai', '--json', '--repo', wt, '--', 'Вторая правка']);
      expect(fake.calls[n + 1]).toEqual(['link', id, '--repo', wt]);
      expect((await linkResult()).ok).toBe(true);
      expect(readTask(wt, id)).toMatchObject({ title: 'Вторая правка', linked: true, status: 'backlog' });
    } finally {
      fake.linkGate = null;
      await setMode(c, 'shared');
    }
  });

  it('the pid arriving after the SessionStart hook and the pty exit rewrite the session file: the hook’s kind stays, background kinds only while background', async () => {
    const id = '5e5e5e5e-0000-4000-8000-000000000031';
    const started = nowIso();
    srv.app.sessions.register({ session_id: id, task: 'T-002', state: 'background', started, updated: started, cwd: root, cols: 120, rows: 30, worktree: false }, root);
    // what `qed hook` wrote before the pid came (on Windows ConPTY reports it up to ~10 s after the start)
    writeSession(root, { session_id: id, task: 'T-002', state: 'background', started, updated: started, cwd: root, kind: 'analysis', background_kinds: ['subagent'] });
    srv.app.pty.emit('pid', id, 4242);
    expect(readSession(root, id)).toMatchObject({ pid: 4242, state: 'background', kind: 'analysis', background_kinds: ['subagent'] });
    srv.app.pty.emit('exit', id, 0);
    const ended = readSession(root, id)!;
    expect(ended).toMatchObject({ state: 'ended', end_reason: 'exit', kind: 'analysis' });
    expect(ended).not.toHaveProperty('background_kinds');
    await api(base, 'DELETE', `/api/sessions/${id}`);
    expect(readSession(root, id)!.kind).toBe('analysis');
  });

  it('hook with qed_session: the new session id after /clear stays on the owner tab — no second session', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status, r.text).toBe(201);
    const owner = r.body.session.session_id;
    const fresh = 'c1ea0000-0000-4000-8000-000000000021';
    const h = await api<{ session: SessionInfo }>(base, 'POST', '/hook', { event: 'session-start', session_id: fresh, task: 'T-002', cwd: root, payload: { source: 'clear' }, state: 'running', qed_session: owner });
    expect(h.body.session.session_id).toBe(owner);
    expect(h.body.session.state).toBe('running');
    const st = await api<AppState>(base, 'GET', '/api/state');
    expect(st.body.sessions.map((s) => s.session_id)).toContain(owner);
    expect(st.body.sessions.map((s) => s.session_id)).not.toContain(fresh);
    expect(logs.some((l) => l.includes(`новый идентификатор ${fresh}`))).toBe(true);
    // the hook keeps writing the new id's file; the watcher applies it to the owner (a file counts only when strictly
    // newer than memory, so stamp it ahead: writeSession would overwrite `updated` with now)
    writeFileAtomic(sessionPath(root, fresh), JSON.stringify({ session_id: fresh, task: 'T-002', state: 'needs_input', started: nowIso(), updated: nowIso(new Date(Date.now() + 2000)), cwd: root }));
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === owner && m.session.state === 'needs_input', 15_000);
    expect(srv.app.sessions.get(fresh)!.session_id).toBe(owner);
    expect(srv.app.sessions.list().filter((s) => s.task === 'T-002' && isLiveState(s.state))).toHaveLength(1);
    await api(base, 'DELETE', `/api/sessions/${owner}`);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session-removed' }> => m.type === 'session-removed' && m.id === owner);
    const after = await api<AppState>(base, 'GET', '/api/state');
    expect(after.body.sessions.some((s) => s.session_id === owner || s.session_id === fresh)).toBe(false);
    // a late SessionEnd of the alias after the kill is ignored (tombstoned with the owner)
    const late = await api<{ session: SessionInfo | null }>(base, 'POST', '/hook', { event: 'session-end', session_id: fresh, task: 'T-002', cwd: root, payload: { reason: 'other' }, state: 'ended', qed_session: owner });
    expect(late.body.session).toBeNull();
  });

  it("B2: switching repos hides the other repo's sessions and link jobs; task ids repeat across repos", async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const c = await ws();
    await c.waitFor(isType('state'));
    const a = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(a.status, a.text).toBe(201);
    const aid = a.body.session.session_id;
    const other = makeRepo('qed-репоБ-');
    await api(base, 'POST', '/api/repos', { path: other });
    const stB = await api<AppState>(base, 'GET', '/api/state');
    expect(stB.body.sessions).toEqual([]);
    expect(stB.body.graph.nodes.find((n) => n.id === 'T-002')!.live).toBeNull();
    // A's terminal goes on: B's board counts it among the other projects' (T-030)
    expect(stB.body.away.map((s) => [s.session_id, s.repo])).toEqual([[aid, root]]);
    // a hook of the repo-A pty session arriving now updates it and surfaces in B as `away`, never as B's `session`
    const h = await api<{ session: SessionInfo | null }>(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: aid, task: 'T-002', cwd: root, payload: {} });
    expect(h.body.session!.state).toBe('running');
    expect((await api<AppState>(base, 'GET', '/api/state')).body.sessions).toEqual([]);
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'away' }> => m.type === 'away' && m.session.session_id === aid && m.session.state === 'running');
    expect(c.all.some((m) => m.type === 'session' && m.session.session_id === aid && m.session.state === 'running')).toBe(false);
    // an unknown hook-only session of repo A (cwd in a subfolder) is not filed under B
    const foreign = await api<{ session: SessionInfo | null }>(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: 'f0f0f0f0-0000-4000-8000-000000000001', task: 'T-002', cwd: path.join(root, 'src'), payload: {} });
    expect(foreign.body.session).toBeNull();
    // T-002 of repo B opens its own pty in B (main of B is free: A's session does not count)
    const b = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(b.status, b.text).toBe(201);
    expect(b.body.session.session_id).not.toBe(aid);
    expect(b.body.session).toMatchObject({ cwd: other, worktree: false });
    expect(fake.calls.at(-1)).toEqual(['start', 'T-002', '--session', b.body.session.session_id, '--json', '--repo', other]);
    // back to A: its session is listed again, B's is not
    await api(base, 'POST', '/api/repos', { path: root });
    const stA = await api<AppState>(base, 'GET', '/api/state');
    expect(stA.body.sessions.map((s) => s.session_id)).toContain(aid);
    expect(stA.body.sessions.map((s) => s.session_id)).not.toContain(b.body.session.session_id);
    expect(stA.body.sessions.find((s) => s.session_id === aid)!.state).toBe('running');
    await api(base, 'DELETE', `/api/sessions/${aid}`);
    await api(base, 'DELETE', `/api/sessions/${b.body.session.session_id}`);
  });

  it('B4: a client connected with ?records=1 keeps record nodes on every state broadcast', async () => {
    const rich = await ws('?records=1');
    const plain = await ws();
    await rich.waitFor(isType('state'));
    await plain.waitFor(isType('state'));
    srv.app.broadcastState();
    const r = await rich.waitFor(isType('state'));
    const p = await plain.waitFor(isType('state'));
    expect(r.state.graph.nodes.some((n) => n.kind === 'record')).toBe(true);
    expect(r.state.graph.edges.some((e) => e.kind === 'decision')).toBe(true);
    expect(p.state.graph.nodes.some((n) => n.kind === 'record')).toBe(false);
  });

  it('server restart: live session files without a living pid become ended (server restart)', async () => {
    const other = makeRepo('qed-рестарт-');
    const sid = '3c3c3c3c-0000-4000-8000-000000000010';
    writeSession(other, { session_id: sid, task: 'T-002', state: 'running', started: nowIso(), updated: nowIso(), cwd: other, pid: 999_999_999 });
    const alive = '4d4d4d4d-0000-4000-8000-000000000011';
    writeSession(other, { session_id: alive, task: 'T-002', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: other, pid: process.pid });
    const s2 = await startServer({ root: other, port: 0, runner: fake, staticDir: null, recentFile: path.join(other, 'recent.json'), settingsFile: path.join(other, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    try {
      const st = await api<AppState>(s2.url, 'GET', '/api/state');
      expect(st.body.sessions.find((s) => s.session_id === sid)).toMatchObject({ state: 'ended', end_reason: 'server restart' });
      expect(st.body.sessions.find((s) => s.session_id === alive)).toMatchObject({ state: 'waiting' });
      expect(readSession(other, sid)).toMatchObject({ state: 'ended', end_reason: 'server restart' });
      expect(readSession(other, alive)!.state).toBe('waiting');
    } finally {
      await s2.close();
    }
  });

  it('qed open / qed sessions talk to the server (sessions = live only, --all adds ended); no server → exit-2 error', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const root = makeRepo('qed-список-сессий-');
    const srv = await startServer({ root, port: 0, runner: fakeRunner(), pty: new FakePty() as unknown as PtyManager, staticDir: null, watch: false, mergeRetryMs: 0,
      recentFile: path.join(root, 'recent.json'), settingsFile: path.join(root, 'settings.json'), log: () => {} });
    const base = srv.url;
    const { listSessions, openTask } = await import('./client.js');
    const past = '02f00f00-0000-4000-8000-000000000035';
    await api(base, 'POST', '/hook', { event: 'session-end', session_id: past, cwd: root, payload: { reason: 'выход' } });
    const { ValidationFailure } = await import('../cli.js');
    const logsOut: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logsOut.push(a.join(' '));
    try {
      const s = await openTask('T-002', { port: srv.port, repo: root });
      expect(s.task).toBe('T-002');
      // number with title, state by its label, «рабочая копия» instead of «worktree»; no session id for a person
      expect(logsOut).toEqual(['T-002 «Кэш ответов API»: сессия открыта — запускается', `папка: ${root}`, `терминал: ${base}`]);
      const again = await openTask('T-002', { port: srv.port, repo: root, json: true });
      expect(again.session_id).toBe(s.session_id);
      expect(JSON.parse(logsOut.at(-1)!).session_id).toBe(s.session_id);
      await openTask('T-002', { port: srv.port, repo: root });
      expect(logsOut.at(-3)).toBe('T-002 «Кэш ответов API»: сессия уже открыта — запускается');
      const n = logsOut.length;
      const list = await listSessions({ port: srv.port, repo: root });
      expect(list.some((x) => x.session_id === s.session_id)).toBe(true);
      expect(list.every((x) => isLiveState(x.state))).toBe(true);
      const table = logsOut.slice(n);
      expect(table[0]).toMatch(/^задача +состояние +обновлено +сессия$/);
      const row = table.find((l) => l.includes(s.session_id))!;
      expect(row).toMatch(/^T-002 «Кэш ответов API» +запускается +\d{2}\.\d{2}\.\d{4} \d{2}:\d{2} +[0-9a-f-]{36}$/);
      expect(table.join('\n')).not.toMatch(DONE_MARKER_RE); // Claude may retell this output
      // what a stop would close: the server counts the live processes of its terminals (QED.exe asks before a restart)
      const health = await api<HealthResponse>(base, 'GET', '/api/health');
      expect(health.body.live).toBe(1);
      expect(health.body.waiting).toBeLessThanOrEqual(health.body.live);
      const all = await listSessions({ port: srv.port, repo: root, all: true, json: true });
      expect(all.length).toBeGreaterThanOrEqual(list.length);
      expect(all).toContainEqual(expect.objectContaining({ session_id: past, state: 'ended' }));
      await expect(openTask('T-999', { port: srv.port, repo: root })).rejects.toBeInstanceOf(ValidationFailure);
      await api(base, 'DELETE', `/api/sessions/${s.session_id}`);
      // nothing live, ended ones exist → a hint how to see them, without «заверш…»
      const m = logsOut.length;
      await listSessions({ port: srv.port, repo: root });
      expect(logsOut.slice(m)).toEqual([expect.stringMatching(/^живых сессий нет; закончились: \d+ \(показать — qed sessions --all\)$/)]);
      // a port nobody listens on
      const dead = await startServer({ root: null, port: 0, runner: fake, staticDir: null, recentFile: path.join(root, 'dead-recent.json'), settingsFile: path.join(root, 'dead-settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
      const deadPort = dead.port;
      await dead.close();
      await expect(listSessions({ port: deadPort })).rejects.toThrow(/^сервер QED не запущен: http:\/\/127\.0\.0\.1:\d+ не отвечает.* — запусти его: qed serve$/);
    } finally {
      console.log = orig;
      await srv.close();
    }
  });

  it('humanTime: local ISO stamp → дд.мм.гггг чч:мм', async () => {
    const { humanTime } = await import('./client.js');
    expect(humanTime('2026-10-21T09:05:59+03:00')).toBe('21.10.2026 09:05');
    expect(humanTime('вчера')).toBe('вчера');
  });

  it('shutdown with a live pty: killed, session file says ended (server shutdown), nothing left live', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '60000';
    const other = makeRepo('qed-выход-');
    const s2 = await startServer({ root: other, port: 0, runner: fake, staticDir: null, recentFile: path.join(other, 'recent.json'), settingsFile: path.join(other, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    const r = await api<CreateSessionResponse>(s2.url, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const t0 = Date.now();
    await s2.close();
    // Must kill the 60 s child promptly rather than waiting for it to exit on its own.
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(s2.app.pty.liveIds()).toEqual([]);
    expect(readSession(other, id)).toMatchObject({ state: 'ended', end_reason: 'server shutdown' });
    await expect(api(s2.url, 'GET', '/api/state')).rejects.toThrow();
  });

  it('a repo without commits: the second task shares the main folder — one warning with the task title and what to do', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-безкоммитов-'));
    fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
    initCachedTestRepo(dir); // no commit: git cannot create a worktree
    const s2 = await startServer({ root: dir, port: 0, runner: fake, pty: new FakePty() as unknown as PtyManager, staticDir: null, recentFile: path.join(dir, 'recent.json'), settingsFile: path.join(dir, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    const c = await connect(`${s2.url.replace('http', 'ws')}/ws`);
    try {
      await c.waitFor(isType('state'));
      const first = await api<CreateSessionResponse>(s2.url, 'POST', '/api/sessions', { task: 'T-002' });
      expect(first.status, first.text).toBe(201);
      expect(first.body.session).toMatchObject({ cwd: dir, worktree: false });
      const made = await api<CreateTaskResponse>(s2.url, 'POST', '/api/tasks', { text: 'Вторая задача без коммитов', noAi: true });
      const second = await api<CreateSessionResponse>(s2.url, 'POST', '/api/sessions', { task: made.body.task.id });
      expect(second.status, second.text).toBe(201);
      expect(second.body.session).toMatchObject({ cwd: dir, worktree: false });
      // each one is told why it is in the main folder (T-115); the second one — that another task is there too
      const toastOf = (id: string) => c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.message.startsWith(`${id} `));
      expect(await toastOf('T-002')).toMatchObject({ level: 'warn', message: expect.stringMatching(/: работает в основной папке — для своей рабочей копии нужен хотя бы один коммит$/) });
      expect(await toastOf(made.body.task.id)).toMatchObject({
        level: 'warn',
        message: `${made.body.task.id} «Вторая задача без коммитов»: работает в основной папке вместе с другой задачей — для своей рабочей копии нужен хотя бы один коммит`,
      });
    } finally {
      c.close();
      await s2.close();
    }
  });

  it('T-115: .qed/ not in git yet — QED commits .qed/config.yaml alone and the task gets its own worktree', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-qed-не-в-git-'));
    fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
    initCachedTestRepo(dir);
    fs.writeFileSync(path.join(dir, 'app.txt'), 'app\n');
    commit(dir, 'history', ['app.txt']);
    fs.writeFileSync(path.join(dir, 'app.txt'), 'чужая правка\n'); // somebody's work: not committed by QED
    const head = gitOk(['rev-parse', 'HEAD'], dir);
    const s2 = await startServer({ root: dir, port: 0, runner: fake, pty: new FakePty() as unknown as PtyManager, staticDir: null, recentFile: path.join(dir, 'recent.json'), settingsFile: path.join(dir, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    try {
      const r = await api<CreateSessionResponse>(s2.url, 'POST', '/api/sessions', { task: 'T-002' });
      expect(r.status, r.text).toBe(201);
      expect(r.body.session).toMatchObject({ cwd: worktreePath(dir, 'T-002'), worktree: true });
      expect(gitOk(['rev-parse', 'HEAD~1'], dir)).toBe(head);
      expect(gitOk(['show', '--name-only', '--format=', 'HEAD'], dir)).toBe('.qed/config.yaml');
      expect(git(['status', '--porcelain', '--', 'app.txt'], dir).stdout).toBe(' M app.txt\n');
      expect(fs.existsSync(path.join(worktreePath(dir, 'T-002'), '.qed', 'config.yaml'))).toBe(true);
    } finally {
      await s2.close();
    }
  });

  it('busy port → clear error; no repo → state.repo null; serve without a path does not auto-open the last repo', async () => {
    await expect(startServer({ root: null, port: srv.port, runner: fake, staticDir: null, recentFile: path.join(root, 'busy-recent.json'), settingsFile: path.join(root, 'busy-settings.json'), mergeRetryMs: 0, log: () => {}, watch: false })).rejects.toThrow(/занят/);
    const s3 = await startServer({ root: null, port: 0, runner: fake, staticDir: null, recentFile: path.join(root, 'recent.json'), settingsFile: path.join(root, 'settings.json'), mergeRetryMs: 0, log: () => {}, watch: false });
    try {
      const st = await api<AppState>(s3.url, 'GET', '/api/state');
      expect(st.body.repo).toBeNull();
      expect(st.body.recent.length).toBeGreaterThan(0);
      expect((await api<ErrorResponse>(s3.url, 'POST', '/api/tasks', { text: 'x' })).status).toBe(400);
    } finally {
      await s3.close();
    }
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-noqed-'));
    expect(resolveServeRoot(undefined, plain)).toBeNull(); // SPEC §«Интерфейс»: recent is a hint in the UI, not an implicit choice
    expect(resolveServeRoot(undefined, path.join(root, '.qed', 'tasks'))).toBe(root);
    expect(resolveServeRoot(root)).toBe(root);
    expect(() => resolveServeRoot(plain)).toThrow(/qed init/);
  });

  it('T-034 on the PC: /api/me says «pc»; the devices’ routes → 400 device-only; /api/ping is unknown; /api/remote without the part → 404', async () => {
    expect((await api(base, 'GET', '/api/me')).body).toEqual({ where: 'pc', remote_url: null });
    for (const [method, p] of [
      ['DELETE', '/api/me'],
      ['POST', '/api/pair/claim'],
      ['GET', '/api/pair/status?request=x'],
      ['GET', '/api/push'],
      ['PUT', '/api/push'],
      ['DELETE', '/api/push'],
    ] as const) {
      const r = await api<ErrorResponse>(base, method, p, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(r.status, `${method} ${p}`).toBe(400);
      expect(r.body.code).toBe('device-only');
    }
    expect((await api(base, 'GET', '/api/ping?n=1')).status).toBe(404);
    expect((await api(base, 'GET', '/api/remote')).status).toBe(404);
    expect((await api(base, 'POST', '/api/remote/pairing')).status).toBe(404);
    // the Origin rule of the board stays in front of all of it
    expect((await api(base, 'GET', '/api/me', undefined, undefined, { Origin: 'https://qed.example.com' })).status).toBe(403);
  });

  it('T-034 DNS rebinding: the board’s API and socket answer only by the names of this machine (the pairing code is behind them)', async () => {
    const status = (p: string, host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: srv.port, path: p, headers: { Host: host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    expect(await status('/api/state', `rebind.attacker.example:${srv.port}`)).toBe(421);
    expect(await status('/api/remote', 'rebind.attacker.example')).toBe(421);
    expect(await status('/api/state', 'localhost:5173')).toBe(200); // the vite dev server forwards with its own Host
    expect(await status('/api/state', `[::1]:${srv.port}`)).toBe(200);
    expect(await status('/api/state', `127.0.0.1:${srv.port}`)).toBe(200);
    expect(await status('/no-ui', 'rebind.attacker.example')).toBe(404); // the static UI is no secret: not gated
    const upgrade = await new Promise<number>((resolve, reject) => {
      const s = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { Host: 'rebind.attacker.example' } });
      s.on('unexpected-response', (_q, res) => {
        resolve(res.statusCode ?? 0);
        s.terminate();
      });
      s.on('open', () => reject(new Error('принят')));
      s.on('error', reject);
    });
    expect(upgrade).toBe(421);
  });

  it('T-034 WS on the PC: ping → pong; presence is taken quietly; a malformed one → error', async () => {
    const c = await ws();
    await c.waitFor(isType('state'));
    c.send({ type: 'ping' });
    await c.waitFor(isType('pong'));
    c.send({ type: 'presence', visible: false });
    c.send({ type: 'ping' });
    await c.waitFor(isType('pong'));
    expect(c.all.some((m) => m.type === 'error')).toBe(false);
    c.send({ type: 'presence' });
    expect((await c.waitFor(isType('error'))).message).toMatch(/visible/);
  });

  it('T-034 a resize reaches every board as the session with its new size; the same size again sends nothing', async () => {
    const sid = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: sid, task: null, cwd: root, payload: {} });
    const c = await ws();
    await c.waitFor(isType('state'));
    expect((await api(base, 'POST', `/api/sessions/${sid}/resize`, { cols: 120, rows: 40 })).status).toBe(200);
    const m = await c.waitFor((x): x is Extract<ServerMessage, { type: 'session' }> => x.type === 'session' && x.session.session_id === sid && x.session.cols === 120);
    expect(m.session.rows).toBe(40);
    await api(base, 'POST', `/api/sessions/${sid}/resize`, { cols: 120, rows: 40 });
    await new Promise((res) => setTimeout(res, 100));
    expect(c.all.filter((x) => x.type === 'session' && x.session.session_id === sid)).toHaveLength(1);
    await api(base, 'DELETE', `/api/sessions/${sid}`);
  });
});

describe('qed serve (HTTP + WS): real ConPTY argv, exit and crash', () => {
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  const conns: Conn[] = [];
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG', 'QED_PTY_CMD', 'QED_PTY_ARGS', 'QED_TASK'];

  beforeAll(async () => {
    root = makeRepo('qed-маршруты-pty-');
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

  it('keys typed into the terminal of an ended session are dropped quietly; an unknown session still gets the error', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '0';
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', prompt: 'привет' });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.exit_code !== undefined);
    // what xterm sends when the person clicks into the grey tab and types: a focus report, a key
    c.send({ type: 'input', session: id, data: '\x1b[I' });
    c.send({ type: 'input', session: id, data: 'a' });
    c.send({ type: 'input', session: 'nope', data: 'x' });
    expect((await c.waitFor(isType('error'))).message).toMatch(/не принимает ввод/);
    expect(c.all.filter((m) => m.type === 'error')).toHaveLength(1);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('a Claude process that falls (non-zero exit, not killed): crashed + one error notification with the task title and the button to press', async () => {
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', 'process.exit(3)']);
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const crashed = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'crashed', 15_000);
    expect(crashed.session).toMatchObject({ exit_code: 3, end_reason: 'exit 3' }); // machine value; the UI shows «код выхода 3»
    const err = await c.waitFor((m): m is Extract<ServerMessage, { type: 'toast' }> => m.type === 'toast' && m.level === 'error');
    expect(err.message).toBe('T-002 «Кэш ответов API»: процесс Claude упал (код выхода 3) — «продолжить» в терминале');
    expect(err.message).not.toMatch(DONE_MARKER_RE);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /api/sessions: the prompt reaches claude; a done task opens without qed start; dropped → 409', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '0';
    const log = path.join(root, 'fake-claude.log');
    process.env.QED_FAKE_LOG = log;
    const c = await ws();
    await c.waitFor(isType('state'));
    expect(readTask(root, 'T-001').status).toBe('done');
    const startsBefore = fake.calls.filter((a) => a[0] === 'start' && a[1] === 'T-001').length;
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-001', prompt: '/qed-done T-001', cols: 400, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    expect(fake.calls.filter((a) => a[0] === 'start' && a[1] === 'T-001').length).toBe(startsBefore);
    expect(readTask(root, 'T-001').status).toBe('done');
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'ended', 15_000);
    const argv = (JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)!) as { argv: string[] }).argv;
    expect(argv).toEqual(['--mcp-config', expect.any(String), '--session-id', id, '-n', 'T-001 Хранилище задач и решений в репо', '--settings', expect.any(String), '/qed-done T-001']);
    expect(JSON.parse(argv[1])).toEqual({
      mcpServers: { qed: { type: 'http', url: `http://127.0.0.1:${srv.port}/mcp?session=${id}` } },
    });
    expect(JSON.parse(argv[7])).toEqual({
      subagentStatusLine: { type: 'command', command: expect.stringMatching(/ hook agents$/) },
      permissions: { deny: [] },
      statusLine: { type: 'command', command: expect.stringMatching(/ hook status$/) },
      hooks: chatHooks(srv.port),
    });
    await api(base, 'DELETE', `/api/sessions/${id}`);
    // a dropped task gets no session
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Отменённая', noAi: true });
    await api(base, 'PATCH', `/api/tasks/${made.body.task.id}`, { action: 'drop', reason: 'тест' });
    const refused = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: made.body.task.id });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: `${made.body.task.id} «Отменённая» отменена — верни её в очередь, потом открывай сессию` });
  });

  it('POST /api/sessions {task: null}: a chat without a task — main checkout, no qed start, no card, no QED_TASK; every call a new chat', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const log = path.join(root, 'fake-claude-chat.log');
    process.env.QED_FAKE_LOG = log;
    process.env.QED_TASK = 'T-003';
    const c = await ws();
    await c.waitFor(isType('state'));
    const startsBefore = fake.calls.filter((a) => a[0] === 'start').length;
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 100, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const s = r.body.session;
    expect(s).toMatchObject({ task: null, chat: true, state: 'starting', cwd: root, cols: 100, rows: 30, worktree: false });
    expect(fake.calls.filter((a) => a[0] === 'start').length).toBe(startsBefore);
    expect(readSession(root, s.session_id)).toMatchObject({ session_id: s.session_id, task: null, cwd: root });
    for (const id of ['T-001', 'T-002', 'T-003']) expect(readTask(root, id).sessions).not.toContain(s.session_id);
    let entry: { argv: string[]; env: Record<string, string>; cwd: string } | undefined;
    for (const until = Date.now() + 15_000; !entry && Date.now() < until; await new Promise((res) => setTimeout(res, 50))) {
      const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      const line = lines.find((l) => l.includes(s.session_id));
      if (line) entry = JSON.parse(line);
    }
    expect(entry, 'the fake claude did not start').toBeDefined();
    expect(entry!.argv).toEqual(['--mcp-config', expect.any(String), '--session-id', s.session_id, '--settings', expect.any(String)]);
    expect(JSON.parse(entry!.argv[1])).toEqual({
      mcpServers: { qed: { type: 'http', url: `http://127.0.0.1:${srv.port}/mcp?session=${s.session_id}` } },
    });
    expect(JSON.parse(entry!.argv[5])).toEqual({
      subagentStatusLine: { type: 'command', command: expect.stringMatching(/ hook agents$/) },
      permissions: { deny: [] },
      statusLine: { type: 'command', command: expect.stringMatching(/ hook status$/) },
      hooks: chatHooks(srv.port),
    });
    expect(entry!.env.QED_TASK).toBeUndefined();
    expect(entry!.env).toMatchObject({ QED_SESSION: s.session_id, QED_REPO: root });
    expect(path.resolve(entry!.cwd)).toBe(path.resolve(root));
    const beforeClose = fake.calls.length;
    expect((await api(base, 'POST', `/api/sessions/${s.session_id}/chat`, { text: 'закрой задачу T-002 без выкладки' })).status).toBe(204);
    expect(fake.calls.slice(beforeClose).map((args) => args.slice(0, 3))).toEqual([['close-request', 'T-002', '--skip-release'], ['close-request', 'T-002', '--poll']]);
    const stateOf = async () => (await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((x) => x.session_id === s.session_id);
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: s.session_id, task: null, cwd: root, payload: { source: 'startup' }, state: 'running' });
    expect(await stateOf()).toMatchObject({ state: 'waiting', chat: true, task: null });
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: s.session_id, task: null, cwd: root, payload: { prompt: 'как устроен сервер?' }, state: 'running' });
    expect((await stateOf())!.state).toBe('running');
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: s.session_id, task: null, cwd: root, payload: { source: 'clear' }, state: 'running' });
    expect((await stateOf())!.state).toBe('running');
    const r2 = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null });
    expect(r2.status, r2.text).toBe(201);
    expect(r2.body.session.session_id).not.toBe(s.session_id);
    expect((await api(base, 'POST', '/api/sessions', {})).status).toBe(400);
    for (const id of [s.session_id, r2.body.session.session_id]) expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
    process.env.QED_CLAUDE_BIN = WIN ? 'C:\\nonexistent\\claude.exe' : '/nonexistent/claude';
    const bad = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: null });
    expect(bad.status).toBe(500);
    expect(bad.body.error).toMatch(/^чат без задачи: Claude Code не запустился — /);
    const crashed = (await api<AppState>(base, 'GET', '/api/state')).body.sessions.find((x) => x.chat && x.state === 'crashed')!;
    await api(base, 'DELETE', `/api/sessions/${crashed.session_id}`);
  });
});

