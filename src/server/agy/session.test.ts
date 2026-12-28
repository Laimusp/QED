import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HookEvent, SessionInfo } from '../../shared/api.js';
import { agyTranscript } from '../../shared/agypaths.js';
import { awaitedWork, stopAsk, stopState } from '../../shared/schema.js';
import type { HookOutput } from '../agent/hooks.js';
import { AgyChat } from './chat.js';
import { fakeLs } from './fakels-testkit.js';
import { AgyHost, type AgyHostSpec } from './host.js';
import { parseEntries } from './journal.js';
import { AgyLs, type AgyStep } from './ls.js';
import { rewindAgy } from './rewind.js';
import { AgySession, GO_ON_NOTE, type AgyApp, type AgyTurnOutcome } from './session.js';

const FAKE = path.resolve(__dirname, '../../../fixtures/helpers/fake-agy-acp.mjs');
const TEST_TOKEN = 'c'.repeat(64);

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

interface Hooked {
  event: HookEvent;
  payload: Record<string, unknown>;
}

function makeScope() {
  const dirs: string[] = [];
  const hosts: AgyHost[] = [];
  const sessions: AgySession[] = [];
  const cleanup = async () => {
    for (const s of sessions.splice(0)) s.close();
    const gone = hosts.splice(0).map((h) => {
      h.stop(0);
      return h.exited();
    });
    // agy must be gone before its folder goes (Windows: a file it holds cannot be removed)
    await Promise.all(gone);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  async function setup(
    answers: Partial<Record<HookEvent, HookOutput[]>> = {},
    opts: { tuiMs?: string; connect?: boolean; selfTurnSettleMs?: number; selfTurnIdleMs?: number; agyFiles?: boolean; readOnly?: boolean; bridgeToken?: string; models?: string } = {},
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agysession-'));
    // agy's data folder: the fake writes its subagents' files there as agy 1.5.14 does (T-271)
    const gemini = path.join(dir, 'gemini');
    const data = path.join(gemini, 'antigravity-cli');
    dirs.push(dir);
    const stateDir = path.join(dir, 'state');
    const logFile = path.join(dir, 'fake.log');
    const spec: AgyHostSpec = {
      port: 0,
      token: TEST_TOKEN,
      journal: path.join(dir, 'j.jsonl'),
      log: path.join(dir, 'agy.log'),
      cwd: dir,
      acp: {
        file: process.execPath,
        args: [
          FAKE,
          'acp',
          '--state',
          stateDir,
          '--log',
          logFile,
          ...(opts.models ? ['--models', opts.models] : []),
          ...(opts.agyFiles ? ['--gemini-dir', gemini, '--app-data-dir', 'antigravity-cli'] : []),
        ],
      },
      tui: { file: process.execPath, args: [FAKE], env: { FAKE_AGY_TUI_MS: opts.tuiMs ?? '50', FAKE_AGY_STATE: stateDir, FAKE_AGY_LOG: logFile } },
      ...(opts.readOnly ? { readOnly: true } : {}),
    };
    const host = new AgyHost(spec, { isTuiBusy: async () => false, tuiPollMs: 20 });
    hosts.push(host);
    void host.run();
    await until(() => host.port > 0);
    spec.port = host.port;
    const info: SessionInfo = { session_id: 's1', cwd: dir, task: 'T-1', state: 'starting' } as unknown as SessionInfo;
    const hooks: Hooked[] = [];
    const changed: SessionInfo[] = [];
    const app: AgyApp = {
      log: () => undefined,
      version: '0.0.0-test',
      info: (id) => (id === 's1' ? info : undefined),
      changed: (i) => changed.push({ ...i }),
      live: () => true,
      markIdle: () => undefined,
      port: () => 0,
      sleepHold: () => null,
      limitHit: async () => undefined,
      runHook: async (event, payload) => {
        hooks.push({ event, payload });
        if (event === 'user-prompt-submit') {
          info.state = 'running';
          delete info.background_kinds;
        } else if (event === 'stop') {
          info.state = stopState(payload);
          const kinds = awaitedWork(payload);
          if (info.state === 'background' && kinds.length) info.background_kinds = kinds;
          else delete info.background_kinds;
          const ask = stopAsk(payload);
          if (ask) info.last_ask = ask;
        }
        return answers[event]?.shift() ?? { context: '', block: null };
      },
      hookEnv: () => ({}),
      sessionParams: (i) => ({ cwd: i.cwd, systemPrompt: 'QED rules' }),
    };
    const s = new AgySession(app, 's1', spec.port, { token: spec.token, bridgeToken: opts.bridgeToken, readOnly: opts.readOnly, selfTurnSettleMs: opts.selfTurnSettleMs, selfTurnIdleMs: opts.selfTurnIdleMs, agyData: data, agentPollMs: 50 });
    sessions.push(s);
    const chat = new AgyChat({ file: 'agy:s1', cwd: dir, journal: spec.journal, pollMs: 50, onOps: () => undefined, files: () => [], data, agentPollMs: 50 });
    s.bindChat(chat);
    await chat.start();
    if (opts.connect !== false) {
      expect(await s.waitReady(10_000)).toBe(true);
      await s.connect();
    }
    const received = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    const prompts = () => received().filter((m) => m.method === 'session/prompt').map((m) => (m.params as { prompt: Array<{ type: string; text?: string }> }).prompt);
    return { s, host, spec, info, app, hooks, changed, chat, prompts, received, dir, stateDir, logFile };
  }
  return { dirs, hosts, sessions, setup, cleanup };
}

const agyIt = it.extend<{ agy: ReturnType<typeof makeScope> }>({
  agy: async ({}, use) => {
    const scope = makeScope();
    try {
      await use(scope);
    } finally {
      await scope.cleanup();
    }
  },
});

describe.concurrent('AgySession over the host and a fake agy acp', () => {
  agyIt('starts a conversation with QED’s system prompt; SessionStart’s context goes with the first message; Stop gets the answer', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({ 'session-start': [{ context: 'карточка T-1', block: null }] });
    await t.s.begin({ cwd: t.dir, systemPrompt: 'QED rules' }, { prompt: 'hello there' });
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    const news = t.received().filter((m) => m.method === 'session/new');
    expect(news).toHaveLength(1);
    expect((news[0].params as { _meta?: unknown })._meta).toEqual({ antigravity: { systemPrompt: { append: 'QED rules' } } });
    expect(t.info.agy_session).toBe(t.s.sessionId);
    expect(t.hooks.map((h) => h.event)).toEqual(['session-start', 'user-prompt-submit', 'stop']);
    expect(t.hooks[0].payload).toMatchObject({ session_id: 's1', hook_event_name: 'SessionStart', source: 'startup' });
    const [first] = t.prompts();
    expect(first[0].text).toContain('карточка T-1');
    expect(first[0].text?.startsWith('<qed-context>')).toBe(true);
    expect(first[1]).toEqual({ type: 'text', text: 'hello there' });
    expect(t.hooks[2].payload).toMatchObject({ hook_event_name: 'Stop', last_assistant_message: 'ok: hello there', stop_hook_active: false });
    // the chat shows the person's words only
    await t.chat.readNow();
    expect(t.chat.items().filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['hello there']);
  });

  agyIt('T-279 H1: a readOnly main session still switches ACP mode to plan on begin', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { readOnly: true });
    await t.s.begin({ cwd: t.dir, systemPrompt: 'RO rules', readOnly: true }, {});
    const setMode = t.received().filter((m) => m.method === 'session/set_config_option' && (m.params as { configId?: string }).configId === 'mode');
    expect(setMode).toHaveLength(1);
    expect(setMode[0].params).toMatchObject({ sessionId: t.s.sessionId, configId: 'mode', value: 'plan' });
  });

  agyIt('T-336: a read-only child skips /plan on start, fresh and reload, and only fails an unanswered batch', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { readOnly: true });
    t.info.parent_session = 'parent';
    const outcomes: AgyTurnOutcome[] = [];
    t.app.onTurnEnded = (_, outcome) => outcomes.push(outcome);
    // Concurrent cases can start between the RPC and the assertion. Vitest's
    // clearMocks resets shared spy histories at the start of each case.
    const params: Parameters<AgyApp['sessionParams']>[] = [];
    t.app.sessionParams = (info, readOnly, accessLevel) => {
      params.push([info, readOnly, accessLevel]);
      return { cwd: info.cwd, readOnly, accessLevel };
    };
    await t.s.begin({ cwd: t.dir, systemPrompt: 'Чтение', readOnly: true }, { prompt: 'batch: empty' });
    await until(() => outcomes.length === 1);
    expect(outcomes[0]).toMatchObject({ status: 'failed', answer: '', error: expect.stringContaining('не вернул ответ') });
    await t.s.fresh();
    expect(params).toContainEqual([t.info, true, 'sandbox']);
    params.length = 0;
    await t.s.reloadAround(async () => {});
    expect(params).toContainEqual([t.info, true, 'sandbox']);
    expect(t.received().some(m => m.method === 'session/set_config_option' && (m.params as { configId?: string }).configId === 'mode')).toBe(false);
    await t.s.send('batch: cancelled', []);
    await until(() => outcomes.length === 2);
    expect(outcomes[1]).toMatchObject({ status: 'failed', answer: '' });
    await t.s.send('batch: recover', []);
    await until(() => outcomes.length === 3);
    expect(outcomes[2]).toEqual({ status: 'completed', answer: 'Файл прочитан.' });
  });

  agyIt('a Stop’s block: a turn of QED’s words alone; its own Stop does not block again', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({ stop: [{ context: '', block: 'закрой задачу правильно' }, { context: '', block: 'ещё раз' }] });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('hello', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length >= 2);
    await new Promise((r) => setTimeout(r, 200));
    const ps = t.prompts();
    expect(ps).toHaveLength(2);
    expect(ps[1]).toHaveLength(1);
    expect(ps[1][0].text).toContain('закрой задачу правильно');
    const stops = t.hooks.filter((h) => h.event === 'stop');
    expect(stops[1].payload.stop_hook_active).toBe(true);
    await t.chat.readNow();
    expect(t.chat.items().filter((i) => i.kind === 'user')).toHaveLength(1);
  });

  agyIt('a message while a turn runs goes into it; Esc stops the turn — Stop with stop_hook_active', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('slow: wait', []);
    await until(() => t.s.isWorking());
    await t.s.send('also this', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    expect(t.hooks.filter((h) => h.event === 'stop')).toHaveLength(1);
    await t.s.send('slow: again', []);
    await until(() => t.s.isWorking());
    await t.s.interrupt();
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.hooks.filter((h) => h.event === 'stop')[1].payload).toMatchObject({ stop_hook_active: true, last_assistant_message: '' });
    expect(t.s.isWorking()).toBe(false);
  });

  agyIt('a failed turn: StopFailure with the quota’s kind', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('fail: now', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    expect(t.hooks.find((h) => h.event === 'stop-failure')?.payload).toMatchObject({ error: 'rate_limit', last_assistant_message: expect.stringMatching(/^Ошибка Antigravity: кончилась квота/) });
    expect(t.hooks.some((h) => h.event === 'stop')).toBe(false);
  });

  agyIt('a question: the session waits with it; the board’s answer is the next prompt', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('ask: color', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    await until(() => t.info.last_ask === 'Which color?');
    expect(t.info.state).toBe('waiting');
    await t.chat.readNow();
    const card = t.chat.conversation().openAsk();
    expect(card?.ask).toBeTruthy();
    expect(t.s.answer(card!.ask!, { 'Which color?': 'Blue' })).toBe(true);
    await until(() => t.prompts().length === 2);
    expect(t.prompts()[1].at(-1)?.text).toContain('Blue');
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    const after = t.chat.items().find((i) => i.kind === 'question');
    expect(after).toMatchObject({ answers: { 'Which color?': 'Blue' } });
    expect(t.chat.items().filter((i) => i.kind === 'user')).toHaveLength(1);
  });

  agyIt.for(['running', 'needs_input'] as const)('recovers the child answer from the journal after disconnect in %s', async (state, { agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    t.info.parent_session = 'parent';
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('hello', []);
    await until(() => t.info.state === 'waiting');
    t.s.close();
    t.info.state = state;
    const outcomes: AgyTurnOutcome[] = [];
    t.app.onTurnEnded = (_, outcome) => outcomes.push(outcome);
    const s = new AgySession(t.app, 's1', t.spec.port, { token: t.spec.token });
    sessions.push(s);
    await s.connect();
    await s.rejoin();
    await until(() => outcomes.length > 0);
    expect(t.info.state).toBe('waiting');
    await s.rejoin();
    expect(outcomes).toEqual([{ status: 'completed', answer: 'ok: hello' }]);
    expect(t.prompts()).toHaveLength(1);
  });

  agyIt('a new server takes the session up from the journal: no hook for the past, a turn ended unheard gets its Stop once', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('hello', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    // the server «restarts»: a new session object on the same host, the state from the journal
    t.s.close();
    t.info.state = 'running';
    const hooks2: Hooked[] = [];
    const app2: AgyApp = {
      log: () => undefined,
      version: '0',
      info: () => t.info,
      changed: () => undefined,
      live: () => true,
      markIdle: () => undefined,
      port: () => 0,
      sleepHold: () => null,
      limitHit: async () => undefined,
      runHook: async (event, payload) => {
        hooks2.push({ event, payload });
        return { context: '', block: null };
      },
      hookEnv: () => ({}),
      sessionParams: (i) => ({ cwd: i.cwd }),
    };
    const s2 = new AgySession(app2, 's1', t.spec.port, { token: t.spec.token });
    sessions.push(s2);
    await s2.connect();
    expect(s2.sessionId).toBe(t.s.sessionId);
    expect(s2.isWorking()).toBe(false);
    await s2.rejoin();
    await until(() => hooks2.length === 1);
    expect(hooks2[0]).toMatchObject({ event: 'stop', payload: { last_assistant_message: 'ok: hello' } });
    // it goes on: a message of the person works on the old conversation
    await s2.send('more', []);
    await until(() => hooks2.some((h) => h.event === 'user-prompt-submit') && hooks2.filter((h) => h.event === 'stop').length === 2);
    const journal = parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries;
    expect(journal.filter((e) => e.m.method === 'initialize')).toHaveLength(1);
  });

  agyIt('starts fresh ACP after a torn journal line, then rejoins the same live process without another initialize', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { bridgeToken: 'bridge' });
    t.info.agy_provider = 'local';
    await t.s.begin({ cwd: t.dir }, { prompt: 'slow: previous' });
    await until(() => t.s.isWorking());
    const conversation = t.s.sessionId!;
    t.s.close();
    t.host.stop(0);
    await t.host.exited();
    fs.appendFileSync(t.spec.journal, '{"s":');
    const spec = { ...t.spec, port: 0, conversation };
    const host = new AgyHost(spec);
    hosts.push(host);
    void host.run();
    await until(() => host.port > 0);
    spec.port = host.port;
    const connect = () => {
      const session = new AgySession(t.app, 's1', spec.port, { token: spec.token, bridgeToken: 'bridge' });
      sessions.push(session);
      return session;
    };
    const s = connect();
    await s.launch({ cwd: t.dir }, { conversation });
    expect(t.received().filter(m => m.method === 'initialize')).toHaveLength(2);
    expect(t.received().filter(m => m.method === 'authenticate')).toHaveLength(2);
    expect(s.sessionId).toBe(conversation);
    expect(s.isWorking()).toBe(false);
    await expect(s.client!.request('session/resume', { sessionId: 'absent' })).rejects.toThrow('not found');
    expect(s.sessionId).toBe(conversation);
    s.close();
    const adopted = connect();
    await adopted.attach();
    expect(adopted.sessionId).toBe(conversation);
    expect(t.received().filter(m => m.method === 'initialize')).toHaveLength(2);
    await adopted.send('next', []);
    await until(() => t.hooks.some(h => h.event === 'stop'));
    expect(t.hooks.filter(h => h.event === 'stop').map(h => h.payload.last_assistant_message)).toEqual(['ok: next']);
    await t.chat.readNow();
    expect(t.chat.conversation().pending.size).toBe(0);
    t.chat.stop();
  });

  agyIt('a conversation gone on with: session/load, SessionStart «resume»; a lost one — a new conversation and the task again', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('hello', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    const old = t.s.sessionId!;
    t.s.close();
    t.host.stop(0);
    await t.host.exited();
    const t2 = await setup();
    await t2.s.begin({ cwd: t2.dir }, { conversation: old });
    // the second fake keeps its state in another folder: the conversation is not there → a new one, the task again
    await until(() => t2.prompts().length === 1);
    expect(t2.s.sessionId).not.toBe(old);
    expect(t2.prompts()[0].at(-1)?.text).toBe('/qed-task T-1');
    expect(t2.hooks[0].payload.source).toBe('startup');
  });

  agyIt('goOn: a prompt of QED’s note alone', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.goOn(null);
    await until(() => t.prompts().length === 1);
    expect(t.prompts()[0]).toEqual([{ type: 'text', text: `<qed-context>\n${GO_ON_NOTE}\n</qed-context>` }]);
  });

  agyIt('the model of the session goes to agy before the next prompt', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    t.s.setModel('gemini-3.8-flash', 'low');
    await t.s.send('hello', []);
    await until(() => t.prompts().length === 1);
    // one set_model with the whole id (two config options came back in the wrong order live)
    const sets = t.received().filter((m) => String(m.method).startsWith('session/set_'));
    expect(sets.map((m) => [m.method, (m.params as { modelId?: string }).modelId])).toEqual([['session/set_model', 'gemini-3.8-flash-low']]);
    await until(() => t.chat.model() === 'gemini-3.8-flash-low');
  });

  agyIt('T-259: messages, images, and slash commands queued during startup deliver in exact order after begin()', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({ 'session-start': [{ context: 'контекст старта', block: null }] }, { connect: false });
    const img = path.join(t.dir, 'pic.png');
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // queue 3 items BEFORE waitReady/connect/begin even finish!
    const p1 = t.s.send('/model gemini-3.8-flash low', []);
    const p2 = t.s.send('первое с картинкой', [img]);
    const p3 = t.s.send('второе', []);
    expect(t.s.hasPendingInput()).toBe(true);
    expect(await t.s.waitReady(10_000)).toBe(true);
    await t.s.connect();
    await t.s.begin({ cwd: t.dir }, { prompt: '/qed-task T-1' });
    await Promise.all([p1, p2, p3]);
    expect(t.s.hasPendingInput()).toBe(false);
    await until(() => t.prompts().length === 3);
    const ps = t.prompts();
    // initial task prompt goes first with SessionStart context
    expect(ps[0].at(-1)).toEqual({ type: 'text', text: '/qed-task T-1' });
    // /model took effect before 'первое с картинкой'
    expect(t.info.agy_model).toBe('gemini-3.8-flash');
    expect(t.info.agy_effort).toBe('low');
    expect(ps[1]).toEqual(expect.arrayContaining([{ type: 'text', text: 'первое с картинкой' }, expect.objectContaining({ type: 'image', mimeType: 'image/png' })]));
    expect(ps[2]).toEqual([{ type: 'text', text: 'второе' }]);
  });

  agyIt('T-259: startup failure or session close rejects queued messages with 409 for retry', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { connect: false });
    const p1 = t.s.send('первое', []);
    const p2 = t.s.send('второе', []);
    t.s.failStart('держатель Antigravity не ответил вовремя');
    await expect(p1).rejects.toMatchObject({ status: 409, message: 'держатель Antigravity не ответил вовремя' });
    await expect(p2).rejects.toMatchObject({ status: 409, message: 'держатель Antigravity не ответил вовремя' });
    expect(t.s.hasPendingInput()).toBe(false);
  });

  agyIt('T-259: Esc (interrupt) cancels queued startup messages without sending them to agy', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { connect: false });
    const p1 = t.s.send('отмени меня', []);
    const p2 = t.s.send('и меня', []);
    await t.s.interrupt();
    await expect(p1).rejects.toMatchObject({ status: 409, message: 'отправка отменена' });
    await expect(p2).rejects.toMatchObject({ status: 409, message: 'отправка отменена' });
    expect(await t.s.waitReady(10_000)).toBe(true);
    await t.s.connect();
    await t.s.begin({ cwd: t.dir }, {});
    await new Promise((r) => setTimeout(r, 150));
    expect(t.prompts()).toEqual([]);
  });

  agyIt('T-259: terminalAttached opens TUI automatically without Enter; chat send returns conversation seamlessly; terminalDetached closes TUI', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('до терминала', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    // opening «Терминал» tab starts TUI automatically
    t.s.terminalAttached();
    await until(() => t.host.tuiOpen && t.s.terminalOpen());
    // sending from chat while TUI is open closes TUI, reloads history, and delivers without 409
    await t.s.send('из чата при терминале', []);
    await until(() => !t.host.tuiOpen && !t.s.terminalOpen());
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.hooks.filter((h) => h.event === 'stop')[1].payload).toMatchObject({ last_assistant_message: 'ok: из чата при терминале' });
    // reopening terminal and then switching back to chat closes TUI cleanly
    t.s.terminalAttached();
    await until(() => t.host.tuiOpen && t.s.terminalOpen());
    t.s.terminalDetached();
    await until(() => !t.host.tuiOpen && !t.s.terminalOpen());
  });

  agyIt('chat sends report a failed handoff until the same conversation can be recovered', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, { prompt: 'до перехода' });
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    t.s.terminalAttached();
    await until(() => t.s.terminalOpen());
    const state = path.join(t.dir, 'state', t.s.sessionId + '.json');
    const saved = fs.readFileSync(state);
    fs.unlinkSync(state);
    await expect(t.s.send('повтори', [])).rejects.toThrow(/not found/);
    await expect(t.s.send('повтори', [])).rejects.toThrow(/not found/);
    await t.chat.readNow();
    expect(t.chat.items().some((i) => i.kind === 'text' && i.text === 'ok: до перехода')).toBe(true);
    fs.writeFileSync(state, saved);
    await t.s.send('повтори', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.prompts().map((p) => p.at(-1)?.text)).toEqual(['до перехода', 'повтори']);
  });

  agyIt('T-259: terminalAttached during a running turn waits for turn end and then opens TUI automatically', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('slow: wait', []);
    await until(() => t.s.isWorking());
    t.s.terminalAttached();
    await new Promise((r) => setTimeout(r, 100));
    expect(t.host.tuiOpen).toBe(false);
    await t.s.interrupt();
    await until(() => t.host.tuiOpen && t.s.terminalOpen());
    t.s.terminalDetached();
    await until(() => !t.host.tuiOpen);
  });

  agyIt('a message sent while the session is starting waits for begin and delivers after SessionStart (T-258)', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({ 'session-start': [{ context: 'карточка T-258', block: null }] });
    const starting = t.s.begin({ cwd: t.dir }, {});
    expect(t.s.acceptsInput()).toBe(true);
    const sent = t.s.send('early hello', []);
    await Promise.all([starting, sent]);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    expect(t.hooks.map((h) => h.event)).toEqual(['session-start', 'user-prompt-submit', 'stop']);
    const [first] = t.prompts();
    expect(first[0].text).toContain('карточка T-258');
    expect(first[1]).toEqual({ type: 'text', text: 'early hello' });
    expect(t.hooks[2].payload).toMatchObject({ last_assistant_message: 'ok: early hello' });
  });

  agyIt('sending from the chat while the terminal is open closes it automatically and delivers the message (T-258)', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    t.spec.tui = { file: process.execPath, args: [FAKE], env: { FAKE_AGY_TUI_MS: '60000', FAKE_AGY_STATE: t.stateDir, FAKE_AGY_LOG: t.logFile } };
    await t.s.begin({ cwd: t.dir }, {});
    const opened = t.host.openTui();
    await until(() => t.s.terminalOpen());
    await t.s.send('from chat', []);
    await opened;
    expect(t.s.terminalOpen()).toBe(false);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    expect(t.hooks.find((h) => h.event === 'stop')?.payload).toMatchObject({ last_assistant_message: 'ok: from chat' });
  });

  agyIt('a message sent before connect (during launch) queues behind waitReady/connect/begin (T-258)', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agylaunch-'));
    dirs.push(dir);
    const stateDir = path.join(dir, 'state');
    const logFile = path.join(dir, 'fake.log');
    const spec: AgyHostSpec = {
      port: 0,
      token: TEST_TOKEN,
      journal: path.join(dir, 'j.jsonl'),
      log: path.join(dir, 'agy.log'),
      cwd: dir,
      acp: { file: process.execPath, args: [FAKE, 'acp', '--state', stateDir, '--log', logFile] },
      tui: null,
    };
    const host = new AgyHost(spec);
    hosts.push(host);
    const info: SessionInfo = { session_id: 's-launch', cwd: dir, task: null, state: 'starting' } as unknown as SessionInfo;
    const hooks: Hooked[] = [];
    const app: AgyApp = {
      log: () => undefined,
      version: '0.0.0-test',
      info: (id) => (id === 's-launch' ? info : undefined),
      changed: () => undefined,
      live: () => true,
      markIdle: () => undefined,
      port: () => 0,
      sleepHold: () => null,
      limitHit: async () => undefined,
      runHook: async (event, payload) => {
        hooks.push({ event, payload });
        return { context: '', block: null };
      },
      hookEnv: () => ({}),
      sessionParams: (i) => ({ cwd: i.cwd }),
    };
    const s = new AgySession(app, 's-launch', 0, { token: spec.token, resolvePort: () => host.port || null });
    sessions.push(s);
    // start launch before host is even listening, then immediately send from chat
    const launching = s.launch({ cwd: dir }, {});
    expect(s.acceptsInput()).toBe(true);
    const sending = s.send('hello before host', []);
    setTimeout(() => void host.run(), 100);
    await Promise.all([launching, sending]);
    await until(() => hooks.some((h) => h.event === 'stop'));
    expect(hooks.map((h) => h.event)).toEqual(['session-start', 'user-prompt-submit', 'stop']);
    expect(hooks[2].payload).toMatchObject({ last_assistant_message: 'ok: hello before host' });
  });

  agyIt('T-262: rejoin after server restart preserves background while task runs and transitions to waiting once it ended unheard', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgstay: python long.py', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    expect(t.info.state).toBe('background');
    const sid = t.s.sessionId!;

    // 1. server restarts while the background command is still running: state stays background, no spurious Stop
    t.s.close();
    const hooks2: Hooked[] = [];
    const makeApp = (info: SessionInfo, out: Hooked[]): AgyApp => ({
      log: () => undefined,
      version: '0',
      info: () => info,
      changed: () => undefined,
      live: () => true,
      markIdle: () => undefined,
      port: () => 0,
      sleepHold: () => null,
      limitHit: async () => undefined,
      runHook: async (event, payload) => {
        out.push({ event, payload });
        if (event === 'stop') {
          info.state = stopState(payload);
          const kinds = awaitedWork(payload);
          if (info.state === 'background' && kinds.length) info.background_kinds = kinds;
          else delete info.background_kinds;
        }
        return { context: '', block: null };
      },
      hookEnv: () => ({}),
      sessionParams: (i) => ({ cwd: i.cwd }),
    });
    const info2: SessionInfo = { ...t.info };
    const s2 = new AgySession(makeApp(info2, hooks2), 's1', t.spec.port, { token: t.spec.token, selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    sessions.push(s2);
    await s2.connect();
    await s2.rejoin();
    await new Promise((r) => setTimeout(r, 150));
    expect(hooks2).toHaveLength(0);
    expect(info2.state).toBe('background');

    // 2. server restarts after an old server wrongly recorded 'waiting' while the task still runs → corrected to background
    s2.close();
    const hooks3: Hooked[] = [];
    const info3: SessionInfo = { ...t.info, state: 'waiting' };
    delete info3.background_kinds;
    const s3 = new AgySession(makeApp(info3, hooks3), 's1', t.spec.port, { token: t.spec.token, selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    sessions.push(s3);
    await s3.connect();
    await s3.rejoin();
    await until(() => hooks3.length === 1);
    expect(info3.state).toBe('background');
    expect(info3.background_kinds).toEqual(['shell']);

    // 3. background command finished and agy replied while the server was down → rejoin transitions background → waiting
    s3.close();
    const journal = parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries;
    const callId = journal
      .map((e) => (e.m.params as { update?: { toolCallId?: string; name?: string } } | undefined)?.update)
      .find((u) => u?.name === 'run_command')?.toolCallId!;
    t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'run_command', status: 'completed' } } });
    t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Всё нашёл.\nТебе: проверь итог.' } } } });
    const hooks4: Hooked[] = [];
    const info4: SessionInfo = { ...t.info, state: 'background', background_kinds: ['shell'] };
    const s4 = new AgySession(makeApp(info4, hooks4), 's1', t.spec.port, { token: t.spec.token, selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    sessions.push(s4);
    await s4.connect();
    await s4.rejoin();
    await until(() => hooks4.length === 1);
    expect(info4.state).toBe('waiting');
    expect(hooks4[0].payload).toMatchObject({ last_assistant_message: 'Всё нашёл.\nТебе: проверь итог.', background_tasks: [] });
  });

  agyIt('T-262: opening and closing the terminal (session/load) and cancelling a turn clear background tasks', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgstay: python long.py', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    expect(t.info.state).toBe('background');
    // open and close TUI: fake-agy replays history
    t.s.openTerminal();
    await until(() => t.s.terminalOpen());
    await until(() => !t.s.terminalOpen());
    // wait for session/load response after TUI exit
    await until(() => {
      const entries = parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries;
      return entries.some((e) => e.d === 'h' && e.m.method === 'session/load') && entries.some((e) => e.d === 'a' && e.m.id && String(e.m.id).startsWith('qedhost:') && (e.m.result as { sessionId?: string } | undefined)?.sessionId === t.s.sessionId);
    });
    // cancelling a turn clears active background tasks and leaves the session waiting
    await t.s.send('slow: cancel me', []);
    await until(() => t.s.isWorking());
    await t.s.interrupt();
    await until(() => t.hooks.filter((h) => h.event === 'stop').length >= 2);
    expect(t.hooks.at(-1)!.payload.background_tasks).toEqual([]);
    expect(t.info.state).toBe('waiting');
  });

  agyIt('T-290: rewind reclaims open or closing terminal seamlessly instead of failing with «Antigravity работает», updates chat and clears stale last_ask', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый ход', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй ход', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    t.info.last_ask = 'Тебе: вопрос второго хода?';
    t.info.last_message = 'ok: второй ход';
    await t.chat.readNow();
    const sid = t.s.sessionId!;
    const second = t.chat.items().filter((i) => i.kind === 'user')[1];
    expect(second).toBeTruthy();

    const oldPid = t.s.agyPid();
    expect(oldPid).toBeTypeOf('number');

    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep: AgyStep = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' };
      ls.steps.set(sid, [userStep('первый ход'), ansStep, userStep('второй ход'), ansStep]);

      // Sync fake-agy's persisted history file when RevertToCascadeStep runs, as real agy's language server does.
      const stateFile = path.join(t.dir, 'state', `${sid}.json`);
      const makeLs = async (pid: number) => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = last < 0 ? [] : saved.history.slice(0, last + 1);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
        };
        seenPids.push(pid);
        return client;
      };
      const seenPids: number[] = [];

      // 1. Open TUI and immediately trigger detach + rewind while TUI/reloading is in progress (the T-290 scenario).
      t.s.terminalAttached();
      await until(() => t.host.tuiOpen && t.s.terminalOpen());
      t.s.terminalDetached();
      const rewound = await rewindAgy(t.s, second.id, false, makeLs);
      expect(rewound).toEqual({ files: false, kept: [] });
      expect(t.s.terminalOpen()).toBe(false);
      // Used the restarted agy acp pid (not the dead pre-TUI pid).
      expect(seenPids).toEqual([t.s.agyPid()]);
      expect(seenPids[0]).not.toBe(oldPid);
      // Chat already reflects the cut conversation before rewind returns, and stale last_ask is cleared.
      expect(t.chat.items().filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['первый ход']);
      expect(t.info.last_ask).toBeUndefined();
      expect(t.info.last_message).toBe('ok: первый ход');

      // 2. Open TUI again (without detaching first!) and rewind to the first message: reclaims TUI and empties chat + last_message.
      const first = t.chat.items().find((i) => i.kind === 'user')!;
      t.s.terminalAttached();
      await until(() => t.host.tuiOpen && t.s.terminalOpen());
      const rewoundAll = await rewindAgy(t.s, first.id, false, makeLs);
      expect(rewoundAll).toEqual({ files: false, kept: [] });
      expect(t.chat.items()).toEqual([]);
      expect(t.info.last_message).toBeUndefined();
      expect(t.info.last_ask).toBeUndefined();
    } finally {
      await ls.close();
    }
  });

  agyIt('T-290: concurrent rewind is refused cleanly, while a send arriving during rewind queues after it instead of aborting it', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый ход', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();
    const sid = t.s.sessionId!;
    const first = t.chat.items().find((i) => i.kind === 'user')!;

    const ls = await fakeLs('tok');
    try {
      ls.steps.set(sid, [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'первый ход' }], userResponse: 'первый ход' } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' },
      ]);
      let releaseFind!: () => void;
      const enteredFind = new Promise<void>((resolve) => {
        releaseFind = resolve;
      });
      let unblockFind!: () => void;
      const waitFind = new Promise<void>((resolve) => {
        unblockFind = resolve;
      });
      const slowFind = async () => {
        releaseFind();
        await waitFind;
        return new AgyLs(ls.port, 'tok');
      };

      const rw1 = rewindAgy(t.s, first.id, false, slowFind);
      await enteredFind;
      expect(t.s.isRewinding()).toBe(true);
      await expect(rewindAgy(t.s, first.id, false, async () => new AgyLs(ls.port, 'tok'))).rejects.toThrow('откат уже идёт');
      // A message sent while rewind is in progress waits behind the rewind instead of causing a false BUSY abort.
      const sent = t.s.send('после отката', []);
      unblockFind();
      await expect(rw1).resolves.toEqual({ files: false, kept: [] });
      await sent;
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
      expect(t.hooks.filter((h) => h.event === 'stop')[1].payload).toMatchObject({ last_assistant_message: 'ok: после отката' });
    } finally {
      await ls.close();
    }
  });

  agyIt('T-303: switches ACP auth in-band between QED provider (gemini-api-key) and Google (oauth-personal) without leaking bridge token to journal', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const bridgeToken = 'bridge-secret-token-t303';
    const t = await setup({}, { bridgeToken });
    t.info.agy_provider = 'fbafe487';
    t.info.agy_model = 'deepseek-v4.1-flash:1017';
    t.info.agy_effort = 'high';

    await t.s.begin({ cwd: t.dir }, { prompt: 'turn on provider' });
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);

    const auths = () => t.received().filter((m) => m.method === 'authenticate');
    expect(auths()).toHaveLength(1);
    expect(auths()[0].params).toEqual({ methodId: 'gemini-api-key', _meta: { apiKey: bridgeToken } });
    // Bridge token must NEVER be written in plain text into the journal on disk
    expect(fs.readFileSync(t.spec.journal, 'utf8')).not.toContain(bridgeToken);

    // Switch live to Google model → authenticates oauth-personal before the next turn
    t.s.setModel('gemini-3.8-flash', 'low', null);
    t.info.agy_model = 'gemini-3.8-flash';
    delete t.info.agy_provider;
    await t.s.send('turn on google', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(auths()).toHaveLength(2);
    expect(auths()[1].params).toEqual({ methodId: 'oauth-personal' });

    // Switch live back to QED provider → authenticates gemini-api-key again
    t.s.setModel('deepseek-v4.1-flash:1017', 'high', 'fbafe487');
    t.info.agy_model = 'deepseek-v4.1-flash:1017';
    t.info.agy_provider = 'fbafe487';
    await t.s.send('back to provider', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    expect(auths()).toHaveLength(3);
    expect(auths()[2].params).toEqual({ methodId: 'gemini-api-key', _meta: { apiKey: bridgeToken } });
    expect(fs.readFileSync(t.spec.journal, 'utf8')).not.toContain(bridgeToken);
  });

  agyIt('T-326: rewinding to an assistant text item over TUI handoff keeps that answer, drops later turns, and resets background/limit state without a bogus stop hook', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый ход', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй ход', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    t.info.state = 'background';
    t.info.background_kinds = ['subagent'];
    t.info.last_ask = 'Тебе: вопрос второго хода?';
    await t.chat.readNow();
    const sid = t.s.sessionId!;
    const firstText = t.chat.items().find((i) => i.kind === 'text');
    expect(firstText).toMatchObject({ kind: 'text', text: 'ok: первый ход' });

    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      ls.steps.set(sid, [userStep('первый ход'), ansStep('ok: первый ход'), userStep('второй ход'), ansStep('ok: второй ход')]);

      const stateFile = path.join(t.dir, 'state', `${sid}.json`);
      const makeLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = last < 0 ? [] : saved.history.slice(0, last + 1);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
        };
        return client;
      };

      const stopsBefore = t.hooks.filter((h) => h.event === 'stop').length;
      t.s.terminalAttached();
      await until(() => t.host.tuiOpen && t.s.terminalOpen());
      const rewound = await rewindAgy(t.s, firstText!.id, false, makeLs);
      expect(rewound).toEqual({ files: false, kept: [] });
      expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep').at(-1)?.body).toEqual({ cascadeId: sid, stepIndex: 1, conversationOnly: true });
      expect(t.chat.items().map((i) => (i.kind === 'user' || i.kind === 'text' ? `${i.kind}:${i.text}` : i.kind))).toEqual(['user:первый ход', 'text:ok: первый ход']);
      expect(t.info.state).toBe('waiting');
      expect(t.info.background_kinds).toBeUndefined();
      expect(t.info.last_ask).toBeUndefined();
      expect(t.info.last_message).toBe('ok: первый ход');
      // No bogus stop hook fired by reloadAround's session/load
      expect(t.hooks.filter((h) => h.event === 'stop')).toHaveLength(stopsBefore);
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 (В2/В4): steer keeps separate user rows after session/load and answered pending ask_question stays closed without duplicate user row', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    // В2: steer (`slow: first` + `second`) then reload -> still two distinct user rows
    await t.s.send('slow: first', []);
    await until(() => t.s.isWorking());
    await t.s.send('second', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.reloadAround(async () => undefined);
    expect(t.chat.items().filter((i) => i.kind === 'user').map((u) => (u.kind === 'user' ? u.text : ''))).toEqual(['slow: first', 'second']);

    // В4: ask_question answered from the board stays closed across session/load with no extra user row
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    const open = t.chat.conversation().openAsk();
    expect(open?.ask).toBeTruthy();
    expect(t.s.answer(open!.ask!, { 'Which color?': 'Blue' })).toBe(true);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    await t.s.reloadAround(async () => undefined);
    expect(t.chat.conversation().openAsk()).toBeNull();
    expect(t.s.heldQuestion()).toBeNull();
    const q = t.chat.items().find((i) => i.kind === 'question');
    expect(q && q.kind === 'question' ? { ask: q.ask, answers: q.answers } : null).toEqual({ ask: undefined, answers: { 'Which color?': 'Blue' } });
    expect(t.chat.items().filter((i) => i.kind === 'user').map((u) => (u.kind === 'user' ? u.text : ''))).toEqual(['slow: first', 'second', 'ask: color']);
  });

  agyIt('T-326 (В5): refuses rewind while question is open and blocks answer() during an active rewind', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();
    const open = t.chat.conversation().openAsk()!;
    expect(open?.ask).toBeTruthy();
    const firstUser = t.chat.items().find((i) => i.kind === 'user')!;

    const ls = await fakeLs('tok');
    try {
      ls.steps.set(t.s.sessionId!, [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'ask: color' }], userResponse: 'ask: color' } },
      ]);
      // 1. Open question rejects rewind with 409 before touching LS
      await expect(rewindAgy(t.s, firstUser.id, false, async () => new AgyLs(ls.port, 'tok'))).rejects.toThrow(/ждёт ответ на вопрос/);
      expect(ls.calls).toEqual([]);

      // Answer the question so rewind can run
      expect(t.s.answer(open.ask!, { 'Which color?': 'Blue' })).toBe(true);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);

      // 2. During an active rewind, answer() returns false and sends nothing
      let entered!: () => void;
      const inRewind = new Promise<void>((r) => {
        entered = r;
      });
      let release!: () => void;
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const rw = t.s.runRewind(async () => {
        entered();
        await hold;
      });
      await inRewind;
      const promptsBefore = t.prompts().length;
      expect(t.s.answer(open.ask!, { 'Which color?': 'Red' })).toBe(false);
      release();
      await rw;
      await new Promise((r) => setTimeout(r, 80));
      expect(t.prompts()).toHaveLength(promptsBefore);
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 (В6): real quota failure with auto-sleep off does not block immediate or later rewinds', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('fail: quota now', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    await until(() => !t.s.isWorking());
    t.info.state = 'limit';
    expect(t.s.hasPendingInput()).toBe(false);

    // Next successful turn clears limitStop via turnStarted() as well
    await t.s.send('второй', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.s.hasPendingInput()).toBe(false);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('fail: quota now'), userStep('второй'), ansStep('ok: второй')]);
      const second = t.chat.items().filter((i) => i.kind === 'user').at(-1)!;
      // Also trigger a fresh quota failure right before rewind to test immediate rewind from state === 'limit'
      await t.s.send('fail: quota again', []);
      await until(() => t.hooks.filter((h) => h.event === 'stop-failure').length === 2);
      await until(() => !t.s.isWorking());
      t.info.state = 'limit';
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('fail: quota now'), userStep('второй'), ansStep('ok: второй'), userStep('fail: quota again')]);
      const r = await rewindAgy(t.s, second.id, false, async () => new AgyLs(ls.port, 'tok'));
      expect(r).toEqual({ files: false, kept: [] });
      expect(t.info.state).toBe('waiting');
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 (В8 + К4): keptNote is visible immediately after rewindAgy, survives session/load, drops on new turn; failed reload drops stale rows and blocks send until recovered', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const fileA = path.join(t.dir, 'manual.txt');
    fs.writeFileSync(fileA, 'edited-by-agy\nplus-manual\n');

    const ls = await fakeLs('tok');
    try {
      const U = 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED';
      const D = 'UNIFIED_DIFF_LINE_TYPE_DELETE';
      const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
      const { pathToFileURL } = await import('node:url');
      const uriA = pathToFileURL(fileA).href;
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      const editStep: AgyStep = {
        type: 'CORTEX_STEP_TYPE_CODE_ACTION',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { toolCall: { id: 'e_man', name: 'edit_file' } },
        codeAction: {
          actionSpec: { command: { isEdit: true, file: { absoluteUri: uriA } } },
          actionResult: { edit: { absoluteUri: uriA, diff: { endLine: 2, unifiedDiff: { lines: [{ text: 'orig', type: D }, { text: 'edited-by-agy', type: I }, { type: U }] } } } },
        },
      };
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('второй'), editStep, ansStep('ok: второй')]);
      const makeLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = last < 0 ? [] : saved.history.slice(0, last + 1);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
        };
        return client;
      };

      const second = t.chat.items().filter((i) => i.kind === 'user')[1]!;
      const r = await rewindAgy(t.s, second.id, true, makeLs);
      expect(r).toEqual({ files: false, kept: ['manual.txt'] });
      // В8 part 1: immediately present in chat.items() right after rewindAgy resolves (no extra polling or readNow needed!)
      expect(t.chat.items().some((i) => i.kind === 'note' && i.text.includes('manual.txt'))).toBe(true);
      // В8 part 2: survives a subsequent session/load of the same conversation state
      await t.s.reloadAround(async () => undefined);
      expect(t.chat.items().some((i) => i.kind === 'note' && i.text.includes('manual.txt'))).toBe(true);
      // В8 part 3: drops once a new turn runs and history reloads
      await t.s.send('третий', []);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
      await t.s.reloadAround(async () => undefined);
      expect(t.chat.items().some((i) => i.kind === 'note' && i.text.includes('manual.txt'))).toBe(false);

      // К4 live: confirmed cut whose session/load fails throws 409, drops stale rows, blocks sends until reload succeeds
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('третий'), ansStep('ok: третий')]);
      const third = t.chat.items().filter((i) => i.kind === 'user')[1]!;
      const savedBackup = fs.readFileSync(stateFile);
      const breakLoadLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          // Remove state file so both session/load attempts fail after the confirmed LS cut
          fs.unlinkSync(stateFile);
        };
        return client;
      };
      await expect(rewindAgy(t.s, third.id, false, breakLoadLs)).rejects.toThrow(/разговор урезан, но Antigravity не загрузил его снова/);
      // Stale pre-rewind user/text rows are gone, replaced by the error note
      expect(t.chat.items().some((i) => i.kind === 'user' && i.text === 'третий')).toBe(false);
      expect(t.chat.items().some((i) => i.kind === 'note' && i.note === 'error' && i.text.includes('разговор урезан'))).toBe(true);
      // Sending while unloaded refuses instead of silently prompting a closed conversation
      await expect(t.s.send('не должно пройти', [])).rejects.toThrow(/Antigravity не загрузил разговор заново/);
      // Once state recovers, send reloads and succeeds cleanly
      const recovered = JSON.parse(savedBackup.toString('utf8')) as { history: unknown[] };
      recovered.history = recovered.history.slice(0, 2);
      fs.writeFileSync(stateFile, JSON.stringify(recovered));
      await t.s.send('после восстановления', []);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 4);
      expect(t.hooks.filter((h) => h.event === 'stop')[3].payload).toMatchObject({ last_assistant_message: 'ok: после восстановления' });
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 2 (К1): full session TUI handoff refuses stale repeat itemId when terminal replaced conversation prefix and leaves new file intact', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('first', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('repeat', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const oldRepeat = t.chat.items().filter((i) => i.kind === 'user')[1]!;
    expect(oldRepeat.text).toBe('repeat');

    const fileX = path.join(t.dir, 'x.txt');
    fs.writeFileSync(fileX, 'terminal content\n');
    const { pathToFileURL } = await import('node:url');
    const uriX = pathToFileURL(fileX).href;
    const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
    const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
    const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
    const createX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w_term', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uriX } } },
        actionResult: { edit: { createFile: true, absoluteUri: uriX, diff: { unifiedDiff: { lines: [{ text: 'terminal content', type: I }, { type: I }] } } } },
      },
    };

    const ls = await fakeLs('tok');
    try {
      // Simulate terminal rewinding to start and branching into [repeat, different, Write x.txt]
      t.s.terminalAttached();
      await until(() => t.host.tuiOpen && t.s.terminalOpen());
      const stateFile = path.join(t.dir, 'state', `${sid}.json`);
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
      saved.history = [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'repeat' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'different' } },
        { sessionUpdate: 'tool_call', toolCallId: 'w_term', name: 'write_file', status: 'completed', kind: 'edit', locations: [{ path: fileX }] },
      ];
      fs.writeFileSync(stateFile, JSON.stringify(saved));
      ls.steps.set(sid, [userStep('repeat'), ansStep('different'), createX]);

      await expect(rewindAgy(t.s, oldRepeat.id, true, async () => new AgyLs(ls.port, 'tok'))).rejects.toThrow(/это сообщение не нашлось в разговоре Antigravity/);
      expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep')).toHaveLength(0);
      expect(fs.existsSync(fileX)).toBe(true);
      expect(fs.readFileSync(fileX, 'utf8')).toBe('terminal content\n');
      const users = t.chat.items().filter((i) => i.kind === 'user');
      expect(users.map((u) => u.text)).toEqual(['repeat']);
      expect(users[0].id).not.toBe(oldRepeat.id);
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 2 (К4): reloadAround syncs chat and session summary even when fn() throws after session/load succeeds, and keeps limit state when not rewound', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    t.info.last_message = 'ok: второй';
    t.info.state = 'limit';

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    await expect(
      t.s.reloadAround(async () => {
        // External state changed to only turn 1, then fn() throws (e.g. unverified cut)
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
        saved.history = saved.history.slice(0, 2);
        fs.writeFileSync(stateFile, JSON.stringify(saved));
        throw new Error('verification mismatch');
      }),
    ).rejects.toThrow('verification mismatch');

    // Chat and last_message reflect the actually loaded 1-turn history instead of stale turn 2
    expect(t.chat.items().filter((i) => i.kind === 'user').map((u) => (u.kind === 'user' ? u.text : ''))).toEqual(['первый']);
    expect(t.info.last_message).toBe('ok: первый');
    // Because fn() threw (`rewound === false`), limit state was not erroneously cleared
    expect(t.info.state).toBe('limit');
  });

  agyIt('T-326 Round 2 (В4): rewinding directly to an answered ask_question reopens it with a fresh ask token, no answers, and allows answering again', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();
    const initialAsk = t.chat.conversation().openAsk()!;
    expect(initialAsk.ask).toBeTruthy();
    const oldAskToken = initialAsk.ask!;
    expect(t.s.answer(oldAskToken, { 'Which color?': 'Blue' })).toBe(true);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    expect(t.chat.conversation().openAsk()).toBeNull();

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const askStep: AgyStep = {
        type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { toolCall: { id: initialAsk.id, name: 'ask_question' } },
      };
      const ansStep: AgyStep = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok: Blue' } };
      ls.steps.set(sid, [userStep('ask: color'), askStep, ansStep]);

      const makeLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          // Rewind keeps user + tool_call + tool_call_update(pending) + ask text (first 4 updates), dropping the answer
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = saved.history.slice(0, 4);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
        };
        return client;
      };

      const r = await rewindAgy(t.s, initialAsk.id, false, makeLs);
      expect(r).toEqual({ files: false, kept: [] });
      const reopened = t.chat.items().find((i) => i.kind === 'question');
      expect(reopened && reopened.kind === 'question').toBe(true);
      if (reopened && reopened.kind === 'question') {
        expect(reopened.ask).toBeTruthy();
        expect(reopened.ask).not.toBe(oldAskToken);
        expect(reopened.answers).toBeUndefined();
      }
      const openNow = t.chat.conversation().openAsk()!;
      expect(openNow.ask).toBeTruthy();
      expect(t.s.answer(oldAskToken, { 'Which color?': 'Red' })).toBe(false);
      expect(t.s.answer(openNow.ask!, { 'Which color?': 'Green' })).toBe(true);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
      await t.chat.readNow();
      const finalQ = t.chat.items().find((i) => i.kind === 'question');
      expect(finalQ && finalQ.kind === 'question' ? { ask: finalQ.ask, answers: finalQ.answers } : null).toEqual({
        ask: undefined,
        answers: { 'Which color?': 'Green' },
      });
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 2 (В10): tool_call_update with terminal status and omitted name clears heldQuestion and unblocks rewind', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();
    const open = t.chat.conversation().openAsk()!;
    expect(open).toBeTruthy();
    expect(t.s.heldQuestion()).toBe('Which color?');

    // Inject a live tool_call_update for the same toolCallId WITHOUT the `name` field, as real ACP updates can omit `name`
    const sid = t.s.sessionId!;
    t.host.write('a', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: open.id, status: 'completed' } },
    });
    await until(() => t.s.heldQuestion() === null);
    await t.chat.readNow();
    expect(t.s.hasOpenAsk()).toBe(false);
    expect(t.chat.conversation().openAsk()).toBeNull();

    const ls = await fakeLs('tok');
    try {
      ls.steps.set(sid, [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'ask: color' }], userResponse: 'ask: color' } },
      ]);
      const firstUser = t.chat.items().find((i) => i.kind === 'user')!;
      const r = await rewindAgy(t.s, firstUser.id, false, async () => new AgyLs(ls.port, 'tok'));
      expect(r).toEqual({ files: false, kept: [] });
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 2 (В11): /clear closes open question card, rejects old ask token, prevents mutation on new prompt, and unblocks rewind in new conversation', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();
    const oldOpen = t.chat.conversation().openAsk()!;
    expect(oldOpen?.ask).toBeTruthy();
    expect(t.s.heldQuestion()).toBe('Which color?');

    // Start new conversation via /clear while the question is open
    await t.s.send('/clear', []);
    expect(t.s.heldQuestion()).toBeNull();
    expect(t.s.hasOpenAsk()).toBe(false);
    expect(t.chat.conversation().openAsk()).toBeNull();
    expect(t.s.answer(oldOpen.ask!, { 'Which color?': 'Red' })).toBe(false);
    const oldCardAfterClear = t.chat.items().find((i) => i.id === oldOpen.id);
    expect(oldCardAfterClear && oldCardAfterClear.kind === 'question' ? { ask: oldCardAfterClear.ask, declined: oldCardAfterClear.declined } : null).toEqual({
      ask: undefined,
      declined: true,
    });

    // Normal message in the new conversation does not mutate old card and can be rewound cleanly
    await t.s.send('новая тема', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    const oldCardLater = t.chat.items().find((i) => i.id === oldOpen.id);
    expect(oldCardLater && oldCardLater.kind === 'question' ? oldCardLater.answers : null).toBeUndefined();

    const newSid = t.s.sessionId!;
    const newUser = t.chat.items().filter((i) => i.kind === 'user').at(-1)!;
    const ls = await fakeLs('tok');
    try {
      ls.steps.set(newSid, [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'новая тема' }], userResponse: 'новая тема' } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok: новая тема' } },
      ]);
      const r = await rewindAgy(t.s, newUser.id, false, async () => new AgyLs(ls.port, 'tok'));
      expect(r).toEqual({ files: false, kept: [] });
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 3 (К1): full session TUI handoff refuses repeat itemId when terminal kept both user texts but changed first reply, leaving x.txt untouched', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('first', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('repeat', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const oldRepeat = t.chat.items().filter((i) => i.kind === 'user')[1]!;
    expect(oldRepeat.text).toBe('repeat');

    const fileX = path.join(t.dir, 'x.txt');
    fs.writeFileSync(fileX, 'terminal x\n');
    const { pathToFileURL } = await import('node:url');
    const uriX = pathToFileURL(fileX).href;
    const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
    const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
    const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
    const createX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w_term2', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uriX } } },
        actionResult: { edit: { createFile: true, absoluteUri: uriX, diff: { unifiedDiff: { lines: [{ text: 'terminal x', type: I }, { type: I }] } } } },
      },
    };

    const ls = await fakeLs('tok');
    try {
      t.s.terminalAttached();
      await until(() => t.host.tuiOpen && t.s.terminalOpen());
      const stateFile = path.join(t.dir, 'state', `${sid}.json`);
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
      saved.history = [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'different first reply' } },
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'repeat' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'different' } },
        { sessionUpdate: 'tool_call', toolCallId: 'w_term2', name: 'write_file', status: 'completed', kind: 'edit', locations: [{ path: fileX }] },
      ];
      fs.writeFileSync(stateFile, JSON.stringify(saved));
      ls.steps.set(sid, [userStep('first'), ansStep('different first reply'), userStep('repeat'), ansStep('different'), createX]);

      await expect(rewindAgy(t.s, oldRepeat.id, true, async () => new AgyLs(ls.port, 'tok'))).rejects.toThrow(/это сообщение не нашлось в разговоре Antigravity/);
      expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep')).toHaveLength(0);
      expect(fs.existsSync(fileX)).toBe(true);
      expect(fs.readFileSync(fileX, 'utf8')).toBe('terminal x\n');
      const users = t.chat.items().filter((i) => i.kind === 'user');
      expect(users.map((u) => u.text)).toEqual(['first', 'repeat']);
      expect(users[1].id).not.toBe(oldRepeat.id);
    } finally {
      await ls.close();
    }
  });

  agyIt('T-344: new tool_call or thought arriving while self-turn Stop is queued or in-flight never sticks status in waiting', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 60, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgstay: python build.py', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    expect(t.info.state).toBe('background');

    const sid = t.s.sessionId!;
    const journal = parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries;
    const bgCallId = journal
      .map((e) => (e.m.params as { update?: { toolCallId?: string; name?: string } } | undefined)?.update)
      .find((u) => u?.name === 'run_command')?.toolCallId!;
    expect(bgCallId).toBeTruthy();

    // Gate the first self-turn Stop hook so it simulates a slow `qed hook stop` subprocess (1-3 s on Windows)
    const origRunHook = t.app.runHook;
    let gateStop = true;
    let enteredStop!: () => void;
    const stopInFlight = new Promise<void>((r) => { enteredStop = r; });
    let releaseStop!: () => void;
    const allowStop = new Promise<void>((r) => { releaseStop = r; });
    t.app.runHook = async (event, payload, env, cwd) => {
      if (event === 'stop' && gateStop) {
        gateStop = false;
        enteredStop();
        await allowStop;
      }
      return origRunHook(event, payload, env, cwd);
    };

    const emit = (update: Record<string, unknown>) =>
      t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });

    // Background command completes → self-turn emits intermediate text → selfTimer fires and enters runHook('stop')
    emit({ sessionUpdate: 'tool_call_update', toolCallId: bgCallId, name: 'run_command', status: 'completed' });
    emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверяю результат сборки...' } });
    await stopInFlight;
    expect(t.info.state).toBe('running');

    // 1) While Stop #2 is in-flight, another text fires selfTimer AGAIN → queues a second finishSelfTurn in lifecycle queue!
    //    Then BEFORE Stop #2 finishes, a new tool_call + thought arrive, invalidating the queued Stop and keeping self-turn active.
    emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ещё промежуточный текст.' } });
    // Wait until selfTurnSettleMs (60 ms) fires and queues the second finishSelfTurn behind the in-flight Stop
    await until(() => !t.s.isWorking());
    expect(t.s.isWorking()).toBe(false);

    // New tool_call + thought arrive while Stop #2 is STILL in-flight AND Stop #3 is queued behind it
    emit({ sessionUpdate: 'tool_call', toolCallId: 'call_active_1', name: 'read_file', kind: 'read', status: 'in_progress' });
    emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Анализирую файл...' } });
    await until(() => t.s.isWorking());

    // Now release the in-flight Stop #2 (origRunHook will temporarily set info.state = 'waiting')
    releaseStop();
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);

    // Give lifecycle queue time to drain the queued (now stale) Stop #3
    await new Promise((r) => setTimeout(r, 120));
    // Stale queued Stop #3 MUST have been skipped, and status MUST be restored to `running` (NOT stuck in `waiting`)!
    expect(t.hooks.filter((h) => h.event === 'stop')).toHaveLength(2);
    expect(t.s.isWorking()).toBe(true);
    expect(t.info.state).toBe('running');

    // Subsequent tool updates keep status in `running`
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'call_active_1', name: 'read_file', kind: 'read', status: 'completed' });
    emit({ sessionUpdate: 'tool_call', toolCallId: 'call_active_2', name: 'edit_file', kind: 'edit', status: 'in_progress' });
    await new Promise((r) => setTimeout(r, 80));
    expect(t.info.state).toBe('running');
    expect(t.hooks.filter((h) => h.event === 'stop')).toHaveLength(2);

    // Real final answer settles cleanly into `waiting`
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'call_active_2', name: 'edit_file', kind: 'edit', status: 'completed' });
    emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Сборка и правки завершены.' } });
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    expect(t.hooks.filter((h) => h.event === 'stop')[2].payload).toMatchObject({
      last_assistant_message: 'Сборка и правки завершены.',
      stop_hook_active: true,
      background_tasks: [],
    });
    expect(t.info.state).toBe('waiting');
    expect(t.s.isWorking()).toBe(false);
  });

  agyIt('T-344: child subagent does not resolve onTurnEnded prematurely when self-turn activity resumes mid-Stop', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 60, selfTurnIdleMs: 5_000 });
    t.info.task = null;
    t.info.parent_session = 'parent-1';
    t.info.subagent_depth = 1;
    const outcomes: AgyTurnOutcome[] = [];
    t.app.onTurnEnded = (_id, outcome) => outcomes.push(outcome);

    await t.s.begin({ cwd: t.dir }, { prompt: 'bgstay: python analyze.py' });
    await until(() => t.info.state === 'background');
    expect(outcomes).toHaveLength(0);

    const sid = t.s.sessionId!;
    const journal = parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries;
    const bgCallId = journal
      .map((e) => (e.m.params as { update?: { toolCallId?: string; name?: string } } | undefined)?.update)
      .find((u) => u?.name === 'run_command')?.toolCallId!;
    const emit = (update: Record<string, unknown>) =>
      t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } });

    // Hold the child's first self-turn hook call
    const origHook = t.s.hook.bind(t.s);
    let gate = true;
    let entered!: () => void;
    const inHook = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const allow = new Promise<void>((r) => { release = r; });
    t.s.hook = async (event, extra) => {
      if (event === 'stop' && gate) {
        gate = false;
        entered();
        await allow;
      }
      return origHook(event, extra);
    };

    emit({ sessionUpdate: 'tool_call_update', toolCallId: bgCallId, name: 'run_command', status: 'completed' });
    emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Промежуточная реплика.' } });
    await inHook;

    // Activity resumes while hook('stop') is in-flight
    emit({ sessionUpdate: 'tool_call', toolCallId: 'child_read', name: 'read_file', kind: 'read', status: 'in_progress' });
    await until(() => t.s.isWorking());
    release();
    await new Promise((r) => setTimeout(r, 100));

    // Must NOT resolve onTurnEnded prematurely and must stay `running`
    expect(outcomes).toHaveLength(0);
    expect(t.info.state).toBe('running');

    // Final answer resolves onTurnEnded once with the real answer
    emit({ sessionUpdate: 'tool_call_update', toolCallId: 'child_read', name: 'read_file', kind: 'read', status: 'completed' });
    emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Финальный вывод субагента.' } });
    await until(() => outcomes.length === 1);
    expect(outcomes[0]).toEqual({ status: 'completed', answer: 'Финальный вывод субагента.' });
    expect(t.info.state).toBe('waiting');
  });

  agyIt('T-363: legacy ACP refuses send without silent substitution when agy rejects chosen model, preserving choice and SessionStart context', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    try {
      const t = await setup({ 'session-start': [{ context: 'важный контекст старта', block: null }] }, { models: 'gemini-4-helium-high,gemini-4-helium-low' });
      t.info.agy_model = 'gemini-4-neon';
      t.info.agy_effort = 'high';
      await t.s.begin({ cwd: t.dir }, {});

      await expect(t.s.send('не подменяй модель', [])).rejects.toMatchObject({
        status: 409,
        code: 'agy-model-unavailable',
      });
      expect(t.prompts()).toHaveLength(0);
      expect(t.hooks.filter((h) => h.event === 'user-prompt-submit')).toHaveLength(0);
      expect(t.info.agy_model).toBe('gemini-4-neon');
      expect(t.info.agy_effort).toBe('high');

      // Explicit choice of an available model succeeds and still delivers preserved SessionStart context
      t.s.setModel('gemini-4-helium', 'low');
      await t.s.send('отправь на гелии', []);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
      expect(t.prompts()).toHaveLength(1);
      expect(t.prompts()[0][0].text).toContain('важный контекст старта');
      expect(t.prompts()[0][1]).toEqual({ type: 'text', text: 'отправь на гелии' });
    } finally {
    }
  });

  agyIt('T-390: legacy ACP confirms acceptance once host writes session/prompt (without waiting for turn end)', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    let accepted = 0;
    await t.s.send('медленный: первый', [], { onAccepted: () => accepted++, strictDelivery: true });
    expect(accepted).toBe(1);
    await until(() => t.prompts().length === 1);
    // Mid-turn steer also confirms acceptance via host write
    await t.s.send('уточнение', [], { onAccepted: () => accepted++, strictDelivery: true });
    expect(accepted).toBe(2);
    await until(() => t.prompts().length === 2);
  });
});

