import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ChatItem, SessionInfo } from '../../shared/api.js';
import type { HookEvent } from '../../shared/api.js';
import { LARGE_OUTPUT_READ_RULE, SUBAGENT_READONLY_WARNING, SUBAGENT_SANDBOX_RULE } from '../../shared/api.js';
import { formatCodexQuestionReply } from '../../shared/quick-reply.js';
import type { HookOutput } from './hooks.js';
import { LimitSleepGate } from '../sleep.js';
import { CodexLimits } from './limits.js';
import { CODEX_CHAT_UNNAMED } from '../chats.js';
import { CodexChat } from './chat.js';
import { CodexDriver } from './driver.js';
import { RELOAD_SERVER_HOLD_MS, ackFileOf, clearStaleReload, codexSpawnSpec, readHostAck, readSpec, readThreadFile, runCodexHost, waitChildExit } from './host.js';
import { CODEX_READONLY_FEATURE_FLAGS, disabledMcpArgs, readOnlyMcpArgs, hostEnv, qedCodexMcpArgs, threadParams, TUI_ARGS, writeHostSpec } from './launch.js';
import { CodexSessions } from './registry.js';
import { CODEX_REWOUND_DIR, readThreadRolloutPath } from './rolloutcut.js';
import { CodexSession, LIMIT_BACK_NOTE, READY_WAIT_MS, codexSkillRoots, developerItem, failureKind, hostFiles, keptNote, OPENED_NOTE, qedSkillsDir, readHistory, recoverInterruptedRewind, turnInput, type CodexApp, type CodexHostReloadOps, type CodexTurnOutcome } from './session.js';
import { approvalDedupeKey } from './approvals.js';
import type { CodexSandbox } from './policy.js';
import { App, parsePtyMeta } from '../app.js';
import { rewindDrivenSession, type RewindDrivenHost } from '../chat/rewind-service.js';
import type { AdoptedPty, PtyBackend } from '../pty.js';
import { killChild } from '../proc.js';

/** A fake app-server on a WebSocket: answers what the session asks, lets the test push notifications and requests. */
class FakeAppServer {
  readonly wss: WebSocketServer;
  readonly http: http.Server;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly answers: Array<{ id: number | string; result?: unknown; error?: { code?: number; message?: string } }> = [];
  /** optional `layers` returned by `config/read` (T-348) */
  configLayers: unknown[] | null = null;
  /** optional live thread sandbox & approvalPolicy returned by `thread/resume` (T-348) */
  resumeSandbox: Record<string, unknown> | null = null;
  resumeApprovalPolicy: unknown = undefined;
  /** when true, automatically emits `serverRequest/resolved` after receiving client answers (like real codex app-server) */
  autoResolveRequests = false;
  private sock: WebSocket | null = null;
  private turnN = 0;
  port = 0;
  /** thread/resume fails (a thread never written) */
  resumeFails = false;
  /** when true, `turn/start` rejects with `thread not loaded` until `thread/start` or `thread/resume` succeeds on the current socket (КР1) */
  requireLoadedThread = false;
  private loadedOnSocket = false;
  /** thread/revert fails */
  revertFails = false;
  /** when true, `thread/revert` leaves stale turns/items behind (to test ВР1 verification) */
  staleAfterRevert = false;
  /** custom hook invoked inside `thread/revert` before returning/throwing (for КР2 disconnect-after-switch tests) */
  onRevert?: (params: Record<string, unknown>) => void;
  /** custom error for thread/revert (e.g. legacy thread) */
  revertError: string | null = null;
  /** optional path returned by thread/read */
  threadPath = '';
  /** `thread/items/list` fails (legacy thread) */
  itemsListFails = false;
  /** explicit turns list (newest first, like Codex app-server); falls back to `[lastTurn]` */
  turns: Record<string, unknown>[] | null = null;
  /** the newest turn `thread/turns/list` tells, and the items `thread/items/list` gives */
  lastTurn: Record<string, unknown> | null = null;
  turnItems: unknown[] = [];
  /** what `account/rateLimits/read` answers (T-232); null — it fails */
  limits: unknown = null;
  constructor() {
    // the app-server answers `readyz` over plain HTTP on the same port, as Codex's does
    this.http = http.createServer((req, res) => {
      res.statusCode = req.url === '/readyz' ? 200 : 404;
      res.end();
    });
    this.wss = new WebSocketServer({ server: this.http });
    this.wss.on('connection', (ws) => {
      this.sock = ws;
      this.loadedOnSocket = false;
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } };
        if (m.method) {
          this.calls.push({ method: m.method, params: m.params ?? {} });
          if (m.id !== undefined) {
            const custom = this.rpcOverrides.get(m.method);
            if (custom) {
              const out = custom(m.params ?? {});
              if (out === 'hang') return;
              if (out && typeof out === 'object' && 'error' in out) {
                ws.send(JSON.stringify({ id: m.id, error: (out as { error: { code: number; message: string } }).error }));
                return;
              }
              ws.send(JSON.stringify({ id: m.id, result: out }));
              return;
            }
            try {
              ws.send(JSON.stringify({ id: m.id, result: this.result(m.method, m.params ?? {}) }));
            } catch (e) {
              ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message: (e as Error).message } }));
            }
          }
        } else if (m.id !== undefined) {
          this.answers.push(m.error ? { id: m.id, error: m.error } : { id: m.id, result: m.result });
          if (this.autoResolveRequests) {
            ws.send(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 'thr-1', requestId: m.id } }));
          }
        }
      });
    });
  }
  async ready(): Promise<void> {
    await new Promise<void>((r) => this.http.listen(0, '127.0.0.1', () => r()));
    this.port = (this.http.address() as { port: number }).port;
  }
  mcp: unknown = { data: [], nextCursor: null };
  configRead: unknown = { config: { mcp_servers: {}, features: { apps: false, plugins: false, remote_plugin: false } } };
  readonly rpcOverrides = new Map<string, (params: Record<string, unknown>) => unknown>();
  private result(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'initialize':
        return { userAgent: 'fake' };
      case 'thread/start':
        this.loadedOnSocket = true;
        return { thread: { id: 'thr-1' } };
      case 'thread/resume':
        if (this.resumeFails) throw new Error('no rollout found');
        this.loadedOnSocket = true;
        return {
          thread: { id: String(params.threadId) },
          ...(this.resumeSandbox ? { sandbox: this.resumeSandbox } : {}),
          ...(this.resumeApprovalPolicy !== undefined ? { approvalPolicy: this.resumeApprovalPolicy } : {}),
        };
      case 'config/read':
        return this.configLayers !== null ? { config: {}, origins: {}, layers: this.configLayers } : this.configRead;
      case 'turn/start':
        if (this.requireLoadedThread && !this.loadedOnSocket) throw new Error('thread not loaded');
        return { turn: { id: `turn-${++this.turnN}`, status: 'inProgress' } };
      case 'turn/steer':
        if (this.requireLoadedThread && !this.loadedOnSocket) throw new Error('thread not loaded');
        return { turnId: params.expectedTurnId };
      case 'thread/read':
        return { thread: { id: String(params.threadId), ...(this.threadPath ? { path: this.threadPath } : {}) } };
      case 'thread/revert': {
        this.onRevert?.(params);
        if (this.revertError) throw new Error(this.revertError);
        if (this.revertFails) throw new Error('revert failed');
        const beforeTurnId = typeof params.beforeTurnId === 'string' ? params.beforeTurnId : '';
        if (!this.staleAfterRevert && beforeTurnId && this.turns) {
          // `this.turns` is newest-first; drop `beforeTurnId` and all newer turns (earlier indices).
          const idx = this.turns.findIndex((t) => t.id === beforeTurnId);
          if (idx >= 0) {
            const dropped = new Set(this.turns.slice(0, idx + 1).map((t) => String(t.id)));
            this.turns = this.turns.slice(idx + 1);
            this.turnItems = this.turnItems.filter((e) => !dropped.has(String((e as { turnId?: unknown }).turnId ?? '')));
          }
        }
        return { thread: { id: params.threadId } };
      }
      case 'mcpServerStatus/list':
        return this.mcp;
      case 'skills/list':
        return { data: [{ cwd: 'x', skills: [{ name: 'qed-task', path: 'C:/skills/qed-task/SKILL.md', enabled: true, description: 'старт задачи' }] }] };
      case 'thread/turns/list':
        return { data: this.turns ? this.turns : this.lastTurn ? [this.lastTurn] : [], nextCursor: null };
      case 'thread/items/list':
        if (this.itemsListFails) throw new Error('method not supported');
        return { data: this.turnItems, nextCursor: null };
      case 'account/rateLimits/read':
        if (!this.limits) throw new Error('OpenAI недоступен');
        return this.limits;
      default:
        return {};
    }
  }
  note(method: string, params: unknown): void {
    this.sock?.send(JSON.stringify({ method, params }));
  }
  request(id: number, method: string, params: unknown): void {
    this.sock?.send(JSON.stringify({ id, method, params }));
  }
  of(method: string) {
    return this.calls.filter((c) => c.method === method);
  }
  /** the connection breaks (the app-server keeps running) */
  drop(): void {
    this.sock?.terminate();
  }
  close(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    return new Promise((r) => this.wss.close(() => this.http.close(() => r())));
  }
}

const waitFor = async (fn: () => boolean, ms = 3000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return fn();
};

interface FakeChat {
  items: ChatItem[];
  notes: string[];
  final: string;
  thread: string | null;
  /** rows of `putItem` that went (`dropItem`), and whether back into the field */
  dropped?: Array<{ id: string; back: boolean }>;
}

function fakeChat(state: FakeChat) {
  return {
    notify: (m: string) => state.notes.push(m),
    setThread: async (t: string) => {
      state.thread = t;
    },
    finalText: () => state.final,
    turnOf: (id: string) => (id === 'u-1' ? 'turn-1' : undefined),
    putItem: (item: ChatItem) => {
      state.items = state.items.filter((i) => i.id !== item.id).concat(item);
    },
    dropItem: (id: string, back = false) => {
      state.items = state.items.filter((i) => i.id !== id);
      (state.dropped ??= []).push({ id, back });
    },
    noteNow: (item: ChatItem) => {
      state.items = state.items.filter((i) => i.id !== item.id).concat(item);
    },
    agents: () => [],
  };
}

