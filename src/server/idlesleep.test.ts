/**
 * Automatic idle sleep of free board sessions (T-312): unit tests for IdleSleepService + helper checks
 * (hasSessionCrons, AgyBackground.hasSchedule), and end-to-end server tests over HTTP/WS with FakePty/FakeJournal.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  END_REASON_CHAT_CLOSED,
  END_REASON_IDLE,
  END_REASON_KILLED,
  END_REASON_TASK_CLOSED,
  ROUTES,
  isIdleAsleep,
  type CreateSessionResponse,
  type ErrorResponse,
  type ServerMessage,
  type SessionInfo,
  type SettingsResponse,
  type SubagentStartResponse,
} from '../shared/api.js';
import { agySubagentData } from '../shared/agypaths.js';
import { IDLE_ASLEEP_LABEL, idleSleepDuration, sessionStateLabel } from '../shared/labels.js';
import { hasSessionCrons } from '../shared/schema.js';
import { readSession, writeSession } from '../shared/store.js';
import { AgyBackground } from './agy/background.js';
import type { AgyDriver } from './agy/driver.js';
import type { CodexDriver } from './codex/driver.js';
import { journalFile } from './chat/paths.js';
import { IdleSleepService, SUBAGENT_IDLE_SLEEP_MINUTES, type IdleSleepMode } from './idlesleep.js';
import type { PtyManager } from './pty.js';
import { startServer, type RunningServer } from './serve.js';
import { SessionRegistry } from './state.js';
import {
  FAKE_CLAUDE,
  FakeJournal,
  FakePty,
  api,
  askBody,
  connect,
  is,
  makeRepo,
  noRunner,
  postAsk,
  sleep,
  waitFor,
  type Conn,
} from './chat-testkit.js';

function fakeInfo(id: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return {
    session_id: id,
    task: null,
    chat: true,
    cwd: 'C:\\repo',
    cols: 80,
    rows: 24,
    state: 'waiting',
    started: '2026-12-11T10:00:00.000Z',
    updated: '2026-12-11T10:00:00.000Z',
    state_since: '2026-12-11T10:00:00.000Z',
    ...extra,
  };
}

describe('IdleSleepService (unit)', () => {
  it('puts an unprotected session to sleep once timeout elapses and respects idle_sleep = false', () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    let enabled = true;
    let minutes = 60;
    const live = new Set(['s1']);
    const sleptCalls: Array<{ id: string; min: number }> = [];
    const svc = new IdleSleepService({
      settings: () => ({ idle_sleep: enabled, idle_sleep_minutes: minutes }),
      candidates: () => (live.has('s1') ? [fakeInfo('s1')] : []),
      protectReason: () => null,
      sleep: (info, m) => {
        sleptCalls.push({ id: info.session_id, min: m });
        return 'graceful';
      },
      forceKill: () => {},
      isLive: (id) => live.has(id),
      keepRunning: () => {},
      log: () => {},
      now: () => now,
      exitGraceMs: 5_000,
    });

    // 59 min — not yet
    now += 59 * 60_000;
    expect(svc.tick()).toEqual([]);

    // disabled — never sleeps even past timeout
    now += 10 * 60_000;
    enabled = false;
    expect(svc.tick()).toEqual([]);

    // enabled again — sleeps immediately on next tick
    enabled = true;
    expect(svc.tick()).toEqual(['s1']);
    expect(sleptCalls).toEqual([{ id: 's1', min: 69 }]);
    expect(svc.isSleeping('s1')).toBe(true);

    // second tick while still exiting does not sleep it twice
    expect(svc.tick()).toEqual([]);
    svc.onExit('s1');
    live.delete('s1');
    expect(svc.isSleeping('s1')).toBe(false);
    svc.stop();
  });

  it('refreshes the idle clock continuously while protected so full timeout starts after work ends', () => {
    let now = Date.parse('2026-12-11T10:00:00.000Z');
    let protectedBy: string | null = 'session-cron';
    const live = new Set(['s1']);
    const svc = new IdleSleepService({
      settings: () => ({ idle_sleep: true, idle_sleep_minutes: 60 }),
      candidates: () => [fakeInfo('s1')],
      protectReason: () => protectedBy,
      sleep: () => 'kill',
      forceKill: () => {},
      isLive: (id) => live.has(id),
      keepRunning: () => {},
      log: () => {},
      now: () => now,
    });

    // 5 hours pass while protected — clock stays fresh
    now += 300 * 60_000;
    expect(svc.tick()).toEqual([]);
    expect(svc.lastActiveAt('s1')).toBe(now);

    // protection clears: 59 min later still awake
    protectedBy = null;
    now += 59 * 60_000;
    expect(svc.tick()).toEqual([]);

    // 1 more min (60 min after protection cleared): now sleeps
    now += 60_000;
    expect(svc.tick()).toEqual(['s1']);
    svc.stop();
  });

  it('touch resets clock; touch with cancelSleep cancels fallback kill and calls keepRunning', async () => {
    vi.useFakeTimers();
    try {
      let now = Date.parse('2026-12-11T10:00:00.000Z');
      const live = new Set(['s1']);
      const forceKilled: string[] = [];
      const kept: string[] = [];
      const svc = new IdleSleepService({
        settings: () => ({ idle_sleep: true, idle_sleep_minutes: 30 }),
        candidates: () => [fakeInfo('s1')],
        protectReason: () => null,
        sleep: () => 'graceful',
        forceKill: (id) => {
          forceKilled.push(id);
          live.delete(id);
        },
        isLive: (id) => live.has(id),
        keepRunning: (id) => kept.push(id),
        log: () => {},
        now: () => now,
        exitGraceMs: 2_000,
      });

      now += 25 * 60_000;
      svc.touch('s1');
      now += 25 * 60_000;
      expect(svc.tick()).toEqual([]);

      now += 10 * 60_000;
      expect(svc.tick()).toEqual(['s1']);
      expect(svc.isSleeping('s1')).toBe(true);

      // real activity proves /exit did not close the session
      svc.touch('s1', now, { cancelSleep: true });
      expect(svc.isSleeping('s1')).toBe(false);
      expect(kept).toEqual(['s1']);

      vi.advanceTimersByTime(5_000);
      expect(forceKilled).toEqual([]);
      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('graceful /exit falls back to forceKill after exitGraceMs, and waitExit escalates promptly', async () => {
    vi.useFakeTimers();
    try {
      let now = Date.parse('2026-12-11T10:00:00.000Z');
      const live = new Set(['s1', 's2']);
      const forceKilled: string[] = [];
      const logs: string[] = [];
      const svc = new IdleSleepService({
        settings: () => ({ idle_sleep: true, idle_sleep_minutes: 10 }),
        candidates: () => [...live].map((id) => fakeInfo(id)),
        protectReason: () => null,
        sleep: (): IdleSleepMode => 'graceful',
        forceKill: (id) => {
          forceKilled.push(id);
          live.delete(id);
          svc.onExit(id);
        },
        isLive: (id) => live.has(id),
        keepRunning: () => {},
        log: (l) => logs.push(l),
        now: () => now,
        exitGraceMs: 4_000,
      });

      now += 15 * 60_000;
      expect(svc.tick().sort()).toEqual(['s1', 's2']);

      // user sends a message to s1 right away -> waitExit escalates within <= 1 s instead of 4 s
      const waiting = svc.waitExit('s1');
      vi.advanceTimersByTime(1_000);
      await waiting;
      expect(forceKilled).toEqual(['s1']);
      expect(svc.isSleeping('s1')).toBe(false);

      // s2 stays silent until exitGraceMs -> fallback kill fires and logs
      vi.advanceTimersByTime(3_000);
      expect(forceKilled).toEqual(['s1', 's2']);
      expect(logs.some((l) => l.includes('s2') && l.includes('/exit'))).toBe(true);
      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restore clamps persisted timestamp to now and survives restarts', () => {
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    const svc = new IdleSleepService({
      settings: () => ({ idle_sleep: true, idle_sleep_minutes: 60 }),
      candidates: () => [fakeInfo('s1')],
      protectReason: () => null,
      sleep: () => 'kill',
      forceKill: () => {},
      isLive: () => true,
      keepRunning: () => {},
      log: () => {},
      now: () => now,
    });
    svc.restore('s1', now + 60_000); // future timestamp clamped
    expect(svc.lastActiveAt('s1')).toBe(now);
    svc.restore('s1', now - 120 * 60_000);
    expect(svc.tick()).toEqual(['s1']);
    svc.stop();
  });

  it('T-408: supports per-session timeoutMs (short subagent timeout + immediate orphan cleanup even when idle_sleep is off) and sleepNow', async () => {
    vi.useFakeTimers();
    try {
      let now = Date.parse('2026-12-11T10:00:00.000Z');
      let enabled = true;
      const live = new Set(['main', 'child', 'orphan']);
      const forceKilled: string[] = [];
      const svc = new IdleSleepService({
        settings: () => ({ idle_sleep: enabled, idle_sleep_minutes: 240 }),
        candidates: () =>
          [...live].map((id) =>
            fakeInfo(id, {
              ...(id !== 'main' ? { parent_session: id === 'child' ? 'main' : 'dead-parent', subagent_depth: 1 } : {}),
            }),
          ),
        protectReason: () => null,
        timeoutMs: (info, cfg) => {
          if (info.session_id === 'orphan') return 0;
          if (!cfg.idle_sleep) return null;
          return info.parent_session ? SUBAGENT_IDLE_SLEEP_MINUTES * 60_000 : cfg.idle_sleep_minutes * 60_000;
        },
        sleep: (info): IdleSleepMode => (info.session_id === 'child' ? 'graceful' : 'kill'),
        forceKill: (id) => {
          forceKilled.push(id);
          live.delete(id);
          svc.onExit(id);
        },
        isLive: (id) => live.has(id),
        keepRunning: () => {},
        log: () => {},
        now: () => now,
        exitGraceMs: 2_000,
      });

      // Even with idle_sleep disabled, orphan (timeoutMs = 0) cleans up immediately while main & child stay awake
      enabled = false;
      expect(svc.tick()).toEqual(['orphan']);
      live.delete('orphan');
      svc.onExit('orphan');

      // Re-enable: after 10 min child sleeps, main stays awake
      enabled = true;
      now += SUBAGENT_IDLE_SLEEP_MINUTES * 60_000;
      expect(svc.tick()).toEqual(['child']);
      expect(svc.isSleeping('child')).toBe(true);
      expect(svc.isSleeping('main')).toBe(false);

      // sleepNow triggers immediate sleep on main without waiting for 240 min
      expect(svc.sleepNow(fakeInfo('main'))).toBe(true);
      expect(svc.isSleeping('main')).toBe(true);
      vi.advanceTimersByTime(2_000);
      expect(forceKilled).toEqual(['child']);
      svc.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('hasSessionCrons, AgyBackground.hasSchedule and labels (T-312)', () => {
  it('hasSessionCrons detects active Claude Code session_crons and ignores empty/missing', () => {
    expect(hasSessionCrons({})).toBe(false);
    expect(hasSessionCrons({ session_crons: [] })).toBe(false);
    expect(hasSessionCrons({ session_crons: [{ id: 'c1', cron: '*/5 * * * *' }] })).toBe(true);
  });

  it('AgyBackground.hasSchedule stays true for standing IsDaemon=true crons even though hasAwaited is false', () => {
    const bg = new AgyBackground();
    bg.onUpdate({
      toolCallId: 'cron-1',
      name: 'schedule',
      status: 'in_progress',
      rawInput: { CronExpression: '*/10 * * * *', IsDaemon: true, Prompt: 'проверь статус' },
    });
    expect(bg.hasAwaited()).toBe(false);
    expect(bg.hasSchedule()).toBe(true);

    bg.onUpdate({ toolCallId: 'cron-1', status: 'completed' });
    expect(bg.hasSchedule()).toBe(false);
  });

  it('sessionStateLabel and idleSleepDuration format sleeping sessions and durations in Russian', () => {
    expect(sessionStateLabel({ state: 'ended', end_reason: END_REASON_IDLE })).toBe(IDLE_ASLEEP_LABEL);
    expect(sessionStateLabel({ state: 'ended', end_reason: 'exit' })).toBe('сессия закончилась');
    expect(idleSleepDuration(15)).toBe('15 мин');
    expect(idleSleepDuration(60)).toBe('1 ч');
    expect(idleSleepDuration(240)).toBe('4 ч');
    expect(idleSleepDuration(90)).toBe('1 ч 30 мин');
    expect(idleSleepDuration(1440)).toBe('24 ч');
  });
});

