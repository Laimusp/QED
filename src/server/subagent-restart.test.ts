import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { AGENT_KINDS, ROUTES, SUBAGENT_DEPTH_MAX, type AgentKind, type SessionInfo } from '../shared/api.js';
import { saveChildHook } from '../shared/subagent-hook.js';
import { selfCommand } from '../shared/self.js';
import { agentCommand } from './agentrun.js';
import { FakePty } from './chat-testkit.js';
import type { AdoptedPty } from './pty.js';
import { startServer, type RunningServer } from './serve.js';
import { fakeRunner, makeRepo } from './server-testkit.js';
import { SubagentManager } from './subagent.js';

// Only the terminal holder is simulated. Reopen the HTTP listener and reconstruct the App from
// serialized holder metadata and the private history, with descendants arriving before parents.
class Holder extends FakePty {
  readonly keepsSessions = true;
  readonly meta = new Map<string, unknown>();
  setMeta(id: string, value: unknown) {
    this.meta.set(id, JSON.parse(JSON.stringify(value)));
  }
  adopted(): AdoptedPty[] {
    return [...this.meta].reverse().map(([id, meta]) => ({
      id, meta, live: this.isLive(id), killed: this.wasKilled(id), pid: process.pid, cols: 80, rows: 24, exitCode: 17,
    }));
  }
  override release(id: string) {
    super.release(id);
    this.meta.delete(id);
  }
  async detach() {
    this.removeAllListeners();
  }
}

let server: RunningServer;
let holder: Holder;
let root: string;
async function open(port = 0) {
  server = await startServer({
    root, port, pty: holder, watch: false, runner: fakeRunner(), log: () => {},
    recentFile: path.join(root, 'recent.json'), settingsFile: path.join(root, 'settings.json'),
  });
}
afterEach(async () => {
  await server?.close();
  vi.restoreAllMocks();
});

function register(agent: AgentKind, parent?: SessionInfo) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const info: SessionInfo = {
    session_id: id, task: null, agent, cwd: root, state: parent ? 'running' : 'waiting',
    cols: 80, rows: 24, started: now, updated: now, worktree: false,
    ...(parent ? { parent_session: parent.session_id, subagent_depth: (parent.subagent_depth ?? 0) + 1 } : {}),
  };
  holder.spawn({ id, file: 'stub', args: [], cwd: root, env: {}, cols: 80, rows: 24 });
  server.app.sessions.register(info, root);
  if (parent) server.app.subagents.adopt(info);
  return info;
}