describe('turn input', () => {
  const skills = new Map([['qed-task', 'C:/s/qed-task/SKILL.md']]);
  it('a skill Codex knows, typed as /name or $name, goes as a skill with its text', () => {
    expect(turnInput('/qed-task T-229', [], skills)).toEqual([
      { type: 'skill', name: 'qed-task', path: 'C:/s/qed-task/SKILL.md' },
      { type: 'text', text: '$qed-task T-229', text_elements: [] },
    ]);
    expect(turnInput('$qed-task T-1', [], skills)[0]).toMatchObject({ type: 'skill', name: 'qed-task' });
  });
  it('T-296: qedSkillsDir exposes shipped qed-visual with its templates and turnInput dispatches /qed-visual and $qed-visual', () => {
    const skillPath = path.join(qedSkillsDir(), 'qed-visual', 'SKILL.md');
    expect(fs.existsSync(skillPath)).toBe(true);
    const md = fs.readFileSync(skillPath, 'utf8');
    expect(md).toMatch(/^name:\s*qed-visual$/m);
    expect(md).toMatch(/^description:\s*.+$/m);
    for (const tpl of ['conveyor.html', 'tour.html', 'project-map.html']) {
      expect(fs.existsSync(path.join(qedSkillsDir(), 'qed-visual', 'templates', tpl))).toBe(true);
    }
    const visualSkills = new Map([['qed-visual', skillPath]]);
    expect(turnInput('/qed-visual карта проекта', [], visualSkills)).toEqual([
      { type: 'skill', name: 'qed-visual', path: skillPath },
      { type: 'text', text: '$qed-visual карта проекта', text_elements: [] },
    ]);
    expect(turnInput('$qed-visual живой конвейер', [], visualSkills)[0]).toEqual({
      type: 'skill',
      name: 'qed-visual',
      path: skillPath,
    });
  });
  it('T-351: codexSkillRoots exposes raw skills/ when none disabled, stages only enabled skills without deleting skills/, and CodexSession sends filtered extraRoots', async () => {
    expect(codexSkillRoots([])).toEqual([qedSkillsDir()]);
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-skills-'));
    try {
      const roots = codexSkillRoots(['qed-visual', 'qed-later'], { stageDir });
      expect(roots).toEqual([stageDir]);
      expect(fs.existsSync(path.join(stageDir, 'qed-visual'))).toBe(false);
      expect(fs.existsSync(path.join(stageDir, 'qed-later'))).toBe(false);
      for (const core of ['qed-task', 'qed-done', 'qed-review', 'qed-release']) {
        expect(fs.existsSync(path.join(stageDir, core, 'SKILL.md')), core).toBe(true);
      }
      expect(fs.existsSync(path.join(stageDir, 'qed-notify', 'SKILL.md'))).toBe(true);
      // Original files in package skills/ are untouched
      expect(fs.existsSync(path.join(qedSkillsDir(), 'qed-visual', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(qedSkillsDir(), 'qed-visual', 'templates', 'conveyor.html'))).toBe(true);

      // Re-enabling qed-later restores it in staged dir; re-enabling all returns raw skills/
      codexSkillRoots(['qed-visual'], { stageDir });
      expect(fs.existsSync(path.join(stageDir, 'qed-later', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(stageDir, 'qed-visual'))).toBe(false);
      expect(codexSkillRoots([], { stageDir })).toEqual([qedSkillsDir()]);

      // CodexSession.connect() passes app.skillRoots() to skills/extraRoots/set
      const srv = new FakeAppServer();
      await srv.ready();
      const s = new CodexSession(
        {
          log: () => undefined,
          version: 'test',
          info: () => ({ session_id: 's1', task: null, state: 'starting', started: '', updated: '', cwd: 'C:/repo', cols: 80, rows: 24, worktree: false, agent: 'codex' }),
          changed: () => undefined,
          hookEnv: () => ({}),
          live: () => true,
          markIdle: () => undefined,
          runHook: async () => ({ context: '', block: null }),
          threadParams: (i) => ({ cwd: i.cwd }),
          skillRoots: () => [stageDir],
        },
        's1',
        srv.port,
      );
      try {
        await s.connect();
        expect(srv.of('skills/extraRoots/set')).toEqual([{ method: 'skills/extraRoots/set', params: { extraRoots: [stageDir] } }]);
      } finally {
        s.close();
        await srv.close();
      }

      // T-410: live child subagents skip skills/extraRoots/set so main-chat QED workflow skills do not inflate child context
      const childSrv = new FakeAppServer();
      await childSrv.ready();
      const childSession = new CodexSession(
        {
          log: () => undefined,
          version: 'test',
          info: () => ({ session_id: 'sub-1', task: null, parent_session: 's1', subagent_depth: 1, state: 'starting', started: '', updated: '', cwd: 'C:/repo', cols: 80, rows: 24, worktree: false, agent: 'codex' }),
          changed: () => undefined,
          hookEnv: () => ({}),
          live: () => true,
          markIdle: () => undefined,
          runHook: async () => ({ context: '', block: null }),
          threadParams: (i) => ({ cwd: i.cwd }),
          skillRoots: () => [stageDir],
        },
        'sub-1',
        childSrv.port,
      );
      try {
        await childSession.connect();
        expect(childSrv.of('skills/extraRoots/set')).toEqual([]);
      } finally {
        childSession.close();
        await childSrv.close();
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  });
  it('an unknown /command and plain text go as text; pictures as local images', () => {
    expect(turnInput('/foo bar', [], skills)).toEqual([{ type: 'text', text: '/foo bar', text_elements: [] }]);
    expect(turnInput('привет', ['C:/t/1.png'], skills)).toEqual([
      { type: 'text', text: 'привет', text_elements: [] },
      { type: 'localImage', path: 'C:/t/1.png' },
    ]);
    expect(turnInput('', ['C:/t/1.png'], skills)).toEqual([{ type: 'localImage', path: 'C:/t/1.png' }]);
  });
});

describe('failure kinds and developer items', () => {
  it('the limit of the plan is rate_limit, as Claude Code names it', () => {
    expect(failureKind({ message: 'x', codexErrorInfo: 'usageLimitExceeded' })).toBe('rate_limit');
    expect(failureKind({ message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } })).toBe('unknown');
    expect(failureKind(null)).toBe('unknown');
  });
  it('a developer message of the thread', () => {
    expect(developerItem('QED: x')).toEqual({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: x' }] });
  });
});

describe('a session on Codex over a fake app-server', () => {
  let srv: FakeAppServer;
  let info: SessionInfo;
  let hooks: Array<{ event: HookEvent; payload: Record<string, unknown> }>;
  let hookOut: Partial<Record<HookEvent, HookOutput>>;
  let changed: number;
  let idle: string[];
  const id = 'aaaaaaaa-0000-4000-8000-000000000001';

  beforeEach(async () => {
    srv = new FakeAppServer();
    await srv.ready();
    info = { session_id: id, task: 'T-229', state: 'starting', started: '', updated: '', cwd: 'C:/repo', cols: 80, rows: 24, worktree: false, agent: 'codex', codex_model: 'gpt-x', codex_effort: 'low' };
    hooks = [];
    hookOut = {};
    changed = 0;
    idle = [];
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(hostFiles(id).thread, { force: true });
  });

  const app = (): CodexApp => ({
    log: () => undefined,
    version: 'test',
    info: () => info,
    changed: () => {
      changed++;
    },
    hookEnv: () => ({}),
    live: () => true,
    markIdle: (x) => idle.push(x),
    runHook: async (event, payload) => {
      hooks.push({ event, payload });
      return hookOut[event] ?? { context: '', block: null };
    },
    threadParams: (i) => ({ cwd: i.cwd, ...(i.codex_model ? { model: i.codex_model } : {}) }),
  });

  async function started(prompt?: string): Promise<{ s: CodexSession; chat: FakeChat }> {
    const s = new CodexSession(app(), id, srv.port);
    const chat: FakeChat = { items: [], notes: [], final: '', thread: null };
    s.bindChat(fakeChat(chat) as never);
    await s.connect();
    hookOut['session-start'] = { context: 'QED: карточка задачи', block: null };
    await s.begin({ cwd: 'C:/repo', model: 'gpt-x', config: { project_doc_fallback_filenames: ['CLAUDE.md'] } }, { prompt });
    return { s, chat };
  }

  it('begin: a workspace-limited thread, named to the host, SessionStart as an invisible developer message', async () => {
    const { s, chat } = await started();
    const start = srv.of('thread/start')[0].params;
    expect(start).toMatchObject({ cwd: 'C:/repo', approvalPolicy: 'on-request', sandbox: 'workspace-write', model: 'gpt-x', config: { project_doc_fallback_filenames: ['CLAUDE.md'] } });
    expect(JSON.parse(fs.readFileSync(hostFiles(id).thread, 'utf8'))).toEqual({ thread: 'thr-1' });
    expect(info.codex_thread).toBe('thr-1');
    expect(chat.thread).toBe('thr-1');
    expect(hooks[0]).toMatchObject({ event: 'session-start', payload: { session_id: id, cwd: 'C:/repo', hook_event_name: 'SessionStart', source: 'startup' } });
    expect(srv.of('thread/inject_items')[0].params).toEqual({ threadId: 'thr-1', items: [developerItem('QED: карточка задачи')] });
    // no first message: the chat waits for the person
    expect(idle).toEqual([id]);
    s.close();
  });

  it('reserves a native name only for new chats and displays a manual rename', async () => {
    info.task = null;
    const { s } = await started();
    try {
      expect(srv.of('thread/name/set')).toEqual([{ method: 'thread/name/set', params: { threadId: 'thr-1', name: CODEX_CHAT_UNNAMED } }]);
      srv.note('thread/name/updated', { threadId: 'thr-1', threadName: CODEX_CHAT_UNNAMED });
      srv.note('thread/name/updated', { threadId: 'thr-1', threadName: 'Заголовок вручную' });
      expect(await waitFor(() => info.chat_title === 'Заголовок вручную')).toBe(true);
      await s.begin({ cwd: info.cwd }, { thread: 'thr-1' });
      expect(srv.of('thread/name/set')).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  it('the terminal is named a new thread only once it is on Codex disk: after the context; a hook with nothing — the opening line', async () => {
    let fileAtHook: boolean | null = null;
    const base = app();
    const seen = new CodexSession(
      {
        ...base,
        runHook: async (event, payload) => {
          fileAtHook = fs.existsSync(hostFiles(id).thread);
          return base.runHook(event, payload);
        },
      },
      id,
      srv.port,
    );
    seen.bindChat(fakeChat({ items: [], notes: [], final: '', thread: null }) as never);
    await seen.connect();
    fs.rmSync(hostFiles(id).thread, { force: true });
    await seen.begin({ cwd: 'C:/repo' }, {});
    expect(fileAtHook).toBe(false);
    expect(srv.of('thread/inject_items').at(-1)?.params.items).toEqual([developerItem(OPENED_NOTE)]);
    expect(JSON.parse(fs.readFileSync(hostFiles(id).thread, 'utf8'))).toEqual({ thread: 'thr-1' });
    // a conversation gone on with is on the disk already: nothing more is put in it
    const n = srv.of('thread/inject_items').length;
    await seen.begin({ cwd: 'C:/repo' }, { thread: 'thr-old' });
    expect(srv.of('thread/inject_items')).toHaveLength(n);
    seen.close();
  });

  it('the first message: the prompt hook, its context, then a turn with the session model and level as a skill', async () => {
    hookOut['user-prompt-submit'] = { context: 'QED: связи найдены', block: null };
    const { s } = await started('/qed-task T-229');
    expect(hooks.map((h) => h.event)).toEqual(['session-start', 'user-prompt-submit']);
    expect(hooks[1].payload.prompt).toBe('/qed-task T-229');
    const turn = srv.of('turn/start')[0].params;
    expect(turn).toMatchObject({ threadId: 'thr-1', approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', networkAccess: false }, model: 'gpt-x', effort: 'low' });
    expect(turn.input).toEqual([
      { type: 'skill', name: 'qed-task', path: 'C:/skills/qed-task/SKILL.md' },
      { type: 'text', text: '$qed-task T-229', text_elements: [] },
    ]);
    // the context came before the turn
    const order = srv.calls.map((c) => c.method).filter((m) => m === 'thread/inject_items' || m === 'turn/start');
    expect(order).toEqual(['thread/inject_items', 'thread/inject_items', 'turn/start']);
    expect(idle).toEqual([]);
    s.close();
  });

  it('a message while a turn runs goes into it (turn/steer); Esc interrupts that turn', async () => {
    const { s } = await started();
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-9', status: 'inProgress' } });
    await waitFor(() => s.isWorking());
    await s.send('и ещё вот это', []);
    expect(srv.of('turn/steer')[0].params).toMatchObject({ threadId: 'thr-1', expectedTurnId: 'turn-9' });
    expect(srv.of('turn/start')).toHaveLength(0);
    await s.interrupt();
    expect(srv.of('turn/interrupt')[0].params).toEqual({ threadId: 'thr-1', turnId: 'turn-9' });
    s.close();
  });

  it('T-390: turn/steer confirms acceptance on RPC success, falls back only on confirmed turn-end RPC error (never on lost reply), and guards late turnEnded', async () => {
    const outcomes: Array<{ status: string; answer: string }> = [];
    const terminalInputs: string[] = [];
    const s = new CodexSession(
      {
        ...app(),
        onTurnEnded: (_id, outcome) => outcomes.push({ status: outcome.status, answer: outcome.answer }),
        onTerminalUserInput: (sid) => terminalInputs.push(sid),
      },
      id,
      srv.port,
    );
    const chat: FakeChat = { items: [], notes: [], final: '', thread: null };
    s.bindChat(fakeChat(chat) as never);
    await s.connect();
    await s.begin({ cwd: 'C:/repo', model: 'gpt-x' }, {});
    try {
      // 1) Successful turn/steer invokes onAccepted right after RPC result (without waiting for turn/completed)
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-a', status: 'inProgress' } });
      await waitFor(() => s.isWorking());
      let accepted = 0;
      await s.send('уточнение в ходе', [], { onAccepted: () => accepted++ });
      expect(accepted).toBe(1);
      expect(srv.of('turn/steer')).toHaveLength(1);
      expect(srv.of('turn/start')).toHaveLength(0);

      // 2) Confirmed turn-end RPC error from turn/steer falls back cleanly to turn/start and fires onAccepted
      srv.rpcOverrides.set('turn/steer', () => ({ error: { code: -32600, message: 'no active turn to steer' } }));
      await s.send('после конца хода', [], { onAccepted: () => accepted++ });
      expect(accepted).toBe(2);
      expect(srv.of('turn/start')).toHaveLength(1);
      // Late turn/completed from superseded turn-a must NOT fire onTurnEnded while turn-1 is active
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-a', status: 'completed', error: null } });
      await new Promise((r) => setTimeout(r, 40));
      expect(outcomes).toHaveLength(0);
      expect(s.isWorking()).toBe(true);

      // 3) Lost reply (socket disconnect while turn/steer is in flight) rejects without falling back to turn/start or calling onAccepted
      srv.rpcOverrides.set('turn/steer', () => {
        s.rpc?.close();
        return 'hang';
      });
      const startsBefore = srv.of('turn/start').length;
      const acceptedBefore = accepted;
      await expect(s.send('потеря ответа', [], { onAccepted: () => accepted++ })).rejects.toThrow();
      expect(accepted).toBe(acceptedBefore);
      expect(srv.of('turn/start')).toHaveLength(startsBefore);
      expect(terminalInputs).toEqual([]);
    } finally {
      srv.rpcOverrides.delete('turn/steer');
      s.close();
    }
  });

  it('request_user_input_async stays non-blocking and sends native quick reply via turn/steer with clean hook prompt and echo (T-353)', async () => {
    const s = new CodexSession(app(), id, srv.port);
    const chat = new CodexChat({ file: 'codex:t353-async', cwd: 'C:/repo', onOps: () => undefined, source: s.source, thread: null });
    s.bindChat(chat);
    await chat.start();
    await s.connect();
    await s.begin({ cwd: 'C:/repo', model: 'gpt-x' }, {});
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-async', status: 'inProgress' } });
    await waitFor(() => s.isWorking());
    info.state = 'running';
    srv.note('item/started', {
      threadId: 'thr-1',
      turnId: 'turn-async',
      item: {
        type: 'agentMessage',
        id: 'msg-async-1',
        delivery: 'async',
        phase: 'commentary',
        text: 'Нужен быстрый выбор. Продолжить?\n\n- Да, продолжить\n- Подождать',
        questions: [{ title: 'Продолжить?', options: ['Да, продолжить', 'Подождать'] }],
      },
    });
    expect(await waitFor(() => chat.items().some((i) => i.id === 'msg-async-1'))).toBe(true);
    // Async question does NOT switch session to needs_input or block turn execution
    expect(info.state).toBe('running');
    expect(s.isWorking()).toBe(true);
    const qItem = chat.items().find((i) => i.id === 'msg-async-1');
    expect(qItem).toMatchObject({
      kind: 'text',
      text: 'Нужен быстрый выбор. Продолжить?',
      questions: [{ index: 0, title: 'Продолжить?', options: ['Да, продолжить', 'Подождать'], inlineTitle: true }],
    });

    const wire = formatCodexQuestionReply([
      { itemId: 'msg-async-1', index: 0, question: 'Продолжить?', answer: 'Да, продолжить' },
    ]);
    await s.send(wire, []);
    // Native XML goes intact into turn/steer while user-prompt-submit hook receives clean human answer
    expect(srv.of('turn/steer')).toHaveLength(1);
    expect(srv.of('turn/steer')[0].params).toMatchObject({
      threadId: 'thr-1',
      expectedTurnId: 'turn-async',
      input: [{ type: 'text', text: wire, text_elements: [] }],
    });
    const promptHook = hooks.filter((h) => h.event === 'user-prompt-submit').at(-1);
    expect(promptHook?.payload.prompt).toBe('Да, продолжить');

    // Echoed userMessage item renders clean answer with structured questionReplies
    srv.note('item/completed', {
      threadId: 'thr-1',
      turnId: 'turn-async',
      item: { type: 'userMessage', id: 'u-async-1', content: [{ type: 'text', text: wire }] },
    });
    expect(await waitFor(() => chat.items().some((i) => i.id === 'u-async-1'))).toBe(true);
    expect(chat.items().find((i) => i.id === 'u-async-1')).toMatchObject({
      kind: 'user',
      text: 'Да, продолжить',
      questionReplies: [{ itemId: 'msg-async-1', index: 0, question: 'Продолжить?', answer: 'Да, продолжить' }],
    });
    chat.stop();
    s.close();
  });

  it('quick reply held during Codex limit sleep renders clean queued text and questionReplies (T-353)', async () => {
    const appWithSleep: CodexApp = {
      ...app(),
      sleepHold: () => ({ drop: () => undefined }),
    };
    const s = new CodexSession(appWithSleep, id, srv.port);
    const chat: FakeChat = { items: [], notes: [], final: '', thread: null };
    s.bindChat(fakeChat(chat) as never);
    await s.connect();
    await s.begin({ cwd: 'C:/repo', model: 'gpt-x' }, {});
    const wire = formatCodexQuestionReply([
      { itemId: 'msg-async-2', index: 0, question: 'Запустить тесты?', answer: 'Да' },
    ]);
    await s.send(wire, []);
    expect(srv.of('turn/start')).toHaveLength(0);
    const held = chat.items.find((i) => i.kind === 'user' && i.queued);
    expect(held).toMatchObject({
      kind: 'user',
      text: 'Да',
      queued: true,
      questionReplies: [{ itemId: 'msg-async-2', index: 0, question: 'Запустить тесты?', answer: 'Да' }],
    });
    s.close();
  });

  it('a turn ended: the Stop hook gets the last answer; a block goes on in a turn without input, never twice', async () => {
    const { s, chat } = await started();
    chat.final = 'Готово, всё сделал.';
    hookOut.stop = { context: '', block: 'QED: задача ещё открыта — записи решения нет.' };
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-5' } });
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-5', status: 'completed', error: null } });
    await waitFor(() => srv.of('turn/start').length === 1);
    const stop = hooks.find((h) => h.event === 'stop');
    expect(stop?.payload).toMatchObject({ last_assistant_message: 'Готово, всё сделал.', stop_hook_active: false, background_tasks: [] });
    expect(srv.of('thread/inject_items').at(-1)?.params.items).toEqual([developerItem('QED: задача ещё открыта — записи решения нет.')]);
    expect(srv.of('turn/start')[0].params.input).toEqual([]);
    // the going-on turn ends: its Stop is told stop_hook_active and blocks no more
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } });
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } });
    await waitFor(() => hooks.filter((h) => h.event === 'stop').length === 2);
    expect(hooks.filter((h) => h.event === 'stop')[1].payload.stop_hook_active).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.of('turn/start')).toHaveLength(1);
    s.close();
  });

  it('agents v2 (live 23.11): the lead’s turn ends while its agent works — the Stop lists it; its end tells the Stop again, empty', async () => {
    const base = app();
    const s = new CodexSession(
      {
        ...base,
        // what `qed hook stop` makes of it (context/hook.ts stopState): work in the background — wait, none — the person
        runHook: async (event, payload) => {
          if (event === 'stop') info.state = Array.isArray(payload.background_tasks) && payload.background_tasks.length ? 'background' : 'waiting';
          return base.runHook(event, payload);
        },
      },
      id,
      srv.port,
    );
    const chat = new CodexChat({ file: 'codex:x', cwd: 'C:/repo', onOps: () => undefined, source: s.source, thread: null });
    s.bindChat(chat);
    await chat.start();
    await s.connect();
    await s.begin({ cwd: 'C:/repo' }, {});
    await chat.readNow();
    const activity = (kind: string, itemId: string) => ({ threadId: 'thr-1', turnId: 'turn-7', item: { type: 'subAgentActivity', id: itemId, kind, agentThreadId: 'ag-1', agentPath: '/root/bg_55', startedAtMs: Date.now(), completedAtMs: Date.now() } });
    try {
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-7', status: 'inProgress' } });
      srv.note('item/completed', activity('started', 'call_1'));
      srv.note('turn/started', { threadId: 'ag-1', turn: { id: 'turn-a', status: 'inProgress' } });
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-7', status: 'completed', error: null } });
      expect(await waitFor(() => hooks.some((h) => h.event === 'stop'))).toBe(true);
      expect(hooks.find((h) => h.event === 'stop')!.payload.background_tasks).toEqual([{ id: 'ag-1', type: 'subagent', status: 'running', description: 'bg_55' }]);
      expect(info.state).toBe('background');
      // the agent ends: after a pause for a turn of Codex's own, the Stop again — nothing left, the person is called
      srv.note('item/completed', activity('completed', 'subagent-completed-turn-a'));
      srv.note('turn/completed', { threadId: 'ag-1', turn: { id: 'turn-a', status: 'completed', error: null } });
      expect(await waitFor(() => hooks.filter((h) => h.event === 'stop').length === 2, 8000)).toBe(true);
      expect(hooks.filter((h) => h.event === 'stop')[1].payload).toMatchObject({ stop_hook_active: true, background_tasks: [] });
      expect(info.state).toBe('waiting');
    } finally {
      s.close();
    }
  });

  it('a failed turn: StopFailure with the kind of the error', async () => {
    const { s } = await started();
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-3', status: 'failed', error: { message: 'limit', codexErrorInfo: 'usageLimitExceeded' } } });
    await waitFor(() => hooks.some((h) => h.event === 'stop-failure'));
    expect(hooks.find((h) => h.event === 'stop-failure')?.payload).toMatchObject({ error: 'rate_limit' });
    s.close();
  });

  it('a message typed in Codex terminal: its prompt hook runs after the fact; our own messages do not run it twice', async () => {
    const { s } = await started();
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-7' } });
    srv.note('item/started', { threadId: 'thr-1', turnId: 'turn-7', item: { type: 'userMessage', id: 'u-7', clientId: null, content: [{ type: 'text', text: 'из терминала' }] } });
    await waitFor(() => hooks.some((h) => h.event === 'user-prompt-submit'));
    expect(hooks.filter((h) => h.event === 'user-prompt-submit').map((h) => h.payload.prompt)).toEqual(['из терминала']);
    s.close();
  });

  it('a question of the model waits in the chat; the board answer goes back by question ids', async () => {
    const { s, chat } = await started();
    srv.request(77, 'item/tool/requestUserInput', {
      threadId: 'thr-1',
      turnId: 't',
      itemId: 'q-1',
      questions: [{ id: 'color', header: 'Цвет', question: 'Какой цвет?', isOther: false, isSecret: false, options: [{ label: 'Синий', description: '' }] }],
      isBlocking: true,
    });
    await waitFor(() => chat.items.some((i) => i.kind === 'question'));
    const q = chat.items.find((i) => i.kind === 'question');
    expect(q).toMatchObject({ kind: 'question', questions: [{ question: 'Какой цвет?', header: 'Цвет', options: [{ label: 'Синий' }] }] });
    expect(info.state).toBe('waiting');
    expect(info.last_ask).toBe('Какой цвет?');
    const ask = (q as { ask?: string }).ask ?? '';
    expect(s.answer(ask, { 'Какой цвет?': 'Синий' })).toBe(true);
    await waitFor(() => srv.answers.length === 1);
    expect(srv.answers[0]).toEqual({ id: 77, result: { answers: { color: { answers: ['Синий'] } } } });
    expect(s.answer(ask, {})).toBe(false);
    s.close();
  });

  it('keeps the original sandbox after a broken socket even if future sessions now have full access', async () => {
    const host = app();
    const s = new CodexSession(host, id, srv.port);
    try {
      await s.connect();
      await s.begin({ cwd: info.cwd, sandbox: 'workspace-write' }, {});
      host.threadParams = i => ({ cwd: i.cwd, sandbox: 'danger-full-access' });
      srv.drop();
      await vi.waitFor(() => expect(srv.of('thread/turns/list').length).toBeGreaterThan(0), { timeout: 8000 });
      expect(srv.of('thread/resume').at(-1)?.params).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
      await s.send('проверь', []);
      expect(srv.of('turn/start').at(-1)?.params).toMatchObject({ sandboxPolicy: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' });
    } finally { s.close(); }
  }, 15_000);

  it('refuses to send any read-only turn when an MCP is active, unconfirmed, discrepant, missing method, failing, or incomplete; passes only when proven disabled (T-349)', async () => {
    const s = new CodexSession(app(), id, srv.port);
    try {
      await s.connect();
      await s.begin({ cwd: info.cwd, sandbox: 'read-only' }, {});

      // Active server with tools, malformed status, null status -> blocked
      for (const v of [{ data: [{ name: 'demo', tools: { write: {} } }] }, {}, null]) {
        srv.mcp = v;
        await expect(s.send('проверь', [])).rejects.toThrow(/MCP/);
      }
      // Built-in codex_apps or active feature flag -> blocked
      srv.mcp = { data: [] };
      srv.configRead = { config: { mcp_servers: {}, features: { apps: true, plugins: false } } };
      await expect(s.send('проверь apps', [])).rejects.toThrow(/apps/);
      srv.configRead = { config: { mcp_servers: {}, features: { apps: false, plugins: true } } };
      await expect(s.send('проверь plugins', [])).rejects.toThrow(/plugins/);

      // List discrepancy: empty status list while config/read has an enabled server -> blocked
      srv.configRead = { config: { mcp_servers: { demo: { command: 'node', enabled: true } }, features: { apps: false, plugins: false } } };
      await expect(s.send('проверь расхождение', [])).rejects.toThrow(/расхождение/);

      // Empty tools: {} WITHOUT runtimeStatus === 'disabled' (e.g. null, failed, lazy) -> NEVER proof, blocked!
      srv.configRead = { config: { mcp_servers: { demo: { command: 'node', enabled: false } }, features: { apps: false, plugins: false } } };
      srv.mcp = { data: [{ name: 'demo', runtimeStatus: null, tools: {}, resources: [], resourceTemplates: [], pluginId: null, toolsError: null }], nextCursor: null };
      await expect(s.send('проверь без runtimeStatus', [])).rejects.toThrow(/runtimeStatus="disabled"/);
      srv.mcp = { data: [{ name: 'demo', runtimeStatus: 'failed', tools: {}, toolsError: 'startup failed' }], nextCursor: null };
      await expect(s.send('проверь failed', [])).rejects.toThrow(/активен или не отключён/);

      // Server in mcpServerStatus/list absent from configDisabled (e.g. runtime plugin/codex_apps) -> blocked
      srv.mcp = { data: [{ name: 'codex_apps', runtimeStatus: 'disabled', tools: {}, resources: [], resourceTemplates: [], pluginId: null, toolsError: null }], nextCursor: null };
      await expect(s.send('проверь неизвестный', [])).rejects.toThrow(/расхождение/);

      // Method missing (-32601), generic RPC error, incomplete config/read, cursor loop -> distinct diagnostics
      srv.rpcOverrides.set('mcpServerStatus/list', () => ({ error: { code: -32601, message: 'Method not found' } }));
      await expect(s.send('нет метода', [])).rejects.toThrow(/отсутствует/);
      srv.rpcOverrides.set('mcpServerStatus/list', () => ({ error: { code: -32000, message: 'boom' } }));
      await expect(s.send('ошибка rpc', [])).rejects.toThrow(/boom/);
      srv.rpcOverrides.delete('mcpServerStatus/list');
      srv.rpcOverrides.set('config/read', () => ({ error: { code: -32601, message: 'Method not found' } }));
      await expect(s.send('нет config/read', [])).rejects.toThrow(/config\/read отсутствует/);
      srv.rpcOverrides.delete('config/read');
      srv.configRead = {};
      await expect(s.send('неполный config/read', [])).rejects.toThrow(/неполный ответ/);
      srv.configRead = { config: { mcp_servers: { demo: { enabled: false }, extra: { enabled: false } }, features: { apps: false, plugins: false } } };
      srv.mcp = { data: [], nextCursor: 'loop-1' };
      await expect(s.send('зацикленный курсор', [])).rejects.toThrow(/курсор/);

      expect(srv.of('turn/start')).toHaveLength(0);

      // Proven disabled servers across pagination WITH threadId -> PASSES!
      let pageCalls = 0;
      srv.rpcOverrides.set('mcpServerStatus/list', (params) => {
        expect(params.threadId).toBe('thr-1');
        pageCalls++;
        if (pageCalls === 1) {
          return {
            data: [{ name: 'demo', runtimeStatus: 'disabled', tools: {}, resources: [], resourceTemplates: [], pluginId: null, toolsError: null }],
            nextCursor: 'p2',
          };
        }
        return {
          data: [{ name: 'extra', runtimeStatus: 'disabled', tools: {}, resources: [], resourceTemplates: [], pluginId: null, toolsError: null }],
          nextCursor: null,
        };
      });
      await s.send('проверка с отключёнными', []);
      expect(srv.of('turn/start')).toHaveLength(1);
      srv.rpcOverrides.delete('mcpServerStatus/list');

      // Active server appearing before turn/steer -> blocked
      srv.mcp = { data: [{ name: 'demo', runtimeStatus: 'ready', tools: { ping: {} } }], nextCursor: null };
      await expect(s.send('дополнение', [])).rejects.toThrow(/MCP/);
      expect(srv.of('turn/steer')).toHaveLength(0);
    } finally { s.close(); }
  });

  it('disables built-in app/plugin features and the entire merged Codex MCP list in plan mode, failing closed with exact diagnostics (T-349, T-430)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-mcp-'));
    const file = path.join(dir, 'fake.mjs');
    const argvLog = path.join(dir, 'argv.json');
    try {
      fs.writeFileSync(
        file,
        [
          `import fs from 'node:fs';`,
          `const args = process.argv.slice(2);`,
          `fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args));`,
          `if (process.env.LIST !== undefined) { console.log(process.env.LIST); process.exit(0); }`,
          `const pluginsDisabled = args.includes('features.plugins=false');`,
          `const appsDisabled = args.includes('features.apps=false');`,
          `const rows = [{ name: 'demo' }, { name: 'project_tools' }];`,
          `if (!pluginsDisabled) rows.unshift({ name: 'codex_app' }, { name: 'cua_repl' });`,
          `if (!appsDisabled) rows.unshift({ name: 'codex_apps' });`,
          `console.log(JSON.stringify(rows));`,
        ].join('\n'),
      );
      const env = { ...process.env, QED_CODEX_BIN: file };
      expect(await readOnlyMcpArgs(dir, env)).toEqual([
        ...CODEX_READONLY_FEATURE_FLAGS,
        '-c', 'mcp_servers.demo.enabled=false',
        '-c', 'mcp_servers.project_tools.enabled=false',
      ]);
      expect(JSON.parse(fs.readFileSync(argvLog, 'utf8'))).toEqual([
        ...CODEX_READONLY_FEATURE_FLAGS,
        'mcp', 'list', '--json',
      ]);
      await expect(readOnlyMcpArgs(dir, { ...env, LIST: 'bad' })).rejects.toThrow(/JSON/);
      await expect(readOnlyMcpArgs(dir, { ...env, LIST: '{"not":"array"}' })).rejects.toThrow(/не массив/);
      await expect(readOnlyMcpArgs(dir, { ...env, LIST: '[{"name":"a.b"}]' })).rejects.toThrow(/неподдерживаемые символы/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('grants approvals only in explicit full mode', async () => {
    const s = new CodexSession(app(), id, srv.port);
    await s.connect();
    await s.begin({ cwd: 'C:/repo', sandbox: 'danger-full-access' }, { prompt: 'test' });
    expect(srv.of('thread/start')[0].params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    expect(srv.of('turn/start')[0].params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    srv.request(5, 'item/commandExecution/requestApproval', { threadId: 'thr-1' });
    await waitFor(() => srv.answers.length === 1);
    expect(srv.answers[0]).toEqual({ id: 5, result: { decision: 'accept' } });
    s.close();
  });

  it('T-279 H4: codexSpawnSpec rejects cmd.exe metacharacters when shell is true and quotes safe args', () => {
    const shellCmd = { file: 'C:\\tools\\codex.cmd', pre: [], shell: true };
    expect(codexSpawnSpec(['app-server', '--listen', 'ws://127.0.0.1:4242'], shellCmd)).toEqual({
      file: '"C:\\tools\\codex.cmd" "app-server" "--listen" "ws://127.0.0.1:4242"',
      args: [],
      shell: true,
    });
    for (const bad of ['x&calc', '%PATH%', 'a|b', 'a>out', 'a^b', 'a\nb']) {
      expect(() => codexSpawnSpec(['-c', bad], shellCmd)).toThrow(/cmd\.exe/);
    }
    expect(codexSpawnSpec(['-c', 'x&y'], { file: 'codex.exe', pre: [], shell: false })).toEqual({
      file: 'codex.exe',
      args: ['-c', 'x&y'],
      shell: false,
    });
  });

  it('read-only session immediately policy-denies non-allowlisted commands, files and permissions while allowing read-only commands', async () => {
    const s = new CodexSession(app(), id, srv.port);
    s.bindChat(fakeChat({ items: [], notes: [], final: '', thread: null }) as never);
    await s.connect();
    await s.begin({ cwd: 'C:/repo', sandbox: 'read-only' }, {});
    srv.request(10, 'item/commandExecution/requestApproval', { threadId: 'thr-1', itemId: 'c-ro', command: 'git status -s' });
    srv.request(11, 'item/commandExecution/requestApproval', { threadId: 'thr-1', itemId: 'c-mut', command: 'npm run build' });
    srv.request(12, 'item/fileChange/requestApproval', { threadId: 'thr-1', itemId: 'f-1' });
    srv.request(13, 'execCommandApproval', { conversationId: 'thr-1', callId: 'e-1', command: ['npm', 'test'] });
    srv.request(14, 'applyPatchApproval', { conversationId: 'thr-1', callId: 'p-1', fileChanges: {} });
    srv.request(15, 'item/permissions/requestApproval', { threadId: 'thr-1', itemId: 'perm-1', permissions: { network: true } });
    await waitFor(() => srv.answers.length === 6);
    expect(srv.answers).toEqual([
      { id: 10, result: { decision: 'accept' } },
      { id: 11, result: { decision: 'decline' } },
      { id: 12, result: { decision: 'decline' } },
      { id: 13, result: { decision: 'denied' } },
      { id: 14, result: { decision: 'denied' } },
      { id: 15, result: { permissions: {}, scope: 'turn' } },
    ]);
    expect(info.permission).toBeUndefined();
    expect(s.approvalOutcome(approvalDedupeKey({ id: 11, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr-1', itemId: 'c-mut' } }))).toBe('policy_denied');
    s.close();
  });

  it('/model, /compact and /new are done by the server', async () => {
    const { s } = await started();
    await s.send('/model gpt-y high', []);
    expect(info.codex_model).toBe('gpt-y');
    expect(info.codex_effort).toBe('high');
    await s.send('/compact', []);
    expect(srv.of('thread/compact/start')).toHaveLength(1);
    await s.send('/new', []);
    expect(srv.of('thread/start')).toHaveLength(2);
    expect(hooks.at(-1)).toMatchObject({ event: 'session-start', payload: { source: 'clear' } });
    expect(srv.of('turn/start')).toHaveLength(0);
    s.close();
  });

  it('a rewind to a message of the person reverts the thread before its turn', async () => {
    const { s, chat } = await started();
    await s.rewind('u-1');
    expect(srv.of('thread/revert')[0].params).toEqual({ threadId: 'thr-1', beforeTurnId: 'turn-1' });
    expect(chat.thread).toBe('thr-1');
    s.close();
  });

  describe('a rewind with the files (T-233)', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-rw-'));
      info.cwd = dir;
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const edit = (id: string, file: string) => ({
      type: 'fileChange',
      id,
      status: 'completed',
      changes: [{ path: path.join(dir, file), kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }],
    });

    it("Codex's edits go back before the revert; a file changed since Codex left it stays, a note names it", async () => {
      const { s, chat } = await started();
      fs.writeFileSync(path.join(dir, 'ok.txt'), 'b\n');
      fs.writeFileSync(path.join(dir, 'mine.txt'), 'b\n');
      // the server sees the edit happen: the whole file is kept as Codex left it
      srv.note('item/completed', { threadId: 'thr-1', turnId: 'turn-1', item: edit('e2', 'mine.txt') });
      expect(await waitFor(() => (s as unknown as { seen: Map<string, unknown> }).seen.size === 1)).toBe(true);
      // the person adds a line below Codex's: the hunk still matches, the file is not what Codex left
      fs.appendFileSync(path.join(dir, 'mine.txt'), 'person\n');
      srv.lastTurn = { id: 'turn-1', status: 'completed', startedAt: 1 };
      srv.turnItems = [
        { turnId: 'turn-1', item: edit('e1', 'ok.txt') },
        { turnId: 'turn-1', item: edit('e2', 'mine.txt') },
      ];
      const r = await s.rewind('u-1', true);
      expect(r).toEqual({ files: true, kept: ['mine.txt'] });
      expect(fs.readFileSync(path.join(dir, 'ok.txt'), 'utf8')).toBe('a\n');
      expect(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8')).toBe('b\nperson\n');
      expect(srv.of('thread/revert')).toHaveLength(1);
      expect(chat.items.at(-1)).toMatchObject({ kind: 'note', note: 'info', text: keptNote(['mine.txt']) });
      s.close();
    });

    it('the revert fails: the files are put back as they were; without files nothing is read', async () => {
      const { s } = await started();
      fs.writeFileSync(path.join(dir, 'ok.txt'), 'b\n');
      srv.lastTurn = { id: 'turn-1', status: 'completed', startedAt: 1 };
      srv.turnItems = [{ turnId: 'turn-1', item: edit('e1', 'ok.txt') }];
      srv.revertFails = true;
      await expect(s.rewind('u-1', true)).rejects.toThrow(/revert failed/);
      expect(fs.readFileSync(path.join(dir, 'ok.txt'), 'utf8')).toBe('b\n');
      srv.revertFails = false;
      const lists = srv.of('thread/items/list').length;
      expect(await s.rewind('u-1')).toEqual({ files: false, kept: [] });
      expect(srv.of('thread/items/list')).toHaveLength(lists);
      expect(fs.readFileSync(path.join(dir, 'ok.txt'), 'utf8')).toBe('b\n');
      s.close();
    });
  });

  it('notifications before the chat is bound are given to it once it is', async () => {
    const s = new CodexSession(app(), id, srv.port);
    await s.connect();
    srv.note('thread/tokenUsage/updated', { threadId: 'thr-0' });
    await new Promise((r) => setTimeout(r, 50));
    const chat: FakeChat = { items: [], notes: [], final: '', thread: null };
    s.bindChat(fakeChat(chat) as never);
    expect(chat.notes).toEqual(['thread/tokenUsage/updated']);
    expect(changed).toBe(0);
    s.close();
  });

  describe('the second opinion of T-229 (review round 1)', () => {
    it('a malformed answer leaves the question waiting; one answer goes whole, commas and all', async () => {
      const { s, chat } = await started();
      srv.request(78, 'item/tool/requestUserInput', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'q-2', questions: [{ id: 'where', header: 'Город', question: 'Где?', isOther: true, isSecret: false, options: null }], isBlocking: true });
      await waitFor(() => chat.items.some((i) => i.kind === 'question'));
      const ask = (chat.items.find((i) => i.kind === 'question') as { ask?: string }).ask ?? '';
      expect(() => s.answer(ask, { 'Где?': 5 })).toThrow(/строка/);
      expect(s.answer(ask, { 'Где?': 'Пример, строка' })).toBe(true);
      await waitFor(() => srv.answers.length === 1);
      expect(srv.answers[0]).toEqual({ id: 78, result: { answers: { where: { answers: ['Пример, строка'] } } } });
      s.close();
    });

    it('«Ответить в терминале»: the card lets the question go, the request stays for the terminal until it is answered there', async () => {
      const { s, chat } = await started();
      srv.request(79, 'item/tool/requestUserInput', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'q-3', questions: [{ id: 'x', header: 'X', question: 'Да?', isOther: false, isSecret: false, options: [{ label: 'Да', description: '' }] }], isBlocking: true });
      await waitFor(() => chat.items.some((i) => i.kind === 'question'));
      const ask = (chat.items.find((i) => i.kind === 'question') as { ask?: string }).ask ?? '';
      expect(s.toTerminal(ask)).toBe(true);
      expect((chat.items.find((i) => i.kind === 'question') as { ask?: string }).ask).toBeUndefined();
      await new Promise((r) => setTimeout(r, 50));
      expect(srv.answers).toHaveLength(0);
      srv.note('serverRequest/resolved', { threadId: 'thr-1', requestId: 79 });
      await waitFor(() => (chat.items.find((i) => i.kind === 'question') as { answers?: unknown }).answers !== undefined);
      expect(s.answer(ask, {})).toBe(false);
      s.close();
    });

    it('a thread that cannot be gone on with: a new one, and a task starts again', async () => {
      srv.resumeFails = true;
      const s = new CodexSession(app(), id, srv.port);
      s.bindChat(fakeChat({ items: [], notes: [], final: '', thread: null }) as never);
      await s.connect();
      await s.begin({ cwd: 'C:/repo' }, { thread: 'thr-old' });
      expect(srv.of('thread/start')).toHaveLength(1);
      expect(info.codex_thread).toBe('thr-1');
      expect(hooks[0]).toMatchObject({ event: 'session-start', payload: { source: 'startup' } });
      expect(srv.of('turn/start')[0].params.input).toEqual([
        { type: 'skill', name: 'qed-task', path: 'C:/skills/qed-task/SKILL.md' },
        { type: 'text', text: '$qed-task T-229', text_elements: [] },
      ]);
      s.close();
    });

    it('rejoined after a restart: a turn that ended meanwhile gets its Stop with its answer, once', async () => {
      info.state = 'running';
      srv.lastTurn = { id: 'turn-x', status: 'completed', error: null };
      srv.turnItems = [{ turnId: 'turn-x', item: { type: 'agentMessage', id: 'm', text: 'Сделал пока сам.', phase: 'final_answer' } }];
      const s = new CodexSession(app(), id, srv.port);
      await s.connect();
      await s.rejoin('thr-1');
      await waitFor(() => hooks.some((h) => h.event === 'stop'));
      expect(hooks.find((h) => h.event === 'stop')?.payload).toMatchObject({ last_assistant_message: 'Сделал пока сам.' });
      // a session already waiting: nothing to tell
      hooks = [];
      info.state = 'waiting';
      await s.rejoin('thr-1');
      await new Promise((r) => setTimeout(r, 50));
      expect(hooks).toHaveLength(0);
      s.close();
    });

    it('the connection breaks while the app-server runs: the session connects again and takes up its thread', async () => {
      const { s } = await started();
      const resumes = srv.of('thread/resume').length;
      srv.drop();
      await waitFor(() => srv.of('thread/resume').length > resumes, 8000);
      await waitFor(() => !!s.rpc, 2000);
      expect(s.rpc).not.toBeNull();
      s.close();
    }, 15000);

    it("the terminal's model and level reach the session: the board's next message keeps them", async () => {
      const { s } = await started();
      srv.note('thread/settings/updated', { threadId: 'thr-1', threadSettings: { model: 'gpt-z', reasoningEffort: 'xhigh' } });
      await waitFor(() => info.codex_model === 'gpt-z');
      expect(info.codex_effort).toBe('xhigh');
      s.close();
    });

    it('T-231: a model of another provider before the first message — a new thread on it; the thread named by Codex keeps the session provider', async () => {
      const { s } = await started();
      // nothing said yet: no turn in the thread
      expect(await s.begun()).toBe(false);
      s.setModel('deepseek/x', undefined, 'f7a238d9');
      expect(info).toMatchObject({ codex_model: 'deepseek/x', codex_provider: 'f7a238d9' });
      await s.startOver();
      expect(srv.of('thread/start')).toHaveLength(2);
      expect(hooks.at(-1)).toMatchObject({ event: 'session-start', payload: { source: 'clear' } });
      // the terminal opens on the new thread
      expect(JSON.parse(fs.readFileSync(hostFiles(id).thread, 'utf8'))).toEqual({ thread: 'thr-1' });
      // a word said: the provider is the thread's for good
      srv.lastTurn = { id: 'turn-1', status: 'completed' };
      expect(await s.begun()).toBe(true);
      s.close();
    });

    it("T-231: Codex's provider of the thread reaches the session — a conversation of its terminal on Codex's own drops the QED provider", async () => {
      info.codex_provider = 'f7a238d9';
      info.codex_model = 'deepseek/x';
      const { s } = await started();
      srv.note('thread/settings/updated', { threadId: 'thr-1', threadSettings: { model: 'gpt-z', modelProvider: 'openai', effort: 'high' } });
      await waitFor(() => info.codex_provider === undefined);
      expect(info).toMatchObject({ codex_model: 'gpt-z', codex_effort: 'high' });
      srv.note('thread/settings/updated', { threadId: 'thr-1', threadSettings: { model: 'm2', modelProvider: 'qed-abc12345' } });
      await waitFor(() => info.codex_provider === 'abc12345');
      expect(info.codex_model).toBe('m2');
      s.close();
    });

    it('the Stop of a turn runs before the prompt hook of the message after it', async () => {
      const { s } = await started();
      let release: () => void = () => undefined;
      const slow = new Promise<void>((r) => (release = r));
      const base = app();
      const order: string[] = [];
      // the stop hook is slow: the next message's prompt hook waits for it
      (s as unknown as { app: CodexApp }).app = {
        ...base,
        runHook: async (event, payload) => {
          if (event === 'stop') await slow;
          order.push(event);
          return base.runHook(event, payload, {}, '');
        },
      };
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-s' } });
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-s', status: 'completed' } });
      await new Promise((r) => setTimeout(r, 50));
      const sent = s.send('следующее', []);
      await new Promise((r) => setTimeout(r, 50));
      release();
      await sent;
      expect(order).toEqual(['stop', 'user-prompt-submit']);
      s.close();
    });
  });
});

describe('the sleep at Codex limit over a fake app-server (T-232)', () => {
  let srv: FakeAppServer;
  let info: SessionInfo;
  let hooks: Array<{ event: HookEvent; payload: Record<string, unknown> }>;
  let hookOut: Partial<Record<HookEvent, HookOutput>>;
  let now: number;
  let gate: LimitSleepGate;
  let limits: CodexLimits;
  let session: CodexSession | null;
  const id = 'aaaaaaaa-0000-4000-8000-000000000002';
  const T0 = Date.parse('2026-11-18T12:00:00Z');
  const RESET = T0 + 2 * 3600_000;
  /** `account/rateLimits/read` of Codex: the 5 hours at `used` %, resetting at `resetsAt` (ms) */
  const read = (used: number, resetsAt = RESET) => {
    const snap = { limitId: 'codex', primary: { usedPercent: used, windowDurationMins: 300, resetsAt: resetsAt / 1000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: (T0 + 5 * 86400_000) / 1000 }, planType: 'plus' };
    return { rateLimits: snap, rateLimitsByLimitId: { codex: snap } };
  };
  const failOnLimit = (turn: string) =>
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: turn, status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } });

  beforeEach(async () => {
    srv = new FakeAppServer();
    await srv.ready();
    info = { session_id: id, task: 'T-232', state: 'running', started: '', updated: '', cwd: 'C:/repo', cols: 80, rows: 24, worktree: false, agent: 'codex' };
    hooks = [];
    hookOut = {};
    now = T0;
    session = null;
    limits = new CodexLimits({ request: () => (session?.rpc ? (m, p) => session!.rpc!.request(m, p) : null), now: () => now });
    gate = new LimitSleepGate({
      agent: 'codex',
      limits,
      enabled: () => true,
      changed: (sl, prev) => {
        if (sl && !prev) session?.sleepBegan();
      },
      held: (sid, until) => {
        if (sid !== id) return;
        if (until) info.asleep = until;
        else delete info.asleep;
      },
      log: () => undefined,
      now: () => now,
    });
  });
  afterEach(async () => {
    gate.stop();
    session?.close();
    await srv.close();
    fs.rmSync(hostFiles(id).thread, { force: true });
  });

  const app = (): CodexApp => ({
    log: () => undefined,
    version: 'test',
    info: () => info,
    changed: () => undefined,
    hookEnv: () => ({}),
    live: () => true,
    markIdle: () => undefined,
    runHook: async (event, payload) => {
      hooks.push({ event, payload });
      // the hook of QED says «кончился лимит» on a stop on the limit (T-100)
      if (event === 'stop-failure' && payload.error === 'rate_limit') info.state = 'limit';
      if (event === 'user-prompt-submit') info.state = 'running';
      return hookOut[event] ?? { context: '', block: null };
    },
    threadParams: (i) => ({ cwd: i.cwd }),
    sleepHold: (sid, respond) => {
      const h = gate.hold(sid, respond);
      return h ? { drop: () => gate.drop(h) } : null;
    },
    limitHit: () => limits.hit(),
    limitsUpdated: (p) => limits.update(p),
  });

  async function started(): Promise<{ s: CodexSession; chat: FakeChat }> {
    const s = new CodexSession(app(), id, srv.port);
    session = s;
    const chat: FakeChat = { items: [], notes: [], final: '', thread: null, dropped: [] };
    s.bindChat(fakeChat(chat) as never);
    await s.connect();
    await s.begin({ cwd: 'C:/repo' }, {});
    gate.start();
    return { s, chat };
  }
  const injected = () => srv.of('thread/inject_items').map((c) => (c.params.items as Array<{ content: Array<{ text: string }> }>)[0]?.content[0]?.text ?? '');

  it('a turn failed on the limit: the session sleeps until the reset, a message waits queued, then the work goes on by itself', async () => {
    const { s, chat } = await started();
    srv.limits = read(100);
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-a' } });
    failOnLimit('turn-a');
    // the read after the stop shows the window at the cap: asleep till its reset, the board says so on the session
    await waitFor(() => info.asleep !== undefined);
    expect(gate.current()).toMatchObject({ agent: 'codex', until: new Date(RESET).toISOString(), windows: [{ kind: 'five_hour', used: 100 }] });
    expect(info.asleep).toBe(new Date(RESET).toISOString());
    expect(hooks.find((h) => h.event === 'stop-failure')?.payload).toMatchObject({ error: 'rate_limit' });
    // the person writes meanwhile: its prompt hook runs at once (as Claude Code's next to the gate), the message waits as a queued row, no turn
    await s.send('что там с лимитом?', []);
    const row = chat.items.find((i) => i.kind === 'user');
    expect(row).toMatchObject({ kind: 'user', text: 'что там с лимитом?', queued: true });
    expect(srv.of('turn/start')).toHaveLength(0);
    expect(hooks.filter((h) => h.event === 'user-prompt-submit').map((h) => h.payload.prompt)).toEqual(['что там с лимитом?']);
    // the reset passes, the read after it shows the window over: they wake
    now = RESET + 41_000;
    srv.limits = read(2, RESET + 5 * 3600_000);
    await gate.tick();
    expect(gate.current()).toBeNull();
    await waitFor(() => srv.of('turn/start').length === 1);
    expect(info.asleep).toBeUndefined();
    // the note to the model first, then the message as a turn of its own; its prompt hook does not run twice
    expect(injected()).toContain(LIMIT_BACK_NOTE);
    expect(hooks.filter((h) => h.event === 'user-prompt-submit').map((h) => h.payload.prompt)).toEqual(['что там с лимитом?']);
    expect(srv.of('turn/start')[0].params.input).toEqual([{ type: 'text', text: 'что там с лимитом?', text_elements: [] }]);
    expect(chat.dropped).toEqual([{ id: (row as ChatItem).id, back: false }]);
  });

  it('«Разбудить сейчас»: the turn that failed goes on at once, without input; the same window does not put it to sleep again', async () => {
    await started();
    srv.limits = read(100);
    failOnLimit('turn-b');
    await waitFor(() => info.asleep !== undefined);
    gate.wakeNow();
    await waitFor(() => srv.of('turn/start').length === 1);
    expect(srv.of('turn/start')[0].params.input).toEqual([]);
    expect(injected().at(-1)).toBe(LIMIT_BACK_NOTE);
    // «кончился лимит» → «Codex работает»
    expect(info.state).toBe('running');
    expect(info.asleep).toBeUndefined();
    // it runs into the limit again: woken from that window — it stays «кончился лимит», nothing goes on by itself
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } });
    failOnLimit('turn-1');
    await waitFor(() => hooks.filter((h) => h.event === 'stop-failure').length === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(gate.current()).toBeNull();
    expect(info.state).toBe('limit');
    expect(srv.of('turn/start')).toHaveLength(1);
  });

  it('99 % told mid-turn: the turn runs on, its Stop going on waits for the reset; a message during the turn joins it', async () => {
    const { s } = await started();
    hookOut.stop = { context: '', block: 'QED: задача ещё открыта — записи решения нет.' };
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-c' } });
    await waitFor(() => s.isWorking());
    srv.note('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: RESET / 1000 }, secondary: null } });
    await waitFor(() => gate.current() !== null);
    // the turn under way is not stopped and takes the person's message in
    await s.send('и ещё это', []);
    expect(srv.of('turn/steer')).toHaveLength(1);
    expect(srv.of('turn/interrupt')).toHaveLength(0);
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-c', status: 'completed', error: null } });
    await waitFor(() => info.asleep !== undefined);
    expect(injected().at(-1)).toBe('QED: задача ещё открыта — записи решения нет.');
    expect(srv.of('turn/start')).toHaveLength(0);
    // the reset: the going on starts, its own Stop does not block again
    now = RESET + 41_000;
    srv.limits = read(0, RESET + 5 * 3600_000);
    await gate.tick();
    await waitFor(() => srv.of('turn/start').length === 1);
    expect(srv.of('turn/start')[0].params.input).toEqual([]);
    expect(injected()).not.toContain(LIMIT_BACK_NOTE);
    srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } });
    srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } });
    await waitFor(() => hooks.filter((h) => h.event === 'stop').length === 2);
    expect(hooks.filter((h) => h.event === 'stop')[1].payload.stop_hook_active).toBe(true);
  });

  it('Esc while it sleeps calls the waiting off: the held message goes back into the field, nothing starts after the reset', async () => {
    const { s, chat } = await started();
    srv.limits = read(100);
    failOnLimit('turn-d');
    await waitFor(() => info.asleep !== undefined);
    await s.send('подожди', []);
    const row = chat.items.find((i) => i.kind === 'user') as ChatItem;
    await s.interrupt();
    expect(chat.dropped).toEqual([{ id: row.id, back: true }]);
    expect(info.asleep).toBeUndefined();
    // the turn that never started ends as a stopped one: the session waits for the person
    await waitFor(() => hooks.some((h) => h.event === 'stop'));
    expect(hooks.find((h) => h.event === 'stop')?.payload).toMatchObject({ stop_hook_active: true });
    now = RESET + 41_000;
    srv.limits = read(0, RESET + 5 * 3600_000);
    await gate.tick();
    await new Promise((r) => setTimeout(r, 100));
    expect(srv.of('turn/start')).toHaveLength(0);
    expect(srv.of('turn/interrupt')).toHaveLength(0);
  });

  it('a stop on the limit while the numbers show no window at the cap (credits): no reset to wait for — «кончился лимит», as before', async () => {
    await started();
    srv.limits = read(60);
    failOnLimit('turn-e');
    await waitFor(() => hooks.some((h) => h.event === 'stop-failure'));
    await new Promise((r) => setTimeout(r, 100));
    expect(gate.current()).toBeNull();
    expect(info.asleep).toBeUndefined();
    expect(info.state).toBe('limit');
    expect(srv.of('turn/start')).toHaveLength(0);
    // the numbers later show the cap (a model answer of another session): the turn that failed waits for that reset after all
    srv.note('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: RESET / 1000 } } });
    await waitFor(() => info.asleep !== undefined);
    gate.wakeNow();
    await waitFor(() => srv.of('turn/start').length === 1);
  });

  it('the server restarted while the session slept: taken up again, the failed turn waits for the reset of the next sleep', async () => {
    info.state = 'limit';
    srv.lastTurn = { id: 'turn-f', status: 'failed', error: { message: 'limit', codexErrorInfo: 'usageLimitExceeded' } };
    const s = new CodexSession(app(), id, srv.port);
    session = s;
    s.bindChat(fakeChat({ items: [], notes: [], final: '', thread: null }) as never);
    await s.connect();
    await s.rejoin('thr-1');
    expect(hooks.some((h) => h.event === 'stop')).toBe(false);
    srv.limits = read(100);
    gate.start();
    await waitFor(() => info.asleep !== undefined);
    gate.wakeNow();
    await waitFor(() => srv.of('turn/start').length === 1);
    expect(srv.of('turn/start')[0].params.input).toEqual([]);
  });
});

describe('Codex child subagent isolation, headless spec and turn callbacks (T-274)', () => {
  let srv: FakeAppServer;
  let info: SessionInfo;
  let hooks: Array<{ event: HookEvent; payload: Record<string, unknown> }>;
  let outcomes: Array<{ id: string; outcome: CodexTurnOutcome }>;
  let reservedNames: string[];
  const id = 'bbbbbbbb-0000-4000-8000-000000000007';

  beforeEach(async () => {
    srv = new FakeAppServer();
    await srv.ready();
    info = {
      session_id: id,
      task: null,
      state: 'starting',
      started: '2026-11-24T00:00:00.000Z',
      updated: '2026-11-24T00:00:00.000Z',
      cwd: 'C:/repo',
      cols: 80,
      rows: 24,
      worktree: false,
      agent: 'codex',
      parent_session: 'aaaaaaaa-0000-4000-8000-000000000001',
      subagent_desc: 'Проверить API',
      subagent_depth: 1,
    };
    hooks = [];
    outcomes = [];
    reservedNames = [];
  });

  afterEach(async () => {
    await srv.close();
    fs.rmSync(hostFiles(id).thread, { force: true });
    fs.rmSync(hostFiles(id).spec, { force: true });
  });

  const makeApp = (): CodexApp => ({
    log: () => undefined,
    version: 'test',
    info: () => info,
    changed: () => undefined,
    hookEnv: () => ({}),
    live: () => true,
    markIdle: () => undefined,
    runHook: async (event, payload) => {
      hooks.push({ event, payload });
      return { context: '', block: null };
    },
    threadParams: (i) => threadParams(i),
    reserveChatName: (sid) => {
      reservedNames.push(sid);
      return 'Чат 1';
    },
    onTurnEnded: (sid, outcome) => {
      outcomes.push({ id: sid, outcome });
    },
  });

  it('returns a child answer written while disconnected exactly once without starting a turn', async () => {
    info.state = 'running';
    srv.lastTurn = { id: 'turn-gap', status: 'completed', error: null };
    srv.turnItems = [{ turnId: 'turn-gap', item: { type: 'agentMessage', id: 'm', text: 'Полный ответ.', phase: 'final_answer' } }];
    const s = new CodexSession(makeApp(), id, srv.port);
    try {
      await s.connect();
      await s.rejoin('thr-1');
      expect(await waitFor(() => outcomes.length > 0)).toBe(true);
      expect(info.state).toBe('waiting');
      await s.rejoin('thr-1');
      expect(outcomes).toEqual([{ id, outcome: { status: 'completed', answer: 'Полный ответ.' } }]);
      expect(srv.of('turn/start')).toHaveLength(0);
    } finally {
      s.close();
    }
  });

  it('child CodexSession skips hooks, chat names and OPENED_NOTE, updates state in memory, enforces sandbox and fires onTurnEnded', async () => {
    const s = new CodexSession(makeApp(), id, srv.port);
    const chat = new CodexChat({ file: 'codex:sub', cwd: 'C:/repo', onOps: () => undefined, source: s.source, thread: null });
    s.bindChat(chat);
    await chat.start();
    await s.connect();
    await s.begin({ cwd: 'C:/repo', sandbox: 'read-only' }, { prompt: 'проверь контракт' });
    try {
      expect(hooks).toEqual([]);
      expect(reservedNames).toEqual([]);
      expect(srv.of('thread/start')[0].params).toMatchObject({ cwd: 'C:/repo', sandbox: 'read-only', approvalPolicy: 'on-request' });
      expect(srv.of('thread/start')[0].params.developerInstructions).toBeUndefined();
      expect(srv.of('thread/inject_items')).toHaveLength(0);
      expect(srv.of('turn/start')[0].params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' });
      expect(info.state).toBe('running');

      // T-306: read-only session approves safe read-only PowerShell/git commands and declines writes/edits/permissions
      srv.request(101, 'item/commandExecution/requestApproval', { command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "git diff --stat"' });
      srv.request(102, 'item/commandExecution/requestApproval', { command: 'powershell.exe -Command "Set-Content evil.txt bad"' });
      srv.request(103, 'item/fileChange/requestApproval', { changes: [] });
      srv.request(104, 'applyPatchApproval', {});
      srv.request(105, 'item/permissions/requestApproval', { permissions: { fileSystem: 'write' } });
      expect(await waitFor(() => srv.answers.length >= 5)).toBe(true);
      expect(srv.answers.find((a) => a.id === 101)?.result).toEqual({ decision: 'accept' });
      expect(srv.answers.find((a) => a.id === 102)?.result).toEqual({ decision: 'decline' });
      expect(srv.answers.find((a) => a.id === 103)?.result).toEqual({ decision: 'decline' });
      expect(srv.answers.find((a) => a.id === 104)?.result).toEqual({ decision: 'denied' });
      expect(srv.answers.find((a) => a.id === 105)?.result).toEqual({ permissions: {}, scope: 'turn' });

      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'inProgress' } });
      srv.note('item/completed', { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'Контракт чистый.', phase: 'final_answer' } });
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', error: null } });
      expect(await waitFor(() => outcomes.length === 1)).toBe(true);
      expect(outcomes[0]).toEqual({ id, outcome: { status: 'completed', answer: 'Контракт чистый.' } });
      expect(info.state).toBe('waiting');
      expect(hooks).toEqual([]);

      // Esc interruption
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2', status: 'inProgress' } });
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-2', status: 'interrupted', error: null } });
      expect(await waitFor(() => outcomes.length === 2)).toBe(true);
      expect(outcomes[1]).toEqual({ id, outcome: { status: 'interrupted', answer: '' } });
      expect(info.state).toBe('waiting');

      // Rate limit failure
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-3', status: 'inProgress' } });
      srv.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-3', status: 'failed', error: { message: 'usage limit', codexErrorInfo: 'usageLimitExceeded' } } });
      expect(await waitFor(() => outcomes.length === 3)).toBe(true);
      expect(outcomes[2]).toMatchObject({ id, outcome: { status: 'failed', error: 'usage limit' } });
      expect(info.state).toBe('limit');
      expect(hooks).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('writeHostSpec/readSpec preserve headless flag; hostEnv sets QED_SUBAGENT; threadParams omits owner answer style for children', () => {
    const specFile = writeHostSpec(id, 49123, ['-c', 'a=1'], { headless: true });
    expect(readSpec(specFile)).toMatchObject({ port: 49123, headless: true, serverArgs: ['-c', 'a=1'] });

    const env = hostEnv({ task: null, session_id: id, cwd: 'C:/repo', parent_session: 'parent-1', subagent_depth: 2 }, 4242, {});
    expect(env.QED_SUBAGENT).toBe('1');
    expect(env.QED_SUBAGENT_DEPTH).toBe('2');
    expect(env.QED_SESSION).toBe(id);

    const parentEnv = hostEnv({ task: 'T-1', session_id: 'p1', cwd: 'C:/repo' }, 4242, { QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: '1' });
    expect(parentEnv.QED_SUBAGENT).toBeUndefined();
    expect(parentEnv.QED_SUBAGENT_DEPTH).toBeUndefined();

    const childParams = threadParams({ cwd: 'C:/repo', answer_style: 'adhd', parent_session: 'p1' }, undefined, 'read-only');
    expect(childParams.developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);
    expect(childParams.developerInstructions).not.toContain('СДВГ');
    expect(childParams.sandbox).toBe('read-only');

    // T-393: explicit accessLevel injects Level 2 Python warning or Level 3 sandbox rule
    const roChild = threadParams({ cwd: 'C:/repo', answer_style: 'adhd', parent_session: 'p1' }, undefined, 'read-only', undefined, undefined, undefined, undefined, false, true, undefined, 'read-only');
    expect(roChild.developerInstructions).toContain(SUBAGENT_READONLY_WARNING);
    const sbChild = threadParams({ cwd: 'C:/repo', answer_style: 'adhd', parent_session: 'p1' }, undefined, 'read-only', undefined, undefined, undefined, undefined, false, true, undefined, 'sandbox');
    expect(sbChild.developerInstructions).toContain(SUBAGENT_SANDBOX_RULE);

    // T-306: disabledMcpArgs disables only selected MCPs actually present in config.toml (never unconfigured codex)
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-mcp-'));
    try {
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        [
          '[mcp_servers.antigravity]',
          'command = "node"',
          '[mcp_servers.opencode]',
          'command = "node"',
          '[mcp_servers.doc-tools]',
          'command = "node"',
        ].join('\n'),
      );
      expect(disabledMcpArgs([], { CODEX_HOME: codexHome })).toEqual([]);
      expect(disabledMcpArgs(['antigravity', 'doc-tools', 'missing'], { CODEX_HOME: codexHome })).toEqual([
        '-c',
        'mcp_servers.antigravity.enabled=false',
        '-c',
        'mcp_servers.doc-tools.enabled=false',
      ]);
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }

    // T-307: qedCodexMcpArgs builds per-session Streamable HTTP MCP config with tool approvals and Windows-safe args
    expect(qedCodexMcpArgs(4242, 'sess-cx-1').join(' ')).not.toContain('approval_mode');
    const mcpArgs = qedCodexMcpArgs(4242, 'sess-cx-1', true);
    expect(mcpArgs).toContain('mcp_servers.qed.url="http://127.0.0.1:4242/mcp?session=sess-cx-1"');
    expect(mcpArgs).toContain('mcp_servers.qed.enabled=true');
    expect(mcpArgs).toContain('mcp_servers.qed.tool_timeout_sec=7200');
    expect(mcpArgs).toContain('mcp_servers.qed.tools.call_agent.approval_mode="approve"');
    expect(mcpArgs).toContain('mcp_servers.qed.tools.start_agent.approval_mode="approve"');
    expect(mcpArgs).toContain('mcp_servers.qed.tools.wait_agent.approval_mode="approve"');
    expect(mcpArgs).toContain('mcp_servers.qed.tools.list_agents.approval_mode="approve"');
    expect(qedCodexMcpArgs(0, 'sess-cx-1')).toEqual([]);
  });

  it('T-321: restyle called before thread/start completes is queued and injected right after begin()', async () => {
    const s = new CodexSession(makeApp(), id, srv.port);
    try {
      await s.restyle('QED: прежние инструкции профиля больше не действуют — работай без них.');
      await s.connect();
      await s.begin({ cwd: info.cwd }, {});
      const injected = srv.of('thread/inject_items').map((r) => JSON.stringify(r.params));
      expect(injected.some((p) => p.includes('прежние инструкции профиля больше не действуют'))).toBe(true);
    } finally {
      s.close();
    }
  });
});

describe('item-level rewind, mid-turn file undo, legacy fallback, rollback, and race guards (T-326)', () => {
  const TID = 'dddddddd-0000-4000-8000-000000500094';
  const id = 'cccccccc-0000-4000-8000-000000000326';
  let srv: FakeAppServer;
  let info: SessionInfo;
  let dir: string;
  let home: string;
  let rolloutPath: string;
  let stateDb: string;

  const line = (ordinal: number | null, type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: '2026-12-18T12:00:00.000Z', ...(ordinal !== null ? { ordinal } : {}), type, payload });

  function setupPaginatedRollout() {
    const dayDir = path.join(home, 'sessions', '2026', '12', '18');
    fs.mkdirSync(dayDir, { recursive: true });
    rolloutPath = path.join(dayDir, `rollout-2026-12-18T12-00-00-${TID}.jsonl`);
    const aPath = path.join(dir, 'a.txt');
    const bPath = path.join(dir, 'b.txt');
    const minePath = path.join(dir, 'mine.txt');
    const rows = [
      line(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: dir }),
      // Turn 1: ALPHA
      line(1, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      line(2, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ALPHA' }] }),
      line(3, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'ALPHA' }] } }),
      line(4, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'm1', text: 'OK ALPHA' } }),
      line(5, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'OK ALPHA' }] }),
      line(6, 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'OK ALPHA' }),
      // Turn 2: edit a.txt -> text mid -> steer -> edit b.txt + mine.txt -> final GAMMA
      line(7, 'event_msg', { type: 'task_started', turn_id: 'turn-2' }),
      line(8, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'work' }] }),
      line(9, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'work' }] } }),
      line(10, 'response_item', { type: 'custom_tool_call', id: 'ctc-a', call_id: 'call_fc_a', name: 'exec', input: 'apply_patch a' }),
      line(11, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'FileChange', id: 'fc-a', status: 'completed', changes: { [aPath]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old-a\n+new-a\n' } } } }),
      line(12, 'response_item', { type: 'custom_tool_call_output', id: 'ctco-a', call_id: 'call_fc_a', output: 'ok' }),
      line(13, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'AgentMessage', id: 'm2-mid', text: 'step 1 ok' } }),
      line(14, 'response_item', { type: 'message', id: 'm2-mid', role: 'assistant', content: [{ type: 'output_text', text: 'step 1 ok' }] }),
      line(15, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED steer hook' }] }),
      line(16, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'steer now' }] }),
      line(17, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'UserMessage', id: 'u2-steer', content: [{ type: 'text', text: 'steer now' }] } }),
      line(18, 'response_item', { type: 'custom_tool_call', id: 'ctc-b', call_id: 'call_fc_b', name: 'exec', input: 'apply_patch b+mine' }),
      line(19, 'event_msg', {
        type: 'item_completed',
        turn_id: 'turn-2',
        item: {
          type: 'FileChange',
          id: 'fc-b',
          status: 'completed',
          changes: {
            [bPath]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old-b\n+new-b\n' },
            [minePath]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old-m\n+new-m\n' },
          },
        },
      }),
      line(20, 'response_item', { type: 'custom_tool_call_output', id: 'ctco-b', call_id: 'call_fc_b', output: 'ok' }),
      line(21, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'AgentMessage', id: 'm2-end', text: 'GAMMA' } }),
      line(22, 'response_item', { type: 'message', id: 'm2-end', role: 'assistant', content: [{ type: 'output_text', text: 'GAMMA' }] }),
      line(23, 'event_msg', { type: 'task_complete', turn_id: 'turn-2', last_agent_message: 'GAMMA' }),
    ];
    fs.writeFileSync(rolloutPath, `${rows.join('\n')}\n`, 'utf8');
    stateDb = path.join(home, 'state_5.sqlite');
    fs.rmSync(stateDb, { force: true });
    const db = new DatabaseSync(stateDb);
    try {
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER, history_mode TEXT NOT NULL DEFAULT \'paginated\');');
      db.prepare('INSERT INTO threads (id, rollout_path, updated_at, updated_at_ms, history_mode) VALUES (?, ?, ?, ?, ?)').run(TID, rolloutPath, 100, 100_000, 'paginated');
    } finally {
      db.close();
    }
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-t326-dir-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-t326-home-'));
    setupPaginatedRollout();
    srv = new FakeAppServer();
    srv.threadPath = rolloutPath;
    await srv.ready();
    info = { session_id: id, task: 'T-326', state: 'waiting', started: '', updated: '', cwd: dir, cols: 80, rows: 24, worktree: false, agent: 'codex', codex_thread: TID };
  });

  afterEach(async () => {
    await srv.close();
    fs.rmSync(hostFiles(id).thread, { force: true });
    fs.rmSync(hostFiles(id).ack, { force: true });
    fs.rmSync(hostFiles(id).rewind, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const makeApp = (): CodexApp => ({
    log: () => undefined,
    version: 'test',
    info: () => info,
    changed: () => undefined,
    hookEnv: () => ({ CODEX_HOME: home }),
    live: () => true,
    markIdle: () => undefined,
    runHook: async () => ({ context: '', block: null }),
    threadParams: (i) => ({ cwd: i.cwd }),
  });

  function setupTwoTurnServerHistory() {
    const aPath = path.join(dir, 'a.txt');
    const bPath = path.join(dir, 'b.txt');
    const minePath = path.join(dir, 'mine.txt');
    // `thread/turns/list` is newest first
    srv.turns = [
      { id: 'turn-2', status: 'completed', startedAt: 200, completedAt: 250 },
      { id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 },
    ];
    srv.turnItems = [
      { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'ALPHA' }] } },
      { turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'OK ALPHA', phase: 'final_answer' } },
      { turnId: 'turn-2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'work' }] } },
      { turnId: 'turn-2', item: { type: 'fileChange', id: 'fc-a', status: 'completed', changes: [{ path: aPath, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old-a\n+new-a\n' }] } },
      { turnId: 'turn-2', item: { type: 'agentMessage', id: 'm2-mid', text: 'step 1 ok', phase: 'commentary' } },
      { turnId: 'turn-2', item: { type: 'userMessage', id: 'u2-steer', content: [{ type: 'text', text: 'steer now' }] } },
      {
        turnId: 'turn-2',
        item: {
          type: 'fileChange',
          id: 'fc-b',
          status: 'completed',
          changes: [
            { path: bPath, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old-b\n+new-b\n' },
            { path: minePath, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old-m\n+new-m\n' },
          ],
        },
      },
      { turnId: 'turn-2', item: { type: 'agentMessage', id: 'm2-end', text: 'GAMMA', phase: 'final_answer' } },
    ];
  }

  async function bootedSession() {
    setupTwoTurnServerHistory();
    const s = new CodexSession(makeApp(), id, srv.port);
    const chat = new CodexChat({ file: 'codex:t326', cwd: dir, onOps: () => undefined, source: s.source, thread: null });
    s.bindChat(chat);
    await chat.start();
    await s.connect();
    await s.begin({ cwd: dir }, { thread: TID });
    await chat.readNow();
    return { s, chat };
  }

  /** Simulates `codex-host` acks at the low-level I/O seam while executing REAL `CodexSession.reloadWithCut` (K3). */
  function fakeHostOps(opts: {
    onSignal?: (parsed: { thread?: string; reload?: { id: string; phase: 'stop' | 'server' } }, count: number) => void;
    stopAck?: (nonce: string, callN: number) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
    serverAck?: (nonce: string, callN: number) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
    onServerStart?: (callN: number) => void;
    connect?: () => Promise<void>;
    writeRecovery?: (file: string, content: string) => void;
    heartbeatMs?: number;
  } = {}): CodexHostReloadOps {
    let sigN = 0;
    let stopN = 0;
    let srvN = 0;
    return {
      writeSignal: (file, content) => {
        sigN++;
        const parsed = JSON.parse(content) as { thread?: string; reload?: { id: string; phase: 'stop' | 'server' } };
        opts.onSignal?.(parsed, sigN);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
      },
      waitAck: async (_ackFile, field, nonce) => {
        if (field === 'stopped') {
          stopN++;
          return opts.stopAck ? opts.stopAck(nonce, stopN) : { ok: true };
        }
        srvN++;
        opts.onServerStart?.(srvN);
        return opts.serverAck ? opts.serverAck(nonce, srvN) : { ok: true };
      },
      waitReady: async () => true,
      ...(opts.connect ? { connect: opts.connect } : {}),
      ...(opts.writeRecovery ? { writeRecovery: opts.writeRecovery } : {}),
      ...(opts.heartbeatMs ? { heartbeatMs: opts.heartbeatMs } : {}),
    };
  }

  it('mid-turn rewind via REAL reloadWithCut keeps early edits, reverts later edits, preserves user-modified file, updates info.last_message, and writes history_base branch (K3, V5)', async () => {
    const { s, chat } = await bootedSession();
    try {
      info.last_message = 'GAMMA';
      info.background_kinds = ['subagent'];
      fs.writeFileSync(path.join(dir, 'a.txt'), 'new-a\n');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'new-b\n');
      fs.writeFileSync(path.join(dir, 'mine.txt'), 'new-m\n');
      // Record seen hash for fc-b on mine.txt, then user edits mine.txt afterwards
      srv.note('item/completed', {
        threadId: TID,
        turnId: 'turn-2',
        item: {
          type: 'fileChange',
          id: 'fc-b',
          status: 'completed',
          changes: [{ path: path.join(dir, 'mine.txt'), kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old-m\n+new-m\n' }],
        },
      });
      expect(await waitFor(() => (s as unknown as { seen: Map<string, unknown> }).seen.size === 1)).toBe(true);
      fs.appendFileSync(path.join(dir, 'mine.txt'), 'user-line\n');

      // Also verify CodexDriver.turnOf returns itemId for steer and turnId for first user
      const driver = new CodexDriver(new Map([[id, s]]), { get: () => chat } as never);
      expect(driver.turnOf(id, 'u2')).toBe('turn-2');
      expect(driver.turnOf(id, 'u2-steer')).toBe('u2-steer');

      let serverStarts = 0;
      s.hostOps = fakeHostOps({
        onServerStart: () => {
          serverStarts++;
          // Simulate fresh app-server reading the newly cut rollout (items through m2-mid)
          srv.turnItems = srv.turnItems.slice(0, 5);
          srv.threadPath = readThreadRolloutPath(home, TID) ?? rolloutPath;
        },
      });

      const r = await s.rewind('m2-mid', true);
      expect(serverStarts).toBe(1);
      expect(srv.of('thread/revert')).toHaveLength(0);
      expect(r).toEqual({ files: true, kept: ['mine.txt'] });
      // a.txt (BEFORE m2-mid in the same turn) stayed intact; b.txt (AFTER m2-mid) reverted byte-for-byte; mine.txt preserved!
      expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('new-a\n');
      expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('old-b\n');
      expect(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8')).toBe('new-m\nuser-line\n');
      // SQLite now points to the new branch file, while original root rollout is untouched
      const newPath = readThreadRolloutPath(home, TID)!;
      expect(newPath).not.toBe(rolloutPath);
      expect(fs.existsSync(newPath)).toBe(true);
      expect(chat.items().at(-1)).toMatchObject({ kind: 'note', note: 'info', text: keptNote(['mine.txt']) });
      expect(chat.items().some((i) => i.id === 'u2-steer' || i.id === 'm2-end')).toBe(false);
      // V5: info.last_message dropped stale GAMMA (falls back to OK ALPHA) and background_kinds cleared
      expect(info.last_message).toBe('OK ALPHA');
      expect(info.background_kinds).toBeUndefined();
      // Signal file cleared of `reload` with explicit `reloadDone` confirmation (КР4)
      const tfState = readThreadFile(hostFiles(id).thread);
      expect(tfState).toMatchObject({ thread: TID });
      expect(tfState && 'reload' in tfState ? tfState.reload : undefined).toBeUndefined();
      expect(tfState && 'reloadDone' in tfState ? tfState.reloadDone : undefined).toBeTruthy();
    } finally {
      s.close();
    }
  });

  it('rewind to final item of Turn 1 across a later compaction turn uses fast-path thread/revert; hidden compacted inside Turn 1 forces rolloutcut (V7)', async () => {
    const { s, chat } = await bootedSession();
    try {
      // Case A: clean Turn 1 followed by Turn 2 compaction -> fast path thread/revert
      srv.turns = [
        { id: 'turn-3', status: 'completed', startedAt: 300, completedAt: 310 },
        { id: 'turn-2', status: 'completed', startedAt: 200, completedAt: 210 },
        { id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 },
      ];
      srv.turnItems = [
        { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'DELTA' }] } },
        { turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'OK DELTA', phase: 'final_answer' } },
        { turnId: 'turn-2', item: { type: 'contextCompaction', id: 'cmp-2' } },
        { turnId: 'turn-3', item: { type: 'userMessage', id: 'u3', content: [{ type: 'text', text: 'after compact' }] } },
        { turnId: 'turn-3', item: { type: 'agentMessage', id: 'm3', text: 'DELTA+OMEGA', phase: 'final_answer' } },
      ];
      await chat.setThread(TID);
      const r = await s.rewind('m1', false);
      expect(r).toEqual({ files: false, kept: [] });
      expect(srv.of('thread/revert')).toHaveLength(1);
      expect(srv.of('thread/revert')[0].params).toEqual({ threadId: TID, beforeTurnId: 'turn-2' });

      // Case B (V7): Turn 1 has a HIDDEN `compacted` record inside Turn 1 right after `m1` (invisible in chat rows!)
      const hiddenRows = [
        line(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: dir }),
        line(1, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        line(2, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'DELTA' }] } }),
        line(3, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'm1', text: 'OK DELTA' } }),
        line(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'OK DELTA' }] }),
        line(5, 'compacted', { message: 'hidden in-turn summary', replacement_history: [] }),
        line(6, 'event_msg', { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'OK DELTA' }),
      ];
      fs.writeFileSync(rolloutPath, `${hiddenRows.join('\n')}\n`, 'utf8');
      srv.turns = [{ id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 }];
      srv.turnItems = [
        { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'DELTA' }] } },
        { turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'OK DELTA', phase: 'final_answer' } },
      ];
      await chat.setThread(TID);
      let cutReloaded = 0;
      s.hostOps = fakeHostOps({
        onServerStart: () => {
          cutReloaded++;
        },
      });
      await s.rewind('m1', false);
      // MUST NOT treat as noop — must cut before the hidden `compacted` record via reloadWithCut!
      expect(cutReloaded).toBe(1);
      expect(srv.of('thread/revert')).toHaveLength(1);
      const branch = readThreadRolloutPath(home, TID)!;
      expect(branch).not.toBe(rolloutPath);
    } finally {
      s.close();
    }
  });

  it('K2 & K3 & K4: REAL reloadWithCut rolls back SQLite, branch, files (preserving concurrent user edits), and keeps session alive on thread/resume failure AND double-fault stop failure', async () => {
    const { s } = await bootedSession();
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'new-a\n');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'new-b\n');
      fs.writeFileSync(path.join(dir, 'mine.txt'), 'new-m\n');

      // Subcase 1: thread/resume fails on first attempt, REAL reloadWithCut restores SQLite, deletes branch, reconnects on original thread,
      // AND user modified `mine.txt` during the failed rewind (K4: user edit stays, untouched `b.txt` rolls back!).
      let resumeAttempt = 0;
      s.hostOps = fakeHostOps({
        onServerStart: (n) => {
          resumeAttempt = n;
          if (n === 1) {
            // Simulate user editing mine.txt while reload is in flight, right before thread/resume fails!
            fs.writeFileSync(path.join(dir, 'mine.txt'), 'USER_EDIT_DURING_REWIND\n');
            srv.resumeFails = true;
          } else {
            // Rollback recovery succeeds!
            srv.resumeFails = false;
          }
        },
      });

      await expect(s.rewind('fc-a', true)).rejects.toThrow(/no rollout found.*mine\.txt/);
      expect(resumeAttempt).toBe(2);
      // Untouched b.txt rolled back to new-b, user's concurrent edit in mine.txt preserved, SQLite restored to original rollout!
      expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('new-b\n');
      expect(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8')).toBe('USER_EDIT_DURING_REWIND\n');
      expect(readThreadRolloutPath(home, TID)).toBe(rolloutPath);
      // Session is STILL connected and can immediately send the next turn!
      expect(s.rpc).not.toBeNull();
      await s.send('проверка после ошибки отката', []);
      expect(srv.of('turn/start')).toHaveLength(1);
      srv.note('turn/completed', { threadId: TID, turn: { id: 'turn-1', status: 'completed' } });
      expect(await waitFor(() => !s.isWorking())).toBe(true);

      // Subcase 2 (K2 double fault): thread/resume fails AND second stopHost throws EPERM -> applied.restore() STILL runs and connection recovers!
      fs.writeFileSync(path.join(dir, 'b.txt'), 'new-b\n');
      fs.writeFileSync(path.join(dir, 'mine.txt'), 'new-m\n');
      let stopWrites = 0;
      s.hostOps = fakeHostOps({
        onSignal: (parsed) => {
          if (parsed.reload?.phase === 'stop') {
            stopWrites++;
            if (stopWrites === 2) throw new Error('EPERM on rollback stop');
          }
        },
        onServerStart: () => {
          srv.resumeFails = true;
        },
      });
      await expect(s.rewind('fc-a', true)).rejects.toThrow(/no rollout found/);
      srv.resumeFails = false;
      expect(stopWrites).toBe(2);
      // SQLite STILL restored back to original rolloutPath even though rollback stop threw EPERM!
      expect(readThreadRolloutPath(home, TID)).toBe(rolloutPath);
      expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('new-b\n');
      // Session recovered (reconnect ran or rpc is live)
      expect(await waitFor(() => s.rpc !== null, 3_000)).toBe(true);
    } finally {
      s.close();
    }
  });

  it('legacy thread fallback (V1, V10): thread/revert refusal cuts in-place with backup, syncs chat feed via rolloutToHistory, and rolls files back on fallback failure', async () => {
    // Rewrite rollout as legacy (no ordinals, no state_5 row)
    fs.rmSync(stateDb, { force: true });
    const aPath = path.join(dir, 'a.txt');
    const bPath = path.join(dir, 'b.txt');
    const legacyRows = [
      line(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: dir }),
      line(null, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } }),
      line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'm1', text: 'ans1' } }),
      line(null, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
      line(null, 'event_msg', { type: 'task_started', turn_id: 'turn-2' }),
      line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } }),
      line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'FileChange', id: 'fc-b', status: 'completed', changes: { [bPath]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old-b\n+new-b\n' } } } }),
      line(null, 'event_msg', { type: 'task_complete', turn_id: 'turn-2' }),
    ];
    fs.writeFileSync(rolloutPath, `${legacyRows.join('\n')}\n`, 'utf8');
    fs.writeFileSync(aPath, 'new-a\n');
    fs.writeFileSync(bPath, 'new-b\n');

    const { s, chat } = await bootedSession();
    try {
      srv.revertError = 'thread/revert only supports paginated threads';
      srv.itemsListFails = true;
      s.hostOps = fakeHostOps();

      const r = await s.rewind('u2', true);
      expect(r).toEqual({ files: true, kept: [] });
      expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
      expect(fs.readFileSync(rolloutPath, 'utf8')).not.toContain('"turn-2"');
      const backups = fs.readdirSync(path.join(home, CODEX_REWOUND_DIR, TID));
      expect(backups).toHaveLength(1);
      // V1: chat feed actually updated (Turn 2 items dropped via rolloutToHistory even though thread/items/list failed!)
      expect(chat.items().map((i) => i.id)).toEqual(['u1', 'm1']);
      expect(info.last_message).toBe('ans1');

      // V10: if fast-path `files: true` wrote files, then `thread/revert` fails with legacy error, and rollout file is gone -> files STILL roll back!
      fs.writeFileSync(bPath, 'new-b\n');
      srv.itemsListFails = false;
      srv.turnItems = [
        { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } },
        { turnId: 'turn-2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } },
        { turnId: 'turn-2', item: { type: 'fileChange', id: 'fc-b', status: 'completed', changes: [{ path: bPath, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old-b\n+new-b\n' }] } },
      ];
      await chat.setThread(TID);
      fs.rmSync(rolloutPath, { force: true });
      await expect(s.rewind('u2', true)).rejects.toThrow(/файл разговора Codex не найден/);
      // b.txt rolled back to new-b!
      expect(fs.readFileSync(bPath, 'utf8')).toBe('new-b\n');
    } finally {
      s.close();
    }
  });

  it('K5, K6, V1, V2, V3: refuses rewind on active turn, queued message, open question, terminal turn during planning, failed chat reload, parallel rewind; verifies host helpers', async () => {
    const { s } = await bootedSession();
    try {
      // Active turn → 409
      srv.note('turn/started', { threadId: TID, turn: { id: 'turn-live', status: 'inProgress' } });
      expect(await waitFor(() => s.isWorking())).toBe(true);
      await expect(s.rewind('m1', false)).rejects.toThrow(/Codex работает/);
      srv.note('turn/completed', { threadId: TID, turn: { id: 'turn-live', status: 'completed' } });
      expect(await waitFor(() => !s.isWorking())).toBe(true);

      // V3: Open held question → 409 refusal (never silently drops an unanswered question!)
      srv.request(91, 'item/tool/requestUserInput', {
        threadId: TID,
        turnId: 'turn-2',
        itemId: 'q-held',
        questions: [{ id: 'k', header: 'H', question: 'Q?', isOther: false, isSecret: false, options: [{ label: 'Yes', description: '' }] }],
        isBlocking: true,
      });
      expect(await waitFor(() => (s as unknown as { held: Map<string, unknown> }).held.size === 1)).toBe(true);
      await expect(s.rewind('m1', false)).rejects.toThrow(/ждёт ответ на вопрос/);
      // Answer the question so held clears
      const askKey = [...(s as unknown as { held: Map<string, unknown> }).held.keys()][0];
      expect(s.answer(askKey, { 'Q?': 'Yes' })).toBe(true);

      // V2: Queued parked message → 409 refusal
      (s as unknown as { parked: Array<{ text: string; input: unknown[]; client: string; row: string }> }).parked.push({ text: 'queued', input: [], client: 'c1', row: 'r1' });
      await expect(s.rewind('m1', false)).rejects.toThrow(/отложенное сообщение/);
      (s as unknown as { parked: unknown[] }).parked.length = 0;

      // K6: Turn starts from terminal during planning (right before stopHost) -> refuses with 409 without stopping host!
      let stopCalled = 0;
      s.hostOps = fakeHostOps({
        onSignal: () => {
          stopCalled++;
        },
      });
      // Simulate turn/started arriving right as thread/read resolves by hooking locateActiveRollout via active flag inside plan
      const origReq = s.rpc!.request.bind(s.rpc!);
      (s.rpc as unknown as { request: typeof origReq }).request = async (method, params) => {
        const res = await origReq(method, params);
        if (method === 'thread/read') {
          srv.note('turn/started', { threadId: TID, turn: { id: 'turn-from-term', status: 'inProgress' } });
          await waitFor(() => s.isWorking());
        }
        return res;
      };
      await expect(s.rewind('m2-mid', false)).rejects.toThrow(/Codex работает/);
      expect(stopCalled).toBe(0);
      (s.rpc as unknown as { request: typeof origReq }).request = origReq;
      srv.note('turn/completed', { threadId: TID, turn: { id: 'turn-from-term', status: 'completed' } });
      expect(await waitFor(() => !s.isWorking())).toBe(true);

      // K5: Host returns `errorId` on stop -> refuses cleanly with host error message and keeps session live
      s.hostOps = fakeHostOps({
        stopAck: () => ({ ok: false, error: 'сервер Codex не остановился' }),
      });
      await expect(s.rewind('m2-mid', false)).rejects.toThrow(/сервер Codex не остановился/);
      expect(s.rpc).not.toBeNull();

      // Parallel second rewind → 409 while first is in flight
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      s.hostOps = fakeHostOps({
        stopAck: async () => {
          await gate;
          return { ok: true };
        },
        onServerStart: () => {
          // Simulate restarted app-server projecting the cut rollout (dropping items after m2-mid)
          srv.turnItems = srv.turnItems.filter((e) => !['u2-steer', 'fc-b', 'm2-end'].includes((e as { item: { id: string } }).item.id));
        },
      });
      const first = s.rewind('m2-mid', false);
      expect(s.isRewinding()).toBe(true);
      const driver = new CodexDriver(new Map([[id, s]]), { get: () => undefined } as never);
      expect(driver.busy(id)).toBe(true);
      await expect(s.rewind('m1', false)).rejects.toThrow(/откат уже идёт/);
      release();
      await first;
      expect(s.isRewinding()).toBe(false);

      // V1/ВР1: Paginated chat reload failure returns a non-fatal warning (preserving user text!) instead of silent success
      srv.itemsListFails = true;
      const rwWarn = await s.rewind('u2', false);
      expect(rwWarn.warning).toMatch(/разговор откачен, но лента чата не обновилась/);
      srv.itemsListFails = false;

      // K5: host.ts threadFile reload signal, ack errorId, clearStaleReload, and waitChildExit
      const tf = hostFiles(id).thread;
      const af = ackFileOf(tf);
      fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: 'n1', phase: 'stop' } }), 'utf8');
      expect(readThreadFile(tf)).toEqual({ thread: TID, reload: { id: 'n1', phase: 'stop' } });
      clearStaleReload(tf);
      expect(readThreadFile(tf)).toEqual({ thread: TID });
      fs.writeFileSync(af, JSON.stringify({ stopped: 'n1', server: 'n1', errorId: 'n2', error: 'fail' }), 'utf8');
      expect(readHostAck(af)).toEqual({ stopped: 'n1', server: 'n1', errorId: 'n2', error: 'fail' });
      expect(await waitChildExit({ exitCode: 0, signalCode: null, pid: 999_999_999 } as never, 100)).toBe(true);
    } finally {
      s.close();
    }
  });

  it('КР1: double-fault reload (resume fail + rollback stop EPERM, and BOTH resumes failing) never leaves unloaded transport or breaks send()', async () => {
    srv.requireLoadedThread = true;
    const { s } = await bootedSession();
    try {
      const sessions = new CodexSessions(makeApp());
      (sessions as unknown as { map: Map<string, CodexSession> }).map.set(id, s);
      const driver = new CodexDriver(sessions);
      expect(driver.ready(id)).toBe(true);

      // Subcase A: 1st thread/resume fails + 2nd stopHost throws EPERM -> ensureConnected drops unloaded rpc,
      // reconnects + calls thread/resume -> driver.ready() is true and real s.send() succeeds (no `thread not loaded`)!
      let stopN = 0;
      let resumeAttempts = 0;
      s.hostOps = fakeHostOps({
        onSignal: (parsed) => {
          if (parsed.reload?.phase === 'stop') {
            stopN++;
            if (stopN === 2) throw new Error('EPERM on rollback stop');
          }
        },
        onServerStart: () => {
          srv.resumeFails = true;
        },
        connect: async () => {
          resumeAttempts++;
          // 1st connect is after cut (fails resume); 2nd connect is ensureConnected recovery (succeeds!)
          srv.resumeFails = resumeAttempts === 1;
          await s.connect();
        },
      });
      await expect(s.rewind('fc-a', false)).rejects.toThrow(/no rollout found/);
      expect(stopN).toBe(2);
      expect(s.isReady()).toBe(true);
      expect(driver.ready(id)).toBe(true);
      await s.send('после двойного отказа А', []);
      expect(srv.of('turn/start')).toHaveLength(1);
      srv.note('turn/completed', { threadId: TID, turn: { id: 'turn-1', status: 'completed' } });
      expect(await waitFor(() => !s.isWorking())).toBe(true);

      // Subcase B: BOTH 1st and recovery thread/resume fail -> broken rpc is closed, driver.ready() is false,
      // s.send() refuses with 409 (NEVER calls turn/start on unloaded server), and reconnect recovers once resume works!
      srv.resumeFails = true;
      s.hostOps = fakeHostOps({
        onServerStart: () => {
          srv.resumeFails = true;
        },
      });
      await expect(s.rewind('fc-a', false)).rejects.toThrow(/no rollout found/);
      expect(s.isReady()).toBe(false);
      expect(driver.ready(id)).toBe(false);
      await expect(s.send('пока не загружен', [])).rejects.toThrow(/Codex ещё не готов/);
      expect(srv.of('turn/start')).toHaveLength(1); // NO `thread not loaded` call made!

      // Allow resume again -> background reconnect reloads the thread and restores send()!
      srv.resumeFails = false;
      expect(await waitFor(() => s.isReady(), 4_000)).toBe(true);
      expect(driver.ready(id)).toBe(true);
      await s.send('после восстановления Б', []);
      expect(srv.of('turn/start')).toHaveLength(2);
    } finally {
      s.close();
    }
  });

  it('КР2: SQLite error during applied.restore() keeps cut_active and does NOT revert working files back to dropped state', async () => {
    const { s } = await bootedSession();
    try {
      const aPath = path.join(dir, 'a.txt');
      const bPath = path.join(dir, 'b.txt');
      const minePath = path.join(dir, 'mine.txt');
      fs.writeFileSync(aPath, 'new-a\n');
      fs.writeFileSync(bPath, 'new-b\n');
      fs.writeFileSync(minePath, 'new-m\n');

      s.hostOps = fakeHostOps({
        onServerStart: (n) => {
          if (n === 1) {
            // Right after applyRolloutCut updated SQLite to the new branch, install a trigger that aborts
            // rolling back `rollout_path` to original `rolloutPath`, AND fail `thread/resume`!
            const db = new DatabaseSync(stateDb);
            db.exec(`CREATE TRIGGER block_restore BEFORE UPDATE ON threads WHEN NEW.rollout_path = '${rolloutPath.replace(/'/g, "''")}' BEGIN SELECT RAISE(ABORT, 'sqlite restore locked'); END;`);
            db.close();
            srv.resumeFails = true;
          } else {
            srv.resumeFails = false;
          }
        },
      });

      await expect(s.rewind('m2-mid', true)).rejects.toThrow(/разговор урезан/);
      // SQLite remained on the NEW cut branch -> `b.txt` MUST STAY reverted (`old-b\n`), NOT rolled back to `new-b\n`!
      expect(readThreadRolloutPath(home, TID)).not.toBe(rolloutPath);
      expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
      expect(fs.readFileSync(aPath, 'utf8')).toBe('new-a\n');
      expect(fs.existsSync(hostFiles(id).rewind)).toBe(false);
    } finally {
      s.close();
    }
  });

  it('КР3: crash-recovery journal in CodexSessions.rejoin restores files if QED crashed between stop and cut, preserves user edits, and skips restore if cut committed', async () => {
    const bPath = path.join(dir, 'b.txt');
    const cPath = path.join(dir, 'c.txt');
    fs.writeFileSync(bPath, 'old-b\n'); // writeRestore had reverted B -> A before crash
    fs.writeFileSync(cPath, 'USER_EDITED\n'); // user edited c.txt while QED was down
    const tf = hostFiles(id).thread;
    const rf = hostFiles(id).rewind;
    fs.mkdirSync(path.dirname(tf), { recursive: true });
    fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: 'crashed-1', phase: 'stop' } }), 'utf8');

    // Compute exact sha256 hashes via undo.fileHash semantics (same helper used by session.ts)
    const { fileHash } = await import('../agent/undo.js');
    fs.writeFileSync(
      rf,
      JSON.stringify({
        id,
        thread: TID,
        cwd: dir,
        home,
        phase: 'files',
        originalRollout: rolloutPath,
        cutRollout: null,
        files: [
          { path: bPath, wasBase64: Buffer.from('new-b\n').toString('base64'), wroteHash: fileHash(Buffer.from('old-b\n')) },
          { path: cPath, wasBase64: Buffer.from('new-c\n').toString('base64'), wroteHash: fileHash(Buffer.from('old-c\n')) },
        ],
      }),
      'utf8',
    );

    const sessions = new CodexSessions(makeApp());
    try {
      await sessions.rejoin(id, srv.port, TID);
      // 1) `b.txt` restored back to `new-b\n` matching originalRollout!
      expect(fs.readFileSync(bPath, 'utf8')).toBe('new-b\n');
      // 2) `c.txt` kept user's edit (`USER_EDITED\n`) untouched!
      expect(fs.readFileSync(cPath, 'utf8')).toBe('USER_EDITED\n');
      // 3) Both recovery journal and stale reload directive cleared!
      expect(fs.existsSync(rf)).toBe(false);
      expect(readThreadFile(tf)).toEqual({ thread: TID });
    } finally {
      sessions.dispose();
    }

    // Subcase 2: phase === 'cut' and SQLite ALREADY points to cutBranch -> recoverInterruptedRewind keeps `old-b\n` and removes journal!
    const cutBranch = path.join(path.dirname(rolloutPath), `rollout-2026-12-18T12-10-00-${TID}_dddddddd-0000-4000-8000-000000500095.jsonl`);
    fs.writeFileSync(cutBranch, '{}\n');
    {
      const db = new DatabaseSync(stateDb);
      db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(cutBranch, TID);
      db.close();
    }
    fs.writeFileSync(bPath, 'old-b\n');
    fs.writeFileSync(
      rf,
      JSON.stringify({
        id,
        thread: TID,
        cwd: dir,
        home,
        phase: 'cut',
        originalRollout: rolloutPath,
        cutRollout: cutBranch,
        files: [{ path: bPath, wasBase64: Buffer.from('new-b\n').toString('base64'), wroteHash: fileHash(Buffer.from('old-b\n')) }],
      }),
      'utf8',
    );
    await recoverInterruptedRewind(id);
    expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
    expect(fs.existsSync(rf)).toBe(false);
  });

  it('КР4: aligned host timeout, cancelled stop on late TUI exit keeps app-server alive, and valid reload launches TUI strictly after reloadDone', async () => {
    expect(RELOAD_SERVER_HOLD_MS).toBeGreaterThanOrEqual(READY_WAIT_MS + 30_000);

    const traceFile = path.join(dir, 'host-trace.log');
    const stopTuiFile = path.join(dir, 'host-stop-tui');
    const stopAllFile = path.join(dir, 'host-stop-all');
    const fakeBin = path.join(dir, 'fake-codex.mjs');
    fs.writeFileSync(
      fakeBin,
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `const trace = ${JSON.stringify(traceFile)};`,
        `const stopTui = ${JSON.stringify(stopTuiFile)};`,
        `const stopAll = ${JSON.stringify(stopAllFile)};`,
        `const isServer = args[0] === 'app-server';`,
        `fs.appendFileSync(trace, (isServer ? 'server:start:' : 'tui:start:') + process.pid + '\\n');`,
        `setInterval(() => { if (fs.existsSync(stopAll) || (!isServer && fs.existsSync(stopTui))) process.exit(0); }, 20);`,
      ].join('\n'),
      'utf8',
    );

    const specPath = path.join(dir, 'host.spec.json');
    const tf = path.join(dir, 'host.thread.json');
    const af = ackFileOf(tf);
    fs.writeFileSync(tf, JSON.stringify({ thread: TID }), 'utf8');
    fs.writeFileSync(
      specPath,
      JSON.stringify({ port: 45123, threadFile: tf, serverArgs: [], tuiArgs: [], log: path.join(dir, 'host.log') }),
      'utf8',
    );

    const prevBin = process.env.QED_CODEX_BIN;
    process.env.QED_CODEX_BIN = fakeBin;
    let cancelNextKill = true;
    const spawnedTuis: import('node:child_process').ChildProcess[] = [];
    const readTrace = () => (fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean) : []);

    const hostDone = runCodexHost(specPath, {
      killTui: (child) => {
        spawnedTuis.push(child);
        if (cancelNextKill) {
          cancelNextKill = false;
          // Simulate QED timeout cancelling `stop` BEFORE TUI finishes exiting!
          fs.writeFileSync(tf, JSON.stringify({ thread: TID }), 'utf8');
        }
        killChild(child);
      },
    });

    try {
      // Wait for both server #1 and tui #1 to boot (they spawn concurrently and may log in either order under load)
      expect(
        await waitFor(() => {
          const lines = readTrace();
          return lines.filter((l) => l.startsWith('server:start:')).length >= 1 && lines.filter((l) => l.startsWith('tui:start:')).length >= 1;
        }, 5_000),
      ).toBe(true);
      const serversBefore = readTrace().filter((l) => l.startsWith('server:start:'));
      expect(serversBefore).toHaveLength(1);

      // 1) Cancelled stop: TUI exits late after `threadFile` cleared -> app-server #1 MUST stay alive (no 2nd server, no ack.stopped), TUI #2 spawns!
      fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: 'cancel-n1', phase: 'stop' } }), 'utf8');
      expect(await waitFor(() => readTrace().filter((l) => l.startsWith('tui:start:')).length >= 2, 5_000)).toBe(true);
      expect(readTrace().filter((l) => l.startsWith('server:start:'))).toEqual(serversBefore);
      expect(readHostAck(af)?.stopped).toBeUndefined();

      // 2) Valid two-phase reload: stop -> ack.stopped -> server -> ack.server (TUI MUST NOT spawn yet!) -> reloadDone -> TUI #3 spawns!
      fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: 'ok-n2', phase: 'stop' } }), 'utf8');
      expect(await waitFor(() => readHostAck(af)?.stopped === 'ok-n2', 5_000)).toBe(true);

      fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: 'ok-n2', phase: 'server' } }), 'utf8');
      expect(await waitFor(() => readHostAck(af)?.server === 'ok-n2', 5_000)).toBe(true);
      expect(await waitFor(() => readTrace().filter((l) => l.startsWith('server:start:')).length >= 2, 5_000)).toBe(true);
      // Wait 250ms BEFORE reloadDone: TUI #3 MUST NOT have started before `thread/resume` finishes!
      await new Promise((r) => setTimeout(r, 250));
      expect(readTrace().filter((l) => l.startsWith('tui:start:'))).toHaveLength(2);

      // Signal `reloadDone` -> TUI #3 starts immediately!
      fs.writeFileSync(tf, JSON.stringify({ thread: TID, reloadDone: 'ok-n2' }), 'utf8');
      expect(await waitFor(() => readTrace().filter((l) => l.startsWith('tui:start:')).length >= 3, 5_000)).toBe(true);

      // Clean shutdown: ask the latest fake TUI to exit cleanly (never process.kill by raw PID — Windows PID reuse!)
      fs.writeFileSync(stopTuiFile, '1', 'utf8');
      await hostDone;
      process.exitCode = undefined;
    } finally {
      fs.writeFileSync(stopAllFile, '1', 'utf8');
      if (prevBin === undefined) delete process.env.QED_CODEX_BIN;
      else process.env.QED_CODEX_BIN = prevBin;
    }
  });

  it('ВР1, ВР2, ВР3, ВР4, ВР5, ВР9: stale revert rejected, legacy chatFor fallback, unclosedCall/post-complete compaction, per-prompt developer strip, woke() during rewind, and equal-startedAt turns', async () => {
    // ВР9: readHistory with two turns sharing identical startedAt = 100 (newest-first) returns chronological [turn-1, turn-2]!
    {
      srv.turns = [
        { id: 'turn-2', status: 'completed', startedAt: 100, completedAt: 100 },
        { id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 100 },
      ];
      srv.turnItems = [
        { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'A' }] } },
        { turnId: 'turn-2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'B' }] } },
      ];
      const sTmp = new CodexSession(makeApp(), id, srv.port);
      await sTmp.connect();
      const h1 = await readHistory((m, p) => sTmp.rpc!.request(m, p), TID);
      expect(h1.turns.map((t) => t.id)).toEqual(['turn-1', 'turn-2']);
      srv.turnItems = [];
      const h2 = await readHistory((m, p) => sTmp.rpc!.request(m, p), TID);
      expect(h2.turns.map((t) => t.id)).toEqual(['turn-1', 'turn-2']);
      sTmp.close();
    }

    // ВР1: stale history returned after `thread/revert` returns warning (HTTP 200 preserving user text) instead of silent success!
    {
      const { s } = await bootedSession();
      try {
        srv.staleAfterRevert = true;
        const rw = await s.rewind('u2', false);
        expect(rw.warning).toMatch(/разговор откачен, но лента чата не обновилась/);
      } finally {
        srv.staleAfterRevert = false;
        s.close();
      }
    }

    // ВР3: probe.unclosedCall in V7 preloaded check throws 409 (NEVER returns noop!)
    {
      const unclosedRows = [
        line(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: dir }),
        line(1, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        line(2, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] } }),
        line(3, 'response_item', { type: 'function_call', id: 'call_open', call_id: 'call_open', name: 'exec_command', arguments: '{}' }),
        line(4, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'm1', text: 'partial' } }),
        line(5, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }),
        line(6, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
      ];
      fs.writeFileSync(rolloutPath, `${unclosedRows.join('\n')}\n`, 'utf8');
      const { s, chat } = await bootedSession();
      try {
        srv.turns = [{ id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 }];
        srv.turnItems = [
          { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hi' }] } },
          { turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'partial', phase: 'final_answer' } },
        ];
        await chat.setThread(TID);
        await expect(s.rewind('m1', false)).rejects.toThrow(/незавершённый вызов инструмента/);
      } finally {
        s.close();
      }
    }

    // ВР4: per-prompt QED developer hook right before turn-2 routes `before-turn` through rolloutcut (NOT thread/revert)!
    {
      const devRows = [
        line(0, 'session_meta', { id: TID, history_mode: 'paginated', cwd: dir }),
        line(1, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        line(2, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } }),
        line(3, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'AgentMessage', id: 'm1', text: 'ans1' } }),
        line(4, 'response_item', { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'ans1' }] }),
        line(5, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
        line(6, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'QED: это сообщение пришло с телефона' }] }),
        line(7, 'event_msg', { type: 'task_started', turn_id: 'turn-2' }),
        line(8, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } }),
        line(9, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'AgentMessage', id: 'm2', text: 'ans2' } }),
        line(10, 'event_msg', { type: 'task_complete', turn_id: 'turn-2' }),
      ];
      fs.writeFileSync(rolloutPath, `${devRows.join('\n')}\n`, 'utf8');
      const { s, chat } = await bootedSession();
      try {
        srv.turns = [
          { id: 'turn-2', status: 'completed', startedAt: 200, completedAt: 210 },
          { id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 },
        ];
        srv.turnItems = [
          { turnId: 'turn-1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } },
          { turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: 'ans1', phase: 'final_answer' } },
          { turnId: 'turn-2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } },
          { turnId: 'turn-2', item: { type: 'agentMessage', id: 'm2', text: 'ans2', phase: 'final_answer' } },
        ];
        await chat.setThread(TID);
        let cutCount = 0;
        const revertsBefore = srv.of('thread/revert').length;
        s.hostOps = fakeHostOps({
          onServerStart: () => {
            cutCount++;
            srv.turns = [{ id: 'turn-1', status: 'completed', startedAt: 100, completedAt: 110 }];
            srv.turnItems = srv.turnItems.filter((e) => (e as { turnId: string }).turnId === 'turn-1');
          },
        });
        await s.rewind('u2', false);
        expect(cutCount).toBe(1);
        expect(srv.of('thread/revert')).toHaveLength(revertsBefore);
        const branch = readThreadRolloutPath(home, TID)!;
        const meta = JSON.parse(fs.readFileSync(branch, 'utf8').split('\n')[0]);
        // Cut stops at ordinal 5 (end_ordinal_exclusive = 6), stripping developer hook at ordinal 6!
        expect(meta.payload.history_base.end_ordinal_exclusive).toBe(6);
      } finally {
        s.close();
      }
    }

    // ВР5: woke() firing while `stopped` during a rewind MUST NOT inject LIMIT_BACK_NOTE or start an unexpected turn!
    {
      setupPaginatedRollout();
      let wakeFn: (() => void) | null = null;
      const appWithSleep: CodexApp = {
        ...makeApp(),
        sleepHold: (_sid, respond) => {
          wakeFn = respond;
          return { drop: () => (wakeFn = null) };
        },
      };
      setupTwoTurnServerHistory();
      const s = new CodexSession(appWithSleep, id, srv.port);
      const chat = new CodexChat({ file: 'codex:vr5', cwd: dir, onOps: () => undefined, source: s.source, thread: null });
      s.bindChat(chat);
      await chat.start();
      await s.connect();
      await s.begin({ cwd: dir }, { thread: TID });
      await chat.readNow();
      try {
        // Put session into limit-sleep state (`limitStop = true` + `sleepWait` registered)
        (s as unknown as { limitStop: boolean }).limitStop = true;
        s.sleepBegan();
        expect(wakeFn).toBeTypeOf('function');

        const turnsBefore = srv.of('turn/start').length;
        const injectsBefore = srv.of('thread/inject_items').length;
        s.hostOps = fakeHostOps({
          stopAck: () => {
            // Fire limit wake-up RIGHT WHILE host is stopped mid-rewind!
            wakeFn?.();
            return { ok: true };
          },
          onServerStart: () => {
            srv.turnItems = srv.turnItems.filter((e) => !['u2-steer', 'fc-b', 'm2-end'].includes((e as { item: { id: string } }).item.id));
          },
        });
        await s.rewind('m2-mid', false);
        // Drain lifecycle queue
        await new Promise((r) => setTimeout(r, 80));
        expect(srv.of('turn/start')).toHaveLength(turnsBefore);
        const newInjects = srv.of('thread/inject_items').slice(injectsBefore);
        expect(newInjects.some((c) => JSON.stringify(c.params).includes(LIMIT_BACK_NOTE))).toBe(false);
      } finally {
        s.close();
      }
    }

    // ВР2: CodexSessions.chatFor falls back to classic legacy rolloutToHistory when `thread/items/list` fails on a legacy thread!
    {
      const LEG_TID = 'dddddddd-0000-4000-8000-000000500096';
      const legPath = path.join(path.dirname(rolloutPath), `rollout-2026-12-18T12-20-00-${LEG_TID}.jsonl`);
      const classicLegacy = [
        line(null, 'session_meta', { id: LEG_TID, history_mode: 'legacy', cwd: dir }),
        line(null, 'event_msg', { type: 'task_started', turn_id: 't-leg' }),
        line(null, 'event_msg', { type: 'user_message', message: 'Вопрос из legacy' }),
        line(null, 'response_item', { type: 'message', id: 'a-leg', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ из legacy' }] }),
        line(null, 'event_msg', { type: 'task_complete', turn_id: 't-leg' }),
      ];
      fs.writeFileSync(legPath, `${classicLegacy.join('\n')}\n`, 'utf8');
      srv.itemsListFails = true;
      const sessions = new CodexSessions(makeApp());
      const s = sessions.create(id, srv.port);
      await s.connect();
      await s.rejoin(LEG_TID);
      const chat = sessions.chatFor({ file: `codex:${id}`, cwd: dir, onOps: () => undefined }, () => ({ ...info, codex_thread: LEG_TID }))!;
      try {
        await chat.start();
        expect(chat.items().map((i) => `${i.kind}:${i.kind === 'user' || i.kind === 'text' ? i.text : ''}`)).toEqual([
          'user:Вопрос из legacy',
          'text:Ответ из legacy',
        ]);
      } finally {
        chat.stop();
        sessions.dispose();
        srv.itemsListFails = false;
      }
    }

    // UI2: App.rewindDriven checks open questions AND target lookup ONLY in the current conversation (after latest `clear`)!
    {
      const itemsWithClear: ChatItem[] = [
        { kind: 'user', id: 'old-u', at: '', text: 'старый разговор' },
        { kind: 'question', id: 'old-q', at: '', questions: [{ question: 'Старый вопрос?', header: 'Q', options: [], multiSelect: false }], ask: 'stale-ask' },
        { kind: 'note', id: 'clear:new', at: '', note: 'clear', text: 'Новый разговор' },
        { kind: 'user', id: 'new-u', at: '', text: 'новый разговор' },
        { kind: 'text', id: 'new-t', at: '', text: 'ответ нового' },
      ];
      let rewoundTo = '';
      const fakeHost: RewindDrivenHost = {
        chatInputBlock: () => null,
        sessions: { get: () => ({ session_id: id, agent: 'codex', state: 'waiting' } as SessionInfo) },
        chat: { items: () => itemsWithClear, readNow: async () => undefined },
        agents: {
          of: () =>
            ({
              has: () => true,
              turnOf: (_owner: string, itemId: string) => (itemId === 'new-u' ? 't-new' : null),
              rewind: async (_owner: string, to: string) => {
                rewoundTo = to;
                return { files: false, kept: [] };
              },
            }) as unknown as ReturnType<RewindDrivenHost['agents']['of']>,
        },
        log: () => undefined,
      };
      const callRewindDriven = (to: string) => rewindDrivenSession(fakeHost, id, to, false);

      // 1) Open question BEFORE `clear` does NOT block rewinding `new-t` AFTER `clear`!
      const res = await callRewindDriven('new-t');
      expect(res).toEqual({ text: '', files: false });
      expect(rewoundTo).toBe('new-t');

      // 2) Rewinding to `old-u` BEFORE `clear` is rejected with 409!
      await expect(callRewindDriven('old-u')).rejects.toThrow(/уже не откатить|не в разговоре|нет в разговоре|ушло/i);

      // 3) Open question AFTER `clear` DOES block rewinding with 409!
      itemsWithClear.push({ kind: 'question', id: 'new-q', at: '', questions: [{ question: 'Новый вопрос?', header: 'Q', options: [], multiSelect: false }], ask: 'live-ask' });
      await expect(callRewindDriven('new-t')).rejects.toThrow(/ждёт ответ на вопрос/);
    }
  });

  it('Round 3 (КР2, КР3, КР4 heartbeat, ВР1 warning+text, ВР5 deliveringParked): covers all 6 Codex/App edge cases', async () => {
    // 1) КР2 Subcase A: native `thread/revert` switches SQLite to a new branch AND THEN RPC disconnects/throws ->
    // working files MUST NOT be rolled back to dropped state `new-b`!
    {
      const { s } = await bootedSession();
      const bPath = path.join(dir, 'b.txt');
      const aPath = path.join(dir, 'a.txt');
      const minePath = path.join(dir, 'mine.txt');
      fs.writeFileSync(aPath, 'new-a\n');
      fs.writeFileSync(bPath, 'new-b\n');
      fs.writeFileSync(minePath, 'new-m\n');
      const newBranch = path.join(path.dirname(rolloutPath), `rollout-2026-12-18T12-30-00-${TID}_dddddddd-0000-4000-8000-000000500097.jsonl`);
      fs.writeFileSync(newBranch, '{}\n');
      try {
        srv.onRevert = () => {
          const db = new DatabaseSync(stateDb);
          db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(newBranch, TID);
          db.close();
          srv.revertError = 'соединение с Codex закрыто';
        };
        await expect(s.rewind('u2', true)).rejects.toThrow(/разговор урезан/);
        // Files MUST stay reverted (`old-b\n`), matching SQLite's new branch!
        expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
        expect(fs.existsSync(hostFiles(id).rewind)).toBe(false);
      } finally {
        srv.onRevert = undefined;
        srv.revertError = null;
        s.close();
      }
    }

    // 2) КР2 Subcase B: legacy double-fault (projection clear fails + restore copy fails) preserves `unknown` cutState,
    // does NOT roll working files back, and keeps `.rewind.json` on disk!
    {
      fs.rmSync(stateDb, { force: true });
      const bPath = path.join(dir, 'b.txt');
      fs.writeFileSync(bPath, 'new-b\n');
      const legRows = [
        line(null, 'session_meta', { id: TID, history_mode: 'legacy', cwd: dir }),
        line(null, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
        line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } }),
        line(null, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }),
        line(null, 'event_msg', { type: 'task_started', turn_id: 'turn-2' }),
        line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } }),
        line(null, 'event_msg', { type: 'item_completed', turn_id: 'turn-2', item: { type: 'FileChange', id: 'fc-b', status: 'completed', changes: { [bPath]: { type: 'update', unified_diff: '@@ -1 +1 @@\n-old-b\n+new-b\n' } } } }),
        line(null, 'event_msg', { type: 'task_complete', turn_id: 'turn-2' }),
      ];
      fs.writeFileSync(rolloutPath, `${legRows.join('\n')}\n`, 'utf8');
      const brokenHistDb = path.join(home, 'thread_history_1.sqlite');
      {
        const db = new DatabaseSync(brokenHistDb);
        db.exec('CREATE TABLE thread_turns (thread_id TEXT NOT NULL);');
        db.close();
      }
      const { s } = await bootedSession();
      const origCopy = fs.promises.copyFile.bind(fs.promises);
      let copyCalls = 0;
      const spy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (...args) => {
        copyCalls++;
        if (copyCalls === 2) throw new Error('EPERM restore failed');
        return origCopy(...args);
      });
      try {
        srv.revertError = 'thread/revert only supports paginated threads';
        srv.itemsListFails = true;
        s.hostOps = fakeHostOps();
        await expect(s.rewind('u2', true)).rejects.toThrow(/состояние отката Codex не определено/);
        // b.txt MUST NOT be blindly overwritten back to `new-b\n` while disk rollout stayed cut,
        // and `.rewind.json` MUST be updated to `phase: 'unknown'`!
        expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
        expect(fs.existsSync(hostFiles(id).rewind)).toBe(true);
        const recAfterFault = JSON.parse(fs.readFileSync(hostFiles(id).rewind, 'utf8')) as { phase: string };
        expect(recAfterFault.phase).toBe('unknown');

        // Round 4 regression: subsequent `recoverInterruptedRewind()` AND `CodexSessions.rejoin()` MUST NOT
        // treat the `unknown` journal as `phase: 'files'` — `b.txt` MUST stay `old-b\n` and `.rewind.json` MUST remain!
        const logs: string[] = [];
        await recoverInterruptedRewind(id, (line) => logs.push(line));
        expect(logs.some((l) => /неопределённым состоянием/.test(l))).toBe(true);
        expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
        expect(fs.existsSync(hostFiles(id).rewind)).toBe(true);

        const reg = new CodexSessions(makeApp());
        try {
          await reg.rejoin(id, srv.port, TID);
          expect(fs.readFileSync(bPath, 'utf8')).toBe('old-b\n');
          expect(fs.existsSync(hostFiles(id).rewind)).toBe(true);
          expect((JSON.parse(fs.readFileSync(hostFiles(id).rewind, 'utf8')) as { phase: string }).phase).toBe('unknown');
        } finally {
          reg.dispose();
        }
      } finally {
        spy.mockRestore();
        srv.revertError = null;
        srv.itemsListFails = false;
        fs.rmSync(brokenHistDb, { force: true });
        fs.rmSync(hostFiles(id).rewind, { force: true });
        s.close();
      }
    }

    // 3) КР3: ENOSPC writing `.rewind.json` aborts BEFORE `writeRestore` mutates any working file!
    {
      setupPaginatedRollout();
      const { s } = await bootedSession();
      const bPath = path.join(dir, 'b.txt');
      const minePath = path.join(dir, 'mine.txt');
      fs.writeFileSync(bPath, 'new-b\n');
      fs.writeFileSync(minePath, 'new-m\n');
      try {
        s.hostOps = fakeHostOps({
          writeRecovery: () => {
            const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
            err.code = 'ENOSPC';
            throw err;
          },
        });
        await expect(s.rewind('m2-mid', true)).rejects.toThrow(/не удалось записать журнал восстановления.*ENOSPC/);
        // Working files MUST be 100% untouched!
        expect(fs.readFileSync(bPath, 'utf8')).toBe('new-b\n');
        expect(fs.readFileSync(minePath, 'utf8')).toBe('new-m\n');
      } finally {
        s.close();
      }
    }

    // 4) КР4 heartbeat: long `applyCut` (550ms > 250ms stopHoldMs) + long `resume` (550ms > 250ms serverHoldMs) keep
    // exact strict order `cutRename -> server #2 -> resume -> TUI #2` without premature timer takeover!
    {
      const traceFile = path.join(dir, 'hb-trace.log');
      const stopTuiFile = path.join(dir, 'hb-stop-tui');
      const stopAllFile = path.join(dir, 'hb-stop-all');
      const fakeBin = path.join(dir, 'fake-codex-hb.mjs');
      fs.writeFileSync(
        fakeBin,
        [
          `import fs from 'node:fs';`,
          `const args = process.argv.slice(2);`,
          `const trace = ${JSON.stringify(traceFile)};`,
          `const stopTui = ${JSON.stringify(stopTuiFile)};`,
          `const stopAll = ${JSON.stringify(stopAllFile)};`,
          `const isServer = args[0] === 'app-server';`,
          `fs.appendFileSync(trace, (isServer ? 'server:start:' : 'tui:start:') + process.pid + '\\n');`,
          `setInterval(() => { if (fs.existsSync(stopAll) || (!isServer && fs.existsSync(stopTui))) process.exit(0); }, 20);`,
        ].join('\n'),
        'utf8',
      );
      const specPath = path.join(dir, 'hb.spec.json');
      const tf = path.join(dir, 'hb.thread.json');
      const af = ackFileOf(tf);
      fs.writeFileSync(tf, JSON.stringify({ thread: TID }), 'utf8');
      fs.writeFileSync(specPath, JSON.stringify({ port: 45129, threadFile: tf, serverArgs: [], tuiArgs: [], log: path.join(dir, 'hb.log') }), 'utf8');
      const prevBin = process.env.QED_CODEX_BIN;
      process.env.QED_CODEX_BIN = fakeBin;
      const readTrace = () => (fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean) : []);
      const hostDone = runCodexHost(specPath, { stopHoldMs: 600, serverHoldMs: 600 });
      let hbStop: ReturnType<typeof setInterval> | null = null;
      let hbSrv: ReturnType<typeof setInterval> | null = null;
      try {
        // Wait for both initial processes: server #1 and tui #1 start concurrently and may log in either order under load
        expect(
          await waitFor(() => {
            const lines = readTrace();
            return lines.filter((l) => l.startsWith('server:start:')).length >= 1 && lines.filter((l) => l.startsWith('tui:start:')).length >= 1;
          }, 5_000),
        ).toBe(true);
        const nonce = 'hb-nonce-1';
        fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: nonce, phase: 'stop', ts: Date.now() } }), 'utf8');
        hbStop = setInterval(() => {
          fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: nonce, phase: 'stop', ts: Date.now() } }), 'utf8');
        }, 100);
        expect(await waitFor(() => readHostAck(af)?.stopped === nonce, 5_000)).toBe(true);

        // Long cut (950ms > 600ms stopHoldMs) with 100ms heartbeats: server #2 MUST NOT start until cut finishes!
        await new Promise((r) => setTimeout(r, 950));
        clearInterval(hbStop);
        hbStop = null;
        fs.appendFileSync(traceFile, 'cutRename\n');
        expect(readTrace().filter((l) => l.startsWith('server:start:'))).toHaveLength(1);
        expect(readHostAck(af)?.errorId).toBeUndefined();

        // Transition to `server` phase and start heartbeats BEFORE waiting on child node boot under full-suite load!
        fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: nonce, phase: 'server', ts: Date.now() } }), 'utf8');
        hbSrv = setInterval(() => {
          fs.writeFileSync(tf, JSON.stringify({ thread: TID, reload: { id: nonce, phase: 'server', ts: Date.now() } }), 'utf8');
        }, 100);
        expect(await waitFor(() => readHostAck(af)?.server === nonce, 5_000)).toBe(true);
        expect(await waitFor(() => readTrace().filter((l) => l.startsWith('server:start:')).length >= 2, 5_000)).toBe(true);

        // Long resume (950ms > 600ms serverHoldMs) with 100ms heartbeats: TUI #2 MUST NOT spawn early!
        await new Promise((r) => setTimeout(r, 950));
        clearInterval(hbSrv);
        hbSrv = null;
        expect(readTrace().filter((l) => l.startsWith('tui:start:'))).toHaveLength(1);
        fs.appendFileSync(traceFile, 'resumeDone\n');
        fs.writeFileSync(tf, JSON.stringify({ thread: TID, reloadDone: nonce }), 'utf8');
        expect(await waitFor(() => readTrace().filter((l) => l.startsWith('tui:start:')).length >= 2, 5_000)).toBe(true);

        const events = readTrace();
        const srvIndices = events.flatMap((l, i) => (l.startsWith('server:start:') ? [i] : []));
        const tuiIndices = events.flatMap((l, i) => (l.startsWith('tui:start:') ? [i] : []));
        const idxCut = events.indexOf('cutRename');
        const idxSrv2 = srvIndices[1] ?? -1;
        const idxRes = events.indexOf('resumeDone');
        const idxTui2 = tuiIndices[1] ?? -1;
        expect(srvIndices).toHaveLength(2);
        expect(tuiIndices).toHaveLength(2);
        expect(idxCut).toBeGreaterThan(-1);
        expect(idxSrv2).toBeGreaterThan(idxCut);
        expect(idxRes).toBeGreaterThan(idxSrv2);
        expect(idxTui2).toBeGreaterThan(idxRes);

        fs.writeFileSync(stopTuiFile, '1', 'utf8');
        await hostDone;
        process.exitCode = undefined;
      } finally {
        fs.writeFileSync(stopAllFile, '1', 'utf8');
        if (hbStop) clearInterval(hbStop);
        if (hbSrv) clearInterval(hbSrv);
        if (prevBin === undefined) delete process.env.QED_CODEX_BIN;
        else process.env.QED_CODEX_BIN = prevBin;
      }
    }

    // 5) ВР1 in App.rewindDriven: when driver returns `{ files: false, kept: [], warning }`, HTTP 200 STILL returns
    // the deleted user message's `text` AND `warning` so the user never loses their typed text!
    {
      const items: ChatItem[] = [
        { kind: 'user', id: 'u-keep-text', at: '', text: 'важный текст пользователя' },
        { kind: 'text', id: 'a-1', at: '', text: 'ответ' },
      ];
      const fakeHost: RewindDrivenHost = {
        chatInputBlock: () => null,
        sessions: { get: () => ({ session_id: id, agent: 'codex', state: 'waiting' } as SessionInfo) },
        chat: { items: () => items, readNow: async () => undefined },
        agents: {
          of: () =>
            ({
              has: () => true,
              turnOf: () => 't-1',
              rewind: async () => ({ files: false, kept: [], warning: 'разговор откачен, но лента чата не обновилась → обнови страницу' }),
            }) as unknown as ReturnType<RewindDrivenHost['agents']['of']>,
        },
        log: () => undefined,
      };
      const r = await rewindDrivenSession(fakeHost, id, 'u-keep-text', false);
      expect(r).toEqual({
        text: 'важный текст пользователя',
        files: false,
        warning: 'разговор откачен, но лента чата не обновилась → обнови страницу',
      });
    }

    // 6) ВР5 deliveringParked: when woke() queues a parked user message into `lifecycle`, `hasPendingInput()` stays
    // true until delivery completes so rewind refuses with 409 instead of dropping the user's message!
    {
      setupPaginatedRollout();
      let wakeFn: (() => void) | null = null;
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => (releaseGate = r));
      const appSleep: CodexApp = {
        ...makeApp(),
        sleepHold: (_sid, respond) => {
          wakeFn = respond;
          return { drop: () => (wakeFn = null) };
        },
      };
      setupTwoTurnServerHistory();
      const s = new CodexSession(appSleep, id, srv.port);
      const chat = new CodexChat({ file: 'codex:vr5b', cwd: dir, onOps: () => undefined, source: s.source, thread: null });
      s.bindChat(chat);
      await chat.start();
      await s.connect();
      await s.begin({ cwd: dir }, { thread: TID });
      await chat.readNow();
      try {
        const turnsBefore = srv.of('turn/start').length;
        // Park a real user message while limit gate is sleeping
        await s.send('важное отложенное сообщение', []);
        expect(s.hasPendingInput()).toBe(true);
        expect(wakeFn).toBeTypeOf('function');

        // Hold the session's lifecycle queue briefly so woke() finishes synchronously BEFORE delivery executes!
        (s as unknown as { queue: Promise<unknown> }).queue = gate;
        wakeFn!();
        // Even though `parked` array was moved to lifecycle, `hasPendingInput()` MUST STILL BE TRUE!
        expect(s.hasPendingInput()).toBe(true);
        await expect(s.rewind('m2-mid', false)).rejects.toThrow(/отложенное сообщение/);

        // Release queue -> user's message MUST be delivered via turn/start (never lost)!
        releaseGate();
        expect(await waitFor(() => srv.of('turn/start').length === turnsBefore + 1, 3_000)).toBe(true);
        expect(JSON.stringify(srv.of('turn/start').at(-1)!.params)).toContain('важное отложенное сообщение');
        expect(await waitFor(() => !s.hasPendingInput(), 3_000)).toBe(true);
      } finally {
        releaseGate();
        s.close();
      }
    }
  });
});

