import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  END_REASON_IDLE,
  END_REASON_TASK_CLOSED,
  SESSION_ORDER_GROUP_MAX,
  SESSION_ORDER_LOOSE,
  type AppState,
  type CreateSessionResponse,
  type ErrorResponse,
  type ServerMessage,
  type SessionOrder,
} from '../shared/api.js';
import { nowIso } from '../shared/schema.js';
import { writeSession } from '../shared/store.js';
import {
  SESSION_ORDER_GROUPS_MAX,
  SessionOrderStore,
  applySessionMove,
  applySessionOrderUpdate,
  orderFromRaw,
  parseMovePosition,
  parseSessionOrderUpdate,
  pruneSessionOrderGroup,
  readSessionOrder,
  removeFromSessionOrder,
  sessionGroupKey,
  sessionOrderNextTo,
} from './sessionorder.js';
import { rootKey } from './state.js';
import { startServer } from './serve.js';
import { FAKE_CLAUDE, api, connect, fakeRunner, makeRepo } from './server-testkit.js';

const A = path.resolve(os.tmpdir(), 'qed-order-a');
const B = path.resolve(os.tmpdir(), 'qed-order-b');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-sess-order-'));
  dirs.push(d);
  return path.join(d, 'session-order.json');
}

describe('T-324: ~/.qed/session-order.json — manual order of sessions per group', () => {
  it('the file next to the recent list: recent.json → session-order.json, <x>-recent.json → <x>-session-order.json', () => {
    expect(sessionOrderNextTo(path.join('h', 'recent.json'))).toBe(path.join('h', 'session-order.json'));
    expect(sessionOrderNextTo(path.join('h', 'qed-1-recent.json'))).toBe(path.join('h', 'qed-1-session-order.json'));
    expect(sessionOrderNextTo(path.join('h', 'list.json'))).toBe(path.join('h', 'list-session-order.json'));
  });

  it('tolerant parsing: skips relative keys, non-arrays, empties and duplicate ids; normalizes Windows keys', () => {
    expect(orderFromRaw(null)).toEqual({});
    expect(orderFromRaw(['x'])).toEqual({});
    const parsed = orderFromRaw({
      [SESSION_ORDER_LOOSE]: ['s1', '', 5, 's1', 's2'],
      [A]: ['a1', 'a2', 'a1'],
      relative: ['bad'],
      [B]: [],
    });
    expect(parsed).toEqual({
      [SESSION_ORDER_LOOSE]: ['s1', 's2'],
      [rootKey(A)]: ['a1', 'a2'],
    });
    const file = tmpFile();
    fs.writeFileSync(file, '{ broken json');
    expect(readSessionOrder(file)).toEqual({});
    expect(readSessionOrder(path.join(path.dirname(file), 'missing.json'))).toEqual({});
  });

  it('PATCH body and move position validation: plain Russian refusals', () => {
    expect(parseSessionOrderUpdate([])).toMatch(/ожидался объект/);
    expect(parseSessionOrderUpdate({ group: 'rel', ids: [] })).toMatch(/полный путь/);
    expect(parseSessionOrderUpdate({ group: A, ids: 's1' })).toMatch(/список номеров/);
    expect(parseSessionOrderUpdate({ group: A, ids: [''] })).toMatch(/непустые строки/);
    expect(parseSessionOrderUpdate({ group: A, ids: Array.from({ length: SESSION_ORDER_GROUP_MAX + 1 }, (_, i) => `s${i}`) })).toMatch(
      new RegExp(`не больше ${SESSION_ORDER_GROUP_MAX}`),
    );
    expect(parseSessionOrderUpdate({ group: null, ids: [' s1 ', 's2'] })).toEqual({ group: null, ids: ['s1', 's2'] });
    expect(parseSessionOrderUpdate({ group: `${A}${path.sep}`, ids: ['a1'] })).toEqual({ group: A, ids: ['a1'] });

    expect(parseMovePosition({ index: -1 })).toMatch(/целое число/);
    expect(parseMovePosition({ index: 1.5 })).toMatch(/целое число/);
    expect(parseMovePosition({ order: 'x' })).toMatch(/список номеров/);
    expect(parseMovePosition({ order: [''] })).toMatch(/непустые строки/);
    expect(parseMovePosition({ index: 2, order: ['s1', 's2'] })).toEqual({ index: 2, order: ['s1', 's2'] });
    expect(parseMovePosition({})).toEqual({});
  });

  it('update preserves unmentioned ids in the group (e.g. hidden idle-asleep sessions) and keeps loose across group limit', () => {
    const kA = sessionGroupKey(A);
    let o: SessionOrder = { [kA]: ['a1', 'a-sleep', 'a2'], [SESSION_ORDER_LOOSE]: ['l1'] };
    o = applySessionOrderUpdate(o, kA, ['a2', 'a1']);
    expect(o[kA]).toEqual(['a2', 'a1', 'a-sleep']);
    expect(o[SESSION_ORDER_LOOSE]).toEqual(['l1']);

    let big: SessionOrder = { [SESSION_ORDER_LOOSE]: ['l1'] };
    for (let i = 0; i <= SESSION_ORDER_GROUPS_MAX + 3; i++) {
      big = applySessionOrderUpdate(big, sessionGroupKey(path.resolve(os.tmpdir(), `grp-${i}`)), [`s${i}`]);
    }
    expect(big[SESSION_ORDER_LOOSE]).toEqual(['l1']);
    expect(Object.keys(big).filter((k) => k !== SESSION_ORDER_LOOSE)).toHaveLength(SESSION_ORDER_GROUPS_MAX);
  });

  it('move updates source and destination groups with explicit order, index, or append-to-end', () => {
    const kA = sessionGroupKey(A);
    const kB = sessionGroupKey(B);
    let o: SessionOrder = { [kA]: ['a1', 'a2'], [kB]: ['b1', 'b-sleep', 'b2'] };
    // explicit order from UI preserves unmentioned idle-asleep session in destination
    o = applySessionMove(o, 'a1', kA, kB, { order: ['b1', 'a1', 'b2'] });
    expect(o[kA]).toEqual(['a2']);
    expect(o[kB]).toEqual(['b1', 'a1', 'b2', 'b-sleep']);

    // index without order inserts into destination seeded with existingTo
    o = applySessionMove(o, 'a2', kA, SESSION_ORDER_LOOSE, { index: 1, existingTo: ['l1', 'l2'] });
    expect(o[kA]).toBeUndefined();
    expect(o[SESSION_ORDER_LOOSE]).toEqual(['l1', 'a2', 'l2']);

    // omitted index & order appends to end
    o = applySessionMove(o, 'a2', SESSION_ORDER_LOOSE, kA, { existingTo: ['x1'] });
    expect(o[SESSION_ORDER_LOOSE]).toEqual(['l1', 'l2']);
    expect(o[kA]).toEqual(['x1', 'a2']);
  });

  it('remove and scoped prune clean gone ids without touching live, idle-asleep or other groups', () => {
    const kA = sessionGroupKey(A);
    const kB = sessionGroupKey(B);
    const initial: SessionOrder = { [kA]: ['live', 'idle', 'gone'], [kB]: ['b-idle'] };
    const pruned = pruneSessionOrderGroup(initial, kA, new Set(['live', 'idle']));
    expect(pruned.changed).toBe(true);
    expect(pruned.next).toEqual({ [kA]: ['live', 'idle'], [kB]: ['b-idle'] });

    const removed = removeFromSessionOrder(pruned.next, 'live');
    expect(removed.changed).toBe(true);
    expect(removed.next).toEqual({ [kA]: ['idle'], [kB]: ['b-idle'] });
    expect(removeFromSessionOrder(removed.next, 'missing').changed).toBe(false);
  });

  it('store writes atomically and reloads when changed on disk', () => {
    const file = tmpFile();
    const store = new SessionOrderStore(file);
    expect(store.get()).toEqual({});
    const saved = store.update(SESSION_ORDER_LOOSE, ['l2', 'l1']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(saved);
    expect(store.get()).toBe(store.get());

    fs.writeFileSync(file, JSON.stringify({ [SESSION_ORDER_LOOSE]: ['l1', 'l2'] }));
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    expect(store.get()).toEqual({ [SESSION_ORDER_LOOSE]: ['l1', 'l2'] });
  });
});

describe('T-324: server HTTP/WS session-order, delta ring, moveChat positioning and idle-sleep pruning', () => {
  it('GET/PATCH /api/session-order persists across restarts, broadcasts WS delta + delta ring replay, updates on move and preserves idle-asleep sessions', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-order-srv-'));
    dirs.push(tmp);
    const repoA = makeRepo('order-a');
    const repoB = makeRepo('order-b');
    dirs.push(repoA, repoB);
    const recentFile = path.join(tmp, 'recent.json');
    const settingsFile = path.join(tmp, 'settings.json');
    const orderFile = sessionOrderNextTo(recentFile);

    // Seed an idle-asleep session and a long-gone id in repoA before server boot
    writeSession(repoA, {
      session_id: 'idle-a',
      task: null,
      chat: true,
      state: 'ended',
      end_reason: END_REASON_IDLE,
      started: nowIso(),
      updated: nowIso(),
      ended: nowIso(),
      cwd: repoA,
    });
    writeSession(repoA, {
      session_id: 'closed-a',
      task: 'T-001',
      state: 'ended',
      end_reason: END_REASON_TASK_CLOSED,
      started: nowIso(),
      updated: nowIso(),
      ended: nowIso(),
      cwd: repoA,
    });
    fs.writeFileSync(
      orderFile,
      JSON.stringify({
        [rootKey(repoA)]: ['idle-a', 'closed-a', 'vanished-id'],
        [rootKey(repoB)]: ['other-proj-idle'],
      }),
    );

    const savedBin = process.env.QED_CLAUDE_BIN;
    const savedHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_CLAUDE_HOME = path.join(tmp, 'claude');
    const srv = await startServer({
      root: repoA,
      port: 0,
      host: '127.0.0.1',
      runner: fakeRunner(repoA).runner,
      recentFile,
      settingsFile,
      log: () => {},
      watch: false,
      updates: false,
      buildCheck: false,
    });
    const base = srv.url;
    try {
      // On setRepo(repoA): idle-a kept, closed-a & vanished-id pruned, repoB untouched!
      const g0 = await api<SessionOrder>(base, 'GET', '/api/session-order');
      expect(g0.status).toBe(200);
      expect(g0.body).toEqual({
        [rootKey(repoA)]: ['idle-a'],
        [rootKey(repoB)]: ['other-proj-idle'],
      });

      // Connect slim WS client to track delta + stateSeq replay (T-282)
      const c1 = await connect(`${base.replace('http', 'ws')}/ws?slim=1`);
      const first = (await c1.waitFor((m): m is Extract<ServerMessage, { type: 'state' }> => m.type === 'state'));
      expect(first.state.session_order).toEqual(g0.body);
      const seqBefore = first.seq!;

      // Invalid PATCH rejected with 400
      const bad = await api<ErrorResponse>(base, 'PATCH', '/api/session-order', { group: 'relative', ids: ['a'] });
      expect(bad.status).toBe(400);

      // Valid PATCH saves to disk and broadcasts `session-order` WS delta
      const p1 = await api<SessionOrder>(base, 'PATCH', '/api/session-order', { group: null, ids: ['l2', 'l1'] });
      expect(p1.status).toBe(200);
      expect(p1.body[SESSION_ORDER_LOOSE]).toEqual(['l2', 'l1']);
      const delta = await c1.waitFor((m): m is Extract<ServerMessage, { type: 'session-order' }> => m.type === 'session-order');
      expect(delta.order[SESSION_ORDER_LOOSE]).toEqual(['l2', 'l1']);
      c1.close();

      // Reconnecting with `?since=<seqBefore>&repo=<repoA>` replays the `session-order` delta from the ring!
      const c2 = await connect(`${base.replace('http', 'ws')}/ws?slim=1&since=${seqBefore}&repo=${encodeURIComponent(repoA)}`);
      const replayed = await c2.waitFor((m): m is Extract<ServerMessage, { type: 'session-order' }> => m.type === 'session-order');
      expect(replayed.order[SESSION_ORDER_LOOSE]).toEqual(['l2', 'l1']);
      await c2.waitFor((m): m is Extract<ServerMessage, { type: 'state-sync' }> => m.type === 'state-sync');
      c2.close();

      // Spawn two chats in repoA and one loose chat, then move loose chat into slot 0 of repoA via POST /move { to, index, order }
      const s1 = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, loose: false, repo: repoA });
      const s2 = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, loose: false, repo: repoA });
      const sl = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, loose: true, repo: repoA });
      expect([s1.status, s2.status, sl.status]).toEqual([201, 201, 201]);
      const id1 = s1.body.session.session_id;
      const id2 = s2.body.session.session_id;
      const idL = sl.body.session.session_id;

      // Save explicit order for repoA and loose
      await api<SessionOrder>(base, 'PATCH', '/api/session-order', { group: repoA, ids: [id2, id1] });
      await api<SessionOrder>(base, 'PATCH', '/api/session-order', { group: null, ids: [idL] });

      // Move loose chat into repoA between id2 and id1 (works whether waiting or starting/deferred T-205!)
      const mv = await api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${idL}/move`, {
        to: repoA,
        index: 1,
        order: [id2, idL, id1],
      });
      expect(mv.status).toBe(200);
      const stAfterMove = await api<AppState>(base, 'GET', '/api/state');
      expect(stAfterMove.body.session_order?.[rootKey(repoA)]?.slice(0, 3)).toEqual([id2, idL, id1]);
      expect(stAfterMove.body.session_order?.[SESSION_ORDER_LOOSE]).not.toContain(idL);

      // Killing a session removes it from session-order.json
      const del = await api(base, 'DELETE', `/api/sessions/${id1}`);
      expect(del.status).toBe(200);
      const afterKill = await api<SessionOrder>(base, 'GET', '/api/session-order');
      expect(afterKill.body[rootKey(repoA)]).not.toContain(id1);
      expect(afterKill.body[rootKey(repoA)]).toContain('idle-a');
    } finally {
      await srv.close();
      if (savedBin === undefined) delete process.env.QED_CLAUDE_BIN;
      else process.env.QED_CLAUDE_BIN = savedBin;
      if (savedHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = savedHome;
    }

    // Order survives a full server restart (re-reading session-order.json from disk)
    const persisted = readSessionOrder(orderFile);
    expect(persisted[rootKey(repoA)]).toContain('idle-a');
    expect(persisted[rootKey(repoB)]).toEqual(['other-proj-idle']);
  }, 30_000);
});
