/**
 * WebSocket `/ws` (SPEC §«HTTP/WS API»): `state` on connect, deltas via App broadcasts, terminal attach/detach/input/resize.
 * Attach answers with a snapshot of the screen (`term-scrollback`, PtyManager.snapshot); output that arrives while
 * it is built is held and sent right after it, so the client neither loses nor repeats a chunk.
 * Pings every 30 s; dead sockets are terminated. A client that cannot keep up with pty output (> 8 MB buffered)
 * loses `term` frames (and gets one toast) instead of growing server memory. Browser origins are checked (origin.ts),
 * the Host must name this machine (http.ts `localHostAllowed`, else 421); frames above 2 MB close the socket (1009).
 * `ping` → `pong` (the board's heartbeat after a phone wakes).
 *
 * The device listener (T-034, remote/gate.ts) attaches its own server with `remote`: the upgrade needs the Origin
 * https://<domain> exactly and the device cookie (else 403 / 401); `remote` messages (the pairing code among them) never
 * go to its clients; `presence` tells which device looks at its board; a revoked device's sockets close with
 * WS_CLOSE_UNPAIRED, and every message of a device checks it is still paired. Its frames from 1 KB go compressed
 * (permessage-deflate, T-041): a phone is behind a mobile network and the VPS. A device that does not look at its board
 * gets no full `state` but one of another project (T-227): Android freezes the app in the background and its socket
 * piles them up — six of up to 1.5 MB in four minutes of work, each read through on the way back before the board showed
 * anything new; the state comes once, fresh, with its `presence` visible.
 *
 * The chat of a session (T-053, chat/hub.ts): `chat-open` subscribes the board — a snapshot (`chat`) once the journal
 * is read, or with `since` the `chat-ops` it missed when the hub still keeps them; then each change as it comes, to the
 * boards that opened that chat only (the PC's and the devices' alike). A board that cannot keep up (> HIGH_WATER_BYTES
 * buffered) loses no change silently: its chat is marked lagging and gets a snapshot once its buffer empties.
 *
 * The drafts of the chat field (T-148, App.drafts): `drafts` after `state` on connect; a board's `draft` goes to every
 * other board of both listeners as `draft`, and back to it as `draft-ack` — after any `draft` of others sent before it.
 */
import type http from 'node:http';
import type https from 'node:https';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { CHAT_DEVICE_PAGE, CHAT_PAGE, DRAFT_TEXT_MAX, ROUTES, WS_CLOSE_UNPAIRED, isPresenceClientKind, type ClientMessage, type DeviceInfo, type DraftPaste, type PresenceClientKind, type ServerMessage } from '../shared/api.js';
import { shorten } from '../shared/labels.js';
import { slimState, type App } from './app.js';
import { decodeDraftPastes } from './chat/pastes.js';
import { isLiveState } from './graph.js';
import { localHostAllowed } from './http.js';
import { originAllowed } from './origin.js';
import { isHumanTerminalInput } from './presence/tracker.js';
import { sameRoot } from './state.js';

export const PING_INTERVAL_MS = 30_000;
/** How long a hidden mobile socket stays quietly parked without pings before being reclaimed (T-282). */
export const HIDDEN_IDLE_MAX_MS = 10 * 60_000;
/** Recent state-affecting deltas kept for `?since=<seq>&repo=<root>` reconnects and wake catch-up (T-282). */
export const STATE_RING_MAX = 200;
export const STATE_RING_MAX_BYTES = 2 * 1024 * 1024;
export const HIGH_WATER_BYTES = 8 * 1024 * 1024;
export const MAX_INPUT_CHARS = 1024 * 1024;
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

const STATE_DELTA_TYPES = new Set<ServerMessage['type']>([
  'task',
  'task-removed',
  'record',
  'session',
  'session-removed',
  'away',
  'session-order',
  'link-result',
  'release',
  'task-images',
  'helpers',
  'helper-limits',
  'agy-models',
  'accounts',
  'account-login',
  'limit-sleep',
  'codex-limit-sleep',
  'agy-limit-sleep',
  'update',
]);

/** A terminal a client is attached to. Until its snapshot is sent, live frames wait in `held`. */
interface Sub {
  live: boolean;
  held: Array<{ seq: number; text: string }>;
  heldBytes: number;
  /** `held` overflowed while the snapshot was being built: build a fresh one instead of sending the stale one */
  stale: boolean;
  /** device is hidden: output is held quietly and re-snapshotted on return */
  paused: boolean;
  dirty: boolean;
}

/** Live frames held per attaching terminal at most; beyond that the snapshot is rebuilt (a burst of output). */
export const HELD_MAX_BYTES = 4 * 1024 * 1024;

/** A chat a client follows. */
interface ChatSub {
  /** its snapshot (or the changes it missed) went out: changes go as they come */
  live: boolean;
  /** the board could not keep up: no changes go; a snapshot follows once its buffer empties */
  lagging: boolean;
  /** last chat seq sent to this client */
  lastSeq: number | null;
  /** device is hidden: ops are not pushed; missed ops replay on `presence: true` */
  paused: boolean;
  pausedSeq: number | null;
  dirty: boolean;
}

/** A lagging board's buffer is looked at this often; below CHAT_LOW_WATER_BYTES its chats get snapshots. */
export const CHAT_CATCH_UP_MS = 250;
export const CHAT_LOW_WATER_BYTES = 1024 * 1024;

