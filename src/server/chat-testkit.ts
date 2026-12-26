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
import { makeTempDir } from '../../test/helpers/temp.js';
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

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(here, '../../fixtures');
export const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');

// ---------- fakes ------------------------------------------------------------------------------------

export class FakeJournal implements JournalChat {
  list: ChatItem[] = [];
  agentList: ChatAgent[] = [];
  state: ChatJournalState = 'wait';
  stopped = false;
  agentConv = new Map<string, ChatItem[]>();
  private cur: string;
  constructor(readonly o: JournalChatOptions) {
    this.cur = o.file;
  }
  async start(): Promise<void> {}
  stop(): void {
    this.stopped = true;
  }
  items(): readonly ChatItem[] {
    return this.list;
  }
  agents(): readonly ChatAgent[] {
    return this.agentList;
  }
  journal(): ChatJournalState {
    return this.state;
  }
  model(): string | undefined {
    return undefined;
  }
  mode(): string | undefined {
    return undefined;
  }
  switchFile(file: string): void {
    this.cur = file;
  }
  file(): string {
    return this.cur;
  }
  async agentItems(id: string): Promise<ChatItem[] | null> {
    return this.agentConv.get(id) ?? null;
  }
  /** where a rewind to an item cuts the conversation (T-212): set by a test; none — not a place to cut */
  points = new Map<string, CutPoint>();
  cutPoint(id: string): CutPoint | undefined {
    return this.list.some((i) => i.id === id) ? this.points.get(id) : undefined;
  }
  /** times of the board's Esc the hub passed on (T-079) */
  escapes: number[] = [];
  escaped(at: number): void {
    this.escapes.push(at);
  }
  /** when Claude Code last began a turn, as the journal tells it (T-099, T-106) */
  turn = 0;
  turnAt(): number {
    return this.turn;
  }
  async readNow(): Promise<void> {}
  push(ops: ChatOp[]): void {
    for (const op of ops) {
      if (op.op === 'del') this.list = this.list.filter((i) => i.id !== op.id);
      if (op.op !== 'put') continue;
      const at = this.list.findIndex((i) => i.id === op.item.id);
      if (at >= 0) this.list[at] = op.item;
      else this.list.push(op.item);
    }
    this.o.onOps(ops);
  }
}

/** The pty manager as the App uses it: spawns nothing, records writes; `exit` ends a session as its process would. */
export class FakePty extends EventEmitter {
  spawned: PtySpawnOptions[] = [];
  writes: Array<{ id: string; data: string }> = [];
  private readonly live = new Set<string>();
  private readonly known = new Set<string>();
  private readonly killed = new Set<string>();
  spawn(o: PtySpawnOptions): { pid: number } {
    this.spawned.push(o);
    this.live.add(o.id);
    this.known.add(o.id);
    return { pid: process.pid };
  }
  has(id: string): boolean {
    return this.known.has(id);
  }
  isLive(id: string): boolean {
    return this.live.has(id);
  }
  pid(): number {
    return process.pid;
  }
  wasKilled(id: string): boolean {
    return this.killed.has(id);
  }
  liveIds(): string[] {
    return [...this.live];
  }
  /** what Claude Code does on a write (a test sets it: Enter → UserPromptSubmit) */
  onWrite: ((id: string, data: string) => void) | null = null;
  /** Claude Code's screen of a session (its visible lines, T-126); none — not readable */
  screens = new Map<string, { lines(): string[]; write(data: string): void }>();
  write(id: string, data: string): boolean {
    if (!this.live.has(id)) return false;
    this.writes.push({ id, data });
    this.screens.get(id)?.write(data);
    this.onWrite?.(id, data);
    return true;
  }
  async screen(id: string): Promise<string[] | null> {
    return this.live.has(id) ? (this.screens.get(id)?.lines() ?? null) : null;
  }
  resize(): boolean {
    return true;
  }
  scrollback(): Buffer {
    return Buffer.alloc(0);
  }
  async snapshot(): Promise<null> {
    return null;
  }
  /** a killed process stays until the test calls `exit` (a Claude Code slow to close) */
  holdKills = false;
  kill(id: string): boolean {
    if (!this.live.has(id)) return false;
    this.killed.add(id);
    if (!this.holdKills) setImmediate(() => this.exit(id, 0));
    return true;
  }
  exit(id: string, code: number): void {
    if (!this.live.delete(id)) return;
    this.emit('exit', id, code);
  }
  release(id: string): void {
    this.live.delete(id);
    this.known.delete(id);
  }
  killAll(): void {
    for (const id of [...this.live]) this.kill(id);
  }
}

