import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { CHAT_DEVICE_PAGE, CHAT_PAGE, WS_CLOSE_UNPAIRED, type AppState, type ServerMessage } from '../shared/api.js';
import { slimState, type App } from './app.js';
import { attachWs, type WsDeviceGate, type WsHandle, type WsOptions } from './ws.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function fakeApp(snapshotImpl: (id: string) => Promise<null>) {
  const app = new EventEmitter();
  const pty = new EventEmitter();
  const chat = new EventEmitter();
  const state: AppState = {
    repo: null,
    recent: [],
    projects: { pinned: [], names: {} },
    tasks: [],
    records: [],
    sessions: [],
    away: [],
    graph: { nodes: [], edges: [] },
    linking: [],
    releases: {},
    merge_waits: {},
    plans: {},
    crossings: {},
    fixing: {},
    reviews: {},
    images: {},
    version: '0.0.0-test',
  };
  Object.assign(app, {
    originPorts: () => [],
    buildState: () => state,
    helpers: { boardOpened: () => undefined, boardClosed: () => undefined },
    drafts: { snapshot: () => ({ on: false, drafts: {} }) },
    sessions: {
      get: (id: string) => (id === 's1' ? { session_id: 's1', task: null, state: 'running', started: '', updated: '', cwd: '', cols: 80, rows: 24, worktree: false } : undefined),
      has: (id: string) => id === 's1',
      isOwned: (id: string) => id === 's1',
      resolve: (id: string) => id,
    },
    isStarting: () => false,
    terminalAttached: () => undefined,
    terminalDetached: () => undefined,
    taskRef: (t: string) => t,
    pty: Object.assign(pty, {
      has: (id: string) => id === 's1',
      snapshot: snapshotImpl,
      scrollback: () => Buffer.from('RAW_FALLBACK'),
      write: () => true,
    }),
    chat: Object.assign(chat, {
      snapshot: () => null,
      retain: () => undefined,
      release: () => undefined,
      whenReady: async () => undefined,
      since: () => null,
      older: () => null,
      agentItems: async () => null,
    }),
  });
  return { app: app as unknown as App, pty };
}

async function listen(app: App, opts: WsOptions & { log?: (l: string) => void } = {}) {
  const server = http.createServer();
  const { log, ...wsOpts } = opts;
  const handle: WsHandle = attachWs(server, app, log ?? (() => undefined), wsOpts);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    handle.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port, handle };
}

describe('ws.ts reliability (T-281)', () => {
  it('handles pty.snapshot rejection without unhandledRejection, sends raw scrollback, and enters live mode', async () => {
    const rejections: unknown[] = [];
    const onReject = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onReject);
    const logs: string[] = [];
    const { app, pty } = fakeApp(() => Promise.reject(new Error('mirror exploded')));
    try {
      const { port } = await listen(app, { log: (l) => logs.push(l) });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      cleanups.push(async () => ws.close());
      const inbox: ServerMessage[] = [];
      ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
      await new Promise<void>((r) => ws.once('open', () => r()));
      ws.send(JSON.stringify({ type: 'attach', session: 's1' }));

      await expect
        .poll(() => inbox.find((m): m is Extract<ServerMessage, { type: 'term-scrollback' }> => m.type === 'term-scrollback'))
        .toBeDefined();
      const sb = inbox.find((m): m is Extract<ServerMessage, { type: 'term-scrollback' }> => m.type === 'term-scrollback')!;
      expect(Buffer.from(sb.data, 'base64').toString('utf8')).toBe('RAW_FALLBACK');
      expect(logs.some((l) => l.includes('mirror exploded'))).toBe(true);

      // Client is live (sub.live === true), so live terminal chunks now stream immediately
      pty.emit('data', 's1', Buffer.from('LIVE_CHUNK'), 1);
      await expect
        .poll(() => inbox.find((m): m is Extract<ServerMessage, { type: 'term' }> => m.type === 'term'))
        .toBeDefined();
      const live = inbox.find((m): m is Extract<ServerMessage, { type: 'term' }> => m.type === 'term')!;
      expect(Buffer.from(live.data, 'base64').toString('utf8')).toBe('LIVE_CHUNK');
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onReject);
    }
  });

  it('calls dev.disconnected once when a device socket emits error and/or close', async () => {
    const events: string[] = [];
    const remote: WsDeviceGate = {
      origin: 'https://board.example',
      hostAllowed: () => true,
      authenticate: () => ({ id: 'dev-1' }),
      paired: () => true,
      connected: (id) => events.push(`connected:${id}`),
      disconnected: (id) => events.push(`disconnected:${id}`),
      presence: () => undefined,
      onRevoked: () => () => undefined,
    };
    const { app } = fakeApp(async () => null);
    const { port } = await listen(app, { remote });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    await new Promise<void>((r) => ws.once('open', () => r()));
    await expect.poll(() => events).toEqual(['connected:dev-1']);

    // Send a frame larger than maxPayload (2 MB) to trigger a server-side ws 'error' event
    ws.send('x'.repeat(2 * 1024 * 1024 + 64));
    await expect.poll(() => events.filter((e) => e === 'disconnected:dev-1').length).toBe(1);
    // Give close event a tick to confirm disconnected is not called a second time
    await new Promise((r) => setTimeout(r, 100));
    expect(events).toEqual(['connected:dev-1', 'disconnected:dev-1']);
  });
});

