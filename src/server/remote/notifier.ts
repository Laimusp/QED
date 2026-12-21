/**
 * «Claude ждёт тебя» on the phone (T-034): the App's session messages → a Web Push (push.ts) to every paired device
 * with a subscription that is not looking at its board right now (`isLooking`).
 *
 * When — as the board's own call for attention (ui/src/store.ts, ATTENTION_DELAY_MS): `needs_input` at once (Claude
 * Code holds that signal back a few seconds itself); `waiting` only once it has held for `waitMs` — a turn that ends
 * just as a background subagent reports back starts again within a second, and that «ждёт тебя» must not ring. One
 * notification per stretch of waiting / needs_input: the next one only after the session left both. running,
 * background, starting, ended, crashed or a removed session cancel what is pending; so does a full state without the
 * session (its pty is gone: there is nothing to open), and that stretch then stays silent.
 *
 * A question rings once until the person answers it (T-077): background work that reports back starts a turn of its own
 * — the question stays (the App keeps `last_ask` through such a turn) and Claude often repeats it at the turn's end; that
 * waiting with the same question has rung already. The person's prompt clears `last_ask`: the same question asked anew
 * rings again. `needs_input` always rings.
 *
 * Every project counts (T-030): the terminals of the projects the board does not show come as `away` (in messages and
 * in the full state's `away`) and ring by the same rules, their project's name in front — «shop-api · T-004 «…» ждёт
 * тебя»; the board opens such a session by switching to its project first (ui/src/actions.ts).
 *
 * Nor is the wait for a second opinion (T-180, `waitsForReview`): Claude ended its turn asking the person nothing (the
 * offer to close the task is no question) while the models look at its task or their answers are about to be typed into
 * it — the next move is the server's. The open project's reviews come in the full state and in `review` messages, another
 * project's with its session (`AwaySession.review`); a review that lets the session go (failed, stopped) starts the wait
 * then, and it rings by the rules above. A real question and `needs_input` ring as always.
 *
 * Three waits are not a call. A session just opened that waits for its first message (a chat opened from the board
 * without one: the App turns its SessionStart into waiting) — whoever opened it knows. Claude's last word in the turn
 * that closed its task — «Готово» → `/qed-done` → Stop: QED itself ends that session 3 s later (App.endClosedSession);
 * told by the same rule: the task was `doing` when the turn began and is `done` with its branch merged now. And live
 * child subagents (`parent_session`, T-274, T-297): their parent session waits on their answer — they never ring, on
 * `waiting` or on `needs_input`.
 *
 * What: «T-034 «…» ждёт тебя: <вопрос>» / «… просит разрешения»; tag and Topic per session — a newer push replaces the
 * older one on the phone and, for a phone that is offline, at the push service (kept 6 h, urgency high). A subscription
 * the push service calls gone (404/410) is dropped — unless the device has made a new one meanwhile.
 *
 * The App mutates its SessionInfo objects in place: what a message said is copied at once, never read back later.
 *
 * A message Claude was asked to send (T-201, `qed notify` → RemoteService.message → `pushToAll`) is no session's
 * state: it goes to every device with a subscription, looking or not, by the same sending part (`pushSender`).
 */
import { createHash } from 'node:crypto';
import type { AwaySession, PushPayload, PushSubscriptionJson, ReviewRun, ServerMessage, SessionInfo, SessionState } from '../../shared/api.js';
import { CHAT_REF, plural, shorten, taskRef, toolLabel } from '../../shared/labels.js';
import { waitsForReview } from '../../shared/asks.js';
import { mergeHolds } from '../../shared/schema.js';
import type { PushNotice } from '../review/service.js';
import type { PushResult, PushSendOptions, PushService } from './push.js';

export interface PushTarget {
  /** the device */
  id: string;
  sub: PushSubscriptionJson;
  /** the device's own name («Android · Chrome») — for the journal */
  name?: string;
  /**
   * base64url VAPID public key the subscription was made with (`PushService.publicKey()` at `PUT /api/push`): another
   * than the server's now (vapid.json made anew) → the subscription can never be delivered and is dropped unsent
   */
  key?: string;
}

/** The devices as the notifier sees them (DeviceRegistry). */
export interface PushTargets {
  pushTargets(): PushTarget[];
  /** a board of the device is connected and visible now */
  isLooking(id: string): boolean;
  /** forgets the device's subscription (devices.json): it shows «уведомления выключены» */
  dropPush(id: string): void;
}