export const noRunner: Runner = { run: async () => ({ code: 2, stdout: '', stderr: 'нет CLI в этом тесте' }) };

// ---------- helpers ----------------------------------------------------------------------------------

export interface Conn {
  all: ServerMessage[];
  send(m: unknown): void;
  wait<T extends ServerMessage>(pred: (m: ServerMessage) => m is T, ms?: number): Promise<T>;
  close(): void;
}

export async function connect(url: string): Promise<Conn> {
  const ws = new WebSocket(url);
  const all: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; done: (m: ServerMessage) => void }> = [];
  let cursor = 0;
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    all.push(m);
    for (const w of [...waiters])
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        cursor = all.length;
        w.done(m);
      }
  });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  return {
    all,
    send: (m) => ws.send(JSON.stringify(m)),
    wait: <T extends ServerMessage>(pred: (m: ServerMessage) => m is T, ms = 10_000) => {
      for (let i = cursor; i < all.length; i++)
        if (pred(all[i])) {
          cursor = i + 1;
          return Promise.resolve(all[i] as T);
        }
      return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`ws: не дождался за ${ms} мс; получено: ${all.map((m) => m.type).join(',')}`)), ms);
        waiters.push({ pred, done: (m) => (clearTimeout(t), resolve(m as T)) });
      });
    },
    close: () => ws.close(),
  };
}

export type Of<K extends ServerMessage['type']> = Extract<ServerMessage, { type: K }>;
export const is =
  <K extends ServerMessage['type']>(type: K, session?: string) =>
  (m: ServerMessage): m is Of<K> => {
    if (m.type !== type) return false;
    if (session === undefined) return true;
    if (m.type === 'chat') return m.snapshot.session === session;
    return 'session' in m && m.session === session;
  };

/** The `chat-ops` that puts the item `itemId` (other changes — the session's mode and such — may come before it). */
export function putOf(c: Conn, session: string, itemId: string): Promise<Of<'chat-ops'>> {
  return c.wait((m): m is Of<'chat-ops'> => is('chat-ops', session)(m) && m.ops.some((o) => o.op === 'put' && o.item.id === itemId));
}

/** The item `itemId` a `chat-ops` puts. */
export function itemIn(m: Of<'chat-ops'>, itemId: string): ChatItem {
  return (m.ops.find((o) => o.op === 'put' && o.item.id === itemId) as Extract<ChatOp, { op: 'put' }>).item;
}

export async function api<T = unknown>(base: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T; text: string; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed as T, text, ms: performance.now() - t0 };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error(`не дождались: ${what}`);
    await sleep(20);
  }
}

export function makeRepo(prefix: string): string {
  const root = makeTempDir(prefix);
  return copyCachedRepo(
    'server-chat-fixture',
    (dir) => {
      fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
      const cfg = path.join(dir, '.qed', 'config.yaml');
      fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: worktree', 'mode: shared'));
      initTestRepo(dir);
      fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
      commit(dir, 'init');
    },
    root,
  );
}

export const QUESTIONS = [{ question: 'Какой цвет?', header: 'Цвет', options: [{ label: 'синий', description: 'как море' }, { label: 'красный', description: '' }], multiSelect: false }];

export function askBody(session: string, tool: 'AskUserQuestion' | 'ExitPlanMode', id: string): Record<string, unknown> {
  return {
    session_id: session,
    transcript_path: 'x.jsonl',
    cwd: 'x',
    hook_event_name: 'PreToolUse',
    permission_mode: tool === 'ExitPlanMode' ? 'plan' : 'default',
    tool_name: tool,
    tool_input: tool === 'AskUserQuestion' ? { questions: QUESTIONS } : { plan: '## План\n1. Сделать', planFilePath: 'C:\\plans\\p.md' },
    tool_use_id: id,
  };
}

/** A held hook request: settles with Claude Code's view of the answer (the body trimmed, as Claude Code reads it). */
export function postAsk(base: string, session: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; json: unknown; raw: string }> {
  return fetch(`${base}/hook/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json', [CHAT_SESSION_HEADER]: session }, body: JSON.stringify(body), signal }).then(async (r) => {
    const raw = await r.text();
    return { status: r.status, json: JSON.parse(raw.trim() || '{}'), raw };
  });
}