interface Client {
  connId: string;
  ws: WebSocket;
  alive: boolean;
  subs: Map<string, Sub>;
  /** chats the board follows, by session (the terminal's own id) */
  chats: Map<string, ChatSub>;
  /** the look at the buffer of a lagging board */
  catchUp: ReturnType<typeof setInterval> | null;
  /** the overflow toast was sent (once per client) */
  overflowToasted: boolean;
  /** connected with `?records=1`: every `state` message carries record nodes */
  withRecords: boolean;
  /** connected with `?slim=1`: omits unused `graph` and trims heavy closed-card / record fields (T-282) */
  slim: boolean;
  /** the device this socket belongs to (the device listener); null — the board on the PC */
  device: string | null;
  /** a device whose board is not looked at (`presence` false): parked quietly with zero outbound traffic (T-282) */
  hidden: boolean;
  /** when the device went hidden, ms */
  hiddenAt: number | null;
  /** `stateSeq` this client held when it went hidden */
  hiddenSeq: number | null;
  /** latest `stateSeq` sent to this client */
  stateSeq: number;
  /** state or deltas arrived while hidden: replay deltas or send fresh state on `presence` visible */
  stateDue: boolean;
  /** drafts changed while hidden: send snapshot on `presence` visible */
  draftsDue: boolean;
  /** this device's own info/permissions changed while hidden: send `me` on `presence` visible (T-341) */
  deviceDue: boolean;
  /** board settings changed while hidden: send latest `settings` on `presence` visible (T-364) */
  settingsDue: boolean;
  /** the project of the last state synced to this client */
  root: string | null;
}

export interface WsHandle {
  clients(): number;
  close(): void;
}

/** What the device listener tells the WebSocket layer about devices (remote/service.ts implements it). */
export interface WsDeviceGate {
  /** https://<domain>: the only Origin a device's board opens its socket from */
  origin: string;
  /** the Host header names the domain */
  hostAllowed(host: string | undefined): boolean;
  /** the device of the upgrade request by its Cookie header; null — not paired */
  authenticate(cookieHeader: string | string[] | undefined): { id: string } | null;
  /** the device is still paired */
  paired(id: string): boolean;
  /** current info of a paired device, pushed to its own sockets as `{type:'me', device}` (T-341) */
  deviceInfo?(id: string): DeviceInfo | null;
  connected(id: string, conn: object): void;
  disconnected(id: string, conn: object): void;
  presence(id: string, conn: object, visible: boolean): void;
  /** calls `listener` with the id of every device that loses access; returns the unsubscribe */
  onRevoked(listener: (id: string) => void): () => void;
  /** calls `listener` with the id of a device whose permissions changed while it still has board access; returns the unsubscribe */
  onUpdated?(listener: (id: string) => void): () => void;
}

export interface WsOptions {
  /** the device listener (T-034); absent — the board on the PC */
  remote?: WsDeviceGate;
  /** ping sweep interval, ms (default PING_INTERVAL_MS; tests override) */
  pingIntervalMs?: number;
  /** max quiet parking duration for hidden devices, ms (default HIDDEN_IDLE_MAX_MS; tests override) */
  hiddenIdleMaxMs?: number;
}

/**
 * Frame compression of the device listener: the first `state` alone is ~300 KB of JSON (~70 KB compressed), terminal
 * snapshots shrink as well; frames under {@link DEVICE_DEFLATE_MIN_BYTES} (keys, echo, pings) go as they are. The
 * board on the PC keeps plain frames: over loopback compression would only cost CPU. The size is checked here, per
 * frame (`send`'s `compress`): ws 8 applies its own `threshold` only with `server_no_context_takeover`
 * (lib/sender.js), which would also cost the compression of terminal frames the history of the earlier ones.
 */
export const DEVICE_DEFLATE = {};
export const DEVICE_DEFLATE_MIN_BYTES = 1024;

/** A device socket that does not answer its close frame is cut after this long. */
const UNPAIRED_CLOSE_GRACE_MS = 2_000;
/** Refused upgrades of the device listener reach the journal at most this often. */
const REFUSED_LOG_EVERY_MS = 60_000;

