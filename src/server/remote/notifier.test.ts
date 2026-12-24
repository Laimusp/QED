/**
 * The notifier (notifier.ts): when a session's «ждёт тебя» rings on the devices — needs_input at once, waiting after
 * 2 s, one push per stretch, every cancel; who gets it (not the devices looking at their board), what it says, what
 * happens to a gone subscription. A fake App (EventEmitter), fake targets, a fake push, vitest fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { AwaySession, MergeState, MergeWait, PushPayload, PushSubscriptionJson, ReleaseRun, ReviewRun, ServerMessage, SessionInfo, SessionState, Task, TaskStatus } from '../../shared/api.js';
import { PUSH_BODY_MAX, PUSH_TTL_S, PUSH_WAIT_MS, pushText, pushToAll, pushTopic, startPushNotifier, type PushTarget } from './notifier.js';
import type { PushResult, PushSendOptions } from './push.js';

class FakeApp extends EventEmitter {
  titles = new Map<string, string>([['T-034', 'Доступ к доске с телефона']]);
  /** the cards as App.effectiveTask reads them; a task not here → null */
  cards = new Map<string, { status: string; merge: string }>();
  taskRef(id: string): string {
    const t = this.titles.get(id);
    return t ? `${id} «${t}»` : id;
  }
  effectiveTask(id: string): { status: string; merge: string } | null {
    return this.cards.get(id) ?? null;
  }
  /** App.sessionTask: the card in the session's own project; absent — the notifier asks `effectiveTask` */
  sessionTask?: (info: { session_id: string; task: string | null }) => { status: string; merge: string } | null;
  sessionMergeWait?: (info: { session_id: string; task: string | null }) => MergeWait | null;
  sessionRelease?: (info: { session_id: string; task: string | null }) => ReleaseRun | null;
  say(m: ServerMessage): void {
    this.emit('message', m);
  }
}

const subOf = (n: string): PushSubscriptionJson => ({ endpoint: `https://push.example.net/wpush/${n}`, keys: { p256dh: 'BP…', auth: 'AA…' } });

function session(id: string, state: SessionState, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { session_id: id, task: 'T-034', state, started: '', updated: '', cwd: 'C:/repo', cols: 120, rows: 30, worktree: true, ...extra };
}

interface Sent {
  device: string;
  sub: PushSubscriptionJson;
  payload: PushPayload;
  opts: PushSendOptions | undefined;
}