describe('CodexDriver.spawn serverArgs vs tuiArgs separation (T-339)', () => {
  let dir: string;
  let codexHomeDir: string;
  let prevCodexHome: string | undefined;
  let prevCodexBin: string | undefined;
  const createdIds: string[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-t339-'));
    codexHomeDir = path.join(dir, 'codex-home');
    fs.mkdirSync(codexHomeDir, { recursive: true });
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), '[mcp_servers.legacy_tool]\ncommand = "node"\n', 'utf8');
    prevCodexHome = process.env.CODEX_HOME;
    prevCodexBin = process.env.QED_CODEX_BIN;
    process.env.CODEX_HOME = codexHomeDir;
    createdIds.length = 0;
  });

  afterEach(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevCodexBin === undefined) delete process.env.QED_CODEX_BIN;
    else process.env.QED_CODEX_BIN = prevCodexBin;
    for (const sid of createdIds) {
      for (const f of Object.values(hostFiles(sid))) fs.rmSync(f, { force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeTestSettings(perms: 'safe' | 'full'): string {
    const file = path.join(dir, `settings-${perms}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        agent_permissions: perms,
        blocked_mcps: ['legacy_tool'],
        providers: [
          {
            id: 'demo1',
            name: 'Demo',
            base_url: 'https://api.example.test/v1',
            format: 'openai-responses',
            key_hint: '****',
            models: [{ id: 'demo-model', name: 'Demo Model', levels: [] }],
          },
        ],
      }),
      'utf8',
    );
    return file;
  }

  function makeFakeDriverEnv(settingsFile: string) {
    let spawnedSpec = '';
    const startedParams: Array<{ id: string; params: Record<string, unknown> }> = [];
    const sessions = {
      create: () => undefined,
      start: async (id: string, params: Record<string, unknown>) => {
        startedParams.push({ id, params });
      },
      close: () => undefined,
    } as unknown as CodexSessions;
    const fakeApp = {
      settingsFile,
      port: 4242,
      log: () => undefined,
      toast: () => undefined,
      subagents: { trackOpening: vi.fn() },
      sessions: { register: () => undefined, markSpawnError: () => undefined },
      pty: {
        spawn: (o: { args: string[] }) => {
          const i = o.args.indexOf('--spec');
          if (i >= 0) spawnedSpec = o.args[i + 1] ?? '';
          return { pid: 12345 };
        },
        isLive: () => true,
      },
      ptyMeta: () => ({}),
      persistSession: () => undefined,
      publish: () => undefined,
      startChat: () => undefined,
      rolesPromptOf: () => undefined,
    } as unknown as App;
    return { driver: new CodexDriver(sessions), fakeApp, specPath: () => spawnedSpec, startedParams };
  }

  it.each([
    { perms: 'safe' as const, sandbox: 'workspace-write', approval: 'on-request', preapproveMcp: false },
    { perms: 'full' as const, sandbox: 'danger-full-access', approval: 'never', preapproveMcp: true },
  ])('interactive $perms session keeps permission & MCP flags in serverArgs and only TUI_ARGS + providers in tuiArgs', async ({ perms, sandbox, approval, preapproveMcp }) => {
    const sid = `t339-${perms}-${process.pid}`;
    createdIds.push(sid);
    const { driver, fakeApp, specPath, startedParams } = makeFakeDriverEnv(writeTestSettings(perms));
    const info: SessionInfo = {
      session_id: sid,
      task: 'T-339',
      state: 'starting',
      started: '',
      updated: '',
      cwd: dir,
      cols: 80,
      rows: 24,
      worktree: false,
      agent: 'codex',
    };
    const ok = await driver.spawn(fakeApp, dir, info, {}, 'тест');
    expect(ok).toBe(true);
    const spec = readSpec(specPath());
    expect(spec.headless).toBeUndefined();

    // serverArgs: providers + sandbox_mode + approval_policy + blocked MCP + QED MCP
    expect(spec.serverArgs).toContain('model_providers.qed-demo1.name="Demo"');
    expect(spec.serverArgs).toContain(`sandbox_mode="${sandbox}"`);
    expect(spec.serverArgs).toContain(`approval_policy="${approval}"`);
    expect(spec.serverArgs).toContain('mcp_servers.legacy_tool.enabled=false');
    expect(spec.serverArgs).toContain(`mcp_servers.qed.url="http://127.0.0.1:4242/mcp?session=${sid}"`);
    expect(spec.serverArgs).toContain('mcp_servers.qed.enabled=true');
    if (preapproveMcp) expect(spec.serverArgs).toContain('mcp_servers.qed.tools.call_agent.approval_mode="approve"');
    else expect(spec.serverArgs.join(' ')).not.toContain('approval_mode');

    // tuiArgs: ONLY TUI_ARGS + provider overrides — never permission overrides or server MCP flags
    expect(spec.tuiArgs.slice(0, TUI_ARGS.length)).toEqual(TUI_ARGS);
    expect(spec.tuiArgs).toContain('model_providers.qed-demo1.name="Demo"');
    expect(spec.tuiArgs.join(' ')).not.toMatch(/sandbox_mode|approval_policy|mcp_servers/);

    // RPC thread params retain exact sandbox mode
    expect(startedParams).toHaveLength(1);
    expect(startedParams[0].params.sandbox).toBe(sandbox);
  });

  it('headless read-only subagent enforces read-only permissions and disabled MCPs in serverArgs even when settings are full', async () => {
    const fakeBin = path.join(dir, 'fake-mcp-list.mjs');
    const argvFile = path.join(dir, 'ro-argv.json');
    fs.writeFileSync(
      fakeBin,
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));`,
        `const rows = args.includes('features.plugins=false') ? [{ name: 'demo_mcp' }] : [{ name: 'codex_app' }, { name: 'demo_mcp' }];`,
        `console.log(JSON.stringify(rows));`,
      ].join('\n'),
      'utf8',
    );
    process.env.QED_CODEX_BIN = fakeBin;
    const sid = `t339-ro-${process.pid}`;
    createdIds.push(sid);
    const { driver, fakeApp, specPath, startedParams } = makeFakeDriverEnv(writeTestSettings('full'));
    const info: SessionInfo = {
      session_id: sid,
      task: null,
      state: 'starting',
      started: '',
      updated: '',
      cwd: dir,
      cols: 80,
      rows: 24,
      worktree: false,
      agent: 'codex',
      parent_session: 'aaaaaaaa-0000-4000-8000-000000000001',
      subagent_depth: 1,
    };
    const ok = await driver.spawn(fakeApp, dir, info, { sandbox: 'read-only', headless: true }, 'субагент');
    expect(ok).toBe(true);
    expect(fakeApp.subagents.trackOpening).toHaveBeenCalledWith(expect.any(Promise));
    expect(JSON.parse(fs.readFileSync(argvFile, 'utf8'))).toEqual([...CODEX_READONLY_FEATURE_FLAGS, 'mcp', 'list', '--json']);
    const spec = readSpec(specPath());
    expect(spec.headless).toBe(true);
    expect(spec.serverArgs).toContain('sandbox_mode="read-only"');
    expect(spec.serverArgs).toContain('approval_policy="on-request"');
    expect(spec.serverArgs).toContain('mcp_servers.demo_mcp.enabled=false');
    expect(spec.serverArgs).not.toContain('mcp_servers.codex_app.enabled=false');
    // T-391: read-only child exposes ONLY the upward-only `reply_to_parent` MCP tool (no spawn/write/attach tools)
    expect(spec.serverArgs.join(' ')).toContain('mcp_servers.qed.tools.reply_to_parent.approval_mode="approve"');
    expect(spec.serverArgs.join(' ')).not.toMatch(/mcp_servers\.qed\.tools\.(?:call_agent|start_agent|attach_file|close_chat)\./);
    expect(spec.tuiArgs.slice(0, TUI_ARGS.length)).toEqual(TUI_ARGS);
    expect(spec.tuiArgs).toContain('model_providers.qed-demo1.name="Demo"');
    expect(spec.tuiArgs.join(' ')).not.toMatch(/sandbox_mode|approval_policy|mcp_servers/);
    expect(startedParams[0].params.sandbox).toBe('read-only');
  });

  it('T-430: CodexDriver.spawn passes isolated account CODEX_HOME env to disabledMcpArgs instead of process.env', async () => {
    const isolatedHome = path.join(dir, 'isolated-codex-home');
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(path.join(isolatedHome, 'config.toml'), '[mcp_servers.isolated_tool]\ncommand = "node"\n', 'utf8');
    const settingsFile = path.join(dir, 'settings-isolated.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        agent_permissions: 'full',
        blocked_mcps: ['legacy_tool', 'isolated_tool'],
      }),
      'utf8',
    );
    const sid = `t430-iso-${process.pid}`;
    createdIds.push(sid);
    const { driver, fakeApp, specPath } = makeFakeDriverEnv(settingsFile);
    (fakeApp as unknown as { accounts: unknown }).accounts = {
      resolveForLaunch: async () => ({
        accountId: 'acc-isolated',
        account: null,
        env: { CODEX_HOME: isolatedHome },
      }),
    };
    const info: SessionInfo = {
      session_id: sid,
      task: null,
      state: 'starting',
      started: '',
      updated: '',
      cwd: dir,
      cols: 80,
      rows: 24,
      worktree: false,
      agent: 'codex',
    };
    const ok = await driver.spawn(fakeApp, dir, info, {}, 'тест');
    expect(ok).toBe(true);
    const spec = readSpec(specPath());
    expect(spec.serverArgs).toContain('mcp_servers.isolated_tool.enabled=false');
    expect(spec.serverArgs).not.toContain('mcp_servers.legacy_tool.enabled=false');
    expect(spec.serverArgs).toContain('cli_auth_credentials_store="file"');
  });

  it('runCodexHost passes serverArgs only to app-server and tuiArgs only to resume --remote across start, thread switch and reload', async () => {
    const logFile = path.join(dir, 'argv.jsonl');
    const stopTuiFile = path.join(dir, 'argv-stop-tui');
    const stopAllFile = path.join(dir, 'argv-stop-all');
    const fakeBin = path.join(dir, 'fake-codex-argv.mjs');
    fs.writeFileSync(
      fakeBin,
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `const kind = args[0] === 'app-server' ? 'server' : 'tui';`,
        `const stopTui = ${JSON.stringify(stopTuiFile)};`,
        `const stopAll = ${JSON.stringify(stopAllFile)};`,
        `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind, pid: process.pid, args }) + '\\n');`,
        `setInterval(() => { if (fs.existsSync(stopAll) || (kind === 'tui' && fs.existsSync(stopTui))) process.exit(0); }, 20);`,
      ].join('\n'),
      'utf8',
    );
    process.env.QED_CODEX_BIN = fakeBin;

    const sid = `t339-host-${process.pid}`;
    createdIds.push(sid);
    const providerArgs = ['-c', 'model_providers.qed-demo1.name="Demo"'];
    const serverArgs = [
      ...providerArgs,
      '-c', 'sandbox_mode="workspace-write"',
      '-c', 'approval_policy="on-request"',
      '-c', 'mcp_servers.qed.enabled=true',
    ];
    const specPath = writeHostSpec(sid, 45133, serverArgs, { tuiArgs: providerArgs });
    const tf = hostFiles(sid).thread;
    const af = ackFileOf(tf);
    fs.writeFileSync(tf, JSON.stringify({ thread: 'thr-1' }), 'utf8');

    const readEvents = () => {
      if (!fs.existsSync(logFile)) return [];
      const out: Array<{ kind: string; pid: number; args: string[] }> = [];
      for (const l of fs.readFileSync(logFile, 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try {
          out.push(JSON.parse(l) as { kind: string; pid: number; args: string[] });
        } catch {
          /* partial write */
        }
      }
      return out;
    };

    const hostDone = runCodexHost(specPath);
    try {
      // 1) Initial attach
      expect(await waitFor(() => readEvents().filter((e) => e.kind === 'server').length >= 1 && readEvents().filter((e) => e.kind === 'tui').length >= 1, 10_000)).toBe(true);
      // 2) Thread switch (/new)
      fs.writeFileSync(tf, JSON.stringify({ thread: 'thr-2' }), 'utf8');
      expect(await waitFor(() => readEvents().filter((e) => e.kind === 'tui').length >= 2, 10_000)).toBe(true);
      // 3) Two-phase reload
      fs.writeFileSync(tf, JSON.stringify({ thread: 'thr-2', reload: { id: 'r1', phase: 'stop', ts: Date.now() } }), 'utf8');
      expect(await waitFor(() => readHostAck(af)?.stopped === 'r1', 10_000)).toBe(true);
      fs.writeFileSync(tf, JSON.stringify({ thread: 'thr-2', reload: { id: 'r1', phase: 'server', ts: Date.now() } }), 'utf8');
      expect(await waitFor(() => readHostAck(af)?.server === 'r1', 10_000)).toBe(true);
      expect(await waitFor(() => readEvents().filter((e) => e.kind === 'server').length >= 2, 10_000)).toBe(true);
      fs.writeFileSync(tf, JSON.stringify({ thread: 'thr-2', reloadDone: 'r1' }), 'utf8');
      expect(await waitFor(() => readEvents().filter((e) => e.kind === 'tui').length >= 3, 10_000)).toBe(true);

      const events = readEvents();
      const servers = events.filter((e) => e.kind === 'server');
      const tuis = events.filter((e) => e.kind === 'tui');
      expect(servers).toHaveLength(2);
      expect(tuis).toHaveLength(3);
      for (const s of servers) {
        expect(s.args).toEqual(['app-server', '--listen', 'ws://127.0.0.1:45133', ...serverArgs]);
      }
      expect(tuis[0].args).toEqual([...TUI_ARGS, ...providerArgs, 'resume', 'thr-1', '--remote', 'ws://127.0.0.1:45133']);
      expect(tuis[1].args).toEqual([...TUI_ARGS, ...providerArgs, 'resume', 'thr-2', '--remote', 'ws://127.0.0.1:45133']);
      expect(tuis[2].args).toEqual([...TUI_ARGS, ...providerArgs, 'resume', 'thr-2', '--remote', 'ws://127.0.0.1:45133']);
      for (const t of tuis) {
        expect(t.args.join(' ')).not.toMatch(/sandbox_mode|approval_policy|mcp_servers/);
      }

      // Signal TUI #3 via its own stop file (never process.kill already-exited PIDs — Windows PID reuse kills unrelated tests!)
      fs.writeFileSync(stopTuiFile, '1', 'utf8');
      await hostDone;
      process.exitCode = undefined;
    } finally {
      fs.writeFileSync(stopAllFile, '1', 'utf8');
    }
  });
});

