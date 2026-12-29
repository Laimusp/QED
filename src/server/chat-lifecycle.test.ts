/**
 * The chat of a session over the real HTTP and WebSocket of `qed serve` (T-053): boards that opened one chat get the
 * same changes; the http hooks of Claude Code — the text while it is printed (answered at once), a question or the plan
 * held until a board answers; a message of the chat typed into the pty. The journal side is a fake behind the hub's
 * seam (chat/types.ts), the pty a fake that records what is written: no `claude`, no ConPTY.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  CHAT_SESSION_HEADER,
  chatHooks,
  type ChatAgent,
  type ChatItem,
  type ChatJournalState,
  type ChatHistoryResponse,
  type ChatOp,
  type ChatRewindResponse,
  type CommandsResponse,
  type CreateSessionResponse,
  type ErrorResponse,
  type ProfilesResponse,
  type SettingsResponse,
  type Provider,
  type ProvidersResponse,
  type ServerMessage,
  type SessionInfo,
  type ThinkLevel,
} from '../shared/api.js';
import { commit, initTestRepo } from '../shared/git.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { readSession, readTask, writeSession, writeTask } from '../shared/store.js';
import { DONE_MARKER_RE } from '../shared/schema.js';
import { ASK_GONE } from './chat/asks.js';
import { CLEAR_INPUT, ESC_DOUBLE_MS, SEND_NOT_LIVE, SEND_WINDOW_OPEN } from './chat/input.js';
import { ESC_SETTLE_MS } from './chat/journal.js';
import { ESC_TURN_LOOK_MS } from './app.js';
import { REWIND_FILES_CLAUDE, REWIND_GONE, REWIND_NOT_HERE, REWIND_RUNNING, REWIND_STARTING } from './chat/rewind.js';
import { rewindMark } from './chat/rewindmark.js';
import { RewindScreen } from '../../fixtures/claude-rewind.mjs';
import { projectKey } from './chat/paths.js';
import type { CutPoint, JournalChat, JournalChatOptions } from './chat/types.js';
import { CodexRpc } from './codex/rpc.js';
import { CodexSession } from './codex/session.js';
import { createRequestHandler } from './http.js';
import type { PtyManager, PtySpawnOptions } from './pty.js';
import type { Runner } from './runner.js';
import { startServer, type RunningServer } from './serve.js';
import { ProvidersService } from './providers/service.js';
import { fileKeyStore } from './providers/keys.js';
import { writeProviders } from './providers/store.js';

import {
  FAKE_CLAUDE,
  FIXTURES,
  FakeJournal,
  FakePty,
  QUESTIONS,
  api,
  askBody,
  connect,
  is,
  itemIn,
  makeRepo,
  noRunner,
  postAsk,
  putOf,
  sleep,
  waitFor,
  type Conn,
  type Of,
} from './chat-testkit.js';

describe('the chat of a session over HTTP and WebSocket: lifecycle and profiles', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let wsUrl: string;
  let pty: FakePty;
  const journals: FakeJournal[] = [];
  const logs: string[] = [];
  const conns: Conn[] = [];
  const saved = { ...process.env };

  beforeAll(async () => {
    root = makeRepo('qed-чат-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-home-'));
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      log: (l) => void logs.push(l),
      watch: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.push(j);
        return j;
      },
      imageDir: path.join(home, 'images'),
      providers: new ProvidersService({
        settingsFile: path.join(home, 'settings.json'),
        log: (l) => void logs.push(l),
        keys: fileKeyStore(path.join(home, 'provider-keys.json')),
        modelsDev: async () => null,
        keyCommand: (pid) => `qed-test-key ${pid}`,
      }),
      moveSettleMs: 80,
    });
    base = srv.url;
    wsUrl = `${base.replace('http', 'ws')}/ws`;
  });

  afterEach(() => {
    for (const c of conns.splice(0)) c.close();
  });

  afterAll(async () => {
    await srv?.close();
    await srv?.app.staleSettled();
    for (const k of ['QED_CLAUDE_HOME', 'QED_CLAUDE_BIN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  const board = async (): Promise<Conn> => {
    const c = await connect(wsUrl);
    conns.push(c);
    await c.wait(is('state'));
    return c;
  };
  /** A chat without a task opened from the board: its pty (fake), its channel, its journal (fake). */
  const openChat = async (): Promise<{ id: string; journal: FakeJournal }> => {
    const before = journals.length;
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 100, rows: 30 });
    expect(r.status, r.text).toBe(201);
    expect(journals).toHaveLength(before + 1);
    return { id: r.body.session.session_id, journal: journals.at(-1)! };
  };


  it('Esc (T-079): only while Claude works, one per 2 s; a message Claude Code put back makes the session wait for the person', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const stateOf = (m: ServerMessage): m is Of<'session'> => m.type === 'session' && m.session.session_id === id;
    const esc = async () => (await api(base, 'POST', `/api/sessions/${id}/chat`, { key: 'esc' })).status;
    const escs = () => pty.writes.filter((w) => w.id === id && w.data === '\x1b').length;
    // Claude does not work: nothing to stop — in Claude Code a lone Esc then clears the input or opens the rewind
    expect(await esc()).toBe(204);
    expect(escs()).toBe(0);
    expect(journal.escapes).toEqual([]);
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'вопрос' }, state: 'running' });
    expect((await c.wait(stateOf)).session.state).toBe('running');
    expect([await esc(), await esc()]).toEqual([204, 204]);
    expect(escs()).toBe(1);
    expect(journal.escapes).toHaveLength(1);
    // the session waits from the Esc on (T-106: not after the journal) — the second Esc found nothing to stop
    const waits = (await c.wait(stateOf)).session;
    expect(waits.state).toBe('waiting');
    expect(waits).not.toHaveProperty('last_ask');
    // the journal side: Claude Code put the message back into its input — no note, no Stop; it leaves the chat
    const asked = { kind: 'user' as const, id: 'u1', at: new Date(Date.now() - 1_000).toISOString(), text: 'вопрос' };
    journal.push([{ op: 'put', item: asked }]);
    journal.push([{ op: 'del', id: 'u1', back: true }]);
    journal.o.onTakenBack!(asked, journal.escapes[0]);
    await c.wait((m): m is Of<'chat-ops'> => m.type === 'chat-ops' && m.session === id && m.ops.some((o) => o.op === 'del' && o.id === 'u1' && o.back === true));
    await sleep(100);
    expect(c.all.filter(stateOf).map((m) => m.session.state)).toEqual(['running', 'waiting']);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('T-106: the chat’s Esc shows Claude stopped with its answer, not after the journal; a turn from Claude Code’s queue keeps it working', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const stateIs = (st: string) => (m: ServerMessage): m is Of<'session'> => m.type === 'session' && m.session.session_id === id && m.session.state === st;
    const states = () => c.all.filter((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id).map((m) => m.session.state);
    const run = async () => {
      await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'вопрос' }, state: 'running' });
      await c.wait(stateIs('running'));
    };
    const esc = () => api(base, 'POST', `/api/sessions/${id}/chat`, { key: 'esc' });
    // nothing in the journal (Esc before Claude answered): «waits» goes out before the answer to the Esc
    await run();
    // Keep the background read pending through the HTTP reply. Check the actual deadlines:
    // time spent scheduling the HTTP client on a busy machine is outside the Esc handler.
    const background = Promise.withResolvers<boolean>();
    const look = srv.app.chat.turnSince.bind(srv.app.chat);
    const reads = vi.spyOn(srv.app.chat, 'turnSince').mockImplementationOnce(look).mockImplementationOnce(() => background.promise);
    try {
      expect((await esc()).status).toBe(204);
      expect(reads.mock.calls.map(([, , until]) => until - journal.escapes[0])).toEqual([ESC_TURN_LOOK_MS, ESC_SETTLE_MS]);
      expect(readSession(root, id)?.state).toBe('waiting');
      await c.wait(stateIs('waiting'));
    } finally {
      background.resolve(false);
      reads.mockRestore();
    }
    // the note of the Esc, then the message put back: nothing more to tell
    const n = states().length;
    journal.push([{ op: 'put', item: { kind: 'note', id: 'n-esc', at: new Date().toISOString(), note: 'interrupted', text: 'Остановлено' } }]);
    await sleep(100);
    expect(states().slice(n)).toEqual([]);
    // a message waits in Claude Code's queue: it takes it into a new turn — the session works on
    await run();
    journal.push([{ op: 'put', item: { kind: 'user', id: 'q1', at: new Date().toISOString(), text: 'потом', queued: true } }]);
    await sleep(ESC_DOUBLE_MS);
    let m = states().length;
    expect((await esc()).status).toBe(204);
    await sleep(ESC_SETTLE_MS);
    expect(states().slice(m)).toEqual([]);
    journal.push([{ op: 'del', id: 'q1' }]);
    // the journal shows the turn from the queue at once: no «waits» at all
    await sleep(ESC_DOUBLE_MS);
    m = states().length;
    journal.turn = Date.now() + 60_000;
    expect((await esc()).status).toBe(204);
    await sleep(ESC_SETTLE_MS);
    journal.turn = 0;
    expect(states().slice(m)).toEqual([]);
    // shown late (still within ESC_SETTLE_MS): stopped, then working again
    await sleep(ESC_DOUBLE_MS);
    m = states().length;
    const lateTurn = Promise.withResolvers<void>();
    const lateReads = vi
      .spyOn(srv.app.chat, 'turnSince')
      .mockImplementationOnce(look)
      .mockImplementationOnce(async (session, since, _until, also) => {
        await lateTurn.promise;
        return look(session, since, Date.now() + 2_000, also);
      });
    try {
      expect((await esc()).status).toBe(204);
      expect(lateReads.mock.calls.map(([, , until]) => until - journal.escapes.at(-1)!)).toEqual([ESC_TURN_LOOK_MS, ESC_SETTLE_MS]);
      await c.wait(stateIs('waiting'));
      journal.turn = Math.max(Date.now(), journal.escapes.at(-1)! + 1);
      lateTurn.resolve();
      await c.wait(stateIs('running'));
    } finally {
      lateTurn.resolve();
      lateReads.mockRestore();
    }
    expect(states().slice(m)).toEqual(['waiting', 'running']);
    expect(readSession(root, id)?.state).toBe('running');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('the plan: the held PreToolUse gets {}, the PermissionRequest right after — the board’s decision and the mode before the plan', async () => {
    const { id } = await openChat();
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const askOf = async (): Promise<string> => {
      const m = await c.wait((x): x is Of<'chat-ops'> => x.type === 'chat-ops' && x.ops.some((o) => o.op === 'put' && 'ask' in o.item && !!o.item.ask));
      const put = m.ops.find((o) => o.op === 'put' && 'ask' in o.item && !!o.item.ask) as Extract<ChatOp, { op: 'put' }>;
      return (put.item as { ask: string }).ask;
    };
    // the hooks told the session's mode before Shift+Tab took it into plan
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'раз', permission_mode: 'bypassPermissions' }, state: 'running' });
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'два', permission_mode: 'plan' }, state: 'running' });
    const input = { plan: '## План\n1. Сделать', planFilePath: 'C:\\plans\\p.md' };
    // as Claude Code sends it: no call id, by the session (the header here; Claude Code's own id works as well)
    const permission = (headers: Record<string, string>) =>
      api(base, 'POST', '/hook/ask', { session_id: id, transcript_path: 'x.jsonl', permission_mode: 'plan', hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: input }, headers);
    // approved
    let held = postAsk(base, id, askBody(id, 'ExitPlanMode', 'toolu_p1'));
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: await askOf(), approve: true })).status).toBe(204);
    expect((await held).json).toEqual({});
    let r = await permission({ [CHAT_SESSION_HEADER]: id });
    expect(r.status).toBe(200);
    expect(r.ms).toBeLessThan(1000);
    expect(r.body).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] } },
    });
    // taken: a second request is Claude Code's own window
    expect((await permission({ [CHAT_SESSION_HEADER]: id })).body).toEqual({});
    // sent back
    held = postAsk(base, id, askBody(id, 'ExitPlanMode', 'toolu_p2'));
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: await askOf(), approve: false, feedback: 'Без миграции базы' })).status).toBe(204);
    expect((await held).json).toEqual({});
    r = await permission({});
    expect(r.body).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Без миграции базы' } } });
    // to the terminal: nothing waits, Claude Code shows its window
    held = postAsk(base, id, askBody(id, 'ExitPlanMode', 'toolu_p3'));
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: await askOf(), terminal: true })).status).toBe(204);
    expect((await held).json).toEqual({});
    expect((await permission({ [CHAT_SESSION_HEADER]: id })).body).toEqual({});
    // a session without a chat: {} at once
    expect((await api(base, 'POST', '/hook/ask', { session_id: 'нет', hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: input })).body).toEqual({});
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('the live recording of Claude Code 2.1.310 (fixtures/chat/live, the plan, variant d): its bodies get the answers that worked', async () => {
    type Ev = { kind: string; n?: number; body?: Record<string, unknown> | null };
    const rec = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'chat', 'live', 'plan-pretooluse-pass-then-permissionrequest.hooks.json'), 'utf8')) as { events: Ev[] };
    const requests = rec.events.filter((e) => e.kind === 'request');
    const pre = requests.find((e) => e.body?.hook_event_name === 'PreToolUse' && e.body?.tool_name === 'ExitPlanMode')!;
    const perm = requests.find((e) => e.body?.hook_event_name === 'PermissionRequest')!;
    const worked = rec.events.find((e) => e.kind === 'reply' && e.n === perm.n)!.body;
    const { id } = await openChat();
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    // the recorded session started in bypass (its harness knew it; here a hook tells it), then Shift+Tab into plan
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: id, task: null, cwd: root, payload: { source: 'startup', permission_mode: 'bypassPermissions' } });
    const held = postAsk(base, id, pre.body);
    const shown = await c.wait((m): m is Of<'chat-ops'> => is('chat-ops', id)(m) && m.ops.some((o) => o.op === 'put' && o.item.kind === 'plan'));
    const item = (shown.ops.find((o) => o.op === 'put' && o.item.kind === 'plan') as Extract<ChatOp, { op: 'put' }>).item as { ask: string; plan: string };
    expect(item.plan).toBe((pre.body!.tool_input as { plan: string }).plan);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: item.ask, approve: true })).status).toBe(204);
    // the recording answered the PreToolUse with an empty body: the same as {}
    expect((await held).json).toEqual({});
    const r = await api(base, 'POST', '/hook/ask', perm.body, { [CHAT_SESSION_HEADER]: id });
    expect(r.body).toEqual(worked);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('Claude Code drops the held request (Esc): the question loses `ask` on the boards; the answer → 409', async () => {
    const { id } = await openChat();
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const abort = new AbortController();
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_q2'), abort.signal).catch((e: Error) => e);
    const shown = await putOf(c, id, 'toolu_q2');
    const ask = (itemIn(shown, 'toolu_q2') as { ask: string }).ask;
    abort.abort();
    expect(await held).toBeInstanceOf(Error);
    const gone = await putOf(c, id, 'toolu_q2');
    expect(gone.ops).toEqual([{ op: 'put', item: { kind: 'question', id: 'toolu_q2', at: expect.any(String), questions: QUESTIONS } }]);
    const late = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'синий' } });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe(ASK_GONE.question);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('nothing to hold → {} at once: another tool, a session without a chat, a malformed body; the process exits → {} to a held one', async () => {
    const { id } = await openChat();
    const quick = async (body: unknown, headers: Record<string, string> = {}) => {
      const r = await api(base, 'POST', '/hook/ask', body, headers);
      return [r.status, r.text];
    };
    expect(await quick({ ...askBody(id, 'AskUserQuestion', 'toolu_x'), tool_name: 'Bash' }, { [CHAT_SESSION_HEADER]: id })).toEqual([200, '{}']);
    expect(await quick(askBody('нет-такой', 'AskUserQuestion', 'toolu_x'))).toEqual([200, '{}']);
    expect(await quick([1], { [CHAT_SESSION_HEADER]: id })).toEqual([200, '{}']);
    const raw = await fetch(`${base}/hook/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{не json' });
    expect([raw.status, await raw.text()]).toEqual([200, '{}']);
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_q3'));
    await sleep(100);
    pty.exit(id, 0);
    expect((await held).json).toEqual({});
    // an ended session holds nothing more
    expect(await quick(askBody(id, 'AskUserQuestion', 'toolu_q4'), { [CHAT_SESSION_HEADER]: id })).toEqual([200, '{}']);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /api/sessions/:id/chat: the paste, Enter after the pause; Esc; refusals in plain words', async () => {
    const { id } = await openChat();
    const writes = () => pty.writes.filter((w) => w.id === id).map((w) => w.data);
    // Claude Code: Enter of a message → its UserPromptSubmit (a slash command starts no turn: none)
    let pasted = '';
    pty.onWrite = (sid, data) => {
      if (sid !== id) return;
      if (data.startsWith('\x1b[200~')) pasted = data.slice(6, -6).replace(/\r/g, '\n');
      if (data === '\r' && pasted && !pasted.startsWith('/'))
        void api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: pasted }, state: 'running' });
    };
    try {
      const t0 = performance.now();
      const sent = await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'привет\nмир' });
      expect(sent.status, sent.text).toBe(204);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(400);
      // the input cleared by two writes of their own, the paste, Enter after the pause
      expect(writes()).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\x1b[200~привет\rмир\x1b[201~', '\r']);
      // Esc goes while Claude works (T-079): its UserPromptSubmit made the session `running`
      for (let i = 0; i < 50 && readSession(root, id)?.state !== 'running'; i++) await sleep(20);
      expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { key: 'esc' })).status).toBe(204);
      expect(writes().at(-1)).toBe('\x1b');
      // two at once (in whichever order they come): the second message goes after the first arrived
      const [x, y] = await Promise.all([api(base, 'POST', `/api/sessions/${id}/chat`, { text: '/model opus' }), api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'второе' })]);
      expect([x.status, y.status]).toEqual([204, 204]);
      await sleep(200);
      const eight = writes().slice(-8);
      expect([eight[0], eight[1], eight[3], eight[4], eight[5], eight[7]]).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\r', CLEAR_INPUT, CLEAR_INPUT, '\r']);
      expect([eight[2], eight[6]].sort()).toEqual(['\x1b[200~/model opus\x1b[201~', '\x1b[200~второе\x1b[201~']);
      // Claude Code did not take the Enter (no word of the message in 1.5 s): Enter once more, a line in the journal
      pty.onWrite = null;
      const n = writes().length;
      expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'застряло' })).status).toBe(204);
      expect(writes().slice(n)).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\x1b[200~застряло\x1b[201~', '\r']);
      await sleep(1700);
      expect(writes().slice(n)).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\x1b[200~застряло\x1b[201~', '\r', '\r']);
      expect(logs.some((l) => /Enter нажат ещё раз/.test(l))).toBe(true);
    } finally {
      pty.onWrite = null;
    }
    for (const [body, status] of [
      [{}, 400],
      [{ text: '' }, 400],
      [{ text: ' \n\x07 ' }, 400],
      [{ text: 'x'.repeat(100_001) }, 400],
      [{ key: 'enter' }, 400],
      [{ key: 'esc', text: 'x' }, 400],
      [{ text: 5 }, 400],
    ] as const) {
      const r = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/chat`, body);
      expect(r.status, JSON.stringify(body).slice(0, 40)).toBe(status);
      expect(r.body.error).toMatch(/[а-я]/);
    }
    expect((await api(base, 'POST', '/api/sessions/ffffffff-0000-4000-8000-000000000000/chat', { text: 'x' })).status).toBe(404);
    // a window of Claude Code is open in the terminal: no paste, no Enter
    await api(base, 'POST', '/hook', { event: 'notification', session_id: id, task: null, cwd: root, payload: { notification_type: 'permission_prompt' }, state: 'needs_input' });
    const n = writes().length;
    const win = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/chat`, { text: 'да' });
    expect(win.status).toBe(409);
    expect(win.body.error).toBe(SEND_WINDOW_OPEN);
    expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { key: 'esc' })).status).toBe(409);
    expect(writes()).toHaveLength(n);
    // the process is gone
    pty.exit(id, 0);
    const over = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/chat`, { text: 'ещё' });
    expect(over.status).toBe(409);
    expect(over.body.error).toBe(SEND_NOT_LIVE);
    expect(over.body.error).not.toMatch(DONE_MARKER_RE);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /api/sessions/:id/chat with pictures (T-064): files in the folder, the text, then their paths, Enter; refusals', async () => {
    const { id } = await openChat();
    const writes = () => pty.writes.filter((w) => w.id === id).map((w) => w.data);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
    // Claude Code: the prompt carries the marks of the pictures at the end
    let enterCount = 0;
    pty.onWrite = (sid, data) => {
      if (sid !== id || data !== '\r') return;
      enterCount++;
      const prompt = enterCount === 1 ? 'что тут?[Image #1] [Image #2]' : '[Image #1]';
      void api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt }, state: 'running' });
    };
    try {
      const n = writes().length;
      const sent = await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'что тут?', images: [png.toString('base64'), jpg.toString('base64')] });
      expect(sent.status, sent.text).toBe(204);
      const w = writes().slice(n);
      expect(w.slice(0, 3)).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\x1b[200~что тут?\x1b[201~']);
      expect(w.at(-1)).toBe('\r');
      expect(w).toHaveLength(5);
      const paths = w[3].slice(6, -6).split(' ');
      expect(paths).toHaveLength(2);
      expect(paths.map((p) => path.extname(p))).toEqual(['.png', '.jpg']);
      expect(paths.every((p) => path.isAbsolute(p) && p.startsWith(path.join(home, 'images')))).toBe(true);
      expect(fs.readFileSync(paths[0])).toEqual(png);
      expect(fs.readFileSync(paths[1])).toEqual(jpg);
      // pictures only: no paste of text
      const m = writes().length;
      expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { images: [png.toString('base64')] })).status).toBe(204);
      expect(writes().slice(m, m + 2)).toEqual([CLEAR_INPUT, CLEAR_INPUT]);
      expect(writes()[m + 2]).toMatch(/^\x1b\[200~.+\.png\x1b\[201~$/);
    } finally {
      pty.onWrite = null;
    }
    await sleep(100);
    for (const [body, error] of [
      [{ text: 'x', images: 'abc' }, /список строк base64/],
      [{ text: 'x', images: [Buffer.from('BM00').toString('base64')] }, /картинка 1: это не png/],
      [{ text: 'x', images: Array(9).fill(png.toString('base64')) }, /картинок больше 8/],
      [{ key: 'esc', images: [png.toString('base64')] }, /не вместе/],
      [{ images: [] }, /текст/],
    ] as const) {
      const r = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/chat`, body);
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(r.body.error).toMatch(error);
    }
    // the body takes 25 MB of attachments in base64 (CHAT_BODY_BYTES = 35 MB), not more at all
    const big = await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'x'.repeat(36 * 1024 * 1024) });
    expect(big.status).toBe(413);
    // a window open in the terminal: no file is written
    await api(base, 'POST', '/hook', { event: 'notification', session_id: id, task: null, cwd: root, payload: { notification_type: 'permission_prompt' }, state: 'needs_input' });
    const files = fs.readdirSync(path.join(home, 'images'), { recursive: true }).length;
    const win = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/chat`, { text: 'да', images: [png.toString('base64')] });
    expect([win.status, win.body.error]).toEqual([409, SEND_WINDOW_OPEN]);
    expect(fs.readdirSync(path.join(home, 'images'), { recursive: true })).toHaveLength(files);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('the hooks of the chat are the PC’s: a foreign Origin → 403; a body over the limit of an answer → 413', async () => {
    const { id } = await openChat();
    const evil = { Origin: 'http://evil.example' };
    expect((await api(base, 'POST', '/hook/display', { session_id: id, message_id: 'm', index: 0 }, evil)).status).toBe(403);
    expect((await api(base, 'POST', '/hook/ask', askBody(id, 'AskUserQuestion', 'toolu_e'), evil)).status).toBe(403);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: 'x' }, evil)).status).toBe(403);
    expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'x' }, evil)).status).toBe(403);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: 'x'.repeat(1_100_000) })).status).toBe(413);
    // a big plan passes: the ask route takes more than other bodies
    const plan = askBody(id, 'ExitPlanMode', 'toolu_big');
    (plan.tool_input as { plan: string }).plan = 'шаг\n'.repeat(400_000);
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const held = postAsk(base, id, plan);
    const item = itemIn(await putOf(c, id, 'toolu_big'), 'toolu_big') as { plan: string; ask: string };
    expect(item.plan.length).toBe(1_600_000);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: item.ask, approve: true })).status).toBe(204);
    expect((await held).json).toEqual({});
    // the plan's PermissionRequest carries the whole plan too: allow with it
    const perm = await api<{ hookSpecificOutput: { decision: { behavior: string; updatedInput: { plan: string } } } }>(base, 'POST', '/hook/ask', {
      session_id: id,
      hook_event_name: 'PermissionRequest',
      tool_name: 'ExitPlanMode',
      tool_input: plan.tool_input,
    });
    expect(perm.body.hookSpecificOutput.decision.behavior).toBe('allow');
    expect(perm.body.hookSpecificOutput.decision.updatedInput.plan).toHaveLength(1_600_000);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('Node’s own limits do not cut a held question: a server with requestTimeout 0.3 s and headersTimeout 0.2 s holds it past both', async () => {
    const { id } = await openChat();
    const strict = http.createServer({ requestTimeout: 300, headersTimeout: 200, connectionsCheckingInterval: 50, keepAliveTimeout: 200 }, createRequestHandler(srv.app, { staticDir: null, log: () => {} }));
    await new Promise<void>((r) => strict.listen(0, '127.0.0.1', () => r()));
    const strictBase = `http://127.0.0.1:${(strict.address() as { port: number }).port}`;
    try {
      const c = await board();
      c.send({ type: 'chat-open', session: id });
      await c.wait(is('chat', id));
      const held = postAsk(strictBase, id, askBody(id, 'AskUserQuestion', 'toolu_t'));
      const ask = (itemIn(await putOf(c, id, 'toolu_t'), 'toolu_t') as { ask: string }).ask;
      await sleep(750);
      expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'красный' } })).status).toBe(204);
      const r = await held;
      expect(r.status).toBe(200);
      expect((r.json as { hookSpecificOutput: { updatedInput: { answers: unknown } } }).hookSpecificOutput.updatedInput.answers).toEqual({ 'Какой цвет?': 'красный' });
    } finally {
      strict.closeAllConnections();
      await new Promise<void>((r) => strict.close(() => r()));
      await api(base, 'DELETE', `/api/sessions/${id}`);
    }
  });

  it('a board that cannot keep up gets a snapshot once its buffer empties, not a gap', async () => {
    // (kept last: it fills the socket buffers)
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const ws = new WebSocket(wsUrl);
    const got: ServerMessage[] = [];
    ws.on('message', (d) => got.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({ type: 'chat-open', session: id }));
    const until = async (pred: () => boolean, ms = 20_000) => {
      for (const end = Date.now() + ms; !pred(); await sleep(20)) if (Date.now() > end) throw new Error('не дождался');
    };
    await until(() => got.some(is('chat', id)));
    const first = got.find(is('chat', id))!.snapshot.seq;
    // the board stops reading; 40 changes of 1 MB each fill the server's buffer past its limit
    (ws as unknown as { _socket: { pause(): void; resume(): void } })._socket.pause();
    const big = 'ж'.repeat(512 * 1024);
    for (let i = 0; i < 40; i++) {
      journal.push([{ op: 'put', item: { kind: 'text', id: 'big', at: 't', text: `${i}${big}` } }]);
      await sleep(5);
    }
    const last = first + 40;
    (ws as unknown as { _socket: { resume(): void } })._socket.resume();
    await until(() => got.filter(is('chat', id)).some((m) => m.snapshot.seq === last));
    const ops = got.filter(is('chat-ops', id)).map((m) => m.seq);
    // the changes it got are in order with no gap, then the snapshot covers the rest
    expect(ops).toEqual(ops.map((_, i) => first + 1 + i));
    expect(ops.length).toBeLessThan(40);
    const snap = got.filter(is('chat', id)).at(-1)!.snapshot;
    expect(snap.items.find((i) => i.id === 'big')).toMatchObject({ text: `39${big}` });
    ws.close();
    await api(base, 'DELETE', `/api/sessions/${id}`);
  }, 60_000);

  it('a past chat (T-060): named from its journal, listed after its tab closed, continued under the same id by --resume', async () => {
    const until = async (pred: () => Promise<boolean> | boolean, ms = 10_000) => {
      for (const end = Date.now() + ms; !(await pred()); await sleep(20)) if (Date.now() > end) throw new Error('не дождался');
    };
    const c = await board();
    const { id } = await openChat();
    // Claude Code wrote the person's message and its name for the chat into the journal
    const file = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
    fs.writeFileSync(
      file,
      line({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: 'Как устроен сервер?' }, uuid: 'u1', timestamp: '2026-10-25T10:00:00.000Z' }) +
        line({ type: 'ai-title', aiTitle: 'Устройство сервера', sessionId: id }),
    );
    // the end of the turn: the board gets the chat's name with the session
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    await c.wait((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id && m.session.chat_title === 'Устройство сервера');
    const list = async () => (await api<ChatHistoryResponse>(base, 'GET', '/api/chats')).body.chats;
    expect((await list()).find((x) => x.session_id === id)).toMatchObject({ title: 'Устройство сервера', state: 'waiting' });
    // the tab closed: the registry forgets the session, the list keeps the chat
    expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
    await until(async () => (await list()).find((x) => x.session_id === id)?.state === 'ended');
    // continued: Claude Code resumes it under the same id, with the board's hooks; its name comes along
    const spawnedBefore = pty.spawned.length;
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id.toUpperCase(), cols: 90, rows: 20 });
    expect(r.status, r.text).toBe(201);
    expect(r.body.session).toMatchObject({ session_id: id, task: null, chat: true, state: 'starting', cwd: root, cols: 90, rows: 20, chat_title: 'Устройство сервера' });
    expect(pty.spawned).toHaveLength(spawnedBefore + 1);
    const args = pty.spawned.at(-1)!.args;
    expect(args.slice(-4, -2)).toEqual(['--resume', id]);
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toMatchObject({ hooks: chatHooks(srv.port) });
    expect(pty.spawned.at(-1)!.env.QED_SESSION).toBe(id);
    expect(readSession(root, id)).toMatchObject({ session_id: id, task: null, state: 'starting' });
    // Claude Code shows the conversation and waits: its SessionStart (source resume) is no work begun
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: id, task: null, cwd: root, payload: { source: 'resume' }, state: 'running' });
    expect((await list()).find((x) => x.session_id === id)?.state).toBe('waiting');
    // asked again (a second board, a double tap): the live chat as it is, no second Claude Code
    const again = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id });
    expect(again.status).toBe(200);
    expect(pty.spawned).toHaveLength(spawnedBefore + 1);
    // refused: not an id; no journal of this project
    expect((await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: null, resume: '../x' })).status).toBe(400);
    const none = await api<ErrorResponse>(base, 'POST', '/api/sessions', { task: null, resume: '99999999-9999-4999-8999-999999999999' });
    expect(none.status).toBe(404);
    expect(none.body.error).toMatch(/^чат без задачи: чат не найден/);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('names a chat through the background command once and shows a later manual name', async () => {
    const { id } = await openChat();
    const file = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (value: object) => JSON.stringify(value) + '\n';
    fs.writeFileSync(file, line({ type: 'ai-title', aiTitle: 'Имя программы' }));
    const hook = (event: string, payload: object) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state: 'waiting' });
    const received: string[] = [];
    const run = vi.spyOn(noRunner, 'run').mockImplementation(async (args, opts) => {
      if (args.at(-1) !== 'chat-title') return { code: 2, stdout: '', stderr: 'нет CLI в этом тесте' };
      received.push(opts?.stdin ?? '');
      return { code: 0, stdout: JSON.stringify({ title: 'Имя от доски' }), stderr: '' };
    });
    try {
      await hook('user-prompt-submit', { prompt: '/model' });
      await hook('user-prompt-submit', { prompt: 'Обсудим доску' });
      await hook('user-prompt-submit', { prompt: 'Ещё один вопрос' });
      await expect.poll(() => srv.app.sessions.get(id)?.chat_title).toBe('Имя от доски');
      expect(received).toEqual(['Обсудим доску']);
      fs.appendFileSync(file, line({ type: 'custom-title', customTitle: 'Имя вручную' }));
      await hook('stop', {});
      await expect.poll(() => srv.app.sessions.get(id)?.chat_title).toBe('Имя вручную');
    } finally {
      run.mockRestore();
      await api(base, 'DELETE', `/api/sessions/${id}`);
    }
  });
  it('T-253: a chat on Antigravity is named by the background command after its conversation; a name kept by QED wins', async () => {
    const { id } = await openChat();
    const conv = 'dddddddd-0000-4000-8000-000000500083';
    // as its driver leaves it: the session on agy with its conversation
    const info = srv.app.sessions.get(id)!;
    info.agent = 'antigravity';
    info.agy_session = conv;
    const hook = (event: string, payload: object) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state: 'waiting' });
    const received: string[] = [];
    const run = vi.spyOn(noRunner, 'run').mockImplementation(async (args, opts) => {
      if (args.at(-1) !== 'chat-title') return { code: 2, stdout: '', stderr: 'нет CLI в этом тесте' };
      received.push(opts?.stdin ?? '');
      return { code: 0, stdout: JSON.stringify({ title: 'Утечка памяти' }), stderr: '' };
    });
    try {
      await hook('user-prompt-submit', { prompt: 'Найди утечку памяти' });
      await expect.poll(() => srv.app.sessions.get(id)?.chat_title).toBe('Утечка памяти');
      expect(received).toEqual(['Найди утечку памяти']);
      // the name is kept by the conversation, not by the session
      expect(fs.readFileSync(path.join(home, 'chat-titles', `${conv}.txt`), 'utf8')).toBe('Утечка памяти');
      srv.app.chatTitles.saveManual(conv, 'Моё имя');
      await hook('stop', {});
      await expect.poll(() => srv.app.sessions.get(id)?.chat_title).toBe('Моё имя');
    } finally {
      run.mockRestore();
      await api(base, 'DELETE', `/api/sessions/${id}`);
    }
  });
  it('a model profile (T-081): kept by the settings; the chat goes on with it in a new Claude Code — the same pty, the same conversation, no end on the way', async () => {
    const c = await board();
    const empty = await api<ProfilesResponse>(base, 'GET', '/api/profiles');
    expect(empty.status, empty.text).toBe(200);
    expect(empty.body).toEqual({ profiles: [], dir: path.join(home, 'profiles') });
    const bad = await api<ErrorResponse>(base, 'POST', '/api/profiles', { name: ' ', model: 'opus', prompt: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('профиль: нужно название профиля');
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'Opus 4.8 открытый', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles[0];
    const file = path.join(home, 'profiles', `${p.id}.md`);
    expect(fs.readFileSync(file, 'utf8')).toBe('Отвечай прямо.');
    const hook = (event: string, payload: Record<string, unknown>, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state });
    const switchTo = (body: Record<string, unknown>) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/profile`, body);
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

    const { id } = await openChat();
    await hook('session-start', { source: 'startup' }, 'running');
    // while Claude works: refused with what to do, nothing restarted
    await hook('user-prompt-submit', { prompt: 'привет' }, 'running');
    // the first message is in Claude Code's journal: the conversation goes on with `--resume`
    const begun = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(begun), { recursive: true });
    fs.writeFileSync(begun, JSON.stringify({ type: 'user', message: { role: 'user', content: 'привет' }, uuid: 'u0', timestamp: '2026-10-29T09:59:00.000Z' }) + '\n');
    const before = pty.spawned.length;
    const busy = await switchTo({ profile: p.id });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe('чат без задачи: Claude работает → дождись ответа или останови его, потом меняй профиль');
    await hook('stop', { last_assistant_message: 'Привет.' }, 'waiting');
    expect((await switchTo({ profile: 'ffffffff' })).status).toBe(404);
    expect((await switchTo({ profile: '../x' })).status).toBe(400);
    expect(pty.spawned).toHaveLength(before);

    const seen = c.all.length;
    const r = await switchTo({ profile: p.id });
    expect(r.status, r.text).toBe(200);
    expect(r.body.session).toMatchObject({ session_id: id, profile: p.id, prompt_fresh: true, state: 'starting' });
    expect(pty.wasKilled(id)).toBe(true);
    expect(pty.spawned).toHaveLength(before + 1);
    const next = pty.spawned.at(-1)!;
    expect(next.id).toBe(id);
    expect(flag(next.args, '--resume')).toBe(id);
    expect(flag(next.args, '--model')).toBe('claude-opus-4-8');
    expect(flag(next.args, '--append-system-prompt-file')).toBe(file);
    expect(flag(next.args, '--system-prompt-snapshot')).toBe('off');
    expect(next.env.QED_SESSION).toBe(id);
    // its subagents (T-153): the session's model, forced; the profile's instructions at each start but a fork's
    expect(next.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe('1');
    expect(next.env.CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP).toBe('1');
    const subagent = (agent_type: string, headers: Record<string, string> = { [CHAT_SESSION_HEADER]: id }) =>
      api<{ hookSpecificOutput?: { hookEventName: string; additionalContext: string } }>(base, 'POST', '/hook/subagent', { session_id: id, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type }, headers);
    const told = await subagent('Explore');
    expect(told.status, told.text).toBe(200);
    expect(told.body.hookSpecificOutput?.hookEventName).toBe('SubagentStart');
    expect(told.body.hookSpecificOutput?.additionalContext).toContain('профиль «Opus 4.8 открытый»');
    expect(told.body.hookSpecificOutput?.additionalContext).toMatch(/\n\nОтвечай прямо\.$/);
    // no header: the session id of the input names it
    expect((await subagent('general-purpose', {})).body.hookSpecificOutput?.additionalContext).toContain('Отвечай прямо.');
    expect((await subagent('fork')).text).toBe('{}');
    expect((await api(base, 'POST', '/hook/subagent', { session_id: id, hook_event_name: 'Stop' }, { [CHAT_SESSION_HEADER]: id })).text).toBe('{}');
    expect((await subagent('Explore', { [CHAT_SESSION_HEADER]: 'nobody' })).text).toBe('{}');
    expect((await api(base, 'GET', '/hook/subagent')).status).toBe(405);
    expect(readSession(root, id)).toMatchObject({ profile: p.id, prompt_fresh: true });
    // no end on the way: the boards saw it start again, never end
    const states = c.all
      .slice(seen)
      .filter((m): m is Extract<ServerMessage, { type: 'session' }> => m.type === 'session' && m.session.session_id === id)
      .map((m) => m.session.state);
    expect(states).toContain('starting');
    expect(states).not.toContain('ended');
    await hook('session-start', { source: 'resume' }, 'running');
    // the same profile again: nothing to do
    expect((await switchTo({ profile: p.id })).status).toBe(200);
    expect(pty.spawned).toHaveLength(before + 1);

    // back to a plain model: its --model, no instructions, and still not the recorded system prompt
    const back = await switchTo({ profile: null, model: 'opus' });
    expect(back.status, back.text).toBe(200);
    expect(back.body.session.profile).toBeUndefined();
    const plain = pty.spawned.at(-1)!.args;
    expect(plain).not.toContain('--append-system-prompt-file');
    expect(flag(plain, '--model')).toBe('opus');
    expect(flag(plain, '--system-prompt-snapshot')).toBe('off');
    // no profile: the subagents still go on the session's model, without instructions of anyone's
    expect(pty.spawned.at(-1)!.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe('1');
    expect((await subagent('Explore')).text).toBe('{}');
    await hook('session-start', { source: 'resume' }, 'running');

    // on the profile, the tab closed, continued later: the profile and the fresh prompt come along
    expect((await switchTo({ profile: p.id })).status).toBe(200);
    await hook('session-start', { source: 'resume' }, 'running');
    expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
    const journal = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ type: 'user', message: { role: 'user', content: 'привет' }, uuid: 'u1', timestamp: '2026-10-29T10:00:00.000Z' }) + '\n');
    const goOn = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id });
    expect(goOn.status, goOn.text).toBe(201);
    expect(goOn.body.session).toMatchObject({ profile: p.id, prompt_fresh: true });
    expect(flag(pty.spawned.at(-1)!.args, '--append-system-prompt-file')).toBe(file);
    expect(flag(pty.spawned.at(-1)!.args, '--system-prompt-snapshot')).toBe('off');

    // renamed, then removed: its file goes; the next launch is without it
    const renamed = await api<ProfilesResponse>(base, 'PUT', `/api/profiles/${p.id}`, { name: 'Прямой', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' });
    expect(renamed.body.profiles.map((x) => x.name)).toEqual(['Прямой']);
    expect((await api<ProfilesResponse>(base, 'DELETE', `/api/profiles/${p.id}`)).body.profiles).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect((await api(base, 'DELETE', `/api/profiles/${p.id}`)).status).toBe(404);
    expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
    const after = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id });
    expect(after.status, after.text).toBe(201);
    expect(after.body.session.profile).toBeUndefined();
    expect(pty.spawned.at(-1)!.args).not.toContain('--append-system-prompt-file');
    expect(flag(pty.spawned.at(-1)!.args, '--system-prompt-snapshot')).toBe('off');
    expect(logs.some((l) => l.includes('профиля сессии больше нет в настройках'))).toBe(true);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });
  it('a style of answers (T-223): a new chat starts in the board\'s; the buttons go on with the conversation in another — the same pty, `--resume`, the recorded prompt off; a conversation from before the styles keeps Claude Code\'s own', async () => {
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const outputStyle = (args: string[]) => (JSON.parse(flag(args, '--settings') ?? '{}') as { outputStyle?: string }).outputStyle;
    const journalOf = (sid: string) => {
      const file = path.join(home, 'projects', projectKey(root), `${sid}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'привет' }, uuid: 'u0', timestamp: '2026-11-13T09:59:00.000Z' }) + '\n');
    };
    // no explicit preset: keep the user’s own style
    const first = await openChat();
    expect(outputStyle(pty.spawned.at(-1)!.args)).toBeUndefined();
    expect(readSession(root, first.id)?.answer_style).toBe('default');
    expect((await api(base, 'DELETE', `/api/sessions/${first.id}`)).status).toBe(200);
    expect((await api(base, 'PATCH', '/api/settings', { answer_style: 'adhd' })).status).toBe(200);
    try {
      const { id } = await openChat();
      expect(outputStyle(pty.spawned.at(-1)!.args)).toBe('SDVG');
      const hook = (event: string, payload: Record<string, unknown>, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state });
      const switchTo = (style: unknown) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/style`, { style });
      await hook('session-start', { source: 'startup' }, 'running');
      await hook('user-prompt-submit', { prompt: 'привет' }, 'running');
      journalOf(id);
      const before = pty.spawned.length;
      // while Claude works: refused with what to do, nothing restarted
      const busy = await switchTo('default');
      expect(busy.status).toBe(409);
      expect(busy.body.error).toBe('чат без задачи: Claude работает → дождись ответа или останови его, потом меняй стиль');
      expect((await switchTo('Sut')).status).toBe(400);
      await hook('stop', { last_assistant_message: 'Привет.' }, 'waiting');
      // the same style again: nothing to do
      expect((await switchTo('adhd')).status).toBe(200);
      expect(pty.spawned).toHaveLength(before);

      const r = await switchTo('default');
      expect(r.status, r.text).toBe(200);
      expect(r.body.session).toMatchObject({ session_id: id, answer_style: 'default', prompt_fresh: true, state: 'starting' });
      expect(pty.wasKilled(id)).toBe(true);
      expect(pty.spawned).toHaveLength(before + 1);
      const next = pty.spawned.at(-1)!;
      expect(next.id).toBe(id);
      expect(flag(next.args, '--resume')).toBe(id);
      expect(outputStyle(next.args)).toBeUndefined();
      // the style is a part of the system prompt Claude Code recorded on the first request
      expect(flag(next.args, '--system-prompt-snapshot')).toBe('off');
      expect(next.env.QED_SESSION).toBe(id);
      expect(readSession(root, id)).toMatchObject({ answer_style: 'default', prompt_fresh: true });
      expect(logs.some((l) => l.includes(`разговор ${id} продолжается в стиле «Обычный»`))).toBe(true);
      await hook('session-start', { source: 'resume' }, 'running');

      // closed, continued later: its own style, not the board's
      expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
      const goOn = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id });
      expect(goOn.status, goOn.text).toBe(201);
      expect(goOn.body.session).toMatchObject({ answer_style: 'default', prompt_fresh: true });
      expect(outputStyle(pty.spawned.at(-1)!.args)).toBeUndefined();
      expect(flag(pty.spawned.at(-1)!.args, '--system-prompt-snapshot')).toBe('off');
      expect((await api(base, 'DELETE', `/api/sessions/${id}`)).status).toBe(200);
      // a closed one is gone: nothing to restart
      expect((await switchTo('sut')).status).toBe(404);

      // a conversation from before the styles (no style in its file): it goes on with Claude Code's own, as it was started
      const old = '11111111-2222-4333-8444-555555555555';
      journalOf(old);
      const past = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: old });
      expect(past.status, past.text).toBe(201);
      expect(past.body.session.answer_style).toBeUndefined();
      expect(outputStyle(pty.spawned.at(-1)!.args)).toBeUndefined();
      await api(base, 'DELETE', `/api/sessions/${old}`);
    } finally {
      await api(base, 'PATCH', '/api/settings', { answer_style: 'default' });
    }
  });
  it('a new chat while its Claude Code starts (T-152): a profile or a plain model is a new launch at once, a message meanwhile waits for it, after a message — no new launch', async () => {
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'Быстрый', model: 'claude-opus-4-8', prompt: 'Отвечай коротко.' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles.find((x) => x.name === 'Быстрый')!;
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const { id } = await openChat();
    const switchTo = (body: Record<string, unknown>) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/profile`, body);
    const writes = () => pty.writes.filter((w) => w.id === id).map((w) => w.data);
    // no SessionStart yet: Claude Code starts, nothing was said — the profile goes by a new launch of the same id
    expect(readSession(root, id)?.state).toBe('starting');
    const before = pty.spawned.length;
    const r = await switchTo({ profile: p.id });
    expect(r.status, r.text).toBe(200);
    expect(r.body.session).toMatchObject({ session_id: id, profile: p.id, state: 'starting' });
    expect(r.body.session.prompt_fresh).toBeUndefined();
    const next = pty.spawned.at(-1)!;
    expect(pty.spawned).toHaveLength(before + 1);
    expect(flag(next.args, '--session-id')).toBe(id);
    expect(next.args).not.toContain('--resume');
    expect(next.args).not.toContain('--system-prompt-snapshot');
    expect(flag(next.args, '--model')).toBe('claude-opus-4-8');
    // a plain model while it starts again, and one with no profile to leave: a launch with --model, nothing typed into
    // its input (`/model` would become Claude Code's default for every new session)
    const plain = await switchTo({ profile: null, model: 'sonnet' });
    expect(plain.status, plain.text).toBe(200);
    expect(plain.body.session.profile).toBeUndefined();
    expect(flag(pty.spawned.at(-1)!.args, '--model')).toBe('sonnet');
    expect((await switchTo({ profile: null, model: 'opus' })).status).toBe(200);
    expect(flag(pty.spawned.at(-1)!.args, '--model')).toBe('opus');
    expect(pty.spawned).toHaveLength(before + 3);
    // its SessionStart came: Claude waits, the conversation has no word — a plain model is still a launch
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: id, task: null, cwd: root, payload: { source: 'startup' }, state: 'running' });
    expect((await switchTo({ profile: null, model: 'haiku' })).status).toBe(200);
    expect(flag(pty.spawned.at(-1)!.args, '--model')).toBe('haiku');
    expect(writes()).toEqual([]);

    // a message sent while the old Claude Code closes: no refusal — it goes to the new one once it runs
    pty.holdKills = true;
    try {
      const spawned = pty.spawned.length;
      const switching = switchTo({ profile: p.id });
      await sleep(100);
      expect(pty.spawned).toHaveLength(spawned);
      let sentAt = 0;
      const sending = api(base, 'POST', `/api/sessions/${id}/chat`, { text: '/compact' }).then((x) => ((sentAt = performance.now()), x));
      await sleep(100);
      expect(writes()).toEqual([]);
      const exitAt = performance.now();
      pty.exit(id, 0);
      expect((await switching).status).toBe(200);
      expect((await sending).status).toBe(204);
      expect(sentAt).toBeGreaterThan(exitAt);
      expect(pty.spawned).toHaveLength(spawned + 1);
      expect(flag(pty.spawned.at(-1)!.args, '--model')).toBe('claude-opus-4-8');
      expect(writes()).toEqual([CLEAR_INPUT, CLEAR_INPUT, '\x1b[200~/compact\x1b[201~', '\r']);
    } finally {
      pty.holdKills = false;
    }
    // the message sits in the input of the starting Claude Code, in no journal yet: a new launch would lose it
    const late = await switchTo({ profile: null, model: 'sonnet' });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('чат без задачи: сообщение уже ушло в Claude Code → меняй профиль, когда Claude ответит');
    expect(pty.spawned.at(-1)!.id).toBe(id);
    await api(base, 'DELETE', `/api/sessions/${id}`);

    // a chat started with its first message (a skill): it starts with it — no new launch
    const withPrompt = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 100, rows: 30, prompt: '/qed-release' });
    expect(withPrompt.status, withPrompt.text).toBe(201);
    const sid = withPrompt.body.session.session_id;
    const busy = await api<ErrorResponse>(base, 'POST', `/api/sessions/${sid}/profile`, { profile: p.id });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe('чат без задачи: Claude Code ещё запускается → подожди пару секунд');
    await api(base, 'DELETE', `/api/sessions/${sid}`);
    expect((await api(base, 'DELETE', `/api/profiles/${p.id}`)).status).toBe(200);
  });
  it('a profile on a model provider (T-134): the session goes on with the provider’s address, model and level; the key only through the key command', async () => {
    await board();
    const settingsFile = path.join(home, 'settings.json');
    const model = {
      id: 'deepseek/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      context: 1_048_576,
      output: 393_216,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['off', 'low', 'high', 'max'] as ThinkLevel[],
      default_level: 'high' as ThinkLevel,
      sources: {},
      edited: [],
    };
    const prov = (id: string, over: Partial<Provider> = {}): Provider => ({
      id,
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api',
      service: 'openrouter',
      format: 'anthropic',
      key_hint: 'sk-or-v1-…beef',
      currency: 'USD',
      proxy: false,
      sticky: true,
      strict: false,
      body: { provider: { order: ['wafer'] } },
      headers: {},
      models: [model],
      missing: [],
      notes: [],
      checked_at: null,
      ...over,
    });
    writeProviders(settingsFile, [prov('or000001'), prov('oa000001', { name: 'OpenAI', format: 'openai-chat' }), prov('gc000001', { name: 'GigaChat', format: 'openai-chat', service: 'gigachat' })]);
    const listed = await api<ProvidersResponse>(base, 'GET', '/api/providers');
    expect(listed.status, listed.text).toBe(200);
    expect(listed.body.providers.map((x) => x.id)).toEqual(['or000001', 'oa000001', 'gc000001']);

    // a profile is checked by the provider's models and the model's levels; the OpenAI format goes through the
    // translator (T-139), a service it cannot take is refused
    const noLevel = await api<ErrorResponse>(base, 'POST', '/api/profiles', { name: 'DS', model: model.id, prompt: '', provider: 'or000001', level: 'medium' });
    expect(noLevel.status).toBe(400);
    expect(noLevel.body.error).toBe('профиль: уровня «средняя» нет у DeepSeek V4.1 Flash → выбери из её уровней');
    const unfit = await api<ErrorResponse>(base, 'POST', '/api/profiles', { name: 'Гига', model: model.id, prompt: '', provider: 'gc000001' });
    expect(unfit.status).toBe(400);
    expect(unfit.body.error).toMatch(/GigaChat: переходник его пока не берёт/);
    const viaBridge = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'GPT', model: model.id, prompt: '', provider: 'oa000001' });
    expect(viaBridge.status, viaBridge.text).toBe(200);
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'DeepSeek дёшево', model: model.id, prompt: '', provider: 'or000001', level: 'max' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles.find((x) => x.name === 'DeepSeek дёшево')!;
    expect(p).toMatchObject({ provider: 'or000001', level: 'max', model: model.id });

    const { id } = await openChat();
    const hook = (event: string, payload: Record<string, unknown>, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state });
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    await hook('session-start', { source: 'startup' }, 'running');
    await hook('stop', { last_assistant_message: 'Привет.' }, 'waiting');
    const savedToken = process.env.ANTHROPIC_AUTH_TOKEN;
    const savedWorkflow = process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL;
    process.env.ANTHROPIC_AUTH_TOKEN = 'a-token-of-the-server';
    // the server's own choice of the workflow agents' model would win over the force (T-153)
    process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL = 'haiku';
    try {
      const r = await api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/profile`, { profile: p.id });
      expect(r.status, r.text).toBe(200);
      // no word yet, no journal: not `--resume` (Claude Code would exit at once) but the same id anew, no recorded prompt to drop
      expect(r.body.session.prompt_fresh).toBeUndefined();
    } finally {
      if (savedToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = savedToken;
      if (savedWorkflow === undefined) delete process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL;
      else process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL = savedWorkflow;
    }
    const next = pty.spawned.at(-1)!;
    expect(next.id).toBe(id);
    expect(next.args).not.toContain('--resume');
    expect(flag(next.args, '--session-id')).toBe(id);
    expect(next.args).not.toContain('--system-prompt-snapshot');
    expect(flag(next.args, '--model')).toBe(model.id);
    expect(JSON.parse(flag(next.args, '--settings')!).apiKeyHelper).toBe('qed-test-key or000001');
    expect(next.env).toMatchObject({
      ANTHROPIC_BASE_URL: `${base}/llm/or000001`,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_SONNET_MODEL: model.id,
      CLAUDE_CODE_SUBAGENT_MODEL: model.id,
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
      CLAUDE_CODE_EFFORT_LEVEL: 'max',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
      QED_SESSION: id,
    });
    expect(next.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(next.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL).toBeUndefined();
    // a profile without instructions: its subagents get none
    expect((await api(base, 'POST', '/hook/subagent', { session_id: id, hook_event_name: 'SubagentStart', agent_type: 'Explore' }, { [CHAT_SESSION_HEADER]: id })).text).toBe('{}');
    // T-417: Anthropic provider routes through QED's local Bridge, which injects body/sticky server-side
    expect(next.env.ANTHROPIC_CUSTOM_HEADERS).toBe(`x-qed-session: ${id}`);
    await hook('session-start', { source: 'resume' }, 'running');
    await hook('stop', { last_assistant_message: 'Ок.' }, 'waiting');

    // the provider under a profile is not removed; without a key the session is not moved there
    const del = await api<ErrorResponse>(base, 'DELETE', '/api/providers/or000001');
    expect(del.status).toBe(409);
    expect(del.body.error).toBe('на провайдере профиль «DeepSeek дёшево» → сначала смени в нём модель или удали профиль');
    const back = await api<CreateSessionResponse>(base, 'POST', `/api/sessions/${id}/profile`, { profile: null, model: 'opus' });
    expect(back.status, back.text).toBe(200);
    expect(pty.spawned.at(-1)!.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(JSON.parse(flag(pty.spawned.at(-1)!.args, '--settings')!).apiKeyHelper).toBeUndefined();
    await hook('session-start', { source: 'resume' }, 'running');
    await hook('stop', { last_assistant_message: 'Ок.' }, 'waiting');
    writeProviders(settingsFile, [prov('or000001', { key_hint: null }), prov('oa000001', { name: 'OpenAI', format: 'openai-chat' })]);
    const keyless = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/profile`, { profile: p.id });
    expect(keyless.status).toBe(409);
    expect(keyless.body.error).toBe('чат без задачи: OpenRouter: ключ не задан → впиши ключ в настройках провайдера');
    await api(base, 'DELETE', `/api/profiles/${p.id}`);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('the model of the board’s sessions (T-211): a profile — every new chat starts on it as if picked in the menu; a model of Claude Code — ANTHROPIC_MODEL of a launch without a profile', async () => {
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'Опус по умолчанию', model: 'claude-opus-4-8', prompt: 'Отвечай по делу.' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles.find((x) => x.name === 'Опус по умолчанию')!;
    const set = (body: Record<string, unknown>) => api<SettingsResponse & ErrorResponse>(base, 'PATCH', '/api/settings', body);
    try {
      const chosen = await set({ chat_profile: p.id });
      expect(chosen.status, chosen.text).toBe(200);
      expect(chosen.body.settings).toMatchObject({ chat_profile: p.id, chat_model: null });
      const a = await openChat();
      const first = pty.spawned.at(-1)!;
      expect(flag(first.args, '--session-id')).toBe(a.id);
      expect(flag(first.args, '--model')).toBe('claude-opus-4-8');
      expect(flag(first.args, '--append-system-prompt-file')).toBe(path.join(home, 'profiles', `${p.id}.md`));
      expect(first.args).not.toContain('--system-prompt-snapshot');
      expect(first.env.ANTHROPIC_MODEL).toBeUndefined();
      expect(readSession(root, a.id)).toMatchObject({ profile: p.id });
      await api(base, 'DELETE', `/api/sessions/${a.id}`);

      // a model of Claude Code: no flag, the variable — a conversation gone on with gets it too; the profile is cleared
      const plain = await set({ chat_model: 'sonnet' });
      expect(plain.body.settings).toMatchObject({ chat_model: 'sonnet', chat_profile: null });
      const b = await openChat();
      const second = pty.spawned.at(-1)!;
      expect(second.args).not.toContain('--model');
      expect(second.env.ANTHROPIC_MODEL).toBe('sonnet');
      expect(readSession(root, b.id)?.profile).toBeUndefined();
      await api(base, 'DELETE', `/api/sessions/${b.id}`);

      // refused in words: a profile the settings do not have
      const gone = await set({ chat_profile: 'ffffffff' });
      expect(gone.status).toBe(400);
      expect(gone.body.error).toBe('настройки: такого профиля или модели провайдера нет — их удалили в настройках → выбери другую модель');

      // the profile removed after it was chosen: the chat starts on Claude Code's own model, a notice says why
      expect((await set({ chat_profile: p.id })).status).toBe(200);
      expect((await api(base, 'DELETE', `/api/profiles/${p.id}`)).status).toBe(200);
      const c = await openChat();
      expect(pty.spawned.at(-1)!.args).not.toContain('--model');
      expect(readSession(root, c.id)?.profile).toBeUndefined();
      await api(base, 'DELETE', `/api/sessions/${c.id}`);
    } finally {
      await set({ chat_model: null, chat_profile: null });
    }
  });

  it('chats without a project (T-200): by the setting a new chat opens in QED’s folder of them, moves into a project and back with its journal, an ended one only moves', async () => {
    const loose = path.join(home, 'chats');
    const journalIn = (dir: string, id: string) => path.join(home, 'projects', projectKey(dir), `${id}.jsonl`);
    const hook = (id: string, cwd: string, event: string, payload: Record<string, unknown>, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd, payload, state });
    const move = (id: string, to: string | null) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/move`, { to });
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const state = async () => (await api<{ sessions: SessionInfo[] }>(base, 'GET', '/api/state')).body.sessions;
    // off by default: a new chat opens in the project, as before
    const before = await openChat();
    expect(pty.spawned.at(-1)!.cwd).toBe(root);
    await api(base, 'DELETE', `/api/sessions/${before.id}`);
    expect((await api(base, 'PATCH', '/api/settings', { chat_loose: true })).status).toBe(200);
    try {
      const { id, journal } = await openChat();
      const spawn = pty.spawned.at(-1)!;
      expect(spawn.cwd).toBe(loose);
      expect(journal.o.file).toBe(journalIn(loose, id));
      // the folder is a root `qed hook` finds, marked as no project
      expect(fs.existsSync(path.join(loose, '.qed', 'config.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(loose, '.qed', 'loose'))).toBe(true);
      expect(readSession(loose, id)).toMatchObject({ session_id: id, task: null });
      expect((await state()).find((x) => x.session_id === id)).toMatchObject({ loose: true, chat: true, cwd: loose });
      // a chat with its first message (`/qed-release` from the settings) stays in the project
      const asked = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, prompt: '/qed-release', loose: false });
      expect(asked.status, asked.text).toBe(201);
      expect(asked.body.session.cwd).toBe(root);
      expect(asked.body.session.loose).toBeUndefined();
      await api(base, 'DELETE', `/api/sessions/${asked.body.session.session_id}`);

      // Claude works (T-205): the chat is the project's once Claude waits — the answer at once, the board shows it there
      await hook(id, loose, 'session-start', { source: 'startup' }, 'running');
      await hook(id, loose, 'user-prompt-submit', { prompt: 'привет' }, 'running');
      fs.mkdirSync(path.dirname(journalIn(loose, id)), { recursive: true });
      fs.writeFileSync(journalIn(loose, id), JSON.stringify({ type: 'user', message: { role: 'user', content: 'привет' }, uuid: 'u0', timestamp: '2026-11-06T09:00:00.000Z' }) + '\n');
      fs.mkdirSync(path.join(path.dirname(journalIn(loose, id)), id, 'subagents'), { recursive: true });
      const spawned = pty.spawned.length;
      const busy = await move(id, root);
      expect(busy.status, busy.text).toBe(200);
      expect(busy.body.session).toMatchObject({ cwd: loose, loose: true, move: { to: root } });
      expect((await state()).find((x) => x.session_id === id)?.move?.to).toBe(root);
      // dropped back on its own place: the move is called off
      const off = await move(id, null);
      expect(off.status, off.text).toBe(200);
      expect(off.body.session.move).toBeUndefined();
      expect((await move(id, 5 as unknown as string)).status).toBe(400);
      expect((await move(id, path.join(home, 'нет-такой'))).status).toBe(400);
      expect((await move(id, loose)).status).toBe(400);
      expect((await move(id, root)).status).toBe(200);
      await sleep(150);
      expect(pty.spawned).toHaveLength(spawned);
      expect(fs.existsSync(journalIn(loose, id))).toBe(true);

      // Claude answered and waits: a moment later the chat goes over — the journal and its folder to the project's
      // journals, Claude Code goes on there
      await hook(id, loose, 'stop', { last_assistant_message: 'Привет.' }, 'waiting');
      for (const end = Date.now() + 5000; pty.spawned.length === spawned; await sleep(20)) if (Date.now() > end) throw new Error('не перенёсся');
      const into = (await state()).find((x) => x.session_id === id)!;
      expect(into).toMatchObject({ session_id: id, cwd: root, state: 'starting' });
      expect(into.loose).toBeUndefined();
      expect(into.move).toBeUndefined();
      expect(fs.existsSync(journalIn(loose, id))).toBe(false);
      expect(fs.existsSync(journalIn(root, id))).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(journalIn(root, id)), id, 'subagents'))).toBe(true);
      const next = pty.spawned.at(-1)!;
      expect(pty.spawned).toHaveLength(spawned + 1);
      expect(next).toMatchObject({ id, cwd: root });
      expect(flag(next.args, '--resume')).toBe(id);
      expect(next.env.QED_REPO).toBe(root);
      expect(readSession(loose, id)).toBeNull();
      expect(readSession(root, id)).toMatchObject({ session_id: id, cwd: root });
      // the chat follows the moved journal
      expect(journals.at(-1)!.o.file).toBe(journalIn(root, id));
      // the same place again — nothing to do
      expect((await move(id, root)).status).toBe(200);
      expect(pty.spawned).toHaveLength(spawned + 1);

      // back out of every project; then it ends — an ended chat only moves, «Продолжить» goes on there
      await hook(id, root, 'session-start', { source: 'resume' }, 'running');
      const outFrom = pty.spawned.length;
      const out = await move(id, null);
      expect(out.status, out.text).toBe(200);
      expect(out.body.session).toMatchObject({ cwd: loose, loose: true });
      for (const end = Date.now() + 5000; pty.spawned.length === outFrom; await sleep(20)) if (Date.now() > end) throw new Error('не перенёсся');
      expect(fs.existsSync(journalIn(loose, id))).toBe(true);
      pty.exit(id, 0);
      for (const end = Date.now() + 5000; (await state()).find((x) => x.session_id === id)?.state !== 'ended'; await sleep(20)) if (Date.now() > end) throw new Error('не закончился');
      const ended = pty.spawned.length;
      const back = await move(id, root);
      expect(back.status, back.text).toBe(200);
      expect(back.body.session).toMatchObject({ cwd: root, state: 'ended' });
      expect(pty.spawned).toHaveLength(ended);
      expect(fs.existsSync(journalIn(root, id))).toBe(true);
      expect(fs.existsSync(journalIn(loose, id))).toBe(false);
      await move(id, null);
      // the past chats: the open project's and those without a project, marked
      const chats = (await api<ChatHistoryResponse>(base, 'GET', '/api/chats')).body.chats;
      expect(chats.find((x) => x.session_id === id)).toMatchObject({ loose: true });
      const resumed = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, resume: id, loose: true });
      expect(resumed.status, resumed.text).toBe(201);
      expect(resumed.body.session).toMatchObject({ cwd: loose, loose: true });
      expect(flag(pty.spawned.at(-1)!.args, '--resume')).toBe(id);
      await api(base, 'DELETE', `/api/sessions/${id}`);
    } finally {
      await api(base, 'PATCH', '/api/settings', { chat_loose: false });
    }
  });

  it('a chat moves at once (T-205): the answer before the old Claude Code closes, a message meanwhile goes to the new one; a turn from the queue after Stop puts a waiting move off', async () => {
    const loose = path.join(home, 'chats');
    const hook = (id: string, cwd: string, event: string, payload: Record<string, unknown>, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd, payload, state });
    const move = (id: string, to: string | null) => api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/move`, { to });
    const state = async () => (await api<{ sessions: SessionInfo[] }>(base, 'GET', '/api/state')).body.sessions;
    const writes = (id: string) => pty.writes.filter((w) => w.id === id).map((w) => w.data);
    const grown = async (n: number) => {
      for (const end = Date.now() + 5000; pty.spawned.length < n; await sleep(20)) if (Date.now() > end) throw new Error('Claude Code не запущен заново');
    };
    expect((await api(base, 'PATCH', '/api/settings', { chat_loose: true })).status).toBe(200);
    try {
      const { id } = await openChat();
      await hook(id, loose, 'session-start', { source: 'startup' }, 'running');
      expect((await state()).find((x) => x.session_id === id)?.state).toBe('waiting');
      const spawned = pty.spawned.length;
      pty.holdKills = true;
      try {
        const r = await move(id, root);
        expect(r.status, r.text).toBe(200);
        // the old Claude Code still runs: the chat is the project's already — its row, its file
        expect(pty.spawned).toHaveLength(spawned);
        expect(r.body.session).toMatchObject({ session_id: id, cwd: root });
        expect(r.body.session.loose).toBeUndefined();
        expect((await state()).find((x) => x.session_id === id)).toMatchObject({ cwd: root });
        expect(readSession(root, id)).toMatchObject({ session_id: id });
        expect(readSession(loose, id)).toBeNull();
        // a message typed now waits for the new Claude Code
        let sentAt = 0;
        const sending = api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'вопрос' }).then((x) => ((sentAt = performance.now()), x));
        await sleep(100);
        expect(writes(id)).toEqual([]);
        const exitAt = performance.now();
        pty.exit(id, 0);
        expect((await sending).status).toBe(204);
        expect(sentAt).toBeGreaterThan(exitAt);
        expect(pty.spawned).toHaveLength(spawned + 1);
        expect(pty.spawned.at(-1)).toMatchObject({ id, cwd: root });
        expect(writes(id)).toContain('\x1b[200~вопрос\x1b[201~');
      } finally {
        pty.holdKills = false;
      }
      await api(base, 'DELETE', `/api/sessions/${id}`);

      // Claude works: the move waits; Claude Code takes a message from its queue right after Stop — the move waits on
      const other = (await openChat()).id;
      await hook(other, loose, 'session-start', { source: 'startup' }, 'running');
      await hook(other, loose, 'user-prompt-submit', { prompt: 'раз' }, 'running');
      const before = pty.spawned.length;
      expect((await move(other, root)).body.session.move?.to).toBe(root);
      await hook(other, loose, 'stop', { last_assistant_message: 'Раз.' }, 'waiting');
      await hook(other, loose, 'user-prompt-submit', { prompt: 'два' }, 'running');
      await sleep(200);
      expect(pty.spawned).toHaveLength(before);
      expect((await state()).find((x) => x.session_id === other)).toMatchObject({ cwd: loose, move: { to: root } });
      await hook(other, loose, 'stop', { last_assistant_message: 'Два.' }, 'waiting');
      await grown(before + 1);
      expect(pty.spawned.at(-1)).toMatchObject({ id: other, cwd: root });
      const moved = (await state()).find((x) => x.session_id === other)!;
      expect(moved.cwd).toBe(root);
      expect(moved.move).toBeUndefined();
      await api(base, 'DELETE', `/api/sessions/${other}`);

      // the chat ends while its move waits: it only moves
      const ends = (await openChat()).id;
      await hook(ends, loose, 'session-start', { source: 'startup' }, 'running');
      await hook(ends, loose, 'user-prompt-submit', { prompt: 'три' }, 'running');
      expect((await move(ends, root)).body.session.move?.to).toBe(root);
      const n = pty.spawned.length;
      pty.exit(ends, 0);
      for (const end = Date.now() + 5000; (await state()).find((x) => x.session_id === ends)?.cwd !== root; await sleep(20)) if (Date.now() > end) throw new Error('не перенёсся');
      const after = (await state()).find((x) => x.session_id === ends)!;
      expect(after).toMatchObject({ state: 'ended', cwd: root });
      expect(after.move).toBeUndefined();
      expect(pty.spawned).toHaveLength(n);
      await api(base, 'DELETE', `/api/sessions/${ends}`);
    } finally {
      await api(base, 'PATCH', '/api/settings', { chat_loose: false });
    }
  });
});

