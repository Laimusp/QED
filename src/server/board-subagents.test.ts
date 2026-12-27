/**
 * T-373 end-to-end & unit tests for QED board subagent priority (`board_subagents`, on by default):
 * - Antigravity PreToolUse (`delivery-hook` → `/hook/subagent-call`) blocks ordinary `invoke_subagent` while always
 *   allowing special built-ins (`image-generator`, `browser-subagent`) and non-spawn tools (`send_message`, `swarm`).
 * - Claude Code PreToolUse (`qed hook agent-call` → `/hook/subagent-call` AND `chatHooks` → `/hook/ask`) blocks
 *   ordinary `Agent`/`Task` calls while always allowing `statusline-setup`, `SendMessage`, and standalone terminals.
 * - Codex launch passes `CODEX_DISABLE_SUBAGENTS_FLAGS` to `codex app-server` (`serverArgs` only, never `tuiArgs`)
 *   and injects mandatory instructions in `threadParams` when enabled, reverting cleanly when disabled.
 * - Live QED subagent calls without `agent`/`model` inherit plain parent engine, model, and effort (Codex/Antigravity).
 * - Context hooks (`src/context/hook.ts`), Antigravity `systemPrompt`, `skills/qed-agent/SKILL.md`, and live toggling.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_BOARD_SUBAGENT_DENY_REASON,
  BOARD_SUBAGENT_DEPTH_DENY_REASON,
  CHAT_SESSION_HEADER,
  CLAUDE_BOARD_SUBAGENT_DENY_REASON,
  LARGE_OUTPUT_READ_RULE,
  QED_BOARD_SUBAGENT_RULE,
  QED_SUBAGENT_RULE,
  ROUTES,
  SUBAGENT_READONLY_WARNING,
  SUBAGENT_SANDBOX_RULE,
  chatHooks,
  isAgyBuiltinSubagentException,
  isClaudeBuiltinSubagentException,
  qedSubagentRule,
  type ChatAgent,
  type ChatItem,
  type ChatJournalState,
  type SessionInfo,
  type SettingsResponse,
} from '../shared/api.js';
import { claimsDone } from '../shared/schema.js';
import { agentCallOutputAsync } from '../context/agentcall.js';
import { runHook } from '../context/hook.js';
import { App } from './app.js';
import type { AgentDriver, DrivenLaunch } from './agent/driver.js';
import { evaluateAgyDeliveryHook } from './agy/delivery-hook.js';
import { QED_RULES, qedRules, systemPrompt } from './agy/launch.js';
import type { JournalChat, JournalChatOptions } from './chat/types.js';
import { CodexDriver, codexProfileText } from './codex/driver.js';
import { CODEX_DISABLE_SUBAGENTS_FLAGS, CODEX_PROFILE_SUBAGENT_RULE, threadParams } from './codex/launch.js';
import { hostFiles } from './codex/session.js';
import { createProfile } from './profiles.js';
import type { PtyManager, PtySpawnOptions } from './pty.js';
import type { CliRunner } from './runner.js';
import { startServer } from './serve.js';
import { writeSettings } from './settings.js';
import { FAKE_CLAUDE, api, fakePicker, fakeRunner, makeRepo } from './server-testkit.js';

const dirs: string[] = [];
const savedEnv = { ...process.env };
const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_PTY_CMD', 'QED_PTY_ARGS', 'QED_HOME'];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

class FakePty extends EventEmitter {
  readonly spawned: Array<{ id: string; file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  readonly live = new Set<string>();
  private pidSeq = 6000;

  spawn(opts: PtySpawnOptions): { pid: number } {
    this.spawned.push({ id: opts.id, file: opts.file, args: [...opts.args], cwd: opts.cwd, env: { ...opts.env } });
    this.live.add(opts.id);
    return { pid: ++this.pidSeq };
  }
  write(): void {}
  resize(): void {}
  kill(id: string): boolean {
    const had = this.live.delete(id);
    if (had) this.emit('exit', id, 0);
    return had;
  }
  killAll(): void {
    for (const id of [...this.live]) this.kill(id);
  }
  isLive(id: string): boolean {
    return this.live.has(id);
  }
  has(id: string): boolean {
    return this.live.has(id);
  }
  liveIds(): string[] {
    return [...this.live];
  }
  scrollback(): string {
    return '';
  }
  async screen(): Promise<string[]> {
    return ['> '];
  }
  subscribe(): () => void {
    return () => {};
  }
  setMeta(): void {}
  clearMeta(): void {}
  wasKilled(): boolean {
    return false;
  }
  release(): void {}
}

class FakeJournal implements JournalChat {
  constructor(private readonly o: JournalChatOptions) {}
  async start(): Promise<void> {}
  stop(): void {}
  items(): readonly ChatItem[] {
    return [];
  }
  agents(): readonly ChatAgent[] {
    return [];
  }
  journal(): ChatJournalState {
    return 'ok';
  }
  model(): string | undefined {
    return undefined;
  }
  mode(): string | undefined {
    return undefined;
  }
  usage() {
    return undefined;
  }
  switchFile(): void {}
  file(): string {
    return this.o.file;
  }
  async agentItems(): Promise<ChatItem[] | null> {
    return null;
  }
}

const noRunner: CliRunner = {
  run: async () => ({ code: 0, stdout: '', stderr: '' }),
  runJson: async () => ({ code: 0, stdout: '', stderr: '', data: null }),
};

function makeSpyDriver(agent: 'codex' | 'antigravity') {
  const spawns: Array<{ id: string; info: SessionInfo; opts: DrivenLaunch }> = [];
  const live = new Set<string>();
  const driver: AgentDriver = {
    agent,
    async spawn(app, root, info, opts) {
      info.agent = agent;
      spawns.push({ id: info.session_id, info: { ...info }, opts });
      app.sessions.register(info, root);
      live.add(info.session_id);
      return true;
    },
    conversation: (s) => (agent === 'codex' ? s?.codex_thread : s?.agy_session) ?? undefined,
    chatFile: (id) => `${agent}:${id}`,
    chatFor: (o) => (o.file.startsWith(`${agent}:`) ? new FakeJournal(o) : null),
    has: (id) => live.has(id),
    ready: (id) => live.has(id),
    port: () => null,
    busy: () => false,
    send: async () => {},
    interrupt: async () => {},
    answer: () => false,
    toTerminal: () => false,
    turnOf: () => null,
    rewind: async () => ({ text: '', kept: [] }),
    restyle: async () => {},
    commands: async () => ({ commands: [] }),
    hook: async () => {},
    adopt: () => {},
    ended: (id) => {
      live.delete(id);
    },
    dispose: () => {
      live.clear();
    },
  };
  return { driver, spawns };
}

describe('T-373: QED board subagent priority across Antigravity, Claude Code and Codex', () => {
  it('denial messages, rules, and updated qed-agent skill never trigger Stop closing markers', () => {
    for (const text of [
      QED_BOARD_SUBAGENT_RULE,
      QED_SUBAGENT_RULE,
      AGY_BOARD_SUBAGENT_DENY_REASON,
      CLAUDE_BOARD_SUBAGENT_DENY_REASON,
      BOARD_SUBAGENT_DEPTH_DENY_REASON,
      SUBAGENT_READONLY_WARNING,
      SUBAGENT_SANDBOX_RULE,
      qedSubagentRule(true),
      qedSubagentRule(false),
    ]) {
      expect(claimsDone(text), text.slice(0, 60)).toBe(false);
    }
    // T-393: board hints and qed-agent skill NEVER auto-recommend mode: "plan" for reading and document all 3 levels
    for (const hint of [QED_BOARD_SUBAGENT_RULE, AGY_BOARD_SUBAGENT_DENY_REASON, CLAUDE_BOARD_SUBAGENT_DENY_REASON]) {
      expect(hint).not.toContain('для чтения передай `mode: "plan"`');
      expect(hint).toContain('read-only');
      expect(hint).toContain('sandbox');
    }
    expect(QED_BOARD_SUBAGENT_RULE).toContain('Python');
    const skillText = fs.readFileSync(path.resolve('skills/qed-agent/SKILL.md'), 'utf8');
    expect(skillText).toContain('Субагенты через доску QED');
    expect(skillText).toContain('image-generator');
    expect(skillText).not.toContain('НЕ активируй, если не названа другая среда');
    expect(skillText).not.toContain('для работы только на чтение передай `mode: "plan"`');
    expect(skillText).toContain('`read-only`');
    expect(skillText).toContain('`sandbox`');
    expect(skillText).toContain('Python');
    expect(claimsDone(skillText)).toBe(false);

    expect(isAgyBuiltinSubagentException('image-generator')).toBe(true);
    expect(isAgyBuiltinSubagentException('Image-Generator')).toBe(true);
    expect(isAgyBuiltinSubagentException('browser-subagent')).toBe(true);
    expect(isAgyBuiltinSubagentException('browser_subagent')).toBe(true);
    expect(isAgyBuiltinSubagentException('self')).toBe(false);
    expect(isAgyBuiltinSubagentException('research')).toBe(false);
    expect(isAgyBuiltinSubagentException('')).toBe(false);

    expect(isClaudeBuiltinSubagentException('statusline-setup')).toBe(true);
    expect(isClaudeBuiltinSubagentException('StatusLine-Setup')).toBe(true);
    expect(isClaudeBuiltinSubagentException('general-purpose')).toBe(false);
    expect(isClaudeBuiltinSubagentException('Explore')).toBe(false);
    expect(isClaudeBuiltinSubagentException('Plan')).toBe(false);
  });

  it('enforces live toggle in Antigravity and Claude Code hooks (blocking ordinary built-ins, preserving exceptions, depth cap, and standalone terminals)', async () => {
    const repo = makeRepo('qed-t373-hooks-');
    dirs.push(repo);
    const home = tmpDir('qed-t373-home-');
    const settingsFile = path.join(home, 'settings.json');
    const srv = await startServer({
      root: repo,
      port: 0,
      watch: false,
      runner: fakeRunner(),
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      picker: fakePicker(),
    });

    try {
      // Default GET /api/settings has board_subagents: true
      const initSettings = await api<SettingsResponse>(srv.url, 'GET', ROUTES.settings);
      expect(initSettings.status).toBe(200);
      expect(initSettings.body.settings.board_subagents).toBe(true);

      const agyId = '11000000-0000-4000-8000-000000000001';
      const agyDepth2Id = '11000000-0000-4000-8000-000000000002';
      const claudeId = '22000000-0000-4000-8000-000000000001';
      const claudeDepth2Id = '22000000-0000-4000-8000-000000000002';
      const baseInfo = { task: null, state: 'running' as const, started: new Date().toISOString(), updated: new Date().toISOString(), cwd: repo, cols: 120, rows: 30, worktree: false };
      srv.app.sessions.register({ ...baseInfo, session_id: agyId, agent: 'antigravity' }, repo);
      srv.app.sessions.register({ ...baseInfo, session_id: agyDepth2Id, agent: 'antigravity', parent_session: agyId, subagent_depth: 2 }, repo);
      srv.app.sessions.register({ ...baseInfo, session_id: claudeId }, repo);
      srv.app.sessions.register({ ...baseInfo, session_id: claudeDepth2Id, parent_session: claudeId, subagent_depth: 2 }, repo);

      const envAgy = { QED_SESSION: agyId, QED_PORT: String(srv.port), QED_CWD: repo };
      const envAgyDepth2 = { QED_SESSION: agyDepth2Id, QED_PORT: String(srv.port), QED_CWD: repo };
      const envClaude = { QED_SESSION: claudeId, QED_PORT: String(srv.port), QED_CWD: repo };
      const envClaudeDepth2 = { QED_SESSION: claudeDepth2Id, QED_PORT: String(srv.port), QED_CWD: repo };

      // --- 1. Antigravity when board_subagents is ON (default) ---
      for (const args of [
        { TypeName: 'self', Prompt: 'Проверь код' },
        { TypeName: 'research', Prompt: 'Найди файлы' },
        { TypeName: 'custom-auditor', Prompt: 'Аудит' },
        { Prompt: 'Без TypeName' },
        { TypeName: 'self', Prompt: '' },
      ]) {
        const out = await evaluateAgyDeliveryHook(JSON.stringify({ toolCall: { name: 'invoke_subagent', args }, cwd: repo }), envAgy);
        expect(out).toEqual({ decision: 'deny', reason: AGY_BOARD_SUBAGENT_DENY_REASON });
      }

      // Special built-in exceptions ALWAYS stay built-in
      for (const typeName of ['image-generator', 'Image-Generator', 'browser-subagent', 'browser_subagent']) {
        const out = await evaluateAgyDeliveryHook(
          JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: typeName, Prompt: 'Сгенерируй картинку' } }, cwd: repo }),
          envAgy,
        );
        expect(out, typeName).toEqual({});
      }

      // Non-spawn tools (`send_message`, `swarm`) are never blocked
      expect(
        await evaluateAgyDeliveryHook(
          JSON.stringify({ toolCall: { name: 'send_message', args: { Recipient: 'c1', Message: 'Уточнение' } }, cwd: repo }),
          envAgy,
        ),
      ).toEqual({});
      expect(
        await evaluateAgyDeliveryHook(
          JSON.stringify({ toolCall: { name: 'swarm', args: { action: 'add', brief: 'Общий план' } }, cwd: repo }),
          envAgy,
        ),
      ).toEqual({});

      // Depth-2 child gets depth-limit denial (no MCP bridge attached)
      expect(
        await evaluateAgyDeliveryHook(
          JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Глубже' } }, cwd: repo }),
          envAgyDepth2,
        ),
      ).toEqual({ decision: 'deny', reason: BOARD_SUBAGENT_DEPTH_DENY_REASON });

      // --- 2. Claude Code `agent-call` AND `/hook/ask` when board_subagents is ON ---
      for (const tool of ['Agent', 'Task'] as const) {
        for (const subagentType of ['general-purpose', 'Explore', 'Plan', 'custom-worker', undefined]) {
          const raw = await agentCallOutputAsync(
            JSON.stringify({
              session_id: claudeId,
              cwd: repo,
              hook_event_name: 'PreToolUse',
              tool_name: tool,
              tool_input: { description: 'Работа', prompt: 'Проверь кэш', ...(subagentType ? { subagent_type: subagentType } : {}) },
            }),
            envClaude,
          );
          expect(JSON.parse(raw)).toEqual({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: CLAUDE_BOARD_SUBAGENT_DENY_REASON,
            },
          });
        }
      }

      // Claude special exception (`statusline-setup`) and `SendMessage` are allowed
      const slRaw = await agentCallOutputAsync(
        JSON.stringify({
          session_id: claudeId,
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { description: 'Status', prompt: 'Настрой строку', subagent_type: 'statusline-setup' },
        }),
        envClaude,
      );
      expect(JSON.parse(slRaw).hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(JSON.parse(slRaw).hookSpecificOutput.updatedInput.subagent_type).toBe('statusline-setup');

      expect(
        await agentCallOutputAsync(
          JSON.stringify({
            session_id: claudeId,
            cwd: repo,
            hook_event_name: 'PreToolUse',
            tool_name: 'SendMessage',
            tool_input: { to: 'agent-1', message: 'Продолжай' },
          }),
          envClaude,
        ),
      ).toBe('');

      // Depth-2 Claude child gets depth-limit denial
      const deepClaudeRaw = await agentCallOutputAsync(
        JSON.stringify({
          session_id: claudeDepth2Id,
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Глубже' },
        }),
        envClaudeDepth2,
      );
      expect(JSON.parse(deepClaudeRaw).hookSpecificOutput).toEqual({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: BOARD_SUBAGENT_DEPTH_DENY_REASON,
      });

      // Standalone Claude Code outside the board (no QED_PORT/QED_SESSION) is NEVER blocked
      const standaloneRaw = await agentCallOutputAsync(
        JSON.stringify({
          session_id: 'standalone',
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Проверь локально', subagent_type: 'Explore' },
        }),
        {},
      );
      expect(JSON.parse(standaloneRaw).hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(JSON.parse(standaloneRaw).hookSpecificOutput.updatedInput.prompt).toContain('Проверь локально');

      // Direct HTTP `/hook/ask` guard (`chatHooks`) also blocks ordinary Agent/Task even without `qed install`
      expect((chatHooks(srv.port).PreToolUse as Array<{ matcher?: string }>).map((e) => e.matcher)).toContain('Agent');
      expect((chatHooks(srv.port).PreToolUse as Array<{ matcher?: string }>).map((e) => e.matcher)).toContain('Task');
      const askDeny = await fetch(`${srv.url}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: claudeId },
        body: JSON.stringify({
          session_id: claudeId,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Проверь', subagent_type: 'Explore' },
        }),
      });
      expect(await askDeny.json()).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: CLAUDE_BOARD_SUBAGENT_DENY_REASON,
        },
      });
      const askException = await fetch(`${srv.url}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: claudeId },
        body: JSON.stringify({
          session_id: claudeId,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Status', subagent_type: 'statusline-setup' },
        }),
      });
      expect(await askException.json()).toEqual({});

      // --- 3. Toggle OFF live via PATCH /api/settings → previous built-in behavior returns immediately ---
      const patchOff = await api<SettingsResponse>(srv.url, 'PATCH', ROUTES.settings, { board_subagents: false });
      expect(patchOff.status).toBe(200);
      expect(patchOff.body.settings.board_subagents).toBe(false);

      expect(
        await evaluateAgyDeliveryHook(
          JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Проверь код' } }, cwd: repo }),
          envAgy,
        ),
      ).toEqual({});

      const claudeAllowed = await agentCallOutputAsync(
        JSON.stringify({
          session_id: claudeId,
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Проверь код', subagent_type: 'Explore' },
        }),
        envClaude,
      );
      expect(JSON.parse(claudeAllowed).hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(JSON.parse(claudeAllowed).hookSpecificOutput.updatedInput.prompt).toContain('Проверь код');

      const askAllowed = await fetch(`${srv.url}${ROUTES.hookAsk}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: claudeId },
        body: JSON.stringify({
          session_id: claudeId,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { prompt: 'Проверь', subagent_type: 'Explore' },
        }),
      });
      expect(await askAllowed.json()).toEqual({});
    } finally {
      await srv.close();
    }
  });

  it('passes CODEX_DISABLE_SUBAGENTS_FLAGS only to codex app-server (never tuiArgs) when enabled and removes them when disabled', async () => {
    const repo = makeRepo('qed-t373-codex-');
    dirs.push(repo);
    const home = tmpDir('qed-t373-codex-home-');
    const settingsFile = path.join(home, 'settings.json');
    process.env.QED_HOME = home;
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', 'setTimeout(()=>{}, 30000)']);

    const pty = new FakePty();
    const app = new App({
      root: repo,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
      createJournal: (o) => new FakeJournal(o),
    });
    const codexDriver = app.agents.get('codex') as CodexDriver;
    const starts: Array<{ id: string; developerInstructions?: string }> = [];
    const startSpy = vi.spyOn(codexDriver.sessions, 'start').mockImplementation(async (id, params) => {
      starts.push({ id, developerInstructions: params.developerInstructions });
    });

    try {
      // 1. Default (board_subagents: true)
      const idOn = '33000000-0000-4000-8000-000000000001';
      await codexDriver.spawn(
        app,
        repo,
        { session_id: idOn, task: null, agent: 'codex', state: 'starting', started: new Date().toISOString(), updated: new Date().toISOString(), cwd: repo, cols: 120, rows: 30, worktree: false },
        {},
        'чат',
      );
      const specOn = JSON.parse(fs.readFileSync(hostFiles(idOn).spec, 'utf8')) as { serverArgs: string[]; tuiArgs: string[] };
      for (const flag of CODEX_DISABLE_SUBAGENTS_FLAGS) {
        if (flag !== '-c') expect(specOn.serverArgs).toContain(flag);
      }
      expect(specOn.tuiArgs).not.toContain('agents.enabled=false');
      expect(specOn.tuiArgs).not.toContain('features.multi_agent=false');
      expect(specOn.tuiArgs).not.toContain('features.multi_agent_v2=false');
      expect(starts[0]?.developerInstructions).toContain(QED_BOARD_SUBAGENT_RULE);

      // 2. Disabled (board_subagents: false)
      writeSettings({ board_subagents: false }, settingsFile);
      const idOff = '33000000-0000-4000-8000-000000000002';
      await codexDriver.spawn(
        app,
        repo,
        { session_id: idOff, task: null, agent: 'codex', state: 'starting', started: new Date().toISOString(), updated: new Date().toISOString(), cwd: repo, cols: 120, rows: 30, worktree: false },
        {},
        'чат',
      );
      const specOff = JSON.parse(fs.readFileSync(hostFiles(idOff).spec, 'utf8')) as { serverArgs: string[]; tuiArgs: string[] };
      expect(specOff.serverArgs).not.toContain('agents.enabled=false');
      expect(specOff.serverArgs).not.toContain('features.multi_agent=false');
      expect(specOff.serverArgs).not.toContain('features.multi_agent_v2=false');
      expect(starts[1]?.developerInstructions).toContain(QED_SUBAGENT_RULE);
      expect(starts[1]?.developerInstructions).not.toContain(QED_BOARD_SUBAGENT_RULE);

      // 3. `codexProfileText` does not claim Codex built-ins are re-enabled while `boardSubagents` is true
      expect(codexProfileText(null, false, { hadCustomDelivery: true, boardSubagents: true })).toBeNull();
      expect(codexProfileText(null, false, { hadCustomDelivery: true, boardSubagents: false })).toContain('ограничение на встроенных субагентов Codex снято');

      // 4. `threadParams` depth-1 child gets QED_BOARD_SUBAGENT_RULE when ON; depth-2 and read-only omit it (keeping LARGE_OUTPUT_READ_RULE)
      expect(threadParams({ cwd: repo, answer_style: 'default', parent_session: 'p', subagent_depth: 1 }, undefined, 'workspace-write', undefined, undefined, undefined, undefined, false, true).developerInstructions).toBe(`${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);
      expect(threadParams({ cwd: repo, answer_style: 'default', parent_session: 'p', subagent_depth: 2 }, undefined, 'workspace-write', undefined, undefined, undefined, undefined, false, true).developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);
      expect(threadParams({ cwd: repo, answer_style: 'default', parent_session: 'p', subagent_depth: 1 }, undefined, 'read-only', undefined, undefined, undefined, undefined, false, true).developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);
      expect(threadParams({ cwd: repo, answer_style: 'default', parent_session: 'p', subagent_depth: 1 }, undefined, 'workspace-write', undefined, undefined, undefined, undefined, true, true).developerInstructions).toContain(CODEX_PROFILE_SUBAGENT_RULE);
    } finally {
      startSpy.mockRestore();
      await app.shutdown();
    }
  });

  it('inherits plain parent engine, model and effort in SubagentManager when agent/model are omitted', async () => {
    const repo = makeRepo('qed-t373-inherit-');
    dirs.push(repo);
    const home = tmpDir('qed-t373-inherit-home-');
    const settingsFile = path.join(home, 'settings.json');
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';

    const pty = new FakePty();
    const app = new App({
      root: repo,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
      createJournal: (o) => new FakeJournal(o),
    });
    const codexSpy = makeSpyDriver('codex');
    const agySpy = makeSpyDriver('antigravity');
    app.agents.register(codexSpy.driver);
    app.agents.register(agySpy.driver);
    vi.spyOn(app.agents, 'available').mockReturnValue(true);

    try {
      // Plain Codex parent (no profile) → child without `agent`/`model` runs on Codex with parent's model & effort
      const codexParent: SessionInfo = {
        session_id: '44000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'codex',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        codex_model: 'gpt-5.4',
        codex_effort: 'high',
      };
      app.sessions.register(codexParent, repo);

      const codexChild = await app.subagents.start({
        parent_session: codexParent.session_id,
        prompt: 'Проверь тесты',
        desc: 'Тесты',
      });
      expect(codexChild.body.agent).toBe('codex');
      expect(codexChild.body.session.codex_model).toBe('gpt-5.4');
      expect(codexChild.body.session.codex_effort).toBe('high');

      // Plain Antigravity parent (no profile) → child without `agent`/`model` runs on Antigravity with parent's model & effort
      const agyParent: SessionInfo = {
        session_id: '55000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'antigravity',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        agy_model: 'gemini-4-neon',
        agy_effort: 'xhigh',
      };
      app.sessions.register(agyParent, repo);

      const agyChild = await app.subagents.start({
        parent_session: agyParent.session_id,
        prompt: 'Проверь UI',
        desc: 'UI',
      });
      expect(agyChild.body.agent).toBe('antigravity');
      expect(agyChild.body.session.agy_model).toBe('gemini-4-neon');
      expect(agyChild.body.session.agy_effort).toBe('xhigh');

      // Explicit `agent: 'claude'` from Antigravity parent still overrides parent engine
      const crossChild = await app.subagents.start({
        parent_session: agyParent.session_id,
        agent: 'claude',
        prompt: 'Кросс-аудит',
      });
      expect(crossChild.body.agent).toBe('claude');

      // Also verify Antigravity parent profile still takes precedence over plain default
      const pAgy = createProfile({ name: 'Анти профиль', agent: 'antigravity', model: 'gemini-3.8-flash', prompt: 'Правила' }, settingsFile);
      agyParent.profile = pAgy.id;
      const agyProfChild = await app.subagents.start({ parent_session: agyParent.session_id, prompt: 'По профилю' });
      expect(agyProfChild.body.agent).toBe('antigravity');
      expect(agyProfChild.body.session.profile).toBe(pAgy.id);
    } finally {
      await app.shutdown();
    }
  });

  it('switches instructions in context/hook.ts and agy/launch.ts based on board_subagents and board session presence', async () => {
    const repo = makeRepo('qed-t373-ctx-');
    dirs.push(repo);
    const home = tmpDir('qed-t373-ctx-home-');
    const settingsFile = path.join(home, 'settings.json');

    // Antigravity systemPrompt switches cleanly
    expect(QED_RULES).toBe(qedRules(true));
    expect(systemPrompt({ cwd: repo, answer_style: 'default' }, undefined, { boardSubagents: true })).toContain(QED_BOARD_SUBAGENT_RULE);
    const agyOff = systemPrompt({ cwd: repo, answer_style: 'default' }, undefined, { boardSubagents: false });
    expect(agyOff).toContain(QED_SUBAGENT_RULE);
    expect(agyOff).not.toContain(QED_BOARD_SUBAGENT_RULE);

    // Claude Code SessionStart hook: board session ON → QED_BOARD_SUBAGENT_RULE
    const stdin = JSON.stringify({ session_id: 's-ctx-1', cwd: repo, source: 'startup' });
    const onRes = await runHook('session-start', stdin, { QED_HOME: home, QED_SESSION: 's-ctx-1' });
    const onCtx = JSON.parse(onRes.stdout).hookSpecificOutput.additionalContext as string;
    expect(onCtx).toContain(QED_BOARD_SUBAGENT_RULE);

    // Standalone Claude Code outside board (no QED_SESSION) → softer QED_SUBAGENT_RULE
    const standaloneRes = await runHook('session-start', JSON.stringify({ session_id: 's-ctx-2', cwd: repo, source: 'startup' }), { QED_HOME: home });
    const standaloneCtx = JSON.parse(standaloneRes.stdout).hookSpecificOutput.additionalContext as string;
    expect(standaloneCtx).toContain(QED_SUBAGENT_RULE);
    expect(standaloneCtx).not.toContain(QED_BOARD_SUBAGENT_RULE);

    // Board session with board_subagents: false → softer QED_SUBAGENT_RULE
    writeSettings({ board_subagents: false }, settingsFile);
    const offRes = await runHook('session-start', JSON.stringify({ session_id: 's-ctx-3', cwd: repo, source: 'startup' }), { QED_HOME: home, QED_SESSION: 's-ctx-3' });
    const offCtx = JSON.parse(offRes.stdout).hookSpecificOutput.additionalContext as string;
    expect(offCtx).toContain(QED_SUBAGENT_RULE);
    expect(offCtx).not.toContain(QED_BOARD_SUBAGENT_RULE);

    // T-393 / T-410: child SessionStart emits level-specific warning for read-only and sandbox + LARGE_OUTPUT_READ_RULE, and only LARGE_OUTPUT_READ_RULE for full
    const roChildRes = await runHook('session-start', JSON.stringify({ session_id: 's-child-ro', cwd: repo, source: 'startup' }), {
      QED_HOME: home,
      QED_SESSION: 's-child-ro',
      QED_SUBAGENT: '1',
      QED_SUBAGENT_ACCESS: 'read-only',
    });
    expect(JSON.parse(roChildRes.stdout).hookSpecificOutput.additionalContext).toBe(`${SUBAGENT_READONLY_WARNING}\n\n${LARGE_OUTPUT_READ_RULE}`);

    const sbChildRes = await runHook('session-start', JSON.stringify({ session_id: 's-child-sb', cwd: repo, source: 'startup' }), {
      QED_HOME: home,
      QED_SESSION: 's-child-sb',
      QED_SUBAGENT: '1',
      QED_SUBAGENT_ACCESS: 'sandbox',
    });
    expect(JSON.parse(sbChildRes.stdout).hookSpecificOutput.additionalContext).toBe(`${SUBAGENT_SANDBOX_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);

    const fullChildRes = await runHook('session-start', JSON.stringify({ session_id: 's-child-full', cwd: repo, source: 'startup' }), {
      QED_HOME: home,
      QED_SESSION: 's-child-full',
      QED_SUBAGENT: '1',
    });
    expect(JSON.parse(fullChildRes.stdout).hookSpecificOutput.additionalContext).toBe(LARGE_OUTPUT_READ_RULE);
  });
});