function harness(o: { devices?: PushTarget[]; waitMs?: number; publicKey?: () => string } = {}) {
  const app = new FakeApp();
  let devices: PushTarget[] = o.devices ?? [
    { id: 'phone', sub: subOf('phone'), name: 'Android · Chrome' },
    { id: 'mac', sub: subOf('mac'), name: 'Mac · Safari' },
  ];
  const looking = new Set<string>();
  const dropped: string[] = [];
  const sent: Sent[] = [];
  const logs: string[] = [];
  /** answers by endpoint; a function may hold the answer back */
  const answers = new Map<string, PushResult | (() => Promise<PushResult>)>();
  const send = vi.fn(async (sub: PushSubscriptionJson, payload: PushPayload, opts?: PushSendOptions): Promise<PushResult> => {
    sent.push({ device: sub.endpoint.split('/').pop()!, sub, payload, opts });
    const a = answers.get(sub.endpoint);
    return typeof a === 'function' ? a() : (a ?? 'ok');
  });
  const targets = {
    pushTargets: () => devices,
    isLooking: (id: string) => looking.has(id),
    dropPush: (id: string) => {
      dropped.push(id);
      devices = devices.filter((d) => d.id !== id);
    },
  };
  const push = o.publicKey ? { send, publicKey: o.publicKey } : { send };
  const stop = startPushNotifier({ app, targets, push, log: (l) => logs.push(l), waitMs: o.waitMs });
  return {
    app,
    stop,
    sent,
    logs,
    dropped,
    looking,
    answers,
    send,
    setDevices: (d: PushTarget[]) => (devices = d),
    to: (id: string, state: SessionState, extra: Partial<SessionInfo> = {}) => app.say({ type: 'session', session: session(id, state, extra) }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('когда звонит', () => {
  it('needs_input — сразу, каждому устройству; текст, tag, url, Topic, TTL 6 ч, срочность high', async () => {
    const h = harness();
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent.map((s) => s.device).sort()).toEqual(['mac', 'phone']);
    for (const s of h.sent) {
      expect(s.payload).toEqual({ title: 'QED', body: 'T-034 «Доступ к доске с телефона» просит разрешения', tag: 's-1', url: '/?open=s-1' });
      expect(s.opts).toEqual({ ttl: PUSH_TTL_S, topic: pushTopic('s-1'), urgency: 'high' });
    }
    expect(PUSH_TTL_S).toBe(6 * 3600);
    expect(h.logs).toEqual(['уведомление ушло на 2 из 2 устройств: T-034 «Доступ к доске с телефона» просит разрешения']);
  });

  it('waiting — только если держится 2 с; текст с вопросом', async () => {
    const h = harness();
    h.to('s-1', 'waiting', { last_ask: 'Какой вариант выбрать?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS - 1);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].payload.body).toBe('T-034 «Доступ к доске с телефона» ждёт тебя: Какой вариант выбрать?');
  });

  it('waiting → running за 1 с — тишина', async () => {
    const h = harness();
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    h.to('s-1', 'running');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('мигание waiting ↔ running быстрее 2 с — одно уведомление, через 2 с после последнего waiting', async () => {
    const h = harness();
    for (let i = 0; i < 6; i++) {
      h.to('s-1', i % 2 === 0 ? 'waiting' : 'running');
      await vi.advanceTimersByTimeAsync(500);
    }
    h.to('s-1', 'waiting'); // at 3000 ms, and it holds
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS - 1);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(2);
  });

  it('повтор waiting в том же заходе не сдвигает срок; вопрос берётся последний', async () => {
    const h = harness();
    h.to('s-1', 'waiting', { last_ask: 'первый?' });
    await vi.advanceTimersByTimeAsync(1500);
    h.to('s-1', 'waiting', { last_ask: 'второй?' });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0].payload.body).toMatch(/ждёт тебя: второй\?$/);
  });

  it('один заход — одно уведомление; следующий — только после выхода из waiting/needs_input', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
    h.to('s-1', 'waiting', { last_ask: 'ещё?' });
    h.to('s-1', 'needs_input');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(2);
    h.to('s-1', 'background');
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2].payload.body).toMatch(/просит разрешения$/);
  });

  it('T-077: тот же вопрос после хода фоновой работы не звонит второй раз; новый вопрос и вопрос после ответа человека — звонят', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'waiting', { last_ask: 'Тебе: заводим?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
    // a background command reported back: a turn of its own, the question stays, Claude repeats it at the turn's end
    h.to('s-1', 'running', { last_ask: 'Тебе: заводим?' });
    h.to('s-1', 'waiting', { last_ask: 'Тебе: заводим?' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);
    h.to('s-1', 'running', { last_ask: 'Тебе: заводим?' });
    h.to('s-1', 'waiting', { last_ask: 'Тебе: какой порт ставим?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(2);
    // the person answered — the prompt clears the question; the same question asked anew rings
    h.to('s-1', 'running');
    h.to('s-1', 'waiting', { last_ask: 'Тебе: какой порт ставим?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(3);
    // a permission always rings
    h.to('s-1', 'running', { last_ask: 'Тебе: какой порт ставим?' });
    h.to('s-1', 'needs_input', { last_ask: 'Тебе: какой порт ставим?' });
    await flush();
    expect(h.sent).toHaveLength(4);
  });

  it('T-077: ожидание фоновой команды (background) не звонит ни сразу, ни через минуту', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'running');
    h.to('s-1', 'background', { background_kinds: ['shell'] });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.sent).toHaveLength(0);
  });

  it('waiting ждёт, приходит needs_input — звонит сразу как needs_input, и второго звонка по сроку waiting нет', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'waiting', { last_ask: 'вопрос?' });
    await vi.advanceTimersByTimeAsync(800);
    h.to('s-1', 'needs_input', { last_ask: 'вопрос?' });
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].payload.body).toBe('T-034 «Доступ к доске с телефона» просит разрешения');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);
  });

  it.each<SessionState>(['running', 'background', 'starting', 'ended', 'crashed'])('ожидание отменяет %s', async (state) => {
    const h = harness();
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    h.to('s-1', state);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('ожидание отменяет session-removed', async () => {
    const h = harness();
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    h.app.say({ type: 'session-removed', id: 's-1' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('полное состояние без сессии (её нет ни на доске, ни среди других проектов) отменяет ожидание; при возврате тот же заход не звонит', async () => {
    const h = harness();
    h.to('s-1', 'waiting');
    h.to('s-2', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    const state = (sessions: SessionInfo[]) => h.app.say({ type: 'state', state: { repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] } });
    state([session('s-2', 'waiting')]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent.map((s) => s.payload.tag)).toEqual(['s-2', 's-2']);
    state([session('s-1', 'waiting'), session('s-2', 'waiting')]);
    h.to('s-1', 'waiting'); // a repeat of the same stretch after the project came back
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(2);
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.tag)).toEqual(['s-2', 's-2', 's-1', 's-1']);
  });

  it('полное состояние, где сессия уже не ждёт, сбрасывает заход', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
    h.app.say({ type: 'state', state: { repo: null, tasks: [], records: [], sessions: [session('s-1', 'running')], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] } });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(2);
  });

  it('10 сессий разом уходят в waiting — по уведомлению на каждую и устройство, у каждой свои tag и Topic', async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) {
      h.app.titles.set(`T-${100 + i}`, `Задача ${i}`);
      h.to(`s-${i}`, 'waiting', { task: `T-${100 + i}` });
    }
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(20);
    const tags = new Set(h.sent.map((s) => s.payload.tag));
    const topics = new Set(h.sent.map((s) => s.opts?.topic));
    expect(tags.size).toBe(10);
    expect(topics.size).toBe(10);
    for (const s of h.sent) expect(s.payload.body).toBe(`T-${100 + Number(s.payload.tag.slice(2))} «Задача ${s.payload.tag.slice(2)}» ждёт тебя`);
    expect(h.logs).toHaveLength(10);
  });

  it('объект SessionInfo App меняет на месте: состояние читается из сообщения сразу, не позже', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    const info = session('s-1', 'waiting', { last_ask: 'первый?' });
    h.app.say({ type: 'session', session: info });
    info.state = 'running';
    h.app.say({ type: 'session', session: info });
    info.state = 'waiting';
    info.last_ask = 'второй?';
    h.app.say({ type: 'session', session: info });
    info.last_ask = 'изменён без сообщения';
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].payload.body).toMatch(/ждёт тебя: второй\?$/);
  });
});