describe('the chat over the real journal side: a small journal written as Claude Code writes it', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let pty: FakePty;
  const conns: Conn[] = [];
  const saved = { ...process.env };

  beforeAll(async () => {
    root = makeRepo('qed-журнал-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-home-'));
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      log: () => {},
      watch: false,
    });
    base = srv.url;
  });

  afterAll(async () => {
    for (const c of conns.splice(0)) c.close();
    await srv?.close();
    await srv?.app.staleSettled();
    for (const k of ['QED_CLAUDE_HOME', 'QED_CLAUDE_BIN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  it('the journal appears and grows: the board gets its lines, the printed text gives way to its block, a held question to the journal’s one', async () => {
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 100, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const file = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    const c = await connect(`${base.replace('http', 'ws')}/ws`);
    conns.push(c);
    await c.wait(is('state'));
    c.send({ type: 'chat-open', session: id });
    expect((await c.wait(is('chat', id))).snapshot).toMatchObject({ session: id, items: [], journal: 'wait' });

    // Claude prints its answer before the journal has it
    await api(base, 'POST', '/hook/display', { session_id: id, message_id: 'm-1', index: 0, final: true, delta: 'Здесь сервер\nи доска.' }, { [CHAT_SESSION_HEADER]: id });
    const live = await c.wait(is('chat-ops', id));
    expect(live.ops).toEqual([{ op: 'put', item: { kind: 'text', id: 'live:m-1', at: expect.any(String), text: 'Здесь сервер\nи доска.', live: true } }]);

    const line = (o: Record<string, unknown>) => `${JSON.stringify({ isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: root, sessionId: id, version: '2.1.310', ...o })}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      line({ parentUuid: null, promptId: 'p1', type: 'user', message: { role: 'user', content: 'Что в проекте?' }, uuid: 'u-1', timestamp: '2026-10-24T17:00:00.000Z', origin: { kind: 'human' } }) +
        line({
          parentUuid: 'u-1',
          type: 'assistant',
          message: { model: 'claude-opus-5-5', id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Здесь сервер и доска.' }], stop_reason: 'end_turn' },
          uuid: 'a-1',
          timestamp: '2026-10-24T17:00:02.000Z',
        }),
    );
    // the journal's lines come as changes; its text block takes the place of the printed text
    const seen: ChatOp[] = [];
    while (!seen.some((o) => o.op === 'put' && o.item.kind === 'text')) seen.push(...(await c.wait(is('chat-ops', id))).ops);
    expect(seen).toContainEqual({ op: 'put', item: expect.objectContaining({ kind: 'user', text: 'Что в проекте?' }) });
    const block = seen.find((o) => o.op === 'put' && o.item.kind === 'text') as Extract<ChatOp, { op: 'put' }>;
    expect(block).toEqual({ op: 'put', item: expect.objectContaining({ kind: 'text', text: 'Здесь сервер и доска.' }), replace: 'live:m-1' });
    expect(block.item.id).not.toMatch(/^live:/);

    // a question held before the journal writes its call: the hook's item, then the journal's own with `ask`
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_real'));
    const temp = await c.wait((m): m is Of<'chat-ops'> => is('chat-ops', id)(m) && m.ops.some((o) => o.op === 'put' && o.item.id === 'toolu_real'));
    const ask = ((temp.ops.find((o) => o.op === 'put' && o.item.id === 'toolu_real') as Extract<ChatOp, { op: 'put' }>).item as { ask: string }).ask;
    expect(ask).toEqual(expect.any(String));
    fs.appendFileSync(
      file,
      line({
        parentUuid: 'a-1',
        type: 'assistant',
        message: { model: 'claude-opus-5-5', id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_real', name: 'AskUserQuestion', input: { questions: QUESTIONS } }], stop_reason: 'tool_use' },
        uuid: 'a-2',
        timestamp: '2026-10-24T17:00:05.000Z',
      }),
    );
    const fromJournal = await c.wait((m): m is Of<'chat-ops'> => is('chat-ops', id)(m) && m.seq > temp.seq && m.ops.some((o) => o.op === 'put' && o.item.id === 'toolu_real'));
    expect(fromJournal.ops.find((o) => o.op === 'put' && o.item.id === 'toolu_real')).toEqual({ op: 'put', item: expect.objectContaining({ kind: 'question', id: 'toolu_real', questions: QUESTIONS, ask }) });
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'красный' } })).status).toBe(204);
    expect(((await held).json as { hookSpecificOutput: { updatedInput: { answers: unknown } } }).hookSpecificOutput.updatedInput.answers).toEqual({ 'Какой цвет?': 'красный' });

    // a board that opens the chat now gets it all in one snapshot, the answer on the question
    const d = await connect(`${base.replace('http', 'ws')}/ws`);
    conns.push(d);
    await d.wait(is('state'));
    d.send({ type: 'chat-open', session: id });
    const snap = (await d.wait(is('chat', id))).snapshot;
    expect(snap.journal).toBe('ok');
    expect(snap.items.map((i) => i.kind)).toEqual(['user', 'text', 'question']);
    expect(snap.items[2]).toMatchObject({ id: 'toolu_real', answers: { 'Какой цвет?': 'красный' } });
    expect(snap.items[2]).not.toHaveProperty('ask');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });
});

describe('a task in work goes on with its last conversation (T-075)', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let pty: FakePty;
  const calls: string[][] = [];
  const saved = { ...process.env };
  /** `qed start` as the CLI does it: the task in work, the session (if named) on the card */
  const runner: Runner = {
    run: async (args) => {
      calls.push(args);
      if (args[0] !== 'start') return { code: 2, stdout: '', stderr: 'нет такой команды в этом тесте' };
      const repo = args[args.indexOf('--repo') + 1];
      const t = readTask(repo, args[1]);
      const si = args.indexOf('--session');
      const sid = si >= 0 ? args[si + 1] : null;
      writeTask(repo, { ...t, status: 'doing', sessions: sid && !t.sessions.includes(sid) ? [...t.sessions, sid] : t.sessions });
      return { code: 0, stdout: '{}', stderr: '' };
    },
  };
  const A = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'; // on T-002's card in the fixture
  const B = 'b0000000-0000-4000-8000-000000000002';
  const C = 'c0000000-0000-4000-8000-000000000003';

  /** Claude Code's journal of `id` in the project folder: the person's message; `ageS` — written that long ago */
  const journal = (id: string, ageS: number, text = 'Сделай кэш'): string => {
    const file = path.join(home, 'projects', projectKey(root), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: text }, uuid: `u-${id}`, timestamp: '2026-10-26T10:00:00.000Z' }) + '\n');
    const at = new Date(Date.now() - ageS * 1000);
    fs.utimesSync(file, at, at);
    return file;
  };
  const open = async (body: Record<string, unknown>) => {
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 100, rows: 30, ...body });
    expect(r.status, r.text).toBe(201);
    return { session: r.body.session, args: pty.spawned.at(-1)!.args, env: pty.spawned.at(-1)!.env };
  };
  /** the id `--resume` names (the launcher puts the fake claude's script first) */
  const resumed = (args: string[]): string | undefined => (args.includes('--resume') ? args[args.indexOf('--resume') + 1] : undefined);
  const state = async (id: string) => (await api<{ sessions: Array<{ session_id: string; state: string }> }>(base, 'GET', '/api/state')).body.sessions.find((s) => s.session_id === id)?.state;

  beforeAll(async () => {
    root = makeRepo('qed-продолжение-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-home-'));
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      log: () => undefined,
      watch: false,
      createJournal: (o) => new FakeJournal(o),
      imageDir: path.join(home, 'images'),
    });
    base = srv.url;
  });

  afterAll(async () => {
    await srv?.close();
    await srv?.app.staleSettled();
    for (const k of ['QED_CLAUDE_HOME', 'QED_CLAUDE_BIN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  it('the last written journal of the card’s sessions goes on under its id: no /qed-task again, the card and the file as they were', async () => {
    const t = readTask(root, 'T-002');
    writeTask(root, { ...t, sessions: [A, B, C] });
    journal(A, 60);
    journal(B, 10); // the last one written
    // C — on the card, no journal (Claude Code deleted it after 30 days): not looked at
    writeSession(root, { session_id: B, task: 'T-002', state: 'ended', started: '2026-10-26T09:00:00.000Z', updated: '2026-10-26T09:30:00.000Z', ended: '2026-10-26T09:30:00.000Z', end_reason: 'killed', cwd: root });
    const { session, args, env } = await open({});
    expect(session).toMatchObject({ session_id: B, task: 'T-002', state: 'starting', cwd: root, started: '2026-10-26T09:00:00.000Z' });
    expect(resumed(args)).toBe(B);
    expect(args).not.toContain('--session-id');
    expect(args).not.toContain('/qed-task T-002');
    expect(args.at(-2)).toBe('--settings');
    expect(env).toMatchObject({ QED_SESSION: B, QED_TASK: 'T-002' });
    // the conversation is on the card already: `qed start` attaches nothing
    expect(calls.at(-1)).toEqual(['start', 'T-002', '--json', '--repo', root]);
    expect(readTask(root, 'T-002').sessions).toEqual([A, B, C]);
    // Claude Code shows the conversation and waits: its SessionStart (source resume) is no work begun
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: B, task: 'T-002', cwd: root, payload: { source: 'resume' }, state: 'running' });
    expect(await state(B)).toBe('waiting');
    // asked again while it runs: that terminal, no second Claude Code
    const again = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002' });
    expect(again.status).toBe(200);
    expect(again.body.session.session_id).toBe(B);
    // «×» on the tab: the server forgets the session, the card does not — the next open goes on with it again
    expect((await api(base, 'DELETE', `/api/sessions/${B}`)).status).toBe(200);
    expect((await open({})).session.session_id).toBe(B);
    expect((await api(base, 'DELETE', `/api/sessions/${B}`)).status).toBe(200);
  });

  it('a message asked for («Готово», «Разобрать») is sent in the conversation gone on with', async () => {
    const { session, args } = await open({ prompt: '/qed-done T-002' });
    expect(session.session_id).toBe(B);
    expect(resumed(args)).toBe(B);
    expect(args.at(-1)).toBe('/qed-done T-002');
    // work begins at once: not «ждёт тебя»
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: B, task: 'T-002', cwd: root, payload: { source: 'resume' }, state: 'running' });
    expect(await state(B)).toBe('running');
    expect((await api(base, 'DELETE', `/api/sessions/${B}`)).status).toBe(200);
  });

  it('the conversation after /clear in the terminal is the one gone on with', async () => {
    for (const id of [A, B]) fs.rmSync(path.join(home, 'projects', projectKey(root), `${id}.jsonl`), { force: true });
    const first = await open({});
    const N = first.session.session_id;
    expect(first.args).toContain('--session-id');
    expect(first.args.at(-1)).toBe('/qed-task T-002');
    expect(calls.at(-1)).toEqual(['start', 'T-002', '--session', N, '--json', '--repo', root]);
    journal(N, 30);
    // /clear: Claude Code goes on in the same terminal under a new id — not on the card in this test
    const Y = 'd0000000-0000-4000-8000-000000000004';
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: Y, qed_session: N, task: 'T-002', cwd: root, payload: { source: 'clear' }, state: 'running' });
    journal(Y, 5, 'Теперь другое');
    pty.exit(N, 0);
    expect(await state(N)).toBe('ended');
    const next = await open({});
    expect(next.session.session_id).toBe(Y);
    expect(resumed(next.args)).toBe(Y);
    expect((await api(base, 'DELETE', `/api/sessions/${Y}`)).status).toBe(200);
  });

  it('a conversation Claude Code could not go on with (its process left before SessionStart) is not tried again: a new one', async () => {
    const tried = await open({});
    const R = tried.session.session_id;
    expect(resumed(tried.args)).toBe(R);
    pty.exit(R, 1); // «No conversation found…»: no SessionStart came
    expect(await state(R)).toBe('crashed');
    // not that one again, and not an older one instead: a new conversation
    const fresh = await open({});
    expect(fresh.session.session_id).not.toBe(R);
    expect(resumed(fresh.args)).toBeUndefined();
    expect(fresh.args.at(-1)).toBe('/qed-task T-002');
    expect((await api(base, 'DELETE', `/api/sessions/${fresh.session.session_id}`)).status).toBe(200);
    expect((await api(base, 'DELETE', `/api/sessions/${R}`)).status).toBe(200);
  });

  it('a conversation live in a Claude Code the server did not start is not taken over; a closed task starts anew', async () => {
    const D = 'e0000000-0000-4000-8000-000000000005';
    await api(base, 'POST', '/hook', { event: 'session-start', session_id: D, task: 'T-002', cwd: root, payload: { source: 'startup' }, state: 'running' });
    journal(D, 1);
    const own = await open({});
    expect(own.session.session_id).not.toBe(D);
    expect(own.args).toContain('--session-id');
    expect((await api(base, 'DELETE', `/api/sessions/${own.session.session_id}`)).status).toBe(200);
    // a closed task: a new conversation for its record, never the old one
    const t1 = readTask(root, 'T-001');
    const E = 'f0000000-0000-4000-8000-000000000006';
    writeTask(root, { ...t1, sessions: [E] });
    journal(E, 1);
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-001', prompt: '/qed-done T-001' });
    expect(r.status, r.text).toBe(201);
    expect(r.body.session.session_id).not.toBe(E);
    expect(pty.spawned.at(-1)!.args).toContain('--session-id');
    await api(base, 'DELETE', `/api/sessions/${r.body.session.session_id}`);
  });

  it('T-211: a task’s new conversation starts on the board’s default profile — its flags before the first message', async () => {
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'Задачи', model: 'claude-opus-4-8', prompt: 'Коротко.' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles[0];
    expect((await api(base, 'PATCH', '/api/settings', { chat_profile: p.id })).status).toBe(200);
    try {
      const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-001', prompt: '/qed-done T-001' });
      expect(r.status, r.text).toBe(201);
      expect(r.body.session.profile).toBe(p.id);
      const args = pty.spawned.at(-1)!.args;
      expect(args.at(-1)).toBe('/qed-done T-001');
      expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-4-8');
      expect(args).toContain('--append-system-prompt-file');
      await api(base, 'DELETE', `/api/sessions/${r.body.session.session_id}`);
    } finally {
      await api(base, 'PATCH', '/api/settings', { chat_profile: null });
      await api(base, 'DELETE', `/api/profiles/${p.id}`);
    }
  });
});
