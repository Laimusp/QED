import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKGROUND_SERVER, BACKGROUND_WAKEUP, BACKGROUND_WATCH } from '../../shared/labels.js';
import {
  AGENT_WAIT_CONFIRMED_MS,
  AGENT_WAIT_UNCONFIRMED_MS,
  BOARD_ACTIVE_TAIL_MS,
  GAME_ENTER_HYSTERESIS_MS,
  GAME_EXIT_HYSTERESIS_MS,
  MAX_TICK_STEP_MS,
  PC_INPUT_FRESH_MS,
  READING_TAIL_CONFIRMED_MS,
  READING_TAIL_UNCONFIRMED_MS,
  SESSION_GAP_MAX_MS,
  WRITING_WINDOW_MS,
  WorkTracker,
  hasNonCronAwaitedWork,
  isHumanTerminalInput,
  isSystemPromptPayload,
} from './tracker.js';
import type { GameDetectionResult, OsSample } from './win32.js';

function osSample(at: number, idleMs: number | null = 1000, exeName = 'chrome.exe'): OsSample {
  return {
    idleMs,
    exePath: `C:\\Apps\\${exeName}`,
    exeName,
    windowClass: 'Chrome_WidgetWin_1',
    d3dFullscreen: false,
    windowFullscreen: false,
    steamRunningAppId: 0,
    steamGameName: '',
    at,
  };
}

const NO_GAME: GameDetectionResult = { isGame: false, name: null, source: null };
const IN_GAME: GameDetectionResult = { isGame: true, name: 'Counter-Strike 2', source: 'steam' };

describe('WorkTracker pure helpers (T-316)', () => {
  it('detects autonomous/system prompt envelopes and cron triggers', () => {
    expect(isSystemPromptPayload({ prompt: '<task-notification>done</task-notification>' })).toBe(true);
    expect(isSystemPromptPayload({ prompt: '  <SYSTEM_MESSAGE>ping</SYSTEM_MESSAGE>' })).toBe(true);
    expect(isSystemPromptPayload({ prompt: '<scheduled-task>run</scheduled-task>' })).toBe(true);
    expect(isSystemPromptPayload({ prompt: '[Scheduled Task] check' })).toBe(true);
    expect(isSystemPromptPayload({ source: 'scheduled_task_fire', prompt: 'hello' })).toBe(true);
    expect(isSystemPromptPayload({ trigger: 'cron', prompt: 'hello' })).toBe(true);
    expect(isSystemPromptPayload({ system: true, prompt: 'hello' })).toBe(true);
    expect(isSystemPromptPayload({ prompt: 'Привет, посмотри ошибку в тестах' })).toBe(false);
  });

  it('distinguishes awaited real subagent/tool background work from cron/daemon watches', () => {
    expect(hasNonCronAwaitedWork([])).toBe(false);
    expect(hasNonCronAwaitedWork([BACKGROUND_WATCH])).toBe(false);
    expect(hasNonCronAwaitedWork([BACKGROUND_WAKEUP])).toBe(false);
    expect(hasNonCronAwaitedWork([BACKGROUND_SERVER])).toBe(false);
    expect(hasNonCronAwaitedWork(['subagent'])).toBe(true);
    expect(hasNonCronAwaitedWork([BACKGROUND_WATCH, 'subagent'])).toBe(true);
  });

  it('filters xterm focus reports and terminal query auto-responses from human typing', () => {
    expect(isHumanTerminalInput('')).toBe(false);
    expect(isHumanTerminalInput('\x1b[I')).toBe(false);
    expect(isHumanTerminalInput('\x1b[O')).toBe(false);
    expect(isHumanTerminalInput('\x1b[?1;2c')).toBe(false);
    expect(isHumanTerminalInput('\x1b[>0;276;0c')).toBe(false);
    expect(isHumanTerminalInput('\x1b[24;80R')).toBe(false);
    expect(isHumanTerminalInput('\x1b[?2004;1$y')).toBe(false);
    expect(isHumanTerminalInput('\x1b]10;rgb:ffff/ffff/ffff\x07')).toBe(false);
    expect(isHumanTerminalInput('a')).toBe(true);
    expect(isHumanTerminalInput('\r')).toBe(true);
    expect(isHumanTerminalInput('\x1b[200~pasted text\x1b[201~')).toBe(true);
  });
});

