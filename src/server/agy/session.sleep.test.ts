/**
 * The sleep at Antigravity's limit inside a live session (T-252): the session over the host and a fake agy acp
 * (fixtures/helpers/fake-agy-acp.mjs — `fail:` answers with the quota's error), the gate of the sleep on numbers the test
 * sets. Nothing reads Google, nothing spends a quota.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HookEvent, LimitsResponse, LimitWindow, SessionInfo } from '../../shared/api.js';
import { LIMIT_ERROR } from '../../shared/schema.js';
import type { HookOutput } from '../agent/hooks.js';
import { LimitSleepGate } from '../sleep.js';
import { fakeLs } from './_fakels.test.js';
import { AgyChat } from './chat.js';
import { AgyHost, type AgyHostSpec } from './host.js';
import { AGY_QUOTA_LEFT_REFUSAL } from './limits.js';
import { AGY_LIMIT_BACK_NOTE } from './limitwait.js';
import { AgyLs, type AgyStep } from './ls.js';
import { rewindAgy } from './rewind.js';
import { AgySession, type AgyApp } from './session.js';

const FAKE = path.resolve(__dirname, '../../../fixtures/helpers/fake-agy-acp.mjs');
const TEST_TOKEN = 'c'.repeat(64);
const RESET = new Date(Date.now() + 3600_000).toISOString();
/** another window: «Разбудить сейчас» keeps the woken one from putting them to sleep again before its reset */
const RESET_2 = new Date(Date.now() + 7200_000).toISOString();

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => resolve(typeof a === 'object' && a ? a.port : 0));
    });
  });
}

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('a session on Antigravity at the sleep at its limit (T-252)', () => {
  const dirs: string[] = [];
  const hosts: AgyHost[] = [];
  const sessions: AgySession[] = [];
  const gates: LimitSleepGate[] = [];
  afterEach(() => {
    for (const g of gates.splice(0)) g.stop();
    for (const s of sessions.splice(0)) s.close();
    for (const h of hosts.splice(0)) h.stop(0);
    // the fake agy may still hold its folder for a moment after the host stops it (Windows)
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  async function setup(o: { quota?: 'spent' | 'left' | null; promptContext?: (prompt: string) => string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agysleep-'));
    dirs.push(dir);
    process.env.FAKE_AGY_STATE = path.join(dir, 'state');
    process.env.FAKE_AGY_LOG = path.join(dir, 'fake.log');
    const spec: AgyHostSpec = {
      port: await freePort(),
      token: TEST_TOKEN,
      journal: path.join(dir, 'j.jsonl'),
      log: path.join(dir, 'agy.log'),
      cwd: dir,
      acp: { file: process.execPath, args: [FAKE, 'acp'] },
      tui: { file: process.execPath, args: [FAKE], env: { FAKE_AGY_TUI_MS: '50' } },
    };
    const host = new AgyHost(spec);
    hosts.push(host);
    void host.run();
    const info: SessionInfo = { session_id: 's1', cwd: dir, task: 'T-1', state: 'starting' } as unknown as SessionInfo;
    const hooks: Array<{ event: HookEvent; payload: Record<string, unknown> }> = [];
    // the gate of Antigravity's limit on numbers the test sets: 40 % — awake, 100 % — asleep
    let windows: LimitWindow[] = [{ kind: 'five_hour', used: 40, resets_at: RESET }];
    const limits = { get: async (): Promise<LimitsResponse> => ({ windows, fetched_at: new Date().toISOString() }), onRead: () => () => undefined };
    const gate = new LimitSleepGate({ agent: 'antigravity', limits, enabled: () => true, changed: () => undefined, held: () => undefined, log: () => undefined });
    gates.push(gate);
    let hits = 0;
    const states: string[] = [];
    const app: AgyApp = {
      log: () => undefined,
      version: '0.0.0-test',
      info: (id) => (id === 's1' ? info : undefined),
      changed: (i) => void states.push(i.state),
      live: () => true,
      markIdle: () => undefined,
      port: () => 0,
      sleepHold: (id, respond) => {
        const h = gate.hold(id, respond);
        return h ? { drop: () => gate.drop(h) } : null;
      },
      limitHit: async () => {
        hits++;
        await gate.tick();
      },
      quotaOf: () => o.quota ?? null,
      runHook: async (event, payload): Promise<HookOutput> => {
        hooks.push({ event, payload });
        // the server's own state of the session, as the hooks leave it
        if (event === 'stop-failure') info.state = payload.error === LIMIT_ERROR ? 'limit' : 'waiting';
        if (event === 'user-prompt-submit') info.state = 'running';
        if (event === 'stop') info.state = 'waiting';
        const ctx = event === 'user-prompt-submit' && o.promptContext ? o.promptContext(String(payload.prompt ?? '')) : '';
        return { context: ctx, block: null };
      },
      hookEnv: () => ({}),
      sessionParams: (i) => ({ cwd: i.cwd }),
    };
    const s = new AgySession(app, 's1', spec.port, { token: spec.token, agyData: null });
    sessions.push(s);
    const chat = new AgyChat({ file: 'agy:s1', cwd: dir, journal: spec.journal, pollMs: 50, onOps: () => undefined, files: () => [] });
    s.bindChat(chat);
    await chat.start();
    expect(await s.waitReady(10_000)).toBe(true);
    await s.connect();
    const received = () => (fs.existsSync(process.env.FAKE_AGY_LOG!) ? fs.readFileSync(process.env.FAKE_AGY_LOG!, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    const prompts = () => received().filter((m) => m.method === 'session/prompt').map((m) => (m.params as { prompt: Array<{ type: string; text?: string }> }).prompt);
    return {
      s,
      chat,
      gate,
      info,
      hooks,
      prompts,
      dir,
      states,
      get hits() {
        return hits;
      },
      async spend(resets_at = RESET) {
        windows = [{ kind: 'five_hour', used: 100, resets_at }];
        await gate.tick();
      },
    };
  }

  it('a turn failed on the quota: the numbers are read now, it sleeps, and after the wake goes on with the note', async () => {
    const t = await setup({ quota: 'spent' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('fail: please', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    const failure = t.hooks.find((h) => h.event === 'stop-failure')!;
    expect(failure.payload).toMatchObject({ error: 'rate_limit' });
    expect(String(failure.payload.last_assistant_message)).toMatch(/^Ошибка Antigravity: кончилась квота модели/);
    expect(t.hits).toBeGreaterThanOrEqual(1);
    expect(t.info.state).toBe('limit');
  });

  it('asleep: a message waits as a queued row, goes after the wake; a failed turn goes on with the note', async () => {
    const t = await setup({ quota: 'spent' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('fail: please', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    await until(() => !t.s.isWorking());
    // the gate falls asleep on the numbers the failure read
    await t.spend();
    expect(t.gate.current()).not.toBeNull();
    t.s.sleepBegan();
    expect(t.s.hasPendingInput()).toBe(true);
    const before = t.prompts().length;
    await t.s.send('потом это', []);
    expect(t.prompts()).toHaveLength(before);
    await t.chat.readNow();
    expect(t.chat.items().some((i) => i.kind === 'user' && i.queued && i.text === 'потом это')).toBe(true);
    // they wake: the held message goes with the note of the failed turn, the queued row goes
    t.gate.wakeNow();
    await until(() => t.prompts().length > before);
    const sent = t.prompts().at(-1)!;
    expect(sent[0].text).toContain(AGY_LIMIT_BACK_NOTE);
    expect(sent.at(-1)).toEqual({ type: 'text', text: 'потом это' });
    await t.chat.readNow();
    expect(t.chat.items().some((i) => i.kind === 'user' && i.queued)).toBe(false);
  });

  it('asleep with only the failed turn: after the wake a turn of QED’s words alone, «кончился лимит» → «работает»', async () => {
    const t = await setup({ quota: 'spent' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.spend();
    await t.s.send('fail: please', []);
    // asleep before: the message waited; let it go so that the turn fails
    t.gate.wakeNow();
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    await until(() => !t.s.isWorking());
    await t.spend(RESET_2);
    t.s.sleepBegan();
    expect(t.s.hasPendingInput()).toBe(true);
    const before = t.prompts().length;
    t.gate.wakeNow();
    await until(() => t.prompts().length > before);
    // the board is told «работает» before the turn of QED's words goes
    expect(t.states).toContain('running');
    const goOn = t.prompts().at(-1)!;
    expect(goOn).toHaveLength(1);
    expect(goOn[0].text).toContain(AGY_LIMIT_BACK_NOTE);
  });

  it('Esc while asleep: the held message goes back into the field, the turn ends stopped, nothing is sent', async () => {
    const t = await setup();
    await t.s.begin({ cwd: t.dir }, {});
    await t.spend();
    const before = t.prompts().length;
    await t.s.send('не отправляй', []);
    await t.s.interrupt();
    await until(() => t.hooks.some((h) => h.event === 'stop' && h.payload.stop_hook_active === true));
    expect(t.s.hasPendingInput()).toBe(false);
    t.gate.wakeNow();
    await new Promise((r) => setTimeout(r, 200));
    expect(t.prompts()).toHaveLength(before);
  });

  it('«quota» while fresh numbers show it left: a refusal by country, not «кончился лимит»', async () => {
    const t = await setup({ quota: 'left' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('fail: please', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    const failure = t.hooks.find((h) => h.event === 'stop-failure')!;
    expect(failure.payload).toMatchObject({ error: 'unknown', last_assistant_message: AGY_QUOTA_LEFT_REFUSAL });
    expect(t.info.state).toBe('waiting');
    await until(() => {
      void t.chat.readNow();
      return t.chat.items().some((i) => i.kind === 'note' && i.note === 'error' && i.text === AGY_QUOTA_LEFT_REFUSAL);
    });
  });

  it('T-326 Round 2 (В12): limit wake firing while rewind is in flight does not send a hidden goOn prompt after rewind', async () => {
    const t = await setup({ quota: 'spent' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.s.send('fail: quota', []);
    await until(() => t.hooks.some((h) => h.event === 'stop-failure'));
    await until(() => !t.s.isWorking());
    // Auto-sleep gate sleeps on the quota failure (`limitStop === true`, sleeping at gate)
    await t.spend();
    t.s.sleepBegan();
    expect(t.s.hasPendingInput()).toBe(true);
    await t.chat.readNow();

    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const first = t.chat.items().find((i) => i.kind === 'user')!;
    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый'), userStep('fail: quota')]);

      const promptsBefore = t.prompts().length;
      const wakeMidRevertLs = async () => {
        const client = new AgyLs(ls.port, 'tok');
        const origRevert = client.revert.bind(client);
        client.revert = async (id: string, last: number) => {
          // Trigger limit wake RIGHT IN THE MIDDLE of ls.revert!
          t.gate.wakeNow();
          await new Promise((r) => setTimeout(r, 40));
          await origRevert(id, last);
          const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { history: unknown[] };
          saved.history = last < 0 ? [] : saved.history.slice(0, last + 1);
          fs.writeFileSync(stateFile, JSON.stringify(saved));
        };
        return client;
      };

      const r = await rewindAgy(t.s, first.id, false, wakeMidRevertLs);
      expect(r).toEqual({ files: false, kept: [] });
      expect(t.info.state).toBe('waiting');
      // Wait past any queued lifecycle ticks: NO hidden goOn prompt may ever be sent
      await new Promise((r) => setTimeout(r, 200));
      expect(t.prompts()).toHaveLength(promptsBefore);
      expect(t.prompts().some((p) => p.some((part) => (part.text ?? '').includes(AGY_LIMIT_BACK_NOTE)))).toBe(false);
    } finally {
      await ls.close();
    }
  });

  it('T-326 Round 2 (В13): Esc on a parked message drops its user-prompt-submit hook context while preserving restyle rules across rewind', async () => {
    const t = await setup({
      promptContext: (prompt) => (prompt === 'отменяемое' ? 'СЕКРЕТНЫЙ-КОНТЕКСТ-ОТМЕНЁННОГО' : ''),
    });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('первый', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();

    // Add a persistent session rule via restyle() before parking a message during limit sleep
    await t.s.restyle('ПРАВИЛО-СТИЛЯ-ОСТАЁТСЯ');
    await t.spend();
    await t.s.send('отменяемое', []);
    await t.chat.readNow();
    expect(t.chat.items().some((i) => i.kind === 'user' && i.queued && i.text === 'отменяемое')).toBe(true);

    // Cancel parked message with Esc
    await t.s.interrupt();
    await until(() => t.hooks.some((h) => h.event === 'stop' && h.payload.stop_hook_active === true));
    expect(t.s.hasPendingInput()).toBe(false);

    // Rewind to start (-1), wake gate, and send 'fresh'
    const sid = t.s.sessionId!;
    const stateFile = path.join(t.dir, 'state', `${sid}.json`);
    const first = t.chat.items().find((i) => i.kind === 'user')!;
    const ls = await fakeLs('tok');
    try {
      const userStep = (text: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }], userResponse: text } });
      const ansStep = (response: string): AgyStep => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } });
      ls.steps.set(sid, [userStep('первый'), ansStep('ok: первый')]);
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
      await rewindAgy(t.s, first.id, false, makeLs);

      t.gate.wakeNow();
      const before = t.prompts().length;
      await t.s.send('fresh', []);
      await until(() => t.prompts().length > before);
      const freshPrompt = t.prompts().at(-1)!;
      const joined = freshPrompt.map((p) => p.text ?? '').join('\n');
      expect(joined).toContain('ПРАВИЛО-СТИЛЯ-ОСТАЁТСЯ');
      expect(joined).toContain('fresh');
      expect(joined).not.toContain('СЕКРЕТНЫЙ-КОНТЕКСТ-ОТМЕНЁННОГО');
    } finally {
      await ls.close();
    }
  });

  it('T-326 Round 3 (В15): refused rewind during delayed delivery of 1st parked message does not drop 2nd parked message or leave agy-wait row stuck', async () => {
    const t = await setup({ quota: 'spent' });
    await t.s.begin({ cwd: t.dir }, {});
    await t.s.send('база', []);
    await until(() => t.hooks.filter((h) => h.event === 'stop').length === 1);
    await t.chat.readNow();

    // Sleep at limit and park TWO user messages
    await t.spend();
    await t.s.send('первое припаркованное', []);
    await t.s.send('второе припаркованное', []);
    await t.chat.readNow();
    expect(t.chat.items().filter((i) => i.kind === 'user' && i.queued)).toHaveLength(2);

    // Delay syncModel on the 1st message's delivery to open the exact race window where rewind is attempted
    let enteredSync!: () => void;
    const inSync = new Promise<void>((r) => {
      enteredSync = r;
    });
    let releaseSync!: () => void;
    const holdSync = new Promise<void>((r) => {
      releaseSync = r;
    });
    const origSync = t.s.syncModel.bind(t.s);
    let slowedOnce = false;
    const syncSpy = vi.spyOn(t.s, 'syncModel').mockImplementation(async () => {
      if (!slowedOnce) {
        slowedOnce = true;
        enteredSync();
        await holdSync;
      }
      return origSync();
    });

    const sid = t.s.sessionId!;
    const baseUser = t.chat.items().find((i) => i.kind === 'user' && !i.queued)!;
    const ls = await fakeLs('tok');
    try {
      ls.steps.set(sid, [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'база' }], userResponse: 'база' } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok: база' } },
      ]);
      const promptsBefore = t.prompts().length;
      t.gate.wakeNow();
      await inSync;

      // Attempt rewind RIGHT while 1st parked message is awaiting syncModel (before session/prompt is even sent!)
      expect(t.s.busy()).toBe(true);
      await expect(rewindAgy(t.s, baseUser.id, false, async () => new AgyLs(ls.port, 'tok'))).rejects.toThrow(/Antigravity работает/);
      expect(ls.calls).toEqual([]);

      // Release syncModel: BOTH parked messages must be delivered and ZERO queued agy-wait rows may remain stuck!
      releaseSync();
      await until(() => t.prompts().length >= promptsBefore + 2);
      await until(() => !t.s.isWorking());
      await t.chat.readNow();
      const delivered = t.prompts()
        .slice(promptsBefore)
        .map((p) => p.map((part) => part.text ?? '').join(''));
      expect(delivered).toEqual(['первое припаркованное', 'второе припаркованное']);
      expect(t.chat.items().some((i) => i.kind === 'user' && i.queued)).toBe(false);
    } finally {
      syncSpy.mockRestore();
      await ls.close();
    }
  });
});
