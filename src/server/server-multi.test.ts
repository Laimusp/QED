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
import { commit, git, gitOk, initTestRepo, isRepo } from '../shared/git.js';
import {
  activeMergePath,
  clearActiveMerge,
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
  writeActiveMerge,
  writeFileAtomic,
  writeRecord,
  writeRelease,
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
import { FakePty } from './chat-testkit.js';
import { resolveServeRoot, startServer, type RunningServer } from './serve.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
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

describe('qed serve (HTTP + WS): pty attach in the middle of output', () => {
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


  it('attach in the middle of output: the snapshot and the frames held meanwhile give the client exactly the server screen', async () => {
    process.env.QED_PTY_CMD = process.execPath;
    // Emit lines 0..199 immediately, then pause for a keystroke so `attach` always lands strictly mid-stream before 200..399.
    const script = [
      'let s=""; for(let i=0;i<200;i++) s+="line "+i+"\\r\\n"; process.stdout.write(s);',
      'process.stdin.setRawMode?.(true); process.stdin.resume();',
      'process.stdin.once("data",()=>{ let i=200; const t=setInterval(()=>{ let out=""; for(let k=0;k<8&&i<400;k++) out+="line "+(i++)+"\\r\\n"; process.stdout.write(out); if(i>=400){ clearInterval(t); process.exit(0); } }, 5); });',
    ].join(' ');
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', script]);
    const c = await ws();
    await c.waitFor(isType('state'));
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 80, rows: 10 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    await expect.poll(() => srv.app.pty.scrollback(id).toString('utf8'), { timeout: 10_000 }).toContain('line 199');
    c.send({ type: 'attach', session: id });
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'term-scrollback' }> => m.type === 'term-scrollback' && m.session === id, 10_000);
    // Resume the child so lines 200..399 stream live after the snapshot.
    c.send({ type: 'input', session: id, data: 'g' });
    await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.state === 'ended', 20_000);
    // the browser: reset + snapshot, then every frame after it
    const lines = async (chunks: Buffer[]): Promise<string[]> => {
      const t: HeadlessTerminal = new headlessPkg.Terminal({ cols: 80, rows: 10, scrollback: 5000, allowProposedApi: true });
      for (const ch of chunks) await new Promise<void>((res) => t.write(ch, res));
      const out: string[] = [];
      for (let y = 0; y < t.buffer.normal.length; y++) out.push(t.buffer.normal.getLine(y)?.translateToString(true) ?? '');
      return out;
    };
    const termMsgs = () => c.all.filter((m): m is Extract<ServerMessage, { type: 'term' | 'term-scrollback' }> => (m.type === 'term' || m.type === 'term-scrollback') && m.session === id);
    // node-pty flushes trailing output asynchronously after exit: poll until line 399 arrives instead of sleeping blindly.
    await expect
      .poll(
        async () => {
          const client = await lines(termMsgs().map((m) => Buffer.from(m.data, 'base64')));
          return client.includes('line 399');
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    const msgs = termMsgs();
    expect(msgs[0]).toMatchObject({ type: 'term-scrollback', cols: 80, rows: 10 }); // the size the snapshot was taken at
    expect(msgs.filter((m) => m.type === 'term-scrollback')).toHaveLength(1);
    const client = await lines(msgs.map((m) => Buffer.from(m.data, 'base64')));
    const server = await lines([(await srv.app.pty.snapshot(id))!.data]);
    expect(client).toEqual(server);
    const numbered = client.filter((l) => /^line \d+$/.test(l));
    expect(numbered).toEqual(Array.from({ length: 400 }, (_, i) => `line ${i}`)); // none lost, none twice
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });
});