describe('T-348: Codex permission restoration, tightening, and interactive approvals', () => {
  let srv: FakeAppServer;
  let info: SessionInfo;
  let policyCeiling: CodexSandbox;
  let policyChanges: CodexSandbox[];
  let logs: string[];
  const id = 't348-sess-1';

  const makeApp = (overrides: Partial<CodexApp> = {}): CodexApp => ({
    log: (line) => logs.push(line),
    version: '0.1.0',
    info: (sid) => (sid === id ? info : undefined),
    changed: () => undefined,
    hookEnv: () => ({}),
    live: () => true,
    markIdle: () => undefined,
    runHook: async () => ({ context: '', block: null }),
    threadParams: (s) => ({ cwd: s.cwd, sandbox: policyCeiling }),
    policyCeiling: () => policyCeiling,
    onPolicyChanged: (_sid, sb) => policyChanges.push(sb),
    ...overrides,
  });

  beforeEach(async () => {
    srv = new FakeAppServer();
    srv.autoResolveRequests = true;
    await srv.ready();
    policyCeiling = 'workspace-write';
    policyChanges = [];
    logs = [];
    info = {
      session_id: id,
      task: null,
      chat: true,
      state: 'running',
      started: '2026-12-22T10:00:00Z',
      updated: '2026-12-22T10:00:00Z',
      cwd: 'C:/repo',
      cols: 120,
      rows: 30,
      worktree: false,
      agent: 'codex',
      codex_thread: 'thr-1',
    };
  });

  afterEach(async () => {
    await srv.close();
  });

  it('shows commands, v2 file changes (with item/started & patchUpdated diffs), legacy v1 approvals, and permissions on the board; applies decision exactly once', async () => {
    const s = new CodexSession(makeApp(), id, srv.port);
    try {
      await s.connect();
      await s.begin({ cwd: info.cwd, sandbox: 'workspace-write' }, {});

      // 1) Command approval
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } });
      srv.request(101, 'item/commandExecution/requestApproval', {
        kind: 'command',
        threadId: 'thr-1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        command: 'qed device put report.txt --to here',
        cwd: 'C:/repo',
        reason: 'Отправить файл',
        availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
      });
      expect(await waitFor(() => !!info.permission)).toBe(true);
      expect(info.state).toBe('needs_input');
      expect(info.permission?.tool).toBe('Bash');
      expect(info.permission?.detail).toContain('qed device put report.txt --to here');
      expect(s.holdsIdle()).toBe(true);
      expect(s.hasOpenAsk()).toBe(true);
      expect(srv.answers).toHaveLength(0);

      const cmdAsk = info.permission!.ask;
      expect(s.permit(cmdAsk, true)).toBe(true);
      // Second click / concurrent click MUST fail 409 and never send twice!
      expect(() => s.permit(cmdAsk, true)).toThrow(/уже разрешили/);
      await waitFor(() => srv.answers.length === 1);
      expect(srv.answers[0]).toEqual({ id: 101, result: { decision: 'accept' } });
      expect(info.permission).toBeUndefined();
      expect(info.state).toBe('running');

      // 2) File change approval enriched from item/started + item/fileChange/patchUpdated
      srv.note('item/started', {
        threadId: 'thr-1',
        turnId: 'turn-1',
        item: {
          id: 'fc-1',
          type: 'fileChange',
          status: 'inProgress',
          changes: [{ path: 'C:/repo/demo.txt', kind: { type: 'add' }, diff: '+hello\n' }],
        },
      });
      srv.request(102, 'item/fileChange/requestApproval', {
        threadId: 'thr-1',
        turnId: 'turn-1',
        itemId: 'fc-1',
        startedAtMs: Date.now(),
      });
      expect(await waitFor(() => info.permission?.tool === 'Write')).toBe(true);
      expect(info.permission?.title).toBe('demo.txt');
      expect(info.permission?.detail).toContain('новый файл: demo.txt');

      // Patch update refreshes displayed view while held
      srv.note('item/fileChange/patchUpdated', {
        threadId: 'thr-1',
        turnId: 'turn-1',
        itemId: 'fc-1',
        changes: [{ path: 'C:/repo/demo.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b' }],
      });
      expect(await waitFor(() => info.permission?.tool === 'Edit')).toBe(true);
      expect(info.permission?.detail).toContain('+b');

      const fcAsk = info.permission!.ask;
      expect(s.permit(fcAsk, false)).toBe(true);
      expect(() => s.permit(fcAsk, false)).toThrow(/уже запретили/);
      await waitFor(() => srv.answers.length === 2);
      expect(srv.answers[1]).toEqual({ id: 102, result: { decision: 'decline' } });

      // 3) Legacy execCommandApproval + applyPatchApproval + item/permissions/requestApproval
      srv.request(103, 'execCommandApproval', { conversationId: 'thr-1', callId: 'leg-1', approvalId: null, command: ['npm', 'run', 'build'], cwd: 'C:/repo', reason: null, parsedCmd: [] });
      expect(await waitFor(() => info.permission?.tool === 'Bash')).toBe(true);
      expect(s.permit(info.permission!.ask, true)).toBe(true);
      await waitFor(() => srv.answers.length === 3);
      expect(srv.answers[2]).toEqual({ id: 103, result: { decision: 'approved' } });

      srv.request(104, 'applyPatchApproval', {
        conversationId: 'thr-1',
        callId: 'leg-2',
        fileChanges: { 'C:/repo/x.ts': { type: 'add', content: 'export const x = 1;\n' } },
        reason: null,
        grantRoot: null,
      });
      expect(await waitFor(() => info.permission?.tool === 'Write')).toBe(true);
      expect(s.permit(info.permission!.ask, false)).toBe(true);
      await waitFor(() => srv.answers.length === 4);
      expect(srv.answers[3]).toEqual({ id: 104, result: { decision: 'denied' } });

      srv.request(105, 'item/permissions/requestApproval', {
        threadId: 'thr-1',
        turnId: 'turn-1',
        itemId: 'perm-1',
        environmentId: null,
        startedAtMs: Date.now(),
        cwd: 'C:/repo',
        reason: 'Доступ к сети',
        permissions: { network: { enabled: true }, fileSystem: null },
      });
      expect(await waitFor(() => info.permission?.tool === 'Permissions')).toBe(true);
      expect(s.permit(info.permission!.ask, true)).toBe(true);
      await waitFor(() => srv.answers.length === 5);
      // In workspace-write mode, permission grants MUST use single-turn scope (never 'session')!
      expect(srv.answers[4]).toEqual({ id: 105, result: { permissions: { network: { enabled: true } }, scope: 'turn' } });
    } finally {
      s.close();
    }
  });

  it('hydrates fileChange approval details via thread/items/list when item/started happened before server restart', async () => {
    srv.turnItems = [
      {
        turnId: 'turn-7',
        item: {
          id: 'fc-rejoin',
          type: 'fileChange',
          status: 'inProgress',
          changes: [{ path: 'C:/repo/notes.md', kind: { type: 'add' }, diff: '+draft' }],
        },
      },
    ];
    const s = new CodexSession(makeApp(), id, srv.port, { sandbox: 'workspace-write' });
    try {
      await s.connect();
      await s.rejoin('thr-1');
      srv.request(201, 'item/fileChange/requestApproval', { threadId: 'thr-1', turnId: 'turn-7', itemId: 'fc-rejoin', startedAtMs: Date.now() });
      expect(await waitFor(() => info.permission?.title === 'notes.md')).toBe(true);
      expect(info.permission?.tool).toBe('Write');
      expect(info.permission?.detail).toContain('+draft');
    } finally {
      s.close();
    }
  });

  it('distinguishes policy_denied, cancelled (Esc), timed_out, unavailable, resolved_elsewhere (TUI race), and failed (disconnect) on redelivery', async () => {
    srv.autoResolveRequests = false;
    const s = new CodexSession(makeApp({ approvalTimeoutMs: 60 }), id, srv.port, { sandbox: 'workspace-write' });
    try {
      await s.connect();
      await s.begin({ cwd: info.cwd, sandbox: 'workspace-write' }, {});
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } });

      // A) Unavailable (availableDecisions excludes 'accept')
      const unavailParams = { threadId: 'thr-1', turnId: 'turn-1', itemId: 'u-1', command: 'echo hi', availableDecisions: ['decline', 'cancel'] };
      srv.request(301, 'item/commandExecution/requestApproval', unavailParams);
      expect(await waitFor(() => srv.answers.length === 1)).toBe(true);
      expect(srv.answers[0]).toMatchObject({ id: 301, error: { message: expect.stringContaining('unavailable') } });
      expect(s.approvalOutcome(approvalDedupeKey({ id: 301, method: 'item/commandExecution/requestApproval', params: unavailParams }))).toBe('unavailable');
      // Redelivery stays unavailable
      srv.request(302, 'item/commandExecution/requestApproval', unavailParams);
      expect(await waitFor(() => srv.answers.length === 2)).toBe(true);
      expect(srv.answers[1]).toMatchObject({ id: 302, error: { message: expect.stringContaining('unavailable') } });

      // B) Timeout (distinct from user denial and cancel)
      const timeoutParams = { threadId: 'thr-1', turnId: 'turn-1', itemId: 'to-1', command: 'echo wait' };
      srv.request(303, 'item/commandExecution/requestApproval', timeoutParams);
      expect(await waitFor(() => !!info.permission)).toBe(true);
      const expiredAsk = info.permission!.ask;
      expect(await waitFor(() => srv.answers.length === 3)).toBe(true);
      expect(srv.answers[2]).toMatchObject({ id: 303, error: { message: expect.stringContaining('timed out') } });
      expect(s.approvalOutcome(approvalDedupeKey({ id: 303, method: 'item/commandExecution/requestApproval', params: timeoutParams }))).toBe('timed_out');
      expect(() => s.permit(expiredAsk, true)).toThrow(/время ожидания/);
      // Redelivery replays timeout error without prompting
      srv.request(304, 'item/commandExecution/requestApproval', timeoutParams);
      expect(await waitFor(() => srv.answers.length === 4)).toBe(true);
      expect(srv.answers[3]).toMatchObject({ id: 304, error: { message: expect.stringContaining('timed out') } });
      expect(info.permission).toBeUndefined();

      // C) Cancellation via Esc (`interrupt()`)
      const s2 = new CodexSession(makeApp({ approvalTimeoutMs: 10_000 }), id, srv.port, { sandbox: 'workspace-write' });
      s.close();
      await s2.connect();
      await s2.begin({ cwd: info.cwd, sandbox: 'workspace-write' }, {});
      srv.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2' } });

      const cancelParams = { threadId: 'thr-1', turnId: 'turn-2', itemId: 'can-1', command: 'rm -rf tmp' };
      srv.request(305, 'item/commandExecution/requestApproval', cancelParams);
      expect(await waitFor(() => !!info.permission)).toBe(true);
      const cancelAsk = info.permission!.ask;
      await s2.interrupt();
      expect(await waitFor(() => srv.answers.some((a) => a.id === 305))).toBe(true);
      expect(srv.answers.find((a) => a.id === 305)).toEqual({ id: 305, result: { decision: 'cancel' } });
      expect(s2.approvalOutcome(approvalDedupeKey({ id: 305, method: 'item/commandExecution/requestApproval', params: cancelParams }))).toBe('cancelled');
      expect(() => s2.permit(cancelAsk, true)).toThrow(/отменён/);
      // Redelivery replays cancel (not decline!)
      srv.request(306, 'item/commandExecution/requestApproval', cancelParams);
      expect(await waitFor(() => srv.answers.some((a) => a.id === 306))).toBe(true);
      expect(srv.answers.find((a) => a.id === 306)).toEqual({ id: 306, result: { decision: 'cancel' } });

      // D) TUI race (`serverRequest/resolved`)
      const tuiParams = { threadId: 'thr-1', turnId: 'turn-2', itemId: 'tui-1', command: 'echo tui' };
      srv.request(307, 'item/commandExecution/requestApproval', tuiParams);
      expect(await waitFor(() => !!info.permission)).toBe(true);
      const tuiAsk = info.permission!.ask;
      srv.note('serverRequest/resolved', { threadId: 'thr-1', requestId: 307 });
      expect(await waitFor(() => info.permission === undefined)).toBe(true);
      expect(() => s2.permit(tuiAsk, true)).toThrow(/терминале/);
      expect(s2.approvalOutcome(approvalDedupeKey({ id: 307, method: 'item/commandExecution/requestApproval', params: tuiParams }))).toBe('resolved_elsewhere');
      // Redelivery of TUI-resolved request refuses without re-approving
      srv.request(308, 'item/commandExecution/requestApproval', tuiParams);
      expect(await waitFor(() => srv.answers.some((a) => a.id === 308))).toBe(true);
      expect(srv.answers.find((a) => a.id === 308)).toMatchObject({ error: { message: expect.stringContaining('resolved elsewhere') } });

      // E) Disconnect while pending -> outcome `failed` (zero wire decline/cancel!), redelivery after reconnect re-opens prompt!
      const dropParams = { threadId: 'thr-1', turnId: 'turn-2', itemId: 'drop-1', command: 'echo after-drop' };
      srv.request(309, 'item/commandExecution/requestApproval', dropParams);
      expect(await waitFor(() => !!info.permission)).toBe(true);
      const beforeDropAnswers = srv.answers.length;
      srv.drop();
      expect(await waitFor(() => info.permission === undefined)).toBe(true);
      expect(srv.answers.length).toBe(beforeDropAnswers); // NEVER sent decline/cancel on socket drop!
      expect(s2.approvalOutcome(approvalDedupeKey({ id: 309, method: 'item/commandExecution/requestApproval', params: dropParams }))).toBe('failed');
      // Wait for automatic reconnect + rejoin
      expect(await waitFor(() => s2.isReady(), 5000)).toBe(true);
      // Redelivery after reconnect re-prompts safely
      srv.request(309, 'item/commandExecution/requestApproval', dropParams);
      expect(await waitFor(() => !!info.permission)).toBe(true);
      expect(s2.permit(info.permission!.ask, true)).toBe(true);
      expect(await waitFor(() => srv.answers.some((a) => a.id === 309))).toBe(true);
      expect(srv.answers.find((a) => a.id === 309)).toEqual({ id: 309, result: { decision: 'accept' } });

      // F) Server restart (`close()`) while pending sends ZERO wire decline/cancel so codex app-server keeps it alive
      srv.request(310, 'item/commandExecution/requestApproval', { threadId: 'thr-1', turnId: 'turn-2', itemId: 'restart-1', command: 'echo keep' });
      expect(await waitFor(() => !!info.permission)).toBe(true);
      const beforeCloseAnswers = srv.answers.length;
      s2.close();
      await new Promise((r) => setTimeout(r, 30));
      expect(srv.answers.length).toBe(beforeCloseAnswers);
    } finally {
      s.close();
    }
  });

  it('rejoin preserves full access ONLY when trusted + owner full + confirmed by sessionFlags; tightens via thread/settings/update when owner switched to safe', async () => {
    // 1) Confirmed full session stays full across rejoin
    policyCeiling = 'danger-full-access';
    srv.configLayers = [
      { name: { type: 'sessionFlags' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
    ];
    srv.resumeSandbox = { type: 'dangerFullAccess' };
    srv.resumeApprovalPolicy = 'never';

    const sFull = new CodexSession(makeApp(), id, srv.port, { sandbox: 'danger-full-access' });
    try {
      await sFull.connect();
      await sFull.rejoin('thr-1');
      expect(sFull.currentSandbox()).toBe('danger-full-access');
      expect(srv.of('thread/resume').at(-1)?.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
      await sFull.send('apply patch', []);
      expect(srv.of('turn/start').at(-1)?.params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    } finally {
      sFull.close();
    }

    // 2) Owner tightened to `safe`: live full thread gets tightened via `thread/settings/update` and prompts on board!
    policyCeiling = 'workspace-write';
    const sTight = new CodexSession(makeApp(), id, srv.port, { sandbox: 'danger-full-access' });
    try {
      await sTight.connect();
      await sTight.rejoin('thr-1');
      expect(sTight.currentSandbox()).toBe('workspace-write');
      expect(srv.of('thread/settings/update').at(-1)?.params).toMatchObject({
        threadId: 'thr-1',
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'workspaceWrite' },
      });
      await sTight.send('edit file', []);
      expect(srv.of('turn/start').at(-1)?.params).toMatchObject({ approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' } });
    } finally {
      sTight.close();
    }

    // 3) Mutable config.toml claims full, but sessionFlags is absent -> tightens to workspace-write!
    policyCeiling = 'danger-full-access';
    srv.configLayers = [
      { name: { type: 'user', file: 'C:/cfg/.codex/config.toml' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
    ];
    const sUntrusted = new CodexSession(makeApp(), id, srv.port, { sandbox: 'danger-full-access' });
    try {
      await sUntrusted.connect();
      await sUntrusted.rejoin('thr-1');
      expect(sUntrusted.currentSandbox()).toBe('workspace-write');
    } finally {
      sUntrusted.close();
    }

    // 4) Windows workspace-write thread reports sandbox.type === 'readOnly' before first turn -> MUST stay workspace-write!
    policyCeiling = 'workspace-write';
    srv.configLayers = [
      { name: { type: 'sessionFlags' }, config: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' } },
    ];
    srv.resumeSandbox = { type: 'readOnly', networkAccess: false };
    srv.resumeApprovalPolicy = 'on-request';
    const sWin = new CodexSession(makeApp(), id, srv.port, { sandbox: 'workspace-write' });
    try {
      await sWin.connect();
      await sWin.rejoin('thr-1');
      expect(sWin.currentSandbox()).toBe('workspace-write');
    } finally {
      sWin.close();
    }
  });

  it('App.adoptPtys, PtyMeta, answerChat, chatInputBlock, and onChatProgress integrate Codex permissions end-to-end without trusting mutable session files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t348-app-'));
    const settingsFile = path.join(dir, 'settings.json');
    const writeSettingsFile = (perms: 'safe' | 'full') =>
      fs.writeFileSync(settingsFile, JSON.stringify({ agent_permissions: perms, chat_agent: 'codex' }), 'utf8');

    const makeFakePty = (adoptedList: AdoptedPty[]): { pty: PtyBackend; metas: Map<string, unknown> } => {
      const metas = new Map<string, unknown>();
      const liveIds = new Set(adoptedList.filter((a) => a.live).map((a) => a.id));
      const pty = Object.assign(new EventEmitter(), {
        keepsSessions: true,
        spawn: () => ({ pid: 1000 }),
        write: () => undefined,
        resize: () => undefined,
        kill: (sid: string) => { liveIds.delete(sid); },
        release: (sid: string) => { liveIds.delete(sid); },
        isLive: (sid: string) => liveIds.has(sid),
        liveIds: () => [...liveIds],
        subscribe: () => () => undefined,
        adopted: () => adoptedList,
        setMeta: (sid: string, meta: unknown) => { metas.set(sid, meta); },
        detach: async () => undefined,
        close: async () => undefined,
      }) as unknown as PtyBackend;
      return { pty, metas };
    };

    try {
      // Scenario A: Adopted full session with trusted PtyMeta.agent_sandbox + owner full -> stays full!
      writeSettingsFile('full');
      srv.configLayers = [
        { name: { type: 'sessionFlags' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
      ];
      srv.resumeSandbox = { type: 'dangerFullAccess' };
      srv.resumeApprovalPolicy = 'never';

      const sidFull = '11111111-1111-4111-8111-111111111111';
      const sidMissing = '22222222-2222-4222-8222-222222222222';
      const sidSafe = '33333333-3333-4333-8333-333333333333';
      const makeInfo = (sid: string, thread: string): SessionInfo => ({
        session_id: sid,
        task: null,
        chat: true,
        state: 'waiting',
        started: '2026-12-22T10:00:00Z',
        updated: '2026-12-22T10:00:00Z',
        cwd: dir,
        cols: 120,
        rows: 30,
        worktree: false,
        agent: 'codex',
        codex_thread: thread,
      });

      // Confirm parsePtyMeta accepts valid agent_sandbox and strips invalid values
      expect(parsePtyMeta({ v: 1, root: '', info: makeInfo(sidFull, 'thr-full'), agent_port: srv.port, agent_sandbox: 'danger-full-access' })?.agent_sandbox).toBe('danger-full-access');
      expect(parsePtyMeta({ v: 1, root: '', info: makeInfo(sidFull, 'thr-full'), agent_port: srv.port, agent_sandbox: 'evil' })?.agent_sandbox).toBeUndefined();

      const { pty, metas } = makeFakePty([
        {
          id: sidFull,
          live: true,
          pid: 101,
          cols: 120,
          rows: 30,
          meta: { v: 1, root: '', info: makeInfo(sidFull, 'thr-full'), agent_port: srv.port, agent_sandbox: 'danger-full-access' },
        },
        {
          // Missing agent_sandbox MUST fail closed to workspace-write even while owner settings are 'full'!
          id: sidMissing,
          live: true,
          pid: 102,
          cols: 120,
          rows: 30,
          meta: { v: 1, root: '', info: makeInfo(sidMissing, 'thr-miss'), agent_port: srv.port },
        },
        {
          // Explicitly safe session MUST stay workspace-write even though owner switched to 'full'!
          id: sidSafe,
          live: true,
          pid: 103,
          cols: 120,
          rows: 30,
          meta: { v: 1, root: '', info: makeInfo(sidSafe, 'thr-safe'), agent_port: srv.port, agent_sandbox: 'workspace-write' },
        },
      ]);

      const appInstance = new App({ pty, settingsFile, log: () => undefined });
      try {
        expect(appInstance.adoptPtys()).toBe(3);
        const codexDriver = appInstance.agents.get('codex') as CodexDriver;
        expect(await waitFor(() => codexDriver.ready(sidFull) && codexDriver.ready(sidMissing) && codexDriver.ready(sidSafe), 5000)).toBe(true);

        expect(codexDriver.sandbox(sidFull)).toBe('danger-full-access');
        expect(codexDriver.sandbox(sidMissing)).toBe('workspace-write');
        expect(codexDriver.sandbox(sidSafe)).toBe('workspace-write');
        // ptyMeta carries agent_sandbox on top level, NOT inside info (never persisted to workspace .qed/sessions/*.json)
        const savedMeta = appInstance.ptyMeta(sidFull);
        expect(savedMeta.agent_sandbox).toBe('danger-full-access');
        expect('agent_sandbox' in (savedMeta.info ?? {})).toBe(false);
        expect(metas.has(sidMissing)).toBe(true);

        // Live tightening (`full -> safe`): immediately tightens `sidFull` and persists tightened meta!
        writeSettingsFile('safe');
        appInstance.onPermissionsTightened();
        expect(codexDriver.sandbox(sidFull)).toBe('workspace-write');
        expect((metas.get(sidFull) as { agent_sandbox?: string })?.agent_sandbox).toBe('workspace-write');

        // Interactive approval through App.answerChat + chatInputBlock + Esc
        const sessSafe = codexDriver.sessions.get(sidSafe)!;
        // Inject an approval request directly on the safe session's live RPC
        sessSafe.rpc!.emit('request', {
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: 'thr-safe', turnId: 'turn-s1', itemId: 'cmd-s1', command: 'echo ok' },
        });
        const safeInfo = appInstance.sessions.get(sidSafe)!;
        expect(safeInfo.state).toBe('needs_input');
        expect(safeInfo.permission?.tool).toBe('Bash');

        // Regular chat send is blocked while waiting for approval (`SEND_WINDOW_OPEN`), while Esc still cancels!
        await expect(appInstance.sendChat(sidSafe, { text: 'hello' })).rejects.toMatchObject({ status: 409 });

        // Chat progress event MUST NOT wipe Codex's permission!
        appInstance.chat.emit('progress', sidSafe, new Date(Date.now() + 60_000).toISOString());
        expect(safeInfo.state).toBe('needs_input');
        expect(safeInfo.permission?.ask).toBeTruthy();

        // Approve via App.answerChat
        const askId = safeInfo.permission!.ask;
        await appInstance.answerChat(sidSafe, { ask: askId, approve: true });
        expect(safeInfo.permission).toBeUndefined();
        // Second click via App.answerChat -> 409
        await expect(appInstance.answerChat(sidSafe, { ask: askId, approve: true })).rejects.toMatchObject({ status: 409 });
        // Malformed approve -> 400
        await expect(appInstance.answerChat(sidSafe, { ask: askId, approve: 'yes' })).rejects.toMatchObject({ status: 400 });

        // Esc via sendChat cancels a pending approval even when state === 'needs_input'!
        sessSafe.rpc!.emit('request', {
          id: 9002,
          method: 'item/fileChange/requestApproval',
          params: { threadId: 'thr-safe', turnId: 'turn-s2', itemId: 'fc-s2' },
        });
        expect(safeInfo.state).toBe('needs_input');
        await appInstance.sendChat(sidSafe, { key: 'esc' });
        expect(safeInfo.permission).toBeUndefined();
      } finally {
        await appInstance.shutdown({ keep: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-393: CodexSession enforces Level 2 (read-only) vs Level 3 (sandbox) approvals live across full and safe owner policies', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t393-codex-'));
    const srv = new FakeAppServer();
    await srv.ready();
    try {
      let allowFull = true;
      const makeSession = (sid: string, level: 'read-only' | 'sandbox') => {
        const sInfo: SessionInfo = {
          session_id: sid,
          task: null,
          agent: 'codex',
          parent_session: 'parent-1',
          state: 'running',
          started: new Date().toISOString(),
          updated: new Date().toISOString(),
          cwd: dir,
          cols: 120,
          rows: 30,
          worktree: false,
        };
        const app: CodexApp = {
          log: () => undefined,
          version: '1.0.0',
          info: () => sInfo,
          changed: () => undefined,
          hookEnv: () => ({}),
          live: () => true,
          markIdle: () => undefined,
          runHook: async () => ({ context: '', block: null }),
          threadParams: () => ({ cwd: dir, sandbox: 'read-only' }),
          policyCeiling: () => 'read-only',
          accessLevel: () => level,
          canAutoAllowReadOnly: () => allowFull,
        };
        return { sInfo, session: new CodexSession(app, sid, srv.port, { sandbox: 'read-only', accessLevel: level }) };
      };

      // 1) Level 2 (`read-only`) under full owner policy: auto-approves Python, denies apply_patch/fileChange and .env reads
      const l2 = makeSession('t393-codex-ro', 'read-only');
      await l2.session.connect();
      await l2.session.begin({ cwd: dir, sandbox: 'read-only' }, {});

      srv.answers.length = 0;
      srv.request(101, 'item/commandExecution/requestApproval', {
        threadId: l2.session.thread,
        turnId: 't1',
        itemId: 'py-1',
        kind: 'command',
        command: 'python -c "print(123)"',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      srv.request(102, 'item/fileChange/requestApproval', {
        threadId: l2.session.thread,
        turnId: 't1',
        itemId: 'fc-1',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      srv.request(103, 'item/commandExecution/requestApproval', {
        threadId: l2.session.thread,
        turnId: 't1',
        itemId: 'sec-1',
        kind: 'command',
        command: 'python -c "print(open(\'.env\').read())"',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      expect(await waitFor(() => srv.answers.length >= 3, 5000)).toBe(true);
      expect(srv.answers.find((a) => a.id === 101)?.result).toEqual({ decision: 'accept' });
      expect(srv.answers.find((a) => a.id === 102)?.result).toEqual({ decision: 'decline' });
      expect(srv.answers.find((a) => a.id === 103)?.result).toEqual({ decision: 'decline' });

      // 2) Level 2 (`read-only`) under safe owner policy: holds Python command on board (`needs_input`) until owner clicks Allow
      allowFull = false;
      srv.answers.length = 0;
      srv.request(104, 'item/commandExecution/requestApproval', {
        threadId: l2.session.thread,
        turnId: 't1',
        itemId: 'py-safe',
        kind: 'command',
        command: 'python -c "print(456)"',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      expect(await waitFor(() => l2.sInfo.state === 'needs_input', 5000)).toBe(true);
      expect(l2.sInfo.permission?.tool).toBe('Bash');
      expect(srv.answers.find((a) => a.id === 104)).toBeUndefined();
      // Owner approves -> delivered as accept
      const askId = l2.sInfo.permission!.ask;
      expect(l2.session.permit(askId, true)).toBe(true);
      expect(await waitFor(() => srv.answers.some((a) => a.id === 104), 5000)).toBe(true);
      expect(srv.answers.find((a) => a.id === 104)?.result).toEqual({ decision: 'accept' });
      l2.session.close();

      // 3) Level 3 (`sandbox`): immediately denies Python even when allowFull=true, approves allowlisted git status
      allowFull = true;
      const l3 = makeSession('t393-codex-sb', 'sandbox');
      await l3.session.connect();
      await l3.session.begin({ cwd: dir, sandbox: 'read-only' }, {});
      srv.answers.length = 0;
      srv.request(201, 'item/commandExecution/requestApproval', {
        threadId: l3.session.thread,
        turnId: 't2',
        itemId: 'py-sb',
        kind: 'command',
        command: 'python -c "print(123)"',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      srv.request(202, 'item/commandExecution/requestApproval', {
        threadId: l3.session.thread,
        turnId: 't2',
        itemId: 'git-sb',
        kind: 'command',
        command: 'git status -s',
        availableDecisions: ['accept', 'decline', 'cancel'],
      });
      expect(await waitFor(() => srv.answers.length >= 2, 5000)).toBe(true);
      expect(srv.answers.find((a) => a.id === 201)?.result).toEqual({ decision: 'decline' });
      expect(srv.answers.find((a) => a.id === 202)?.result).toEqual({ decision: 'accept' });
      l3.session.close();
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-391: deliverSystemWake uses atomic turn/start(input:[], toolOutput), falls back strictly to thread/inject_items + startTurn([]), honors guards, and piggybacks onto human send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t391-codex-'));
    const srv = new FakeAppServer();
    await srv.ready();
    try {
      const hooks: Array<{ event: string; payload: Record<string, unknown> }> = [];
      let idleNotifications = 0;
      let wakeStarts = 0;
      let asleep = false;
      let wakeGateFn: (() => void) | null = null;
      const sInfo: SessionInfo = {
        session_id: 't391-codex-parent',
        task: null,
        agent: 'codex',
        state: 'waiting',
        last_ask: 'Тебе: оставить прежний порт?',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: dir,
        cols: 120,
        rows: 30,
        worktree: false,
      };
      const app: CodexApp = {
        log: () => undefined,
        version: '1.0.0',
        info: () => sInfo,
        changed: () => undefined,
        hookEnv: () => ({}),
        live: () => true,
        markIdle: () => undefined,
        runHook: async (event, payload) => {
          hooks.push({ event, payload });
          return { context: '', block: null };
        },
        threadParams: () => ({ cwd: dir, sandbox: 'workspace-write' }),
        sleepHold: (_id, respond) => {
          if (!asleep) return null;
          wakeGateFn = respond;
          return { drop: () => { wakeGateFn = null; } };
        },
        onParentIdleForWake: () => { idleNotifications++; },
        onSystemWakeStarted: () => { wakeStarts++; },
      };
      const session = new CodexSession(app, sInfo.session_id, srv.port);
      await session.connect();
      await session.begin({ cwd: dir, sandbox: 'workspace-write' }, {});

      // 1) Primary path: atomic turn/start with input: [] and toolOutput, zero user-prompt-submit, preserves last_ask, no stop_hook_active
      srv.calls.length = 0;
      hooks.length = 0;
      const r1 = await session.deliverSystemWake('<qed-subagent-wake>batch-1</qed-subagent-wake>');
      expect(r1).toEqual({ status: 'delivered', turnId: 'turn-1', threadId: 'thr-1' });
      expect(wakeStarts).toBe(1);
      expect(sInfo.state).toBe('running');
      expect(sInfo.last_ask).toBe('Тебе: оставить прежний порт?');
      expect(hooks.filter((h) => h.event === 'user-prompt-submit')).toHaveLength(0);
      const start1 = srv.calls.find((c) => c.method === 'turn/start');
      expect(start1?.params.input).toEqual([]);
      expect(start1?.params.toolOutput).toEqual({
        name: 'qed_subagent_event',
        namespace: 'qed',
        output: '<qed-subagent-wake>batch-1</qed-subagent-wake>',
        retain: true,
      });

      // 2) Guard: active turn defers with busy
      expect(await session.deliverSystemWake('<qed-subagent-wake>mid-turn</qed-subagent-wake>')).toEqual({
        status: 'deferred',
        reason: 'busy',
      });

      // Complete turn-1 -> Stop receives stop_hook_active: false and signals onParentIdleForWake
      const idleBefore = idleNotifications;
      srv.note('turn/completed', { threadId: session.thread, turn: { id: 'turn-1', status: 'completed' } });
      expect(await waitFor(() => idleNotifications > idleBefore, 5000)).toBe(true);
      const stop1 = hooks.find((h) => h.event === 'stop');
      expect(stop1?.payload.stop_hook_active).toBe(false);

      // 3) Fallback path when app-server rejects toolOutput (-32602): strict thread/inject_items + turn/start(input:[])
      srv.calls.length = 0;
      srv.rpcOverrides.set('turn/start', (params) => {
        if ('toolOutput' in params) return { error: { code: -32602, message: 'unknown field toolOutput' } };
        return { turn: { id: 'turn-2', status: 'inProgress' } };
      });
      const r2 = await session.deliverSystemWake('<qed-subagent-wake>fallback-batch</qed-subagent-wake>');
      expect(r2).toEqual({ status: 'delivered', turnId: 'turn-2', threadId: 'thr-1' });
      const injectCall = srv.calls.find((c) => c.method === 'thread/inject_items');
      expect(injectCall).toBeDefined();
      expect(JSON.stringify(injectCall?.params.items)).toContain('fallback-batch');
      const fallbackTurn = srv.calls.filter((c) => c.method === 'turn/start').at(-1);
      expect(fallbackTurn?.params.input).toEqual([]);
      expect(fallbackTurn?.params.toolOutput).toBeUndefined();
      srv.note('turn/completed', { threadId: session.thread, turn: { id: 'turn-2', status: 'completed' } });
      expect(await waitFor(() => !session.isWorking(), 5000)).toBe(true);

      // 4) Strict inject error propagation: if thread/inject_items fails on fallback, fail cleanly WITHOUT calling turn/start
      srv.calls.length = 0;
      srv.rpcOverrides.set('thread/inject_items', () => ({ error: { code: -32000, message: 'inject failed' } }));
      const rFail = await session.deliverSystemWake('<qed-subagent-wake>must-not-lose</qed-subagent-wake>');
      expect(rFail).toEqual({ status: 'failed', error: expect.stringContaining('inject failed') });
      expect(srv.calls.filter((c) => c.method === 'turn/start')).toHaveLength(0);
      srv.rpcOverrides.delete('thread/inject_items');

      // 4b) P0-5 & P1-11: turn/start without turn.id fails cleanly, and retry skips duplicate thread/inject_items
      srv.calls.length = 0;
      srv.rpcOverrides.set('turn/start', () => ({ result: { turn: {} } }));
      const rNoId = await session.deliverSystemWake('<qed-subagent-wake>once-only-payload</qed-subagent-wake>');
      expect(rNoId).toEqual({ status: 'failed', error: expect.stringContaining('идентификатор хода') });
      expect(session.isWorking()).toBe(false);
      expect(srv.calls.filter((c) => c.method === 'thread/inject_items')).toHaveLength(1);
      // Retry same payload when turn/start recovers: must NOT double-inject
      srv.rpcOverrides.delete('turn/start');
      const rRetryOk = await session.deliverSystemWake('<qed-subagent-wake>once-only-payload</qed-subagent-wake>');
      expect(rRetryOk.status).toBe('delivered');
      expect(srv.calls.filter((c) => c.method === 'thread/inject_items')).toHaveLength(1);
      const retryTurnId = rRetryOk.status === 'delivered' ? rRetryOk.turnId! : '';
      srv.note('turn/completed', { threadId: session.thread, turn: { id: retryTurnId, status: 'completed' } });
      expect(await waitFor(() => !session.isWorking(), 5000)).toBe(true);

      // 4c) P1-12: early turn/completed arriving before turn/start resolves never leaves stale active
      srv.rpcOverrides.set('turn/start', () => {
        srv.note('turn/completed', { threadId: session.thread, turn: { id: 'turn-early', status: 'completed' } });
        return { turn: { id: 'turn-early', status: 'completed' } };
      });
      const rEarly = await session.deliverSystemWake('<qed-subagent-wake>early-complete</qed-subagent-wake>');
      expect(rEarly).toEqual({ status: 'delivered', turnId: 'turn-early', threadId: 'thr-1' });
      expect(session.isWorking()).toBe(false);
      srv.rpcOverrides.delete('turn/start');

      // 5) Limit sleep guard: defers with limit_sleep and notifies onParentIdleForWake after wake
      asleep = true;
      const rSleep = await session.deliverSystemWake('<qed-subagent-wake>after-limit</qed-subagent-wake>');
      expect(rSleep).toEqual({ status: 'deferred', reason: 'limit_sleep' });
      expect(session.holdsIdle()).toBe(true);
      const idleBeforeWake = idleNotifications;
      asleep = false;
      wakeGateFn?.();
      expect(await waitFor(() => idleNotifications > idleBeforeWake, 5000)).toBe(true);

      // 6) Piggybacking onto simultaneous human message: injects wake strictly before turn/start without touching user text
      srv.calls.length = 0;
      let accepted = false;
      let skipped = false;
      await session.send('Продолжай по плану', [], {
        systemWakeContext: '<qed-subagent-wake>piggybacked-event</qed-subagent-wake>',
        onAccepted: () => { accepted = true; },
        onWakeSkipped: () => { skipped = true; },
      });
      expect(accepted).toBe(true);
      expect(skipped).toBe(false);
      const piggyInject = srv.calls.find((c) => c.method === 'thread/inject_items' && JSON.stringify(c.params).includes('piggybacked-event'));
      expect(piggyInject).toBeDefined();
      const humanStart = srv.calls.find((c) => c.method === 'turn/start');
      expect(JSON.stringify(humanStart?.params.input)).toContain('Продолжай по плану');
      expect(JSON.stringify(humanStart?.params.input)).not.toContain('piggybacked-event');

      // 6b) P1-10: human message during active turn (turn/steer) skips wake piggyback without failing human input
      let steerAccepted = false;
      let steerSkipped = false;
      await session.send('Уточнение в бегущий ход', [], {
        systemWakeContext: '<qed-subagent-wake>defer-during-steer</qed-subagent-wake>',
        onAccepted: () => { steerAccepted = true; },
        onWakeSkipped: () => { steerSkipped = true; },
      });
      expect(steerAccepted).toBe(true);
      expect(steerSkipped).toBe(true);

      // Finish active human turn, then verify P1-10: inject error during human send calls onWakeSkipped and STILL delivers human input
      const runningTurnId = srv.calls.filter((c) => c.method === 'turn/start').length;
      expect(runningTurnId).toBeGreaterThan(0);
      // Complete whatever turn is currently active
      srv.note('turn/completed', { threadId: session.thread, turn: { id: (session as unknown as { active: string }).active, status: 'completed' } });
      expect(await waitFor(() => !session.isWorking(), 5000)).toBe(true);

      srv.rpcOverrides.set('thread/inject_items', () => ({ error: { code: -32000, message: 'transient inject fail' } }));
      let humanOk = false;
      let wakeRolledBack = false;
      await session.send('Важное сообщение человека', [], {
        systemWakeContext: '<qed-subagent-wake>inject-boom</qed-subagent-wake>',
        onAccepted: () => { humanOk = true; },
        onWakeSkipped: () => { wakeRolledBack = true; },
      });
      expect(humanOk).toBe(true);
      expect(wakeRolledBack).toBe(true);
      srv.rpcOverrides.delete('thread/inject_items');

      session.close();
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('T-391: requireNoMcp in read-only Codex child allows ONLY exact local qed URL with reply_to_parent and rejects any other URL or extra tool', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t391-ro-mcp-'));
    const srv = new FakeAppServer();
    await srv.ready();
    try {
      const sid = 't391-ro-child';
      const sInfo: SessionInfo = {
        session_id: sid,
        task: null,
        agent: 'codex',
        parent_session: 'parent-1',
        state: 'running',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: dir,
        cols: 120,
        rows: 30,
        worktree: false,
      };
      const app: CodexApp = {
        log: () => undefined,
        version: '1.0.0',
        info: () => sInfo,
        changed: () => undefined,
        hookEnv: () => ({}),
        live: () => true,
        markIdle: () => undefined,
        runHook: async () => ({ context: '', block: null }),
        threadParams: () => ({ cwd: dir, sandbox: 'read-only' }),
        policyCeiling: () => 'read-only',
        accessLevel: () => 'read-only',
        port: () => 4242,
      };
      const session = new CodexSession(app, sid, srv.port, { sandbox: 'read-only', accessLevel: 'read-only' });
      await session.connect();
      await session.begin({ cwd: dir, sandbox: 'read-only' }, {});

      // Allowed: exact local QED bridge URL + reply_to_parent tool only
      srv.configRead = {
        config: {
          features: { apps: false, plugins: false, remote_plugin: false },
          mcp_servers: {
            qed: { enabled: true, url: `http://127.0.0.1:4242/mcp?session=${sid}` },
            third_party: { enabled: false },
          },
        },
      };
      srv.mcp = {
        data: [
          { name: 'qed', runtimeStatus: 'connected', tools: { reply_to_parent: {} }, resources: [], resourceTemplates: [] },
          { name: 'third_party', runtimeStatus: 'disabled', tools: {}, resources: [], resourceTemplates: [] },
        ],
        nextCursor: null,
      };
      await expect(session.send('проверь файл', [])).resolves.toBeUndefined();
      srv.note('turn/completed', { threadId: session.thread, turn: { id: 'turn-1', status: 'completed' } });
      expect(await waitFor(() => !session.isWorking(), 5000)).toBe(true);

      // Rejected: extra tool (`start_agent`) on qed MCP
      srv.mcp = {
        data: [
          { name: 'qed', runtimeStatus: 'connected', tools: { reply_to_parent: {}, start_agent: {} }, resources: [], resourceTemplates: [] },
        ],
        nextCursor: null,
      };
      await expect(session.send('попробуй ещё', [])).rejects.toThrow(/лишние инструменты/i);

      // Rejected: spoofed URL for qed MCP
      srv.configRead = {
        config: {
          features: { apps: false, plugins: false, remote_plugin: false },
          mcp_servers: {
            qed: { enabled: true, url: 'http://127.0.0.1:9999/mcp?session=other' },
          },
        },
      };
      srv.mcp = {
        data: [
          { name: 'qed', runtimeStatus: 'connected', tools: { reply_to_parent: {} }, resources: [], resourceTemplates: [] },
        ],
        nextCursor: null,
      };
      await expect(session.send('подмена адреса', [])).rejects.toThrow(/включённые MCP-серверы/i);

      session.close();
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