describe('Idle sleep & transparent wake end-to-end (T-312)', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let wsUrl: string;
  let pty: FakePty;
  let now: number;
  const journals: FakeJournal[] = [];
  const logs: string[] = [];
  const conns: Conn[] = [];
  const saved = { ...process.env };

  beforeAll(async () => {
    root = makeRepo('qed-idle-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-idle-home-'));
    process.env.QED_HOME = home;
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    now = Date.parse('2026-12-11T10:00:00.000Z');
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
      idleSleep: false, // ticked deterministically in tests
      idleNow: () => now,
      idleExitGraceMs: 250,
      claudeWakeReadyMs: 2_000,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.push(j);
        return j;
      },
      imageDir: path.join(home, 'images'),
    });
    base = srv.url;
    wsUrl = base.replace('http', 'ws') + '/ws';
  });

  afterEach(async () => {
    pty.onWrite = null;
    pty.holdKills = false;
    while (conns.length) conns.pop()!.close();
    // reset settings back to default
    await api(base, 'PATCH', '/api/settings', { idle_sleep: true, idle_sleep_minutes: 240 });
    logs.length = 0;
  });

  afterAll(async () => {
    await srv.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function openWaitingChat(): Promise<{ id: string; journal: FakeJournal }> {
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 120, rows: 30 });
    expect(r.status, r.text).toBe(201);
    const id = r.body.session.session_id;
    const journal = journals.find((j) => j.o.session === id)!;
    // move session from 'starting' to 'waiting' via Stop hook
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    expect(srv.app.sessions.get(id)?.state).toBe('waiting');
    return { id, journal };
  }

  it('sleeps an idle waiting session with /exit, logs it, keeps it in sessions list, and skips chatNotes', async () => {
    const { id } = await openWaitingChat();
    pty.onWrite = (wid, data) => {
      if (wid === id && data === '/exit\r') setImmediate(() => pty.exit(id, 0));
    };

    // 3 h 59 m — still awake
    now += 239 * 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([]);
    expect(pty.isLive(id)).toBe(true);

    // 4 h — sleeps gracefully
    now += 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([id]);
    expect(pty.writes.some((w) => w.id === id && w.data === '/exit\r')).toBe(true);
    await waitFor(() => !pty.isLive(id), 2_000, 'idle /exit');

    const info = srv.app.sessions.get(id)!;
    expect(isIdleAsleep(info)).toBe(true);
    expect(info.state).toBe('ended');
    expect(info.end_reason).toBe(END_REASON_IDLE);
    // PTY released immediately on idle sleep
    expect(pty.has(id)).toBe(false);
    // stays in sessions.list() and persisted on disk with chat=true
    expect(srv.app.sessions.list().some((s) => s.session_id === id)).toBe(true);
    const onDisk = readSession(root, id);
    expect(onDisk?.end_reason).toBe(END_REASON_IDLE);
    expect(onDisk?.chat).toBe(true);
    // server logged the idle sleep with duration
    expect(logs.some((l) => l.includes('сон при простое:') && l.includes('4 ч'))).toBe(true);

    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('protects active states, limit sleep, session_crons (even across stop-failure), held AskUserQuestion, and ignores idle_prompt / xterm focus', async () => {
    const { id } = await openWaitingChat();

    // 1. running, background, needs_input are protected
    for (const st of ['running', 'background', 'needs_input'] as const) {
      await api(base, 'POST', '/hook', { event: st === 'running' ? 'user-prompt-submit' : st === 'background' ? 'stop' : 'notification', session_id: id, task: null, cwd: root, payload: {}, state: st });
      expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBe(st);
    }

    // 2. limit with asleep=true is protected; limit without asleep is NOT protected
    await api(base, 'POST', '/hook', { event: 'stop-failure', session_id: id, task: null, cwd: root, payload: { error: 'rate_limit' }, state: 'limit' });
    srv.app.sessions.get(id)!.asleep = { kind: 'five_hour', until: '2026-12-11T16:00:00Z' };
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBe('limit-sleep');
    delete srv.app.sessions.get(id)!.asleep;
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBeNull();

    // 3. Claude Code session_crons protects the session AND persists across stop-failure (Esc / rate limit)
    await api(base, 'POST', '/hook', {
      event: 'stop',
      session_id: id,
      task: null,
      cwd: root,
      payload: { session_crons: [{ id: 'cron-1', cron: '*/5 * * * *' }] },
      state: 'waiting',
    });
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBe('session-cron');
    expect(srv.app.ptyMeta(id).has_crons).toBe(true);

    // Even after a stop-failure, cron protection stays active!
    await api(base, 'POST', '/hook', { event: 'stop-failure', session_id: id, task: null, cwd: root, payload: { error: 'rate_limit' }, state: 'limit' });
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBe('session-cron');

    // Once Stop reports no session_crons, protection clears
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: { session_crons: [] }, state: 'waiting' });
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBeNull();
    expect(srv.app.ptyMeta(id).has_crons).toBeUndefined();

    // 4. Held AskUserQuestion (/hook/ask) keeps state='waiting' yet protects the session from idle sleep
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'tool-ask-idle'));
    await waitFor(() => srv.app.idleProtectReason(srv.app.sessions.get(id)!) === 'held-ask', 2_000, 'held-ask');
    const askId = srv.app.chat.asks.ofSession(id)[0]!.id;
    const ans = await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: askId, answers: { 'Какой цвет?': 'синий' } });
    expect(ans.status, ans.text).toBe(204);
    await held;
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    expect(srv.app.idleProtectReason(srv.app.sessions.get(id)!)).toBeNull();

    // 5. idle_prompt notification and xterm focus reports (\x1b[I / \x1b[O) do NOT reset the idle clock
    srv.app.idleSleep.touch(id, now);
    const baseline = srv.app.idleSleep.lastActiveAt(id)!;
    now += 30 * 60_000;
    await api(base, 'POST', '/hook', {
      event: 'notification',
      session_id: id,
      task: null,
      cwd: root,
      payload: { notification_type: 'idle_prompt' },
      state: 'waiting',
    });
    expect(srv.app.idleSleep.lastActiveAt(id)).toBe(baseline);

    const c = await connect(wsUrl);
    conns.push(c);
    await c.wait(is('state'));
    c.send({ type: 'input', session: id, data: '\x1b[I' });
    c.send({ type: 'input', session: id, data: '\x1b[O' });
    await sleep(60);
    expect(srv.app.idleSleep.lastActiveAt(id)).toBe(baseline);

    // Real terminal input DOES reset the idle clock
    c.send({ type: 'input', session: id, data: 'hello' });
    await waitFor(() => srv.app.idleSleep.lastActiveAt(id) === now, 2_000, 'real input resets clock');

    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('transparently wakes an idle-asleep session on a new chat message under the same id (--resume when journal exists, --session-id when empty)', async () => {
    const { id } = await openWaitingChat();
    // Create a journal file so wake uses `--resume`
    const jFile = journalFile(root, id);
    fs.mkdirSync(path.dirname(jFile), { recursive: true });
    fs.writeFileSync(jFile, '{"type":"user","message":{"content":"привет"}}\n');

    pty.onWrite = (wid, data) => {
      if (wid === id && data === '/exit\r') setImmediate(() => pty.exit(id, 0));
    };
    now += 241 * 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([id]);
    await waitFor(() => !pty.isLive(id), 2_000, 'slept');
    expect(isIdleAsleep(srv.app.sessions.get(id)!)).toBe(true);

    // Prepare fake Claude readiness signal on spawn + prompt confirmation on Enter
    const spawnedBefore = pty.spawned.length;
    const origSpawn = pty.spawn.bind(pty);
    const spawnSpy = vi.spyOn(pty, 'spawn').mockImplementation((o) => {
      const res = origSpawn(o);
      // simulate Claude Code enabling bracketed paste right after starting
      setTimeout(() => pty.emit('data', o.id, Buffer.from('\x1b[?2004h')), 25);
      return res;
    });
    pty.onWrite = (wid, data) => {
      if (wid === id && data === '\r') {
        void api(base, 'POST', '/hook', {
          event: 'user-prompt-submit',
          session_id: id,
          task: null,
          cwd: root,
          payload: { prompt: 'продолжаем работу' },
          state: 'running',
        });
      }
    };

    try {
      const sent = await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'продолжаем работу' });
      expect(sent.status, sent.text).toBe(204);
      expect(pty.spawned.length).toBe(spawnedBefore + 1);
      const resumed = pty.spawned.at(-1)!;
      expect(resumed.id).toBe(id);
      expect(resumed.args).toContain('--resume');
      expect(resumed.args).toContain(id);
      expect(pty.isLive(id)).toBe(true);
      expect(isIdleAsleep(srv.app.sessions.get(id)!)).toBe(false);
      // pasted message reached the resumed PTY
      expect(pty.writes.some((w) => w.id === id && w.data.includes('продолжаем работу'))).toBe(true);
      expect(logs.some((l) => l.includes('сессия разбужена после простоя'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }

    await api(base, 'DELETE', `/api/sessions/${id}`);

    // Second case: sleeping session with NO journal yet -> wakes with `--session-id` via POST /api/sessions/:id/wake
    const { id: freshId } = await openWaitingChat();
    pty.onWrite = (wid, data) => {
      if (wid === freshId && data === '/exit\r') setImmediate(() => pty.exit(freshId, 0));
    };
    now += 241 * 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([freshId]);
    await waitFor(() => !pty.isLive(freshId), 2_000, 'fresh slept');

    const wakeRes = await api<{ session: SessionInfo }>(base, 'POST', `/api/sessions/${freshId}/wake`);
    expect(wakeRes.status, wakeRes.text).toBe(200);
    expect(wakeRes.body.session.session_id).toBe(freshId);
    expect(wakeRes.body.session.state).toBe('starting');
    const freshSpawn = pty.spawned.at(-1)!;
    expect(freshSpawn.args).toContain('--session-id');
    expect(freshSpawn.args).toContain(freshId);

    await api(base, 'DELETE', `/api/sessions/${freshId}`);
  });

  it('wakes cleanly when a message arrives during the /exit grace window (waitExit escalates to kill, then resumes)', async () => {
    const { id } = await openWaitingChat();
    const jFile = journalFile(root, id);
    fs.mkdirSync(path.dirname(jFile), { recursive: true });
    fs.writeFileSync(jFile, '{"type":"user","message":{"content":"раз"}}\n');

    // Do NOT exit automatically on /exit\r — simulate slow shutdown
    pty.onWrite = null;
    now += 241 * 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([id]);
    expect(srv.app.idleSleep.isSleeping(id)).toBe(true);
    expect(pty.isLive(id)).toBe(true);

    const origSpawn = pty.spawn.bind(pty);
    const spawnSpy = vi.spyOn(pty, 'spawn').mockImplementation((o) => {
      const res = origSpawn(o);
      setTimeout(() => pty.emit('data', o.id, Buffer.from('\x1b[?2004h')), 20);
      return res;
    });
    pty.onWrite = (wid, data) => {
      if (wid === id && data === '\r') {
        void api(base, 'POST', '/hook', {
          event: 'user-prompt-submit',
          session_id: id,
          task: null,
          cwd: root,
          payload: { prompt: 'проснулись вовремя' },
          state: 'running',
        });
      }
    };

    try {
      const sent = await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'проснулись вовремя' });
      expect(sent.status, sent.text).toBe(204);
      expect(pty.wasKilled(id)).toBe(true);
      expect(pty.isLive(id)).toBe(true);
      expect(pty.writes.some((w) => w.id === id && w.data.includes('проснулись вовремя'))).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }

    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('DELETE /api/sessions/:id dismisses a sleeping tab (even loaded from disk after restart) by marking end_reason = killed', async () => {
    const diskId = '11111111-1111-4111-8111-111111111111';
    writeSession(root, {
      session_id: diskId,
      task: null,
      chat: true,
      cwd: root,
      state: 'ended',
      started: '2026-12-11T08:00:00.000Z',
      updated: '2026-12-11T09:00:00.000Z',
      ended: '2026-12-11T09:00:00.000Z',
      end_reason: END_REASON_IDLE,
    });
    // Reload registry from disk as after server restart
    srv.app.sessions.applyFile(readSession(root, diskId)!, root, { restart: true });
    expect(isIdleAsleep(srv.app.sessions.get(diskId)!)).toBe(true);
    expect(srv.app.sessions.list().some((s) => s.session_id === diskId)).toBe(true);

    // Dismiss sleeping tab
    const del = await api(base, 'DELETE', `/api/sessions/${diskId}`);
    expect(del.status).toBe(200);
    expect(readSession(root, diskId)?.end_reason).toBe(END_REASON_KILLED);
    expect(isIdleAsleep(srv.app.sessions.get(diskId)!)).toBe(false);
  });

  it.each(['codex', 'antigravity'] as const)(
    'T-375: sleeps a %s driven session with real driver.ended and preserves END_REASON_IDLE on disk across restart',
    async (agent) => {
      const sid = `55555555-6666-4777-8888-9999999999${agent === 'codex' ? '01' : '02'}`;
      const stamp = new Date(now).toISOString();
      const info: SessionInfo = {
        session_id: sid,
        task: null,
        chat: true,
        agent,
        cwd: root,
        cols: 120,
        rows: 30,
        worktree: false,
        state: 'waiting',
        started: stamp,
        updated: stamp,
      };
      pty.spawn({ id: sid, file: process.execPath, args: [], cwd: root, env: {}, cols: 120, rows: 30 });
      srv.app.sessions.register(info, root);
      srv.app.persistSession(info);
      srv.app.idleSleep.touch(sid, now);

      const driver = srv.app.agents.get(agent)!;
      const driverSession =
        agent === 'codex'
          ? (driver as CodexDriver).sessions.create(sid, 0)
          : (driver as AgyDriver).sessions.create(sid, 0, { token: 'b'.repeat(64) });
      expect(driver.has(sid)).toBe(true);
      const holdsSpy = vi.spyOn(driver, 'holdsIdle').mockReturnValue(false);
      const endedSpy = vi.spyOn(driver, 'ended');
      const hookSpy = vi.spyOn(driverSession, 'hook');

      try {
        now += 241 * 60_000;
        expect(srv.app.idleSleep.tick()).toEqual([sid]);
        await waitFor(() => !pty.isLive(sid), 2_000, `${agent} idle sleep`);

        expect(endedSpy).toHaveBeenCalledWith(sid);
        expect(driver.has(sid)).toBe(false);
        expect(hookSpy).not.toHaveBeenCalledWith('session-end', expect.anything());
        expect(isIdleAsleep(srv.app.sessions.get(sid))).toBe(true);

        await sleep(80);
        const onDisk = readSession(root, sid);
        expect(onDisk).toMatchObject({ state: 'ended', end_reason: END_REASON_IDLE, agent, chat: true });

        const fresh = new SessionRegistry();
        fresh.setRoot(root);
        fresh.applyFile(onDisk!, root, { restart: true });
        expect(isIdleAsleep(fresh.get(sid))).toBe(true);
        expect(fresh.get(sid)?.end_reason).toBe(END_REASON_IDLE);
      } finally {
        holdsSpy.mockRestore();
        endedSpy.mockRestore();
        hookSpy.mockRestore();
        if (srv.app.sessions.has(sid)) await api(base, 'DELETE', `/api/sessions/${sid}`);
      }
    },
  );

  it('T-375: DELETE /api/sessions/:id writes killed on disk for ended sessions (owned and from disk), preserves crashed and task/chat closed, and skips live unowned', async () => {
    const notesSpy = vi.spyOn(srv.app.chatNotes, 'soon');
    try {
      // 1. Loaded from disk: ended with 'other' -> writes 'killed', no redundant chatNotes
      const diskEnded = '66666666-1111-4111-8111-111111111101';
      writeSession(root, {
        session_id: diskEnded,
        task: null,
        chat: true,
        cwd: root,
        state: 'ended',
        started: '2026-12-11T08:00:00.000Z',
        updated: '2026-12-11T09:00:00.000Z',
        ended: '2026-12-11T09:00:00.000Z',
        end_reason: 'other',
      });
      srv.app.sessions.applyFile(readSession(root, diskEnded)!, root, { restart: true });
      notesSpy.mockClear();
      expect((await api(base, 'DELETE', `/api/sessions/${diskEnded}`)).status).toBe(200);
      expect(readSession(root, diskEnded)).toMatchObject({ state: 'ended', end_reason: END_REASON_KILLED });
      expect(notesSpy).not.toHaveBeenCalled();

      // 2. Loaded from disk: crashed with 'exit 2' -> keeps state 'crashed' and diagnostic reason (R11)
      const diskCrashed = '66666666-1111-4111-8111-111111111102';
      writeSession(root, {
        session_id: diskCrashed,
        task: null,
        chat: true,
        cwd: root,
        state: 'crashed',
        started: '2026-12-11T08:00:00.000Z',
        updated: '2026-12-11T09:00:00.000Z',
        ended: '2026-12-11T09:00:00.000Z',
        end_reason: 'exit 2',
      });
      srv.app.sessions.applyFile(readSession(root, diskCrashed)!, root, { restart: true });
      expect((await api(base, 'DELETE', `/api/sessions/${diskCrashed}`)).status).toBe(200);
      expect(readSession(root, diskCrashed)).toMatchObject({ state: 'crashed', end_reason: 'exit 2' });

      // 3. Owned session that already exited normally -> writes 'killed', no redundant chatNotes; crashed keeps reason (R11)
      const { id: ownedEnded } = await openWaitingChat();
      pty.exit(ownedEnded, 0);
      await waitFor(() => !pty.isLive(ownedEnded), 2_000, 'owned exit 0');
      expect(readSession(root, ownedEnded)?.end_reason).toBe('exit');
      notesSpy.mockClear();
      expect((await api(base, 'DELETE', `/api/sessions/${ownedEnded}`)).status).toBe(200);
      expect(readSession(root, ownedEnded)).toMatchObject({ state: 'ended', end_reason: END_REASON_KILLED });
      expect(notesSpy).not.toHaveBeenCalled();

      const { id: ownedCrashed } = await openWaitingChat();
      pty.exit(ownedCrashed, 3);
      await waitFor(() => !pty.isLive(ownedCrashed), 2_000, 'owned crash');
      expect(readSession(root, ownedCrashed)).toMatchObject({ state: 'crashed', end_reason: 'exit 3' });
      notesSpy.mockClear();
      expect((await api(base, 'DELETE', `/api/sessions/${ownedCrashed}`)).status).toBe(200);
      expect(readSession(root, ownedCrashed)).toMatchObject({ state: 'crashed', end_reason: 'exit 3' });
      expect(notesSpy).not.toHaveBeenCalled();

      // 4. Ended sessions with task closed / chat closed keep their specific reason on disk
      for (const [sid, reason] of [
        ['66666666-1111-4111-8111-111111111103', END_REASON_TASK_CLOSED],
        ['66666666-1111-4111-8111-111111111104', END_REASON_CHAT_CLOSED],
      ] as const) {
        writeSession(root, {
          session_id: sid,
          task: reason === END_REASON_TASK_CLOSED ? 'T-001' : null,
          ...(reason === END_REASON_CHAT_CLOSED ? { chat: true } : {}),
          cwd: root,
          state: 'ended',
          started: '2026-12-11T08:00:00.000Z',
          updated: '2026-12-11T09:00:00.000Z',
          ended: '2026-12-11T09:00:00.000Z',
          end_reason: reason,
        });
        srv.app.sessions.applyFile(readSession(root, sid)!, root, { restart: true });
        expect((await api(base, 'DELETE', `/api/sessions/${sid}`)).status).toBe(200);
        expect(readSession(root, sid)?.end_reason).toBe(reason);
      }

      // 5. Reloading dismissed ended files into a fresh registry after server restart sees END_REASON_KILLED
      const fresh = new SessionRegistry();
      fresh.setRoot(root);
      for (const sid of [diskEnded, ownedEnded]) {
        fresh.applyFile(readSession(root, sid)!, root, { restart: true });
        expect(fresh.get(sid)?.end_reason).toBe(END_REASON_KILLED);
      }

      // 6. Unowned LIVE session removed from board must not be stamped as killed on disk
      const extLive = '66666666-1111-4111-8111-111111111105';
      writeSession(root, {
        session_id: extLive,
        task: null,
        cwd: root,
        state: 'running',
        started: '2026-12-11T08:00:00.000Z',
        updated: '2026-12-11T09:00:00.000Z',
      });
      srv.app.sessions.applyFile(readSession(root, extLive)!, root);
      expect((await api(base, 'DELETE', `/api/sessions/${extLive}`)).status).toBe(200);
      expect(readSession(root, extLive)).toMatchObject({ state: 'running' });
      expect(readSession(root, extLive)?.end_reason).toBeUndefined();
    } finally {
      notesSpy.mockRestore();
    }
  });

  it('PATCH /api/settings updates idle_sleep / idle_sleep_minutes and rejects invalid values', async () => {
    const ok = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { idle_sleep: false, idle_sleep_minutes: 120 });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.settings.idle_sleep).toBe(false);
    expect(ok.body.settings.idle_sleep_minutes).toBe(120);

    const bad = await api<ErrorResponse>(base, 'PATCH', '/api/settings', { idle_sleep_minutes: 0 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/время простоя/);
  });

  it('protects both child subagent and its parent while child PTY is live', async () => {
    const { id: parentId } = await openWaitingChat();
    const childId = '33333333-3333-4333-8333-333333333333';
    const childInfo: SessionInfo = fakeInfo(childId, {
      task: null,
      cwd: root,
      state: 'waiting',
      parent_session: parentId,
      subagent_depth: 1,
    });
    srv.app.sessions.register(childInfo, root);
    pty.spawn({ id: childId, file: process.execPath, args: [], cwd: root, env: {}, cols: 80, rows: 24 });

    expect(srv.app.idleProtectReason(childInfo)).toBe('subagent');
    expect(srv.app.idleProtectReason(srv.app.sessions.get(parentId)!)).toBe('qed-subagent');

    // once child exits, parent becomes eligible
    pty.exit(childId, 0);
    await waitFor(() => !pty.isLive(childId), 2_000, 'child exited');
    expect(srv.app.idleProtectReason(srv.app.sessions.get(parentId)!)).toBeNull();

    await api(base, 'DELETE', `/api/sessions/${parentId}`);
  });

  it('wakes a sleeping task session in place on POST /api/sessions { task } and dismisses it when task is closed', async () => {
    const taskSid = '44444444-4444-4444-8444-444444444444';
    writeSession(root, {
      session_id: taskSid,
      task: 'T-002',
      cwd: root,
      state: 'ended',
      started: '2026-12-11T08:00:00.000Z',
      updated: '2026-12-11T09:00:00.000Z',
      ended: '2026-12-11T09:00:00.000Z',
      end_reason: END_REASON_IDLE,
    });
    srv.app.sessions.applyFile(readSession(root, taskSid)!, root, { restart: true });
    expect(isIdleAsleep(srv.app.sessions.get(taskSid)!)).toBe(true);

    // Reopening the task wakes the sleeping session in place (200 with same session_id)
    const opened = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', cols: 120, rows: 30 });
    expect(opened.status, opened.text).toBe(200);
    expect(opened.body.session.session_id).toBe(taskSid);
    expect(pty.isLive(taskSid)).toBe(true);

    // Put it back to sleep via idleSleep
    await api(base, 'POST', '/hook', { event: 'stop', session_id: taskSid, task: 'T-002', cwd: root, payload: {}, state: 'waiting' });
    pty.onWrite = (wid, data) => {
      if (wid === taskSid && data === '/exit\r') setImmediate(() => pty.exit(taskSid, 0));
    };
    now += 241 * 60_000;
    expect(srv.app.idleSleep.tick()).toEqual([taskSid]);
    await waitFor(() => !pty.isLive(taskSid), 2_000, 'task slept');
    expect(isIdleAsleep(srv.app.sessions.get(taskSid)!)).toBe(true);

    // Closing or superseding the task dismisses its sleeping tab cleanly
    srv.app.dismissIdleSessionsForTask(root, 'T-002');
    expect(srv.app.sessions.get(taskSid)?.end_reason).toBe(END_REASON_TASK_CLOSED);
    expect(readSession(root, taskSid)?.end_reason).toBe(END_REASON_TASK_CLOSED);
    await api(base, 'DELETE', `/api/sessions/${taskSid}`);
  });

  it('T-408: finished subagents (and nested grandchildren) sleep on short timeout, unblock parent sleep, and cascade-sleep with parent while preserving active/pending-wake children', async () => {
    const { id: parentId } = await openWaitingChat();
    const codexDriver = srv.app.agents.get('codex') as CodexDriver;
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    const holdsSpy = vi.spyOn(codexDriver, 'holdsIdle').mockReturnValue(false);
    const hasSpy = vi.spyOn(codexDriver, 'has').mockReturnValue(true);
    const busySpy = vi.spyOn(codexDriver, 'busy').mockReturnValue(false);
    const wakes: Array<{ id: string; payload: string }> = [];
    const wakeSpy = vi.spyOn(codexDriver, 'deliverSystemWake').mockImplementation(async (id, payload) => {
      wakes.push({ id, payload });
      return { status: 'delivered', turnId: 't-wake', threadId: 'thr-p' };
    });
    const spawnedConvs: Array<{ id: string; conv?: string; prompt?: string }> = [];
    const spawnSpy = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      info.agent = 'codex';
      info.codex_thread = opts.conversation ?? `thr-${info.session_id.slice(0, 8)}`;
      info.state = 'running';
      spawnedConvs.push({ id: info.session_id, conv: opts.conversation, prompt: opts.prompt });
      app.sessions.register(info, r);
      pty.spawn({ id: info.session_id, file: process.execPath, args: [], cwd: info.cwd, env: {}, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });

    // Make parent a Codex event-driven parent so we also test pending-wake protection
    const pInfo = srv.app.sessions.get(parentId)!;
    pInfo.agent = 'codex';
    pInfo.codex_thread = 'thr-parent';

    try {
      // Spawn two barrier children C1 and C2
      const r1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Ребёнок 1',
        prompt: 'задача 1',
        detach: true,
        wake_policy: 'barrier',
      });
      expect(r1.status, r1.text).toBe(201);
      const c1 = r1.body.session_id;

      const r2 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Ребёнок 2',
        prompt: 'задача 2',
        detach: true,
        wake_policy: 'barrier',
      });
      expect(r2.status, r2.text).toBe(201);
      const c2 = r2.body.session_id;

      // Spawn a nested grandchild G1 under C1 (depth 2)
      const rg = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: c1,
        agent: 'codex',
        desc: 'Внук 1',
        prompt: 'внук задача',
        detach: true,
        wake_policy: 'manual',
      });
      expect(rg.status, rg.text).toBe(201);
      const g1 = rg.body.session_id;

      // While G1, C1, C2 are active -> all protected, parent protected (overlay sets parent state='background'; direct waiting check returns 'qed-subagent')
      expect(srv.app.idleProtectReason(srv.app.sessions.get(g1)!)).toBe('subagent-active');
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c1)!)).toBe('subagent-active');
      expect(srv.app.idleProtectReason(pInfo)).toBe('background');
      expect(srv.app.idleProtectReason({ ...pInfo, state: 'waiting' })).toBe('qed-subagent');

      // Finish C1's own turn while G1 is still running -> C1 enters waiting_children (protected!)
      srv.app.sessions.get(c1)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(c1, { status: 'completed', answer: 'черновик C1' });
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c1)!)).toBe('subagent-waiting_children');
      expect(srv.app.idleProtectReason(pInfo)).toBe('background');
      expect(srv.app.idleProtectReason({ ...pInfo, state: 'waiting' })).toBe('qed-subagent');

      // Advance 30 min -> NOTHING sleeps while G1 & C2 are active
      now += 30 * 60_000;
      expect(srv.app.idleSleep.tick()).toEqual([]);

      // Finish G1 (manual) -> C1 unblocks and completes (`done`), enqueuing a barrier event for P (still waiting on C2!)
      srv.app.sessions.get(g1)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(g1, { status: 'completed', answer: 'Итог внука G1' });
      expect(srv.app.subagents.status(g1).status).toBe('done');
      expect(srv.app.subagents.status(c1).status).toBe('done');

      // C1's completion event is queued in P's mailbox (waiting on C2 barrier) -> C1 is protected by subagent-pending-wake!
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c1)!)).toBe('subagent-pending-wake');
      expect(srv.app.idleProtectReason(pInfo)).toBe('background');
      expect(srv.app.idleProtectReason({ ...pInfo, state: 'waiting' })).toBe('qed-subagent');
      // G1 was `manual` and finished -> eligible after short timeout (10 min), NOT before!
      expect(srv.app.idleProtectReason(srv.app.sessions.get(g1)!)).toBeNull();
      now += 9 * 60_000;
      expect(srv.app.idleSleep.tick()).toEqual([]);
      now += 2 * 60_000;
      expect(srv.app.idleSleep.tick()).toEqual([g1]);
      await waitFor(() => !pty.isLive(g1), 2_000, 'grandchild G1 slept');
      expect(isIdleAsleep(srv.app.sessions.get(g1)!)).toBe(true);
      // C1 and C2 are still alive and untouched!
      expect(pty.isLive(c1)).toBe(true);
      expect(pty.isLive(c2)).toBe(true);

      // Put C2 into waiting_parent (reply_to_parent with wait_reply: true) -> protected!
      srv.app.subagents.replyToParent(c2, { kind: 'question', message: 'Нужен совет', waitReply: true });
      srv.app.sessions.get(c2)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(c2, { status: 'completed', answer: '' });
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c2)!)).toBe('subagent-waiting_parent');
      now += 20 * 60_000;
      expect(srv.app.idleSleep.tick()).toEqual([]);

      // Complete C2 and acknowledge both wakes via read_agent so no pending wakes remain
      srv.app.sessions.get(c2)!.state = 'running';
      srv.app.publish(srv.app.sessions.get(c2)!);
      srv.app.sessions.get(c2)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(c2, { status: 'completed', answer: 'Итог C2' });
      srv.app.subagents.readChild(parentId, c1);
      srv.app.subagents.readChild(parentId, c2);
      // Wait briefly for any scheduled coalescing wake to settle
      await waitFor(() => !srv.app.subagents.hasPendingWake(parentId), 2_000, 'wakes cleared');

      // Now BOTH C1 and C2 are finished, live PTYs, no pending wakes -> parent is NO LONGER blocked!
      expect(pty.isLive(c1)).toBe(true);
      expect(pty.isLive(c2)).toBe(true);
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c1)!)).toBeNull();
      expect(srv.app.idleProtectReason(srv.app.sessions.get(c2)!)).toBeNull();
      expect(srv.app.idleProtectReason(pInfo)).toBeNull();

      // Advance 11 min -> C1 and C2 sleep, while parent P stays awake (240 min timeout)
      now += 11 * 60_000;
      const sleptChildren = srv.app.idleSleep.tick();
      expect(sleptChildren.sort()).toEqual([c1, c2].sort());
      await waitFor(() => !pty.isLive(c1) && !pty.isLive(c2), 2_000, 'C1 and C2 slept');
      expect(pty.isLive(parentId)).toBe(true);
      expect(isIdleAsleep(srv.app.sessions.get(c1)!)).toBe(true);
      expect(isIdleAsleep(srv.app.sessions.get(c2)!)).toBe(true);

      // Spawn a warm finished child C3 and let parent P hit its 240 min idle timeout -> P sleeps AND cascade-sleeps C3!
      const r3 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Тёплый ребёнок 3',
        prompt: 'задача 3',
        detach: true,
        wake_policy: 'manual',
      });
      const c3 = r3.body.session_id;
      srv.app.sessions.get(c3)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(c3, { status: 'completed', answer: 'Итог C3' });
      // Backdate parent's idle clock so P reaches 240 min while C3 is only 1 min old
      srv.app.idleSleep.restore(parentId, now - 239 * 60_000);
      now += 2 * 60_000;
      const sleptParent = srv.app.idleSleep.tick();
      expect(sleptParent).toContain(parentId);
      await waitFor(() => !pty.isLive(parentId) && !pty.isLive(c3), 2_000, 'parent and C3 cascade slept');
      expect(isIdleAsleep(srv.app.sessions.get(parentId)!)).toBe(true);
      expect(isIdleAsleep(srv.app.sessions.get(c3)!)).toBe(true);
      // C3 stays readable after cascade sleep
      expect(srv.app.subagents.readChild(parentId, c3).text).toContain('Итог C3');
      expect(wakes.length).toBeGreaterThanOrEqual(0);
      expect(spawnedConvs.length).toBeGreaterThanOrEqual(4);
    } finally {
      availSpy.mockRestore();
      holdsSpy.mockRestore();
      hasSpy.mockRestore();
      busySpy.mockRestore();
      wakeSpy.mockRestore();
      spawnSpy.mockRestore();
      await api(base, 'DELETE', `/api/sessions/${parentId}`);
    }
  });

  it('T-408: cleans up orphaned finished children & grandchildren after parent crash/removal even when idle_sleep is disabled', async () => {
    const { id: parentId } = await openWaitingChat();
    const codexDriver = srv.app.agents.get('codex') as CodexDriver;
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    const holdsSpy = vi.spyOn(codexDriver, 'holdsIdle').mockReturnValue(false);
    const hasSpy = vi.spyOn(codexDriver, 'has').mockReturnValue(true);
    const busySpy = vi.spyOn(codexDriver, 'busy').mockReturnValue(false);
    const spawnSpy = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      info.agent = 'codex';
      info.codex_thread = opts.conversation ?? `thr-${info.session_id.slice(0, 8)}`;
      info.state = 'running';
      app.sessions.register(info, r);
      pty.spawn({ id: info.session_id, file: process.execPath, args: [], cwd: info.cwd, env: {}, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });

    try {
      const r1 = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Сирота 1',
        prompt: 'задача',
        detach: true,
        wake_policy: 'manual',
      });
      const c1 = r1.body.session_id;
      const rg = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: c1,
        agent: 'codex',
        desc: 'Сирота внук',
        prompt: 'задача внука',
        detach: true,
        wake_policy: 'manual',
      });
      const g1 = rg.body.session_id;

      // Finish both
      srv.app.sessions.get(g1)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(g1, { status: 'completed', answer: 'готовый внук' });
      srv.app.sessions.get(c1)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(c1, { status: 'completed', answer: 'готовый ребёнок' });

      // Simulate parent crash leaving finished children alive (e.g. crash outside onPtyExit / race)
      const pInfo = srv.app.sessions.get(parentId)!;
      pInfo.state = 'crashed';
      pInfo.exit_code = 1;
      expect(srv.app.subagentParentState(c1)).toBe('dead');
      expect(srv.app.subagentParentState(g1)).toBe('dead');

      // Even with idle_sleep = false, orphaned finished children are swept immediately on tick!
      await api(base, 'PATCH', '/api/settings', { idle_sleep: false });
      const swept = srv.app.idleSleep.tick();
      expect(swept).toEqual([g1, c1]);
      await waitFor(() => !pty.isLive(g1) && !pty.isLive(c1), 2_000, 'orphans cleaned');
      expect(isIdleAsleep(srv.app.sessions.get(c1)!)).toBe(true);
      expect(isIdleAsleep(srv.app.sessions.get(g1)!)).toBe(true);
    } finally {
      availSpy.mockRestore();
      holdsSpy.mockRestore();
      hasSpy.mockRestore();
      busySpy.mockRestore();
      spawnSpy.mockRestore();
      await api(base, 'DELETE', `/api/sessions/${parentId}`);
    }
  });

  it('T-408: after idle sleep of finished subagent, read_agent and send_to_agent seamlessly continue the same conversation for Codex, Antigravity, and Claude', async () => {
    const { id: parentId } = await openWaitingChat();
    const codexDriver = srv.app.agents.get('codex') as CodexDriver;
    const agyDriver = srv.app.agents.get('antigravity') as AgyDriver;
    const availSpy = vi.spyOn(srv.app.agents, 'available').mockReturnValue(true);
    const codexHoldsSpy = vi.spyOn(codexDriver, 'holdsIdle').mockReturnValue(false);
    const agyHoldsSpy = vi.spyOn(agyDriver, 'holdsIdle').mockReturnValue(false);

    const codexSpawns: Array<{ id: string; conversation?: string; prompt?: string }> = [];
    const agySpawns: Array<{ id: string; conversation?: string; prompt?: string }> = [];

    const codexSpawnSpy = vi.spyOn(codexDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      info.agent = 'codex';
      info.codex_thread = opts.conversation ?? 'thr-codex-keep-1';
      info.state = 'running';
      codexSpawns.push({ id: info.session_id, conversation: opts.conversation, prompt: opts.prompt });
      app.sessions.register(info, r);
      pty.spawn({ id: info.session_id, file: process.execPath, args: [], cwd: info.cwd, env: {}, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });
    const agySpawnSpy = vi.spyOn(agyDriver, 'spawn').mockImplementation(async (app, r, info, opts) => {
      info.agent = 'antigravity';
      info.agy_session = opts.conversation ?? 'agy-conv-keep-1';
      info.state = 'running';
      agySpawns.push({ id: info.session_id, conversation: opts.conversation, prompt: opts.prompt });
      app.sessions.register(info, r);
      pty.spawn({ id: info.session_id, file: process.execPath, args: [], cwd: info.cwd, env: {}, cols: 80, rows: 24 });
      app.startChat(info);
      return true;
    });

    try {
      // --- 1. Codex ---
      const rc = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'codex',
        desc: 'Codex агент',
        prompt: 'первый шаг Codex',
        detach: true,
        wake_policy: 'manual',
      });
      expect(rc.status, rc.text).toBe(201);
      const codexChild = rc.body.session_id;
      srv.app.sessions.get(codexChild)!.state = 'waiting';
      srv.app.subagents.onCodexTurnEnded(codexChild, { status: 'completed', answer: 'Отчёт Codex 1' });

      now += 11 * 60_000;
      expect(srv.app.idleSleep.tick()).toContain(codexChild);
      await waitFor(() => !pty.isLive(codexChild), 2_000, 'codex child slept');
      expect(isIdleAsleep(srv.app.sessions.get(codexChild)!)).toBe(true);

      const codexRead = srv.app.subagents.readChild(parentId, codexChild);
      expect(codexRead.status).toBe('done');
      expect(codexRead.text).toBe('Отчёт Codex 1');

      const codexCont = await srv.app.subagents.sendToChild(parentId, codexChild, 'уточни деталь Codex');
      expect(codexCont.outcome).toBe('continued');
      expect(codexCont.wait.session_id).toBe(codexChild);
      expect(codexSpawns.at(-1)).toEqual({
        id: codexChild,
        conversation: 'thr-codex-keep-1',
        prompt: 'уточни деталь Codex',
      });
      expect(pty.isLive(codexChild)).toBe(true);

      // --- 2. Antigravity (including preservation of <QED_HOME>/agy-sub/<id> conversation files!) ---
      const ra = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'antigravity',
        desc: 'Agy агент',
        prompt: 'первый шаг Agy',
        detach: true,
        wake_policy: 'manual',
      });
      expect(ra.status, ra.text).toBe(201);
      const agyChild = ra.body.session_id;
      const agyConvMarker = path.join(agySubagentData(agyChild), 'conversations', 'conv.pb');
      fs.mkdirSync(path.dirname(agyConvMarker), { recursive: true });
      fs.writeFileSync(agyConvMarker, 'agy-history-bytes');

      srv.app.sessions.get(agyChild)!.state = 'waiting';
      srv.app.subagents.onAgyTurnEnded(agyChild, { status: 'completed', answer: 'Отчёт Agy 1' });

      now += 11 * 60_000;
      expect(srv.app.idleSleep.tick()).toContain(agyChild);
      await waitFor(() => !pty.isLive(agyChild), 2_000, 'agy child slept');
      expect(isIdleAsleep(srv.app.sessions.get(agyChild)!)).toBe(true);
      // Critical: Antigravity subagent profile dir MUST survive idle sleep so session/load retains history!
      expect(fs.existsSync(agyConvMarker)).toBe(true);

      const agyRead = srv.app.subagents.readChild(parentId, agyChild);
      expect(agyRead.status).toBe('done');
      expect(agyRead.text).toBe('Отчёт Agy 1');

      const agyCont = await srv.app.subagents.sendToChild(parentId, agyChild, 'уточни деталь Agy');
      expect(agyCont.outcome).toBe('continued');
      expect(agyCont.wait.session_id).toBe(agyChild);
      expect(agySpawns.at(-1)).toEqual({
        id: agyChild,
        conversation: 'agy-conv-keep-1',
        prompt: 'уточни деталь Agy',
      });
      expect(pty.isLive(agyChild)).toBe(true);

      // --- 3. Claude Code (graceful /exit sleep + transparent --resume preserving model/effort/no_prompt) ---
      const rcl = await api<SubagentStartResponse>(base, 'POST', ROUTES.subagents, {
        parent_session: parentId,
        agent: 'claude',
        model: 'sonnet',
        effort: 'low',
        no_prompt: true,
        desc: 'Claude агент',
        prompt: 'первый шаг Claude',
        detach: true,
      });
      expect(rcl.status, rcl.text).toBe(201);
      const claudeChild = rcl.body.session_id;

      // Simulate Claude Code receiving initial prompt on SessionStart, confirming via UserPromptSubmit, then finishing via Stop
      let promptSubmitted = false;
      pty.onWrite = (wid, data) => {
        if (wid === claudeChild && data === '\r' && !promptSubmitted) {
          promptSubmitted = true;
          void api(base, 'POST', '/hook', {
            event: 'user-prompt-submit',
            session_id: claudeChild,
            qed_session: claudeChild,
            task: null,
            cwd: root,
            state: 'running',
            payload: { prompt: 'первый шаг Claude', qed_subagent: true },
          });
        }
      };
      await api(base, 'POST', '/hook', {
        event: 'session-start',
        session_id: claudeChild,
        qed_session: claudeChild,
        task: null,
        cwd: root,
        state: 'running',
        payload: { qed_subagent: true },
      });
      await waitFor(() => promptSubmitted && !srv.app.input.busy(claudeChild), 2_000, 'claude prompt delivered');
      await api(base, 'POST', '/hook', {
        event: 'stop',
        session_id: claudeChild,
        qed_session: claudeChild,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Отчёт Claude 1', qed_subagent: true },
      });
      await waitFor(
        () => srv.app.subagents.status(claudeChild).status === 'done' && srv.app.idleProtectReason(srv.app.sessions.get(claudeChild)!) === null,
        2_000,
        'claude child done and idle-eligible',
      );

      // Held AskUserQuestion on a finished child protects BOTH the child and its parent from idle sleep
      const heldAsk = postAsk(base, claudeChild, askBody(claudeChild, 'AskUserQuestion', 'tool-ask-sub-idle'));
      await waitFor(() => srv.app.idleProtectReason(srv.app.sessions.get(claudeChild)!) !== null, 2_000, 'child held-ask');
      expect(srv.app.idleProtectReason({ ...srv.app.sessions.get(parentId)!, state: 'waiting' })).toBe('qed-subagent');
      const childAskId = srv.app.chat.asks.ofSession(claudeChild)[0]!.id;
      const childAns = await api(base, 'POST', `/api/sessions/${claudeChild}/answer`, { ask: childAskId, answers: { 'Какой цвет?': 'синий' } });
      expect(childAns.status, childAns.text).toBe(204);
      await heldAsk;
      await api(base, 'POST', '/hook', {
        event: 'stop',
        session_id: claudeChild,
        qed_session: claudeChild,
        task: null,
        cwd: root,
        state: 'waiting',
        payload: { last_assistant_message: 'Отчёт Claude 1', qed_subagent: true },
      });
      await waitFor(
        () => srv.app.subagents.status(claudeChild).status === 'done' && srv.app.idleProtectReason(srv.app.sessions.get(claudeChild)!) === null,
        2_000,
        'claude child ask cleared',
      );

      // Slow /exit (does not exit immediately on /exit\r): send_to_agent mid-sleep escalates waitExit and resumes same session_id!
      pty.onWrite = null;
      now += 11 * 60_000;
      expect(srv.app.idleSleep.tick()).toContain(claudeChild);
      expect(srv.app.idleSleep.isSleeping(claudeChild)).toBe(true);

      const claudeRead = srv.app.subagents.readChild(parentId, claudeChild);
      expect(claudeRead.status).toBe('done');
      expect(claudeRead.text).toBe('Отчёт Claude 1');

      const spawnsBefore = pty.spawned.length;
      const claudeCont = await srv.app.subagents.sendToChild(parentId, claudeChild, 'уточни деталь Claude');
      expect(claudeCont.outcome).toBe('continued');
      expect(claudeCont.wait.session_id).toBe(claudeChild);
      expect(pty.wasKilled(claudeChild)).toBe(true);
      expect(pty.spawned.length).toBe(spawnsBefore + 1);
      const respawned = pty.spawned.at(-1)!;
      expect(respawned.id).toBe(claudeChild);
      expect(respawned.args).toContain('--resume');
      expect(respawned.args).toContain(claudeChild);
      expect(respawned.args).toContain('--model');
      expect(respawned.args).toContain('sonnet');
      expect(respawned.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
      expect(pty.isLive(claudeChild)).toBe(true);
    } finally {
      availSpy.mockRestore();
      codexHoldsSpy.mockRestore();
      agyHoldsSpy.mockRestore();
      codexSpawnSpy.mockRestore();
      agySpawnSpy.mockRestore();
      await api(base, 'DELETE', `/api/sessions/${parentId}`);
    }
  });
});