export interface PushNotifierOptions {
  app: {
    on(e: 'message', l: (m: ServerMessage) => void): unknown;
    off(e: 'message', l: (m: ServerMessage) => void): unknown;
    taskRef(id: string): string;
    /** the task as the board shows it (App.effectiveTask): tells the turn that closed it; absent — never told */
    effectiveTask?(id: string): { status: string; merge: string } | null;
    /** the session's task in its own project (App.sessionTask) — what tells it when there is one: task ids repeat across projects */
    sessionTask?(info: Pick<SessionInfo, 'session_id' | 'task'>): { status: string; merge: string } | null;
    /** calls for attention that are no session's state (T-072: the second opinion's answers wait); returns the unsubscribe */
    onNotice?(listener: (n: PushNotice) => void): () => void;
  };
  targets: PushTargets;
  /** `publicKey` — only for the `PushTarget.key` check */
  push: Pick<PushService, 'send'> & Partial<Pick<PushService, 'publicKey'>>;
  log: (l: string) => void;
  /** how long `waiting` must hold before it rings; default PUSH_WAIT_MS */
  waitMs?: number;
}

export const PUSH_WAIT_MS = 2000;
/** the push service keeps an undelivered «ждёт тебя» this long; later it is not news */
export const PUSH_TTL_S = 6 * 3600;
export const PUSH_BODY_MAX = 200;
export const PUSH_TITLE = 'QED';
/** a session that is neither a task's nor a chat of the board (started outside QED) — as in the App's own notices */
const NO_TASK_REF = 'сессия без задачи';

type Calling = 'waiting' | 'needs_input';
const isCalling = (st: unknown): st is Calling => st === 'waiting' || st === 'needs_input';

/** What of a second opinion tells whether it holds its session (`reviewHolds`), copied out of a message. */
type ReviewBits = Pick<ReviewRun, 'status' | 'delivered' | 'outcome'>;
const bitsOf = (r: ReviewRun | null | undefined): ReviewBits | null =>
  r ? { status: r.status, ...(r.delivered ? { delivered: r.delivered } : {}), ...(r.outcome ? { outcome: r.outcome } : {}) } : null;