async function mcp(parent: string, name: string, args: object, callId?: string, sse = false) {
  const res = await fetch(`${server.url}${ROUTES.mcp}?session=${parent}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: sse ? 'text/event-stream, application/json' : 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args, ...(callId ? { _meta: { callId, progressToken: 1 } } : {}) },
    }),
  });
  const raw = await res.text();
  const msg = res.headers.get('content-type')?.includes('event-stream')
    ? raw.split('\n').filter((s) => s.startsWith('data: ')).at(-1)?.slice(6)
    : raw;
  const { result } = JSON.parse(msg || '{}');
  return { error: !!result?.isError, text: result?.content[0].text as string };
}

function cli(parent: string, target: string) {
  let out = '';
  return agentCommand({
    action: 'wait', target, cwd: root, env: { QED_PORT: String(server.port), QED_SESSION: parent },
    json: true, retryDelayMs: 20, timeout: '0.2', out: (s) => { out += s; }, err: () => {},
  }).then(() => JSON.parse(out), (e: Error) => ({ error: e.message }));
}

it('hands concurrent MCP waits and CLI over twice without losing the child or repeating the call', async () => {
  root = makeRepo('qed-wait-');
  holder = new Holder();
  await open();
  const parent = register('antigravity').session_id;
  const input = { agent: 'claude', prompt: 'Проверь схему' };
  const waits = vi.spyOn(SubagentManager.prototype, 'wait');
  const call = mcp(parent, 'call_agent', input, 'first-call', true);
  await vi.waitFor(() => expect(waits).toHaveBeenCalled(), { timeout: 5000 });
  const child = server.app.sessions.childrenOf(parent)[0].session_id;
  const wait = () => mcp(parent, 'wait_agent', { session_id: child });
  const pending = cli(parent, child);
  const concurrent = wait();
  await vi.waitFor(() => expect(waits.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
  const port = server.port;
  await server.close({ keep: true });
  for (const reply of await Promise.all([call, concurrent])) {
    expect(reply, reply.text).toEqual({ error: false, text: expect.stringContaining(`wait_agent с session_id="${child}"`) });
  }
  // The CLI can reconnect before startServer returns, while the project loads.
  waits.mockClear();
  await open(port);
  const second = wait();
  await vi.waitFor(() => expect(waits.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
  await server.close({ keep: true });
  expect(await second).toMatchObject({ error: false, text: expect.stringContaining(child) });
  await open(port);
  const answer = 'Схема проверена.';
  server.app.ingestHook({
    event: 'stop', session_id: child, task: null, cwd: root, state: 'waiting',
    payload: { last_assistant_message: answer, qed_subagent: true },
  });
  expect(await wait()).toMatchObject({ error: false, text: expect.stringContaining(answer) });
  expect(await mcp(parent, 'call_agent', input, 'first-call')).toMatchObject({ error: false, text: expect.stringContaining(answer) });
  expect(await pending).toMatchObject({ session_id: child, status: 'done', result: answer });
  expect(server.app.sessions.childrenOf(parent)).toHaveLength(1);
  expect(holder.spawned).toHaveLength(2);
});

async function restart(gap?: () => void) {
  const port = server.port;
  await server.close({ keep: true });
  gap?.();
  await open(port);
}

it('keeps a standalone qed agent wait process alive even when its retry timer is its only handle', async () => {
  root = makeRepo('qed-cli-wait-');
  holder = new Holder();
  await open();
  const parent = register('antigravity');
  const child = register('codex', parent).session_id;
  const waits = vi.spyOn(server.app.subagents, 'wait');
  const [node, ...args] = selfCommand();
  const result = promisify(execFile)(node, [...args, 'agent', 'wait', child, '--json', '--timeout', '0.25'], {
    cwd: root, windowsHide: true, timeout: 20_000,
    env: { ...process.env, QED_SESSION: parent.session_id, QED_PORT: String(server.port) },
  }).then(({ stdout }) => stdout, (e: Error) => e.message);
  await vi.waitFor(() => expect(waits).toHaveBeenCalled(), { timeout: 10_000 });
  await restart();
  finish(child, 'Ответ после перезапуска');
  const output = await result;
  expect(output).toContain(child);
  expect(JSON.parse(output)).toMatchObject({ status: 'done', result: 'Ответ после перезапуска' });
});

it('keeps the Antigravity → Codex wait when one of the callers disconnects and history is unavailable', async () => {
  root = makeRepo('qed-wait-drop-');
  holder = new Holder();
  await open();
  const parent = register('antigravity');
  const child = register('codex', parent).session_id;
  const args = { session_id: child };
  const wait = () => mcp(parent.session_id, 'wait_agent', args);
  const disconnected = await fetch(`${server.url}${ROUTES.mcp}?session=${parent.session_id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait_agent', arguments: args } }),
  });
  const waits = vi.spyOn(server.app.subagents, 'wait');
  const active = wait();
  await vi.waitFor(() => expect(waits).toHaveBeenCalled());
  await disconnected.body!.cancel();
  await restart(() => {
    fs.writeFileSync(path.join(root, 'subagents', parent.session_id + '.json'), '{');
  });
  expect(await active).toMatchObject({ error: false, text: expect.stringContaining(child) });
  const old = server.app.subagents.wait(child);
  finish(child, 'Ответ Codex');
  expect(await old).toMatchObject({ status: 'done', result: 'Ответ Codex' });
  expect((await wait()).text).toContain('Ответ Codex');
  expect(holder.spawned).toHaveLength(2);
});