describe('ожидания, которые не зов', () => {
  it('чат открыт без первого сообщения (starting → waiting) — тишина; после первого хода — звонит как обычно', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('chat-1', 'starting', { task: null, chat: true });
    h.to('chat-1', 'waiting', { task: null, chat: true });
    await vi.advanceTimersByTimeAsync(60_000);
    h.to('chat-1', 'waiting', { task: null, chat: true }); // Claude Code's idle signal a minute later: the same wait
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sent).toHaveLength(0);
    h.to('chat-1', 'running', { task: null, chat: true });
    h.to('chat-1', 'waiting', { task: null, chat: true, last_ask: 'Что дальше?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.body)).toEqual(['Чат без задачи ждёт тебя: Что дальше?']);
  });

  it('только что открытая сессия просит разрешения (starting → needs_input) — звонит сразу', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'starting');
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(1);
  });

  it('ход, закрывший задачу («Готово» → Stop): тишина — QED сам закроет сессию через 3 с', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1); // an ordinary wait first
    h.to('s-1', 'running'); // «/qed-done T-034» typed by the button
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(10_000);
    h.to('s-1', 'ended');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);
  });

  it('«done» пришёл позже Stop (слежение за файлами запаздывает) — решает состояние карточки в момент звонка', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1500);
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('задача закрыта, но ветка не влита — звонит: Claude ждёт решения', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.app.cards.set('T-034', { status: 'done', merge: 'pending' });
    h.to('s-1', 'waiting', { last_ask: 'Как решить конфликт?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('сессия, открытая для уже закрытой задачи, звонит как обычно', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.to('s-1', 'starting');
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('разрешение посреди хода закрытия (needs_input) звонит; ход после него остаётся тем же — его Stop молчит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.app.cards.set('T-034', { status: 'done', merge: 'none' }); // `qed done` ran in this turn
    h.to('s-1', 'needs_input'); // «разрешить удалить рабочую копию?»
    await flush();
    expect(h.sent).toHaveLength(1);
    h.to('s-1', 'running'); // allowed: the same turn goes on — it still began with the task in work
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);
  });

  it('после закрытия вернулась фоновая работа (background → running) — новый ход, его Stop звонит: QED сессию не закроет', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.to('s-1', 'background');
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('App без effectiveTask или с бросающим — ход закрытия не распознаётся, звонит', async () => {
    const app = new EventEmitter() as EventEmitter & { taskRef(id: string): string; effectiveTask?(id: string): { status: string; merge: string } | null };
    app.taskRef = (id) => id;
    const send = vi.fn(async () => 'ok' as const);
    const targets = { pushTargets: () => [{ id: 'phone', sub: subOf('phone') }], isLooking: () => false, dropPush: () => {} };
    startPushNotifier({ app, targets, push: { send }, log: () => {} });
    app.emit('message', { type: 'session', session: session('s-1', 'running') });
    app.emit('message', { type: 'session', session: session('s-1', 'waiting') });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(send).toHaveBeenCalledTimes(1);
    app.effectiveTask = () => {
      throw new Error('карточка не читается');
    };
    app.emit('message', { type: 'session', session: session('s-1', 'running') });
    app.emit('message', { type: 'session', session: session('s-1', 'waiting') });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('сессия начала ждать, пока её не было в полном состоянии: полное состояние при возврате не звонит; идущее ожидание полное состояние не гасит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    const state = (sessions: SessionInfo[]) => h.app.say({ type: 'state', state: { repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] } });
    h.to('s-1', 'running');
    state([]); // another project opened
    state([session('s-1', 'waiting')]); // back: it waits since then
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
    h.to('s-2', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    state([session('s-1', 'waiting'), session('s-2', 'waiting')]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent.map((s) => s.payload.tag)).toEqual(['s-2']);
  });

  it('T-297: дочерние живые субагенты (parent_session) не звонят ни на waiting, ни на needs_input — ни из session, ни из away/state', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    for (const [id, agent] of [
      ['sub-claude', 'claude'],
      ['sub-codex', 'codex'],
      ['sub-agy', 'antigravity'],
    ] as const) {
      const base = { task: null, parent_session: 'parent-1', subagent_desc: 'Аудит', subagent_depth: 1, agent };
      h.to(id, 'starting', base);
      h.to(id, 'running', base);
      h.to(id, 'waiting', { ...base, last_ask: 'Тебе: выбрать вариант?' });
      h.to(id, 'needs_input', { ...base, permission: { tool: 'Read', title: 'Чтение' } });
    }
    h.app.say({
      type: 'away',
      session: { ...session('sub-away', 'needs_input', { task: null, parent_session: 'parent-2' }), repo: 'C:/other', repo_name: 'other', title: '' },
    });
    h.app.say({
      type: 'state',
      state: {
        repo: null,
        tasks: [],
        records: [],
        sessions: [session('sub-state', 'waiting', { task: null, parent_session: 'parent-1' })],
        graph: { nodes: [], edges: [] },
        recent: [],
        linking: [],
        away: [],
      },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);

    // родительская сессия при этом звонит как обычно
    h.to('parent-1', 'running');
    h.to('parent-1', 'waiting', { last_ask: 'Тебе: закрыть задачу?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].payload.tag).toBe('parent-1');
    expect(h.sent[0].payload.body).toBe('T-034 «Доступ к доске с телефона» ждёт тебя: Тебе: закрыть задачу?');
  });
});

describe('кому', () => {
  it('устройство, которое смотрит на доску, не получает; все смотрят — ни отправки, ни строки', async () => {
    const h = harness();
    h.looking.add('mac');
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent.map((s) => s.device)).toEqual(['phone']);
    expect(h.logs).toEqual(['уведомление ушло на 1 из 1 устройства: T-034 «Доступ к доске с телефона» просит разрешения']);
    h.looking.add('phone');
    h.to('s-1', 'running');
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(h.logs).toHaveLength(1);
  });

  it('смотрит ли — проверяется в момент звонка, а не при входе в waiting', async () => {
    const h = harness();
    h.looking.add('phone');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    h.looking.delete('phone');
    h.looking.add('mac');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent.map((s) => s.device)).toEqual(['phone']);
  });

  it('устройств с подпиской нет — тишина', async () => {
    const h = harness({ devices: [] });
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.logs).toEqual([]);
  });

  it('gone → подписка убрана один раз, строка с именем устройства; второе устройство получает', async () => {
    const h = harness();
    h.answers.set(subOf('phone').endpoint, 'gone');
    h.to('s-1', 'needs_input');
    h.to('s-2', 'needs_input'); // two pushes to the same dead subscription in flight at once
    await flush();
    expect(h.dropped).toEqual(['phone']);
    expect(h.logs.filter((l) => l.includes('больше не доходят'))).toEqual([
      'уведомления на «Android · Chrome» больше не доходят: служба уведомлений сняла подписку — подписка убрана, включить их можно на устройстве заново',
    ]);
    expect(h.logs.filter((l) => l.startsWith('уведомление ушло'))).toEqual([
      'уведомление ушло на 1 из 2 устройств: T-034 «Доступ к доске с телефона» просит разрешения',
      'уведомление ушло на 1 из 2 устройств: T-034 «Доступ к доске с телефона» просит разрешения',
    ]);
    h.to('s-3', 'needs_input');
    await flush();
    expect(h.sent.filter((s) => s.payload.tag === 's-3').map((s) => s.device)).toEqual(['mac']);
  });

  it('gone пришёл, а устройство уже подписалось заново — новая подписка остаётся', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('old') }] });
    let release!: (r: PushResult) => void;
    h.answers.set(subOf('old').endpoint, () => new Promise<PushResult>((r) => (release = r)));
    h.to('s-1', 'needs_input');
    await flush();
    h.setDevices([{ id: 'phone', sub: subOf('new') }]);
    release('gone');
    await flush();
    expect(h.dropped).toEqual([]);
  });

  it('подписка сделана для прежних ключей (key ≠ publicKey) — убрана без отправки; совпадает или ключ неизвестен — отправка', async () => {
    const h = harness({
      publicKey: () => 'NEW',
      devices: [
        { id: 'old', sub: subOf('old'), key: 'OLD', name: 'iPhone · Safari' },
        { id: 'same', sub: subOf('same'), key: 'NEW' },
        { id: 'unknown', sub: subOf('unknown') },
      ],
    });
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent.map((s) => s.device).sort()).toEqual(['same', 'unknown']);
    expect(h.dropped).toEqual(['old']);
    expect(h.logs).toContain('уведомления на «iPhone · Safari» больше не доходят: подписка привязана к прежним ключам уведомлений — подписка убрана, включить их можно на устройстве заново');
  });

  it('publicKey бросает (vapid.json не читается) — проверка ключа пропускается, отправка идёт как есть', async () => {
    const h = harness({
      publicKey: () => {
        throw new Error('ключи уведомлений не прочитаны');
      },
      devices: [{ id: 'phone', sub: subOf('phone'), key: 'OLD' }],
    });
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(h.dropped).toEqual([]);
  });

  it('send бросает — без необработанного отказа, строка в журнал, второе устройство получает', async () => {
    const h = harness();
    h.answers.set(subOf('phone').endpoint, () => Promise.reject(new Error('сбой')));
    h.to('s-1', 'needs_input');
    await flush();
    expect(h.logs).toContain('уведомление на «Android · Chrome» не отправлено: сбой');
    expect(h.logs).toContain('уведомление ушло на 1 из 2 устройств: T-034 «Доступ к доске с телефона» просит разрешения');
  });

  it('pushTargets / isLooking бросают — исключение не уходит в рассылку App', async () => {
    const app = new FakeApp();
    const logs: string[] = [];
    const send = vi.fn(async () => 'ok' as const);
    startPushNotifier({
      app,
      targets: {
        pushTargets: () => {
          throw new Error('реестр устройств недоступен');
        },
        isLooking: () => false,
        dropPush: () => {},
      },
      push: { send },
      log: (l) => logs.push(l),
    });
    expect(() => app.say({ type: 'session', session: session('s-1', 'needs_input') })).not.toThrow();
    app.say({ type: 'session', session: session('s-2', 'waiting') });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(logs).toEqual(['уведомление на устройства не отправлено: реестр устройств недоступен', 'уведомление на устройства не отправлено: реестр устройств недоступен']);
    expect(send).not.toHaveBeenCalled();

    const app2 = new FakeApp();
    const send2 = vi.fn(async () => 'ok' as const);
    startPushNotifier({
      app: app2,
      targets: {
        pushTargets: () => [{ id: 'phone', sub: subOf('phone') }],
        isLooking: () => {
          throw new Error('нет');
        },
        dropPush: () => {},
      },
      push: { send: send2 },
      log: () => {},
    });
    app2.say({ type: 'session', session: session('s-1', 'needs_input') });
    await flush();
    expect(send2).toHaveBeenCalledTimes(1); // unknown whether it looks → it gets the push
  });
});