describe('ws.ts fast wake & incremental resume (T-282)', () => {
  function deviceGate(): { remote: WsDeviceGate; revoke: (id: string) => void } {
    const revoked = new Set<string>();
    const listeners = new Set<(id: string) => void>();
    return {
      remote: {
        origin: 'https://board.example',
        hostAllowed: () => true,
        authenticate: () => ({ id: 'phone-1' }),
        paired: (id) => !revoked.has(id),
        connected: () => undefined,
        disconnected: () => undefined,
        presence: () => undefined,
        onRevoked: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      revoke: (id) => {
        revoked.add(id);
        for (const fn of listeners) fn(id);
      },
    };
  }

  function makeRichApp() {
    const { app, pty } = fakeApp(async () => null);
    const repoRoot = '/repo/qed';
    const state: AppState = {
      repo: { root: repoRoot, name: 'qed', branch: 'main', config: {} as never },
      recent: [],
      projects: { pinned: [], names: {} },
      tasks: [
        {
          id: 'T-001',
          title: 'Закрытая',
          status: 'done',
          created: '2026-11-01T10:00:00Z',
          updated: '2026-11-02T10:00:00Z',
          parent: null,
          depends_on: [],
          related: ['T-002', 'T-003'],
          tags: ['perf'],
          files: ['a.ts', 'b.ts'],
          decisions: ['D-1'],
          sessions: [],
          linked: true,
          merge: 'merged',
          link_reasons: { 'T-002': 'открытая связь', 'T-003': 'закрытая связь' },
          builds_on: [{ decision: 'D-0', reason: 'длинная причина опоры' }],
          body: '',
          body_cut: true,
          path: '/repo/qed/.qed/tasks/T-001.md',
        },
        {
          id: 'T-002',
          title: 'Открытая',
          status: 'doing',
          created: '2026-11-03T10:00:00Z',
          updated: '2026-11-03T10:00:00Z',
          parent: null,
          depends_on: [],
          related: [],
          tags: ['perf'],
          files: ['c.ts'],
          decisions: [],
          sessions: [],
          linked: true,
          merge: 'none',
          link_reasons: { 'T-001': 'опора' },
          body: 'описание',
          path: '/repo/qed/.qed/tasks/T-002.md',
        },
        {
          id: 'T-003',
          title: 'Другая закрытая',
          status: 'done',
          created: '2026-11-01T10:00:00Z',
          updated: '2026-11-01T10:00:00Z',
          parent: null,
          depends_on: [],
          related: [],
          tags: [],
          files: [],
          decisions: [],
          sessions: [],
          linked: true,
          merge: 'merged',
          link_reasons: {},
          body: '',
          body_cut: true,
          path: '/repo/qed/.qed/tasks/T-003.md',
        },
      ],
      records: [
        {
          id: 'D-1',
          task: 'T-001',
          date: '2026-11-02',
          title: 'Решение 1',
          class: 'B',
          status: 'accepted',
          reusable: true,
          human_reviewed: false,
          stale: false,
          files: ['a.ts', 'b.ts'],
          tags: ['perf', 'ws'],
          summary: 'Первая строка решения\nВторая длинная строка\nТретья строка',
          analysis: null,
          supersedes: [],
          revises: [],
          built_on: [],
        },
      ],
      sessions: [],
      away: [],
      graph: { nodes: [{ id: 'T-001', kind: 'task', title: 'Закрытая', status: 'done' }], edges: [{ from: 'T-002', to: 'T-001', kind: 'related' }] },
      linking: [],
      releases: [
        { task: 'T-001', status: 'ok', started: '2026-11-02T10:00:00Z', base: 'aaa', head: 'bbb' },
        { task: 'T-003', status: 'skipped', started: '2026-11-01T10:00:00Z', base: 'ccc', head: 'ddd' },
        { task: 'T-004', status: 'skipped', asked: true, started: '2026-11-01T10:00:00Z', base: 'eee', head: 'fff' },
      ],
      merge_waits: [],
      plans: [],
      overlaps: [],
      fixing: [],
      reviews: [],
      images: [],
    };
    const chatSeq = { s1: 10 };
    const chatRing: Array<{ seq: number; json: string }> = [];
    const snapshotLimits: number[] = [];
    Object.assign(app, {
      root: repoRoot,
      buildState: (_withRecords = false, opts?: { slim?: boolean }) => (opts?.slim ? slimState(state) : state),
      openChat: (id: string) => (id === 's1' ? 's1' : null),
      chat: Object.assign(app.chat, {
        snapshot: (session: string, limit: number = CHAT_PAGE) => {
          snapshotLimits.push(limit);
          return { session, seq: chatSeq.s1, items: [], more: false, agents: [], journal: 'ok' as const };
        },
        seqOf: () => chatSeq.s1,
        since: (_session: string, since: number) => {
          if (since === chatSeq.s1) return [];
          const missed = chatRing.filter((e) => e.seq > since).map((e) => e.json);
          return missed.length ? missed : null;
        },
      }),
    });
    return { app, pty, state, repoRoot, chatSeq, chatRing, snapshotLimits };
  }

  it('slimState trims unused graph, closed files/reasons, record files/tags/summary, and unshown skipped releases while keeping open tasks intact', () => {
    const { state } = makeRichApp();
    const s = slimState(state);
    expect(s.graph).toEqual({ nodes: [], edges: [] });
    const t1 = s.tasks.find((t) => t.id === 'T-001')!;
    expect(t1.files).toEqual([]);
    expect(t1.link_reasons).toEqual({ 'T-002': 'открытая связь' });
    expect(t1.builds_on).toEqual([{ decision: 'D-0', reason: '' }]);
    const t2 = s.tasks.find((t) => t.id === 'T-002')!;
    expect(t2.files).toEqual(['c.ts']);
    expect(t2.body).toBe('описание');
    expect(s.records[0].files).toEqual([]);
    expect(s.records[0].tags).toEqual([]);
    expect(s.records[0].summary).toBe('Первая строка решения');
    expect(s.releases?.map((r) => [r.task, r.status, r.base, r.head])).toEqual([
      ['T-001', 'ok', '', ''],
      ['T-004', 'skipped', '', ''],
    ]);
  });

  it('keeps hidden device sockets alive past multiple ping intervals with zero outbound traffic, then replays deltas and chat ops on presence: true', async () => {
    const { remote } = deviceGate();
    const { app, chatSeq, chatRing, snapshotLimits } = makeRichApp();
    // Generous pingIntervalMs avoids killing a visible socket during Windows CPU stalls before it parks hidden.
    const { port } = await listen(app, { remote, pingIntervalMs: 150, hiddenIdleMaxMs: 5_000 });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?slim=1`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    cleanups.push(async () => ws.close());
    const inbox: ServerMessage[] = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
    await new Promise<void>((r) => ws.once('open', () => r()));
    await expect.poll(() => inbox.some((m) => m.type === 'state'), { timeout: 5_000 }).toBe(true);
    const firstState = inbox.find((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state')!;
    expect(typeof firstState.seq).toBe('number');
    expect(firstState.state.graph).toEqual({ nodes: [], edges: [] });

    // Open chat on device: receives CHAT_DEVICE_PAGE snapshot
    ws.send(JSON.stringify({ type: 'chat-open', session: 's1' }));
    await expect.poll(() => inbox.some((m) => m.type === 'chat'), { timeout: 5_000 }).toBe(true);
    expect(snapshotLimits).toEqual([CHAT_DEVICE_PAGE]);

    // Park hidden: wait > 3 ping intervals while deltas, toasts, and chat ops occur — ZERO frames should arrive
    ws.send(JSON.stringify({ type: 'presence', visible: false }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const mark = inbox.length;

    app.emit('message', { type: 'task-removed', id: 'T-003' } satisfies ServerMessage);
    app.emit('message', { type: 'toast', level: 'info', message: 'тихо' } satisfies ServerMessage);
    chatSeq.s1 = 11;
    const chatOpJson = JSON.stringify({ type: 'chat-ops', session: 's1', seq: 11, ops: [] } satisfies ServerMessage);
    chatRing.push({ seq: 11, json: chatOpJson });
    app.chat.emit('ops', 's1', 11, chatOpJson);

    await new Promise((r) => setTimeout(r, 520)); // > 3 ping intervals: socket stays OPEN and silent!
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(inbox.slice(mark)).toEqual([]);

    // Wake up: missed delta + state-sync + missed chat-ops arrive in order (no full state, no toast!)
    ws.send(JSON.stringify({ type: 'presence', visible: true }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.slice(mark).some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const after = inbox.slice(mark);
    expect(after.map((m) => m.type)).toEqual(['task-removed', 'state-sync', 'chat-ops', 'pong']);
    expect(after.some((m) => m.type === 'state' || m.type === 'toast')).toBe(false);
  });

  it('terminates hidden device sockets after hiddenIdleMaxMs and immediately on revocation', async () => {
    const { remote, revoke } = deviceGate();
    const { app } = makeRichApp();
    const { port } = await listen(app, { remote, pingIntervalMs: 50, hiddenIdleMaxMs: 200 });

    const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws?slim=1`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    const closed1 = new Promise<number>((r) => ws1.once('close', (code) => r(code)));
    await new Promise<void>((r) => ws1.once('open', () => r()));
    ws1.send(JSON.stringify({ type: 'presence', visible: false }));
    expect(await closed1).toBe(1006);

    const { port: port2 } = await listen(app, { remote, pingIntervalMs: 5_000, hiddenIdleMaxMs: 10_000 });
    const ws2 = new WebSocket(`ws://127.0.0.1:${port2}/ws?slim=1`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    const closed2 = new Promise<number>((r) => ws2.once('close', (code) => r(code)));
    await new Promise<void>((r) => ws2.once('open', () => r()));
    ws2.send(JSON.stringify({ type: 'presence', visible: false }));
    await new Promise((r) => setTimeout(r, 20));
    revoke('phone-1');
    expect(await closed2).toBe(WS_CLOSE_UNPAIRED);
  });

  it('supports ?since=<seq>&repo=<root>&slim=1 incremental reconnects and falls back to full slim state on state broadcast or repo mismatch', async () => {
    const { app, state, repoRoot } = makeRichApp();
    const { port } = await listen(app);

    const openClient = async (query: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`);
      cleanups.push(async () => ws.close());
      const inbox: ServerMessage[] = [];
      ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
      await new Promise<void>((r) => ws.once('open', () => r()));
      return { ws, inbox };
    };

    // Initial connect
    const c1 = await openClient('?slim=1');
    await expect.poll(() => c1.inbox.some((m) => m.type === 'state')).toBe(true);
    const seq0 = (c1.inbox.find((m) => m.type === 'state') as Extract<ServerMessage, { type: 'state' }>).seq!;
    c1.ws.close();

    // Reconnect with 0 changes → state-sync + drafts only (no state)
    const c2 = await openClient(`?slim=1&since=${seq0}&repo=${encodeURIComponent(repoRoot)}`);
    await expect.poll(() => c2.inbox.some((m) => m.type === 'drafts')).toBe(true);
    expect(c2.inbox.map((m) => m.type)).toEqual(['state-sync', 'drafts']);
    c2.ws.close();

    // Emit 2 deltas while disconnected, then reconnect → replays only those 2 deltas + state-sync + drafts
    app.emit('message', { type: 'task-removed', id: 'T-003' } satisfies ServerMessage);
    app.emit('message', { type: 'session-removed', id: 's1' } satisfies ServerMessage);
    const c3 = await openClient(`?slim=1&since=${seq0}&repo=${encodeURIComponent(repoRoot)}`);
    await expect.poll(() => c3.inbox.some((m) => m.type === 'drafts')).toBe(true);
    expect(c3.inbox.map((m) => m.type)).toEqual(['task-removed', 'session-removed', 'state-sync', 'drafts']);
    const seq2 = (c3.inbox.find((m) => m.type === 'state-sync') as Extract<ServerMessage, { type: 'state-sync' }>).seq;
    expect(seq2).toBe(seq0 + 2);
    c3.ws.close();

    // Different repo → full slim state
    const c4 = await openClient(`?slim=1&since=${seq2}&repo=${encodeURIComponent('/repo/other')}`);
    await expect.poll(() => c4.inbox.some((m) => m.type === 'state')).toBe(true);
    expect(c4.inbox.map((m) => m.type)).toEqual(['state', 'drafts']);
    c4.ws.close();

    // Full state broadcast invalidates older `since` → full slim state
    app.emit('message', { type: 'state', state } satisfies ServerMessage);
    const c5 = await openClient(`?slim=1&since=${seq2}&repo=${encodeURIComponent(repoRoot)}`);
    await expect.poll(() => c5.inbox.some((m) => m.type === 'state')).toBe(true);
    expect(c5.inbox.map((m) => m.type)).toEqual(['state', 'drafts']);
    c5.ws.close();
  });

  it('PC client gets CHAT_PAGE chat snapshots while device gets CHAT_DEVICE_PAGE', async () => {
    const { app, snapshotLimits } = makeRichApp();
    const { port } = await listen(app);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?slim=1`);
    cleanups.push(async () => ws.close());
    const inbox: ServerMessage[] = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({ type: 'chat-open', session: 's1' }));
    await expect.poll(() => inbox.some((m) => m.type === 'chat')).toBe(true);
    expect(snapshotLimits).toEqual([CHAT_PAGE]);
  });

  it('T-341: defers device permission updates while hidden and pushes `{type:"me"}` on wake', async () => {
    let settingsAllowed = false;
    const listeners = new Set<(id: string) => void>();
    const remote: WsDeviceGate = {
      origin: 'https://board.example',
      hostAllowed: () => true,
      authenticate: () => ({ id: 'phone-1' }),
      paired: () => true,
      deviceInfo: (id) => ({
        id,
        name: 'Телефон',
        added: '2026-12-22T10:00:00Z',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: false, commands: false, settings: settingsAllowed },
      }),
      connected: () => undefined,
      disconnected: () => undefined,
      presence: () => undefined,
      onRevoked: () => () => undefined,
      onUpdated: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const { app } = makeRichApp();
    const { port } = await listen(app, { remote, pingIntervalMs: 5_000, hiddenIdleMaxMs: 10_000 });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?slim=1`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    cleanups.push(async () => ws.close());
    const inbox: ServerMessage[] = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
    await new Promise<void>((r) => ws.once('open', () => r()));
    await expect.poll(() => inbox.some((m) => m.type === 'me'), { timeout: 5_000 }).toBe(true);

    // Park hidden, then change permissions on PC → stays silent while hidden
    ws.send(JSON.stringify({ type: 'presence', visible: false }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const mark = inbox.length;

    settingsAllowed = true;
    for (const fn of listeners) fn('phone-1');
    await new Promise((r) => setTimeout(r, 80));
    expect(inbox.slice(mark)).toEqual([]);

    // Wake up → fresh `{type:'me'}` with settings: true arrives before pong
    ws.send(JSON.stringify({ type: 'presence', visible: true }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.slice(mark).some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const me = inbox.slice(mark).find((m): m is Extract<ServerMessage, { type: 'me' }> => m.type === 'me');
    expect(me?.device.permissions?.settings).toBe(true);
  });

  it('T-364: pushes settings broadcast immediately to visible clients and defers it for hidden devices until wake', async () => {
    const { remote } = deviceGate();
    const { app } = makeRichApp();
    const { port } = await listen(app, { remote, pingIntervalMs: 5_000, hiddenIdleMaxMs: 10_000 });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?slim=1`, {
      headers: { Origin: 'https://board.example', Host: 'board.example', Cookie: '__Host-qed=ok' },
    });
    cleanups.push(async () => ws.close());
    const inbox: ServerMessage[] = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(String(raw)) as ServerMessage));
    await new Promise<void>((r) => ws.once('open', () => r()));
    await expect.poll(() => inbox.some((m) => m.type === 'state'), { timeout: 5_000 }).toBe(true);

    const payload = {
      settings: { limits_hidden_agents: ['claude'] },
      inherited_effort: null,
      link_inherited: { model: 'opus', effort: 'medium' },
    } as unknown as Extract<ServerMessage, { type: 'settings' }>['settings'];
    app.emit('message', { type: 'settings', settings: payload } satisfies ServerMessage);
    await expect.poll(() => inbox.some((m) => m.type === 'settings'), { timeout: 5_000 }).toBe(true);

    ws.send(JSON.stringify({ type: 'presence', visible: false }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const mark = inbox.length;

    const updated = { ...payload, settings: { ...payload.settings, limits_hidden_agents: ['codex'] } };
    app.emit('message', { type: 'settings', settings: updated } satisfies ServerMessage);
    await new Promise((r) => setTimeout(r, 80));
    expect(inbox.slice(mark)).toEqual([]);

    ws.send(JSON.stringify({ type: 'presence', visible: true }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await expect.poll(() => inbox.slice(mark).some((m) => m.type === 'pong'), { timeout: 5_000 }).toBe(true);
    const synced = inbox.slice(mark).find((m): m is Extract<ServerMessage, { type: 'settings' }> => m.type === 'settings');
    expect(synced?.settings.settings.limits_hidden_agents).toEqual(['codex']);
  });
});