export function attachWs(server: http.Server | https.Server, app: App, log: (line: string) => void = () => {}, o: WsOptions = {}): WsHandle {
  const dev = o.remote ?? null;
  const pingIntervalMs = o.pingIntervalMs ?? PING_INTERVAL_MS;
  const hiddenIdleMaxMs = o.hiddenIdleMaxMs ?? HIDDEN_IDLE_MAX_MS;
  /** Monotonic state sequence & bounded delta ring for incremental reconnects (`?since=&repo=`) and wake catch-up (T-282). */
  let stateSeq = Date.now();
  let ringBaseSeq = stateSeq;
  let ringRoot: string | null = app.root ?? null;
  let ring: Array<{ seq: number; json: string; bytes: number }> = [];
  let ringBytes = 0;
  const sameRepoRoot = (a: string | null, b: string | null): boolean => (!a && !b) || (!!a && !!b && sameRoot(a, b));
  /** the device each accepted upgrade request belongs to: verifyClient → connection */
  const deviceOf = new WeakMap<http.IncomingMessage, string>();
  // the device listener faces the internet: refused upgrades get one journal line a minute, not one per knock
  let refusedSince = 0;
  let refused = 0;
  const logRefused = (origin: string | undefined): void => {
    refused++;
    const now = Date.now();
    if (now - refusedSince < REFUSED_LOG_EVERY_MS) return;
    log(`ws: подключение устройства с чужой страницы отклонено (Origin ${shorten(String(origin), 80)}${refused > 1 ? `; таких за минуту: ${refused}` : ''})`);
    refusedSince = now;
    refused = 0;
  };
  const wss = new WebSocketServer({
    server,
    path: ROUTES.ws,
    maxPayload: MAX_PAYLOAD_BYTES,
    perMessageDeflate: dev ? DEVICE_DEFLATE : false,
    verifyClient: (info, cb) => {
      if (!dev) {
        // DNS rebinding: a page of another name pointed at 127.0.0.1 (its Origin is its own — refused below anyway)
        if (!localHostAllowed(info.req.headers.host)) cb(false, 421, 'misdirected');
        else if (originAllowed(info.origin, app.originPorts())) cb(true);
        else {
          log(`ws: подключение с чужой страницы отклонено (Origin ${info.origin})`);
          cb(false, 403, 'origin not allowed');
        }
        return;
      }
      if (!dev.hostAllowed(info.req.headers.host)) {
        cb(false, 421, 'misdirected');
        return;
      }
      if (info.origin !== dev.origin) {
        logRefused(info.origin);
        cb(false, 403, 'origin not allowed');
        return;
      }
      const auth = dev.authenticate(info.req.headers.cookie);
      if (!auth) {
        cb(false, 401, 'unpaired');
        return;
      }
      deviceOf.set(info.req, auth.id);
      cb(true);
    },
  });
  // ws re-emits the http server's `error` here; without a listener it becomes an uncaught exception
  wss.on('error', (e) => log(`ws: ошибка сервера: ${e.message}`));
  const clients = new Set<Client>();
  let nextConnId = 0;
  let lastSettings: string | null = null;

  /** The device has no access any more: its board shows the pairing screen instead of reconnecting. */
  const closeUnpaired = (c: Client): void => {
    if (c.ws.readyState === c.ws.CLOSED) return;
    try {
      c.ws.close(WS_CLOSE_UNPAIRED, 'unpaired');
    } catch {
      /* closing already */
    }
    setTimeout(() => {
      if (c.ws.readyState !== c.ws.CLOSED) c.ws.terminate();
    }, UNPAIRED_CLOSE_GRACE_MS).unref?.();
  };
  const offRevoked = dev?.onRevoked((id) => {
    for (const c of clients) if (c.device === id) closeUnpaired(c);
  });
  const offUpdated = dev?.onUpdated?.((id) => {
    const info = dev.deviceInfo?.(id) ?? null;
    if (!info) return;
    for (const c of clients) {
      if (c.device !== id) continue;
      if (c.hidden) {
        c.deviceDue = true;
        continue;
      }
      send(c, { type: 'me', device: info });
    }
  });

  const sendRaw = (c: Client, text: string): void => {
    if (c.ws.readyState !== c.ws.OPEN) return;
    try {
      // a device's frame is compressed from 1 KB on; the board on the PC has no compression at all
      if (c.device) c.ws.send(text, { compress: Buffer.byteLength(text) >= DEVICE_DEFLATE_MIN_BYTES });
      else c.ws.send(text);
    } catch (e) {
      log(`ws: не отправлено: ${(e as Error).message}`);
    }
  };
  const send = (c: Client, msg: ServerMessage): void => sendRaw(c, JSON.stringify(msg));
  /** A full state built now for this client (with record nodes when it asked for them, slimmed for `?slim=1`). */
  const sendState = (c: Client): void => {
    try {
      const state = app.buildState(c.withRecords, c.slim && !c.withRecords ? { slim: true, useCache: true } : undefined);
      c.root = state.repo?.root ?? null;
      c.stateSeq = stateSeq;
      if (ring.length === 0) ringRoot = c.root;
      send(c, c.slim ? { type: 'state', state, seq: stateSeq } : { type: 'state', state });
    } catch (e) {
      log(`ws: состояние не собрано: ${(e as Error).message}`);
      send(c, { type: 'error', message: `состояние не собрано: ${(e as Error).message}` });
    }
  };

  /** Replays missed state deltas since `since` when the repo matches and the ring still covers it; returns false when a full `state` is needed. */
  const replayDeltas = (c: Client, since: number, expectedRepo: string | null): boolean => {
    if (c.withRecords) return false;
    const currentRoot = app.root ?? ringRoot;
    if (!sameRepoRoot(expectedRepo, currentRoot)) return false;
    if (since < ringBaseSeq || since > stateSeq) return false;
    for (const entry of ring) if (entry.seq > since) sendRaw(c, entry.json);
    c.root = currentRoot;
    c.stateSeq = stateSeq;
    send(c, { type: 'state-sync', seq: stateSeq });
    return true;
  };

  const onBroadcast = (msg: ServerMessage): void => {
    // the access settings (the pairing code among them) are the PC board's alone
    if (msg.type === 'remote' && dev) return;
    if (msg.type === 'state') {
      stateSeq++;
      ringBaseSeq = stateSeq;
      const root = msg.state.repo?.root ?? null;
      ringRoot = root;
      ring = [];
      ringBytes = 0;
      // the App builds the plain state; clients that asked for slim or record nodes get theirs built once per broadcast
      let plain: string | null = null;
      let slimJson: string | null = null;
      let rich: string | null = null;
      for (const c of clients) {
        if (c.hidden) {
          c.stateDue = true;
          continue;
        }
        c.root = root;
        c.stateSeq = stateSeq;
        c.stateDue = false;
        if (c.withRecords) {
          if (rich === null) {
            try {
              rich = JSON.stringify({ type: 'state', state: app.buildState(true) } satisfies ServerMessage);
            } catch (e) {
              log(`ws: состояние с записями не собрано: ${(e as Error).message}`);
              rich = JSON.stringify(msg);
            }
          }
          sendRaw(c, rich);
        } else if (c.slim) {
          slimJson ??= JSON.stringify({ type: 'state', state: slimState(msg.state), seq: stateSeq } satisfies ServerMessage);
          sendRaw(c, slimJson);
        } else {
          plain ??= JSON.stringify(msg);
          sendRaw(c, plain);
        }
      }
      return;
    }
    const text = JSON.stringify(msg);
    if (STATE_DELTA_TYPES.has(msg.type)) {
      stateSeq++;
      const bytes = Buffer.byteLength(text);
      ring.push({ seq: stateSeq, json: text, bytes });
      ringBytes += bytes;
      while (ring.length > STATE_RING_MAX || ringBytes > STATE_RING_MAX_BYTES) {
        const dropped = ring.shift()!;
        ringBytes -= dropped.bytes;
        ringBaseSeq = dropped.seq;
      }
      for (const c of clients) {
        if (c.hidden) {
          c.stateDue = true;
          continue;
        }
        c.stateSeq = stateSeq;
        sendRaw(c, text);
      }
      return;
    }
    if (msg.type === 'settings') lastSettings = text;
    for (const c of clients) {
      if (c.hidden) {
        if (msg.type === 'drafts') c.draftsDue = true;
        if (msg.type === 'settings') c.settingsDue = true;
        continue;
      }
      sendRaw(c, text);
    }
  };
  app.on('message', onBroadcast);

  const onPtyData = (id: string, chunk: Buffer, seq: number): void => {
    let text: string | null = null;
    for (const c of clients) {
      const sub = c.subs.get(id);
      if (!sub) continue;
      if (c.hidden) {
        sub.dirty = true;
        continue;
      }
      text ??= JSON.stringify({ type: 'term', session: id, data: chunk.toString('base64') } satisfies ServerMessage);
      if (!sub.live) {
        if (sub.stale) continue;
        sub.held.push({ seq, text });
        sub.heldBytes += text.length;
        if (sub.heldBytes > HELD_MAX_BYTES) {
          sub.stale = true;
          sub.held = [];
          sub.heldBytes = 0;
        }
        continue;
      }
      if (c.ws.bufferedAmount > HIGH_WATER_BYTES) {
        if (!c.overflowToasted) {
          c.overflowToasted = true;
          send(c, { type: 'toast', level: 'warn', message: 'терминал: браузер не успевает читать поток, часть вывода пропущена — обнови страницу' });
        }
        continue;
      }
      sendRaw(c, text);
    }
  };
  app.pty.on('data', onPtyData);

  // ---------- the chat (T-053) ----------

  const sendChatSnapshot = (c: Client, session: string, sub?: ChatSub): void => {
    const snapshot = app.chat.snapshot(session, c.device ? CHAT_DEVICE_PAGE : CHAT_PAGE);
    if (snapshot) {
      if (sub) sub.lastSeq = snapshot.seq;
      send(c, { type: 'chat', snapshot });
    } else send(c, { type: 'error', message: 'чат не открыт: сессия не найдена — возможно, уже закрыта' });
  };

  /** The board fell behind: once its buffer is low again, every chat it lagged in gets a snapshot. */
  const catchUp = (c: Client): void => {
    if (c.catchUp) return;
    c.catchUp = setInterval(() => {
      if (c.ws.readyState !== c.ws.OPEN) {
        stopCatchUp(c);
        return;
      }
      if (c.hidden || c.ws.bufferedAmount > CHAT_LOW_WATER_BYTES) return;
      stopCatchUp(c);
      for (const [session, sub] of c.chats) {
        if (!sub.lagging || !sub.live) continue;
        sub.lagging = false;
        sendChatSnapshot(c, session, sub);
      }
    }, CHAT_CATCH_UP_MS);
    c.catchUp.unref?.();
  };
  const stopCatchUp = (c: Client): void => {
    if (c.catchUp) clearInterval(c.catchUp);
    c.catchUp = null;
  };
  /** A chat change goes to the boards that follow that chat; a board too far behind gets a snapshot later instead. */
  const onChatOps = (session: string, seq: number, json: string): void => {
    for (const c of clients) {
      const sub = c.chats.get(session);
      if (!sub || !sub.live) continue;
      if (c.hidden) {
        sub.dirty = true;
        continue;
      }
      if (sub.lagging) continue;
      if (c.ws.bufferedAmount > HIGH_WATER_BYTES) {
        sub.lagging = true;
        catchUp(c);
        continue;
      }
      sub.lastSeq = seq;
      sendRaw(c, json);
    }
  };
  const onChatReset = (session: string): void => {
    for (const c of clients) {
      const sub = c.chats.get(session);
      if (!sub || !sub.live) continue;
      if (c.hidden) {
        sub.dirty = true;
        sub.pausedSeq = null;
        sub.lastSeq = null;
        continue;
      }
      if (sub.lagging || c.ws.bufferedAmount > HIGH_WATER_BYTES) {
        sub.lagging = true;
        catchUp(c);
        continue;
      }
      sendChatSnapshot(c, session, sub);
    }
  };
  /** The session was removed: its chat is gone (the boards learn it from `session-removed`). */
  const onChatClosed = (session: string): void => {
    for (const c of clients) c.chats.delete(session);
  };
  app.chat.on('ops', onChatOps);
  app.chat.on('reset', onChatReset);
  app.chat.on('closed', onChatClosed);

  /** The board follows the chat of `session` (its terminal's id): a snapshot once the journal is read, or what it missed. */
  const openChat = (c: Client, session: string, since: number | undefined): void => {
    let sub = c.chats.get(session);
    if (!sub) {
      sub = { live: false, lagging: false, lastSeq: null, paused: false, pausedSeq: null, dirty: false };
      c.chats.set(session, sub);
      app.chat.retain(session);
    }
    // changes until the answer is out are in it
    sub.live = false;
    sub.paused = false;
    sub.dirty = false;
    const s = sub;
    void app.chat
      .whenReady(session)
      .then(() => {
        if (c.chats.get(session) !== s || c.ws.readyState !== c.ws.OPEN) return;
        if (c.hidden) {
          s.live = true;
          s.lagging = false;
          s.paused = true;
          s.pausedSeq = since ?? null;
          s.dirty = true;
          return;
        }
        const missed = since === undefined ? null : app.chat.since(session, since);
        if (missed) {
          for (const json of missed) sendRaw(c, json);
          s.lastSeq = app.chat.seqOf?.(session) ?? since ?? null;
        } else {
          sendChatSnapshot(c, session, s);
        }
        s.live = true;
        s.lagging = false;
      })
      .catch((e: Error) => {
        log(`ws: чат не открыт: ${e.message}`);
        send(c, { type: 'error', message: `чат не открыт: ${e.message}` });
      });
  };
  /** The board's socket is gone: the chats it followed lose a watcher. */
  const dropChats = (c: Client): void => {
    stopCatchUp(c);
    for (const session of c.chats.keys()) app.chat.release(session);
    c.chats.clear();
  };

  /** Grace period before treating a closed WS as a terminal detach (a page reload reconnects and re-attaches right away). */
  const DETACH_GRACE_MS = 2_000;
  const detachTimers = new Map<string, NodeJS.Timeout>();
  const terminalViewers = (session: string): number => {
    let n = 0;
    for (const cl of clients) if (cl.subs.has(session)) n++;
    return n;
  };
  const cancelDetach = (session: string): void => {
    const t = detachTimers.get(session);
    if (t) clearTimeout(t);
    detachTimers.delete(session);
  };
  const noteDetach = (session: string, graceMs: number): void => {
    if (terminalViewers(session) > 0) return;
    cancelDetach(session);
    if (graceMs <= 0) {
      app.terminalDetached(session);
      return;
    }
    const t = setTimeout(() => {
      detachTimers.delete(session);
      if (terminalViewers(session) === 0) app.terminalDetached(session);
    }, graceMs);
    t.unref?.();
    detachTimers.set(session, t);
  };
  const dropSubs = (c: Client): void => {
    const had = [...c.subs.keys()];
    c.subs.clear();
    for (const session of had) noteDetach(session, DETACH_GRACE_MS);
  };

  /**
   * Snapshot first, then the frames held meanwhile (only those after the snapshot), then live. Without a snapshot
   * (mirror failed) — the raw ring as before; it already holds everything, so the held frames are dropped.
   */
  const attach = (c: Client, session: string): void => {
    const sub: Sub = { live: false, held: [], heldBytes: 0, stale: false, paused: false, dirty: false };
    c.subs.set(session, sub);
    const build = (): void => {
      void app.pty
        .snapshot(session)
        .catch((e: unknown) => {
          log(`ws: снимок терминала не получен: ${(e as Error)?.message ?? String(e)}`);
          return null;
        })
        .then((snap) => {
          if (c.subs.get(session) !== sub) return; // detached or attached again meanwhile
          if (c.hidden) {
            sub.held = [];
            sub.heldBytes = 0;
            sub.stale = false;
            sub.live = true;
            sub.paused = true;
            sub.dirty = true;
            return;
          }
          if (snap && sub.stale) {
            sub.stale = false;
            build();
            return;
          }
          if (snap) send(c, { type: 'term-scrollback', session, data: snap.data.toString('base64'), cols: snap.cols, rows: snap.rows });
          else send(c, { type: 'term-scrollback', session, data: app.pty.scrollback(session).toString('base64') });
          if (snap) for (const h of sub.held) if (h.seq > snap.seq) sendRaw(c, h.text);
          sub.held = [];
          sub.heldBytes = 0;
          sub.stale = false;
          sub.live = true;
        })
        .catch((e: unknown) => {
          log(`ws: снимок терминала не отправлен: ${(e as Error)?.message ?? String(e)}`);
          if (c.subs.get(session) !== sub) return;
          sub.held = [];
          sub.heldBytes = 0;
          sub.stale = false;
          sub.live = true;
        });
    };
    build();
  };
  // a new Claude Code took the pty (T-081: another profile): each terminal attached to it starts over from its screen
  const onPtyRestart = (id: string): void => {
    for (const c of clients) {
      const sub = c.subs.get(id);
      if (!sub) continue;
      if (c.hidden) {
        sub.dirty = true;
        continue;
      }
      attach(c, id);
    }
  };
  app.on('pty-restart', onPtyRestart);

  // a board changed a draft (T-148, T-406): the other boards of both listeners get it, the one that typed it — its `draft-ack`
  const onDraft = (session: string, text: string, from: unknown, pastes?: readonly DraftPaste[]): void => {
    let frame: string | null = null;
    for (const c of clients) {
      if (c === from) continue;
      if (c.hidden) {
        c.draftsDue = true;
        continue;
      }
      frame ??= JSON.stringify(
        { type: 'draft', session, text, ...(pastes?.length ? { pastes: [...pastes] } : {}) } satisfies ServerMessage,
      );
      sendRaw(c, frame);
    }
  };
  app.on('draft', onDraft);

  wss.on('connection', (ws, req) => {
    let withRecords = false;
    let slim = false;
    let since: number | null = null;
    let sinceRepo: string | null | undefined;
    try {
      const sp = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
      withRecords = sp.get('records') === '1';
      slim = sp.get('slim') === '1';
      const rawSince = sp.get('since');
      if (rawSince && /^\d+$/.test(rawSince)) {
        const n = Number(rawSince);
        if (Number.isSafeInteger(n)) since = n;
      }
      if (sp.has('repo')) sinceRepo = sp.get('repo') || null;
    } catch {
      withRecords = false;
    }
    const device = dev ? (deviceOf.get(req) ?? null) : null;
    if (dev && !device) {
      ws.terminate();
      return;
    }
    const c: Client = {
      connId: `${dev ? 'dev' : 'pc'}-${++nextConnId}`,
      ws,
      alive: true,
      subs: new Map(),
      chats: new Map(),
      catchUp: null,
      overflowToasted: false,
      withRecords,
      slim,
      device,
      hidden: false,
      hiddenAt: null,
      hiddenSeq: null,
      stateSeq,
      stateDue: false,
      draftsDue: false,
      deviceDue: false,
      settingsDue: false,
      root: null,
    };
    clients.add(c);
    if (dev && device) dev.connected(device, c);
    // a board is open: the limits of the connected other models are read while one is (T-072); once per connection
    app.helpers.boardOpened();
    let watching = true;
    const unwatch = () => {
      if (!watching) return;
      watching = false;
      app.helpers.boardClosed();
    };
    ws.on('pong', () => {
      c.alive = true;
    });
    ws.on('message', (data: RawData) => {
      c.alive = true;
      try {
        handleMessage(c, data);
      } catch (e) {
        log(`ws: сообщение не обработано: ${(e as Error).message}`);
        send(c, { type: 'error', message: (e as Error).message });
      }
    });
    let disconnected = false;
    const disconnect = (): void => {
      clients.delete(c);
      dropSubs(c);
      dropChats(c);
      unwatch();
      app.presence?.onBoardDisconnected(c.connId);
      if (dev && device && !disconnected) {
        disconnected = true;
        dev.disconnected(device, c);
      }
    };
    ws.on('close', disconnect);
    ws.on('error', (e) => {
      log(`ws: ${e.message}`);
      disconnect();
    });
    // revoked between the upgrade and now
    if (dev && device && !dev.paired(device)) {
      closeUnpaired(c);
      return;
    }
    if (!(since !== null && sinceRepo !== undefined && replayDeltas(c, since, sinceRepo))) sendState(c);
    // the drafts of the chat field (T-148): off too — the board then knows the server has them and sends none
    send(c, { type: 'drafts', ...app.drafts.snapshot() });
    // current permissions/info of this device on (re)connect (T-341)
    if (dev && device) {
      const info = dev.deviceInfo?.(device) ?? null;
      if (info) send(c, { type: 'me', device: info });
    }
  });

  // `error` frames become notifications in the UI: no session ids (a UUID tells a person nothing)
  const handleMessage = (c: Client, data: RawData): void => {
    if (dev && c.device && !dev.paired(c.device)) {
      closeUnpaired(c);
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(rawToString(data));
    } catch {
      send(c, { type: 'error', message: 'сообщение не читается как JSON' });
      return;
    }
    const m = validate(msg);
    if (typeof m === 'string') {
      send(c, { type: 'error', message: m });
      return;
    }
    switch (m.type) {
      case 'ping':
        send(c, c.slim && !c.hidden && !c.stateDue ? { type: 'pong', seq: c.stateSeq } : { type: 'pong' });
        return;
      case 'presence': {
        // Track UI visibility/focus/trusted activity for BOTH local PC and paired devices (T-316).
        // Quiet hidden socket parking below remains exclusively for remote devices (D-2026-11-24-T282).
        app.presence?.onBoardPresence({
          connId: c.connId,
          deviceId: c.device,
          visible: m.visible,
          focused: m.focused,
          active: m.active,
          client: m.client,
          repoRoot: c.root ?? app.root,
        });
        if (!dev || !c.device) return;
        dev.presence(c.device, c, m.visible);
        if (!m.visible) {
          if (!c.hidden) {
            c.hidden = true;
            c.hiddenAt = Date.now();
            c.hiddenSeq = c.stateSeq;
            for (const sub of c.chats.values()) {
              sub.paused = true;
              sub.pausedSeq = sub.lastSeq;
              sub.dirty = false;
            }
            for (const sub of c.subs.values()) {
              sub.paused = true;
              sub.dirty = false;
            }
          }
          return;
        }
        const wasHidden = c.hidden;
        const hiddenSeq = c.hiddenSeq;
        const wasRoot = c.root;
        c.hidden = false;
        c.hiddenAt = null;
        c.hiddenSeq = null;
        c.alive = true;
        // back to its board: replay missed state deltas (or 1 fresh state if repo changed / ring overflowed),
        // then drafts and paused chats/terminals — all before the client's `ping` answer arrives (T-282).
        if (c.stateDue) {
          c.stateDue = false;
          if (!(wasHidden && hiddenSeq !== null && replayDeltas(c, hiddenSeq, wasRoot))) sendState(c);
        }
        if (c.draftsDue) {
          c.draftsDue = false;
          send(c, { type: 'drafts', ...app.drafts.snapshot() });
        }
        if (c.deviceDue) {
          c.deviceDue = false;
          const info = dev.deviceInfo?.(c.device) ?? null;
          if (info) send(c, { type: 'me', device: info });
        }
        if (c.settingsDue) {
          c.settingsDue = false;
          if (lastSettings) sendRaw(c, lastSettings);
        }
        for (const [session, sub] of c.chats) {
          if (!sub.paused) continue;
          const pausedSeq = sub.pausedSeq;
          const dirty = sub.dirty;
          sub.paused = false;
          sub.pausedSeq = null;
          sub.dirty = false;
          if (!dirty || !sub.live) continue;
          const missed = pausedSeq === null ? null : app.chat.since(session, pausedSeq);
          if (missed) {
            for (const json of missed) sendRaw(c, json);
            sub.lastSeq = app.chat.seqOf?.(session) ?? pausedSeq;
          } else {
            sendChatSnapshot(c, session, sub);
          }
        }
        for (const [session, sub] of c.subs) {
          if (!sub.paused) continue;
          const dirty = sub.dirty;
          sub.paused = false;
          sub.dirty = false;
          if (dirty) attach(c, session);
        }
        return;
      }
      case 'attach': {
        const info = app.sessions.get(m.session);
        if (!info) {
          send(c, { type: 'error', message: 'терминал не подключён: сессия не найдена — возможно, уже закрыта' });
          return;
        }
        // a session being made (T-213) has no pty yet: its terminal gets the screen once Claude Code runs (`pty-restart`)
        if (!app.pty.has(m.session) && !app.isStarting(m.session)) {
          // an ended board-owned session whose scrollback was already freed after exit
          if (app.sessions.isOwned(m.session) && !isLiveState(info.state)) {
            send(c, { type: 'term-scrollback', session: m.session, data: '' });
            return;
          }
          send(c, { type: 'error', message: `${sessionWho(app, info.task)}: терминал не показать — сессию запустили в отдельном окне, не с доски` });
          return;
        }
        const wasAttached = c.subs.has(m.session);
        cancelDetach(m.session);
        attach(c, m.session);
        if (!wasAttached) app.terminalAttached(m.session);
        return;
      }
      case 'detach':
        if (c.subs.delete(m.session)) noteDetach(m.session, 0);
        return;
      case 'input': {
        if (app.pty.write(m.session, m.data)) {
          // focus reports (\x1b[I / \x1b[O) come from browser tab focus changes, not user typing (T-312)
          if (m.data !== '\x1b[I' && m.data !== '\x1b[O') app.noteActivity(m.session);
          // a key a person typed (not a terminal's own answer, which starts with ESC): where the message comes from (T-314)
          // typed by the person, a paste too (bracketed: ESC [200~); not the terminal's own answers and keys (ESC …)
          if (m.data && (m.data[0] !== '\x1b' || m.data.startsWith('\x1b[200~'))) app.noteOrigin(m.session, c.device);
          if (isHumanTerminalInput(m.data)) {
            const owner = app.sessions.resolve(m.session);
            if (!app.sessions.get(owner)?.parent_session) {
              app.presence?.onHumanAction({
                kind: 'terminal',
                deviceId: c.device,
                sessionId: owner,
                repoRoot: app.sessions.rootOf(owner) ?? app.root,
                anchorSession: /[\r\n]/.test(m.data),
              });
            }
          }
          return;
        }
        // keys and focus reports from the terminal of a session that is over (its board says so already; an old board
        // page keeps sending them): an error per key would bury the board in notices
        const info = app.sessions.get(m.session);
        if (info && !isLiveState(info.state)) return;
        // a session being made (T-213): Claude Code is not there to take the keys yet — the terminal's focus reports among them
        if (app.isStarting(m.session)) return;
        send(c, { type: 'error', message: 'сессия не принимает ввод: процесс не запущен или уже вышел' });
        return;
      }
      case 'resize':
        if (!app.sessions.has(m.session)) {
          send(c, { type: 'error', message: 'размер терминала не изменён: сессия не найдена — возможно, уже закрыта' });
          return;
        }
        app.resizeSession(m.session, m.cols, m.rows);
        return;
      case 'chat-open': {
        const session = app.openChat(m.session);
        if (!session) {
          send(c, { type: 'error', message: 'чат не открыт: сессия не найдена — возможно, уже закрыта' });
          return;
        }
        // Historical ended child subagent (not in live `app.sessions`, T-306): send its read-only SessionInfo
        // to this requesting client so `LiveAgentLayer` mounts its chat instead of spinning indefinitely.
        if (!app.sessions.get(session)) {
          const hist = app.subagents.historicalSession(session);
          if (hist) send(c, { type: 'session', session: hist });
        }
        openChat(c, session, m.since);
        return;
      }
      case 'chat-close': {
        const session = app.sessions.resolve(m.session);
        if (c.chats.delete(session)) app.chat.release(session);
        return;
      }
      case 'chat-more': {
        const session = app.sessions.resolve(m.session);
        const r = app.chat.older(session, m.before);
        if (!r) {
          send(c, { type: 'error', message: 'старые сообщения не загружены: чат не открыт' });
          return;
        }
        send(c, { type: 'chat-older', session, before: m.before, items: r.items, more: r.more });
        return;
      }
      case 'chat-agent': {
        const session = app.sessions.resolve(m.session);
        const agent = m.agent;
        void app.chat.agentItems(session, agent).then(
          (r) => {
            if (r) send(c, { type: 'chat-agent', session, agent, items: r.items, more: r.more });
            else send(c, { type: 'error', message: 'разговор агента не открыт: агент не найден' });
          },
          (e: Error) => send(c, { type: 'error', message: `разговор агента не прочитан: ${e.message}` }),
        );
        return;
      }
      case 'draft':
        // not taken (the setting just went off, the session is gone): no notice — the board learns it from `drafts` or
        // `session-removed`; the ack goes anyway, the board counts one per draft
        app.setDraft(m.session, m.text, c, m.pastes);
        if (m.text.trim()) {
          const owner = app.sessions.resolve(m.session);
          if (!app.sessions.get(owner)?.parent_session) {
            app.presence?.onHumanAction({
              kind: 'draft',
              deviceId: c.device,
              sessionId: owner,
              repoRoot: app.sessions.rootOf(owner) ?? app.root,
              anchorSession: false,
            });
          }
        }
        send(c, { type: 'draft-ack', session: m.session });
        return;
    }
  };

  const timer = setInterval(() => {
    const now = Date.now();
    for (const c of clients) {
      if (c.hidden) {
        // Frozen mobile PWAs cannot answer ws.ping(); keep hidden device sockets parked quietly up to hiddenIdleMaxMs (T-282).
        if (c.hiddenAt !== null && now - c.hiddenAt >= hiddenIdleMaxMs) {
          c.ws.terminate();
          clients.delete(c);
        }
        continue;
      }
      if (!c.alive) {
        c.ws.terminate();
        clients.delete(c);
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        /* closing */
      }
    }
  }, pingIntervalMs);
  timer.unref?.();

  return {
    clients: () => clients.size,
    close: () => {
      clearInterval(timer);
      for (const t of detachTimers.values()) clearTimeout(t);
      detachTimers.clear();
      offRevoked?.();
      offUpdated?.();
      app.off('message', onBroadcast);
      app.pty.off('data', onPtyData);
      app.off('pty-restart', onPtyRestart);
      app.off('draft', onDraft);
      app.chat.off('ops', onChatOps);
      app.chat.off('reset', onChatReset);
      app.chat.off('closed', onChatClosed);
      for (const c of clients) {
        dropChats(c);
        c.ws.terminate();
      }
      clients.clear();
      wss.close();
    },
  };
}

