/**
 * Integration & unit tests for the built-in stateless Streamable HTTP MCP bridge (`/mcp?session=<id>`, T-307):
 * JSON-RPC protocol, SSE streaming + progress heartbeats, security checks (loopback/Origin/Host/pc-only/OAuth 404),
 * `list_agents`, `call_agent`, `start_agent`, `wait_agent`, direct `tool_use_id` plaque binding (Claude Code & Codex),
 * Antigravity unbound tool fallback, resume multi-binding, `prompt_file`, T-306 disconnect safety, and CLI `qed agent` coexistence.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CHAT_SESSION_HEADER,
  QED_MCP_SERVER_NAME,
  QED_MCP_TOOLS,
  ROUTES,
  qedMcpUrl,
  type CreateSessionResponse,
  type CreateTaskResponse,
  type SubagentStartResponse,
  type SubagentWaitResponse,
} from '../../shared/api.js';
import { claimsDone } from '../../shared/schema.js';
import { AgyModelsService, parseAgyModelList } from '../agy/models.js';
import { dropHostFiles, writeHostSpec } from '../agy/launch.js';
import { AGY_QED_MCP_TIMEOUT_SEC, prepareServerProfile } from '../agy/profile.js';
import { createRequestHandler } from '../http.js';
import { ModelsService, parseModels } from '../models.js';
import { startServer, type RunningServer } from '../serve.js';
import { FAKE_CLAUDE, FIXTURES, api, fakePicker, fakeRunner, makeRepo, type Fake } from '../server-testkit.js';
import { ABORT_CANCEL_GRACE_MS } from '../subagent.js';
import { QED_MCP_TOOL_DEFS, QedMcpBridge, extractMcpToolUseId } from './server.js';

const AGY_LIST = parseAgyModelList(fs.readFileSync(path.join(FIXTURES, 'helpers', 'agy-models-1.5.14.txt'), 'utf8'));
const FAKE_AGY_ACP = path.join(FIXTURES, 'helpers', 'fake-agy-acp.mjs');

interface RpcRes {
  status: number;
  contentType: string;
  text: string;
  json: unknown;
}

async function mcpPost(
  base: string,
  session: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<RpcRes> {
  const url = session === null ? `${base}${ROUTES.mcp}` : `${base}${ROUTES.mcp}?session=${encodeURIComponent(session)}`;
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: raw,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', text, json };
}

function parseSseMessages(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim());
    if (!dataLines.length) continue;
    try {
      out.push(JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
    } catch {
      /* ignore non-JSON */
    }
  }
  return out;
}

