/**
 * T-367 end-to-end & unit tests for subagent profile inheritance, initial prompt delivery (layout_switch /
 * send_mode=file), built-in PreToolUse hooks (`/hook/subagent-call`, Antigravity `delivery-hook`, Claude Code
 * `agent-call`), `SubagentStart` `no_prompt`, and readable original projection in plaques & histories.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_SESSION_HEADER,
  ROUTES,
  type ChatAgent,
  type ChatItem,
  type ChatJournalState,
  type ChatOp,
  type ChatToolItem,
  type CreateSessionResponse,
  type SessionInfo,
  type SubagentCallDeliveryResponse,
  type SubagentStartResponse,
} from '../shared/api.js';
import { profileFile, profilesDir } from '../shared/settings.js';
import { agentCallOutputAsync } from '../context/agentcall.js';
import { App } from './app.js';
import type { AgentDriver, DrivenLaunch } from './agent/driver.js';
import { AgyConversation } from './agy/chat.js';
import { evaluateAgyDeliveryHook } from './agy/delivery-hook.js';
import { AgyDriver } from './agy/driver.js';
import { AgySubagentReader } from './agy/subagents.js';
import { ChatHub } from './chat/hub.js';
import { MessageOriginals, fileReferencePrompt, messageFilesRoot, ruToEnLayout } from './chat/delivery.js';
import { toolTitle } from './chat/parse.js';
import type { JournalChat, JournalChatOptions } from './chat/types.js';
import { CodexDriver } from './codex/driver.js';
import { CODEX_PROFILE_SUBAGENT_RULE } from './codex/launch.js';
import { createProfile } from './profiles.js';
import type { PtyManager, PtySpawnOptions } from './pty.js';
import { createRole } from './roles.js';
import type { CliRunner } from './runner.js';
import { startServer } from './serve.js';
import { writeSettings } from './settings.js';
import { FAKE_CLAUDE, api, fakePicker, fakeRunner, makeRepo } from './server-testkit.js';

const dirs: string[] = [];
const savedEnv = { ...process.env };
const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_PTY_CMD', 'QED_PTY_ARGS', 'QED_AGY_ACP_BIN', 'QED_HOME'];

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
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

class FakePty extends EventEmitter {
  readonly spawned: Array<{ id: string; file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  readonly live = new Set<string>();
  failNextSpawn: string | null = null;
  private pidSeq = 5000;

  spawn(opts: PtySpawnOptions): { pid: number } {
    if (this.failNextSpawn) {
      const msg = this.failNextSpawn;
      this.failNextSpawn = null;
      throw new Error(msg);
    }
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
  list: ChatItem[] = [];
  agentMap = new Map<string, ChatItem[]>();
  private readonly o: JournalChatOptions;
  constructor(o: JournalChatOptions) {
    this.o = o;
  }
  async start(): Promise<void> {}
  stop(): void {}
  items(): readonly ChatItem[] {
    return this.list;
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
  async agentItems(id: string): Promise<ChatItem[] | null> {
    return this.agentMap.get(id) ?? null;
  }
  push(item: ChatItem): void {
    this.list.push(item);
    this.o.onOps([{ op: 'put', item }]);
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
  return { driver, spawns, live };
}

describe('T-367: live QED subagent recursive profile inheritance & override priority', () => {
  it('inherits parent agent and profile recursively (depth 1 → depth 2) across Claude Code, Codex and Antigravity, while explicit overrides keep priority', async () => {
    const repo = makeRepo('qed-t367-inherit-');
    dirs.push(repo);
    const home = tmpDir('qed-t367-home-');
    const settingsFile = path.join(home, 'settings.json');
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';

    const pClaude = createProfile(
      { name: 'Клод Проф', model: 'opus', prompt: 'Инструкции Клода', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );
    const pCodex = createProfile(
      { name: 'Кодекс Проф', agent: 'codex', model: 'gpt-5.3-codex', level: 'high', prompt: 'Инструкции Кодекса', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );
    const pAgy = createProfile(
      { name: 'Анти Проф', agent: 'antigravity', model: 'gemini-4-neon', level: 'low', prompt: 'Инструкции Анти', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );
    const roleCodexDefault = createRole(
      {
        name: 'Ревьюер',
        agent: 'codex',
        profile: null,
        model: null,
        provider: null,
        effort: null,
        access: 'advice',
        trigger: 'topic',
        call: 'ask',
        enabled: true,
        when: 'Всегда',
        not: 'Никогда',
        handoff: 'Всё',
        quota: null,
      },
      settingsFile,
    );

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
      // --- 1. Claude parent → child (depth 1) → grandchild (depth 2) ---
      const claudeParent: SessionInfo = {
        session_id: '10000000-0000-4000-8000-000000000001',
        task: null,
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        profile: pClaude.id,
      };
      app.sessions.register(claudeParent, repo);

      const claudeChild = await app.subagents.start({
        parent_session: claudeParent.session_id,
        prompt: 'Проверь кэш',
        desc: 'Кэш',
      });
      expect(claudeChild.body.agent).toBe('claude');
      expect(claudeChild.body.session.profile).toBe(pClaude.id);
      expect(claudeChild.body.instructions).toBe(true);
      const childSpawn = pty.spawned.find((s) => s.id === claudeChild.body.session_id)!;
      expect(childSpawn.args).toContain('--append-system-prompt-file');
      expect(childSpawn.args).toContain(profileFile(profilesDir(settingsFile), pClaude.id));

      // Grandchild (depth 2) from Claude child inherits the same profile recursively
      const claudeGrand = await app.subagents.start({
        parent_session: claudeChild.body.session_id,
        prompt: 'Проверь подмодуль',
      });
      expect(claudeGrand.body.agent).toBe('claude');
      expect(claudeGrand.body.session.profile).toBe(pClaude.id);
      expect(claudeGrand.body.session.subagent_depth).toBe(2);
      expect(claudeGrand.body.instructions).toBe(true);

      // Explicit `--no-prompt` inherits profile id & model but omits instructions (and blocks SubagentStart)
      const claudeNoPrompt = await app.subagents.start({
        parent_session: claudeParent.session_id,
        prompt: 'Без системного промпта',
        no_prompt: true,
      });
      expect(claudeNoPrompt.body.session.profile).toBe(pClaude.id);
      expect(claudeNoPrompt.body.instructions).toBe(false);
      expect(app.subagents.isNoPrompt(claudeNoPrompt.body.session_id)).toBe(true);
      expect(app.chatSubagent(claudeNoPrompt.body.session_id, { hook_event_name: 'SubagentStart', agent_type: 'general-purpose' })).toEqual({});

      // Normal child on profile DOES still get profile instructions via SubagentStart (/hook/subagent)
      const subStart = app.chatSubagent(claudeChild.body.session_id, { hook_event_name: 'SubagentStart', agent_type: 'general-purpose' }) as { hookSpecificOutput?: { additionalContext?: string } };
      expect(subStart.hookSpecificOutput?.additionalContext).toContain('Инструкции Клода');

      // --- 2. Codex parent → child (depth 1) → grandchild (depth 2) + explicit overrides ---
      const codexParent: SessionInfo = {
        session_id: '20000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'codex',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        profile: pCodex.id,
        codex_model: pCodex.model,
        codex_effort: 'high',
      };
      app.sessions.register(codexParent, repo);

      // Omitting agent inherits both codex and pCodex
      const codexChild1 = await app.subagents.start({
        parent_session: codexParent.session_id,
        prompt: 'Проверь схему БД',
      });
      expect(codexChild1.body.agent).toBe('codex');
      expect(codexChild1.body.session.profile).toBe(pCodex.id);
      expect(codexChild1.body.session.codex_model).toBe('gpt-5.3-codex');
      expect(codexChild1.body.session.codex_effort).toBe('high');
      expect(codexChild1.body.instructions).toBe(true);

      // Explicit same agent (`agent: 'codex'`) without model/role ALSO inherits pCodex
      const codexChild2 = await app.subagents.start({
        parent_session: codexParent.session_id,
        agent: 'codex',
        prompt: 'Проверь тесты',
      });
      expect(codexChild2.body.agent).toBe('codex');
      expect(codexChild2.body.session.profile).toBe(pCodex.id);

      // Recursive depth 2 from Codex child
      const codexGrand = await app.subagents.start({
        parent_session: codexChild1.body.session_id,
        prompt: 'Глубже проверь миграцию',
      });
      expect(codexGrand.body.agent).toBe('codex');
      expect(codexGrand.body.session.profile).toBe(pCodex.id);
      expect(codexGrand.body.session.subagent_depth).toBe(2);

      // Explicit other agent (`agent: 'claude'`) does NOT inherit Codex profile
      const crossClaude = await app.subagents.start({
        parent_session: codexParent.session_id,
        agent: 'claude',
        prompt: 'Кросс-проверка',
      });
      expect(crossClaude.body.agent).toBe('claude');
      expect(crossClaude.body.session.profile).toBeUndefined();

      // Explicit role with default model keeps priority (does NOT inherit parent profile)
      const byRole = await app.subagents.start({
        parent_session: claudeParent.session_id,
        role: roleCodexDefault.name,
        prompt: 'Посмотри код',
      });
      expect(byRole.body.agent).toBe('codex');
      expect(byRole.body.session.profile).toBeUndefined();

      // --- 3. Antigravity parent → child (depth 1) → grandchild (depth 2) + explicit model override ---
      const agyParent: SessionInfo = {
        session_id: '30000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'antigravity',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        profile: pAgy.id,
        agy_model: pAgy.model,
        agy_effort: 'low',
      };
      app.sessions.register(agyParent, repo);

      const agyChild1 = await app.subagents.start({
        parent_session: agyParent.session_id,
        prompt: 'Проверь маршруты',
      });
      expect(agyChild1.body.agent).toBe('antigravity');
      expect(agyChild1.body.session.profile).toBe(pAgy.id);
      expect(agyChild1.body.session.agy_model).toBe('gemini-4-neon');
      expect(agyChild1.body.session.agy_effort).toBe('low');
      expect(agyChild1.body.instructions).toBe(true);

      const agyChild2 = await app.subagents.start({
        parent_session: agyParent.session_id,
        agent: 'antigravity',
        prompt: 'Проверь стили',
        no_prompt: true,
      });
      expect(agyChild2.body.session.profile).toBe(pAgy.id);
      expect(agyChild2.body.instructions).toBe(false);
      expect(agySpy.spawns.at(-1)?.opts.noPrompt).toBe(true);

      const agyGrand = await app.subagents.start({
        parent_session: agyChild1.body.session_id,
        prompt: 'Глубокий анализ',
      });
      expect(agyGrand.body.agent).toBe('antigravity');
      expect(agyGrand.body.session.profile).toBe(pAgy.id);
      expect(agyGrand.body.session.subagent_depth).toBe(2);

      // Explicit model overrides parent profile
      const agyExplicit = await app.subagents.start({
        parent_session: agyParent.session_id,
        agent: 'antigravity',
        model: 'gemini-3.8-flash',
        prompt: 'Быстрая проверка',
      });
      expect(agyExplicit.body.session.profile).toBeUndefined();
      expect(agyExplicit.body.session.agy_model).toBe('gemini-3.8-flash');

      // Cold resume of ended children restores each child's saved profile (Claude, Codex, Antigravity)
      pty.kill(claudeChild.body.session_id);
      const claudeResumed = await app.subagents.start({
        parent_session: claudeParent.session_id,
        resume: claudeChild.body.session_id,
        prompt: 'Продолжи проверку кэша',
      });
      expect(claudeResumed.body.session.profile).toBe(pClaude.id);

      app.subagents.onCodexTurnEnded(codexChild1.body.session_id, { status: 'completed', answer: 'готово' });
      codexSpy.live.delete(codexChild1.body.session_id);
      pty.live.delete(codexChild1.body.session_id);
      const codexResumed = await app.subagents.start({
        parent_session: codexParent.session_id,
        resume: codexChild1.body.session_id,
        prompt: 'Продолжи схему БД',
      });
      expect(codexResumed.body.session.profile).toBe(pCodex.id);

      app.subagents.onAgyTurnEnded(agyChild1.body.session_id, { status: 'completed', answer: 'ok' });
      agySpy.live.delete(agyChild1.body.session_id);
      pty.live.delete(agyChild1.body.session_id);
      const agyResumed = await app.subagents.start({
        parent_session: agyParent.session_id,
        resume: agyChild1.body.session_id,
        prompt: 'Продолжи маршруты',
      });
      expect(agyResumed.body.session.profile).toBe(pAgy.id);
    } finally {
      await app.shutdown();
    }
  });
});

describe('T-367: driver initial prompt transform, rollback & Codex subagent routing', () => {
  it('AgyDriver.spawn and CodexDriver.spawn transform initial prompt via prepareOutgoing, record originals, and roll back on spawn/start failure', async () => {
    const repo = makeRepo('qed-t367-drivers-');
    dirs.push(repo);
    const home = tmpDir('qed-t367-drivers-home-');
    const settingsFile = path.join(home, 'settings.json');
    process.env.QED_HOME = home;
    process.env.QED_AGY_ACP_BIN = process.execPath; // fake mode skips cloudCode geo check
    process.env.QED_PTY_CMD = process.execPath;
    process.env.QED_PTY_ARGS = JSON.stringify(['-e', 'setTimeout(()=>{}, 30000)']);

    const pAgy = createProfile(
      { name: 'Agy файл', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Инструкции', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );
    const pAgyPlain = createProfile(
      { name: 'Agy обычный', agent: 'antigravity', model: 'gemini-4-neon', prompt: '' },
      settingsFile,
    );
    const pCodex = createProfile(
      { name: 'Codex файл', agent: 'codex', model: 'gpt-5.3-codex', prompt: 'Инструкции', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );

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

    try {
      const agyDriver = app.agents.get('antigravity') as AgyDriver;
      const codexDriver = app.agents.get('codex') as CodexDriver;

      // Spy on AgySessions.start and CodexSessions.start to inspect exact transformed prompts & threadParams
      const agyStarts: Array<{ id: string; prompt?: string; displayPrompt?: string; onPromptFailed?: () => Promise<void> }> = [];
      const agyStartSpy = vi.spyOn(agyDriver.sessions, 'start').mockImplementation(async (id, _params, opts) => {
        agyStarts.push({ id, prompt: opts.prompt, displayPrompt: opts.displayPrompt, onPromptFailed: opts.onPromptFailed });
      });

      const codexStarts: Array<{ id: string; developerInstructions?: string; prompt?: string; onPromptFailed?: () => Promise<void> }> = [];
      const codexStartSpy = vi.spyOn(codexDriver.sessions, 'start').mockImplementation(async (id, params, opts) => {
        codexStarts.push({ id, developerInstructions: params.developerInstructions, prompt: opts.prompt, onPromptFailed: opts.onPromptFailed });
      });

      // 1. Antigravity child with layout_switch + send_mode=file
      const agyId = '40000000-0000-4000-8000-000000000001';
      const agyInfo: SessionInfo = {
        session_id: agyId,
        task: null,
        agent: 'antigravity',
        state: 'starting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        parent_session: 'parent-1',
        profile: pAgy.id,
      };
      await agyDriver.spawn(app, repo, agyInfo, { prompt: 'Привет, найди баг!', was: agyInfo, headless: true }, 'субагент');
      expect(agyStarts).toHaveLength(1);
      expect(agyStarts[0]!.displayPrompt).toBe('Привет, найди баг!');
      expect(agyStarts[0]!.prompt).toMatch(/^User message is in `[^`]+`\. Read it and respond\.$/);
      const agyMsgFile = /`([^`]+)`/.exec(agyStarts[0]!.prompt!)![1]!;
      expect(fs.readFileSync(agyMsgFile, 'utf8')).toBe(ruToEnLayout('Привет, найди баг!'));
      expect(app.originals.resolveRawText(agyId, agyStarts[0]!.prompt!)).toBe('Привет, найди баг!');

      // Rollback when start fails before prompt is sent
      await agyStarts[0]!.onPromptFailed?.();
      expect(fs.existsSync(agyMsgFile)).toBe(false);
      expect(app.originals.list(agyId)).toHaveLength(0);

      // 2. Antigravity plain profile → zero temp files, exact raw prompt
      const agyPlainId = '40000000-0000-4000-8000-000000000002';
      const agyPlainInfo: SessionInfo = { ...agyInfo, session_id: agyPlainId, profile: pAgyPlain.id };
      await agyDriver.spawn(app, repo, agyPlainInfo, { prompt: 'Без изменений', was: agyPlainInfo, headless: true }, 'субагент');
      expect(agyStarts[1]!.prompt).toBe('Без изменений');
      expect(app.originals.list(agyPlainId)).toHaveLength(0);
      expect(fs.existsSync(path.join(messageFilesRoot(repo), agyPlainId))).toBe(false);

      // 3. Antigravity pty.spawn failure rolls back temp file and original
      const agyFailId = '40000000-0000-4000-8000-000000000003';
      const agyFailInfo: SessionInfo = { ...agyInfo, session_id: agyFailId, profile: pAgy.id };
      pty.failNextSpawn = 'spawn boom';
      await expect(agyDriver.spawn(app, repo, agyFailInfo, { prompt: 'Не запустится', was: agyFailInfo, headless: true }, 'субагент')).rejects.toThrow(/spawn boom/);
      expect(app.originals.list(agyFailId)).toHaveLength(0);
      const agyFailDir = path.join(messageFilesRoot(repo), agyFailId);
      expect(fs.existsSync(agyFailDir) ? fs.readdirSync(agyFailDir) : []).toEqual([]);

      // 4. Codex child with layout_switch + send_mode=file
      const codexId = '50000000-0000-4000-8000-000000000001';
      const codexInfo: SessionInfo = {
        session_id: codexId,
        task: null,
        agent: 'codex',
        state: 'starting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        parent_session: 'parent-1',
        subagent_depth: 1,
        profile: pCodex.id,
      };
      await codexDriver.spawn(app, repo, codexInfo, { prompt: 'Проверь запросы 77', was: codexInfo, headless: true }, 'субагент');
      expect(codexStarts).toHaveLength(1);
      expect(codexStarts[0]!.developerInstructions).toContain(CODEX_PROFILE_SUBAGENT_RULE);
      expect(codexStarts[0]!.prompt).toMatch(/^User message is in `[^`]+`\. Read it and respond\.$/);
      const codexMsgFile = /`([^`]+)`/.exec(codexStarts[0]!.prompt!)![1]!;
      expect(fs.readFileSync(codexMsgFile, 'utf8')).toBe(ruToEnLayout('Проверь запросы 77'));
      expect(app.originals.resolveRawText(codexId, codexStarts[0]!.prompt!)).toBe('Проверь запросы 77');

      // 5. Codex pty.spawn failure rolls back temp file and original
      const codexFailId = '50000000-0000-4000-8000-000000000002';
      const codexFailInfo: SessionInfo = { ...codexInfo, session_id: codexFailId };
      pty.failNextSpawn = 'codex spawn boom';
      await expect(codexDriver.spawn(app, repo, codexFailInfo, { prompt: 'Откатится', was: codexFailInfo, headless: true }, 'субагент')).rejects.toThrow(/codex spawn boom/);
      expect(app.originals.list(codexFailId)).toHaveLength(0);
      const codexFailDir = path.join(messageFilesRoot(repo), codexFailId);
      expect(fs.existsSync(codexFailDir) ? fs.readdirSync(codexFailDir) : []).toEqual([]);

      agyStartSpy.mockRestore();
      codexStartSpy.mockRestore();

      // 6. openChat (Claude Code) transforms initial prompt on default chat_profile, leaves slash commands untouched
      const pClaude = createProfile(
        { name: 'Клод дефолт', model: 'opus', prompt: '', layout_switch: true, send_mode: 'file' },
        settingsFile,
      );
      writeSettings({ chat_profile: pClaude.id }, settingsFile);
      delete process.env.QED_PTY_CMD;
      delete process.env.QED_PTY_ARGS;
      process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;

      const chatRes = await app.openSession({ task: null, prompt: 'Первое сообщение в чат', repo } as never);
      const chatSpawn = pty.spawned.find((s) => s.id === chatRes.session.session_id)!;
      const lastArg = chatSpawn.args.at(-1)!;
      expect(lastArg).toMatch(/^User message is in `[^`]+`\. Read it and respond\.$/);
      const chatMsgFile = /`([^`]+)`/.exec(lastArg)![1]!;
      expect(fs.readFileSync(chatMsgFile, 'utf8')).toBe(ruToEnLayout('Первое сообщение в чат'));
      expect(app.originals.resolveRawText(chatRes.session.session_id, lastArg)).toBe('Первое сообщение в чат');

      const cmdRes = await app.openSession({ task: null, prompt: '/compact', repo } as never);
      const cmdSpawn = pty.spawned.find((s) => s.id === cmdRes.session.session_id)!;
      expect(cmdSpawn.args.at(-1)).toBe('/compact');
      expect(app.originals.list(cmdRes.session.session_id)).toHaveLength(0);
    } finally {
      await app.shutdown();
    }
  });
});

describe('T-367: HTTP /hook/subagent-call, live profile switching, and readable originals in plaques & histories', () => {
  it('transforms prompts over HTTP /hook/subagent-call, tracks live profile changes, adds ASCII decoding note for non-self/empty-prompt subagents, and skips read-only children', async () => {
    const repo = makeRepo('qed-t367-http-');
    dirs.push(repo);
    const home = tmpDir('qed-t367-http-home-');
    const settingsFile = path.join(home, 'settings.json');
    // Built-in ordinary subagents run when `board_subagents` priority is disabled (T-373)
    writeSettings({ board_subagents: false }, settingsFile);

    const pAgyBoth = createProfile(
      { name: 'Agy оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Инструкции', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );
    const pAgyChatOnly = createProfile(
      { name: 'Agy чат', agent: 'antigravity', model: 'gemini-4-neon', prompt: 'Только в чат', prompt_mode: 'chat', layout_switch: true },
      settingsFile,
    );
    const pClaudeLayout = createProfile(
      { name: 'Claude раскладка', model: 'opus', prompt: 'Инструкции', layout_switch: true, send_mode: 'file' },
      settingsFile,
    );

    const srv = await startServer({
      root: repo,
      port: 0,
      runner: fakeRunner(),
      staticDir: path.join(repo, 'no-ui'),
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      picker: fakePicker(),
    });
    const port = srv.port;

    try {
      // Register an Antigravity session initially with NO profile (plain)
      const agyId = '60000000-0000-4000-8000-000000000001';
      const agyInfo: SessionInfo = {
        session_id: agyId,
        task: null,
        agent: 'antigravity',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
      };
      srv.app.sessions.register(agyInfo, repo);

      // Plain profile → hook returns {} with zero disk writes
      const envAgy = { QED_SESSION: agyId, QED_PORT: String(port), QED_CWD: repo };
      const plainOut = await evaluateAgyDeliveryHook(
        JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Проверь код' } }, cwd: repo }),
        envAgy,
      );
      expect(plainOut).toEqual({});
      expect(srv.app.originals.list(agyId)).toHaveLength(0);

      // Switch profile live (without restart!) to pAgyBoth (layout_switch + send_mode=file)
      agyInfo.profile = pAgyBoth.id;

      // 1. `self` subagent: inherits parent systemPrompt → file has QWERTY only (NO duplicate ASCII note), zero Cyrillic
      const selfOut = await evaluateAgyDeliveryHook(
        JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Проверь код' } }, cwd: repo }),
        envAgy,
      );
      expect(selfOut.decision).toBe('allow');
      const selfPrompt = String(selfOut.overwrite?.Prompt ?? '');
      const selfFile = /`([^`]+)`/.exec(selfPrompt)![1]!;
      const selfContent = fs.readFileSync(selfFile, 'utf8');
      expect(selfContent).toBe(ruToEnLayout('Проверь код'));
      expect(/[А-Яа-яЁё]/.test(selfContent)).toBe(false);
      expect(srv.app.originals.resolveRawText(agyId, selfPrompt)).toBe('Проверь код');

      // 2. `research` subagent (`external_system_prompt: true`): prepends pure-ASCII QWERTY decoding note, zero Cyrillic
      const resOut = await evaluateAgyDeliveryHook(
        JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'Найди ошибки' } }, cwd: repo }),
        envAgy,
      );
      const resPrompt = String(resOut.overwrite?.Prompt ?? '');
      const resFile = /`([^`]+)`/.exec(resPrompt)![1]!;
      const resContent = fs.readFileSync(resFile, 'utf8');
      expect(resContent).toContain('QWERTY');
      expect(resContent).toContain(ruToEnLayout('Найди ошибки'));
      expect(/[А-Яа-яЁё]/.test(resContent)).toBe(false);
      expect(srv.app.originals.resolveRawText(agyId, resPrompt)).toBe('Найди ошибки');

      // 3. `image-generator` is skipped completely
      const imgOut = await evaluateAgyDeliveryHook(
        JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'Нарисуй схему' } }, cwd: repo }),
        envAgy,
      );
      expect(imgOut).toEqual({});

      // 4. `prompt_mode: 'chat'` (no background instructions): even `self` gets pure-ASCII QWERTY decoding note
      agyInfo.profile = pAgyChatOnly.id;
      const chatOnlyOut = await evaluateAgyDeliveryHook(
        JSON.stringify({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'Привет мир' } }, cwd: repo }),
        envAgy,
      );
      const chatOnlyPrompt = String(chatOnlyOut.overwrite?.Prompt ?? '');
      expect(chatOnlyPrompt).toContain('QWERTY');
      expect(chatOnlyPrompt).toContain(ruToEnLayout('Привет мир'));
      expect(/[А-Яа-яЁё]/.test(chatOnlyPrompt)).toBe(false);

      // 5. Slash commands are never transformed
      const cmdRes = await api<SubagentCallDeliveryResponse>(srv.url, 'POST', ROUTES.hookSubagentCall, {
        text: '/compact',
        original: '/compact',
        engine: 'antigravity',
      });
      // Without header → untouched
      expect(cmdRes.body.transformed).toBe(false);
      const cmdWithHeader = await fetch(`${srv.url}${ROUTES.hookSubagentCall}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: agyId },
        body: JSON.stringify({ text: '/compact', original: '/compact', engine: 'antigravity' }),
      });
      expect(await cmdWithHeader.json()).toEqual({ transformed: false, text: '/compact' });

      // 6. Claude Code `agentCallOutputAsync` hitting live HTTP `/hook/subagent-call`
      const claudeId = '70000000-0000-4000-8000-000000000001';
      const claudeInfo: SessionInfo = {
        session_id: claudeId,
        task: null,
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
        profile: pClaudeLayout.id,
      };
      srv.app.sessions.register(claudeInfo, repo);

      const envClaude = { QED_SESSION: claudeId, QED_PORT: String(port), QED_CWD: repo };
      const hookRaw = await agentCallOutputAsync(
        JSON.stringify({
          session_id: claudeId,
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { description: 'Аудит', prompt: 'Проверь кэш' },
          tool_use_id: 'toolu_1',
        }),
        envClaude,
      );
      const hookOut = JSON.parse(hookRaw).hookSpecificOutput;
      const claudeFile = /`([^`]+)`/.exec(hookOut.updatedInput.prompt)![1]!;
      const claudeFileBody = fs.readFileSync(claudeFile, 'utf8');
      // Both prompt and QED report rule are layout-switched: zero Cyrillic leaks into file!
      expect(/[А-Яа-яЁё]/.test(claudeFileBody)).toBe(false);
      expect(claudeFileBody).toContain(ruToEnLayout('Проверь кэш'));
      expect(claudeFileBody).toContain(ruToEnLayout('итог работы'));
      expect(srv.app.originals.resolveRawText(claudeId, hookOut.updatedInput.prompt)).toBe('Проверь кэш');

      // SendMessage over live HTTP
      const sendRaw = await agentCallOutputAsync(
        JSON.stringify({
          session_id: claudeId,
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'SendMessage',
          tool_input: { to: 'agent-1', message: 'Посмотри ещё тесты' },
          tool_use_id: 'toolu_2',
        }),
        envClaude,
      );
      const sendOut = JSON.parse(sendRaw).hookSpecificOutput;
      const sendFile = /`([^`]+)`/.exec(sendOut.updatedInput.message)![1]!;
      expect(fs.readFileSync(sendFile, 'utf8')).toBe(ruToEnLayout('Посмотри ещё тесты'));
      expect(srv.app.originals.resolveRawText(claudeId, sendOut.updatedInput.message)).toBe('Посмотри ещё тесты');

      // 7. Read-only live child is skipped (zero orphan files/originals)
      process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
      process.env.QED_FAKE_SLEEP_MS = '30000';
      const roChild = await api<SubagentStartResponse>(srv.url, 'POST', ROUTES.subagents, {
        parent_session: claudeId,
        agent: 'claude',
        mode: 'plan',
        prompt: 'Только чтение',
      });
      expect(roChild.status).toBe(201);
      const roId = roChild.body.session_id;
      const roResp = await fetch(`${srv.url}${ROUTES.hookSubagentCall}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CHAT_SESSION_HEADER]: roId },
        body: JSON.stringify({ text: 'Нельзя писать', original: 'Нельзя писать', engine: 'claude' }),
      });
      expect(await roResp.json()).toEqual({ transformed: false, text: 'Нельзя писать' });
      expect(srv.app.originals.list(roId)).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('projects readable originals in ChatHub (agentItems + SendMessage) and in Antigravity (plaques, send_message, swarm, and AgySubagentReader)', async () => {
    const home = tmpDir('qed-t367-proj-');
    const originals = new MessageOriginals(home);
    const sid = '80000000-0000-4000-8000-000000000001';
    const at = '2026-12-23T21:00:00.000Z';
    const atMs = Date.parse(at);

    const sentTask = fileReferencePrompt('C:\\repo\\.qed\\sessions\\messages\\s1\\msg-task.txt');
    const sentMsg = fileReferencePrompt('C:\\repo\\.qed\\sessions\\messages\\s1\\msg-send.txt');
    const sentSwarm = fileReferencePrompt('C:\\repo\\.qed\\sessions\\messages\\s1\\msg-swarm.txt');
    originals.record(sid, sentTask, 'Проверь состояние кэша\nВторая строка', at);
    originals.record(sid, sentMsg, 'Добавь ещё проверку границ', at);
    originals.record(sid, sentSwarm, 'Общий план работы команды', at);

    // --- 1. ChatHub: built-in Claude Code agentItems + SendMessage hydration ---
    let fakeJournal!: FakeJournal;
    const hub = new ChatHub({
      createJournal: (o) => {
        fakeJournal = new FakeJournal(o);
        return fakeJournal;
      },
      resolveUserItems: (s, items) => originals.resolveItems(s, items),
      resolveOriginalText: (s, raw, iso) => originals.resolveRawText(s, raw, iso),
    });
    hub.open(sid, { cwd: 'C:\\repo', file: 'fake.jsonl', follow: true, pty: true });
    await hub.whenReady(sid);

    // SendMessage without summary: updates BOTH detail AND title
    const sm1: ChatToolItem = {
      kind: 'tool',
      id: 't1',
      at,
      name: 'SendMessage',
      title: toolTitle('SendMessage', { to: 'agent-1', message: sentMsg }, 'C:\\repo'),
      status: 'ok',
      detail: `кому: agent-1\n${sentMsg}`,
    };
    fakeJournal.push(sm1);

    // SendMessage WITH custom summary: updates detail, preserves summary in title
    const sm2: ChatToolItem = {
      kind: 'tool',
      id: 't2',
      at,
      name: 'SendMessage',
      title: 'agent-1: Краткое резюме',
      status: 'ok',
      detail: `кому: agent-1\n${sentMsg}`,
    };
    fakeJournal.push(sm2);

    const snap = hub.snapshot(sid)!;
    const row1 = snap.items.find((i) => i.id === 't1') as ChatToolItem;
    const row2 = snap.items.find((i) => i.id === 't2') as ChatToolItem;
    expect(row1.detail).toBe('кому: agent-1\nДобавь ещё проверку границ');
    expect(row1.title).toBe('agent-1: Добавь ещё проверку границ');
    expect(row2.detail).toBe('кому: agent-1\nДобавь ещё проверку границ');
    expect(row2.title).toBe('agent-1: Краткое резюме');

    // Built-in subagent history (`agentItems`) resolves transformed ChatUserItem & nested SendMessage
    fakeJournal.agentMap.set('agent-1', [
      { kind: 'user', id: 'au-1', at, text: sentTask },
      { kind: 'tool', id: 'at-1', at, name: 'SendMessage', title: sentMsg, status: 'ok', detail: sentMsg },
    ]);
    const agItems = await hub.agentItems(sid, 'agent-1');
    expect(agItems?.items[0]).toMatchObject({ kind: 'user', text: 'Проверь состояние кэша\nВторая строка' });
    expect(agItems?.items[1]).toMatchObject({ kind: 'tool', name: 'SendMessage', detail: 'Добавь ещё проверку границ' });

    // --- 2. Antigravity AgyConversation: plaque description, send_message, swarm ---
    const resolveText = (raw: string, iso?: string) => originals.resolveRawText(sid, raw, iso);
    const conv = new AgyConversation({ cwd: 'C:\\repo', diskAgents: true, resolveText });
    const ops: ChatOp[] = [];
    conv.apply({ s: 1, t: atMs, d: 'c', m: { id: '1', method: 'session/new', params: {} } }, ops);
    conv.apply({ s: 2, t: atMs, d: 'a', m: { id: '1', result: { sessionId: 'conv-1' } } }, ops);
    conv.apply(
      {
        s: 3,
        t: atMs,
        d: 'a',
        m: {
          method: 'session/update',
          params: {
            sessionId: 'conv-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-sub-1',
              name: 'invoke_subagent',
              status: 'in_progress',
              rawInput: { TypeName: 'research', Role: 'Auditor', Prompt: sentTask },
            },
          },
        },
      },
      ops,
    );
    conv.apply(
      {
        s: 4,
        t: atMs,
        d: 'a',
        m: {
          method: 'session/update',
          params: {
            sessionId: 'conv-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-msg-1',
              name: 'send_message',
              status: 'completed',
              rawInput: { Recipient: 'child-1', Message: sentMsg },
            },
          },
        },
      },
      ops,
    );
    conv.apply(
      {
        s: 5,
        t: atMs,
        d: 'a',
        m: {
          method: 'session/update',
          params: {
            sessionId: 'conv-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-swarm-1',
              name: 'swarm',
              status: 'completed',
              rawInput: { action: 'add', name: 'worker', brief: sentSwarm },
            },
          },
        },
      },
      ops,
    );

    const agRow = conv.items().find((i) => i.id === 'call-sub-1');
    expect(agRow).toMatchObject({ kind: 'agent', description: 'Проверь состояние кэша' });
    expect(conv.agents().find((a) => a.id === 'call-sub-1')?.description).toBe('Проверь состояние кэша');
    const msgRow = conv.items().find((i) => i.id === 'call-msg-1') as ChatToolItem;
    expect(msgRow).toMatchObject({ name: 'SendMessage', title: 'child-1: Добавь ещё проверку границ', detail: 'Добавь ещё проверку границ' });
    const swarmRow = conv.items().find((i) => i.id === 'call-swarm-1') as ChatToolItem;
    expect(swarmRow.detail).toContain('Общий план работы команды');

    // --- 3. Antigravity AgySubagentReader: child inbox + transcript user row ---
    const agyData = tmpDir('qed-t367-agydata-');
    const parentSys = path.join(agyData, 'brain', 'conv-1', '.system_generated');
    const childSys = path.join(agyData, 'brain', 'child-1', '.system_generated');
    fs.mkdirSync(path.join(parentSys, 'subagents'), { recursive: true });
    fs.mkdirSync(path.join(parentSys, 'messages'), { recursive: true });
    fs.mkdirSync(path.join(childSys, 'messages'), { recursive: true });
    fs.mkdirSync(path.join(childSys, 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(parentSys, 'subagents', 'child-1.json'),
      JSON.stringify({ conversationId: 'child-1', subagentDescriptor: { typeName: 'research', role: 'Auditor' } }),
    );
    fs.writeFileSync(
      path.join(childSys, 'messages', 'm1.json'),
      JSON.stringify({
        id: 'm1',
        sender: 'conv-1',
        content: sentTask,
        timestamp: at,
        sourceMetadata: { tool: { toolCall: { id: 'call-sub-1' } } },
      }),
    );
    fs.writeFileSync(
      path.join(childSys, 'logs', 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: at,
        content: `<SYSTEM_MESSAGE>[Message] sender=conv-1 content=${sentTask}\n</SYSTEM_MESSAGE>`,
      })}\n`,
    );

    const reader = new AgySubagentReader({ data: agyData, cwd: 'C:\\repo', resolveText });
    const kids = reader.read('conv-1');
    expect(kids).toHaveLength(1);
    expect(kids[0]!.task).toBe('Проверь состояние кэша');
    expect(kids[0]!.items[0]).toMatchObject({ kind: 'user', text: 'Проверь состояние кэша\nВторая строка' });
  });
});