describe('текст', () => {
  it('чат — «Чат без задачи», сессия без задачи вне доски — «Сессия без задачи»; без вопроса — без двоеточия', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('chat-1', 'waiting', { task: null, chat: true });
    h.to('ext-1', 'waiting', { task: null, last_ask: 'Продолжать?' });
    h.to('lost-1', 'waiting', { task: 'T-999' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    const body = (tag: string) => h.sent.find((s) => s.payload.tag === tag)!.payload.body;
    expect(body('chat-1')).toBe('Чат без задачи ждёт тебя');
    expect(body('ext-1')).toBe('Сессия без задачи ждёт тебя: Продолжать?');
    expect(body('lost-1')).toBe('T-999 ждёт тебя');
  });

  it('длинный вопрос режется по слову: ≤ 200 знаков, номер с названием целы', () => {
    const ask = `${'очень длинный вопрос '.repeat(30)}?`;
    const body = pushText('T-034 «Доступ к доске с телефона»', 'waiting', ask);
    expect(body.length).toBeLessThanOrEqual(PUSH_BODY_MAX);
    expect(body.startsWith('T-034 «Доступ к доске с телефона» ждёт тебя: очень длинный вопрос')).toBe(true);
    expect(body.endsWith('…')).toBe(true);
    expect(pushText('T-1', 'waiting', 'строка\nс переводом   и пробелами')).toBe('T-1 ждёт тебя: строка с переводом и пробелами');
  });

  it('url и tag — id сессии; Topic — первые 32 знака base64url(sha256(id))', async () => {
    const id = '1b6f0d2e-3c4a-4f5b-9d8e-7a6b5c4d3e2f';
    expect(pushTopic(id)).toBe(createHash('sha256').update(id).digest('base64url').slice(0, 32));
    expect(pushTopic(id)).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to(id, 'needs_input');
    await flush();
    expect(h.sent[0].payload.tag).toBe(id);
    expect(h.sent[0].payload.url).toBe(`/?open=${id}`);
  });
});

describe('остановка', () => {
  it('снимает слушатель и таймеры; ответ, пришедший после остановки, ничего не трогает; повторный вызов безопасен', async () => {
    const h = harness();
    expect(h.app.listenerCount('message')).toBe(1);
    let release!: (r: PushResult) => void;
    h.answers.set(subOf('phone').endpoint, () => new Promise<PushResult>((r) => (release = r)));
    h.to('s-1', 'needs_input');
    h.to('s-2', 'waiting');
    await flush();
    h.stop();
    expect(h.app.listenerCount('message')).toBe(0);
    release('gone');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent.map((s) => s.payload.tag)).toEqual(['s-1', 's-1']); // s-2 never rang
    expect(h.dropped).toEqual([]);
    expect(h.logs).toEqual([]);
    h.to('s-3', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(2);
    expect(() => h.stop()).not.toThrow();
  });
});

describe('другие проекты (T-030)', () => {
  const away = (id: string, state: SessionState, extra: Partial<AwaySession> = {}): AwaySession => ({
    ...session(id, state, { task: 'T-004' }),
    repo: 'C:/shop-api',
    repo_name: 'shop-api',
    title: 'Импорт статей',
    ...extra,
  });
  const state = (h: ReturnType<typeof harness>, sessions: SessionInfo[], awayList: AwaySession[]) =>
    h.app.say({ type: 'state', state: { repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: awayList } });

  it('сессия другого проекта звонит по тем же правилам: имя проекта впереди и как есть, ссылка — на неё; конец — тишина', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.say({ type: 'away', session: away('s-9', 'waiting', { last_ask: 'Брать PDF или только аннотации?' }) });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS - 1);
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sent.map((s) => s.payload)).toEqual([
      { title: 'QED', body: 'shop-api · T-004 «Импорт статей» ждёт тебя: Брать PDF или только аннотации?', tag: 's-9', url: '/?open=s-9' },
    ]);
    // the same stretch repeated — no second push; a chat of another project asks permission — at once
    h.app.say({ type: 'away', session: away('s-9', 'waiting') });
    h.app.say({ type: 'away', session: away('s-8', 'needs_input', { task: null, chat: true, title: '' }) });
    await flush();
    expect(h.sent.map((s) => s.payload.body)).toEqual(['shop-api · T-004 «Импорт статей» ждёт тебя: Брать PDF или только аннотации?', 'shop-api · чат без задачи просит разрешения']);
    // a stretch that ended before its 2 s — silent
    h.app.say({ type: 'away', session: away('s-7', 'waiting') });
    h.app.say({ type: 'away', session: away('s-7', 'ended') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(2);
  });

  it('ожидание, начатое на доске, переживает смену проекта: полное состояние несёт сессию в away — звонок с именем проекта', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    // the board went to another project: s-1 goes on as a terminal of «qed»
    state(h, [], [{ ...session('s-1', 'waiting'), repo: 'C:/qed', repo_name: 'qed', title: 'Доступ к доске с телефона' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent.map((s) => s.payload.body)).toEqual(['qed · T-034 «Доступ к доске с телефона» ждёт тебя']);
  });

  it('ход, закрывший задачу, узнаётся по карточке проекта сессии (App.sessionTask), а не открытого', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    // the open project's T-004 is another task, still in work; the session's own T-004 gets closed in this turn
    h.app.cards.set('T-004', { status: 'doing', merge: 'none' });
    const own = new Map([['s-9', { status: 'doing', merge: 'none' }]]);
    h.app.sessionTask = (i) => own.get(i.session_id) ?? null;
    h.app.say({ type: 'away', session: away('s-9', 'running') });
    own.set('s-9', { status: 'done', merge: 'none' });
    h.app.say({ type: 'away', session: away('s-9', 'waiting') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });
});

describe('второе мнение (T-180)', () => {
  const run = (status: ReviewRun['status'], extra: Partial<ReviewRun> = {}): ReviewRun => ({
    task: 'T-034',
    status,
    round: 1,
    kind: 'code',
    started: '2026-11-03T20:00:00.000Z',
    snapshot: 'abc',
    base: 'def',
    helpers: [{ id: 'codex', status: status === 'running' ? 'running' : 'ok' }],
    ...extra,
  });
  const review = (h: ReturnType<typeof harness>, r: ReviewRun | null) => h.app.say({ type: 'review', task: 'T-034', review: r });
  const state = (h: ReturnType<typeof harness>, sessions: SessionInfo[], reviews: ReviewRun[], awayList: AwaySession[] = []) =>
    h.app.say({ type: 'state', state: { repo: null, tasks: [], records: [], sessions, graph: { nodes: [], edges: [] }, recent: [], linking: [], away: awayList, reviews } });
  const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';

  it('ждёт только второе мнение — тишина; строка закрытия задачи вопросом не считается', async () => {
    const h = harness();
    review(h, run('running'));
    h.to('s-1', 'waiting', { last_ask: CLOSE });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('второе мнение началось, пока ожидание ещё не позвонило — звонка нет', async () => {
    const h = harness();
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    review(h, run('running'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('ответы пришли и ушли в сессию — тишина; второе мнение не прошло — сессия снова ждёт тебя и звонит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    review(h, run('running'));
    h.to('s-1', 'waiting');
    review(h, run('ok'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
    review(h, run('failed', { reason: 'нет связи' }));
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.body)).toEqual(['T-034 «Доступ к доске с телефона» ждёт тебя']);
  });

  it('настоящий вопрос и запрос разрешения звонят и при втором мнении', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    review(h, run('running'));
    h.to('s-1', 'waiting', { last_ask: 'Тебе: брать вариант А или Б?' });
    h.to('s-2', 'needs_input');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.body).sort()).toEqual(['T-034 «Доступ к доске с телефона» ждёт тебя: Тебе: брать вариант А или Б?', 'T-034 «Доступ к доске с телефона» просит разрешения']);
  });

  it('полное состояние несёт вторые мнения открытого проекта; сессия другого проекта — своё (AwaySession.review)', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    state(h, [session('s-1', 'running')], [run('running')], [{ ...session('s-9', 'running'), repo: 'C:/sci', repo_name: 'shop-api', title: 'Импорт' }]);
    h.to('s-1', 'waiting');
    h.app.say({ type: 'away', session: { ...session('s-9', 'waiting'), repo: 'C:/sci', repo_name: 'shop-api', title: 'Импорт', review: run('running') } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
    // the other project's review ended: its session goes out again without it — and rings
    h.app.say({ type: 'away', session: { ...session('s-9', 'waiting'), repo: 'C:/sci', repo_name: 'shop-api', title: 'Импорт' } });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.body)).toEqual(['shop-api · T-034 «Импорт» ждёт тебя']);
  });

  it('второе мнение другой задачи сессию не держит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.say({ type: 'review', task: 'T-099', review: { ...run('running'), task: 'T-099' } });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });
});

describe('ожидание слияния и выкладка (T-365)', () => {
  const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
  const taskMsg = (status: TaskStatus, merge: MergeState, id = 'T-034'): Task => ({
    id,
    title: 'Доступ к доске с телефона',
    status,
    created: '',
    updated: '',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge,
    body: '',
    path: '',
  });
  const relMsg = (status: ReleaseRun['status'], task = 'T-034'): ReleaseRun => ({ task, status, started: '2026-12-23T14:00:00Z', base: 'a', head: 'b' });
  const awayOf = (state: SessionState, extra: Partial<AwaySession> = {}): AwaySession => ({
    ...session('s-9', state, { task: 'T-004' }),
    repo: 'C:/shop-api',
    repo_name: 'shop-api',
    title: 'Импорт статей',
    ...extra,
  });

  it('очередь слияния и активная выкладка не шлют пуш; после успешной выкладки закрывающий ход тоже молчит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.app.cards.set('T-034', { status: 'done', merge: 'waiting' });
    h.app.say({ type: 'task', task: taskMsg('done', 'waiting') });
    h.to('s-1', 'waiting', { last_ask: CLOSE });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.sent).toHaveLength(0);

    // merge lands → release starts running → finishes ok: still silent until QED closes the session
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.app.say({ type: 'task', task: taskMsg('done', 'none') });
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('running') });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.sent).toHaveLength(0);

    h.app.say({ type: 'release', task: 'T-034', release: relMsg('ok') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('обновления в обратном порядке: session(waiting) пришёл раньше task(done, waiting) — пуш отменяется', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running');
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(1000);
    h.app.cards.set('T-034', { status: 'done', merge: 'waiting' });
    h.app.say({ type: 'task', task: taskMsg('done', 'waiting') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);
  });

  it('препятствие в merge_waits, конфликт слияния, сбой выкладки, вопрос и разрешение звонят', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'done', merge: 'waiting' });
    h.to('s-1', 'waiting');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);

    // obstacle arrives in state (merge_waits)
    const wait: MergeWait = { task: 'T-034', reason: 'dirty', message: 'незакоммиченные правки' };
    h.app.say({
      type: 'state',
      state: {
        repo: null,
        tasks: [taskMsg('done', 'waiting')],
        records: [],
        sessions: [session('s-1', 'waiting')],
        graph: { nodes: [], edges: [] },
        recent: [],
        linking: [],
        away: [],
        merge_waits: [wait],
      },
    });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);

    // clear obstacle → silent again; then conflict rings
    h.app.say({
      type: 'state',
      state: {
        repo: null,
        tasks: [taskMsg('done', 'waiting')],
        records: [],
        sessions: [session('s-1', 'waiting')],
        graph: { nodes: [], edges: [] },
        recent: [],
        linking: [],
        away: [],
        merge_waits: [],
      },
    });
    h.app.cards.set('T-034', { status: 'done', merge: 'conflict' });
    h.app.say({ type: 'task', task: taskMsg('done', 'conflict') });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(2);

    // active release silences; failed release rings
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.app.say({ type: 'task', task: taskMsg('done', 'none') });
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('running') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(2);
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('failed') });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(3);

    // real ask and needs_input ring immediately/after wait even with merge=waiting
    h.app.cards.set('T-034', { status: 'done', merge: 'waiting' });
    h.app.say({ type: 'release', task: 'T-034', release: null });
    h.to('s-1', 'waiting', { last_ask: 'Тебе: перебазировать ветку?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(4);
    h.to('s-2', 'needs_input');
    await flush();
    expect(h.sent).toHaveLength(5);
  });

  it('другой проект (away): merge=waiting и release=running молчат, препятствие и сбой выкладки звонят', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    let awayRel: ReleaseRun | null = null;
    h.app.sessionRelease = (i) => (i.session_id === 's-9' ? awayRel : null);

    h.app.say({ type: 'away', session: awayOf('running', { task_status: 'doing' }) });
    h.app.say({ type: 'away', session: awayOf('waiting', { task_status: 'done', merge: 'waiting' }) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);

    // obstacle on away → rings
    h.app.say({
      type: 'away',
      session: awayOf('waiting', {
        task_status: 'done',
        merge: 'waiting',
        merge_wait: { task: 'T-004', reason: 'trust', message: 'подтвердить сборку' },
      }),
    });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent.map((s) => s.payload.body)).toEqual(['shop-api · T-004 «Импорт статей» ждёт тебя']);

    // release starts running → silences; release fails → rings (closingTurn sees failed via sessionRelease)
    awayRel = relMsg('running', 'T-004');
    h.app.say({ type: 'away', session: awayOf('waiting', { task_status: 'done', release: awayRel }) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(1);

    awayRel = relMsg('failed', 'T-004');
    h.app.say({ type: 'away', session: awayOf('waiting', { task_status: 'done', release: awayRel }) });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(2);
  });

  it('T-378: пробуждение после фонового qed done (background → running → waiting) не шлёт ложный пуш ни по closing, ни по sawClosingBg', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h.to('s-1', 'running', { closing: 'turn' });
    // agent launches `qed done` in background and ends turn → background with closing='bg'
    h.to('s-1', 'background', { closing: 'bg' });
    h.app.say({ type: 'merging', tasks: [{ task: 'T-034', started: '2026-12-24T15:00:00Z' }] });
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.app.say({ type: 'merging', tasks: [] });
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('running') });
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('ok') });
    // background command completes → Antigravity self-turn / Claude task-notification wakes `background -> running`
    h.to('s-1', 'running', { closing: 'bg' });
    // agent prints 2-line closing summary and stops → `waiting` with `closing: 'turn'` for 10 s before auto-close
    h.to('s-1', 'waiting', { closing: 'turn' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.sent).toHaveLength(0);

    // Even if `closing` wasn't sent by an older server, seeing active release during `background` preserves `held` across `background -> running`
    const h2 = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h2.app.cards.set('T-034', { status: 'doing', merge: 'none' });
    h2.to('s-2', 'running');
    h2.to('s-2', 'background');
    h2.app.say({ type: 'release', task: 'T-034', release: relMsg('running') });
    h2.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h2.app.say({ type: 'release', task: 'T-034', release: relMsg('ok') });
    h2.to('s-2', 'running');
    h2.to('s-2', 'waiting');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h2.sent).toHaveLength(0);
  });

  it('T-378: волна закрытий (очередь → активное слияние → выкладка → выкладка завершена) молчит, а реальный вопрос и сбой выкладки звонят', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.cards.set('T-034', { status: 'done', merge: 'waiting' });
    h.to('s-1', 'waiting', { closing: 'turn' });
    await vi.advanceTimersByTimeAsync(5_000);
    // MergeQueue begins active merge
    h.app.say({ type: 'merging', tasks: [{ task: 'T-034', started: '2026-12-24T15:01:00Z' }] });
    h.app.cards.set('T-034', { status: 'done', merge: 'none' });
    h.app.say({ type: 'task', task: taskMsg('done', 'none') });
    // Handoff to release then completion
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('running') });
    h.app.say({ type: 'merging', tasks: [] });
    await vi.advanceTimersByTimeAsync(5_000);
    h.app.say({ type: 'release', task: 'T-034', release: relMsg('ok') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toHaveLength(0);

    // Real question during final pre-close state still rings
    h.to('s-1', 'waiting', { closing: 'turn', last_ask: 'Тебе: оставить старую ветку?' });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });

  it('T-378: другой проект (away) — активное слияние, выкладка и финал молчат, сбой выкладки звонит', async () => {
    const h = harness({ devices: [{ id: 'phone', sub: subOf('phone') }] });
    h.app.say({ type: 'away', session: awayOf('background', { closing: 'bg', task_status: 'doing', merging: true }) });
    h.app.say({ type: 'away', session: awayOf('background', { closing: 'bg', task_status: 'done', release: relMsg('running', 'T-004') }) });
    h.app.say({ type: 'away', session: awayOf('running', { closing: 'bg', task_status: 'done', release: relMsg('ok', 'T-004') }) });
    h.app.say({ type: 'away', session: awayOf('waiting', { closing: 'turn', task_status: 'done', release: relMsg('ok', 'T-004') }) });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.sent).toHaveLength(0);

    // Failed release on away rings
    h.app.say({ type: 'away', session: awayOf('waiting', { closing: 'turn', task_status: 'done', release: relMsg('failed', 'T-004') }) });
    await vi.advanceTimersByTimeAsync(PUSH_WAIT_MS);
    expect(h.sent).toHaveLength(1);
  });
});

