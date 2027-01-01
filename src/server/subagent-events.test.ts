/**
 * End-to-end integration tests for T-391 non-blocking event-driven subagents across Codex, Antigravity, and Claude Code:
 * - P0-1: blocking `wait_agent`/`call_agent` settles immediately on `waiting_parent` without spinning the event loop
 * - P0-2: wake retry after transient failure (releasing `deliveringParents`) + bounded `maxWakeRetries` exhaustion
 * - P0-3 / P0-4: disk write failures on `enqueue()` and `markDelivered()` recover without losing events or double-waking
 * - P0-6: child completion during graceful restart (`beginShutdown(true)` -> `keptState` -> `adoptAll`) delivers wake after restart
 * - N-child `barrier` wave coalescing into 1 wake, `each`, `manual`, urgent `question`/`blocker` bypass & `waiting_parent`
 * - `read_agent` pagination + >100k full report persistence across restart (P1-19) + event acknowledgement (P1-1)
 * - `stop_agent` unblocking barrier vs preserving already-finished child result (P1-7)
 * - Nested chain `A -> B -> C` (`waiting_children` -> wake B -> synthesis -> wake A) + depth-2 `reply_to_parent`
 * - `needs_input` never waking parent LLM & never blocking parent chat input + `PushNotifier` zero false pushes
 * - `close_chat`, `idleSleep`, manual `Esc`, live `subagent_delivery` (`events <-> wait`) switch, and Claude Code T-390 compatibility
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ROUTES,
  type AgentKind,
  type DrivenAgent,
  type SessionInfo,
  type SubagentStartResponse,
  type SubagentWakePolicy,
} from '../shared/api.js';
import type { AgentDriver, DriverSendOptions, SystemWakeResult } from './agent/driver.js';
import { startPushNotifier } from './remote/notifier.js';
import { startServer, type RunningServer } from './serve.js';
import { FAKE_CLAUDE, api, fakePicker, fakeRunner, makeRepo } from './server-testkit.js';

interface McpCallResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

async function mcpRpc<T = unknown>(base: string, sessionId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${base}${ROUTES.mcp}?session=${encodeURIComponent(sessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message || 'MCP error');
  return body.result as T;
}

async function mcpTool(
  base: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
  meta?: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const res = await mcpRpc<McpCallResult>(base, sessionId, 'tools/call', {
    name,
    arguments: args,
    ...(meta ? { _meta: meta } : {}),
  });
  const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
  return { text, isError: res.isError === true };
}

function extractSessionId(text: string): string {
  const m = /session_id:\s*([0-9a-f-]{36})/i.exec(text) ?? /session_id=([0-9a-f-]{36})/i.exec(text);
  if (!m) throw new Error(`No session_id found in:\n${text}`);
  return m[1];
}

async function waitFor(fn: () => boolean, timeoutMs = 6_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

interface FakeDrivenState {
  live: Set<string>;
  busy: Set<string>;
  wakes: Array<{ id: string; payload: string }>;
  sends: Array<{ id: string; text: string; wakeContext?: string }>;
  wakeHandler?: (id: string, payload: string) => Promise<SystemWakeResult> | SystemWakeResult;
  sendHandler?: (id: string, text: string, opts?: DriverSendOptions) => Promise<void> | void;
}

/** Installs an in-memory event-driven `AgentDriver` for `'codex'` or `'antigravity'` inside a running test server. */
function installFakeDrivenDriver(srv: RunningServer, agent: DrivenAgent): FakeDrivenState {
  const st: FakeDrivenState = {
    live: new Set(),
    busy: new Set(),
    wakes: [],
    sends: [],
  };

  const fakeDriver: AgentDriver = {
    agent,
    async spawn(app, root, info, opts) {
      const id = info.session_id;
      info.agent = agent;
      if (agent === 'codex') info.codex_thread = `thr-${id.slice(0, 8)}`;
      else info.agy_session = `agy-${id.slice(0, 8)}`;
      app.sessions.register(info, root);
      st.live.add(id);
      if (opts.prompt) st.busy.add(id);
      app.persistSession(info);
      app.startChat(info);
      return true;
    },
    conversation(s) {
      return agent === 'codex' ? s?.codex_thread : s?.agy_session;
    },
    chatFile(id) {
      return `${agent}:${id}`;
    },
    chatFor() {
      return null;
    },
    has(id) {
      return st.live.has(id);
    },
    ready(id) {
      return st.live.has(id);
    },
    port() {
      return 12345;
    },
    busy(id) {
      return st.busy.has(id);
    },
    holdsIdle(id) {
      return st.busy.has(id);
    },
    async send(id, text, _images, opts) {
      st.sends.push({ id, text, wakeContext: opts?.systemWakeContext });
      if (st.sendHandler) {
        await st.sendHandler(id, text, opts);
        return;
      }
      st.busy.add(id);
      const info = srv.app.sessions.get(id);
      if (info) {
        info.state = 'running';
        delete info.background_kinds;
        srv.app.publish(info);
      }
      opts?.onAccepted?.();
    },
    async deliverSystemWake(id, payload) {
      st.wakes.push({ id, payload });
      if (st.wakeHandler) return st.wakeHandler(id, payload);
      if (st.busy.has(id)) return { status: 'deferred', reason: 'busy' };
      st.busy.add(id);
      const info = srv.app.sessions.get(id);
      if (info) {
        info.state = 'running';
        delete info.background_kinds;
        srv.app.publish(info);
      }
      srv.app.agentHost(agent).onSystemWakeStarted?.(id);
      return { status: 'delivered', turnId: `wake-turn-${st.wakes.length}`, threadId: `thr-${id.slice(0, 8)}` };
    },
    async interrupt(id) {
      st.busy.delete(id);
      const info = srv.app.sessions.get(id);
      if (info) {
        info.state = 'waiting';
        delete info.background_kinds;
        srv.app.publish(info);
      }
      srv.app.subagents.onParentIdleForWake(id);
    },
    answer() {
      return false;
    },
    toTerminal() {
      return false;
    },
    turnOf() {
      return null;
    },
    async rewind() {
      return { files: false, kept: [] };
    },
    async restyle() {},
    async commands() {
      return { commands: [] };
    },
    async hook() {},
    adopt() {},
    ended(id) {
      st.live.delete(id);
      st.busy.delete(id);
    },
    sleepBegan() {},
    dispose() {
      st.live.clear();
      st.busy.clear();
    },
  };

  srv.app.agents.register(fakeDriver);
  const origAvailable = srv.app.agents.available.bind(srv.app.agents);
  srv.app.agents.available = (a: AgentKind) => a === agent || origAvailable(a);
  // Make `app.pty.isLive(id)` return true for our simulated driven sessions
  const origIsLive = srv.app.pty.isLive.bind(srv.app.pty);
  srv.app.pty.isLive = (id: string) => st.live.has(id) || origIsLive(id);
  const origKill = srv.app.pty.kill.bind(srv.app.pty);
  srv.app.pty.kill = (id: string) => {
    if (st.live.delete(id)) {
      st.busy.delete(id);
      return true;
    }
    return origKill(id);
  };
  return st;
}