/** What the notifier knows of a session: what its last message said, and its current stretch of waiting / needs_input. */
interface Track {
  state: SessionState;
  task: string | null;
  chat: boolean;
  /** a session of a project the board does not show: what it is called, its project first («shop-api · T-004 «…»») */
  away: string | null;
  ask: string;
  /** the permission it asks in the chat (T-095), one line: «Команда: rm -rf …»; '' — none */
  permission: string;
  /** the status of its task when its current turn began (as App.turnStartStatus) */
  turnStart: string;
  /** started and has not run yet: its first wait is for the first message */
  opening: boolean;
  /** the current stretch has rung — or stays silent */
  sent: boolean;
  /** the question the last «ждёт тебя» rang with; '' — none since the person last answered */
  rungAsk: string;
  /** another project's session: its task's second opinion as its message carried it (`AwaySession.review`) */
  review: ReviewBits | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/** RFC 8030 Topic of a session: the first 32 chars of base64url(sha256(id)). */
export function pushTopic(sessionId: string): string {
  return createHash('sha256').update(sessionId, 'utf8').digest('base64url').slice(0, 32);
}

/** «shop-api · T-004 «Импорт статей»» — a session of a project the board does not show, as the board names it. */
export function awayRef(s: Pick<AwaySession, 'repo_name' | 'task' | 'title' | 'chat'>): string {
  const who = s.task ? taskRef(s.task, s.title || undefined) : s.chat ? CHAT_REF : NO_TASK_REF;
  return `${s.repo_name} · ${who}`;
}

/**
 * «T-034 «…» ждёт тебя: <вопрос>» / «… ждёт тебя» / «… просит разрешения: Команда: rm -rf …» (`permission` — what the
 * chat shows it for, T-095), one line ≤ PUSH_BODY_MAX, capital first — unless it starts with a project's name
 * (`capital` false): the name is the only mark of a project and stays as it is.
 */
export function pushText(who: string, state: Calling, ask: string, capital = true, permission = ''): string {
  const q = ask.trim();
  const p = permission.trim();
  const text = state === 'needs_input' ? (p ? `${who} просит разрешения: ${p}` : `${who} просит разрешения`) : q ? `${who} ждёт тебя: ${q}` : `${who} ждёт тебя`;
  const line = shorten(text, PUSH_BODY_MAX);
  return capital ? line.charAt(0).toUpperCase() + line.slice(1) : line;
}

/** What a push to the devices needs: the devices, the push service, the journal. */
export interface PushDelivery {
  targets: PushTargets;
  push: PushNotifierOptions['push'];
  log: (l: string) => void;
}

/** How many devices took a push (`ok`) of how many it went to (`total`). */
export interface PushTally {
  ok: number;
  total: number;
}

/**
 * The sending part shared by the calls of sessions and a message of Claude (T-201): a subscription made with other VAPID
 * keys, or one the push service calls gone, is dropped — unless the device has made a new one meanwhile. `stopped` —
 * the owner went: no drop, no journal line for a push still on its way.
 */
function pushSender(o: PushDelivery, stopped: () => boolean) {
  const device = (t: PushTarget): string => (t.name ? `«${t.name}»` : 'устройство');

  const serverKey = (): string | null => {
    try {
      return o.push.publicKey ? o.push.publicKey() : null;
    } catch {
      return null; // vapid.json unreadable now: the push itself will say so
    }
  };

  const drop = (t: PushTarget, why: string): void => {
    if (stopped()) return;
    try {
      // the device may have subscribed anew while this push was on its way: that subscription stays
      const now = o.targets.pushTargets().find((x) => x.id === t.id);
      if (!now || now.sub.endpoint !== t.sub.endpoint) return;
      o.targets.dropPush(t.id);
      o.log(`уведомления на ${device(t)} больше не доходят: ${why} — подписка убрана, включить их можно на устройстве заново`);
    } catch (e) {
      o.log(`уведомления на ${device(t)}: подписку убрать не вышло — ${(e as Error).message}`);
    }
  };

  const deliver = async (t: PushTarget, payload: PushPayload, opts: PushSendOptions, key: string | null): Promise<PushResult> => {
    if (t.key && key && t.key !== key) {
      drop(t, 'подписка привязана к прежним ключам уведомлений');
      return 'gone';
    }
    let r: PushResult;
    try {
      r = await o.push.send(t.sub, payload, opts);
    } catch (e) {
      if (!stopped()) o.log(`уведомление на ${device(t)} не отправлено: ${(e as Error).message}`);
      return 'failed';
    }
    if (r === 'gone') drop(t, 'служба уведомлений сняла подписку');
    return r;
  };

  /** `payload` to `to`; never rejects. */
  return async (to: readonly PushTarget[], payload: PushPayload, opts: PushSendOptions): Promise<PushTally> => {
    if (!to.length) return { ok: 0, total: 0 };
    const key = serverKey();
    const results = await Promise.all(to.map((d) => deliver(d, payload, opts, key).catch((): PushResult => 'failed')));
    return { ok: results.filter((r) => r === 'ok').length, total: to.length };
  };
}

/**
 * A message Claude was asked to send (T-201, `qed notify`): to every device with a subscription, looking at its board
 * or not — it is no call to a board the person sees, and nothing else would show its text. Resolves with the tally
 * (a journal line per send); never rejects.
 */
export async function pushToAll(o: PushDelivery, payload: PushPayload, opts: PushSendOptions): Promise<PushTally> {
  let to: PushTarget[];
  try {
    to = o.targets.pushTargets();
  } catch (e) {
    o.log(`сообщение на устройства не отправлено: ${(e as Error).message}`);
    return { ok: 0, total: 0 };
  }
  const tally = await pushSender(o, () => false)(to, payload, opts);
  if (tally.total) o.log(`сообщение агента ушло на ${tally.ok} из ${tally.total} ${plural(tally.total, ['устройства', 'устройств', 'устройств'])}: ${shorten(payload.body, 80)}`);
  return tally;
}

/**
 * Starts listening; returns the stop: the listener and every pending timer go, a push still on its way is not
 * followed up (no drop, no journal line).
 */
export function startPushNotifier(o: PushNotifierOptions): () => void {
  const waitMs = o.waitMs ?? PUSH_WAIT_MS;
  const tracks = new Map<string, Track>();
  /** the second opinions of the open project's tasks (`AppState.reviews`, `review` messages), by task */
  let reviews = new Map<string, ReviewBits>();
  let stopped = false;
  const send = pushSender(o, () => stopped);

  const clear = (t: Track): void => {
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
  };
  const forget = (id: string): void => {
    const t = tracks.get(id);
    if (!t) return;
    clear(t);
    tracks.delete(id);
  };

  /** the card of the session's task: in the session's own project when the App can tell it, else the open project's */
  const taskNow = (id: string, task: string | null): { status: string; merge: string } | null => {
    if (!task) return null;
    try {
      if (o.app.sessionTask) return o.app.sessionTask({ session_id: id, task });
      return o.app.effectiveTask ? o.app.effectiveTask(task) : null;
    } catch {
      return null;
    }
  };
  /** the turn closed its task, and QED is about to end the session (App.endClosedSession) */
  const closingTurn = (id: string, t: Track): boolean => {
    if (!t.task || t.turnStart !== 'doing') return false;
    const now = taskNow(id, t.task);
    return now?.status === 'done' && !mergeHolds(now.merge);
  };

  const ring = (id: string, t: Track, state: Calling): void => {
    t.sent = true;
    const who = t.away ?? (t.task ? o.app.taskRef(t.task) : t.chat ? CHAT_REF : NO_TASK_REF);
    const payload: PushPayload = { title: PUSH_TITLE, body: pushText(who, state, t.ask, !t.away, t.permission), tag: id, url: `/?open=${encodeURIComponent(id)}` };
    sendAll(payload, { ttl: PUSH_TTL_S, topic: pushTopic(id), urgency: 'high' });
  };

  /** `payload` to every device that is not looking at its board now. */
  const sendAll = (payload: PushPayload, opts: PushSendOptions): void => {
    const to = o.targets.pushTargets().filter((d) => {
      try {
        return !o.targets.isLooking(d.id);
      } catch {
        return true; // unknown whether it looks: better a push too many than a call missed
      }
    });
    if (!to.length) return;
    void send(to, payload, opts)
      .then(({ ok }) => {
        if (stopped) return;
        o.log(`уведомление ушло на ${ok} из ${to.length} ${plural(to.length, ['устройства', 'устройств', 'устройств'])}: ${shorten(payload.body, 80)}`);
      })
      .catch(() => undefined); // nothing here may become an unhandled rejection of the server process
  };

  /**
   * `quiet` — from a full state: it updates what is known, but a stretch first seen there is no news and never rings.
   * `away` — the session is another project's: its name with the project (`awayRef`); null — the open project's.
   */
  const onSession = (info: SessionInfo, quiet = false, away: string | null = null): void => {
    const id = info.session_id;
    if (typeof id !== 'string' || !id) return;
    // live child subagents (T-274, T-297) report to their parent session and never call the user
    if (info.parent_session) {
      forget(id);
      return;
    }
    const st = info.state;
    if (st === 'ended' || st === 'crashed') {
      forget(id);
      return;
    }
    let t = tracks.get(id);
    const prev = t?.state;
    if (!t) {
      t = { state: st, task: null, chat: false, away: null, ask: '', permission: '', turnStart: '', opening: false, sent: false, rungAsk: '', review: null, timer: null };
      tracks.set(id, t);
    }
    t.state = st;
    t.task = typeof info.task === 'string' && info.task ? info.task : null;
    t.chat = info.chat === true;
    t.away = away;
    t.ask = typeof info.last_ask === 'string' ? info.last_ask : '';
    t.permission = info.permission ? `${toolLabel(info.permission.tool)}: ${info.permission.title}` : '';
    t.review = away ? bitsOf((info as AwaySession).review) : null;
    if (!t.ask) t.rungAsk = ''; // answered, or no question: the next one rings
    if (st === 'starting') t.opening = true;
    else if (st !== 'waiting') t.opening = false;
    // a turn begins: a person's message or a background job that came back — not a permission granted mid-turn
    if (st === 'running' && prev !== 'running' && prev !== 'needs_input') t.turnStart = taskNow(id, t.task)?.status ?? '';
    follow(id, t, quiet);
  };

  /** The session waits for the person — not only for the second opinion of its task (T-180). */
  const calling = (t: Track): boolean => {
    if (!isCalling(t.state)) return false;
    const run = t.away !== null ? t.review : t.task ? reviews.get(t.task) : null;
    return !waitsForReview({ state: t.state, last_ask: t.ask }, run);
  };

  /** What the session's state (and its task's second opinion) means for the push: a stretch begins, goes on or ends. */
  const follow = (id: string, t: Track, quiet: boolean): void => {
    const st = t.state;
    if (!isCalling(st) || !calling(t)) {
      clear(t);
      t.sent = false; // the stretch is over (or never began): the next waiting rings again
      return;
    }
    if (t.sent) return;
    if (quiet && !t.timer) {
      t.sent = true; // it began waiting while off the board (another project was open): not a ring now
      return;
    }
    if (st === 'needs_input') {
      clear(t);
      ring(id, t, st);
      return;
    }
    if (t.opening) {
      t.sent = true; // waits for the first message of a session just opened: whoever opened it knows
      return;
    }
    if (t.ask && t.ask === t.rungAsk) {
      t.sent = true; // the same question rang before a turn of background work, and the person has not answered it
      return;
    }
    if (t.timer) return; // waiting again within the same stretch: the wait counts from its start
    const track = t;
    track.timer = setTimeout(() => {
      track.timer = null;
      if (stopped || tracks.get(id) !== track || track.sent) return;
      try {
        // the task may have got its «done» from the watcher after the Stop: asked now, not when the wait began
        if (closingTurn(id, track)) track.sent = true;
        else {
          ring(id, track, 'waiting');
          track.rungAsk = track.ask;
        }
      } catch (e) {
        o.log(`уведомление на устройства не отправлено: ${(e as Error).message}`);
      }
    }, waitMs);
    track.timer.unref?.();
  };

  /** A second opinion of the open project changed: the sessions of its task follow it (a stretch begins or ends). */
  const onReview = (task: string, run: ReviewRun | null): void => {
    const bits = bitsOf(run);
    if (bits) reviews.set(task, bits);
    else reviews.delete(task);
    for (const [id, t] of tracks) if (t.away === null && t.task === task) follow(id, t, false);
  };

  const onState = (sessions: readonly SessionInfo[], away: readonly AwaySession[]): void => {
    const now = new Map<string, { info: SessionInfo; away: string | null }>(
      sessions.filter((x) => !x.parent_session).map((x) => [x.session_id, { info: x, away: null }]),
    );
    for (const a of away) if (!a.parent_session) now.set(a.session_id, { info: a, away: awayRef(a) });
    for (const [id, t] of tracks) {
      const known = now.get(id);
      if (known) onSession(known.info, true, known.away);
      else if (isCalling(t.state)) {
        // in neither list (its pty is gone, or a server older than `away` opened another project): nothing to open — and
        // no late ring when it comes back
        clear(t);
        t.sent = true;
      }
    }
  };

  const onMessage = (m: ServerMessage): void => {
    if (stopped) return;
    try {
      if (m.type === 'session') onSession(m.session);
      else if (m.type === 'away') onSession(m.session, false, awayRef(m.session));
      else if (m.type === 'session-removed') forget(m.id);
      else if (m.type === 'review') onReview(m.task, m.review);
      else if (m.type === 'state') {
        // the reviews first: the sessions of the state are judged by them
        const runs = Array.isArray(m.state?.reviews) ? m.state.reviews : [];
        reviews = new Map(runs.flatMap((r) => (r?.task ? [[r.task, bitsOf(r)!] as const] : [])));
        onState(Array.isArray(m.state?.sessions) ? m.state.sessions : [], Array.isArray(m.state?.away) ? m.state.away : []);
      }
    } catch (e) {
      // a listener of the App must never throw into its broadcast
      o.log(`уведомление на устройства не отправлено: ${(e as Error).message}`);
    }
  };

  /** T-072: «T-072 «…»: второе мнение — 2 серьёзных — ждут разбора», one notification per tag (a newer one replaces it) */
  const onNotice = (n: PushNotice): void => {
    if (stopped) return;
    try {
      const body = shorten(n.body, PUSH_BODY_MAX);
      sendAll({ title: PUSH_TITLE, body: body.charAt(0).toUpperCase() + body.slice(1), tag: n.tag, url: n.url }, { ttl: PUSH_TTL_S, topic: pushTopic(n.tag), urgency: 'normal' });
    } catch (e) {
      o.log(`уведомление на устройства не отправлено: ${(e as Error).message}`);
    }
  };

  o.app.on('message', onMessage);
  const offNotice = o.app.onNotice?.(onNotice);
  return () => {
    if (stopped) return;
    stopped = true;
    o.app.off('message', onMessage);
    offNotice?.();
    for (const t of tracks.values()) clear(t);
    tracks.clear();
  };
}