describe('T-030: one server, several projects', () => {
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  let pty: FakePty;
  /** the project the server starts with; tests open their own pairs too */
  let home: string;
  const logs: string[] = [];
  const conns: Conn[] = [];
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_EXIT_DELAY_MS', 'QED_PTY_CMD', 'QED_PTY_ARGS'];

  beforeAll(async () => {
    home = makeRepo('qed-дом-');
    fake = fakeRunner();
    pty = new FakePty();
    srv = await startServer({
      root: home,
      port: 0,
      runner: fake,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(path.dirname(home), `${path.basename(home)}-recent.json`),
      settingsFile: path.join(path.dirname(home), `${path.basename(home)}-settings.json`),
      log: (l) => void logs.push(l),
      watch: false,
    });
    base = srv.url;
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fake.failLink = false;
    fake.linkGate = null;
    delete fake.linkKind;
    fake.gates = {};
    for (const id of srv.app.pty.liveIds()) await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  afterAll(async () => {
    for (const c of conns) c.close();
    await srv.close();
  });

  async function ws(): Promise<Conn> {
    const c = await connect(`${base.replace('http', 'ws')}/ws`);
    conns.push(c);
    await c.waitFor(isType('state'));
    return c;
  }

  /** The board opens `dir` (POST /api/repos), as its project menu does. */
  async function show(dir: string): Promise<void> {
    const r = await api(base, 'POST', '/api/repos', { path: dir });
    expect(r.status, r.text).toBe(200);
  }

  /** `parallel.mode` of a project before the server reads it (setRepo reloads the config). */
  function modeOf(dir: string, mode: 'worktree' | 'shared'): void {
    const cfg = path.join(dir, '.qed', 'config.yaml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/mode: (worktree|shared)/, `mode: ${mode}`));
  }

  /** A session of `task` in the open project: Claude Code (the fake one) waits in its terminal. */
  async function spawn(task: string, extra: Record<string, unknown> = {}): Promise<SessionInfo> {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task, ...extra });
    expect(r.status, r.text).toBe(201);
    return r.body.session;
  }

  it('T-167: the board goes to another project while a session opens — its worktree stays out of that project’s watcher, the session is `away` there', async () => {
    const a = makeRepo('qed-запускА-');
    const b = makeRepo('qed-запускБ-');
    modeOf(a, 'worktree');
    await show(a);
    const c = await ws();
    const app = srv.app;
    const add = vi.spyOn(app, 'watcherAddCheckout');
    // the switch lands while git looks at A (the first wait of the spawn): another board, a row of «Ждут тебя»
    const trust = vi.spyOn(app, 'trustGit').mockImplementationOnce(async () => {
      await app.setRepo(b);
    });
    try {
      const s = await spawn('T-002');
      expect(s).toMatchObject({ task: 'T-002', worktree: true, cwd: path.join(a, '.qed', 'wt', 'T-002') });
      // B's watcher would read A's worktree as B's: its cards and sessions among B's
      expect(add).not.toHaveBeenCalled();
      const st = (await api<AppState>(base, 'GET', '/api/state')).body;
      expect(st.repo?.root).toBe(b);
      expect(st.sessions.some((x) => x.session_id === s.session_id)).toBe(false);
      expect(st.away).toEqual([expect.objectContaining({ session_id: s.session_id, repo: a, title: 'Кэш ответов API' })]);
      await c.waitFor((x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === s.session_id);
      expect(c.all.some((x) => x.type === 'session' && x.session.session_id === s.session_id)).toBe(false);
    } finally {
      add.mockRestore();
      trust.mockRestore();
    }
  });

  it('T-167: a session file of another project’s terminal reaching the watcher goes as `away`, never among the open project’s', async () => {
    const a = makeRepo('qed-файлА-');
    const b = makeRepo('qed-файлБ-');
    await show(a);
    const s = await spawn('T-002');
    await show(b);
    const c = await ws();
    // newer than memory, so stamped ahead (writeSession would stamp now)
    const file = sessionPath(b, s.session_id);
    writeFileAtomic(file, JSON.stringify({ session_id: s.session_id, task: 'T-002', state: 'waiting', started: s.started, updated: nowIso(new Date(Date.now() + 2000)), cwd: a }));
    (srv.app as unknown as { repoState: { onWatch(e: { kind: string; event: string; path: string; checkout: string }): void } }).repoState.onWatch({ kind: 'session', event: 'change', path: file, checkout: b });
    await c.waitFor((x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === s.session_id && x.session.state === 'waiting');
    expect(c.all.some((x) => x.type === 'session' && x.session.session_id === s.session_id)).toBe(false);
  });

  it('the Stop of a hidden project’s session reads its own card: no /exit for a closed task of that number elsewhere, /exit for its own', async () => {
    const a = makeRepo('qed-выходА-');
    const b = makeRepo('qed-выходБ-');
    process.env.QED_EXIT_DELAY_MS = '50';
    await show(a);
    const s = await spawn('T-002');
    const write = vi.spyOn(srv.app.pty, 'write');
    const exits = () => write.mock.calls.filter(([id, d]) => id === s.session_id && d === '/exit\r').length;
    const hook = (event: string, state: string) => api(base, 'POST', '/hook', { event, session_id: s.session_id, task: 'T-002', cwd: a, payload: {}, state });
    try {
      await hook('user-prompt-submit', 'running');
      // the board goes to B, whose T-002 is another task — and closed
      await show(b);
      writeTask(b, { ...readTask(b, 'T-002'), status: 'done' });
      await hook('stop', 'waiting');
      await new Promise((r) => setTimeout(r, 400));
      expect(exits()).toBe(0);
      // its own task gets closed in its own turn while B is on the board: QED ends it as it would on A's board
      await hook('user-prompt-submit', 'running');
      writeTask(a, { ...readTask(a, 'T-002'), status: 'done' });
      await hook('stop', 'waiting');
      await vi.waitFor(() => expect(exits()).toBe(1));
    } finally {
      write.mockRestore();
    }
  });

  it('a link search that ends after the board went to another project still carries its links into the task’s worktree', async () => {
    const a = makeRepo('qed-связиА-');
    const b = makeRepo('qed-связиБ-');
    modeOf(a, 'worktree');
    await show(a);
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Связи после смены проекта', noAi: true });
    const id = made.body.task.id;
    let release!: () => void;
    fake.linkGate = new Promise<void>((r) => (release = r));
    expect((await api<PatchTaskResponse>(base, 'POST', `/api/tasks/${id}/link`)).body.messages).toEqual(['ищу связи…']);
    // the session opens meanwhile: the task gets its worktree, whose card is the one that counts (SPEC §«Параллельная работа»)
    const s = await spawn(id);
    const wt = path.join(a, '.qed', 'wt', id);
    expect(s).toMatchObject({ worktree: true, cwd: wt });
    await show(b);
    release();
    await vi.waitFor(() => expect(readTask(wt, id).linked).toBe(true), { timeout: 5_000 });
    expect(readTask(wt, id)).toMatchObject({ parent: 'T-002', related: ['T-001'], status: 'doing', link_reasons: { 'T-002': 'тест', 'T-001': 'то же хранилище' } });
  });

  it('the terminals of the project left behind are `away`: in the state and in messages, with the project and the task’s title; back — the board’s own again', async () => {
    const a = makeRepo('qed-вдалиА-');
    const b = makeRepo('qed-вдалиБ-');
    await show(a);
    const c = await ws();
    const s = await spawn('T-002');
    await show(b);
    const st = (await api<AppState>(base, 'GET', '/api/state')).body;
    expect(st.sessions.some((x) => x.session_id === s.session_id)).toBe(false);
    expect(st.away).toEqual([expect.objectContaining({ session_id: s.session_id, task: 'T-002', repo: a, repo_name: path.basename(a), title: 'Кэш ответов API' })]);
    // its hook reaches the board as `away`, never as `session`: B has a T-002 of its own
    await api(base, 'POST', '/hook', { event: 'stop', session_id: s.session_id, task: 'T-002', cwd: a, payload: { last_assistant_message: 'Кэш написан. Берём 60 с?' }, state: 'waiting' });
    const m = await c.waitFor((x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === s.session_id && x.session.state === 'waiting');
    expect(m.session).toMatchObject({ repo: a, repo_name: path.basename(a), title: 'Кэш ответов API', last_ask: 'Кэш написан. Берём 60 с?' });
    // (its `session` messages before the switch were A's board's)
    expect(c.all.some((x) => x.type === 'session' && x.session.session_id === s.session_id && x.session.state === 'waiting')).toBe(false);
    // the project opened again: the session is its own once more, nothing is away
    await show(a);
    const back = (await api<AppState>(base, 'GET', '/api/state')).body;
    expect(back.sessions.find((x) => x.session_id === s.session_id)?.state).toBe('waiting');
    expect(back.away).toEqual([]);
    // gone: one `session-removed` serves both lists
    await api(base, 'DELETE', `/api/sessions/${s.session_id}`);
    await c.waitFor((x): x is Extract<ServerMessage, { type: 'session-removed' }> => x.type === 'session-removed' && x.id === s.session_id);
  });

  it('T-180: another project’s session carries its task’s kind and state_since', async () => {
    const a = makeRepo('qed-мнениеА-');
    const b = makeRepo('qed-мнениеБ-');
    const card = path.join(a, '.qed', 'tasks', 'T-002.md');
    fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace('title: Кэш ответов API\n', 'title: Кэш ответов API\nkind: analysis\n'));
    await show(a);
    const s = await spawn('T-002');
    await show(b);
    const st = (await api<AppState>(base, 'GET', '/api/state')).body;
    const mine = st.away.find((x) => x.session_id === s.session_id);
    expect(mine).toMatchObject({ kind: 'analysis' });
    // how long it is in its state: from the server's first message of that state on
    expect(typeof mine?.state_since).toBe('string');
  });

  it('T-365 / T-378: another project’s session carries effective worktree task_status, merge=waiting, active merging, release (running/ok/failed) and release_mode across switches', async () => {
    const a = makeRepo('qed-очередьСлА-');
    const b = makeRepo('qed-очередьСлБ-');
    modeOf(a, 'worktree');
    await show(a);
    const s = await spawn('T-002');
    const wt = worktreePath(a, 'T-002');
    // effective card lives in the worktree (main checkout card is still doing / none)
    writeTask(wt, { ...readTask(wt, 'T-002'), status: 'done', merge: 'waiting' });
    await show(b);
    const st1 = (await api<AppState>(base, 'GET', '/api/state')).body;
    const away1 = st1.away.find((x) => x.session_id === s.session_id);
    expect(away1).toMatchObject({ task: 'T-002', task_status: 'done', merge: 'waiting', release_mode: 'unset' });
    expect(away1?.release).toBeUndefined();
    expect(away1?.merging).toBeUndefined();

    // active merge marker in another project sets `merging: true` + `merging_since`
    const mergeAt = nowIso();
    writeActiveMerge(a, ['T-002'], mergeAt);
    const stM = (await api<AppState>(base, 'GET', '/api/state')).body;
    const awayM = stM.away.find((x) => x.session_id === s.session_id);
    expect(awayM).toMatchObject({ task: 'T-002', merging: true, merging_since: mergeAt });
    clearActiveMerge(a);

    // after merge lands in main's HEAD commit and release is actively running, AwaySession settles merge and carries running release
    writeTask(wt, { ...readTask(wt, 'T-002'), status: 'done', merge: 'none' });
    writeTask(a, { ...readTask(a, 'T-002'), status: 'done', merge: 'none' });
    commit(a, 'merge T-002');
    writeRelease(a, { task: 'T-002', status: 'running', started: nowIso(), pid: process.pid, base: 'a', head: 'b' });
    await vi.waitFor(async () => {
      const st2 = (await api<AppState>(base, 'GET', '/api/state')).body;
      const away2 = st2.away.find((x) => x.session_id === s.session_id);
      expect(away2).toMatchObject({ task: 'T-002', task_status: 'done', release: { task: 'T-002', status: 'running' } });
      expect(away2?.merge).toBeUndefined();
    });

    // completed and failed releases are both carried on AwaySession (for «выкладка завершена» / «чинит выкладку» & calls)
    writeRelease(a, { task: 'T-002', status: 'ok', started: nowIso(), ended: nowIso(), base: 'a', head: 'b' });
    const stOk = (await api<AppState>(base, 'GET', '/api/state')).body;
    expect(stOk.away.find((x) => x.session_id === s.session_id)?.release).toMatchObject({ task: 'T-002', status: 'ok' });

    writeRelease(a, { task: 'T-002', status: 'failed', started: nowIso(), base: 'a', head: 'b', reason: 'ошибка' });
    const st3 = (await api<AppState>(base, 'GET', '/api/state')).body;
    const away3 = st3.away.find((x) => x.session_id === s.session_id);
    expect(away3?.release).toMatchObject({ task: 'T-002', status: 'failed', reason: 'ошибка' });
  });

  it('T-378: open project broadcasts WS `merging` for merging.json and emits `closing` on applyHook immediately', async () => {
    const a = makeRepo('qed-актСлА-');
    await show(a);
    const c = await ws();
    const s = await spawn('T-002');
    // Hook Stop with background `qed done` sets runtime `closing: 'bg'` BEFORE publishing WS `session`
    await api(base, 'POST', '/hook', {
      session_id: s.session_id,
      event: 'user-prompt-submit',
      cwd: s.cwd,
      payload: { prompt: '/qed-done T-002' },
    });
    const waitTurn = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === s.session_id && m.session.state === 'running');
    expect(waitTurn.session.closing).toBe('turn');

    await api(base, 'POST', '/hook', {
      session_id: s.session_id,
      event: 'stop',
      cwd: s.cwd,
      payload: { background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'qed done T-002 --json' }] },
    });
    const waitBg = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === s.session_id && m.session.state === 'background');
    expect(waitBg.session.closing).toBe('bg');

    // `merging.json` appears → AppState.merging includes T-002 and WS `merging` fires on watcher event; cleared → empty
    const started = nowIso();
    const watch = (event: 'add' | 'unlink') =>
      (srv.app as unknown as { repoState: { onWatch(e: { kind: 'close'; event: 'add' | 'unlink'; path: string; checkout: string }): void } }).repoState.onWatch({
        kind: 'close',
        event,
        path: activeMergePath(a),
        checkout: a,
      });
    writeActiveMerge(a, ['T-002'], started);
    watch('add');
    const mOn = await c.waitFor((m): m is Extract<ServerMessage, { type: 'merging' }> => m.type === 'merging' && m.tasks.some((x) => x.task === 'T-002'));
    expect(mOn.tasks).toEqual([{ task: 'T-002', started }]);
    const st = (await api<AppState>(base, 'GET', '/api/state')).body;
    expect(st.merging).toEqual([{ task: 'T-002', started }]);

    clearActiveMerge(a);
    watch('unlink');
    const mOff = await c.waitFor((m): m is Extract<ServerMessage, { type: 'merging' }> => m.type === 'merging' && m.tasks.length === 0);
    expect(mOff.tasks).toEqual([]);
  });

  it('T-196: the card of another project’s task becomes an analysis after the switch — the next state carries «А», no message of the session needed', async () => {
    const a = makeRepo('qed-видА-');
    const b = makeRepo('qed-видБ-');
    await show(a);
    const s = await spawn('T-002');
    // the project left behind: its cards read once, T-002 a task then
    await show(b);
    const away = async () => (await api<AppState>(base, 'GET', '/api/state')).body.away.find((x) => x.session_id === s.session_id);
    expect(await away()).toMatchObject({ title: 'Кэш ответов API' });
    expect((await away())?.kind).toBeUndefined();
    // `qed kind` in that project — its session, the person's own terminal: the board's watcher does not follow it
    const card = path.join(a, '.qed', 'tasks', 'T-002.md');
    fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace('title: Кэш ответов API\n', 'title: Кэш ответов API\nkind: analysis\n'));
    expect(await away()).toMatchObject({ title: 'Кэш ответов API', kind: 'analysis' });
    // and back: the kind kept goes with the card
    fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace('kind: analysis\n', ''));
    expect((await away())?.kind).toBeUndefined();
  });

  it('T-196: the link search makes the task an analysis after the board went to another project — its session’s row gets «А» at once', async () => {
    const a = makeRepo('qed-поискА-');
    const b = makeRepo('qed-поискБ-');
    await show(a);
    const made = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Выяснить, откуда промахи', noAi: true });
    const id = made.body.task.id;
    let release!: () => void;
    fake.linkGate = new Promise<void>((r) => (release = r));
    fake.linkKind = 'analysis';
    expect((await api<PatchTaskResponse>(base, 'POST', `/api/tasks/${id}/link`)).body.messages).toEqual(['ищу связи…']);
    // «В работу» at once: the session opens while the links are searched, then the person goes to another project
    const s = await spawn(id);
    await show(b);
    const c = await ws();
    expect(c.all.some((x) => x.type === 'state' && x.state.away.some((w) => w.session_id === s.session_id && w.kind === 'analysis'))).toBe(false);
    release();
    // the session itself says nothing meanwhile: the end of the search is what brings it
    const m = await c.waitFor((x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === s.session_id && x.session.kind === 'analysis');
    expect(m.session).toMatchObject({ repo: a, task: id, title: 'Выяснить, откуда промахи' });
  });

  it('T-076: pinned projects and own names — one set for every board in projects.json; a name reaches the project button, another project’s sessions and its notices', async () => {
    const a = makeRepo('qed-имяА-');
    const b = makeRepo('qed-имяБ-');
    await show(a);
    const s = await spawn('T-002');
    await show(b);
    const c = await ws();
    try {
      const r = await api<ProjectPrefs>(base, 'PATCH', '/api/projects', { name: { root: a, name: '  Доска  QED ' }, pinned: [b, a, b] });
      expect(r.status, r.text).toBe(200);
      expect(r.body).toEqual({ pinned: [b, a], names: { [a]: 'Доска QED' } });
      // every board gets the state with the new name at once
      const m = await c.waitFor((x): x is Extract<ServerMessage, { type: 'state' }> => x.type === 'state' && !!x.state.projects?.names[a]);
      expect(m.state.projects?.pinned).toEqual([b, a]);
      expect(m.state.away).toEqual([expect.objectContaining({ session_id: s.session_id, repo: a, repo_name: 'Доска QED' })]);
      // a notice about the hidden project names it by its own name
      expect(srv.app.projectRef(a, 'T-002')).toBe('Доска QED · T-002');
      // the open project named: the project button
      await api(base, 'PATCH', '/api/projects', { name: { root: b, name: 'Второй' } });
      const st = (await api<AppState>(base, 'GET', '/api/state')).body;
      expect(st.repo?.name).toBe('Второй');
      expect(st.projects).toEqual({ pinned: [b, a], names: { [a]: 'Доска QED', [b]: 'Второй' } });
      expect((await api<ProjectPrefs>(base, 'GET', '/api/projects')).body).toEqual(st.projects);
      // what a restarted server reads
      expect(readProjects(srv.app.projects.file)).toEqual(st.projects);
      // the folder's own name, '' and null — back to the folder's name
      expect((await api<ProjectPrefs>(base, 'PATCH', '/api/projects', { name: { root: b, name: path.basename(b) } })).body.names).toEqual({ [a]: 'Доска QED' });
      expect((await api<ProjectPrefs>(base, 'PATCH', '/api/projects', { name: { root: a, name: '' } })).body.names).toEqual({});
      expect((await api<AppState>(base, 'GET', '/api/state')).body.repo?.name).toBe(path.basename(b));
      // refusals: plain words, nothing written
      for (const bad of [{ pinned: a }, { pinned: ['qed'] }, { name: { root: a, name: 5 } }, { pinned: Array.from({ length: PINNED_MAX + 1 }, () => a) }]) {
        const x = await api<ErrorResponse>(base, 'PATCH', '/api/projects', bad);
        expect(x.status, JSON.stringify(bad)).toBe(400);
        expect(x.body.error).toMatch(/^проекты: /);
      }
      expect(srv.app.projects.get().pinned).toEqual([b, a]);
    } finally {
      await api(base, 'PATCH', '/api/projects', { pinned: [], name: { root: a, name: null } });
    }
  });

  it('a hidden project’s terminal that falls: `away` crashed, and one notice with the project’s name in front', async () => {
    const a = makeRepo('qed-упалА-');
    const b = makeRepo('qed-упалБ-');
    await show(a);
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(r.status, r.text).toBe(201);
    const c = await ws();
    await show(b);
    pty.exit(r.body.session.session_id, 3);
    const m = await c.waitFor(
      (x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === r.body.session.session_id && x.session.state === 'crashed',
      10_000,
    );
    expect(m.session).toMatchObject({ exit_code: 3, repo: a });
    const toast = await c.waitFor((x): x is Extract<ServerMessage, { type: 'toast' }> => x.type === 'toast' && x.level === 'error');
    expect(toast.message).toBe(`${path.basename(a)} · T-002 «Кэш ответов API»: процесс Claude упал (код выхода 3) — «продолжить» в терминале`);
    expect((await api<AppState>(base, 'GET', '/api/state')).body.away).toEqual([]);
  });

  it('POST /api/sessions with another project’s `repo`: the session opens there — its card, its `qed start`, `away` for the board; T-002 of two projects are two sessions', async () => {
    const a = makeRepo('qed-открытьА-');
    const b = makeRepo('qed-открытьБ-');
    await show(a);
    const c = await ws();
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    // at once: requests for one task are joined per project, not per number
    const [mine, theirs] = await Promise.all([
      api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' }),
      api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', repo: b }),
    ]);
    expect(mine.status, mine.text).toBe(201);
    expect(theirs.status, theirs.text).toBe(201);
    expect(theirs.body.session.session_id).not.toBe(mine.body.session.session_id);
    expect(mine.body.session.cwd).toBe(a);
    expect(theirs.body.session.cwd).toBe(b);
    expect(fake.calls).toContainEqual(['start', 'T-002', '--session', theirs.body.session.session_id, '--json', '--repo', b]);
    expect(readTask(b, 'T-002').sessions).toContain(theirs.body.session.session_id);
    expect(readTask(a, 'T-002').sessions).not.toContain(theirs.body.session.session_id);
    await c.waitFor((x): x is Extract<ServerMessage, { type: 'away' }> => x.type === 'away' && x.session.session_id === theirs.body.session.session_id);
    expect(c.all.some((x) => x.type === 'session' && x.session.session_id === theirs.body.session.session_id)).toBe(false);
    // again for B's T-002 — from a folder inside B: its live session
    const again = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', repo: path.join(b, '.qed', 'tasks') });
    expect(again.status, again.text).toBe(200);
    expect(again.body.session.session_id).toBe(theirs.body.session.session_id);
    // not a project — 400 with the code the board knows; a task B lacks — 404 with B's name
    const none = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-безпроекта-'));
    const bad = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: 'T-002', repo: none });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('no-qed');
    const missing = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: 'T-099', repo: b });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe(`${path.basename(b)}: задача T-099 не найдена`);
  });

  it('the queue of CLI calls is per project: a long call of one project does not hold another’s', async () => {
    const a = makeRepo('qed-очередьА-');
    const b = makeRepo('qed-очередьБ-');
    await show(a);
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    let release!: () => void;
    fake.gates.pause = new Promise<void>((r) => (release = r));
    // A's queue is held (as by a `qed done` that merges for minutes)
    const slow = api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-002', { action: 'pause' });
    await vi.waitFor(() => expect(fake.calls.some((x) => x[0] === 'pause' && x.includes(a))).toBe(true));
    const opened = api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', repo: b });
    const first = await Promise.race([
      opened.then(() => 'B открыта'),
      slow.then(() => 'A на паузе'),
      new Promise<string>((r) => setTimeout(() => r('ждёт очередь A'), 5_000)),
    ]);
    expect(first).toBe('B открыта');
    expect((await opened).status).toBe(201);
    release();
    expect((await slow).status).toBe(200);
  });

  it('T-170: a merge the server runs does not hold the board’s other buttons; an action on its own card waits for it', async () => {
    const a = makeRepo('qed-слияние-');
    await show(a);
    let release!: () => void;
    fake.gates.done = new Promise<void>((r) => (release = r));
    const calls = (cmd: string, id?: string) => fake.calls.filter((x) => x[0] === cmd && (!id || x[1] === id) && x.includes(a));
    // «Закрыть без сессии» of T-002: its checks run for minutes (held here)
    const closing = api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-002', { action: 'done' });
    await vi.waitFor(() => expect(calls('done', 'T-002')).toHaveLength(1));
    const within = <T>(p: Promise<T>, ms = 5_000) => Promise.race([p, new Promise<'ждёт'>((r) => setTimeout(() => r('ждёт'), ms))]);
    // «В очередь» and deleting another card go meanwhile
    const made = await within(api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Во время слияния', noAi: true }));
    if (made === 'ждёт') throw new Error('«В очередь» ждёт чужое слияние');
    expect(made.status, made.text).toBe(200);
    const gone = await within(api<DeleteTaskResponse>(base, 'DELETE', `/api/tasks/${made.body.task.id}`));
    if (gone === 'ждёт') throw new Error('удаление ждёт чужое слияние');
    expect(gone.status, gone.text).toBe(200);
    // the merge's own card: after its merge, as in one queue
    const paused = api<PatchTaskResponse>(base, 'PATCH', '/api/tasks/T-002', { action: 'pause' });
    expect(await within(paused, 300)).toBe('ждёт');
    expect(calls('pause', 'T-002')).toHaveLength(0);
    release();
    await closing;
    await paused;
    const order = fake.calls.filter((x) => x.includes(a) && x[1] === 'T-002').map((x) => x[0]);
    expect(order).toEqual(['close-request', 'done', 'pause']);
  });

  it('T-170: the same text sent again while the first is made — the board reloaded, another device — gets the same card', async () => {
    const a = makeRepo('qed-дубль-');
    await show(a);
    let release!: () => void;
    fake.gates.new = new Promise<void>((r) => (release = r));
    const made = () => fake.calls.filter((x) => x[0] === 'new' && x.includes(a));
    const first = api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Одна карточка', noAi: true });
    await vi.waitFor(() => expect(made()).toHaveLength(1));
    const joined = () => logs.filter((l) => l.includes('тот же текст уже создаётся')).length;
    const joinedBefore = joined();
    const again = api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Одна карточка', noAi: true });
    await vi.waitFor(() => expect(joined()).toBe(joinedBefore + 1));
    const other = api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Другая карточка', noAi: true });
    release();
    const [r1, r2, r3] = await Promise.all([first, again, other]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(r2.body.task.id).toBe(r1.body.task.id);
    expect(r3.body.task.id).not.toBe(r1.body.task.id);
    expect(made()).toHaveLength(2);
    // made already: the same text once more is another card — the person sent it on purpose
    const later = await api<CreateTaskResponse>(base, 'POST', '/api/tasks', { text: 'Одна карточка', noAi: true });
    expect(later.body.task.id).not.toBe(r1.body.task.id);
    expect(made()).toHaveLength(3);
  });

  it('qed open / qed sessions name their folder’s project: another one than the board shows → the session there and where to find it; the list is that project’s', async () => {
    const a = makeRepo('qed-клиентА-');
    const b = makeRepo('qed-клиентБ-');
    await show(a);
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '15000';
    const { listSessions, openTask } = await import('./client.js');
    const out: string[] = [];
    const orig = console.log;
    console.log = (...x: unknown[]) => void out.push(x.join(' '));
    try {
      const s = await openTask('T-002', { port: srv.port, repo: b });
      expect(s.cwd).toBe(b);
      expect(out).toEqual([
        'T-002 «Кэш ответов API»: сессия открыта — запускается',
        `папка: ${b}`,
        `терминал: ${base}`,
        `на доске открыт другой проект: сессия ${path.basename(b)} — в меню проекта, группа «Открытые»`,
      ]);
      out.length = 0;
      expect((await listSessions({ port: srv.port, repo: b })).map((x) => x.session_id)).toEqual([s.session_id]);
      expect(out[1]).toMatch(/^T-002 «Кэш ответов API» +запускается +\d{2}\.\d{2}\.\d{4} \d{2}:\d{2} +[0-9a-f-]{36}$/);
      expect((await listSessions({ port: srv.port, repo: a, json: true })).some((x) => x.session_id === s.session_id)).toBe(false);
      // the board's own project: as before, no line about the menu
      out.length = 0;
      await openTask('T-002', { port: srv.port, repo: a });
      expect(out).toHaveLength(3);
    } finally {
      console.log = orig;
    }
  });
});