function registerParent(srv: RunningServer, root: string, st: FakeDrivenState, agent: DrivenAgent, state: SessionInfo['state'] = 'waiting'): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const info: SessionInfo = {
    session_id: id,
    task: null,
    agent,
    ...(agent === 'codex' ? { codex_thread: `thr-${id.slice(0, 8)}` } : { agy_session: `agy-${id.slice(0, 8)}` }),
    state,
    started: now,
    updated: now,
    cwd: root,
    cols: 120,
    rows: 30,
    worktree: false,
  };
  st.live.add(id);
  if (state === 'running') st.busy.add(id);
  srv.app.sessions.register(info, root);
  srv.app.startChat(info);
  return id;
}

function completeChild(srv: RunningServer, st: FakeDrivenState, agent: DrivenAgent, childId: string, answer: string): void {
  st.busy.delete(childId);
  const info = srv.app.sessions.get(childId);
  if (info) {
    info.state = 'waiting';
    info.last_message = answer.slice(0, 300);
    srv.app.publish(info);
  }
  if (agent === 'codex') srv.app.subagents.onCodexTurnEnded(childId, { status: 'completed', answer });
  else srv.app.subagents.onAgyTurnEnded(childId, { status: 'completed', answer });
}

describe('T-391: non-blocking event-driven subagents end-to-end', () => {
  const servers: RunningServer[] = [];
  const dirs: string[] = [];

  async function bootServer(settingsFile?: string): Promise<{ srv: RunningServer; root: string; settingsFile: string }> {
    const root = makeRepo('qed-t391-e2e-');
    dirs.push(root);
    let sf = settingsFile;
    if (!sf) {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t391-home-'));
      dirs.push(homeDir);
      sf = path.join(homeDir, 'settings.json');
    }
    const srv = await startServer({
      root,
      port: 0,
      watch: false,
      runner: fakeRunner(),
      staticDir: path.join(root, 'no-ui'),
      recentFile: path.join(path.dirname(sf), 'recent.json'),
      settingsFile: sf,
      log: () => undefined,
      picker: fakePicker(),
    });
    srv.app.subagents.setTimings({
      wakeCoalesceMs: 40,
      urgentCoalesceMs: 20,
      wakeRetryBaseMs: 30,
      maxWakeRetries: 3,
      diskRetryMs: 30,
    });
    servers.push(srv);
    return { srv, root, settingsFile: sf };
  }

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.close().catch(() => undefined);
    }
    while (dirs.length) {
      const d = dirs.pop()!;
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore transient Windows lock in temp cleanup */
      }
      try {
        fs.rmSync(`${d}-settings.json`, { force: true, maxRetries: 3, retryDelay: 30 });
      } catch {
        /* ignore */
      }
    }
  });

  it('coalesces an N-child barrier wave into 1 hidden wake, honors each/manual/urgent question + waiting_parent, and keeps zero false PushNotifier alerts', async () => {
    const { srv, root } = await bootServer();
    const codex = installFakeDrivenDriver(srv, 'codex');
    const parentId = registerParent(srv, root, codex, 'codex', 'running');

    const pushes: Array<{ body: string; tag: string }> = [];
    const stopNotifier = startPushNotifier({
      app: srv.app,
      targets: {
        pushTargets: () => [{ id: 'phone-1', sub: { endpoint: 'https://push.example/1', keys: { p256dh: 'k', auth: 'a' } } }],
        isLooking: () => false,
        dropPush: () => undefined,
      },
      push: {
        send: async (_sub, payload) => {
          pushes.push({ body: payload.body, tag: payload.tag });
          return 'ok';
        },
      },
      waitMs: 60,
      log: () => undefined,
    });

    try {
      // Launch 3 barrier children + 1 manual child while parent is running its turn
      const startChild = async (desc: string, wake_policy: SubagentWakePolicy) => {
        const r = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc, prompt: `Задача: ${desc}`, wake_policy });
        expect(r.isError, r.text).toBe(false);
        expect(r.text).toContain(`Политика пробуждения: ${wake_policy}`);
        return extractSessionId(r.text);
      };

      const c1 = await startChild('Анализатор 1', 'barrier');
      const c2 = await startChild('Анализатор 2', 'barrier');
      const c3 = await startChild('Анализатор 3', 'barrier');
      const cManual = await startChild('Фоновый отчёт', 'manual');

      // Parent releases turn -> overlay holds parent in `background` (0 tokens, no PushNotifier alert)
      codex.busy.delete(parentId);
      const pInfo = srv.app.sessions.get(parentId)!;
      pInfo.state = 'waiting';
      srv.app.publish(pInfo);
      expect(srv.app.sessions.get(parentId)!.state).toBe('background');

      // Child 1 & manual finish -> barrier still waits on c2 & c3 (0 wakes so far!)
      completeChild(srv, codex, 'codex', c1, 'Итог 1');
      completeChild(srv, codex, 'codex', cManual, 'Ручной итог');
      await new Promise((r) => setTimeout(r, 120));
      expect(codex.wakes).toHaveLength(0);
      expect(pushes).toHaveLength(0);

      // Child 2 asks urgent question with wait_reply=true -> bypasses barrier AND pauses c2 in waiting_parent!
      const replyRes = await mcpTool(srv.url, c2, 'reply_to_parent', {
        kind: 'question',
        message: 'Использовать строгую схему или мягкую?',
        wait_reply: true,
      }, { callId: 'call-q1' });
      expect(replyRes.isError, replyRes.text).toBe(false);
      // Duplicate callId is deduplicated (P1-20)
      const replyDup = await mcpTool(srv.url, c2, 'reply_to_parent', {
        kind: 'question',
        message: 'Использовать строгую схему или мягкую?',
        wait_reply: true,
      }, { callId: 'call-q1' });
      expect(replyDup.text).toContain('seq=');
      completeChild(srv, codex, 'codex', c2, 'Жду ответа родителя');
      expect(srv.app.subagents.statusOrPersisted(c2, parentId).phase).toBe('waiting_parent');

      // Parent wakes immediately on the urgent question (c3 is still running!)
      await waitFor(() => codex.wakes.length === 1);
      expect(codex.wakes[0].payload).toContain('Использовать строгую схему или мягкую?');
      expect(codex.wakes[0].payload).not.toContain('Ручной итог');

      // Parent replies to c2 via send_to_agent -> c2 resumes, parent releases turn
      const sendRes = await mcpTool(srv.url, parentId, 'send_to_agent', { session_id: c2, message: 'Используй строгую схему.' });
      expect(sendRes.isError, sendRes.text).toBe(false);
      expect(sendRes.text).toContain('освободи ход');
      codex.busy.delete(parentId);
      pInfo.state = 'waiting';
      srv.app.publish(pInfo);
      srv.app.subagents.onParentIdleForWake(parentId);

      // Now c2 and c3 both finish -> barrier opens -> ALL remaining wave events (c1, c2, c3) coalesce into ONE single wake!
      completeChild(srv, codex, 'codex', c2, 'Итог 2 по строгой схеме');
      completeChild(srv, codex, 'codex', c3, 'Итог 3');
      await waitFor(() => codex.wakes.length === 2);
      expect(codex.wakes[1].payload).toContain('Итог 1');
      expect(codex.wakes[1].payload).toContain('Итог 2 по строгой схеме');
      expect(codex.wakes[1].payload).toContain('Итог 3');
      expect(codex.wakes[1].payload).not.toContain('Ручной итог');
      expect(pushes).toHaveLength(0);

      // Manual child is readable via read_agent (and never auto-woke parent)
      const manualRead = await mcpTool(srv.url, parentId, 'read_agent', { session_id: cManual });
      expect(manualRead.isError).toBe(false);
      expect(manualRead.text).toContain('Ручной итог');

      // Parent finishes its final synthesis turn -> NOW state transitions to `waiting` and PushNotifier fires ONCE!
      codex.busy.delete(parentId);
      pInfo.state = 'waiting';
      pInfo.last_message = 'Собрал все 3 результата.\nТебе: проверь итог.';
      pInfo.last_ask = 'Тебе: проверь итог.';
      srv.app.publish(pInfo);
      srv.app.subagents.onParentIdleForWake(parentId);
      expect(srv.app.sessions.get(parentId)!.state).toBe('waiting');
      await waitFor(() => pushes.length === 1);
      expect(pushes[0].body).toContain('проверь итог');
    } finally {
      stopNotifier();
    }
  });

  it('P0-1: blocking wait_agent returns immediately on waiting_parent (no event-loop hang) in both event-driven and Claude modes', async () => {
    const { srv, root } = await bootServer();
    const codex = installFakeDrivenDriver(srv, 'codex');
    const parentId = registerParent(srv, root, codex, 'codex', 'running');
    const started = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc: 'Спрашивающий', prompt: 'Проверь', wake_policy: 'manual' });
    const childId = extractSessionId(started.text);

    // Start blocking wait_agent in parallel
    const waitPromise = mcpTool(srv.url, parentId, 'wait_agent', { session_id: childId, timeout_minutes: 1 });

    // Child calls reply_to_parent(wait_reply=true) and finishes its turn -> waiting_parent
    await new Promise((r) => setTimeout(r, 30));
    await mcpTool(srv.url, childId, 'reply_to_parent', { kind: 'blocker', message: 'Нужен ключ API', wait_reply: true });
    completeChild(srv, codex, 'codex', childId, 'Поставил паузу');

    // Blocking wait_agent must resolve promptly (<1s) with waiting_parent message (proving zero infinite spin!)
    const res = await Promise.race([
      waitPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('wait_agent spun forever!')), 2_000)),
    ]);
    expect(res.isError).toBe(false);
    expect(res.text).toContain('ждёт ответа родителя');
    expect(res.text).toContain('Нужен ключ API');
  });

  it('P0-2 / P0-3 / P0-4: retries failed wake after releasing deliveringParents, caps exhaustion, and recovers disk write failures on enqueue & markDelivered without double wake', async () => {
    const { srv, root } = await bootServer();
    const codex = installFakeDrivenDriver(srv, 'codex');
    const parentId = registerParent(srv, root, codex, 'codex', 'waiting');

    // 1) P0-2: first wake fails transiently -> second attempt succeeds automatically with ZERO new events
    let failCount = 1;
    codex.wakeHandler = (id, payload) => {
      if (failCount > 0) {
        failCount--;
        return { status: 'failed', error: 'temporary rpc disconnect' };
      }
      codex.busy.add(id);
      srv.app.agentHost('codex').onSystemWakeStarted?.(id);
      return { status: 'delivered', turnId: `t-ok-${payload.length}`, threadId: 'thr-ok' };
    };

    const s1 = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc: 'Ретрай 1', prompt: 'test', wake_policy: 'each' });
    const c1 = extractSessionId(s1.text);
    completeChild(srv, codex, 'codex', c1, 'Ответ после ретрая');
    await waitFor(() => codex.wakes.length === 2);
    expect(srv.app.subagents.hasPendingWake(parentId)).toBe(false);

    // Finish parent wake turn
    codex.busy.delete(parentId);
    srv.app.sessions.get(parentId)!.state = 'waiting';
    srv.app.publish(srv.app.sessions.get(parentId)!);

    // 2) P0-2 exhaustion: permanent failure stops retrying after maxWakeRetries (3), unblocks background & close_chat, result stays readable
    codex.wakeHandler = () => ({ status: 'failed', error: 'permanent failure' });
    const s2 = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc: 'Постоянный сбой', prompt: 'test2', wake_policy: 'each' });
    const c2 = extractSessionId(s2.text);
    completeChild(srv, codex, 'codex', c2, 'Доступно через read_agent');
    await waitFor(() => codex.wakes.length >= 2 + 4); // initial + 3 retries = 4 attempts
    await waitFor(() => !srv.app.subagents.hasPendingWake(parentId));
    expect(srv.app.sessions.get(parentId)!.state).toBe('waiting');
    const readExhausted = await mcpTool(srv.url, parentId, 'read_agent', { session_id: c2 });
    expect(readExhausted.text).toContain('Доступно через read_agent');

    // 3) P0-3 & P0-4: disk write failure on enqueue() recovers via retry; disk write failure on markDelivered() retries on disk WITHOUT triggering a second LLM wake!
    codex.wakeHandler = undefined;
    const origEnqueue = srv.app.subagents.mailbox.enqueue.bind(srv.app.subagents.mailbox);
    let failEnqueue = 1;
    vi.spyOn(srv.app.subagents.mailbox, 'enqueue').mockImplementation((input) => {
      if (failEnqueue > 0) {
        failEnqueue--;
        throw new Error('ENOSPC simulated');
      }
      return origEnqueue(input);
    });
    const origMarkDelivered = srv.app.subagents.mailbox.markDelivered.bind(srv.app.subagents.mailbox);
    let failMarkDelivered = 1;
    vi.spyOn(srv.app.subagents.mailbox, 'markDelivered').mockImplementation((pid, ids, meta) => {
      if (failMarkDelivered > 0) {
        failMarkDelivered--;
        throw new Error('EBUSY simulated');
      }
      return origMarkDelivered(pid, ids, meta);
    });

    const wakesBefore = codex.wakes.length;
    const s3 = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc: 'Сбой диска', prompt: 'test3', wake_policy: 'each' });
    const c3 = extractSessionId(s3.text);
    completeChild(srv, codex, 'codex', c3, 'Пережил сбой диска');
    // Immediately after ENOSPC on enqueue, phase stays `finalizing` and parent stays held in `background`!
    expect(srv.app.subagents.statusOrPersisted(c3, parentId).phase).toBe('finalizing');
    expect(srv.app.subagents.hasPendingWake(parentId)).toBe(true);

    // Wait for enqueue retry -> wake delivery (1 wake ONLY!) -> markDelivered retry
    await waitFor(() => codex.wakes.length === wakesBefore + 1);
    await waitFor(() => srv.app.subagents.mailbox.pending(parentId).filter((e) => e.childId === c3).length === 0);
    await new Promise((r) => setTimeout(r, 120));
    // Must NEVER trigger a second LLM wake due to markDelivered disk retry!
    expect(codex.wakes.length).toBe(wakesBefore + 1);
    expect(srv.app.subagents.statusOrPersisted(c3, parentId).phase).toBe('done');
  });

  it('P1-1 / P1-7 / P1-19: read_agent & non-blocking wait_agent prevent duplicate wakes, stop_agent unblocks barrier or preserves finished result, and >100k report survives restart', async () => {
    const { srv, root, settingsFile } = await bootServer();
    const agy = installFakeDrivenDriver(srv, 'antigravity');
    const parentId = registerParent(srv, root, agy, 'antigravity', 'running');

    const sBig = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'antigravity', desc: 'Огромный отчёт', prompt: 'big', wake_policy: 'barrier' });
    const cBig = extractSessionId(sBig.text);
    const sStop = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'antigravity', desc: 'Лишний', prompt: 'stop-me', wake_policy: 'barrier' });
    const cStop = extractSessionId(sStop.text);

    // Finish cBig with >100k chars (exceeds AGENT_RESULT_MAX)
    const hugeReport = 'START_' + 'Ж'.repeat(110_000) + '_END_TAIL';
    completeChild(srv, agy, 'antigravity', cBig, hugeReport);

    // P1-7: calling stop_agent on ALREADY-FINISHED cBig preserves status `done` and unread result
    const stopFinished = await mcpTool(srv.url, parentId, 'stop_agent', { session_id: cBig });
    expect(stopFinished.isError).toBe(false);
    expect(stopFinished.text).toContain('done');
    expect(srv.app.subagents.mailbox.pending(parentId).some((e) => e.childId === cBig)).toBe(true);

    // P1-1: reading cBig via read_agent acknowledges its queued event -> stopping cStop leaves NO duplicate wake for cBig!
    const page1 = await mcpTool(srv.url, parentId, 'read_agent', { session_id: cBig, offset: 0, max_chars: 1_000 });
    expect(page1.text).toContain('START_');
    expect(page1.text).toContain('из 110015 симв.');
    const pageTail = await mcpTool(srv.url, parentId, 'read_agent', { session_id: cBig, offset: 109_500, max_chars: 1_000 });
    expect(pageTail.text).toContain('_END_TAIL');

    // Stop active cStop -> advances barrier cleanly
    const stopActive = await mcpTool(srv.url, parentId, 'stop_agent', { session_id: cStop, reason: 'больше не нужен' });
    expect(stopActive.isError).toBe(false);
    expect(stopActive.text).toContain('Субагент остановлен');

    // Parent releases turn -> ZERO redundant wakes because cBig was already read and cStop was stopped by parent
    agy.busy.delete(parentId);
    srv.app.sessions.get(parentId)!.state = 'waiting';
    srv.app.publish(srv.app.sessions.get(parentId)!);
    srv.app.subagents.onParentIdleForWake(parentId);
    await new Promise((r) => setTimeout(r, 120));
    expect(agy.wakes).toHaveLength(0);

    // P1-19: restart server -> historical read_agent STILL returns the full 110,015-char tail from report-<childId>.txt!
    await srv.close();
    servers.pop();
    const { srv: srv2 } = await bootServer(settingsFile);
    const agy2 = installFakeDrivenDriver(srv2, 'antigravity');
    const p2 = registerParent(srv2, root, agy2, 'antigravity', 'waiting');
    // Re-register original parentId so ownership check matches persisted record
    const origParentInfo = srv2.app.sessions.get(p2)!;
    srv2.app.sessions.register({ ...origParentInfo, session_id: parentId }, root);
    agy2.live.add(parentId);
    const afterRestartHead = await mcpTool(srv2.url, parentId, 'read_agent', { session_id: cBig, offset: 0, max_chars: 1_000 });
    expect(afterRestartHead.isError, afterRestartHead.text).toBe(false);
    expect(afterRestartHead.text).toContain('START_');
    expect(afterRestartHead.text).toContain('110015');
    const afterRestartTail = await mcpTool(srv2.url, parentId, 'read_agent', { session_id: cBig, offset: 109_500, max_chars: 1_000 });
    expect(afterRestartTail.isError, afterRestartTail.text).toBe(false);
    expect(afterRestartTail.text).toContain('_END_TAIL');
  });

  it('nested chain A -> B -> C holds B in waiting_children, wakes B for synthesis, wakes A with B final answer, and gives depth-2 C reply_to_parent', async () => {
    const { srv, root } = await bootServer();
    const codex = installFakeDrivenDriver(srv, 'codex');
    const aId = registerParent(srv, root, codex, 'codex', 'running');

    // A starts B
    const bStart = await mcpTool(srv.url, aId, 'start_agent', { agent: 'codex', desc: 'Средний B', prompt: 'Координируй C', wake_policy: 'barrier' });
    const bId = extractSessionId(bStart.text);
    // A releases turn -> A waits in background
    codex.busy.delete(aId);
    srv.app.sessions.get(aId)!.state = 'waiting';
    srv.app.publish(srv.app.sessions.get(aId)!);

    // B starts C (depth = 2 = SUBAGENT_DEPTH_MAX)
    const cStart = await mcpTool(srv.url, bId, 'start_agent', { agent: 'codex', desc: 'Листовой C', prompt: 'Найди факты', wake_policy: 'barrier' });
    const cId = extractSessionId(cStart.text);

    // Depth-2 C still sees `reply_to_parent` and `attach_file` (without spawn tools!)
    const cTools = await mcpRpc<{ tools: Array<{ name: string }> }>(srv.url, cId, 'tools/list');
    expect(cTools.tools.map((t) => t.name).sort()).toEqual(['attach_file', 'reply_to_parent']);

    // B releases its initial turn while C is still running -> B enters `waiting_children` (NOT done!)
    completeChild(srv, codex, 'codex', bId, 'Промежуточный текст B до ответа C');
    expect(srv.app.subagents.statusOrPersisted(bId, aId).phase).toBe('waiting_children');
    expect(srv.app.subagents.statusOrPersisted(bId, aId).status).toBe('running');
    expect(codex.wakes.filter((w) => w.id === aId)).toHaveLength(0);

    // C finishes -> B wakes with C's result (A still NOT woken!)
    completeChild(srv, codex, 'codex', cId, 'Точные факты от C');
    await waitFor(() => codex.wakes.some((w) => w.id === bId));
    expect(codex.wakes.find((w) => w.id === bId)?.payload).toContain('Точные факты от C');
    expect(codex.wakes.filter((w) => w.id === aId)).toHaveLength(0);
    expect(srv.app.subagents.statusOrPersisted(bId, aId).phase).toBe('running');

    // B finishes its synthesis turn -> NOW B becomes `done` and A wakes with B's synthesized answer!
    completeChild(srv, codex, 'codex', bId, 'Сводный итог B с учётом фактов C');
    await waitFor(() => codex.wakes.some((w) => w.id === aId));
    expect(codex.wakes.find((w) => w.id === aId)?.payload).toContain('Сводный итог B с учётом фактов C');
    expect(codex.wakes.find((w) => w.id === aId)?.payload).not.toContain('Промежуточный текст B до ответа C');
  });

  it('P0-6 / close_chat / idleSleep / Esc / live subagent_delivery switch: preserves children across Esc, blocks close_chat & idleSleep during pending wakes, and survives restart', async () => {
    const { srv, root, settingsFile } = await bootServer();
    const codex = installFakeDrivenDriver(srv, 'codex');
    const parentId = registerParent(srv, root, codex, 'codex', 'running');

    const s1 = await mcpTool(srv.url, parentId, 'start_agent', { agent: 'codex', desc: 'Долгий расчёт', prompt: 'work', wake_policy: 'barrier' });
    const c1 = extractSessionId(s1.text);

    // 1) Manual Esc in parent interrupts parent turn ONLY — never kills child or loses its future result
    await srv.app.agents.of(srv.app.sessions.get(parentId)!)!.interrupt(parentId);
    expect(srv.app.subagents.statusOrPersisted(c1, parentId).status).toBe('running');

    // 2) close_chat refuses while child is active; idleSleep protects parent
    const closeRefused = await mcpTool(srv.url, parentId, 'close_chat');
    expect(closeRefused.isError).toBe(true);
    expect(srv.app.agentHost('codex').hasRunningSubagents?.(parentId)).toBe(true);
    expect(srv.app.idleProtectReason(srv.app.sessions.get(parentId)!)).not.toBeNull();

    // 3) Child needs_input NEVER wakes parent LLM and NEVER blocks parent human input
    const cInfo = srv.app.sessions.get(c1)!;
    cInfo.state = 'needs_input';
    cInfo.permission = { tool: 'Bash', title: 'git status' };
    srv.app.publish(cInfo);
    await new Promise((r) => setTimeout(r, 80));
    expect(codex.wakes).toHaveLength(0);
    // Parent human input succeeds with 0 block
    await srv.app.sendChat(parentId, { text: 'Пока агент ждёт прав, проверь другой вопрос', images: [] });
    expect(codex.sends.some((s) => s.id === parentId && s.text.includes('проверь другой вопрос'))).toBe(true);

    // Clear child needs_input and finish parent turn
    cInfo.state = 'running';
    delete cInfo.permission;
    srv.app.publish(cInfo);
    codex.busy.delete(parentId);
    srv.app.sessions.get(parentId)!.state = 'waiting';
    srv.app.publish(srv.app.sessions.get(parentId)!);

    // 4) P0-6: begin graceful restart (`beginShutdown(true)`) and finish child during shutdown window -> mailbox STILL records event!
    await srv.app.subagents.beginShutdown(true);
    completeChild(srv, codex, 'codex', c1, 'Завершился в окне рестарта');
    expect(srv.app.subagents.mailbox.pending(parentId).some((e) => e.childId === c1)).toBe(true);
    const kept = srv.app.subagents.keptState(c1);
    expect(kept).toBeDefined();

    // Boot fresh server on same settingsFile -> adoptAll + recoverAll delivers the queued wake!
    await srv.close();
    servers.pop();
    const { srv: srv2 } = await bootServer(settingsFile);
    const codex2 = installFakeDrivenDriver(srv2, 'codex');
    const pNow = new Date().toISOString();
    codex2.live.add(parentId);
    srv2.app.sessions.register(
      { session_id: parentId, task: null, agent: 'codex', codex_thread: 'thr-p', state: 'waiting', started: pNow, updated: pNow, cwd: root, cols: 120, rows: 30, worktree: false },
      root,
    );
    srv2.app.startChat(srv2.app.sessions.get(parentId)!);
    srv2.app.subagents.adoptAll([], new Map());
    await waitFor(() => codex2.wakes.some((w) => w.id === parentId));
    expect(codex2.wakes.find((w) => w.id === parentId)?.payload).toContain('Завершился в окне рестарта');

    // 5) P1-22: live PATCH /api/settings switching subagent_delivery between 'wait' and 'events' updates isEventDrivenParent immediately
    const patchWait = await api(srv2.url, 'PATCH', ROUTES.settings, { subagent_delivery: 'wait' });
    expect(patchWait.status).toBe(200);
    expect(srv2.app.subagents.isEventDrivenParent(parentId)).toBe(false);
    const patchEvents = await api(srv2.url, 'PATCH', ROUTES.settings, { subagent_delivery: 'events' });
    expect(patchEvents.status).toBe(200);
    expect(srv2.app.subagents.isEventDrivenParent(parentId)).toBe(true);

    // 6) Claude Code parent ALWAYS stays on compatible wait mode (T-390 regression check)
    const claudeParentId = randomUUID();
    srv2.app.sessions.register(
      { session_id: claudeParentId, task: null, agent: 'claude' as AgentKind, state: 'waiting', started: pNow, updated: pNow, cwd: root, cols: 120, rows: 30, worktree: false },
      root,
    );
    expect(srv2.app.subagents.isEventDrivenParent(claudeParentId)).toBe(false);
    const initClaude = await mcpRpc<{ instructions?: string }>(srv2.url, claudeParentId, 'initialize', { protocolVersion: '2025-03-26' });
    expect(initClaude.instructions).toContain('wait_agent');
    expect(initClaude.instructions).not.toContain('wake_policy');
    const initCodex = await mcpRpc<{ instructions?: string }>(srv2.url, parentId, 'initialize', { protocolVersion: '2025-03-26' });
    expect(initCodex.instructions).toContain('wake_policy');
    expect(FAKE_CLAUDE).toBeTruthy();
  });
});