it('takes the last startup event before snapshotting a newly opened child', async () => {
  root = makeRepo('qed-wait-start-');
  holder = new Holder();
  await open();
  const parent = register('claude');
  const child = register('codex', parent);
  const thread = randomUUID();
  server.app.subagents.trackOpening(new Promise<void>((resolve) => setImmediate(() => {
    child.codex_thread = thread;
    server.app.publish(child);
    resolve();
  })));
  await restart();
  expect(server.app.sessions.get(child.session_id)?.codex_thread).toBe(thread);
  expect(server.app.subagents.status(child.session_id).status).toBe('running');
  expect(holder.spawned).toHaveLength(2);
});

it('honours a stop already accepted by the holder even before the terminal exits', async () => {
  root = makeRepo('qed-stop-child-');
  holder = new Holder();
  await open();
  const parent = register('claude').session_id;
  const id = (await server.app.subagents.start({ parent_session: parent, prompt: 'Сверь даты' })).body.session_id;
  await restart(() => {
    holder.holdKills = true;
    holder.kill(id);
    holder.holdKills = false;
    expect(holder.isLive(id)).toBe(true);
  });
  expect(holder.isLive(id)).toBe(false);
  expect(server.app.subagents.status(id).status).toBe('stopped');
  expect(server.app.subagents.keptState(id)?.pendingPrompt).toBeUndefined();
  expect(holder.spawned).toHaveLength(2);
});

function finish(id: string, answer: string) {
  const info = server.app.sessions.get(id)!;
  info.state = 'waiting';
  info.last_message = answer.slice(0, 4);
  if (info.agent === 'codex') server.app.subagents.onCodexTurnEnded(id, { status: 'completed', answer });
  else if (info.agent === 'antigravity') server.app.subagents.onAgyTurnEnded(id, { status: 'completed', answer });
  else server.app.ingestHook({
    event: 'stop', session_id: id, task: null, cwd: root, state: 'waiting',
    payload: { last_assistant_message: answer, qed_subagent: true },
  });
}

it('recovers the CLI launch by its own request after losing the POST response and reopening the listener', async () => {
  root = makeRepo('qed-cli-reconnect-');
  holder = new Holder();
  await open();
  const parent = register('codex').session_id;
  const other = register('claude').session_id;
  const request = globalThis.fetch;
  let posts = 0;
  let key = '';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
    const response = await request(url, opts);
    if (opts?.method === 'POST' && String(url).endsWith(ROUTES.subagents)) {
      posts++;
      key = JSON.parse(String(opts.body)).request_id;
      await response.arrayBuffer();
      await restart();
      throw new Error('dropped response');
    }
    return response;
  });
  let out = '';
  await agentCommand({
    action: 'start', agent: 'claude', text: 'Сверь строки', json: true, cwd: root,
    env: { QED_PORT: String(server.port), QED_SESSION: parent }, out: (s) => { out += s; }, err: () => {},
  });
  const child = server.app.sessions.childrenOf(parent)[0].session_id;
  expect(JSON.parse(out)).toMatchObject({ session_id: child, agent: 'claude' });
  expect(posts).toBe(1);
  const replay = await server.app.subagents.start({ parent_session: parent, request_id: key, prompt: 'Сверь строки' });
  expect(replay.body.session_id).toBe(child);
  expect(holder.spawned).toHaveLength(3);
  expect((await request(`${server.url}${ROUTES.subagents}?parent=${other}&request_id=${key}`)).status).toBe(404);
  finish(child, 'Проверено');
  expect(await cli(parent, child)).toMatchObject({ status: 'done', result: 'Проверено' });
});