describe('built-in HTTP MCP bridge (/mcp, T-307)', () => {
  let root: string;
  let srv: RunningServer;
  let base: string;
  let fake: Fake;
  const savedEnv = { ...process.env };
  const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_AGY_ACP_BIN', 'QED_FAKE_SLEEP_MS', 'QED_FAKE_LOG'];

  beforeAll(async () => {
    root = makeRepo('qed-mcp-');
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
    await srv.close();
  });

  async function openParent(): Promise<string> {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const task = await api<CreateTaskResponse>(base, 'POST', ROUTES.tasks, { text: 'Родитель MCP', noAi: true });
    expect(task.status, task.text).toBe(200);
    const opened = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: task.body.task.id });
    expect(opened.status, opened.text).toBe(201);
    return opened.body.session.session_id;
  }

  it('a stale bridge URL cannot list tools or launch another agent from a read-only conversation', async () => {
    const parent = await openParent();
    try {
      const child = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parent, agent: 'claude', mode: 'plan', prompt: 'проверь',
      });
      expect(child.status, child.text).toBe(201);
      const sid = child.body.session_id;
      const list = await mcpPost(base, sid, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(list.json).toMatchObject({ result: { tools: [] } });
      const invoke = await mcpPost(base, sid, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'start_agent', arguments: { agent: 'claude', prompt: 'пиши', mode: 'default' } },
      });
      expect(invoke.json).toMatchObject({ result: { isError: true } });
      expect(invoke.text).toContain('В режиме чтения');
      expect(srv.app.sessions.childrenOf(sid)).toHaveLength(0);
    } finally { await api(base, 'DELETE', `${ROUTES.sessions}/${parent}`); }
  });

  it('protocol, tool definitions, batching, OAuth 404, and loopback/Origin/Host/pc-only guards', async () => {
    // Helper coverage
    expect(qedMcpUrl(4242, 'abc')).toBe('http://127.0.0.1:4242/mcp?session=abc');
    expect(extractMcpToolUseId({ _meta: { 'claudecode/toolUseId': 'toolu_cc1' } })).toBe('toolu_cc1');
    expect(extractMcpToolUseId({ _meta: { callId: 'exec-cx1' } })).toBe('exec-cx1');
    expect(extractMcpToolUseId({ _meta: { progressToken: 'p1' } })).toBeUndefined();

    // Tool descriptions never trip Stop hook's DONE_MARKER_RE
    for (const def of QED_MCP_TOOL_DEFS) {
      expect(claimsDone(def.description), def.name).toBe(false);
    }

    // initialize + protocolVersion echo
    const init = await mcpPost(base, 'any', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    expect(init.status).toBe(200);
    expect(init.json).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: QED_MCP_SERVER_NAME },
      },
    });
    expect(claimsDone((init.json as { result: { instructions: string } }).result.instructions)).toBe(false);

    // notifications/initialized → 202 Accepted
    const notif = await mcpPost(base, 'any', { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notif.status).toBe(202);
    expect(notif.text).toBe('');

    // tools/list, resources/list, prompts/list, unknown method (`server/discover` used by Codex)
    const list = await mcpPost(base, 'any', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(((list.json as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name)).toEqual([...QED_MCP_TOOLS]);

    const batch = await mcpPost(base, 'any', [
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', id: 'b', method: 'resources/list' },
      { jsonrpc: '2.0', id: 'c', method: 'prompts/list' },
      { jsonrpc: '2.0', id: 'd', method: 'server/discover' },
    ]);
    expect(batch.status).toBe(200);
    expect(batch.json).toEqual([
      { jsonrpc: '2.0', id: 'a', result: {} },
      { jsonrpc: '2.0', id: 'b', result: { resources: [] } },
      { jsonrpc: '2.0', id: 'c', result: { prompts: [] } },
      { jsonrpc: '2.0', id: 'd', error: { code: -32601, message: 'Method not found: server/discover' } },
    ]);

    // Invalid JSON → -32700, empty batch → -32600
    const badJson = await mcpPost(base, 'any', '{broken');
    expect(badJson.status).toBe(400);
    expect(badJson.json).toMatchObject({ error: { code: -32700 } });
    const emptyBatch = await mcpPost(base, 'any', []);
    expect(emptyBatch.status).toBe(400);
    expect(emptyBatch.json).toMatchObject({ error: { code: -32600 } });

    // GET /mcp → 405, DELETE /mcp → 200
    const getRes = await fetch(`${base}${ROUTES.mcp}`);
    expect(getRes.status).toBe(405);
    const delRes = await fetch(`${base}${ROUTES.mcp}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    // OAuth well-known discovery probes return 404 JSON (not SPA index.html)
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration']) {
      const r = await fetch(`${base}${p}`);
      expect(r.status, p).toBe(404);
      expect(r.headers.get('content-type')).toContain('application/json');
    }

    // Foreign Origin rejected (403)
    const badOrigin = await mcpPost(base, 'any', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' });
    expect(badOrigin.status).toBe(403);

    // Foreign Host rejected (421) via raw http.request
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port: srv.port, path: ROUTES.mcp, method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    });
    expect(badHostStatus).toBe(421);

    // Remote device listener rejects /mcp with 403 pc-only
    const remoteSrv = http.createServer(
      createRequestHandler(srv.app, {
        staticDir: null,
        log: () => undefined,
        remote: { domain: 'board.example.test', isPaired: () => true, claim: () => null, pairStatus: () => ({ state: 'none' }) } as never,
      }),
    );
    await new Promise<void>((r) => remoteSrv.listen(0, '127.0.0.1', () => r()));
    try {
      const rPort = (remoteSrv.address() as { port: number }).port;
      const rStatus = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: rPort, path: ROUTES.mcp, method: 'POST', headers: { Host: 'board.example.test', 'Content-Type': 'application/json' } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      });
      expect(rStatus.status).toBe(403);
      expect(rStatus.body).toContain('pc-only');
    } finally {
      await new Promise<void>((r) => remoteSrv.close(() => r()));
    }
  });

  it('list_agents returns roles and models across environments, filters by agent, and rejects unknown agent', async () => {
    const all = await mcpPost(base, 'any', {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'list_agents', arguments: {} },
    });
    expect(all.status).toBe(200);
    const allRes = (all.json as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
    expect(allRes.isError).toBeUndefined();
    expect(allRes.content[0].text).toContain('Модели Antigravity');
    expect(allRes.content[0].text).toContain('gemini-4-neon');

    const onlyAgy = await mcpPost(base, 'any', {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'list_agents', arguments: { agent: 'antigravity' } },
    });
    const agyText = (onlyAgy.json as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    expect(agyText).toContain('gemini-4-neon');
    expect(agyText).not.toContain('Модели Claude Code по подписке');

    const bad = await mcpPost(base, 'any', {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'list_agents', arguments: { agent: 'unknown' } },
    });
    expect((bad.json as { result: { isError?: boolean } }).result.isError).toBe(true);
  });

  it('call_agent streams SSE with progress, binds exact Claude/Codex tool_use_id, supports prompt_file and resume multi-binding', async () => {
    process.env.QED_AGY_ACP_BIN = FAKE_AGY_ACP;
    const parentId = await openParent();
    const promptPath = path.join(root, 'mcp-brief.txt');
    fs.writeFileSync(promptPath, '\uFEFFпроверь из файла', 'utf8');
    try {
      // 1) Claude Code style SSE call_agent with _meta["claudecode/toolUseId"] and progressToken
      const sseRes = await fetch(`${base}${ROUTES.mcp}?session=${parentId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: {
            name: 'call_agent',
            arguments: { agent: 'antigravity', desc: 'Разбор по файлу', prompt_file: 'mcp-brief.txt' },
            _meta: { 'claudecode/toolUseId': 'toolu_mcp_claude_1', progressToken: 'pt-20' },
          },
        }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const rawSse = await sseRes.text();
      expect(rawSse).toContain(': connected');
      const msgs = parseSseMessages(rawSse);
      expect(msgs.some((m) => m.method === 'notifications/progress')).toBe(true);
      const finalMsg = msgs.find((m) => m.id === 20) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(finalMsg).toBeDefined();
      expect(finalMsg.result.isError, finalMsg.result.content[0].text).toBeUndefined();
      const text1 = finalMsg.result.content[0].text;
      expect(text1).toContain('ok: проверь из файла');
      const childId = /session_id=([0-9a-f-]{36})/i.exec(text1)?.[1];
      expect(childId).toBeTruthy();

      // Exact tool_use_id bound directly into parent ChatHub AND persisted in SubagentStore
      const snap1 = srv.app.chat.snapshot(parentId)!;
      expect(snap1.agents).toContainEqual(
        expect.objectContaining({ id: childId, session_id: childId, tool_use: 'toolu_mcp_claude_1', state: 'done', description: 'Разбор по файлу' }),
      );

      // 2) Resume the SAME child with a second Codex-style callId (`_meta.callId`) → both tool_uses persisted
      const res2 = await mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'call_agent',
          arguments: { agent: 'antigravity', resume: childId, prompt: 'второй вопрос' },
          _meta: { callId: 'exec-codex-resume-2' },
        },
      });
      expect(res2.status).toBe(200);
      const text2 = (res2.json as { result: { content: Array<{ text: string }> } }).result.content[0].text;
      expect(text2).toContain('ok: второй вопрос');
      expect(srv.app.chat.snapshot(parentId)!.agents.find((a) => a.id === childId)?.tool_use).toBe('exec-codex-resume-2');
      const persisted = srv.app.subagents.store.getChild(childId!);
      expect(persisted?.tool_uses).toEqual(expect.arrayContaining(['toolu_mcp_claude_1', 'exec-codex-resume-2']));

      // 3) Invalid prompt combinations rejected cleanly with isError: true
      const both = await mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'call_agent', arguments: { prompt: 'x', prompt_file: 'mcp-brief.txt' } },
      });
      expect((both.json as { result: { isError?: boolean } }).result.isError).toBe(true);
    } finally {
      fs.rmSync(promptPath, { force: true });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('start_agent + wait_agent (non_blocking, blocking, cross-parent guard, persisted after RAM clear) and CLI /subagent coexistence', async () => {
    const parent1 = await openParent();
    const parent2 = await openParent();
    try {
      // Async launch via start_agent with exact tool_use_id
      const started = await mcpPost(base, parent1, {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'start_agent',
          arguments: { agent: 'claude', desc: 'Фоновый MCP агент', prompt: 'посчитай файлы' },
          _meta: { 'claudecode/toolUseId': 'toolu_async_1' },
        },
      });
      expect(started.status).toBe(200);
      const startText = (started.json as { result: { content: Array<{ text: string }>; isError?: boolean } }).result.content[0].text;
      expect(startText).toContain('Субагент запущен в фоне');
      const childId = /session_id:\s*([0-9a-f-]{36})/i.exec(startText)?.[1]!;
      expect(childId).toBeTruthy();
      expect(srv.app.chat.snapshot(parent1)!.agents).toContainEqual(
        expect.objectContaining({ id: childId, tool_use: 'toolu_async_1', state: 'running' }),
      );

      // non_blocking wait_agent returns running status immediately
      const nb = await mcpPost(base, parent1, {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, non_blocking: true } },
      });
      expect((nb.json as { result: { content: Array<{ text: string }> } }).result.content[0].text).toContain('Субагент ещё работает');

      // Cross-parent wait_agent rejected
      const foreign = await mcpPost(base, parent2, {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId } },
      });
      expect((foreign.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('другой родительской сессии') }],
      });

      // Blocking wait_agent resolves when Stop hook arrives
      const waitPromise = mcpPost(base, parent1, {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, timeout_minutes: 5 } },
      });
      await new Promise((r) => setTimeout(r, 40));
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Нашёл 7 модулей.', qed_subagent: true },
      });
      const waited = await waitPromise;
      expect((waited.json as { result: { content: Array<{ text: string }>; isError?: boolean } }).result).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('Нашёл 7 модулей.') }],
      });

      // CLI REST /api/sessions/subagent works side-by-side in the same parent session
      const cliStart = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parent1,
        agent: 'claude',
        desc: 'CLI субагент рядом',
        prompt: 'проверь cli',
      });
      expect(cliStart.status, cliStart.text).toBe(201);
      const cliId = cliStart.body.session_id;
      const cliWait = api<SubagentWaitResponse>(base, 'GET', `${ROUTES.subagents}/${cliId}/wait?timeout=5000`);
      await new Promise((r) => setTimeout(r, 40));
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: cliId,
        qed_session: cliId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'CLI работает.', qed_subagent: true },
      });
      expect((await cliWait).body).toMatchObject({ session_id: cliId, status: 'done', result: 'CLI работает.' });

      // Simulate restart / RAM clear for the finished MCP child: wait_agent still reads persisted result from SubagentStore
      srv.app.subagents.onInterrupted(childId); // no-op when done
      await api(base, 'DELETE', `${ROUTES.subagents}/${childId}`);
      expect(srv.app.subagents.hasRun(childId)).toBe(false);
      // Persisted record still belongs to parent1
      const fromDisk = await mcpPost(base, parent1, {
        jsonrpc: '2.0',
        id: 34,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId } },
      });
      expect(fromDisk.status).toBe(200);
      expect((fromDisk.json as { result: { content: Array<{ text: string }> } }).result.content[0].text).toContain(childId);
    } finally {
      if (srv.app.sessions.get(parent1)) await api(base, 'DELETE', `${ROUTES.sessions}/${parent1}`);
      if (srv.app.sessions.get(parent2)) await api(base, 'DELETE', `${ROUTES.sessions}/${parent2}`);
    }
  }, 30_000);

  it('T-306 disconnect invariant on MCP SSE call_agent: keeps started child alive, cancels only silent unstarted launch', async () => {
    const parentId = await openParent();
    srv.app.subagents.setTimings({ abortCancelGraceMs: 80 });
    try {
      // Case A: child starts working (SessionStart arrived), then client drops SSE → child MUST stay alive
      const ac1 = new AbortController();
      const req1 = fetch(`${base}${ROUTES.mcp}?session=${parentId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 40,
          method: 'tools/call',
          params: {
            name: 'call_agent',
            arguments: { agent: 'claude', desc: 'Долгая работа', prompt: 'работай' },
            _meta: { 'claudecode/toolUseId': 'toolu_keep_alive' },
          },
        }),
        signal: ac1.signal,
      }).catch(() => null);

      let startedChild = '';
      for (const until = Date.now() + 5000; Date.now() < until; await new Promise((r) => setTimeout(r, 30))) {
        const hit = srv.app.sessions.childrenOf(parentId).find((s) => s.subagent_desc === 'Долгая работа');
        if (hit) {
          startedChild = hit.session_id;
          break;
        }
      }
      expect(startedChild).toBeTruthy();

      // Mark child as started
      await api(base, 'POST', ROUTES.hook, {
        event: 'session-start',
        session_id: startedChild,
        qed_session: startedChild,
        task: null,
        cwd: root,
        state: 'running',
        payload: { source: 'startup', qed_subagent: true },
      });
      ac1.abort();
      await req1;
      await new Promise((r) => setTimeout(r, 180));
      expect(srv.app.sessions.get(startedChild)).toBeDefined();
      expect(srv.app.pty.isLive(startedChild)).toBe(true);

      // Case B: silent unstarted child (no SessionStart), client drops SSE → cancelled after grace window
      const ac2 = new AbortController();
      const req2 = fetch(`${base}${ROUTES.mcp}?session=${parentId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: 'call_agent',
            arguments: { agent: 'claude', desc: 'Немой обрыв', prompt: 'молчи' },
            _meta: { 'claudecode/toolUseId': 'toolu_unstarted_abort' },
          },
        }),
        signal: ac2.signal,
      }).catch(() => null);

      let silentChild = '';
      for (const until = Date.now() + 5000; Date.now() < until; await new Promise((r) => setTimeout(r, 30))) {
        const hit = srv.app.sessions.childrenOf(parentId).find((s) => s.subagent_desc === 'Немой обрыв');
        if (hit) {
          silentChild = hit.session_id;
          break;
        }
      }
      expect(silentChild).toBeTruthy();
      ac2.abort();
      await req2;
      for (const until = Date.now() + 3000; Date.now() < until && srv.app.sessions.get(silentChild); await new Promise((r) => setTimeout(r, 40))) {
        /* wait */
      }
      expect(srv.app.sessions.get(silentChild)).toBeUndefined();
      expect(srv.app.pty.isLive(silentChild)).toBe(false);
    } finally {
      srv.app.subagents.setTimings({ abortCancelGraceMs: ABORT_CANCEL_GRACE_MS });
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-337: wait_agent and call_agent from Antigravity return non-error progress before the 3m0s client cap and honor elevated timeoutSeconds in mcp_config.json', async () => {
    const parentId = await openParent();
    const cappedBridge = new QedMcpBridge(srv.app, { agyWaitCapMs: 120, waitSliceMs: 100 });
    const cappedSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        void cappedBridge.handle(req, res, url, Buffer.concat(chunks));
      });
    });
    await new Promise<void>((resolve) => cappedSrv.listen(0, '127.0.0.1', resolve));
    const cappedBase = `http://127.0.0.1:${(cappedSrv.address() as { port: number }).port}`;
    const savedQedHome = process.env.QED_HOME;
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-mcp-agy-'));
    try {
      // Mark parent as Antigravity (no server profile timeoutSeconds yet → hits safe cap below 3m0s)
      srv.app.sessions.get(parentId)!.agent = 'antigravity';

      // 1) start_agent + wait_agent hits the cap cleanly with non-error status, keeps child alive, then succeeds on next wait_agent
      const started = await mcpPost(cappedBase, parentId, {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'start_agent', arguments: { agent: 'claude', desc: 'Долгий для AGY', prompt: 'работай долго' } },
      });
      expect(started.status).toBe(200);
      const startText = (started.json as { result: { content: Array<{ text: string }> } }).result.content[0].text;
      const childId = /session_id:\s*([0-9a-f-]{36})/i.exec(startText)?.[1]!;
      expect(childId).toBeTruthy();

      const sliceRes = await mcpPost(cappedBase, parentId, {
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, timeout_minutes: 10 } },
      });
      expect(sliceRes.status).toBe(200);
      const sliceResult = (sliceRes.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      expect(sliceResult.isError).toBeFalsy();
      const sliceText = sliceResult.content[0].text;
      expect(sliceText).toContain('Субагент ещё работает');
      expect(sliceText).toContain(childId);
      expect(sliceText).toContain('wait_agent');
      expect(claimsDone(sliceText), sliceText).toBe(false);
      // Child is still alive and running after the capped wait slice returned
      expect(srv.app.pty.isLive(childId)).toBe(true);
      expect(srv.app.subagents.runningCount(parentId)).toBe(1);

      // Complete child and call wait_agent again → returns final answer
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Ответ после долгого ожидания.', qed_subagent: true },
      });
      const doneRes = await mcpPost(cappedBase, parentId, {
        jsonrpc: '2.0',
        id: 52,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, timeout_minutes: 10 } },
      });
      expect((doneRes.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('Ответ после долгого ожидания.') }],
      });

      // 2) Server profile with timeoutSeconds: 7200 allows wait_agent to wait past a short window without early cap
      process.env.QED_HOME = tempHome;
      const serverHome = await prepareServerProfile(parentId, srv.port, {
        cwd: root,
        env: process.env,
        ownerGemini: path.join(tempHome, 'absent'),
        qedSkills: path.join(tempHome, 'skills'),
        log: () => undefined,
      });
      const mcpCfg = JSON.parse(fs.readFileSync(path.join(serverHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')) as {
        mcpServers: Record<string, { serverUrl: string; timeoutSeconds?: number }>;
      };
      expect(mcpCfg.mcpServers[QED_MCP_SERVER_NAME]?.timeoutSeconds).toBe(AGY_QED_MCP_TIMEOUT_SEC);
      writeHostSpec(parentId, 12345, root, process.env, undefined, { serverHome });

      const started2 = await mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 53,
        method: 'tools/call',
        params: { name: 'start_agent', arguments: { agent: 'claude', desc: 'Долгий 7200с', prompt: 'работай' } },
      });
      const child2 = /session_id:\s*([0-9a-f-]{36})/i.exec(
        (started2.json as { result: { content: Array<{ text: string }> } }).result.content[0].text,
      )?.[1]!;
      expect(child2).toBeTruthy();

      const wait2 = mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 54,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: child2, timeout_minutes: 5 } },
      });
      await new Promise((r) => setTimeout(r, 150));
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: child2,
        qed_session: child2,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Дождались в одном окне.', qed_subagent: true },
      });
      const waited2 = await wait2;
      expect((waited2.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('Дождались в одном окне.') }],
      });
    } finally {
      dropHostFiles(parentId, process.env);
      if (savedQedHome === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = savedQedHome;
      fs.rmSync(tempHome, { recursive: true, force: true });
      await new Promise<void>((resolve) => cappedSrv.close(() => resolve()));
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);

  it('T-349: blocking (already started) and non_blocking wait_agent immediately surface needs_input with who/what/where, no secrets, no false done wording, and resume cleanly after approval', async () => {
    const parentId = await openParent();
    try {
      const started = await mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 60,
        method: 'tools/call',
        params: { name: 'start_agent', arguments: { agent: 'claude', mode: 'plan', desc: 'Проверка прав', prompt: 'проверь' } },
      });
      expect(started.status).toBe(200);
      const childId = /session_id:\s*([0-9a-f-]{36})/i.exec(
        (started.json as { result: { content: Array<{ text: string }> } }).result.content[0].text,
      )?.[1]!;
      expect(childId).toBeTruthy();

      // Start blocking wait_agent BEFORE PermissionRequest fires
      const blockingWait = mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 61,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, timeout_minutes: 5 } },
      });
      await new Promise((r) => setTimeout(r, 80));

      // Fire PermissionRequest with secret token in command (safe mode -> held)
      const permReq = fetch(`${base}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: childId },
        body: JSON.stringify({
          hook_event_name: 'PermissionRequest',
          session_id: childId,
          tool_name: 'Bash',
          tool_input: { command: 'git status -s --token ghp_supersecret123456789' },
        }),
      });

      const waited = await blockingWait;
      expect(waited.status).toBe(200);
      const waitRes = (waited.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
      expect(waitRes.isError).toBeFalsy();
      const text = waitRes.content[0].text;
      expect(text).toContain('подтверждения пользователя');
      expect(text).toContain('Проверка прав');
      expect(text).toContain('Команда');
      expect(text).toContain('плашку субагента');
      expect(text).toContain(`session_id="${childId}"`);
      expect(text).not.toContain('ghp_supersecret123456789');
      expect(claimsDone(text)).toBe(false);

      // non_blocking wait_agent reports the exact same needs_input details immediately
      const nonBlock = await mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 62,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, non_blocking: true } },
      });
      const nbText = (nonBlock.json as { result: { content: Array<{ text: string }> } }).result.content[0].text;
      expect(nbText).toContain('подтверждения пользователя');
      expect(nbText).toContain('плашку субагента');
      expect(nbText).not.toContain('ghp_supersecret123456789');

      // Owner approves -> child resumes and finishes -> next wait_agent returns final answer
      const askId = srv.app.sessions.get(childId)!.permission!.ask;
      const approved = await api(base, 'POST', `${ROUTES.sessions}/${childId}/answer`, { ask: askId, approve: true });
      expect(approved.status, approved.text).toBe(204);
      await permReq;

      const resumedWait = mcpPost(base, parentId, {
        jsonrpc: '2.0',
        id: 63,
        method: 'tools/call',
        params: { name: 'wait_agent', arguments: { session_id: childId, timeout_minutes: 5 } },
      });
      await new Promise((r) => setTimeout(r, 80));
      await api(base, 'POST', ROUTES.hook, {
        event: 'stop',
        session_id: childId,
        qed_session: childId,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Проверка пройдена без сбоев.', qed_subagent: true },
      });
      const finalWait = await resumedWait;
      expect((finalWait.json as { result: { content: Array<{ text: string }> } }).result.content[0].text).toContain('Проверка пройдена без сбоев.');
    } finally {
      if (srv.app.sessions.get(parentId)) await api(base, 'DELETE', `${ROUTES.sessions}/${parentId}`);
    }
  }, 30_000);
});