/** «T-002 «Кэш ответов API»» of the session's task, else «сессия без задачи». */
function sessionWho(app: App, task: string | null): string {
  return task ? app.taskRef(task) : 'сессия без задачи';
}

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

/** Validates a client message; returns an error string when malformed. `ping` and `presence` carry no session. */
export function validate(msg: unknown): ClientMessage | string {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return 'сообщение должно быть объектом';
  const m = msg as Record<string, unknown>;
  if (m.type === 'ping') return { type: 'ping' };
  if (m.type === 'presence') {
    if (typeof m.visible !== 'boolean') return 'видимость доски: поле visible должно быть true или false';
    if (m.focused !== undefined && typeof m.focused !== 'boolean') return 'видимость доски: поле focused должно быть true или false';
    if (m.active !== undefined && typeof m.active !== 'boolean') return 'видимость доски: поле active должно быть true или false';
    if (m.client !== undefined && !isPresenceClientKind(m.client)) return 'видимость доски: неизвестный вид устройства (поле client)';
    const out: Extract<ClientMessage, { type: 'presence' }> = { type: 'presence', visible: m.visible };
    if (m.focused !== undefined) out.focused = m.focused;
    if (m.active !== undefined) out.active = m.active;
    if (m.client !== undefined) out.client = m.client as PresenceClientKind;
    return out;
  }
  if (typeof m.session !== 'string' || !m.session) return 'в сообщении не указана сессия (поле session)';
  const session = m.session;
  switch (m.type) {
    case 'attach':
    case 'detach':
      return { type: m.type, session };
    case 'input':
      if (typeof m.data !== 'string') return 'ввод: поле data должно быть строкой';
      if (m.data.length > MAX_INPUT_CHARS) return 'ввод длиннее 1 МБ';
      return { type: 'input', session, data: m.data };
    case 'resize': {
      const cols = Number(m.cols);
      const rows = Number(m.rows);
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 1000) return 'размер терминала: cols и rows — целые числа 2–1000';
      return { type: 'resize', session, cols, rows };
    }
    case 'chat-open':
      if (m.since === undefined || m.since === null) return { type: 'chat-open', session };
      if (typeof m.since !== 'number' || !Number.isSafeInteger(m.since) || m.since < 0) return 'чат: номер последней правки (поле since) — целое число';
      return { type: 'chat-open', session, since: m.since };
    case 'chat-close':
      return { type: 'chat-close', session };
    case 'chat-more':
      if (typeof m.before !== 'string' || !m.before || m.before.length > 300) return 'чат: не указано, раньше какого сообщения грузить (поле before)';
      return { type: 'chat-more', session, before: m.before };
    case 'chat-agent':
      if (typeof m.agent !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(m.agent)) return 'чат: не указан агент (поле agent)';
      return { type: 'chat-agent', session, agent: m.agent };
    case 'draft': {
      if (typeof m.text !== 'string') return 'черновик: поле text должно быть строкой';
      if (m.text.length > DRAFT_TEXT_MAX) return `черновик длиннее ${DRAFT_TEXT_MAX} символов`;
      const pastes = decodeDraftPastes(m.pastes, m.text.length);
      if (typeof pastes === 'string') return pastes;
      return { type: 'draft', session, text: m.text, ...(pastes.length ? { pastes } : {}) };
    }
    default:
      return `неизвестный тип сообщения «${String(m.type)}»`;
  }
}
