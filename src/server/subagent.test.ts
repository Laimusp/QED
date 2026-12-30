/**
 * Integration tests for live inter-environment subagents (T-274, D-2026-11-23-T269):
 * HTTP routes (`/api/sessions/subagent`, `/wait`), child lifecycle, resume, Esc interruption,
 * depth & concurrency limits, strict isolation from tabs/cards/pastChats/disk, cascade close on parent exit,
 * and projection into the parent's `ChatHub`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  CHAT_SESSION_HEADER,
  ROUTES,
  SUBAGENT_DEPTH_MAX,
  SUBAGENT_PER_PARENT_MAX,
  type AppState,
  type ChatHistoryResponse,
  type CreateSessionResponse,
  type CreateTaskResponse,
  type ErrorResponse,
  type HealthResponse,
  type ProfilesResponse,
  type PushPayload,
  type ServerMessage,
  type SessionInfo,
  type SettingsResponse,
  type SubagentStartResponse,
  type SubagentWaitResponse,
} from '../shared/api.js';
import { readSession } from '../shared/store.js';
import { backgroundLabel } from '../shared/labels.js';
import { agySubagentGeminiDir } from '../shared/agypaths.js';
import { AgyModelsService, parseAgyModelList } from './agy/models.js';
import { switchProfile, switchStyle } from './sessions.js';
import { ModelsService, parseModels } from './models.js';
import { startPushNotifier } from './remote/notifier.js';
import { startServer, type RunningServer } from './serve.js';
import {
  CLAUDE_START_TIMEOUT_MS,
  STOP_SETTLE_MAX_MS,
  ABORT_CANCEL_GRACE_MS,
  childExitDetail,
  claudeConfigFile,
  claudeProjectKey,
  ensureClaudeTrust,
  inspectStopTranscript,
  stopScanOffset,
  subagentClaudeSettings,
} from './subagent.js';
import { FAKE_CLAUDE, FIXTURES, api, connect, fakePicker, fakeRunner, isType, makeRepo, type Conn, type Fake } from './server-testkit.js';

const AGY_LIST = parseAgyModelList(fs.readFileSync(path.join(FIXTURES, 'helpers', 'agy-models-1.5.14.txt'), 'utf8'));
const FAKE_AGY_ACP = path.join(FIXTURES, 'helpers', 'fake-agy-acp.mjs');

describe('live inter-environment subagents (T-274, T-275)', () => {
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  const conns: Conn[] = [];
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_AGY_ACP_BIN', 'CLOUD_CODE_URL', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG', 'QED_PTY_CMD', 'QED_PTY_ARGS', 'QED_EXIT_DELAY_MS'];

  beforeAll(async () => {
    root = makeRepo('qed-subagent-');
    fake = fakeRunner();
    srv = await startServer({
      root,
      port: 0,
      runner: fake,
      staticDir: path.join(root, 'no-ui'),
      recentFile: path.join(root, 'recent.json'),
      settingsFile: path.join(path.dirname(root), `${path.basename(root)}-settings.json`),
      log: () => undefined,
      picker: fakePicker(),
      models: new ModelsService({
        cwd: () => root,
        read: async () => ({ models: parseModels(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')))! }),
      }),
      agyModels: new AgyModelsService({
        read: async () => ({ list: AGY_LIST }),
      }),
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
    await c.waitFor(isType('state'));
    return c;
  }

  async function openParent(): Promise<string> {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const task = await api<CreateTaskResponse>(base, 'POST', ROUTES.tasks, { text: 'Родительская задача', noAi: true });
    expect(task.status, task.text).toBe(200);
    const opened = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: task.body.task.id });
    expect(opened.status, opened.text).toBe(201);
    return opened.body.session.session_id;
  }

  it('spawns a live Claude Code child, keeps it isolated from tabs/cards/pastChats/disk, completes via Stop hook, resumes, handles Esc, and cascade-closes with parent', async () => {
    const c = await ws();
    const parentId = await openParent();
    try {
      // Open parent chat over WS to verify live agent projection
      c.send({ type: 'chat-open', session: parentId });
      await c.waitFor((m): m is Extract<ServerMessage, { type: 'chat' }> => m.type === 'chat' && m.snapshot.session === parentId);

      // Start live Claude Code child
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Проверить модули',
        prompt: 'Найди все маршруты API',
      });
      expect(started.status, started.text).toBe(201);
      const childId = started.body.session_id;
      expect(started.body.agent).toBe('claude');
      expect(started.body.session.parent_session).toBe(parentId);
      expect(started.body.session.subagent_desc).toBe('Проверить модули');
      expect(started.body.session.subagent_depth).toBe(1);

      // Isolation checks: NOT in state.sessions, NOT in pastChats, NO .qed/sessions/<child>.json on disk, YES in state.subagents
      const st = await api<AppState>(base, 'GET', ROUTES.state);
      expect(st.body.sessions.some((s) => s.session_id === childId)).toBe(false);
      expect(st.body.subagents?.some((s) => s.session_id === childId && s.parent_session === parentId)).toBe(true);
      expect(readSession(root, childId)).toBeNull();
      const chats = await api<ChatHistoryResponse>(base, 'GET', ROUTES.chats);
      expect(chats.body.chats.some((ch) => ch.session_id === childId)).toBe(false);

      // Parent ChatHub has projected the live child agent + synthetic card
      const parentSnap = srv.app.chat.snapshot(parentId)!;
      expect(parentSnap.agents).toContainEqual(
        expect.objectContaining({ id: childId, session_id: childId, program: 'claude', description: 'Проверить модули', state: 'running' }),
      );
      expect(parentSnap.items.some((i) => i.kind === 'agent' && i.agent === childId)).toBe(true);

      // Start long-poll wait, then deliver Stop hook for child → wait resolves immediately with full answer while child stays alive
      const waitReq = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 40));
      const hook = await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        last_message: 'Нашёл 12 маршрутов',
        payload: { last_assistant_message: 'Полный ответ:\n- /api/state\n- /api/sessions/subagent' },
      });
      expect(hook.status, hook.text).toBe(200);
      const waited = await waitReq;
      expect(waited.status, waited.text).toBe(200);
      expect(waited.body).toMatchObject({
        session_id: childId,
        agent: 'claude',
        status: 'done',
        result: 'Полный ответ:\n- /api/state\n- /api/sessions/subagent',
      });
      expect(srv.app.pty.isLive(childId)).toBe(true);
      expect(srv.app.sessions.get(childId)?.state).toBe('waiting');
      expect(srv.app.chat.snapshot(parentId)!.agents.find((a) => a.id === childId)?.state).toBe('done');

      // Esc interruption while running resolves wait with status: 'interrupted' while keeping child alive
      const hookStart = await api(base, 'POST', ROUTES.hook, {
        event: 'user-prompt-submit',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'running',
        payload: { prompt: 'Ещё шаг' },
      });
      expect(hookStart.status).toBe(200);
      const waitEsc = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 40));
      srv.app.subagents.onInterrupted(childId);
      const escRes = await waitEsc;
      expect(escRes.body).toMatchObject({ session_id: childId, status: 'interrupted' });
      expect(srv.app.pty.isLive(childId)).toBe(true);

      // Killing parent cascade-kills the child and removes it from state.subagents
      const killed = await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      expect(killed.status, killed.text).toBe(200);
      expect(srv.app.pty.isLive(childId)).toBe(false);
      expect(srv.app.sessions.get(childId)).toBeUndefined();
      const after = await api<AppState>(base, 'GET', ROUTES.state);
      expect(after.body.subagents?.some((s) => s.session_id === childId)).toBe(false);
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('enforces validation rules, unknown agent rejection, depth limit and per-parent concurrency limit', async () => {
    const parentId = await openParent();
    const spawned: string[] = [];
    try {
      // Unknown agent rejected with 400
      const badAgent = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'unknown-agent',
        prompt: 'проверь',
      });
      expect(badAgent.status).toBe(400);
      expect(badAgent.body.error).toContain('antigravity');

      // Invalid Antigravity model/effort combinations rejected with 400
      process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
      const badAgyEffort = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'gemini-3.8-flash',
        effort: 'xhigh',
        prompt: 'проверь',
      });
      expect(badAgyEffort.status).toBe(400);
      expect(badAgyEffort.body.error).toMatch(/Gemini 3\.8 Flash.*очень высокая/);

      const ambiguousAgy = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        model: 'neon',
        prompt: 'проверь',
      });
      expect(ambiguousAgy.status).toBe(400);
      expect(ambiguousAgy.body.error).toContain('нескольким моделям Antigravity');

      const offEffort = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        effort: 'off',
        prompt: 'проверь',
      });
      expect(offEffort.status).toBe(400);
      expect(offEffort.body.error).toContain('Antigravity');

      // Resuming a non-child (main board session) rejected with 409
      const badResume = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: parentId,
        prompt: 'продолжи',
      });
      expect(badResume.status).toBe(409);

      // Depth limit: parent (0) -> child (1) -> grandchild (2) allowed; great-grandchild (3 > SUBAGENT_DEPTH_MAX) rejected 409
      const c1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: 'уровень 1' });
      expect(c1.status, c1.text).toBe(201);
      spawned.push(c1.body.session_id);
      const c2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: c1.body.session_id, prompt: 'уровень 2' });
      expect(c2.status, c2.text).toBe(201);
      expect(c2.body.session.subagent_depth).toBe(SUBAGENT_DEPTH_MAX);
      const c3 = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: c2.body.session_id, prompt: 'уровень 3' });
      expect(c3.status).toBe(409);
      expect(c3.body.error).toContain('глубина');

      // Concurrency limit per parent: fill up to SUBAGENT_PER_PARENT_MAX, then next is 409
      for (let i = spawned.length; i < SUBAGENT_PER_PARENT_MAX; i++) {
        const r = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: `параллельный ${i}` });
        expect(r.status, r.text).toBe(201);
        spawned.push(r.body.session_id);
      }
      const overflow = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: 'лишний' });
      expect(overflow.status).toBe(409);
      expect(overflow.body.error).toContain(String(SUBAGENT_PER_PARENT_MAX));

      // Killing parent cascades recursively to children AND grandchildren
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      expect(srv.app.sessions.get(c1.body.session_id)).toBeUndefined();
      expect(srv.app.sessions.get(c2.body.session_id)).toBeUndefined();
      for (const sid of spawned) expect(srv.app.pty.isLive(sid)).toBe(false);
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('spawns a live Codex child (headless), resolves via onCodexTurnEnded, and resumes a live waiting child via sendChat', async () => {
    const parentId = await openParent();
    const codexDriver = srv.app.agents.get('codex')!;
    const spawnCalls: Array<{ headless?: boolean; sandbox?: string; prompt?: string }> = [];
    const spawnSpy = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      spawnCalls.push({ headless: opts.headless, sandbox: opts.sandbox, prompt: opts.prompt });
      info.agent = 'codex';
      info.codex_model = info.codex_model || 'gpt-5.3-codex';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    const sendSpy = vi.spyOn(srv.app, 'sendChat').mockResolvedValue(undefined);
    try {
      // Spawn live Codex child in plan (read-only) mode
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Аудит схемы',
        mode: 'plan',
        prompt: 'Проверь схему БД',
      });
      expect(started.status, started.text).toBe(201);
      const childId = started.body.session_id;
      expect(started.body.agent).toBe('codex');
      expect(spawnCalls).toEqual([{ headless: true, sandbox: 'read-only', prompt: 'Проверь схему БД' }]);
      expect(srv.app.chat.snapshot(parentId)!.agents).toContainEqual(
        expect.objectContaining({ id: childId, session_id: childId, program: 'codex', model: 'gpt-5.3-codex', description: 'Аудит схемы', state: 'running' }),
      );

      // Complete Codex turn via onCodexTurnEnded
      const wait1 = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 30));
      srv.app.subagents.onCodexTurnEnded(childId, { status: 'completed', answer: 'Схема в порядке.' });
      const res1 = await wait1;
      expect(res1.status).toBe(200);
      expect(res1.body).toMatchObject({ session_id: childId, agent: 'codex', status: 'done', result: 'Схема в порядке.' });

      // Resume the still-live child with a follow-up prompt (HTTP 200, routes through sendChat)
      const resumed = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        resume: childId,
        mode: 'default',
        prompt: 'Проверь индексы тоже',
      });
      expect(resumed.status, resumed.text).toBe(200);
      expect(resumed.body.session_id).toBe(childId);
      expect(sendSpy).toHaveBeenCalledWith(childId, { text: 'Проверь индексы тоже' });

      const wait2 = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 30));
      srv.app.subagents.onCodexTurnEnded(childId, { status: 'completed', answer: 'Индексы на месте.' });
      expect((await wait2).body).toMatchObject({ status: 'done', result: 'Индексы на месте.' });
      expect(srv.app.subagents.isReadOnly(childId)).toBe(true);
      srv.app.subagents.cancel(childId);
      expect(srv.app.pty.isLive(childId)).toBe(false);
      const cold = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId, agent: 'codex', resume: childId, mode: 'default', prompt: 'после остановки',
      });
      expect(cold.status, cold.text).toBe(201);
      expect(spawnCalls.at(-1)?.sandbox).toBe('read-only');
    } finally {
      spawnSpy.mockRestore();
      availSpy.mockRestore();
      sendSpy.mockRestore();
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('T-275: spawns 3 parallel live Antigravity children with isolated profiles, handles resume, 503 failure, Esc and cascade-close', async () => {
    process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
    const parentId = await openParent();
    // App releases a child's terminal as soon as it exits, before /wait reports the startup failure.
    const output = new Map<string, string>();
    const capture = (id: string, chunk: Buffer) => {
      if (id !== parentId) output.set(id, ((output.get(id) ?? '') + chunk.toString('utf8')).slice(-2048));
    };
    srv.app.pty.on('data', capture);
    try {
      // Launch 3 live Antigravity subagents in parallel through real AgyDriver + AgyHost + fake-agy-acp
      const starts = await Promise.all([
        api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          agent: 'antigravity',
          model: 'gemini-3.8-flash-low',
          desc: 'Аудит 1',
          mode: 'plan',
          prompt: 'параллель 1',
        }),
        api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          agent: 'antigravity',
          model: '4 neon',
          effort: 'high',
          desc: 'Аудит 2',
          prompt: 'параллель 2',
        }),
        api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parentId,
          agent: 'antigravity',
          desc: 'Аудит 3',
          prompt: 'параллель 3',
        }),
      ]);
      for (const s of starts) {
        expect(s.status, s.text).toBe(201);
        expect(s.body.agent).toBe('antigravity');
      }
      expect(starts[0].body.session).toMatchObject({ agy_model: 'gemini-3.8-flash', agy_effort: 'low', parent_session: parentId });
      expect(starts[1].body.session).toMatchObject({ agy_model: 'gemini-4-neon', agy_effort: 'high', parent_session: parentId });

      const ids = starts.map((s) => s.body.session_id);
      // Every child has its own isolated profile dir under <QED_HOME>/agy-sub/<id>/.gemini
      for (const cid of ids) {
        expect(fs.existsSync(path.join(agySubagentGeminiDir(cid), 'antigravity-cli', 'settings.json'))).toBe(true);
      }

      // Isolation: none appear in state.sessions or on disk in .qed/sessions/, all appear in state.subagents & parent ChatHub
      const st = await api<AppState>(base, 'GET', ROUTES.state);
      for (const cid of ids) {
        expect(st.body.sessions.some((s) => s.session_id === cid)).toBe(false);
        expect(st.body.subagents?.some((s) => s.session_id === cid && s.agent === 'antigravity')).toBe(true);
        expect(readSession(root, cid)).toBeNull();
      }
      const parentSnap = srv.app.chat.snapshot(parentId)!;
      for (const cid of ids) {
        expect(parentSnap.agents).toContainEqual(expect.objectContaining({ id: cid, session_id: cid, program: 'antigravity' }));
      }

      // Wait for all 3 parallel children to complete their real fake-agy-acp turns
      const waited = await Promise.all(ids.map((cid) => api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cid}/wait?timeout=20000`)));
      for (const [i, response] of waited.entries()) {
        const terminal = stripVTControlCharacters(output.get(ids[i]) ?? '').trim();
        expect(response.body, `${response.text}\n${terminal}`).toMatchObject({
          session_id: ids[i], agent: 'antigravity', status: 'done', result: `ok: параллель ${i + 1}`,
        });
      }
      // Every child bound its own dynamic port directly inside agy-host (no pre-closed freePort race)
      const agyDriver = srv.app.agents.get('antigravity')!;
      const boundPorts = ids.map((cid) => agyDriver.port(cid));
      for (const p of boundPorts) expect(p).toBeGreaterThan(0);
      expect(new Set(boundPorts).size).toBe(3);

      // Live resume on child #1 with a follow-up prompt (HTTP 200)
      const resumed = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        resume: ids[0],
        mode: 'default',
        model: 'gemini-4-neon',
        effort: 'low',
        prompt: 'второй шаг',
      });
      expect(resumed.status, resumed.text).toBe(200);
      const wait2 = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${ids[0]}/wait?timeout=15000`);
      expect(wait2.body).toMatchObject({ session_id: ids[0], status: 'done', result: 'ok: второй шаг' });

      expect(srv.app.subagents.isReadOnly(ids[0])).toBe(true);
      srv.app.subagents.cancel(ids[0]);
      const cold = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId, agent: 'antigravity', resume: ids[0], mode: 'default', prompt: 'после остановки',
      });
      expect(cold.status, cold.text).toBe(201);
      expect(srv.app.subagents.isReadOnly(ids[0])).toBe(true);
      const config = path.join(agySubagentGeminiDir(ids[0]), 'config');
      expect(fs.existsSync(path.join(config, 'hooks.json'))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf8'))).toEqual({ mcpServers: {} });

      // T-336: an edit-capable live child cannot acquire a read-only profile by sending another prompt.
      const unsafe = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId, agent: 'antigravity', resume: ids[1], mode: 'plan', prompt: 'только чтение',
      });
      expect(unsafe.status).toBe(409);
      expect(unsafe.body.error).toContain('без --resume');

      // 503 capacity error on child #2 resolves /wait immediately with status: 'failed' and 503 explanation (never hangs)
      const fail503 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        resume: ids[1],
        prompt: 'fail503: overload',
      });
      expect(fail503.status, fail503.text).toBe(200);
      const wait503 = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${ids[1]}/wait?timeout=15000`);
      expect(wait503.body).toMatchObject({ session_id: ids[1], agent: 'antigravity', status: 'failed' });
      expect(wait503.body.error).toContain('503');

      // Cascade close parent kills all 3 child Antigravity processes and cleans them out of state.subagents
      const killed = await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      expect(killed.status, killed.text).toBe(200);
      for (const cid of ids) {
        expect(srv.app.pty.isLive(cid)).toBe(false);
        expect(srv.app.sessions.get(cid)).toBeUndefined();
      }
      // Host crash diagnostics extraction keeps QED error lines and skips benign startup banners
      expect(childExitDetail(Buffer.from('Терминал Antigravity откроется...\r\nQED: Antigravity не запущен — журнал занят\r\n'))).toBe(
        'QED: Antigravity не запущен — журнал занят',
      );
      expect(childExitDetail(Buffer.from('QED: Codex запускается…\r\n'))).toBe('');
    } finally {
      srv.app.pty.off('data', capture);
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 45_000);

  it('T-336: a cancelled Antigravity batch cannot return a preamble or the previous response as a success', async () => {
    process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
    const parentId = await openParent();
    try {
      const start = (prompt: string, resume?: string) => api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId, agent: 'antigravity', mode: 'plan', prompt, resume,
      });
      const first = await start('batch: recover');
      expect(first.status, first.text).toBe(201);
      const id = first.body.session_id;
      const wait = async () => (await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${id}/wait?timeout=15000`)).body;
      expect(await wait()).toMatchObject({ status: 'done', result: 'Файл прочитан.' });
      expect((await start('batch: cancelled', id)).status).toBe(200);
      expect(await wait()).toMatchObject({ status: 'failed', result: '', error: expect.stringContaining('не вернул ответ') });
      expect(srv.app.chat.snapshot(parentId)?.agents).toContainEqual(expect.objectContaining({ id, state: 'failed' }));
      srv.app.subagents.adopt(srv.app.sessions.get(id)!);
      expect(await wait()).toMatchObject({ status: 'failed', result: '', error: expect.stringContaining('не вернул ответ') });
      expect((await start('повтори', id)).status).toBe(200);
      expect(await wait()).toMatchObject({ status: 'done', result: 'ok: повтори' });
    } finally {
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 45_000);

  it('T-275: refuses child Antigravity with 409 immediately when the configured local proxy is down (never hangs)', async () => {
    const parentId = await openParent();
    // Reserve an unused localhost port so connection fails immediately with ECONNREFUSED
    const closedPort = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const port = (s.address() as net.AddressInfo).port;
        s.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
    process.env.QED_AGY_ACP_BIN = process.execPath; // non-.mjs executable → triggers real geoProblem check
    process.env.CLOUD_CODE_URL = `http://127.0.0.1:${closedPort}`;
    try {
      const r = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        desc: 'Проверка прокси',
        prompt: 'привет',
      });
      expect(r.status, r.text).toBe(409);
      expect(r.body.error).toContain('прокси Antigravity не отвечает');
      expect(srv.app.sessions.childrenOf(parentId)).toHaveLength(0);
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  });

  it('T-283: launches Antigravity subagent by profile name without --agent, honors no_prompt, and switches profile live via /agy', async () => {
    process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
    const parentId = await openParent();
    const created = await api<ProfilesResponse>(base, 'POST', ROUTES.profiles, {
      name: 'Неон Аудитор',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      level: 'low',
      prompt: 'Ищи только баги безопасности.',
    });
    expect(created.status, created.text).toBe(200);
    const prof = created.body.profiles.find((p) => p.name === 'Неон Аудитор')!;
    expect(prof).toMatchObject({ agent: 'antigravity', model: 'gemini-4-neon', level: 'low' });
    const created2 = await api<ProfilesResponse>(base, 'POST', ROUTES.profiles, {
      name: 'Флэш Кратко',
      agent: 'antigravity',
      model: 'gemini-3.8-flash',
      level: 'high',
      prompt: 'Пиши в 3 строки.',
    });
    expect(created2.status, created2.text).toBe(200);
    const prof2 = created2.body.profiles.find((p) => p.name === 'Флэш Кратко')!;
    try {
      // No `agent` specified: inferred as `antigravity` from the matching profile
      const s1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        model: 'Неон Аудитор',
        desc: 'Профильный аудит',
        prompt: 'проверь вход',
      });
      expect(s1.status, s1.text).toBe(201);
      expect(s1.body).toMatchObject({ agent: 'antigravity', choice_name: 'Неон Аудитор', instructions: true });
      expect(s1.body.session).toMatchObject({ profile: prof.id, agy_model: 'gemini-4-neon', agy_effort: 'low' });
      const w1 = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${s1.body.session_id}/wait?timeout=15000`);
      expect(w1.body).toMatchObject({ status: 'done', result: 'ok: проверь вход' });

      // Switch profile live via POST /api/sessions/:id/agy without restart
      const switched = await api<{ session: SessionInfo }>(base, 'POST', `${ROUTES.sessions}/${s1.body.session_id}/agy`, { profile: prof2.id });
      expect(switched.status, switched.text).toBe(200);
      expect(switched.body.session).toMatchObject({ profile: prof2.id, agy_model: 'gemini-3.8-flash', agy_effort: 'high' });

      // Clear profile by picking a plain model
      const plain = await api<{ session: SessionInfo }>(base, 'POST', `${ROUTES.sessions}/${s1.body.session_id}/agy`, { model: 'gemini-4-neon' });
      expect(plain.status, plain.text).toBe(200);
      expect(plain.body.session.profile).toBeUndefined();
      expect(plain.body.session.agy_model).toBe('gemini-4-neon');

      // no_prompt: true skips profile instructions
      const s2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        model: prof.id,
        no_prompt: true,
        prompt: 'без инструкций',
      });
      expect(s2.status, s2.text).toBe(201);
      expect(s2.body).toMatchObject({ agent: 'antigravity', instructions: false });
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      await api(base, 'DELETE', `${ROUTES.profiles}/${prof.id}`);
      await api(base, 'DELETE', `${ROUTES.profiles}/${prof2.id}`);
    }
  }, 30_000);

  it('T-297: live child subagents never trigger push notifications or health.waiting, and late hooks never resurrect killed children', async () => {
    process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
    const sent: PushPayload[] = [];
    const stopNotifier = startPushNotifier({
      app: srv.app,
      targets: {
        pushTargets: () => [{ id: 'phone', sub: { endpoint: 'https://push.example.net/phone', keys: { p256dh: 'p', auth: 'a' } } }],
        isLooking: () => false,
        dropPush: () => undefined,
      },
      push: {
        send: async (_sub, payload) => {
          sent.push(payload);
          return 'ok';
        },
      },
      log: () => undefined,
      waitMs: 50,
    });
    const parentId = await openParent();
    try {
      // Mark parent as running so only child transitions happen while we watch notifications
      await api(base, 'POST', ROUTES.hook, {
        event: 'user-prompt-submit',
        session_id: parentId,
        qed_session: parentId,
        task: srv.app.sessions.get(parentId)?.task ?? null,
        cwd: root,
        state: 'running',
        payload: { prompt: 'позови субагентов' },
      });

      const claudeChild = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Разбор Claude',
        prompt: 'проверь модуль',
      });
      expect(claudeChild.status, claudeChild.text).toBe(201);
      const claudeId = claudeChild.body.session_id;

      const agyChild = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        desc: 'Разбор Agy',
        prompt: 'проверь второе',
      });
      expect(agyChild.status, agyChild.text).toBe(201);
      const agyId = agyChild.body.session_id;

      // Child Antigravity completes its turn → waiting
      const agyWait = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${agyId}/wait?timeout=15000`);
      expect(agyWait.body).toMatchObject({ session_id: agyId, status: 'done' });
      expect(srv.app.sessions.get(agyId)?.state).toBe('waiting');

      // Child Claude hits permission prompt (needs_input) and then Stop with «Тебе: …» (waiting)
      await api(base, 'POST', ROUTES.hook, {
        event: 'notification',
        session_id: claudeId,
        qed_session: claudeId,
        task: null,
        cwd: root,
        state: 'needs_input',
        payload: { notification_type: 'permission_prompt', qed_subagent: true },
      });
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: claudeId,
        qed_session: claudeId,
        task: null,
        cwd: root,
        state: 'waiting',
        last_message: 'Тебе: выбрать вариант А или Б?',
        payload: { last_assistant_message: 'Тебе: выбрать вариант А или Б?', qed_subagent: true },
      });
      expect(srv.app.sessions.get(claudeId)?.state).toBe('waiting');

      // Health waiting counter excludes waiting child subagents
      const health = await api<HealthResponse>(base, 'GET', ROUTES.health);
      expect(health.status).toBe(200);
      expect(health.body.waiting).toBe(0);

      // Wait well past waitMs: zero notifications for any child subagent
      await new Promise((r) => setTimeout(r, 150));
      expect(sent).toEqual([]);

      // Kill parent (cascade-kills children), then deliver late hooks for killed child and unknown subagent
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: claudeId,
        qed_session: claudeId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'поздний стоп без флага' },
      });
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: '99999999-0000-4000-8000-000000000099',
        qed_session: '99999999-0000-4000-8000-000000000099',
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'субагент после перезапуска', qed_subagent: true },
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(srv.app.sessions.get(claudeId)).toBeUndefined();
      expect(srv.app.sessions.get('99999999-0000-4000-8000-000000000099')).toBeUndefined();
      expect(sent).toEqual([]);
    } finally {
      stopNotifier();
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-302: preserves .claude.json in safe mode, delivers long multi-line prompt via sendChat (not argv), and detects silent start', async () => {
    const parentId = await openParent();
    const newGitDir = makeRepo('qed-untrusted-git-');
    const logFile = path.join(newGitDir, 'fake-claude.log');
    process.env.QED_FAKE_LOG = logFile;
    const sendSpy = vi.spyOn(srv.app, 'sendChat').mockResolvedValue(undefined);
    try {
      // Pre-populate .claude.json with another project to verify preservation
      const cfgFile = claudeConfigFile(process.env);
      fs.writeFileSync(cfgFile, JSON.stringify({ numStartups: 7, projects: { 'C:/other': { hasTrustDialogAccepted: true, extra: 1 } } }, null, 2));
      expect(ensureClaudeTrust(newGitDir, process.env)).toBe(true);
      expect(ensureClaudeTrust(newGitDir, process.env)).toBe(false); // idempotent when already trusted

      // Spawn in a second brand-new untrusted git folder with a long multi-line prompt (> 8 KB, 120 lines)
      const secondGit = makeRepo('qed-untrusted-git-2-');
      const longPrompt = Array.from({ length: 120 }, (_, i) => `Строка ${i + 1}: проверь отступы, "кавычки" и переносы & | > <`).join('\n');
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        cwd: secondGit,
        desc: 'Длинный бриф в новом репо',
        prompt: longPrompt,
      });
      expect(started.status, started.text).toBe(201);
      const childId = started.body.session_id;

      // An untrusted working directory supplied by a caller must not acquire permanent trust in safe mode.
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as { numStartups: number; projects: Record<string, Record<string, unknown>> };
      expect(cfg.numStartups).toBe(7);
      expect(cfg.projects['C:/other']).toEqual({ hasTrustDialogAccepted: true, extra: 1 });
      expect(cfg.projects[claudeProjectKey(secondGit)]).toBeUndefined();

      // fake-claude argv does NOT contain the long multi-line prompt
      const deadline = Date.now() + 5000;
      let rawLog = '';
      while (Date.now() < deadline && !rawLog.includes(childId)) {
        try {
          rawLog = fs.readFileSync(logFile, 'utf8');
        } catch {
          /* wait for spawn */
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(rawLog).toContain(childId);
      expect(rawLog).not.toContain('Строка 1:');
      expect(rawLog).not.toContain('Строка 120:');

      // Firing SessionStart delivers the full multi-line prompt through sendChat
      await api(base, 'POST', ROUTES.hook, {
        event: 'session-start',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: secondGit,
        state: 'running',
        payload: { source: 'startup', qed_subagent: true },
      });
      const sendDeadline = Date.now() + 3000;
      while (Date.now() < sendDeadline && !sendSpy.mock.calls.some(([id]) => id === childId)) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(sendSpy).toHaveBeenCalledWith(childId, { text: longPrompt });

      // Silent-start watchdog: child that never sends SessionStart or journal fails cleanly and kills its PTY
      srv.app.subagents.setTimings({ startTimeoutMs: 180 });
      const silent = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Немой старт',
        prompt: 'проверь',
      });
      expect(silent.status, silent.text).toBe(201);
      const silentId = silent.body.session_id;
      const waited = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${silentId}/wait?timeout=5000`);
      expect(waited.status).toBe(200);
      expect(waited.body.status).toBe('failed');
      expect(waited.body.error).toMatch(/Claude Code не ответил за .* после запуска/);
      expect(srv.app.pty.wasKilled(silentId)).toBe(true);
      const exitDeadline = Date.now() + 5000;
      while (Date.now() < exitDeadline && srv.app.pty.isLive(silentId)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(srv.app.pty.isLive(silentId)).toBe(false);
    } finally {
      srv.app.subagents.setTimings({ startTimeoutMs: CLAUDE_START_TIMEOUT_MS });
      sendSpy.mockRestore();
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-302: cancels child on DELETE /subagent/:id and on aborted sync=1 /wait, and counts only running children toward limit 6', async () => {
    const parentId = await openParent();
    try {
      // Explicit DELETE cancels and stops the child PTY immediately
      const c1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Отмена по DELETE',
        prompt: 'работай',
      });
      expect(c1.status).toBe(201);
      const id1 = c1.body.session_id;
      const wait1 = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${id1}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 30));
      const del = await api<{ session_id: string; status: string }>(base, 'DELETE', `${ROUTES.subagents}/${id1}`);
      expect(del.status, del.text).toBe(200);
      expect(del.body).toEqual({ session_id: id1, status: 'stopped' });
      expect((await wait1).body.status).toBe('stopped');
      expect(srv.app.pty.isLive(id1)).toBe(false);
      expect(srv.app.sessions.get(id1)).toBeUndefined();

      // Premature TCP abort of GET /wait?sync=1 (simulating Windows TerminateProcess) stops the child after grace window
      srv.app.subagents.setTimings({ abortCancelGraceMs: 120 });
      const c2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Обрыв сокета',
        prompt: 'работай долго',
      });
      expect(c2.status).toBe(201);
      const id2 = c2.body.session_id;
      const u = new URL(`${base}${ROUTES.subagents}/${id2}/wait?timeout=10000&sync=1`);
      await new Promise<void>((resolve) => {
        const req = http.get({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}` }, () => resolve());
        req.on('error', () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 60);
      });
      const killDeadline = Date.now() + 3000;
      while (Date.now() < killDeadline && srv.app.sessions.get(id2)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(srv.app.sessions.get(id2)).toBeUndefined();
      expect(srv.app.pty.isLive(id2)).toBe(false);

      // Concurrency limit counts only active `running` children: finishing one frees its slot even while still live in `waiting`
      const ids: string[] = [];
      for (let i = 0; i < SUBAGENT_PER_PARENT_MAX; i++) {
        const r = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: `слот ${i}` });
        expect(r.status, r.text).toBe(201);
        ids.push(r.body.session_id);
      }
      const blocked = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: 'седьмой' });
      expect(blocked.status).toBe(409);

      // Finish child #0 (stays alive in `waiting`), then child #7 succeeds
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: ids[0],
        qed_session: ids[0],
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'сделал шаг', qed_subagent: true },
      });
      expect(srv.app.pty.isLive(ids[0])).toBe(true);
      expect(srv.app.sessions.get(ids[0])?.state).toBe('waiting');
      const seventh = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, prompt: 'седьмой после завершения первого' });
      expect(seventh.status, seventh.text).toBe(201);
    } finally {
      srv.app.subagents.setTimings({ abortCancelGraceMs: ABORT_CANCEL_GRACE_MS });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-302: holds done when a third-party Stop hook blocks Stop (validate.py) and resolves only after the second pass', async () => {
    const parentId = await openParent();
    const tpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stop-race-'));
    const tp = path.join(tpDir, 'child.jsonl');
    srv.app.subagents.setTimings({ stopSettleMaxMs: 1500, stopPollMs: 25 });
    try {
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Дизайн с check-ui',
        prompt: 'Сверстай экран',
      });
      expect(started.status, started.text).toBe(201);
      const childId = started.body.session_id;

      // Turn 1 assistant output written before Stop hooks finish
      fs.writeFileSync(tp, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Черновой ответ до check-ui' }] } })}\n`);
      expect(inspectStopTranscript(tp, stopScanOffset(tp))).toBe('pending');

      // Start waiting on child
      let resolved = false;
      const waitReq = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${childId}/wait?timeout=5000`).then((r) => {
        resolved = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 30));

      // Stop #1 fires from qed hook stop while validate.py runs in parallel
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        last_message: 'Черновой ответ до check-ui',
        payload: { last_assistant_message: 'Черновой ответ до check-ui', transcript_path: tp, qed_subagent: true },
      });

      // 40 ms later Claude Code records the blocking Stop hook output from validate.py
      await new Promise((r) => setTimeout(r, 40));
      fs.appendFileSync(
        tp,
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Stop hook feedback:\nВызови check-ui' } }),
          JSON.stringify({
            type: 'attachment',
            attachment: { type: 'hook_blocking_error', hookName: 'Stop', hookEvent: 'Stop', blockingError: { blockingError: 'Вызови check-ui' } },
          }),
          JSON.stringify({
            type: 'system',
            subtype: 'stop_hook_summary',
            hookCount: 2,
            hookErrors: ['Вызови check-ui'],
            failedHookErrorIndexes: [],
            preventedContinuation: false,
          }),
        ].join('\n') + '\n',
      );

      // Give finishClaudeTurn time to poll and see the block: parent must STILL be waiting, child restored to running
      await new Promise((r) => setTimeout(r, 150));
      expect(resolved).toBe(false);
      expect(srv.app.subagents.status(childId).status).toBe('running');
      expect(srv.app.sessions.get(childId)?.state).toBe('running');

      // Second pass finishes: new assistant message, Stop #2 fires, then clean stop_hook_summary arrives
      fs.appendFileSync(
        tp,
        `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Экран свёрстан и почищен check-ui' }] } })}\n`,
      );
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        last_message: 'Экран свёрстан и почищен check-ui',
        payload: { last_assistant_message: 'Экран свёрстан и почищен check-ui', stop_hook_active: true, transcript_path: tp, qed_subagent: true },
      });
      await new Promise((r) => setTimeout(r, 40));
      fs.appendFileSync(
        tp,
        `${JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', hookCount: 2, hookErrors: [], failedHookErrorIndexes: [], preventedContinuation: false })}\n`,
      );

      const final = await waitReq;
      expect(final.status).toBe(200);
      expect(final.body).toMatchObject({
        session_id: childId,
        status: 'done',
        result: 'Экран свёрстан и почищен check-ui',
      });
    } finally {
      srv.app.subagents.setTimings({ stopSettleMaxMs: STOP_SETTLE_MAX_MS, stopPollMs: 50 });
      fs.rmSync(tpDir, { recursive: true, force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-306: keeps already-started child alive on sync=1 abort and DELETE?only_unstarted=1, accepts >100k prompts, persists clickable historical plaques, and blocks only MCPs selected in settings', async () => {
    const parentId = await openParent();
    const sendSpy = vi.spyOn(srv.app, 'sendChat').mockResolvedValue(undefined);
    try {
      const { boardSessionSettings } = await import('./sessions.js');
      const plain = JSON.parse(boardSessionSettings(4242, 'default', process.env, srv.app.settingsFile));
      expect(plain.permissions.deny).toEqual([]);
      expect(plain.outputStyle).toBeUndefined();
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ blocked_mcps: ['example', 'qed', '*', 'my-tools'] }));
      const custom = JSON.parse(boardSessionSettings(4242, 'sut', process.env, srv.app.settingsFile));
      expect(custom.outputStyle).toBe('Sut');
      expect(custom.permissions.deny).toEqual(['mcp__example', 'mcp__example__*', 'mcp__my-tools', 'mcp__my-tools__*']);
      const child = JSON.parse(subagentClaudeSettings(4242, true, process.env, srv.app.settingsFile));
      expect(child.permissions.deny).toEqual(expect.arrayContaining(['Write', 'mcp__example__*']));

      // 2) Prompts > 100,000 chars (up to 500,000) are accepted and delivered
      const bigPrompt = 'Длинный контекст анализа '.repeat(6_000).trim(); // ~150,000 chars
      expect(bigPrompt.length).toBeGreaterThan(100_000);
      const started = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Большой аудит T-306',
        prompt: bigPrompt,
      });
      expect(started.status, started.text).toBe(201);
      const childId = started.body.session_id;

      // Mark child as started (SessionStart hook arrived)
      await api(base, 'POST', ROUTES.hook, {
        event: 'session-start',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'running',
        payload: { source: 'startup', qed_subagent: true },
      });
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledWith(childId, { text: bigPrompt }));

      // 3) Premature TCP abort of /wait?sync=1 and DELETE?only_unstarted=1 must NOT kill an already-started child
      srv.app.subagents.setTimings({ abortCancelGraceMs: 80 });
      const u = new URL(`${base}${ROUTES.subagents}/${childId}/wait?timeout=10000&sync=1`);
      await new Promise<void>((resolve) => {
        const req = http.get({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}` }, () => resolve());
        req.on('error', () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });
      await new Promise((r) => setTimeout(r, 180));
      expect(srv.app.sessions.get(childId)).toBeDefined();
      expect(srv.app.pty.isLive(childId)).toBe(true);
      expect(srv.app.subagents.status(childId).status).toBe('running');

      const softDel = await api<{ session_id: string; status: string }>(base, 'DELETE', `${ROUTES.subagents}/${childId}?only_unstarted=1`);
      expect(softDel.status).toBe(200);
      expect(softDel.body).toEqual({ session_id: childId, status: 'running' });
      expect(srv.app.pty.isLive(childId)).toBe(true);

      // 4) Finish the child, then close the parent session to clear RAM — historical plaque must stay clickable via SubagentStore
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Итог большого аудита готов.', qed_subagent: true },
      });
      await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      expect(srv.app.sessions.get(childId)).toBeUndefined();

      // Clicking the historical child plaque opens chat-open on childId: server sends historical SessionInfo + chat snapshot
      const c = await ws();
      c.send({ type: 'chat-open', session: childId });
      const histSession = await c.waitFor((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === childId);
      expect(histSession.session).toMatchObject({
        session_id: childId,
        parent_session: parentId,
        state: 'ended',
        subagent_desc: 'Большой аудит T-306',
      });
      const histChat = await c.waitFor((m): m is Extract<ServerMessage, { type: 'chat' }> => m.type === 'chat' && m.snapshot.session === childId);
      expect(histChat.snapshot.session).toBe(childId);
    } finally {
      fs.rmSync(srv.app.settingsFile, { force: true });
      sendSpy.mockRestore();
      srv.app.subagents.setTimings({ abortCancelGraceMs: ABORT_CANCEL_GRACE_MS });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-313: runs Claude Code subagents with normal permissions without plan mode, enforces read-only via deny+PreToolUse, and keeps parent asks intact', async () => {
    const parentId = await openParent();
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t313-log-'));
    const logFile = path.join(logDir, 'fake.log');
    process.env.QED_FAKE_LOG = logFile;
    const hookAsk = async (sessionHeader: string, body: Record<string, unknown>) => {
      const res = await fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: sessionHeader },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
      // 1) Unit check of subagentClaudeSettings
      const normalCfg = JSON.parse(subagentClaudeSettings(4242, false)) as {
        skipDangerousModePermissionPrompt?: boolean;
        permissions: { deny: string[] };
        hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ url?: string }> }> };
      };
      expect(normalCfg.skipDangerousModePermissionPrompt).toBeUndefined();
      expect(normalCfg.permissions.deny).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']));
      expect(normalCfg.permissions.deny).not.toContain('Write');
      expect(normalCfg.hooks.PreToolUse.some((h) => h.matcher === 'EnterPlanMode')).toBe(true);
      expect(normalCfg.hooks.PreToolUse.some((h) => h.matcher === 'Bash' && h.hooks.some((x) => x.url?.endsWith(ROUTES.hookAsk)))).toBe(false);

      const roCfg = JSON.parse(subagentClaudeSettings(4242, true)) as {
        permissions: { deny: string[] };
        hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ url?: string }> }> };
      };
      expect(roCfg.permissions.deny).toEqual(
        expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']),
      );
      expect(roCfg.hooks.PreToolUse.some((h) => h.matcher === 'Bash' && h.hooks.some((x) => x.url?.endsWith(ROUTES.hookAsk)))).toBe(true);
      expect(roCfg.hooks.PreToolUse.some((h) => h.matcher === 'PowerShell' && h.hooks.some((x) => x.url?.endsWith(ROUTES.hookAsk)))).toBe(true);
      expect(roCfg.hooks.PreToolUse.every((h) => !h.matcher || !h.matcher.includes('|'))).toBe(true);

      // 2) Spawn normal (default mode omitted), explicit mode:'default', and mode:'plan' Claude subagents
      const cNormal = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        desc: 'Обычный Opus',
        prompt: 'проверь',
      });
      const cDefault = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'default',
        desc: 'С mode=default',
        prompt: 'проверь',
      });
      const cPlan = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'plan',
        desc: 'Только чтение',
        prompt: 'проверь',
      });
      expect(cNormal.status, cNormal.text).toBe(201);
      expect(cDefault.status, cDefault.text).toBe(201);
      expect(cPlan.status, cPlan.text).toBe(201);

      const normalId = cNormal.body.session_id;
      const defaultId = cDefault.body.session_id;
      const planId = cPlan.body.session_id;
      expect(srv.app.subagents.isReadOnly(normalId)).toBe(false);
      expect(srv.app.subagents.isReadOnly(defaultId)).toBe(false);
      expect(srv.app.subagents.isReadOnly(planId)).toBe(true);

      const resume = await api(base, 'POST', ROUTES.subagents, {
        parent_session: parentId, agent: 'claude', resume: normalId, mode: 'plan', prompt: 'только читай',
      });
      expect(resume.status, resume.text).toBe(409);
      expect(resume.text).toContain('без --resume');

      // Verify fake-claude argv for all 3 launches
      const readCalls = () => {
        if (!fs.existsSync(logFile)) return [];
        return fs
          .readFileSync(logFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { argv: string[] });
      };
      await vi.waitFor(() => {
        const calls = readCalls();
        expect(calls.some((c) => c.argv.includes(normalId))).toBe(true);
        expect(calls.some((c) => c.argv.includes(defaultId))).toBe(true);
        expect(calls.some((c) => c.argv.includes(planId))).toBe(true);
      });
      const calls = readCalls();
      for (const id of [normalId, defaultId, planId]) {
        const argv = calls.find((c) => c.argv.includes(id))!.argv;
        const pmIdx = argv.indexOf('--permission-mode');
        expect(pmIdx, id).toBeGreaterThan(-1);
        expect(argv[pmIdx + 1], id).toBe('default');
        expect(argv, id).not.toContain('plan');
        expect(argv, id).not.toContain('bypassPermissions');
        const settingsJson = JSON.parse(argv[argv.indexOf('--settings') + 1]) as { permissions?: { deny?: string[] } };
        expect(settingsJson.permissions?.deny, id).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']));
        if (id === planId) {
          expect(settingsJson.permissions?.deny).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit']));
        } else {
          expect(settingsJson.permissions?.deny).not.toContain('Write');
        }
      }

      // 3) Hook checks: child plan tools denied immediately without holding or setting needs_input
      const denyExitPre = await hookAsk(normalId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'toolu_exit_1',
        tool_input: { plan: 'план' },
        session_id: normalId,
      });
      expect(denyExitPre.status).toBe(200);
      expect(denyExitPre.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });
      expect(srv.app.chat.asks.ofSession(normalId)).toEqual([]);

      const denyEnterPre = await hookAsk(normalId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'EnterPlanMode',
        tool_use_id: 'toolu_enter_1',
        tool_input: {},
        session_id: normalId,
      });
      expect(denyEnterPre.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });

      const denyExitPerm = await hookAsk(normalId, {
        hook_event_name: 'PermissionRequest',
        tool_name: 'ExitPlanMode',
        tool_input: { plan: 'план' },
        session_id: normalId,
      });
      expect(denyExitPerm.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } },
      });

      // 4) Read-only child filters Bash & PowerShell synchronously
      const allowGit = await hookAsk(planId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'toolu_bash_ok',
        tool_input: { command: 'git status -s && git diff --stat' },
        session_id: planId,
      });
      expect(allowGit.body).toEqual({});

      const allowPs = await hookAsk(planId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'PowerShell',
        tool_use_id: 'toolu_ps_ok',
        tool_input: { command: 'Get-Content package.json -TotalCount 20' },
        session_id: planId,
      });
      expect(allowPs.body).toEqual({});

      const denyBashWrite = await hookAsk(planId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'toolu_bash_bad',
        tool_input: { command: 'echo hi > hacked.txt' },
        session_id: planId,
      });
      expect(denyBashWrite.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });

      const denyPsWrite = await hookAsk(planId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'PowerShell',
        tool_use_id: 'toolu_ps_bad',
        tool_input: { command: 'Set-Content hacked.txt hi' },
        session_id: planId,
      });
      expect(denyPsWrite.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });

      const denyWriteTool = await hookAsk(planId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_use_id: 'toolu_write_bad',
        tool_input: { file_path: 'hacked.txt', content: 'hi' },
        session_id: planId,
      });
      expect(denyWriteTool.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      });

      const denyPermRm = await hookAsk(planId, {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf src' },
        session_id: planId,
      });
      expect(denyPermRm.body).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } },
      });

      // 5) Top-level parent session still holds ExitPlanMode for interactive approval (D-2026-10-26-T095/T096 preserved)
      const parentAskPending = hookAsk(parentId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'toolu_parent_plan',
        tool_input: { plan: 'план родителя' },
        session_id: parentId,
      });
      await vi.waitFor(() => expect(srv.app.chat.asks.ofSession(parentId)).toHaveLength(1));
      const held = srv.app.chat.asks.ofSession(parentId)[0];
      expect(held.kind).toBe('plan');
      srv.app.chat.asks.letGo(held.id);
      expect((await parentAskPending).body).toEqual({});
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('preserves Claude plan tools, hooks and MCP isolation on style/profile restarts and cold resume in full mode', async () => {
    const parent = await openParent();
    const spy = vi.spyOn(srv.app.pty, 'spawn');
    try {
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'full', blocked_mcps: ['explicit'] }));
      const start = (resume?: string) => api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parent, agent: 'claude', mode: resume ? 'default' : 'plan', prompt: 'проверь', resume,
      });
      const first = await start();
      expect(first.status, first.text).toBe(201);
      const id = first.body.session_id;
      const check = (count: number) => {
        const launches = spy.mock.calls.map(([o]) => o).filter(o => o.id === id);
        expect(launches).toHaveLength(count);
        const args = launches.at(-1)!.args;
        expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
        expect(args).toContain('--strict-mcp-config');
        // T-391: read-only child attaches ONLY QED's local MCP bridge (under `--strict-mcp-config`) for upward-only `reply_to_parent`;
        // all third-party MCPs and write/spawn QED tools stay blocked by `--strict-mcp-config`, PreToolUse, and `mcp/server.ts`.
        const mcpIdx = args.indexOf('--mcp-config');
        if (mcpIdx >= 0) {
          const mcpCfg = JSON.parse(args[mcpIdx + 1]) as { mcpServers?: Record<string, { url?: string }> };
          expect(Object.keys(mcpCfg.mcpServers ?? {})).toEqual(['qed']);
          expect(mcpCfg.mcpServers?.qed?.url).toContain(`/mcp?session=${encodeURIComponent(id)}`);
        }
        const cfg = JSON.parse(args[args.indexOf('--settings') + 1]);
        expect(cfg.skipDangerousModePermissionPrompt).toBeUndefined();
        expect(cfg.permissions.deny).toEqual(expect.arrayContaining(['Write', 'Edit', 'mcp__explicit__*']));
        expect(cfg.hooks.PreToolUse.map((h: { matcher?: string }) => h.matcher)).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'mcp__.*']));
        return cfg;
      };
      check(1);
      srv.app.sessions.get(id)!.state = 'waiting';
      await switchStyle(srv.app, id, { style: 'sut' });
      expect(check(2).outputStyle).toBe('Sut');
      srv.app.sessions.get(id)!.state = 'waiting';
      await switchProfile(srv.app, id, { profile: null, model: 'opus' });
      expect(check(3).outputStyle).toBe('Sut');
      srv.app.subagents.cancel(id);
      const cold = await start(id);
      expect(cold.status, cold.text).toBe(201);
      check(4);
      expect(srv.app.subagents.isReadOnly(id)).toBe(true);
      for (const hook_event_name of ['PreToolUse', 'PermissionRequest']) {
        const decision = srv.app.subagentHookDecision(id, { hook_event_name, tool_name: 'mcp__demo__write' });
        expect(JSON.stringify(decision)).toContain('deny');
      }
    } finally {
      spy.mockRestore();
      fs.rmSync(srv.app.settingsFile, { force: true });
      if (srv.app.sessions.get(parent)) await api(base, 'DELETE', `${ROUTES.sessions}/${parent}`);
    }
  }, 30_000);

  it('only explicit full access enables bypass and a read-only parent cannot delegate writes', async () => {
    const parentId = await openParent();
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-child-rights-'));
    const log = path.join(logDir, 'fake.log');
    process.env.QED_FAKE_LOG = log;
    try {
      const launch = async (parent: string, mode?: string) => {
        const child = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
          parent_session: parent, agent: 'claude', mode, prompt: 'проверь',
        });
        expect(child.status, child.text).toBe(201);
        return child.body.session_id;
      };
      const safe = await launch(parentId, 'bypassPermissions');
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'full' }));
      const full = await launch(parentId);
      const cfg = JSON.parse(fs.readFileSync(claudeConfigFile(process.env), 'utf8'));
      const dir = srv.app.sessions.get(full)!.cwd;
      expect(cfg.projects[claudeProjectKey(dir)]?.hasTrustDialogAccepted).toBe(true);
      const reader = await launch(parentId, 'plan');
      const nested = await launch(reader, 'bypassPermissions');
      expect(srv.app.subagents.isReadOnly(nested)).toBe(true);
      await vi.waitFor(() => {
        const calls = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line) as { argv: string[] });
        for (const id of [safe, full, reader, nested]) {
          const argv = calls.find(c => c.argv.includes(id))!.argv;
          expect(argv[argv.indexOf('--permission-mode') + 1], id).toBe(id === full ? 'bypassPermissions' : 'default');
          const cfg = JSON.parse(argv[argv.indexOf('--settings') + 1]);
          expect(cfg.skipDangerousModePermissionPrompt, id).toBe(id === full ? true : undefined);
        }
      }, { timeout: 5000 });
    } finally {
      fs.rmSync(srv.app.settingsFile, { force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('T-337: running QED child subagents keep parent in background («ждёт субагентов») without false waiting/pushes, merge own background, honor interactive asks, and avoid sleepLoad double-counting', async () => {
    const parentId = await openParent();
    const sentPushes: PushPayload[] = [];
    const stopNotifier = startPushNotifier({
      app: srv.app,
      targets: {
        pushTargets: () => [{ id: 'dev-1', sub: { endpoint: 'https://push.test/1', keys: { p256dh: 'k', auth: 'a' } } }],
        isLooking: () => false,
        dropPush: () => undefined,
      },
      push: {
        send: async (_sub, payload) => {
          sentPushes.push(payload);
          return { ok: true, status: 201 };
        },
      },
      log: () => undefined,
      waitMs: 40,
    });

    const postHook = (sessionId: string, event: string, payload: Record<string, unknown>, state?: string, background_kinds?: string[]) =>
      api(base, 'POST', ROUTES.hook, {
        event,
        session_id: sessionId,
        qed_session: sessionId,
        task: null,
        cwd: root,
        ...(state ? { state } : {}),
        ...(background_kinds ? { background_kinds } : {}),
        payload,
      });

    const hookAsk = (sessionId: string, body: Record<string, unknown>) =>
      fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: sessionId },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));

    try {
      // 1) Parent is running and launches two parallel QED child subagents
      await postHook(parentId, 'user-prompt-submit', { prompt: 'проверь два модуля' }, 'running');
      const s1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        detach: true,
        desc: 'Дочерний 1',
        prompt: 'проверь модуль 1',
      });
      const s2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        detach: true,
        desc: 'Дочерний 2',
        prompt: 'проверь модуль 2',
      });
      expect(s1.status, s1.text).toBe(201);
      expect(s2.status, s2.text).toBe(201);
      const child1 = s1.body.session_id;
      const child2 = s2.body.session_id;
      // Parent stays running while actively in its own turn
      expect(srv.app.sessions.get(parentId)?.state).toBe('running');

      // Parent ends its turn with no engine background tasks → must stay in `background` («ждёт субагентов»)
      await postHook(parentId, 'stop', { last_assistant_message: 'Жду обоих субагентов.', background_tasks: [] }, 'waiting');
      const pAfterStop = srv.app.sessions.get(parentId)!;
      expect(pAfterStop.state).toBe('background');
      expect(pAfterStop.background_kinds).toEqual(['subagent']);
      expect(backgroundLabel(pAfterStop.background_kinds)).toBe('ждёт субагентов');
      expect(readSession(pAfterStop.cwd, parentId)?.state).toBe('background');
      expect((await api<HealthResponse>(base, 'GET', ROUTES.health)).body.waiting).toBe(0);

      // Idle notification while children run must keep parent in background and fire zero pushes
      await postHook(parentId, 'notification', { notification_type: 'idle_prompt' }, 'background', ['subagent']);
      await new Promise((r) => setTimeout(r, 120));
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      expect(sentPushes).toHaveLength(0);

      // Child 1 finishes → Child 2 still running → parent stays in background with zero pushes
      await postHook(child1, 'stop', { last_assistant_message: 'Модуль 1 проверен.', qed_subagent: true }, 'waiting');
      await new Promise((r) => setTimeout(r, 120));
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toEqual(['subagent']);
      expect(sentPushes).toHaveLength(0);

      // Child 2 finishes → parent immediately returns to waiting and rings push once
      await postHook(child2, 'stop', { last_assistant_message: 'Модуль 2 проверен.', qed_subagent: true }, 'waiting');
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toBeUndefined();
      expect(readSession(pAfterStop.cwd, parentId)?.state).toBe('waiting');
      expect((await api<HealthResponse>(base, 'GET', ROUTES.health)).body.waiting).toBe(1);
      await vi.waitFor(() => expect(sentPushes).toHaveLength(1));

      // A stale in-flight idle_prompt hook claiming old `background` right after child ended must not revert parent
      await postHook(parentId, 'notification', { notification_type: 'idle_prompt' }, 'background', ['subagent']);
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toBeUndefined();

      // 2) Parent with BOTH engine `shell` background task and a running QED child merges kinds and preserves `shell` when child finishes first
      await postHook(parentId, 'user-prompt-submit', { prompt: 'команда и агент' }, 'running');
      const s3 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        detach: true,
        desc: 'Дочерний 3',
        prompt: 'проверь модуль 3',
      });
      expect(s3.status, s3.text).toBe(201);
      const child3 = s3.body.session_id;
      await postHook(
        parentId,
        'stop',
        { last_assistant_message: 'Идут тесты и субагент.', background_tasks: [{ id: 'sh-1', type: 'shell', status: 'running', command: 'npm test' }] },
        'background',
        ['shell'],
      );
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toEqual(['shell', 'subagent']);
      await postHook(child3, 'stop', { last_assistant_message: 'Модуль 3 проверен.', qed_subagent: true }, 'waiting');
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toEqual(['shell']);
      await postHook(parentId, 'stop', { last_assistant_message: 'Тесты прошли.', background_tasks: [] }, 'waiting');
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');

      // 3) Parent holding an open interactive question card stays `waiting` even while a QED child runs
      const s4 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        detach: true,
        desc: 'Дочерний 4',
        prompt: 'проверь модуль 4',
      });
      expect(s4.status, s4.text).toBe(201);
      const child4 = s4.body.session_id;
      // Since parent was waiting with no open ask, spawning child4 moved parent to background
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      const askPending = hookAsk(parentId, {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_ask_t337',
        tool_input: { questions: [{ question: 'Какой вариант выбрать?', header: 'Выбор', options: [{ label: 'А', description: 'Первый' }] }] },
        session_id: parentId,
      });
      await vi.waitFor(() => expect(srv.app.chat.asks.ofSession(parentId)).toHaveLength(1));
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');
      expect(srv.app.sessions.get(parentId)?.background_kinds).toBeUndefined();
      const heldAsk = srv.app.chat.asks.ofSession(parentId)[0];
      const answered = await api(base, 'POST', `${ROUTES.sessions}/${parentId}/answer`, {
        ask: heldAsk.id,
        answers: { 'Какой вариант выбрать?': 'А' },
      });
      expect(answered.status, answered.text).toBe(204);
      await askPending;
      expect(srv.app.sessions.get(parentId)?.state).toBe('running');
      await postHook(parentId, 'stop', { last_assistant_message: 'Жду дочернего 4.', background_tasks: [] }, 'waiting');
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');
      await postHook(child4, 'stop', { last_assistant_message: 'Модуль 4 проверен.', qed_subagent: true }, 'waiting');
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');

      // 4) Codex and Antigravity parents follow the same overlay, and sleepLoad does not double-count cross-agent QED children
      for (const parentAgent of ['codex', 'antigravity'] as const) {
        const fakeParentId = await openParent();
        try {
          const fakeParent = srv.app.sessions.get(fakeParentId)!;
          fakeParent.agent = parentAgent;
          fakeParent.state = 'waiting';
          delete fakeParent.background_kinds;
          srv.app.publish(fakeParent);

          const beforeAgyLoad = srv.app.sleepLoad('antigravity');
          const cs = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
            parent_session: fakeParentId,
            agent: 'claude',
            detach: true,
            desc: `Агент для ${parentAgent}`,
            prompt: 'проверь',
          });
          expect(cs.status, cs.text).toBe(201);
          const cid = cs.body.session_id;
          expect(srv.app.sessions.get(fakeParentId)?.state).toBe('background');
          expect(srv.app.sessions.get(fakeParentId)?.background_kinds).toEqual(['subagent']);
          if (parentAgent === 'antigravity') {
            // Claude child must NOT be charged to Antigravity's subscription load via overlaid background_kinds
            expect(srv.app.sleepLoad('antigravity')).toEqual(beforeAgyLoad);
          }
          await postHook(cid, 'stop', { last_assistant_message: 'Ответ.', qed_subagent: true }, 'waiting');
          expect(srv.app.sessions.get(fakeParentId)?.state).toBe('waiting');
          expect(srv.app.sessions.get(fakeParentId)?.background_kinds).toBeUndefined();
        } finally {
          if (srv.app.sessions.get(fakeParentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${fakeParentId}`);
        }
      }
    } finally {
      stopNotifier();
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-349: read-only Claude PermissionRequest auto-allows ONLY proven in-scope reads under full policy, denies writes, and surfaces needs_input + redacted permission across allow/deny/2nd-perm/Esc/resume/restart', async () => {
    const parentId = await openParent();
    const postAsk = (childId: string, body: Record<string, unknown>) =>
      fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: childId },
        body: JSON.stringify(body),
      }).then(async (res) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> }));

    try {
      // 1) Full policy + mode=plan: in-scope read PermissionRequest auto-allows immediately; writes deny; out-of-scope / secret / safe hold
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'full' }));
      const fullChild = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'plan',
        detach: true,
        desc: 'Аудит чтения',
        prompt: 'проверь файлы',
      });
      expect(fullChild.status, fullChild.text).toBe(201);
      const cid = fullChild.body.session_id;

      // Proven in-scope reads auto-allow on PermissionRequest without hanging
      const allowRead = await postAsk(cid, { hook_event_name: 'PermissionRequest', session_id: cid, tool_name: 'Read', tool_input: { file_path: 'README.md' } });
      expect(allowRead.status).toBe(200);
      expect(allowRead.json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

      const allowBash = await postAsk(cid, { hook_event_name: 'PermissionRequest', session_id: cid, tool_name: 'Bash', tool_input: { command: 'git status -s' } });
      expect(allowBash.json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

      // Writes are always denied at both PreToolUse and PermissionRequest
      const denyWrite = await postAsk(cid, { hook_event_name: 'PermissionRequest', session_id: cid, tool_name: 'Write', tool_input: { file_path: 'x.txt', content: 'hi' } });
      expect(JSON.stringify(denyWrite.json)).toContain('"behavior":"deny"');

      // Live tightening (full -> safe): even allowlisted Bash no longer auto-allows and must enter holdPermission
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'safe' }));
      expect(srv.app.subagents.canAutoAllowReadOnly(cid)).toBe(false);

      // Put parent in waiting -> overlay holds it in background while child is running
      const parentInfo = srv.app.sessions.get(parentId)!;
      parentInfo.state = 'waiting';
      srv.app.publish(parentInfo);
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');

      // Start blocking /wait BEFORE PermissionRequest arrives — it MUST wake immediately!
      const blockingWait = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cid}/wait?timeout=20000`);
      await new Promise((r) => setTimeout(r, 60));

      // Out-of-scope / safe-mode PermissionRequest with secrets in command enters holdPermission
      const fakeUrl = ['https://', 'demo', ':', 'demoPass9', '@example.com/a?api_key=xyz999'].join('');
      const secretCmd = `cat ../outside.txt --token sk-secret1234567890abcd ${fakeUrl}`;
      const heldPerm1 = postAsk(cid, {
        hook_event_name: 'PermissionRequest',
        session_id: cid,
        tool_name: 'Bash',
        tool_input: { command: secretCmd },
      });

      const waited1 = await blockingWait;
      expect(waited1.status).toBe(200);
      expect(waited1.body.status).toBe('needs_input');
      expect(waited1.body.permission?.tool).toBe('Bash');
      expect(waited1.body.permission?.title).toBeTruthy();
      // Zero secrets leaked to wait response or parent plaque
      const waitedJson = JSON.stringify(waited1.body);
      expect(waitedJson).not.toContain('sk-secret1234567890abcd');
      expect(waitedJson).not.toContain('demoPass9');
      expect(waitedJson).not.toContain('xyz999');

      // Non-blocking GET status matches
      const nonBlock = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cid}`);
      expect(nonBlock.body.status).toBe('needs_input');
      expect(nonBlock.body.permission?.tool).toBe('Bash');

      // Parent plaque immediately reflects needs_input + redacted permission; parent overlay releases from background
      const plaque = srv.app.chat.liveAgentOf(parentId, cid);
      expect(plaque?.state).toBe('needs_input');
      expect(plaque?.permission?.tool).toBe('Bash');
      expect(JSON.stringify(plaque)).not.toContain('sk-secret1234567890abcd');
      expect(srv.app.sessions.get(parentId)?.state).toBe('waiting');

      // Resuming a child currently waiting for confirmation is refused cleanly with 409
      const resumeBlocked = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        resume: cid,
        prompt: 'продолжай',
      });
      expect(resumeBlocked.status).toBe(409);

      // Queue a 2nd permission before answering the 1st: answering 1st immediately surfaces 2nd permission
      const heldPerm2 = postAsk(cid, {
        hook_event_name: 'PermissionRequest',
        session_id: cid,
        tool_name: 'Read',
        tool_input: { file_path: '.env' },
      });
      await vi.waitFor(() => expect(srv.app.chat.asks.ofSession(cid)).toHaveLength(2));
      const ask1 = srv.app.sessions.get(cid)!.permission!.ask;
      const ans1 = await api(base, 'POST', `${ROUTES.sessions}/${cid}/answer`, { ask: ask1, approve: true });
      expect(ans1.status, ans1.text).toBe(204);
      expect((await heldPerm1).json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

      // Child stays in needs_input with the 2nd permission now active on plaque & status
      await vi.waitFor(() => expect(srv.app.chat.liveAgentOf(parentId, cid)?.permission?.tool).toBe('Read'));
      const status2 = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cid}`);
      expect(status2.body.status).toBe('needs_input');
      expect(status2.body.permission?.tool).toBe('Read');

      // Deny 2nd permission -> clears needs_input, child returns to running without resetting startedMs, parent returns to background
      const startedBefore = srv.app.chat.liveAgentOf(parentId, cid)!.started;
      const ask2 = srv.app.sessions.get(cid)!.permission!.ask;
      const ans2 = await api(base, 'POST', `${ROUTES.sessions}/${cid}/answer`, { ask: ask2, approve: false, feedback: 'Не читай .env' });
      expect(ans2.status, ans2.text).toBe(204);
      expect(JSON.stringify((await heldPerm2).json)).toContain('"behavior":"deny"');

      await vi.waitFor(() => expect(srv.app.chat.liveAgentOf(parentId, cid)?.state).toBe('running'));
      expect(srv.app.chat.liveAgentOf(parentId, cid)?.permission).toBeUndefined();
      expect(srv.app.chat.liveAgentOf(parentId, cid)?.started).toBe(startedBefore);
      expect(srv.app.sessions.get(parentId)?.state).toBe('background');

      // Esc during needs_input cleanly interrupts child without hanging (aborted HTTP hook + stoppedHeld)
      const ac3 = new AbortController();
      const heldPerm3 = fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: cid },
        body: JSON.stringify({
          hook_event_name: 'PermissionRequest',
          session_id: cid,
          tool_name: 'Read',
          tool_input: { file_path: '../other.txt' },
        }),
        signal: ac3.signal,
      }).catch(() => null);
      await vi.waitFor(() => expect(srv.app.chat.liveAgentOf(parentId, cid)?.state).toBe('needs_input'));
      // Simulate Esc interrupting while permission is held, then Claude Code cancelling the hook HTTP request
      (srv.app as unknown as { onChatInterrupted(id: string, at: string): void }).onChatInterrupted(cid, new Date().toISOString());
      ac3.abort();
      await heldPerm3;
      await vi.waitFor(() => expect(srv.app.subagents.status(cid).status).toBe('interrupted'));
      const afterEsc = await api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cid}/wait?timeout=5000`);
      expect(afterEsc.body.status).toBe('interrupted');
      expect(srv.app.chat.liveAgentOf(parentId, cid)?.state).toBe('stopped');
      expect(srv.app.chat.liveAgentOf(parentId, cid)?.permission).toBeUndefined();

      // Reconnect / server restart adopt preserves needs_input + redacted permission; hydrateParent normalizes dead disk needs_input to stopped
      const adoptInfo: SessionInfo = {
        ...srv.app.sessions.get(cid)!,
        state: 'needs_input',
        permission: { ask: 'ask-adopt', tool: 'Bash', title: 'curl -H "Authorization: Bearer sk-adoptsecret12345" https://x', detail: 'RAW SECRET BODY' },
      };
      srv.app.subagents.adopt(adoptInfo);
      const adopted = srv.app.subagents.status(cid);
      expect(adopted.status).toBe('needs_input');
      expect(adopted.permission?.tool).toBe('Bash');
      expect(JSON.stringify(adopted)).not.toContain('sk-adoptsecret12345');
      expect(JSON.stringify(adopted)).not.toContain('RAW SECRET BODY');

      // Simulate fresh server RAM after restart (live run gone, ChatHub cache empty) and hydrate from disk
      (srv.app.subagents as unknown as { runs: Map<string, unknown> }).runs.delete(cid);
      (srv.app.chat as unknown as { liveAgents: Map<string, unknown> }).liveAgents.delete(parentId);
      srv.app.subagents.hydrateParent(parentId);
      const hydrated = srv.app.chat.liveAgentOf(parentId, cid);
      expect(hydrated?.state).toBe('stopped');
      expect(hydrated?.permission).toBeUndefined();
      expect(srv.app.subagents.statusOrPersisted(cid, parentId).status).toBe('stopped');
    } finally {
      fs.rmSync(srv.app.settingsFile, { force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-393: enforces 3 access levels (full/default, read-only, sandbox/plan), never escalates safe mode, preserves monotonic caps across children/resume, and routes all 3 engines', async () => {
    const parentId = await openParent();
    const postAsk = (childId: string, body: Record<string, unknown>) =>
      fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: childId },
        body: JSON.stringify(body),
      }).then(async (res) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> }));

    const codexDriver = srv.app.agents.get('codex')!;
    const agyDriver = srv.app.agents.get('antigravity')!;
    const driverSpawns: Array<{ agent: string; sandbox?: string; accessLevel?: string }> = [];
    const codexSpy = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      driverSpawns.push({ agent: 'codex', sandbox: opts.sandbox, accessLevel: opts.accessLevel });
      info.agent = 'codex';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });
    const agySpy = vi.spyOn(agyDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      driverSpawns.push({ agent: 'antigravity', sandbox: opts.sandbox, accessLevel: opts.accessLevel });
      info.agent = 'antigravity';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);

    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t393-ext-'));
    const extFile = path.join(extDir, 'notes.txt');
    fs.writeFileSync(extFile, 'external data\n');

    try {
      // 1) Level 1 (`full` / omitted) under `agent_permissions: 'safe'` MUST NOT escalate to full/bypassPermissions
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'safe' }));
      const logFile = path.join(extDir, 'claude.log');
      process.env.QED_FAKE_LOG = logFile;
      const safeFull = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'full',
        detach: true,
        prompt: 'анализ без ограничений',
      });
      expect(safeFull.status, safeFull.text).toBe(201);
      expect(srv.app.subagents.accessLevelOf(safeFull.body.session_id)).toBe('full');
      expect(srv.app.subagents.isReadOnly(safeFull.body.session_id)).toBe(false);
      await vi.waitFor(() => expect(fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes(safeFull.body.session_id)).toBe(true));
      const safeLaunch = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as { argv: string[] })
        .find((c) => c.argv.includes(safeFull.body.session_id))!;
      expect(safeLaunch.argv[safeLaunch.argv.indexOf('--permission-mode') + 1]).toBe('default');

      // 2) Live tightening from `full` -> `read-only` or `sandbox` is refused with 409
      const tightenFullToRo = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        resume: safeFull.body.session_id,
        mode: 'read-only',
        prompt: 'сузить',
      });
      expect(tightenFullToRo.status).toBe(409);

      // 3) Level 2 (`read-only`) on Claude under `agent_permissions: 'full'`:
      //    PreToolUse allows external Read + Python Bash, denies Write + .env + python reading .env;
      //    PermissionRequest auto-allows external Read + Python Bash under full, holds under safe.
      fs.writeFileSync(srv.app.settingsFile, JSON.stringify({ agent_permissions: 'full' }));
      const roClaude = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'read-only',
        detach: true,
        prompt: 'только чтение',
      });
      expect(roClaude.status, roClaude.text).toBe(201);
      const roId = roClaude.body.session_id;
      expect(srv.app.subagents.accessLevelOf(roId)).toBe('read-only');
      expect(srv.app.subagents.isReadOnly(roId)).toBe(true);

      const preExtRead = await postAsk(roId, { hook_event_name: 'PreToolUse', session_id: roId, tool_name: 'Read', tool_input: { file_path: extFile } });
      expect(preExtRead.json).toEqual({});
      const prePy = await postAsk(roId, { hook_event_name: 'PreToolUse', session_id: roId, tool_name: 'Bash', tool_input: { command: 'python -c "print(1)"' } });
      expect(prePy.json).toEqual({});
      const preWrite = await postAsk(roId, { hook_event_name: 'PreToolUse', session_id: roId, tool_name: 'Write', tool_input: { file_path: 'a.txt', content: 'x' } });
      expect(JSON.stringify(preWrite.json)).toContain('"permissionDecision":"deny"');
      const preEnv = await postAsk(roId, { hook_event_name: 'PreToolUse', session_id: roId, tool_name: 'Read', tool_input: { file_path: '.env' } });
      expect(JSON.stringify(preEnv.json)).toContain('"permissionDecision":"deny"');
      const prePyEnv = await postAsk(roId, { hook_event_name: 'PreToolUse', session_id: roId, tool_name: 'Bash', tool_input: { command: 'python -c "open(\'.env\').read()"' } });
      expect(JSON.stringify(prePyEnv.json)).toContain('"permissionDecision":"deny"');

      const permExtRead = await postAsk(roId, { hook_event_name: 'PermissionRequest', session_id: roId, tool_name: 'Read', tool_input: { file_path: extFile } });
      expect(permExtRead.json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
      const permPy = await postAsk(roId, { hook_event_name: 'PermissionRequest', session_id: roId, tool_name: 'Bash', tool_input: { command: 'python -c "print(1)"' } });
      expect(permPy.json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

      // Live tightening from `read-only` -> `sandbox` is refused with 409
      const tightenRoToSb = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        resume: roId,
        mode: 'sandbox',
        prompt: 'в песочницу',
      });
      expect(tightenRoToSb.status).toBe(409);

      // 4) Level 3 (`sandbox`) blocks external Read and Python at PreToolUse
      const sbClaude = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        mode: 'sandbox',
        detach: true,
        prompt: 'только своя папка',
      });
      expect(sbClaude.status, sbClaude.text).toBe(201);
      const sbId = sbClaude.body.session_id;
      expect(srv.app.subagents.accessLevelOf(sbId)).toBe('sandbox');
      const sbPreExt = await postAsk(sbId, { hook_event_name: 'PreToolUse', session_id: sbId, tool_name: 'Read', tool_input: { file_path: extFile } });
      expect(JSON.stringify(sbPreExt.json)).toContain('"permissionDecision":"deny"');
      const sbPrePy = await postAsk(sbId, { hook_event_name: 'PreToolUse', session_id: sbId, tool_name: 'Bash', tool_input: { command: 'python -c "print(1)"' } });
      expect(JSON.stringify(sbPrePy.json)).toContain('"permissionDecision":"deny"');

      // Clean up the 3 Claude children before spawning 4 per-engine checks (respects SUBAGENT_PER_PARENT_MAX = 6)
      for (const cid of [safeFull.body.session_id, roId, sbId]) {
        await api(base, 'DELETE', `${ROUTES.sessions}/${cid}`);
      }

      // 5) Codex and Antigravity receive exact accessLevel for all 3 modes (`full`, `read-only`, `sandbox`, legacy `plan`)
      for (const agent of ['codex', 'antigravity'] as const) {
        driverSpawns.length = 0;
        const rFull = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, agent, detach: true, prompt: 'l1' });
        const rRo = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, agent, mode: 'read-only', detach: true, prompt: 'l2' });
        const rSb = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, agent, mode: 'sandbox', detach: true, prompt: 'l3' });
        const rPlan = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, agent, mode: 'plan', detach: true, prompt: 'legacy' });
        expect([rFull.status, rRo.status, rSb.status, rPlan.status]).toEqual([201, 201, 201, 201]);
        expect(driverSpawns).toEqual([
          { agent, sandbox: undefined, accessLevel: undefined },
          { agent, sandbox: 'read-only', accessLevel: 'read-only' },
          { agent, sandbox: 'read-only', accessLevel: 'sandbox' },
          { agent, sandbox: 'read-only', accessLevel: 'sandbox' },
        ]);
        expect(srv.app.subagents.accessLevelOf(rFull.body.session_id)).toBe('full');
        expect(srv.app.subagents.accessLevelOf(rRo.body.session_id)).toBe('read-only');
        expect(srv.app.subagents.accessLevelOf(rSb.body.session_id)).toBe('sandbox');
        expect(srv.app.subagents.accessLevelOf(rPlan.body.session_id)).toBe('sandbox');
        for (const r of [rFull, rRo, rSb, rPlan]) await api(base, 'DELETE', `${ROUTES.sessions}/${r.body.session_id}`);
      }
    } finally {
      codexSpy.mockRestore();
      agySpy.mockRestore();
      availSpy.mockRestore();
      fs.rmSync(extDir, { recursive: true, force: true });
      fs.rmSync(srv.app.settingsFile, { force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-409: subagent_max_per_parent applies live across start, resume, send and trimIdleChildren without killing active children', async () => {
    const parentId = await openParent();
    const ws = await connect(`${base.replace('http', 'ws')}/ws`);
    const finishChild = async (cid: string, msg = 'выполнил шаг') => {
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: cid,
        qed_session: cid,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: msg, qed_subagent: true },
      });
    };
    const waitUntil = async (pred: () => boolean, ms = 4000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !pred()) await new Promise((r) => setTimeout(r, 30));
    };
    try {
      // 1) PATCH /api/settings validates bounds and broadcasts live settings update
      const badZero = await api<ErrorResponse>(base, 'PATCH', ROUTES.settings, { subagent_max_per_parent: 0 });
      expect(badZero.status).toBe(400);
      const badHuge = await api<ErrorResponse>(base, 'PATCH', ROUTES.settings, { subagent_max_per_parent: 51 });
      expect(badHuge.status).toBe(400);

      const wsMsgPromise = ws.waitFor(isType('settings'));
      const setLow = await api<SettingsResponse>(base, 'PATCH', ROUTES.settings, { subagent_max_per_parent: 2 });
      expect(setLow.status, setLow.text).toBe(200);
      expect(setLow.body.settings.subagent_max_per_parent).toBe(2);
      const wsMsg = await wsMsgPromise;
      expect(wsMsg.settings.settings.subagent_max_per_parent).toBe(2);

      // 2) Lowered limit (2) applies immediately to already open parent without restart
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const r = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, detach: true, prompt: `шаг ${i}` });
        expect(r.status, r.text).toBe(201);
        ids.push(r.body.session_id);
      }
      const blockedAt2 = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, detach: true, prompt: 'третий' });
      expect(blockedAt2.status).toBe(409);
      expect(blockedAt2.body.error).toContain('2');

      // 3) Raising limit to 8 applies live to the same open parent — 8 concurrent children allowed, 9th blocked with 8
      const setHigh = await api<SettingsResponse>(base, 'PATCH', ROUTES.settings, { subagent_max_per_parent: 8 });
      expect(setHigh.status, setHigh.text).toBe(200);
      for (let i = ids.length; i < 8; i++) {
        const r = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, detach: true, prompt: `шаг ${i}` });
        expect(r.status, r.text).toBe(201);
        ids.push(r.body.session_id);
      }
      const blockedAt8 = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, detach: true, prompt: 'девятый' });
      expect(blockedAt8.status).toBe(409);
      expect(blockedAt8.body.error).toContain('8');

      // Depth limit (SUBAGENT_DEPTH_MAX = 2) stays unchanged even when per-parent concurrency limit is raised
      const gc = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, { parent_session: ids[0], detach: true, prompt: 'внук' });
      expect(gc.status, gc.text).toBe(201);
      const ggc = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: gc.body.session_id, detach: true, prompt: 'правнук' });
      expect(ggc.status).toBe(409);
      expect(ggc.body.error).toContain(String(SUBAGENT_DEPTH_MAX));
      await api(base, 'DELETE', `${ROUTES.sessions}/${gc.body.session_id}`);

      // 4) Finish 4 children (ids[0..3]) with distinct timestamps — ids[4..7] stay actively running; then lower limit to 2
      for (let i = 0; i < 4; i++) {
        await finishChild(ids[i], `итог ${i}`);
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(srv.app.subagents.activeCount(parentId)).toBe(4);
      for (let i = 0; i < 4; i++) expect(srv.app.pty.isLive(ids[i])).toBe(true);

      const lowered = await api<SettingsResponse>(base, 'PATCH', ROUTES.settings, { subagent_max_per_parent: 2 });
      expect(lowered.status, lowered.text).toBe(200);

      // Active children (ids[4..7]) MUST NOT be killed or put to sleep when limit is lowered
      for (let i = 4; i < 8; i++) {
        expect(srv.app.pty.isLive(ids[i])).toBe(true);
        expect(srv.app.idleSleep.isSleeping(ids[i])).toBe(false);
      }
      expect(srv.app.subagents.activeCount(parentId)).toBe(4);

      // Excess finished unprotected idle children (ids[0], ids[1]) enter idle sleep immediately while newest 2 (ids[2], ids[3]) stay live
      expect(srv.app.idleSleep.isSleeping(ids[0]) || !srv.app.pty.isLive(ids[0])).toBe(true);
      expect(srv.app.idleSleep.isSleeping(ids[1]) || !srv.app.pty.isLive(ids[1])).toBe(true);
      expect(srv.app.idleSleep.isSleeping(ids[2])).toBe(false);
      expect(srv.app.idleSleep.isSleeping(ids[3])).toBe(false);
      await Promise.all([srv.app.idleSleep.waitExit(ids[0]), srv.app.idleSleep.waitExit(ids[1])]);
      await waitUntil(() => !srv.app.pty.isLive(ids[0]) && !srv.app.pty.isLive(ids[1]));
      expect(srv.app.pty.isLive(ids[0])).toBe(false);
      expect(srv.app.pty.isLive(ids[1])).toBe(false);
      expect(srv.app.pty.isLive(ids[2])).toBe(true);
      expect(srv.app.pty.isLive(ids[3])).toBe(true);

      // New spawn AND resuming a finished live or asleep child are blocked with 409 showing both active count and live limit
      const spawnWhileOver = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, { parent_session: parentId, detach: true, prompt: 'сверх' });
      expect(spawnWhileOver.status).toBe(409);
      expect(spawnWhileOver.body.error).toContain('4');
      expect(spawnWhileOver.body.error).toContain('2');

      const resumeLiveWhileOver = await api<ErrorResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: ids[2],
        detach: true,
        prompt: 'продолжи живого',
      });
      expect(resumeLiveWhileOver.status).toBe(409);
      expect(resumeLiveWhileOver.body.error).toContain('2');

      const sendLiveErr = await srv.app.subagents.sendToChild(parentId, ids[2], 'уточни живого').catch((e) => e);
      expect(sendLiveErr?.status).toBe(409);
      expect(String(sendLiveErr?.body?.error)).toContain('2');

      const sendAsleepErr = await srv.app.subagents.sendToChild(parentId, ids[0], 'разбуди спящего').catch((e) => e);
      expect(sendAsleepErr?.status).toBe(409);
      expect(String(sendAsleepErr?.body?.error)).toContain('2');

      // 5) Once active children drop below limit (finish ids[4..6], leaving only ids[7] active = 1 < 2),
      // resuming a live finished child succeeds and trims extra idle children without sleeping the resumed child itself
      for (let i = 4; i < 7; i++) await finishChild(ids[i], `итог ${i}`);
      expect(srv.app.subagents.activeCount(parentId)).toBe(1);
      const resumed = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        resume: ids[2],
        detach: true,
        prompt: 'продолжи после освобождения слота',
      });
      expect(resumed.status, resumed.text).toBe(200);
      expect(srv.app.pty.isLive(ids[2])).toBe(true);
      expect(srv.app.subagents.activeCount(parentId)).toBe(2);

      // Finish ids[7] so 1 slot is free again, then waking asleep ids[0] via sendToChild succeeds
      await finishChild(ids[7], 'итог 7');
      const woken = await srv.app.subagents.sendToChild(parentId, ids[0], 'продолжи после сна');
      expect(woken.outcome).toBe('continued');
      expect(srv.app.subagents.activeCount(parentId)).toBe(2);
    } finally {
      ws.close();
      fs.rmSync(srv.app.settingsFile, { force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-424: late onPtyPid / metadata publish never resurrects a finished or stopped subagent, while real waiting->running follow-up still resumes', async () => {
    const parentId = await openParent();
    const agyDriver = srv.app.agents.get('antigravity')!;
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    const spawnSpy = vi.spyOn(agyDriver, 'spawn').mockImplementation(async (app, r, info) => {
      info.agent = 'antigravity';
      info.state = 'running';
      app.sessions.register(info, r);
      app.pty.spawn({ id: info.session_id, file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: info.cwd, env: process.env, cols: 80, rows: 24 });
      return true;
    });

    try {
      // 1) Finished child whose info.state is still `running`: late `pid` event + `pty.kill` must preserve `done` and `result`
      const startRes = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        detach: true,
        prompt: 'задача 1',
      });
      expect(startRes.status, startRes.text).toBe(201);
      const childId = startRes.body.session_id;

      srv.app.subagents.onAgyTurnEnded(childId, { status: 'completed', answer: 'итоговый ответ Б' });
      expect(srv.app.subagents.status(childId)).toMatchObject({ status: 'done', result: 'итоговый ответ Б' });

      // Simulate async ConPTY PID resolution arriving right after turn end (before kill)
      srv.app.pty.emit('pid', childId, 987654);
      expect(srv.app.subagents.status(childId)).toMatchObject({ status: 'done', result: 'итоговый ответ Б' });

      // Kill PTY and also simulate a late PID event arriving while killOnPid is pending
      srv.app.pty.kill(childId);
      srv.app.pty.emit('pid', childId, 987655);
      await vi.waitFor(() => expect(srv.app.pty.isLive(childId)).toBe(false), { timeout: 5000 });
      expect(srv.app.subagents.status(childId)).toMatchObject({ status: 'done', result: 'итоговый ответ Б' });
      expect(srv.app.subagents.status(childId).error).toBeUndefined();

      // 2) Real waiting -> running state transition on a live finished child STILL resumes a new turn
      const startRes2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        detach: true,
        prompt: 'задача 2',
      });
      expect(startRes2.status, startRes2.text).toBe(201);
      const childId2 = startRes2.body.session_id;
      const info2 = srv.app.sessions.get(childId2)!;
      info2.state = 'waiting';
      srv.app.publish(info2);
      srv.app.subagents.onAgyTurnEnded(childId2, { status: 'completed', answer: 'ответ 2' });
      expect(srv.app.subagents.status(childId2)).toMatchObject({ status: 'done', result: 'ответ 2' });

      info2.state = 'running';
      srv.app.publish(info2);
      expect(srv.app.subagents.status(childId2).status).toBe('running');

      // 3) Interrupted/stopped child must NOT be resurrected by a stale `running` publish before PTY exits
      srv.app.subagents.onInterrupted(childId2);
      expect(srv.app.subagents.status(childId2).status).toBe('interrupted');
      info2.state = 'running';
      srv.app.publish(info2);
      expect(srv.app.subagents.status(childId2).status).toBe('interrupted');

      // Re-open childId2 via real waiting->running, then stopChild (which removes the run and kills PTY)
      info2.state = 'waiting';
      srv.app.publish(info2);
      info2.state = 'running';
      srv.app.publish(info2);
      expect(srv.app.subagents.status(childId2).status).toBe('running');
      srv.app.subagents.stopChild(parentId, childId2, 'больше не нужно');
      info2.state = 'running';
      srv.app.publish(info2);
      expect(srv.app.subagents.statusOrPersisted(childId2, parentId).status).toBe('stopped');
      await vi.waitFor(() => expect(srv.app.pty.isLive(childId2)).toBe(false), { timeout: 5000 });
    } finally {
      spawnSpy.mockRestore();
      availSpy.mockRestore();
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);
});