describe('AgySession over the host and a fake agy acp (timing & global spies)', () => {
  agyIt('a turn agy begins itself (a subagent reports back): its text is whole in the chat, a Stop once it pauses', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bg: go', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2, 15_000);
    const stops = t.hooks.filter((h) => h.event === 'stop');
    expect(stops[1].payload).toMatchObject({ last_assistant_message: 'субагент ответил', stop_hook_active: true });
    await t.chat.readNow();
    const texts = t.chat.items().filter((i) => i.kind === 'text');
    expect(texts.at(-1)).toMatchObject({ text: 'субагент ответил' });
    expect(texts.every((i) => i.kind === 'text' && !i.live)).toBe(true);
  });

  agyIt('T-262: a background run_command leaves the session in background until it completes, wakes into running, then waits with the answer', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgcmd: python transcribe.py', []);
    await until(() => t.hooks.some((h) => h.event === 'stop'));
    const first = t.hooks.find((h) => h.event === 'stop')!;
    expect(first.payload.background_tasks).toMatchObject([{ type: 'shell', status: 'running', command: 'python transcribe.py' }]);
    expect(t.info.state).toBe('background');
    expect(t.info.background_kinds).toEqual(['shell']);
    // the background task finishes → self-turn switches to running (without premature stop during thinking), then waits
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.changed.some((c) => c.state === 'running')).toBe(true);
    const second = t.hooks.filter((h) => h.event === 'stop')[1];
    expect(second.payload.background_tasks).toEqual([]);
    expect(second.payload.last_assistant_message).toContain('Таймкод: 02:14:30');
    expect(t.info.state).toBe('waiting');
    expect(t.info.background_kinds).toBeUndefined();
    expect(t.info.last_ask).toBe('Тебе: посмотреть этот отрывок?');
  });

  agyIt('T-262: a daemon command (IsDaemon=true) is not awaited, while subagents and timers put the session in background', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgdaemon: node server.js', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    expect(t.info.state).toBe('waiting');
    expect(t.info.last_ask).toBe('Тебе: проверь в браузере.');

    await t.s.send('bgsub: find tests', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.info.state).toBe('background');
    expect(t.info.background_kinds).toEqual(['subagent']);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    expect(t.info.state).toBe('waiting');

    await t.s.send('bgtimer: check build', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 4);
    expect(t.info.state).toBe('background');
    expect(t.info.background_kinds).toEqual(['wakeup']);
  });

  agyIt('T-271: a subagent as agy 1.5.14 runs it — its spawn ends at once, the session waits for it, the chat shows it working, then its answer', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000, agyFiles: true });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('livesub: 600', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    // the spawn's call ended within milliseconds with nothing in it: the subagent still works
    const first = t.hooks.find((h) => h.event === 'stop')!;
    expect(first.payload.background_tasks).toMatchObject([{ type: 'subagent', status: 'running', description: 'Найди все тесты' }]);
    expect(t.info.state).toBe('background');
    expect(t.info.background_kinds).toEqual(['subagent']);
    await t.chat.readNow();
    await until(() => t.chat.agents()[0]?.steps === 1);
    const [agent] = t.chat.agents();
    expect(agent).toMatchObject({ description: 'Найди все тесты', type: 'Test Finder', state: 'running', background: true, steps: 1 });
    expect(t.chat.items().find((i) => i.kind === 'agent')).toMatchObject({ status: 'running', background: true });
    expect((await t.chat.agentItems(agent.id))?.map((i) => i.kind)).toEqual(['user', 'tool']);
    // its report: done with its answer, the row too; agy goes on with a turn of its own — then the session waits for the person
    await until(() => t.chat.agents()[0]?.state === 'done');
    expect(t.chat.agents()[0]).toMatchObject({ result: 'нашёл 12 тестов', steps: 2 });
    expect(t.chat.items().find((i) => i.kind === 'agent')).toMatchObject({ status: 'ok' });
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    const second = t.hooks.filter((h) => h.event === 'stop')[1];
    expect(second.payload.background_tasks).toEqual([]);
    expect(second.payload.last_assistant_message).toContain('Субагент нашёл 12 тестов');
    expect(t.changed.some((c) => c.state === 'running')).toBe(true);
    expect(t.info.state).toBe('waiting');
  });

  agyIt('an old subagent report during terminal history replay does not wake a session awaiting later work', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 60, agyFiles: true });
    await t.s.begin({ cwd: t.dir }, { prompt: 'livesub: 300' });
    const stops = () => t.hooks.filter((h) => h.event === 'stop').length;
    await until(() => stops() === 2);
    const later = 'bgstay: продолжительная команда';
    await t.s.send(later, []);
    await until(() => stops() === 3);
    expect(t.info.state).toBe('background');
    const changed = t.changed.length;
    const sessionId = t.s.sessionId!;
    const file = path.join(t.dir, 'state', sessionId + '.json');
    const history = JSON.parse(fs.readFileSync(file, 'utf8')).history as Array<{ sessionUpdate: string; content?: { text?: string } }>;
    const split = history.findIndex((u) => u.sessionUpdate === 'user_message_chunk' && u.content?.text === later);
    expect(split).toBeGreaterThan(0);
    const replay = (updates: typeof history) => {
      for (const update of updates) t.host.write('a', { method: 'session/update', params: { sessionId, update } });
    };
    // ACP streams the old agent before the more recent command. Its report is already on disk during this gap.
    t.host.write('h', { id: 'slow-load', method: 'session/load', params: { sessionId } });
    replay(history.slice(0, split));
    await new Promise((r) => setTimeout(r, 250));
    replay(history.slice(split));
    t.host.write('a', { id: 'slow-load', result: { sessionId } });
    await new Promise((r) => setTimeout(r, 150));
    expect(t.changed.slice(changed).some((i) => i.state === 'running')).toBe(false);
    expect(stops()).toBe(3);
    expect(t.info.background_kinds).toEqual(['shell']);
  });

  agyIt('T-271: a subagent that has not reported keeps the session waiting for it; Esc stops it — the chat shows it stopped', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000, agyFiles: true });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('livesub: hang', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await new Promise((r) => setTimeout(r, 250));
    expect(t.info.state).toBe('background');
    await t.chat.readNow();
    await until(() => t.chat.agents()[0]?.steps === 1 && t.chat.agents()[0]?.last === 'Команда · npx vitest list');
    expect(t.chat.agents()[0].state).toBe('running');
    // a new message and Esc: agy stops the subagents with the turn
    await t.s.send('slow: wait', []);
    await until(() => t.s.isWorking());
    await t.s.interrupt();
    await until(() => t.chat.agents()[0]?.state === 'stopped');
    expect(t.chat.items().find((i) => i.kind === 'agent')).toMatchObject({ status: 'error' });
  });

  agyIt('T-308: a new subagent is not prematurely settled by an older finished child on disk with a different call id', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000, agyFiles: true });
    await t.s.begin({ cwd: t.dir }, {});
    // First subagent finishes and leaves its files (with call_1) on disk.
    await t.s.send('livesub: 150', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    expect(t.info.state).toBe('waiting');
    // Second subagent's spawn returns at once before its own files appear; old child's call id must NOT settle it.
    const sid = t.s.sessionId!;
    const call2 = 'call_second_unlinked';
    t.host.write('c', { jsonrpc: '2.0', id: 'manual:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'spawn 2' }] } });
    t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: call2, name: 'invoke_subagent', args: { Prompt: 'Второй' }, status: 'in_progress', kind: 'other' } } });
    t.host.write('a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: call2, name: 'invoke_subagent', status: 'completed', kind: 'other' } } });
    t.host.write('a', { jsonrpc: '2.0', id: 'manual:1', result: { stopReason: 'end_turn' } });
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    expect(t.info.state).toBe('background');
    expect(t.info.background_kinds).toEqual(['subagent']);
    // Wait past several agentPollMs ticks: still waiting for the second subagent, not settled by the first!
    await new Promise((r) => setTimeout(r, 250));
    expect(t.info.state).toBe('background');
  });

  agyIt('T-262: a self-turn that starts another background command stays in background until the second command finishes', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('bgchain: go', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
    const stops = t.hooks.filter((h) => h.event === 'stop');
    expect(stopState(stops[0].payload)).toBe('background');
    expect(stopState(stops[1].payload)).toBe('background');
    expect(stops[1].payload.background_tasks).toMatchObject([{ type: 'shell', command: 'qed done T-1' }]);
    expect(stopState(stops[2].payload)).toBe('waiting');
    expect(stops[2].payload.background_tasks).toEqual([]);
    expect(t.info.state).toBe('waiting');
    expect(t.info.last_ask).toBe('Тебе: проверь прод.');
  });

  agyIt('T-275: child subagent skips task hooks, updates state directly, handles 503/quota/Esc without hanging, and waits for background self-turn', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { selfTurnSettleMs: 120, selfTurnIdleMs: 5_000 });
    t.info.task = null;
    t.info.parent_session = 'parent-1';
    t.info.subagent_depth = 1;
    const outcomes: AgyTurnOutcome[] = [];
    // attach onTurnEnded to the mock app backing t.s
    (t.s as unknown as { app: AgyApp }).app.onTurnEnded = (_id, outcome) => outcomes.push(outcome);

    await t.s.begin({ cwd: t.dir }, { prompt: 'проверь модули' });
    await until(() => outcomes.length === 1);
    expect(t.hooks).toEqual([]); // zero qed hook subprocess calls for child subagent
    expect(outcomes[0]).toEqual({ status: 'completed', answer: 'ok: проверь модули' });
    expect(t.info.state).toBe('waiting');

    // 503 capacity error resolves onTurnEnded with status: 'failed' and Russian 503 message immediately
    await t.s.send('fail503: now', []);
    await until(() => outcomes.length === 2);
    expect(t.hooks).toEqual([]);
    expect(outcomes[1]).toMatchObject({ status: 'failed', answer: '' });
    expect(outcomes[1].error).toContain('503');
    expect(t.info.state).toBe('waiting');

    // Quota error resolves onTurnEnded with status: 'failed' and sets state: 'limit' without hanging on limitHit
    await t.s.send('fail: quota', []);
    await until(() => outcomes.length === 3);
    expect(outcomes[2]).toMatchObject({ status: 'failed', answer: '' });
    expect(outcomes[2].error).toContain('квота');
    expect(t.info.state).toBe('limit');

    // Esc interruption resolves onTurnEnded with status: 'interrupted'
    await t.s.send('slow: wait', []);
    await until(() => t.s.isWorking());
    await t.s.interrupt();
    await until(() => outcomes.length === 4);
    expect(outcomes[3]).toEqual({ status: 'interrupted', answer: '' });
    expect(t.info.state).toBe('waiting');

    // Child running a background command does NOT resolve onTurnEnded until the reactive self-turn settles
    await t.s.send('bgcmd: python analyze.py', []);
    await until(() => t.info.state === 'background');
    expect(outcomes).toHaveLength(4);
    await until(() => outcomes.length === 5, 10_000);
    expect(outcomes[4].status).toBe('completed');
    expect(outcomes[4].answer).toContain('Таймкод: 02:14:30');
    expect(t.info.state).toBe('waiting');
    expect(t.hooks).toEqual([]);
  });


  agyIt('the open terminal shares its messages with the chat; the ACP replay keeps both rows and starts no new turn', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup({}, { tuiMs: '60000', selfTurnSettleMs: 30 });
    vi.stubEnv('QED_HOME', t.dir);
    try {
      await t.s.begin({ cwd: t.dir }, { prompt: 'первый вопрос' });
      await until(() => t.hooks.some((h) => h.event === 'stop'));
      const sid = t.s.sessionId!;
      const transcript = agyTranscript(sid)!;
      const state = path.join(t.dir, 'state', sid + '.json');
      const hooks = t.hooks.length;
      const changed = t.changed.length;
      t.s.terminalAttached();
      await until(() => t.s.terminalOpen());
      // The TUI writes both its human-readable transcript and the conversation the fresh ACP will load.
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      const native = [
        { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>из терминала</USER_REQUEST>' },
        { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'ответ из терминала' },
      ];
      fs.writeFileSync(transcript, native.map((n) => JSON.stringify(n) + '\n').join(''));
      const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
      saved.history.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'из терминала' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ответ из терминала' } },
      );
      fs.writeFileSync(state, JSON.stringify(saved));
      await until(() => t.chat.items().some((i) => i.kind === 'text' && i.text === native[1].content));
      const visible = t.chat.items();
      expect(t.s.terminalOpen()).toBe(true);
      expect(visible.slice(-2)).toMatchObject([{ kind: 'user', text: 'из терминала' }, { kind: 'text', text: 'ответ из терминала' }]);
      t.s.terminalDetached();
      await until(() => parseEntries(fs.readFileSync(t.spec.journal, 'utf8')).entries.some((e) => e.m.ev === 'tui-ready'));
      await t.chat.readNow();
      expect(t.chat.items()).toEqual(visible);
      expect(t.changed.slice(changed).some((i) => i.state === 'running')).toBe(false);
      expect(t.hooks).toHaveLength(hooks);
      await t.s.send('продолжим', []);
      await until(() => t.hooks.length === hooks + 2);
      expect(t.hooks.at(-1)?.payload.last_assistant_message).toBe('ok: продолжим');
    } finally {
      t.chat.stop();
      vi.unstubAllEnvs();
    }
  });

  agyIt('T-326 Round 2 (В8): ENOSPC during journal note writes falls back to in-memory chat note and stale-history invalidation', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const fileA = path.join(t.dir, 'manual.txt');
    fs.writeFileSync(fileA, 'edited-by-agy\nplus-manual\n');

    const ls = await fakeLs('tok');
    const origAppend = fs.appendFileSync.bind(fs);
    try {
      const U = 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED';
      const D = 'UNIFIED_DIFF_LINE_TYPE_DELETE';
      const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
      const { pathToFileURL } = await import('node:url');
      const uriA = pathToFileURL(fileA).href;
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      const editStep: AgyStep = {
        type: 'CORTEX_STEP_TYPE_CODE_ACTION',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { toolCall: { id: 'e_enospc', name: 'edit_file' } },
        codeAction: {
          actionSpec: { command: { isEdit: true, file: { absoluteUri: uriA } } },
          actionResult: { edit: { absoluteUri: uriA, diff: { endLine: 2, unifiedDiff: { lines: [{ text: 'orig', type: D }, { text: 'edited-by-agy', type: I }, { type: U }] } } } },
        },
      };
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('второй'), editStep, ansStep('ok: второй')]);

      let failJournalNote = false;
      const spy = vi.spyOn(fs, 'appendFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
        if (failJournalNote && typeof file === 'string' && path.resolve(file) === path.resolve(t.spec.journal) && String(data).includes('"ev":"note"')) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return origAppend(file, data, options);
      }) as typeof fs.appendFileSync);

      try {
        // 1. keptNote still appears in memory even when journal write fails with ENOSPC
        failJournalNote = true;
        const makeLs = async () => {
          const client = new AgyLs(ls.port, 'tok');
          const origRevert = client.revert.bind(client);
          client.revert = async (id: string, last: number) => {
            await origRevert(id, last);
            const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
            saved.history = saved.history.slice(0, last + 1);
            fs.writeFileSync(stateFile, JSON.stringify(saved));
          };
          return client;
        };
        const second = t.chat.items().filter((i) => i.kind === 'user')[1]!;
        const r = await rewindAgy(t.s, second.id, true, makeLs);
        expect(r).toEqual({ files: false, kept: ['manual.txt'] });
        expect(t.chat.items().some((i) => i.kind === 'note' && i.text.includes('manual.txt'))).toBe(true);

        // 2. Confirmed cut whose session/load fails ALSO clears stale rows in memory when journal write fails with ENOSPC
        const first = t.chat.items().find((i) => i.kind === 'user')!;
        const breakLoadLs = async () => {
          const client = new AgyLs(ls.port, 'tok');
          const origRevert = client.revert.bind(client);
          client.revert = async (id: string, last: number) => {
            await origRevert(id, last);
            fs.unlinkSync(stateFile);
          };
          return client;
        };
        await expect(rewindAgy(t.s, first.id, false, breakLoadLs)).rejects.toThrow(/разговор урезан, но Antigravity не загрузил его снова/);
        expect(t.chat.items().some((i) => i.kind === 'user')).toBe(false);
        expect(t.chat.items().some((i) => i.kind === 'note' && i.note === 'error' && i.text.includes('разговор урезан'))).toBe(true);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await ls.close();
    }
  });

  agyIt('T-326 Round 3 (В16): ENOSPC during session/load after confirmed cut never leaves stale pre-rewind rows visible in chat', async ({ agy }) => {
    const { setup, dirs, hosts, sessions } = agy;
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('второй', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    await t.chat.readNow();
    expect(t.chat.items().filter((i) => i.kind === 'user')).toHaveLength(2);

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const second = t.chat.items().filter((i) => i.kind === 'user')[1]!;
    const ls = await fakeLs('tok');
    const origAppend = fs.appendFileSync.bind(fs);
    let failJournal = false;
    const spy = vi.spyOn(fs, 'appendFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      if (failJournal && typeof file === 'string' && path.resolve(file) === path.resolve(t.spec.journal)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return origAppend(file, data, options);
    }) as typeof fs.appendFileSync);

    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('второй'), ansStep('ok: второй')]);

      const makeLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          await origRevert(id, last);
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = last < 0 ? [] : saved.history.slice(0, last + 1);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
          // Simulate ENOSPC starting right before reloadAround's session/load writes to journal
          failJournal = true;
        };
        return client;
      };

      await expect(rewindAgy(t.s, second.id, false, makeLs)).rejects.toThrow(/разговор урезан.*журнал сессии не записал загруженную историю на диск/);
      // Trajectory was cut to 2 steps, and stale turn-2 rows MUST NOT stay in chat.items()
      expect(ls.steps.get(sid)).toHaveLength(2);
      expect(t.chat.items().some((i) => i.kind === 'user' && i.text === 'второй')).toBe(false);
      expect(t.chat.items().some((i) => i.kind === 'text' && i.text === 'ok: второй')).toBe(false);
      expect(t.chat.items().some((i) => i.kind === 'note' && i.note === 'error' && i.text.includes('журнал сессии не записал загруженную историю'))).toBe(true);

      // Once disk space returns, next send reloads cleanly and restores the exact cut history + new turn
      failJournal = false;
      await t.s.send('третий', []);
      await until(() => t.hooks.filter((h) => h.event === 'stop').length === 3);
      await t.chat.readNow();
      expect(t.chat.items().filter((i) => i.kind === 'user').map((u) => (u.kind === 'user' ? u.text : ''))).toEqual(['первый', 'третий']);
    } finally {
      spy.mockRestore();
      await ls.close();
    }
  });

  agyIt('T-391: deliverSystemWake sends hidden <qed-context> without goOn/user row, honors ask/TUI/busy/limit guards, and piggybacks cleanly onto idle human send', async ({ agy }) => {
    let asleep = false;
    let wakeGateFn: (() => void) | null = null;
    let idleCount = 0;
    let wakeStartedCount = 0;

    const t = await agy.setup({}, { tuiMs: '60000' });
    const appObj = (t.s as unknown as { app: { sleepHold: (id: string, cb: () => void) => { drop(): void } | null; onParentIdleForWake?: (id: string) => void; onSystemWakeStarted?: (id: string) => void } }).app;
    appObj.sleepHold = (_id, cb) => {
      if (!asleep) return null;
      wakeGateFn = cb;
      return { drop: () => { wakeGateFn = null; } };
    };
    appObj.onParentIdleForWake = () => { idleCount++; };
    appObj.onSystemWakeStarted = () => { wakeStartedCount++; };

    await t.s.begin({ cwd: t.dir }, {});
    // Send one real human message first so replay proves the journal loaded real rows while hiding the system wake
    await t.s.send('Привет', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    t.info.last_ask = 'Тебе: проверить отчёт?';
    const promptHooksBeforeWake = t.hooks.filter((h) => h.event === 'user-prompt-submit').length;

    // 1) Hidden system wake delivers via <qed-context> without goOn, without fake user row, and preserves last_ask
    const r1 = await t.s.deliverSystemWake('<qed-subagent-wake>итог субагента 1</qed-subagent-wake>');
    expect(r1.status).toBe('delivered');
    expect(wakeStartedCount).toBe(1);
    expect(t.info.state).toBe('running');
    expect(t.info.last_ask).toBe('Тебе: проверить отчёт?');
    expect(t.hooks.filter((h) => h.event === 'user-prompt-submit')).toHaveLength(promptHooksBeforeWake);

    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 2);
    const stop1 = t.hooks.filter((h) => h.event === 'stop')[1];
    // Must NOT set stop_hook_active (goesOn = false!)
    expect(stop1?.payload.stop_hook_active).toBe(false);
    expect(idleCount).toBeGreaterThanOrEqual(1);

    // Zero fake user rows live in AgyChat (only the 1 real human message)!
    await t.chat.readNow();
    expect(t.chat.items().filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['Привет']);

    // Zero fake user rows after full journal replay from scratch!
    const replayed = new AgyChat({
      file: 'agy:replayed',
      journal: t.spec.journal,
      cwd: t.dir,
      onOps: () => undefined,
      files: () => [],
    });
    await replayed.start();
    try {
      await replayed.readNow();
      expect(replayed.items().some((i) => i.kind === 'text')).toBe(true);
      expect(replayed.items().filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''))).toEqual(['Привет']);
    } finally {
      replayed.stop();
    }

    // 2) Guard: open legacy TUI defers with tui_open and NEVER closes the TUI
    t.s.terminalAttached();
    await until(() => t.host.tuiOpen && t.s.terminalOpen());
    expect(await t.s.deliverSystemWake('<qed-subagent-wake>while-tui</qed-subagent-wake>')).toEqual({
      status: 'deferred',
      reason: 'tui_open',
    });
    expect(t.s.terminalOpen()).toBe(true);
    // Returning from TUI notifies onParentIdleForWake
    const idleBeforeReturn = idleCount;
    t.s.terminalDetached();
    await until(() => !t.s.terminalOpen() && idleCount > idleBeforeReturn);

    // 3) Guard: open ask_question defers with open_ask and never absorbs the ask
    const stopsBeforeAsk = t.hooks.filter((h) => h.event === 'stop').length;
    await t.s.send('ask: color', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length > stopsBeforeAsk);
    await t.chat.readNow();
    expect(t.s.hasOpenAsk()).toBe(true);
    expect(await t.s.deliverSystemWake('<qed-subagent-wake>while-ask</qed-subagent-wake>')).toEqual({
      status: 'deferred',
      reason: 'open_ask',
    });
    expect(t.s.hasOpenAsk()).toBe(true);
    const openAskCard = t.chat.conversation().openAsk();
    expect(openAskCard?.ask).toBeTruthy();
    const stopsBeforeAns = t.hooks.filter((h) => h.event === 'stop').length;
    await t.s.answer(openAskCard!.ask!, { 'Which color?': 'Blue' });
    await until(() => t.hooks.filter((h) => h.event === 'stop').length > stopsBeforeAns);
    await t.chat.readNow();
    expect(t.s.hasOpenAsk()).toBe(false);

    // 4) Guard: limit sleep defers with limit_sleep and notifies onParentIdleForWake on wake without calling goOn
    asleep = true;
    const promptsBeforeSleep = t.prompts().length;
    expect(await t.s.deliverSystemWake('<qed-subagent-wake>while-limit</qed-subagent-wake>')).toEqual({
      status: 'deferred',
      reason: 'limit_sleep',
    });
    const idleBeforeWake = idleCount;
    asleep = false;
    wakeGateFn?.();
    await until(() => idleCount > idleBeforeWake);
    // Limit wake notified idle coordinator instead of launching a goOn prompt
    expect(t.prompts().length).toBe(promptsBeforeSleep);

    // 5) Piggybacking onto simultaneous human send: includes <qed-subagent-wake> in <qed-context> without polluting visible user row
    let piggyAccepted = false;
    let piggySkipped = false;
    const stopsBeforePiggy = t.hooks.filter((h) => h.event === 'stop').length;
    await t.s.send('Разбери итог', [], {
      systemWakeContext: '<qed-subagent-wake>piggy-agy-event</qed-subagent-wake>',
      onAccepted: () => { piggyAccepted = true; },
      onWakeSkipped: () => { piggySkipped = true; },
    });
    expect(piggyAccepted).toBe(true);
    expect(piggySkipped).toBe(false);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length > stopsBeforePiggy);
    const lastPrompt = t.prompts().at(-1)!;
    expect(JSON.stringify(lastPrompt)).toContain('piggy-agy-event');
    expect(JSON.stringify(lastPrompt)).toContain('Разбери итог');
    await t.chat.readNow();
    const userTexts = t.chat.items().filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''));
    expect(userTexts.at(-1)).toBe('Разбери итог');
    expect(userTexts.join('\n')).not.toContain('piggy-agy-event');
  });
});