describe('WorkTracker core state machine (T-316)', () => {
  let now: number;
  let dir: string;
  let stateFile: string;

  beforeEach(() => {
    // Mid-day local time so normal time advances never cross local midnight unexpectedly
    now = new Date(2026, 11, 18, 12, 0, 0, 0).getTime();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tracker-'));
    stateFile = path.join(dir, 'presence-state.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeTracker(whitelist: string[] = []): WorkTracker {
    const t = new WorkTracker({
      stateFile,
      now: () => now,
      resolveWhitelistedProject: (repo) => (repo && whitelist.includes(repo) ? path.basename(repo) : null),
    });
    t.setEnabled(true, now);
    return t;
  }

  it('stays completely idle when disabled or when only autonomous/noise events arrive', () => {
    const t = new WorkTracker({ stateFile, now: () => now });
    expect(t.snapshot(now).enabled).toBe(false);
    expect(t.snapshot(now).mode).toBe('idle');

    t.setEnabled(true, now);
    // Hooks, state changes, subagents, crons, review injections, limit auto-wakes NEVER activate status
    t.onSessionHook({ sessionId: 's1', event: 'user-prompt-submit', state: 'running', isSubagent: true, now });
    t.onSessionHook({ sessionId: 's2', event: 'user-prompt-submit', state: 'running', hasSessionCrons: true, now });
    t.onSessionHook({ sessionId: 's3', event: 'user-prompt-submit', state: 'running', isTaskNotification: true, now });
    t.onSessionHook({ sessionId: 's4', event: 'user-prompt-submit', state: 'running', isSystemMessage: true, now });
    t.onSessionStateChanged({ sessionId: 's5', state: 'running', now });
    t.onSessionStateChanged({ sessionId: 's6', state: 'background', backgroundKinds: [BACKGROUND_WATCH], hasSchedule: true, now });
    t.markSystemInput('s7', now);
    t.onSessionStateChanged({ sessionId: 's7', state: 'running', now });
    t.onAutoWakeFromLimit(now);
    // Passive board open without trusted activity pulse does NOT activate status
    t.recordBoardPresence({ connId: 'pc-1', device: 'pc', visible: true, focused: true, active: false, now });

    expect(t.snapshot(now).mode).toBe('idle');
    expect(t.snapshot(now).today_active_ms).toBe(0);
  });

  it('activates only on live human action, transitions writing → waiting_agents → reviewing → idle, and never re-arms on cron/review/auto-wake', () => {
    const t = makeTracker();

    // Human starts typing draft → writing
    let s = t.recordHumanAction({ kind: 'draft', device: 'pc', sessionId: 's1', repoRoot: '/work/secret', anchorSession: false, now });
    expect(s.mode).toBe('writing');
    expect(s.project).toBeNull(); // privacy default!

    // Human sends chat message → anchors session → waiting_agents (after brief writing window or immediately)
    now += 1000;
    s = t.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's1', repoRoot: '/work/secret', anchorSession: true, now });
    // Draft writing window was 1 s ago, so after WRITING_WINDOW_MS passes it is purely waiting_agents
    now += WRITING_WINDOW_MS + 1000;
    s = t.tick(now);
    expect(s.mode).toBe('waiting_agents');
    expect(s.active_chats).toBe(1);
    expect(s.active_agents).toBe(1);

    // Stop hook with awaited non-cron subagent keeps waiting_agents
    now += 10_000;
    t.onSessionHook({ sessionId: 's1', event: 'stop', state: 'background', backgroundKinds: ['subagent'], now });
    expect(t.snapshot(now).mode).toBe('waiting_agents');

    // Stop hook with only cron watch ends the agent turn → reviewing
    now += 10_000;
    t.onSessionHook({ sessionId: 's1', event: 'stop', state: 'background', backgroundKinds: [BACKGROUND_WATCH], now });
    expect(t.snapshot(now).mode).toBe('reviewing');

    // Autonomous cron / task-notification / ReviewService / auto-wake on the same session NEVER re-arms waiting_agents
    now += 5_000;
    t.onSessionHook({ sessionId: 's1', event: 'user-prompt-submit', state: 'running', hasSessionCrons: true, now });
    t.onSessionStateChanged({ sessionId: 's1', state: 'running', now });
    t.onAutoWakeFromLimit(now);
    expect(t.snapshot(now).mode).toBe('reviewing');

    // System review input on finished turn drops the anchor instead of reopening waiting_agents
    t.markSystemInput('s1', now);
    t.onSessionStateChanged({ sessionId: 's1', state: 'running', now });
    expect(t.snapshot(now).active_agents).toBe(0);
  });

  it('enforces 12 min unconfirmed and 30 min confirmed agent-wait ceilings and 6 / 8 min reading tails', () => {
    const t = makeTracker();

    // 1) Unconfirmed agent wait: drops after 12 min without adding a reading tail on top
    t.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's1', anchorSession: true, now });
    // Advance in 1-min ticks without any screen confirmation
    for (let m = 1; m <= 12; m++) {
      now += 60_000;
      t.tick(now);
    }
    expect(t.snapshot(now).mode).toBe('waiting_agents');
    now += 1_000;
    expect(t.tick(now).mode).toBe('idle');

    // 2) Confirmed agent wait: stays alive past 12 min up to 30 min ceiling when user is present
    now += 20 * 60_000;
    t.recordBoardPresence({ connId: 'pc-1', device: 'pc', visible: true, focused: true, active: true, now });
    t.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's2', anchorSession: true, now });
    for (let m = 1; m <= 29; m++) {
      now += 60_000;
      t.recordBoardPresence({ connId: 'pc-1', device: 'pc', visible: true, focused: true, active: true, now });
      t.onOsSample(osSample(now, 5_000), NO_GAME);
    }
    expect(t.snapshot(now).mode).toBe('waiting_agents');
    // Past 30 min total from anchor, ceiling expires
    now += 60_000 + 1000;
    t.tick(now);
    expect(t.snapshot(now).active_agents).toBe(0);
    // Sanity check constants match spec
    expect(AGENT_WAIT_UNCONFIRMED_MS).toBe(12 * 60_000);
    expect(AGENT_WAIT_CONFIRMED_MS).toBe(30 * 60_000);

    // 3) Reading tail: 6 min unconfirmed vs 8 min confirmed
    const t2 = makeTracker();
    t2.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's3', anchorSession: true, now });
    now += 10_000;
    t2.onSessionHook({ sessionId: 's3', event: 'stop', state: 'waiting', now });
    expect(t2.snapshot(now).mode).toBe('reviewing');
    // Step to 6 min without confirmation → still reviewing at 6 min, idle at 6 min + 1 s
    for (let m = 1; m <= 6; m++) {
      now += 60_000;
      t2.tick(now);
    }
    expect(t2.snapshot(now).mode).toBe('reviewing');
    now += 1000;
    expect(t2.tick(now).mode).toBe('idle');
    expect(READING_TAIL_UNCONFIRMED_MS).toBe(6 * 60_000);
    expect(READING_TAIL_CONFIRMED_MS).toBe(8 * 60_000);
  });

  it('preserves session_started_at across breaks < 15 min and starts a new session after >= 15 min', () => {
    const t = makeTracker();
    const start0 = now;
    t.recordHumanAction({ kind: 'board', device: 'pc', now });
    expect(t.snapshot(now).session_started_at).toBe(start0);

    // Go idle after BOARD_ACTIVE_TAIL_MS
    for (let m = 1; m <= 6; m++) {
      now += 60_000;
      t.tick(now);
    }
    expect(t.snapshot(now).mode).toBe('idle');
    const idleSince = now;

    // Return after 10 min (< 15 min) → session_started_at preserved!
    now = idleSince + 10 * 60_000;
    t.recordHumanAction({ kind: 'board', device: 'pc', now });
    expect(t.snapshot(now).session_started_at).toBe(start0);

    // Go idle again, then return after 16 min (>= 15 min) → fresh session_started_at!
    for (let m = 1; m <= 6; m++) {
      now += 60_000;
      t.tick(now);
    }
    expect(t.snapshot(now).mode).toBe('idle');
    now += SESSION_GAP_MAX_MS + 60_000;
    const start1 = now;
    t.recordHumanAction({ kind: 'board', device: 'pc', now });
    expect(t.snapshot(now).session_started_at).toBe(start1);
    expect(BOARD_ACTIVE_TAIL_MS).toBe(5 * 60_000);
  });

  it('tracks clean daily active time: trims unconfirmed tails on idle, commits them on return, clamps sleep jumps, rolls over midnight, and persists across restarts', () => {
    const t = makeTracker();
    // Human sends chat at t=0, walks away — first 2 min confirmed, next 10 min unconfirmed tail
    t.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's1', anchorSession: true, now });
    for (let m = 1; m <= 12; m++) {
      now += 60_000;
      t.tick(now);
    }
    // Still in waiting_agents at 12 min: live shows ~12 min, committed is only 2 min!
    const mid = t.snapshot(now);
    expect(mid.today_committed_ms).toBe(2 * 60_000);
    expect(mid.today_active_ms).toBe(12 * 60_000);

    // Never returns → times out to idle → unconfirmed 10 min tail is TRIMMED!
    now += 1000;
    const ended = t.tick(now);
    expect(ended.mode).toBe('idle');
    expect(ended.today_committed_ms).toBe(2 * 60_000);
    expect(ended.today_active_ms).toBe(2 * 60_000);

    // Next turn: user waits 5 min without touching mouse, THEN returns and clicks → entire 5 min tail commits!
    now += 60_000;
    t.recordHumanAction({ kind: 'chat', device: 'pc', sessionId: 's2', anchorSession: true, now });
    for (let m = 1; m <= 5; m++) {
      now += 60_000;
      t.tick(now);
    }
    t.recordHumanAction({ kind: 'board', device: 'pc', now });
    expect(t.snapshot(now).today_committed_ms).toBe(7 * 60_000);

    // Sleep jump (> MAX_TICK_STEP_MS) does NOT inflate daily time
    const beforeSleep = t.snapshot(now).today_committed_ms;
    now += MAX_TICK_STEP_MS + 600_000;
    t.tick(now);
    expect(t.snapshot(now).today_committed_ms).toBe(beforeSleep);

    // Flush and recreate WorkTracker from disk → clean daily total survives server restart!
    t.flush(now);
    const tRestarted = new WorkTracker({ stateFile, now: () => now });
    tRestarted.setEnabled(true, now);
    expect(tRestarted.snapshot(now).today_committed_ms).toBe(beforeSleep);

    // Local midnight rollover resets daily counter cleanly
    const nextDay = new Date(2026, 11, 19, 0, 5, 0, 0).getTime();
    now = nextDay;
    expect(tRestarted.tick(now).today_committed_ms).toBe(0);
  });

  it('keeps remote Android/Mac work active and confirmed even while PC GetLastInputInfo reports hours of idle', () => {
    const t = makeTracker(['/work/qed']);
    // PC has been idle for 3 hours
    t.onOsSample(osSample(now, 3 * 3600_000), NO_GAME);
    // User sends a chat message from Android
    let s = t.recordHumanAction({
      kind: 'chat',
      device: 'android',
      sessionId: 's1',
      repoRoot: '/work/qed',
      anchorSession: true,
      now,
    });
    expect(s.mode).toBe('waiting_agents');
    expect(s.device).toBe('android');
    expect(s.project).toBe('qed');

    // Keep interacting on Android while PC stays completely idle past 12 min unconfirmed threshold
    for (let m = 1; m <= 15; m++) {
      now += 60_000;
      t.onOsSample(osSample(now, 3 * 3600_000 + m * 60_000), NO_GAME);
      t.recordBoardPresence({ connId: 'dev-1', device: 'android', visible: true, focused: true, active: true, now });
    }
    s = t.snapshot(now);
    expect(s.mode).toBe('waiting_agents');
    expect(s.device).toBe('android');
    expect(s.today_committed_ms).toBe(15 * 60_000);
    expect(PC_INPUT_FRESH_MS).toBe(2 * 60_000);
  });

  it('enforces foreground game priority with enter/exit hysteresis, ignores single phone ping during game, and restores on minimizing game + working in QED', () => {
    const t = makeTracker();
    t.recordHumanAction({ kind: 'board', device: 'pc', now });
    expect(t.snapshot(now).mode).toBe('writing');

    // Brief 10 s game blip (< GAME_ENTER_HYSTERESIS_MS = 20 s) does NOT enter game mode
    now += 5_000;
    t.onOsSample(osSample(now, 1000, 'cs2.exe'), IN_GAME);
    now += 10_000;
    t.onOsSample(osSample(now, 1000, 'cs2.exe'), IN_GAME);
    expect(t.snapshot(now).mode).toBe('writing');
    now += 5_000;
    t.onOsSample(osSample(now, 1000, 'chrome.exe'), NO_GAME);
    expect(t.snapshot(now).mode).toBe('writing');

    // Sustained foreground game >= 20 s enters `mode: 'game'` and pauses work time
    now += 5_000;
    t.onOsSample(osSample(now, 500, 'cs2.exe'), IN_GAME);
    now += GAME_ENTER_HYSTERESIS_MS;
    let s = t.onOsSample(osSample(now, 500, 'cs2.exe'), IN_GAME);
    expect(s.mode).toBe('game');
    expect(s.game_name).toBe('Counter-Strike 2');
    const committedBeforeGame = s.today_committed_ms;

    // Single message from phone during the game does NOT override game status or accumulate time
    now += 30_000;
    s = t.recordHumanAction({ kind: 'chat', device: 'android', sessionId: 's-phone', anchorSession: true, now });
    expect(s.mode).toBe('game');
    expect(s.today_committed_ms).toBe(committedBeforeGame);

    // Quick 15 s Alt-Tab out of game and back (< GAME_EXIT_HYSTERESIS_MS = 40 s) keeps game mode
    now += 5_000;
    t.onOsSample(osSample(now, 500, 'chrome.exe'), NO_GAME);
    now += 15_000;
    expect(t.onOsSample(osSample(now, 500, 'chrome.exe'), NO_GAME).mode).toBe('game');
    now += 5_000;
    expect(t.onOsSample(osSample(now, 500, 'cs2.exe'), IN_GAME).mode).toBe('game');

    // Now minimize the game and work in QED on PC for >= 40 s → status restores!
    now += 5_000;
    t.onOsSample(osSample(now, 500, 'chrome.exe'), NO_GAME);
    now += 10_000;
    t.recordHumanAction({ kind: 'draft', device: 'pc', sessionId: 's-pc', anchorSession: false, now });
    expect(t.snapshot(now).mode).toBe('game'); // still waiting out exit hysteresis
    now += GAME_EXIT_HYSTERESIS_MS - 10_000;
    s = t.onOsSample(osSample(now, 500, 'chrome.exe'), NO_GAME);
    expect(s.mode).toBe('writing');
    expect(s.device).toBe('pc');
    expect(s.game_name).toBeNull();
  });
});