describe('сообщение Claude (T-201, pushToAll)', () => {
  const payload: PushPayload = { title: 'QED', body: 'T-201 «Сообщения»: тесты прошли', tag: 'msg-1', url: '/?open=s-1' };
  const opts: PushSendOptions = { ttl: PUSH_TTL_S, topic: pushTopic('msg-1'), urgency: 'high' };

  function parts(devices: PushTarget[], answers: Record<string, PushResult | Error> = {}, publicKey?: () => string) {
    let list = devices;
    const sent: string[] = [];
    const dropped: string[] = [];
    const logs: string[] = [];
    const send = vi.fn(async (sub: PushSubscriptionJson): Promise<PushResult> => {
      const name = sub.endpoint.split('/').pop()!;
      sent.push(name);
      const a = answers[name];
      if (a instanceof Error) throw a;
      return a ?? 'ok';
    });
    const targets = {
      pushTargets: () => list,
      // looking or not — the message goes all the same
      isLooking: () => true,
      dropPush: (id: string) => {
        dropped.push(id);
        list = list.filter((d) => d.id !== id);
      },
    };
    return { o: { targets, push: publicKey ? { send, publicKey } : { send }, log: (l: string) => logs.push(l) }, sent, dropped, logs, send };
  }

  it('уходит каждому устройству с подпиской, и тем, что смотрят на доску; итог и строка в журнал', async () => {
    const p = parts([
      { id: 'phone', sub: subOf('phone'), name: 'Android · Chrome' },
      { id: 'mac', sub: subOf('mac'), name: 'Mac · Safari' },
    ]);
    expect(await pushToAll(p.o, payload, opts)).toEqual({ ok: 2, total: 2 });
    expect(p.sent.sort()).toEqual(['mac', 'phone']);
    expect(p.send).toHaveBeenCalledWith(subOf('phone'), payload, opts);
    expect(p.logs).toEqual(['сообщение агента ушло на 2 из 2 устройств: T-201 «Сообщения»: тесты прошли']);
  });

  it('gone — подписка убрана, сбой отправки — строка в журнал; итог считает только принятые; не бросает', async () => {
    const p = parts(
      [
        { id: 'phone', sub: subOf('phone'), name: 'Android · Chrome' },
        { id: 'mac', sub: subOf('mac'), name: 'Mac · Safari' },
        { id: 'tab', sub: subOf('tab') },
      ],
      { mac: 'gone', tab: new Error('сеть недоступна') },
    );
    expect(await pushToAll(p.o, payload, opts)).toEqual({ ok: 1, total: 3 });
    expect(p.dropped).toEqual(['mac']);
    expect(p.logs).toContain('уведомление на устройство не отправлено: сеть недоступна');
    expect(p.logs.some((l) => l.startsWith('уведомления на «Mac · Safari» больше не доходят'))).toBe(true);
  });

  it('подписка прежних ключей — убрана без отправки', async () => {
    const p = parts([{ id: 'phone', sub: subOf('phone'), key: 'old' }], {}, () => 'new');
    expect(await pushToAll(p.o, payload, opts)).toEqual({ ok: 0, total: 1 });
    expect(p.sent).toEqual([]);
    expect(p.dropped).toEqual(['phone']);
  });

  it('устройств нет или список бросает — ноль, без отправки', async () => {
    expect(await pushToAll(parts([]).o, payload, opts)).toEqual({ ok: 0, total: 0 });
    const p = parts([]);
    p.o.targets.pushTargets = () => {
      throw new Error('devices.json не читается');
    };
    expect(await pushToAll(p.o, payload, opts)).toEqual({ ok: 0, total: 0 });
    expect(p.logs).toEqual(['сообщение на устройства не отправлено: devices.json не читается']);
  });
});