it('keeps a prompt only until submission and waits for the real Stop verdict across hand-off', async () => {
  root = makeRepo('qed-child-stop-');
  holder = new Holder();
  await open();
  const parent = register('claude').session_id;
  const prompt = 'Проверь строку';
  const child = (await server.app.subagents.start({ parent_session: parent, prompt })).body.session_id;
  await restart();
  const send = vi.spyOn(server.app, 'sendChat').mockResolvedValue(undefined);
  const hook = (event: 'session-start' | 'user-prompt-submit' | 'stop', payload = {}) => server.app.ingestHook({
    event, session_id: child, task: null, cwd: root, state: event === 'stop' ? 'waiting' : 'running',
    payload: { qed_subagent: true, ...payload },
  });
  hook('session-start');
  hook('session-start');
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(child, { text: prompt }), { timeout: 5000 });
  expect(send).toHaveBeenCalledTimes(1);
  hook('user-prompt-submit');
  expect(server.app.subagents.keptState(child)?.pendingPrompt).toBeUndefined();
  const transcript = path.join(root, 'sample.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: 'Черновик' } }) + '\n');
  hook('stop', { transcript_path: transcript, last_assistant_message: 'Черновик' });
  expect(server.app.subagents.status(child).status).toBe('running');
  await restart(() => fs.appendFileSync(transcript, JSON.stringify({
    type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: ['ещё шаг'], failedHookErrorIndexes: [], preventedContinuation: false,
  }) + '\n'));
  expect(server.app.subagents.status(child).status).toBe('running');
  expect(server.app.subagents.keptState(child)?.pendingPrompt).toBeUndefined();
  fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: 'Исправлено' } }) + '\n');
  hook('stop', { transcript_path: transcript, last_assistant_message: 'Исправлено' });
  await restart(() => fs.appendFileSync(transcript, JSON.stringify({
    type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], failedHookErrorIndexes: [], preventedContinuation: false,
  }) + '\n'));
  expect(await cli(parent, child)).toMatchObject({ status: 'done', result: 'Исправлено' });
});

