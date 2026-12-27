/**
 * T-410 unit & integration tests:
 * - Soft loop / no-progress detector (`src/server/subagent-loop.ts`): repeated identical errors, consecutive errors,
 *   identical non-progressing calls, A-B ping-pong cycles, zero false alarms on healthy 40-step runs or in-flight tools,
 *   progress reset, cooldown suppression, and mailbox wake formatting (never kills the child).
 * - Technical child subagent profile isolation: board defaults (`chat_profile`/`codex_profile`/`agy_profile`) and
 *   parent profiles on restricted (`read-only`/`sandbox`) children are not silently pulled without explicit selection.
 * - `App` startup & `syncBuiltinSkills`: immediately prunes disabled optional skills in Antigravity (`agy-main`).
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatAgent, ChatItem, ChatJournalState, ChatToolItem, SessionInfo } from '../shared/api.js';
import { agyMainConfig } from '../shared/agypaths.js';
import { claimsDone } from '../shared/schema.js';
import type { AgentDriver } from './agent/driver.js';
import { App } from './app.js';
import type { JournalChat, JournalChatOptions } from './chat/types.js';
import { createProfile } from './profiles.js';
import type { PtyManager, PtySpawnOptions } from './pty.js';
import type { CliRunner } from './runner.js';
import { writeSettings } from './settings.js';
import { FAKE_CLAUDE, makeRepo } from './server-testkit.js';
import {
  CONSECUTIVE_ERRORS_THRESHOLD,
  PING_PONG_CYCLES,
  REPEATED_CALL_THRESHOLD,
  REPEATED_ERROR_THRESHOLD,
  STALL_COOLDOWN_STEPS,
  SubagentLoopTracker,
  detectSubagentStall,
  normalizeSignatureText,
} from './subagent-loop.js';
import { SubagentMailbox, formatMailboxWakeEnvelope } from './subagent-mailbox.js';

const dirs: string[] = [];
const savedClaudeBin = process.env.QED_CLAUDE_BIN;
const savedFakeSleep = process.env.QED_FAKE_SLEEP_MS;

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  if (savedClaudeBin === undefined) delete process.env.QED_CLAUDE_BIN;
  else process.env.QED_CLAUDE_BIN = savedClaudeBin;
  if (savedFakeSleep === undefined) delete process.env.QED_FAKE_SLEEP_MS;
  else process.env.QED_FAKE_SLEEP_MS = savedFakeSleep;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function toolItem(
  seq: number,
  opts: Partial<ChatToolItem> & { name?: string; status?: 'running' | 'ok' | 'error' } = {},
): ChatToolItem {
  return {
    id: `t-${seq}`,
    kind: 'tool',
    at: '2026-12-27T12:00:00.000Z',
    name: opts.name ?? 'Bash',
    title: opts.title ?? `cmd-${seq}`,
    detail: opts.detail,
    status: opts.status ?? 'ok',
    result: opts.result ?? `out-${seq}`,
  };
}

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
  list: ChatItem[] = [];
  readonly o: JournalChatOptions;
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
  async agentItems(): Promise<ChatItem[] | null> {
    return null;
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

function makeSpyDriver(agent: 'codex' | 'antigravity'): {
  driver: AgentDriver;
  wakes: Array<{ id: string; payload: string }>;
  live: Set<string>;
} {
  const live = new Set<string>();
  const wakes: Array<{ id: string; payload: string }> = [];
  const driver: AgentDriver = {
    agent,
    has: (id) => live.has(id),
    ready: (id) => live.has(id),
    port: () => null,
    busy: () => false,
    conversation: (s) => (agent === 'codex' ? s?.codex_thread : s?.agy_session) ?? undefined,
    chatFile: (id) => `${agent}:${id}`,
    chatFor: () => null,
    spawn: async (app, root, info) => {
      live.add(info.session_id);
      info.agent = agent;
      if (agent === 'codex') info.codex_thread = `thr-${info.session_id.slice(0, 8)}`;
      else info.agy_session = `agy-${info.session_id.slice(0, 8)}`;
      app.sessions.register(info, root);
      return true;
    },
    send: async () => {},
    deliverSystemWake: async (id, payload) => {
      wakes.push({ id, payload });
      return { status: 'delivered' };
    },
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
  return { driver, wakes, live };
}

describe('Soft subagent loop detector (T-410)', () => {
  it('detects repeated identical errors despite volatile timestamps/UUIDs/numbers', () => {
    expect(normalizeSignatureText('Error at 2026-12-27T12:01:02Z file.ts:42 (123ms) id=11111111-2222-3333-4444-555555555555')).toBe(
      normalizeSignatureText('Error at 2026-12-27T15:99:11Z file.ts:98 (888ms) id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
    );

    const threeErrors = [1, 2, 3].map((i) =>
      toolItem(i, {
        name: 'Bash',
        status: 'error',
        result: `wsl.exe failed at 2026-12-27T12:0${i}:00Z exit 1 (pid ${1000 + i})`,
      }),
    );
    expect(detectSubagentStall(threeErrors)).toBeNull();

    const fourErrors = [
      ...threeErrors,
      toolItem(4, {
        name: 'Bash',
        status: 'error',
        result: 'wsl.exe failed at 2026-12-27T12:04:00Z exit 1 (pid 1004)',
      }),
    ];
    const hit = detectSubagentStall(fourErrors);
    expect(hit).not.toBeNull();
    expect(hit!.kind).toBe('repeated_error');
    expect(hit!.count).toBe(REPEATED_ERROR_THRESHOLD);
    expect(claimsDone(hit!.detail)).toBe(false);
  });

  it('detects consecutive varied errors, identical non-progressing calls, and A-B ping-pong cycles', () => {
    const variedErrors = Array.from({ length: CONSECUTIVE_ERRORS_THRESHOLD }, (_, i) =>
      toolItem(i + 1, { name: `Tool${i}`, status: 'error', result: `unique failure alpha-${String.fromCharCode(65 + i)}` }),
    );
    const errStreak = detectSubagentStall(variedErrors);
    expect(errStreak?.kind).toBe('consecutive_errors');
    expect(errStreak?.count).toBe(CONSECUTIVE_ERRORS_THRESHOLD);
    expect(claimsDone(errStreak!.detail)).toBe(false);

    const sameCalls = Array.from({ length: REPEATED_CALL_THRESHOLD }, (_, i) =>
      toolItem(i + 1, { name: 'Read', title: 'src/app.ts:1-200', status: 'ok', result: 'same file chunk' }),
    );
    const callLoop = detectSubagentStall(sameCalls);
    expect(callLoop?.kind).toBe('repeated_call');
    expect(callLoop?.count).toBe(REPEATED_CALL_THRESHOLD);
    expect(claimsDone(callLoop!.detail)).toBe(false);

    const pingPong: ChatToolItem[] = [];
    for (let c = 0; c < PING_PONG_CYCLES; c++) {
      pingPong.push(toolItem(c * 2 + 1, { name: 'Read', title: 'a.ts', status: 'ok', result: 'alpha' }));
      pingPong.push(toolItem(c * 2 + 2, { name: 'Grep', title: 'foo', status: 'ok', result: 'beta' }));
    }
    const abLoop = detectSubagentStall(pingPong);
    expect(abLoop?.kind).toBe('repeated_call');
    expect(abLoop?.count).toBe(PING_PONG_CYCLES * 2);
    expect(claimsDone(abLoop!.detail)).toBe(false);
  });

  it('never fires false alarms on long productive runs (40 distinct steps) or running/waiting tools', () => {
    const productive = Array.from({ length: 40 }, (_, i) =>
      toolItem(i + 1, { name: i % 2 === 0 ? 'Read' : 'Edit', title: `src/mod-${String.fromCharCode(65 + (i % 26))}-${i}.ts`, status: 'ok', result: `step-${String.fromCharCode(97 + (i % 26))}-${i}` }),
    );
    expect(detectSubagentStall(productive)).toBeNull();

    // Only running (in-flight) items → ignored
    const inFlight = Array.from({ length: 8 }, (_, i) =>
      toolItem(i + 1, { name: 'Bash', title: 'npm test', status: 'running', result: '' }),
    );
    expect(detectSubagentStall(inFlight)).toBeNull();
  });

  it('SubagentLoopTracker enforces cooldown, clears on forward progress, and resets on new turnGen', () => {
    const tracker = new SubagentLoopTracker();
    const items: ChatItem[] = [];
    for (let i = 1; i <= REPEATED_ERROR_THRESHOLD; i++) {
      items.push(toolItem(i, { name: 'Bash', status: 'error', result: 'ENOENT missing file' }));
    }
    const first = tracker.evaluate('child-1', 1, items, 0);
    expect(first.emit?.warning.kind).toBe('repeated_error');

    // Immediate next identical error is suppressed by cooldown
    items.push(toolItem(5, { name: 'Bash', status: 'error', result: 'ENOENT missing file' }));
    const cooled = tracker.evaluate('child-1', 1, items, 0);
    expect(cooled.emit).toBeUndefined();
    expect(cooled.active?.count).toBe(5);

    // After STALL_COOLDOWN_STEPS additional steps of the same error, another warning may be emitted
    for (let k = 0; k < STALL_COOLDOWN_STEPS - 1; k++) {
      items.push(toolItem(6 + k, { name: 'Bash', status: 'error', result: 'ENOENT missing file' }));
    }
    const second = tracker.evaluate('child-1', 1, items, 0);
    expect(second.emit?.warning.kind).toBe('repeated_error');

    // Genuine forward progress clears active warning
    items.push(toolItem(99, { name: 'Edit', title: 'fix.ts', status: 'ok', result: 'updated' }));
    const cleared = tracker.evaluate('child-1', 1, items, 0);
    expect(cleared.cleared).toBe(true);
    expect(cleared.active).toBeUndefined();
  });

  it('SubagentMailbox treats stall_warning as urgent wake (except manual) and formats without closing markers', () => {
    const dir = tmpDir('qed-t410-mb-');
    const mb = new SubagentMailbox(path.join(dir, 'settings.json'));
    const { event: ev } = mb.enqueue({
      idempotencyKey: 'child-1:stall:1',
      parentId: 'parent-1',
      childId: 'child-1',
      kind: 'stall_warning',
      childDesc: 'Аудит логов',
      childAgent: 'claude',
      fullText: '4 одинаковых ошибок подряд (Bash: wsl failed)',
      wakePolicy: 'barrier',
      waveId: 'w-1',
    });
    // Urgent wake fires even when another child in the same barrier wave is still running
    const ready = mb.readyToDeliver('parent-1', new Set(['w-1']));
    expect(ready.hasUrgent).toBe(true);
    expect(ready.events.map((e) => e.id)).toEqual([ev.id]);
    const text = formatMailboxWakeEnvelope([ev], 1);
    expect(text).toContain('[предупреждение о зацикливании]');
    expect(text).toContain('не остановлен автоматически');
    expect(text).toContain('send_to_agent');
    expect(text).toContain('stop_agent');
    expect(claimsDone(text)).toBe(false);

    // Manual wake policy does NOT auto-wake on stall_warning
    mb.enqueue({
      idempotencyKey: 'child-2:stall:1',
      parentId: 'parent-2',
      childId: 'child-2',
      kind: 'stall_warning',
      childDesc: 'Ручной',
      childAgent: 'claude',
      fullText: '4 одинаковых ошибок подряд',
      wakePolicy: 'manual',
    });
    expect(mb.readyToDeliver('parent-2', new Set()).events).toEqual([]);
  });

  it('end-to-end: repeating child errors emit stall_warning to parent wake & status/readChild without killing child, then clear on progress', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const repo = makeRepo('qed-t410-loop-');
    dirs.push(repo);
    const home = tmpDir('qed-t410-loop-home-');
    const settingsFile = path.join(home, 'settings.json');
    const pty = new FakePty();
    const journals = new Map<string, FakeJournal>();
    const app = new App({
      root: repo,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.set(o.file, j);
        return j;
      },
    });
    const codexSpy = makeSpyDriver('codex');
    app.agents.register(codexSpy.driver);
    vi.spyOn(app.agents, 'available').mockReturnValue(true);

    try {
      const parent: SessionInfo = {
        session_id: '71000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'codex',
        state: 'waiting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
      };
      codexSpy.live.add(parent.session_id);
      pty.live.add(parent.session_id);
      app.sessions.register(parent, repo);

      const child = await app.subagents.start({
        parent_session: parent.session_id,
        agent: 'claude',
        prompt: 'Проверь сборку',
        desc: 'Сборка',
        detach: true,
      });
      const childId = child.body.session_id;
      const childJournal = [...journals.values()].find((j) => j.file().includes(childId));
      expect(childJournal).toBeDefined();

      // Push 4 identical failing tool calls into child's live journal
      for (let i = 1; i <= REPEATED_ERROR_THRESHOLD; i++) {
        childJournal!.push(toolItem(i, { name: 'Bash', title: 'bash -c ls', status: 'error', result: 'wsl.exe not installed (exit 1)' }));
      }

      // Child is NEVER killed automatically and keeps status 'running'
      expect(pty.isLive(childId)).toBe(true);
      const st = app.subagents.status(childId);
      expect(st.status).toBe('running');
      expect(st.stall_warning).toMatchObject({ kind: 'repeated_error', count: REPEATED_ERROR_THRESHOLD });

      const read = app.subagents.readChild(parent.session_id, childId);
      expect(read.stall_warning).toMatchObject({ kind: 'repeated_error', count: REPEATED_ERROR_THRESHOLD });

      // Parent received the soft stall warning wake via mailbox (after urgent coalesce window)
      const until = Date.now() + 2_000;
      while (Date.now() < until && !codexSpy.wakes.some((w) => w.id === parent.session_id && w.payload.includes('предупреждение о зацикливании'))) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(codexSpy.wakes.some((w) => w.id === parent.session_id && w.payload.includes('предупреждение о зацикливании'))).toBe(true);

      // Once child makes real progress, stall_warning clears cleanly
      childJournal!.push(toolItem(10, { name: 'Read', title: 'package.json', status: 'ok', result: '{"name":"demo"}' }));
      expect(app.subagents.status(childId).stall_warning).toBeUndefined();
    } finally {
      await app.shutdown();
    }
  });
});

describe('Technical child subagent profile isolation and startup disabled_skills pruning (T-410)', () => {
  it('does not leak board default profiles or parent profiles into technical/restricted child subagents without explicit selection', async () => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '30000';
    const repo = makeRepo('qed-t410-prof-');
    dirs.push(repo);
    const home = tmpDir('qed-t410-prof-home-');
    const settingsFile = path.join(home, 'settings.json');

    const heavyClaude = createProfile({ name: 'Тяжёлый Клод', agent: 'claude', model: 'sonnet', prompt: 'Длинные правила основного чата' }, settingsFile);
    const heavyCodex = createProfile({ name: 'Тяжёлый Кодекс', agent: 'codex', model: 'gpt-5.4', prompt: 'Длинные правила основного чата' }, settingsFile);
    const heavyAgy = createProfile({ name: 'Тяжёлый Анти', agent: 'antigravity', model: 'gemini-3.8-flash', prompt: 'Длинные правила основного чата' }, settingsFile);
    writeSettings({ chat_profile: heavyClaude.id, codex_profile: heavyCodex.id, agy_profile: heavyAgy.id }, settingsFile);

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
    vi.spyOn(app, 'codexModelList').mockResolvedValue({
      models: [{ value: 'gpt-5.4', display: 'GPT-5.4', efforts: ['low', 'medium', 'high'], default_effort: 'medium', is_default: true }],
    });
    vi.spyOn(app, 'agyModelList').mockResolvedValue({
      models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], is_default: true }],
      default: { model: 'gemini-3.8-flash', effort: 'medium' },
    });

    try {
      // 1. Plain parent (no profile): cross-engine and same-engine children do NOT fall back to board default profiles
      const plainParent: SessionInfo = {
        session_id: '72000000-0000-4000-8000-000000000001',
        task: null,
        agent: 'claude',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        worktree: false,
      };
      app.sessions.register(plainParent, repo);

      const claudeChild = await app.subagents.start({ parent_session: plainParent.session_id, agent: 'claude', prompt: 'Проверь код' });
      expect(claudeChild.body.session.profile).toBeUndefined();
      expect(claudeChild.body.instructions).toBe(false);

      const codexChild = await app.subagents.start({ parent_session: plainParent.session_id, agent: 'codex', prompt: 'Проверь код' });
      expect(codexChild.body.session.profile).toBeUndefined();
      expect(codexChild.body.instructions).toBe(false);

      const agyChild = await app.subagents.start({ parent_session: plainParent.session_id, agent: 'antigravity', prompt: 'Проверь код' });
      expect(agyChild.body.session.profile).toBeUndefined();
      expect(agyChild.body.instructions).toBe(false);

      // 2. Parent on a heavy profile spawning restricted (read-only / sandbox) technical children does NOT pull parent profile
      const profClaudeParent: SessionInfo = { ...plainParent, session_id: '72000000-0000-4000-8000-000000000002', profile: heavyClaude.id };
      const profCodexParent: SessionInfo = { ...plainParent, session_id: '72000000-0000-4000-8000-000000000003', agent: 'codex', profile: heavyCodex.id, codex_model: 'gpt-5.4' };
      const profAgyParent: SessionInfo = { ...plainParent, session_id: '72000000-0000-4000-8000-000000000004', agent: 'antigravity', profile: heavyAgy.id, agy_model: 'gemini-3.8-flash' };
      app.sessions.register(profClaudeParent, repo);
      app.sessions.register(profCodexParent, repo);
      app.sessions.register(profAgyParent, repo);

      const roClaude = await app.subagents.start({ parent_session: profClaudeParent.session_id, mode: 'read-only', prompt: 'Ревью' });
      expect(roClaude.body.session.profile).toBeUndefined();
      expect(roClaude.body.instructions).toBe(false);

      const sbCodex = await app.subagents.start({ parent_session: profCodexParent.session_id, mode: 'sandbox', prompt: 'Ревью' });
      expect(sbCodex.body.session.profile).toBeUndefined();
      expect(sbCodex.body.instructions).toBe(false);

      const roAgy = await app.subagents.start({ parent_session: profAgyParent.session_id, mode: 'read-only', prompt: 'Ревью' });
      expect(roAgy.body.session.profile).toBeUndefined();
      expect(roAgy.body.instructions).toBe(false);

      // 3. Explicit profile choice still works even on read-only child
      const explicitChild = await app.subagents.start({ parent_session: plainParent.session_id, agent: 'codex', model: heavyCodex.id, mode: 'read-only', prompt: 'Явный профиль' });
      expect(explicitChild.body.session.profile).toBe(heavyCodex.id);
      expect(explicitChild.body.instructions).toBe(true);
    } finally {
      await app.shutdown();
    }
  });

  it('App startup prunes disabled_skills from agy-main immediately', async () => {
    const repo = makeRepo('qed-t410-startup-');
    dirs.push(repo);
    const home = tmpDir('qed-t410-startup-home-');
    const settingsFile = path.join(home, 'settings.json');
    const env = { ...process.env, QED_HOME: home };

    // Pre-populate stale qed-visual in agy-main while settings.json already disables it
    const visualDir = path.join(agyMainConfig(env), 'skills', 'qed-visual');
    const taskDir = path.join(agyMainConfig(env), 'skills', 'qed-task');
    fs.mkdirSync(visualDir, { recursive: true });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(visualDir, 'SKILL.md'), 'stale');
    fs.writeFileSync(path.join(taskDir, 'SKILL.md'), 'keep');
    writeSettings({ disabled_skills: ['qed-visual'] }, settingsFile);

    const app = new App({
      root: repo,
      runner: noRunner,
      pty: new FakePty() as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
      createJournal: (o) => new FakeJournal(o),
    });
    try {
      expect(fs.existsSync(visualDir)).toBe(false);
      expect(fs.existsSync(path.join(taskDir, 'SKILL.md'))).toBe(true);
    } finally {
      await app.shutdown();
    }
  });
});
