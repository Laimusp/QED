/**
 * End-to-end tests for agent-requested self-closing of regular board chats (T-335):
 * - HTTP route `POST /api/sessions/:id/close`, built-in MCP tool `close_chat`, and CLI `qed close-chat`;
 * - Project-bound chats and loose chats (`~/.qed/chats`);
 * - All three harnesses: Claude Code (`/exit\r` + grace fallback `pty.kill`), Codex (`prepareClose` + `pty.kill`), Antigravity (`prepareClose` + `pty.kill`);
 * - Deferred closing after turn completes without affecting newly opened task sessions;
 * - Guardrails (task sessions, child subagents, running subagents, unowned, ended, missing, device/pc-only, `tools/list` filtering);
 * - Cancellations (user chat message, Esc, `user-prompt-submit`, `stop-failure`, `stop` while running, `/clear`, held ask answered).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  END_REASON_CHAT_CLOSED,
  QED_MCP_TOOLS,
  ROUTES,
  type CloseChatResponse,
  type CreateSessionResponse,
  type ErrorResponse,
  type SessionInfo,
} from '../shared/api.js';
import { CHAT_TOOL_LABEL, endReasonLabel } from '../shared/labels.js';
import { claimsDone } from '../shared/schema.js';
import { looseChatsRoot, readSession } from '../shared/store.js';
import { ValidationFailure } from '../cli.js';
import type { AgyDriver } from './agy/driver.js';
import { closeChat } from './client.js';
import type { CodexDriver } from './codex/driver.js';
import { createRequestHandler } from './http.js';
import type { PtyManager } from './pty.js';
import { startServer, type RunningServer } from './serve.js';
import { fakeRunner } from './server-testkit.js';
import { SessionRegistry } from './state.js';
import {
  FAKE_CLAUDE,
  FakeJournal,
  FakePty,
  api,
  askBody,
  makeRepo,
  postAsk,
  sleep,
  waitFor,
} from './chat-testkit.js';

async function mcpPost(base: string, session: string | null, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = session === null ? `${base}${ROUTES.mcp}` : `${base}${ROUTES.mcp}?session=${encodeURIComponent(session)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('Agent self-closing of regular chats (T-335)', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let port: number;
  let pty: FakePty;
  const journals: FakeJournal[] = [];
  const logs: string[] = [];
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    root = makeRepo('qed-chat-close-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chat-close-home-'));
    process.env.QED_HOME = home;
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_EXIT_DELAY_MS = '60';
    process.env.QED_CHAT_EXIT_GRACE_MS = '120';
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: fakeRunner(),
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      log: (l) => void logs.push(l),
      watch: false,
      idleSleep: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.push(j);
        return j;
      },
      imageDir: path.join(home, 'images'),
    });
    base = srv.url;
    port = srv.port;
  });

  afterEach(() => {
    pty.onWrite = null;
    pty.holdKills = false;
    pty.writes.length = 0;
    logs.length = 0;
    delete process.env.QED_SESSION;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.QED_TASK;
    delete process.env.QED_SUBAGENT;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await srv.close();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function openChat(opts: { loose?: boolean; state?: 'running' | 'waiting' } = {}): Promise<string> {
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', {
      task: null,
      ...(opts.loose ? { loose: true } : {}),
      cols: 120,
      rows: 30,
    });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const cwd = opts.loose ? looseChatsRoot(home) : root;
    const state = opts.state ?? 'running';
    await api(base, 'POST', '/hook', {
      event: state === 'running' ? 'user-prompt-submit' : 'stop',
      session_id: id,
      task: null,
      cwd,
      payload: state === 'running' ? { prompt: 'сделай и закрой чат' } : {},
      state,
    });
    expect(srv.app.sessions.get(id)?.state).toBe(state);
    return id;
  }

  function registerDrivenChat(agent: 'codex' | 'antigravity', id: string): SessionInfo {
    const now = new Date().toISOString();
    const info: SessionInfo = {
      session_id: id,
      task: null,
      chat: true,
      agent,
      cwd: root,
      cols: 120,
      rows: 30,
      state: 'running',
      started: now,
      updated: now,
    };
    pty.spawn({ id, command: 'fake-host', args: [], cwd: root, cols: 120, rows: 30 });
    srv.app.sessions.register(info, root);
    return info;
  }

  it('closes a project Claude Code chat gracefully after its turn ends, keeps opened task session alive, and never marks non-zero exit as crashed', async () => {
    const chatId = await openChat({ state: 'running' });

    // Agent opens a task session from the chat (e.g. `qed open T-001 --now`)
    const taskRes = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-001', now: true, cols: 120, rows: 30 });
    expect(taskRes.status, taskRes.text).toBe(201);
    const taskSid = taskRes.body.session.session_id;

    // Agent requests chat close during its running turn (idempotent on repeat)
    const r1 = await api<CloseChatResponse>(base, 'POST', `/api/sessions/${chatId}/close`, {});
    expect(r1.status, r1.text).toBe(200);
    expect(r1.body).toEqual({ ok: true, session_id: chatId, scheduled: true });
    const r2 = await api<CloseChatResponse>(base, 'POST', `/api/sessions/${chatId}/close`, {});
    expect(r2.status).toBe(200);

    // Must NOT close while still running
    await sleep(140);
    expect(pty.isLive(chatId)).toBe(true);
    expect(pty.writes.some((w) => w.id === chatId && w.data === '/exit\r')).toBe(false);

    // Simulate Claude Code exiting with non-zero code upon `/exit\r` (Windows ConPTY quirk)
    pty.onWrite = (wid, data) => {
      if (wid === chatId && data === '/exit\r') setImmediate(() => pty.exit(chatId, 1));
    };

    // Turn finishes → Stop hook transitions chat to waiting → settle delay → `/exit\r`
    await api(base, 'POST', '/hook', {
      event: 'stop',
      session_id: chatId,
      task: null,
      cwd: root,
      payload: { last_assistant_message: 'Завёл и запустил задачу.' },
      state: 'waiting',
    });

    await waitFor(() => !pty.isLive(chatId), 2_000, 'claude chat /exit');
    expect(pty.writes.some((w) => w.id === chatId && w.data === '/exit\r')).toBe(true);
    expect(pty.has(chatId)).toBe(false);

    const closed = srv.app.sessions.get(chatId)!;
    expect(closed.state).toBe('ended');
    expect(closed.end_reason).toBe(END_REASON_CHAT_CLOSED);
    expect(endReasonLabel(closed.end_reason)).toBe('чат закрыт агентом');
    expect(CHAT_TOOL_LABEL.mcp__qed__close_chat).toBe('Закрытие чата');

    const onDisk = readSession(root, chatId);
    expect(onDisk?.state).toBe('ended');
    expect(onDisk?.end_reason).toBe(END_REASON_CHAT_CLOSED);

    // Newly opened task session MUST remain completely untouched and live
    expect(pty.isLive(taskSid)).toBe(true);
    expect(srv.app.sessions.get(taskSid)?.state).not.toBe('ended');

    await api(base, 'DELETE', `/api/sessions/${taskSid}`);
  });

  it('force-kills Claude Code chat via grace timer if /exit is ignored, keeping END_REASON_CHAT_CLOSED', async () => {
    const chatId = await openChat({ state: 'waiting' });
    // PTY ignores `/exit\r` (no pty.onWrite exit)
    const r = await api<CloseChatResponse>(base, 'POST', `/api/sessions/${chatId}/close`, {});
    expect(r.status).toBe(200);

    await waitFor(() => pty.writes.some((w) => w.id === chatId && w.data === '/exit\r'), 2_000, '/exit written');
    await waitFor(() => !pty.isLive(chatId), 2_000, 'grace kill');

    const closed = srv.app.sessions.get(chatId)!;
    expect(closed.state).toBe('ended');
    expect(closed.end_reason).toBe(END_REASON_CHAT_CLOSED);
  });

  it('closes a loose chat (without project) via MCP close_chat tool cleanly', async () => {
    const looseId = await openChat({ loose: true, state: 'running' });
    pty.onWrite = (wid, data) => {
      if (wid === looseId && data === '/exit\r') setImmediate(() => pty.exit(looseId, 0));
    };

    const call = await mcpPost(base, looseId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'close_chat', arguments: {} },
    });
    expect(call.status).toBe(200);
    const result = call.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('Закрытие этого чата запланировано');
    expect(claimsDone(result.content[0]?.text ?? '')).toBe(false);

    await api(base, 'POST', '/hook', {
      event: 'stop',
      session_id: looseId,
      task: null,
      cwd: looseChatsRoot(home),
      payload: { last_assistant_message: 'Готовый итог без маркеров — всё запущено.' },
      state: 'waiting',
    });

    await waitFor(() => !pty.isLive(looseId), 2_000, 'loose chat closed');
    const closed = srv.app.sessions.get(looseId)!;
    expect(closed.loose).toBe(true);
    expect(closed.state).toBe('ended');
    expect(closed.end_reason).toBe(END_REASON_CHAT_CLOSED);
    expect(readSession(looseChatsRoot(home), looseId)?.end_reason).toBe(END_REASON_CHAT_CLOSED);
  });

  it.each(['codex', 'antigravity'] as const)('closes a %s driven chat via driver.prepareClose + pty.kill without /exit or crash and preserves END_REASON_CHAT_CLOSED on disk after driver.ended', async (agent) => {
    const sid = `11111111-2222-4333-8444-5555555555${agent === 'codex' ? '01' : '02'}`;
    registerDrivenChat(agent, sid);
    const driver = srv.app.agents.get(agent)!;
    // Register a real driver session so App.onPtyExit invokes driver.ended(sid) (T-375 regression)
    const driverSession =
      agent === 'codex'
        ? (driver as CodexDriver).sessions.create(sid, 0)
        : (driver as AgyDriver).sessions.create(sid, 0, { token: 'a'.repeat(64) });
    expect(driver.has(sid)).toBe(true);
    let busy = true;
    vi.spyOn(driver, 'busy').mockImplementation((id) => (id === sid ? busy : false));
    const prepareSpy = vi.spyOn(driver, 'prepareClose');
    const endedSpy = vi.spyOn(driver, 'ended');
    const sessionHookSpy = vi.spyOn(driverSession, 'hook');

    const call = await mcpPost(base, sid, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'close_chat', arguments: {} },
    });
    expect(call.status).toBe(200);
    expect((call.json.result as { isError?: boolean }).isError).toBeUndefined();

    // Still busy → must wait even if state is temporarily waiting
    await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: null, cwd: root, payload: {}, state: 'waiting' });
    await sleep(140);
    expect(pty.isLive(sid)).toBe(true);
    expect(prepareSpy).not.toHaveBeenCalled();

    // Driver becomes idle and state updates → closes via prepareClose + pty.kill
    busy = false;
    await api(base, 'POST', '/hook', { event: 'stop', session_id: sid, task: null, cwd: root, payload: {}, state: 'waiting' });
    await waitFor(() => !pty.isLive(sid), 2_000, `${agent} chat close`);

    expect(prepareSpy).toHaveBeenCalledWith(sid);
    expect(endedSpy).toHaveBeenCalledWith(sid);
    expect(driver.has(sid)).toBe(false);
    expect(sessionHookSpy).not.toHaveBeenCalledWith('session-end', expect.anything());
    expect(pty.writes.some((w) => w.id === sid && w.data === '/exit\r')).toBe(false);
    const closed = srv.app.sessions.get(sid)!;
    expect(closed.state).toBe('ended');
    expect(closed.end_reason).toBe(END_REASON_CHAT_CLOSED);

    // Wait briefly to make sure no async hook overwrites the disk file, then verify restart reload
    await sleep(80);
    const onDisk = readSession(root, sid);
    expect(onDisk).toMatchObject({ state: 'ended', end_reason: END_REASON_CHAT_CLOSED, agent });
    const fresh = new SessionRegistry();
    fresh.setRoot(root);
    fresh.applyFile(onDisk!, root, { restart: true });
    expect(fresh.get(sid)).toMatchObject({ state: 'ended', end_reason: END_REASON_CHAT_CLOSED, agent });
  });

  it('CLI closeChat (`qed close-chat`) schedules close and enforces env guardrails', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    // Missing QED_SESSION → ValidationFailure
    await expect(closeChat({ port })).rejects.toBeInstanceOf(ValidationFailure);

    // Subagent env → ValidationFailure
    process.env.QED_SUBAGENT = '1';
    process.env.QED_SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await expect(closeChat({ port })).rejects.toBeInstanceOf(ValidationFailure);
    delete process.env.QED_SUBAGENT;

    // Task session env → ValidationFailure
    process.env.QED_TASK = 'T-001';
    await expect(closeChat({ port })).rejects.toBeInstanceOf(ValidationFailure);
    delete process.env.QED_TASK;

    // Real regular chat → succeeds both in text and JSON mode
    const chatId = await openChat({ state: 'running' });
    pty.onWrite = (wid, data) => {
      if (wid === chatId && data === '/exit\r') setImmediate(() => pty.exit(chatId, 0));
    };
    process.env.QED_SESSION = chatId;
    const res = await closeChat({ port, json: true });
    expect(res).toEqual({ ok: true, session_id: chatId, scheduled: true });

    logSpy.mockClear();
    await closeChat({ port });
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('чат закроется');
    expect(claimsDone(printed)).toBe(false);

    await api(base, 'POST', '/hook', { event: 'stop', session_id: chatId, task: null, cwd: root, payload: {}, state: 'waiting' });
    await waitFor(() => !pty.isLive(chatId), 2_000, 'cli close-chat exit');
    expect(srv.app.sessions.get(chatId)?.end_reason).toBe(END_REASON_CHAT_CLOSED);
  });

  it('enforces guardrails (task, child subagent, running child, unowned, ended, 404, device pc-only) and filters tools/list', async () => {
    const chatId = await openChat({ state: 'running' });
    const taskRes = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-001', now: true, cols: 120, rows: 30 });
    const taskSid = taskRes.body.session.session_id;

    // 1. tools/list shows close_chat for regular chat, hides it for task session and child subagent
    const chatList = await mcpPost(base, chatId, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const chatTools = ((chatList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(chatTools).toEqual([...QED_MCP_TOOLS]);

    const taskList = await mcpPost(base, taskSid, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const taskTools = ((taskList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(taskTools).not.toContain('close_chat');

    // 2. Task session cannot be closed via close_chat or POST /close
    const taskCloseHttp = await api<ErrorResponse>(base, 'POST', `/api/sessions/${taskSid}/close`, {});
    expect(taskCloseHttp.status).toBe(409);
    expect(taskCloseHttp.body.error).toContain('сессия задачи');
    expect(claimsDone(taskCloseHttp.body.error)).toBe(false);

    const taskCloseMcp = await mcpPost(base, taskSid, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'close_chat', arguments: {} },
    });
    expect((taskCloseMcp.json.result as { isError?: boolean }).isError).toBe(true);

    // 3. Running child subagent blocks closing its parent chat, AND child itself cannot call close_chat
    const childId = '22222222-3333-4444-8555-666666666666';
    pty.spawn({ id: childId, command: 'fake', args: [], cwd: root, cols: 80, rows: 24 });
    srv.app.sessions.register(
      {
        session_id: childId,
        task: null,
        parent_session: chatId,
        cwd: root,
        cols: 80,
        rows: 24,
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
      },
      root,
    );

    const childList = await mcpPost(base, childId, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(((childList.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)).not.toContain('close_chat');

    const childClose = await api<ErrorResponse>(base, 'POST', `/api/sessions/${childId}/close`, {});
    expect(childClose.status).toBe(409);
    expect(childClose.body.error).toContain('дочерний субагент');

    const parentWithChild = await api<ErrorResponse>(base, 'POST', `/api/sessions/${chatId}/close`, {});
    expect(parentWithChild.status).toBe(409);
    expect(parentWithChild.body.error).toContain('субагенты');

    await api(base, 'DELETE', `/api/sessions/${childId}`);

    // 4. Unowned session (hook-only) → 409
    const unownedId = '33333333-4444-4555-8666-777777777777';
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: unownedId, task: null, cwd: root, payload: {}, state: 'waiting' });
    const unownedClose = await api<ErrorResponse>(base, 'POST', `/api/sessions/${unownedId}/close`, {});
    expect(unownedClose.status).toBe(409);
    expect(unownedClose.body.error).toContain('открыт не доской');

    // 5. Missing session → 404
    const missing = await api<ErrorResponse>(base, 'POST', '/api/sessions/99999999-9999-4999-8999-999999999999/close', {});
    expect(missing.status).toBe(404);

    // 6. Device listener (pc-only) → 403
    const devSrv = http.createServer(
      createRequestHandler(srv.app, {
        staticDir: null,
        log: () => undefined,
        remote: {
          origin: 'https://board.example.test',
          hostAllowed: () => true,
          authenticate: () => ({ id: 'dev-1', name: 'Phone', kind: 'phone', seen: new Date().toISOString() }),
        } as never,
      }),
    );
    await new Promise<void>((r) => devSrv.listen(0, '127.0.0.1', () => r()));
    const devPort = (devSrv.address() as { port: number }).port;
    try {
      const devStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: devPort,
            path: `/api/sessions/${chatId}/close`,
            method: 'POST',
            headers: {
              Host: 'board.example.test',
              Origin: 'https://board.example.test',
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
      expect(devStatus).toBe(403);
    } finally {
      await new Promise<void>((r) => devSrv.close(() => r()));
    }

    // 7. Already-ended session → 409
    pty.exit(chatId, 0);
    await waitFor(() => !pty.isLive(chatId), 2_000, 'chat exited');
    const endedClose = await api<ErrorResponse>(base, 'POST', `/api/sessions/${chatId}/close`, {});
    expect(endedClose.status).toBe(409);

    await api(base, 'DELETE', `/api/sessions/${taskSid}`);
  });

  it('cancels pending close on user message, Esc, stop-failure, stop while running, /clear, and held ask answered', async () => {
    // A. User sends a new chat message while pending close
    const c1 = await openChat({ state: 'running' });
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    await api(base, 'POST', '/hook', {
      event: 'user-prompt-submit',
      session_id: c1,
      task: null,
      cwd: root,
      payload: { prompt: 'погоди, ещё один вопрос' },
      state: 'running',
    });
    await api(base, 'POST', '/hook', { event: 'stop', session_id: c1, task: null, cwd: root, payload: {}, state: 'waiting' });
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    // B. stop-failure cancels pending close
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    await api(base, 'POST', '/hook', {
      event: 'stop-failure',
      session_id: c1,
      task: null,
      cwd: root,
      payload: { error: 'api_error' },
      state: 'waiting',
    });
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    // C. stop hook keeping state='running' cancels pending close
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: c1, task: null, cwd: root, payload: { prompt: 'x' }, state: 'running' });
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    await api(base, 'POST', '/hook', { event: 'stop', session_id: c1, task: null, cwd: root, payload: {}, state: 'running' });
    await api(base, 'POST', '/hook', { event: 'stop', session_id: c1, task: null, cwd: root, payload: {}, state: 'waiting' });
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    // D. /clear (`session-start` source='clear') cancels pending close
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: c1, task: null, cwd: root, payload: { prompt: 'y' }, state: 'running' });
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: c1, task: null, cwd: root, payload: { source: 'clear' }, state: 'waiting' });
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    // E. Esc via sendChat cancels pending close
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: c1, task: null, cwd: root, payload: { prompt: 'z' }, state: 'running' });
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    // Esc key on waiting/running cancels pending close immediately
    await api(base, 'POST', '/hook', { event: 'stop', session_id: c1, task: null, cwd: root, payload: {}, state: 'waiting' });
    const esc = await api(base, 'POST', `/api/sessions/${c1}/chat`, { key: 'esc' });
    expect(esc.status).toBe(204);
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    // F. Held AskUserQuestion prevents closing while open and user answering cancels close
    const held = postAsk(base, c1, askBody(c1, 'AskUserQuestion', 'tool-ask-close'));
    await waitFor(() => srv.app.chat.asks.ofSession(c1).length > 0, 2_000, 'held ask');
    expect((await api(base, 'POST', `/api/sessions/${c1}/close`, {})).status).toBe(200);
    await sleep(140);
    expect(pty.isLive(c1)).toBe(true);
    const askId = srv.app.chat.asks.ofSession(c1)[0]!.id;
    expect((await api(base, 'POST', `/api/sessions/${c1}/answer`, { ask: askId, answers: { 'Какой цвет?': 'синий' } })).status).toBe(204);
    await held;
    await api(base, 'POST', '/hook', { event: 'stop', session_id: c1, task: null, cwd: root, payload: {}, state: 'waiting' });
    await sleep(160);
    expect(pty.isLive(c1)).toBe(true);
    expect(pty.writes.some((w) => w.id === c1 && w.data === '/exit\r')).toBe(false);

    await api(base, 'DELETE', `/api/sessions/${c1}`);
  });
});