it.each(AGENT_KINDS)('restores mixed parallel branches, permissions and final answers under %s', async (kind) => {
  root = makeRepo('qed-branches-');
  holder = new Holder();
  await open();
  const parent = register(kind);
  parent.task = 'T-001';
  const branches = AGENT_KINDS.map((agent, index) => {
    const branch = register(agent, parent);
    const chain = [branch];
    for (let depth = 1; depth < SUBAGENT_DEPTH_MAX; depth++) {
      chain.push(register(AGENT_KINDS[(index + depth) % AGENT_KINDS.length], chain[depth - 1]));
    }
    for (const info of chain) {
      info.profile = 'sample-profile-' + index;
      if (info.agent === 'codex') {
        info.codex_model = 'model-' + index;
        info.codex_thread = randomUUID();
      }
      if (info.agent === 'antigravity') {
        info.agy_model = 'other-' + index;
        info.agy_session = randomUUID();
      }
      server.app.publish(info);
    }
    return chain;
  });
  const pid = parent.session_id;
  expect(parent.state).toBe('background');
  await restart();
  const st = await (await fetch(server.url + ROUTES.state)).json();
  expect(st.sessions.map((s: SessionInfo) => s.session_id)).toEqual([pid]);
  expect(st.subagents).toHaveLength(branches.flat().length);
  for (const chain of branches) for (const old of chain) {
    const id = old.session_id;
    expect(server.app.sessions.get(id)).toMatchObject({
      parent_session: old.parent_session, agent: old.agent, profile: old.profile, subagent_depth: old.subagent_depth,
      ...(old.codex_thread ? { codex_thread: old.codex_thread, codex_model: old.codex_model } : {}),
      ...(old.agy_session ? { agy_session: old.agy_session, agy_model: old.agy_model } : {}),
    });
    expect(server.app.chat.snapshot(old.parent_session!)?.agents.filter((a) => a.id === id)).toHaveLength(1);
    expect(server.app.chat.snapshot(id)).toBeDefined();
    expect(fs.existsSync(path.join(root, '.qed', 'sessions', id + '.json'))).toBe(false);
  }
  const leaf = branches[0].at(-1)!.session_id;
  const middle = branches[0][0].session_id;
  const waiting = server.app.subagents.wait(middle);
  const held = server.app.sessions.get(leaf)!;
  held.state = 'needs_input';
  held.permission = { tool: 'Read', title: 'sample.txt', ask: 'ask-one', detail: 'private detail' };
  server.app.publish(held);
  expect(await waiting).toMatchObject({ status: 'needs_input', session_id: middle });
  expect(server.app.sessions.get(pid)?.state).toBe('waiting');
  await restart();
  const inner = await mcp(middle, 'wait_agent', { session_id: leaf });
  expect(inner.text).toContain('sample.txt');
  expect(inner.text).not.toContain('private detail');
  expect((await mcp(pid, 'wait_agent', { session_id: leaf })).error).toBe(true);
  expect(await cli(pid, leaf)).toMatchObject({ error: expect.stringContaining('другой родительской') });
  expect(server.app.sessions.get(pid)?.state).toBe('waiting');
  const after = server.app.sessions.get(leaf)!;
  after.state = 'running';
  server.app.publish(after);
  expect(server.app.sessions.get(pid)?.state).toBe('background');
  for (const chain of branches) finish(chain[0].session_id, 'Ответ старшего ' + chain[0].agent);
  expect(server.app.sessions.get(pid)?.state).toBe('background');
  expect(() => server.app.requestCloseChat(middle)).toThrow();
  await restart();
  for (const chain of branches) {
    for (const child of chain.slice(1).reverse()) finish(child.session_id, 'Ответ младшего ' + child.agent);
  }
  await restart();
  expect(server.app.sessions.get(pid)?.state).toBe('waiting');
  for (const chain of branches) for (const [i, child] of chain.entries()) {
    const answer = (i === 0 ? 'Ответ старшего ' : 'Ответ младшего ') + child.agent;
    expect(await cli(child.parent_session!, child.session_id)).toMatchObject({ status: 'done', result: answer });
    expect((await mcp(child.parent_session!, 'wait_agent', { session_id: child.session_id })).text).toContain(answer);
  }
  expect(holder.spawned).toHaveLength(1 + branches.flat().length);
  server.app.killSession(pid);
  await vi.waitFor(() => expect(holder.liveIds()).toHaveLength(0));
});

it('distinguishes Esc, a failed turn, an exit while offline and an offline Claude Stop', async () => {
  root = makeRepo('qed-gap-');
  holder = new Holder();
  await open();
  const parent = register('codex');
  const pid = parent.session_id;
  const stopped = register('codex', parent).session_id;
  const failed = register('antigravity', parent).session_id;
  const crashed = register('codex', parent).session_id;
  const child = register('claude', parent).session_id;
  const settings = server.app.settingsFile;
  // The hook can leave the child just before shutdown and fail to reach the old listener.
  const sent = Date.now();
  server.app.subagents.onInterrupted(stopped);
  server.app.subagents.onAgyTurnEnded(failed, { status: 'failed', answer: '', error: 'Ошибка шага' });
  const answer = 'Ответ за время перезапуска.';
  await restart(() => {
    holder.exit(crashed, 17);
    saveChildHook(settings, child, {
      event: 'stop', session_id: child, task: null, cwd: root, state: 'waiting',
      payload: { last_assistant_message: answer, qed_subagent: true },
    }, sent);
  });
  expect(server.app.subagents.status(child)).toMatchObject({ status: 'done', result: answer });
  server.app.subagents.onCodexTurnEnded(stopped, { status: 'completed', answer: 'запоздавший ответ' });
  expect(server.app.subagents.status(crashed)).toMatchObject({ status: 'failed', error: expect.stringContaining('17') });
  expect(server.app.sessions.get(pid)?.state).toBe('waiting');
  holder.exit(stopped, 0);
  holder.meta.delete(stopped);
  await restart();
  expect(await cli(pid, stopped)).toMatchObject({ status: 'interrupted', interrupted: true });
  expect((await mcp(pid, 'wait_agent', { session_id: stopped })).text).toContain('остановлен пользователем');
  expect((await mcp(pid, 'wait_agent', { session_id: failed })).text).toContain('Ошибка шага');
  expect(await cli(pid, crashed)).toMatchObject({ error: expect.stringContaining('17') });
  expect(await cli(pid, child)).toMatchObject({ status: 'done', result: answer });
  expect(holder.spawned).toHaveLength(5);
  expect(server.app.requestCloseChat(pid).scheduled).toBe(true);
});

it('recovers lost start replies by parent, keeps identical parallel tasks distinct and never replays a stopped turn', async () => {
  root = makeRepo('qed-start-');
  holder = new Holder();
  await open();
  const parent = register('claude').session_id;
  const other = register('codex').session_id;
  const input = { prompt: 'Сверь расчёт', mode: 'plan' };
  const start = (key?: string) => mcp(parent, 'start_agent', input, key);
  const [a, b] = await Promise.all([start('launch'), start('launch')]);
  const child = server.app.sessions.childrenOf(parent)[0].session_id;
  for (const reply of [a, b]) expect(reply).toMatchObject({ error: false, text: expect.stringContaining(child) });
  const otherRun = await start('parallel');
  expect(otherRun.text).not.toContain(child);
  await restart(() => fs.writeFileSync(path.join(root, 'subagents', parent + '.json'), '{'));
  expect((await start('launch')).text).toContain(child);
  expect((await mcp(parent, 'list_agents', { children: true })).text).toContain(child);
  expect((await mcp(other, 'list_agents', { children: true })).text).not.toContain(child);
  expect((await mcp(child, 'list_agents', { children: true })).error).toBe(true);
  expect(server.app.subagents.isReadOnly(child)).toBe(true);
  expect(server.app.subagents.accessLevelOf(child)).toBe('sandbox');
  // T-393: Level 2 (`read-only`) also survives server restart distinctly from `sandbox`
  const roStart = await mcp(parent, 'start_agent', { prompt: 'Анализ с Python', mode: 'read-only' }, 'launch-ro');
  expect(roStart.error).toBe(false);
  const roChild = server.app.sessions.childrenOf(parent).find((s) => s.session_id !== child && roStart.text.includes(s.session_id))!.session_id;
  expect(server.app.subagents.accessLevelOf(roChild)).toBe('read-only');
  server.app.subagents.onInterrupted(child);
  await restart();
  expect(server.app.subagents.accessLevelOf(roChild)).toBe('read-only');
  expect(server.app.subagents.accessLevelOf(child)).toBe('sandbox');
  expect((await start('launch')).text).toContain(child);
  expect(server.app.subagents.status(child).status).toBe('interrupted');
  expect(holder.spawned).toHaveLength(5);
  const secondId = server.app.sessions.childrenOf(parent).find((s) => s.session_id !== child)!.session_id;
  const pending = server.app.subagents.wait(secondId);
  await server.close();
  expect(await pending).toMatchObject({ status: 'stopped' });
  expect(holder.liveIds()).toHaveLength(0);
});

it('does not merge concurrent identical launches based on a guessed tool row', async () => {
  root = makeRepo('qed-mcp-parallel-');
  holder = new Holder();
  await open();
  const parent = register('antigravity').session_id;
  vi.spyOn(server.app.chat, 'findUnboundMcpTool').mockReturnValue('same-hint');
  const start = () => mcp(parent, 'start_agent', { agent: 'claude', prompt: 'Сверь расчёт' });
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.error || b.error).toBe(false);
  expect(a.text).not.toEqual(b.text);
  expect(server.app.sessions.childrenOf(parent)).toHaveLength(2);
});
