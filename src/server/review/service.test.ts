import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../../shared/api.js';
import { claimsDone, nowIso, type ReviewRun, type Task } from '../../shared/schema.js';
import type { RunSelfResult } from '../../shared/self.js';
import { loadConfig, readReview, readTask, worktreePath, writeReview } from '../../shared/store.js';
import { App, HttpError } from '../app.js';
import { HelperRegistry, type HelperPreflight } from '../helpers/registry.js';
import { createRequestHandler } from '../http.js';
import { killProcesses } from '../proc.js';
import type { Runner } from '../runner.js';
import { runReview } from './run.js';
import { ReviewService, what, type PushNotice, type ReviewHost } from './service.js';
import { snapshotsDir } from './snapshot.js';
import { FAKE_AGY, FAKE_CODEX, makeProject, tmp, type Project } from './testkit.js';

const ENV_KEYS = ['QED_CODEX_BIN', 'QED_AGY_BIN', 'QED_HOME', 'FAKE_DUMP'] as const;
const saved: Record<string, string | undefined> = {};
const made: string[] = [];
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.QED_CODEX_BIN = FAKE_CODEX;
  process.env.QED_AGY_BIN = FAKE_AGY;
  process.env.QED_HOME = tmp('qed-review-home-');
  process.env.FAKE_DUMP = tmp('qed-review-dump-');
  made.push(process.env.QED_HOME, process.env.FAKE_DUMP);
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * The runner of `qed review` in this process: `--run` runs the review here (its pid is this process — never stopped for
 * real), `--stop` writes what the real one writes; `gate` holds a `--run` before it starts.
 */
function reviewRunner(p: Project, o: { gate?: Promise<void>; calls?: string[][] } = {}): Runner {
  return {
    async run(args): Promise<RunSelfResult> {
      o.calls?.push(args);
      const id = args[1];
      if (args.includes('--stop')) {
        const r = readReview(p.root, id);
        if (!r || r.status !== 'running') return { code: 1, stdout: '', stderr: 'второе мнение сейчас не идёт — останавливать нечего' };
        const stopped: ReviewRun = { ...r, status: 'stopped', reason: 'остановлено человеком', ended: nowIso() };
        writeReview(p.root, stopped);
        return { code: 0, stdout: JSON.stringify({ review: stopped }), stderr: '' };
      }
      await o.gate;
      const at = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
      const skip: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a === '--skip') {
          const [k, ...v] = args[i + 1].split('=');
          skip[k] = v.join('=');
        }
      });
      try {
        const run = await runReview({ root: at('--repo')!, task: id, helpers: (at('--helpers') ?? '').split(',').filter(Boolean) as never, skip, agyModel: at('--agy-model'), agyFallback: at('--agy-fallback'), round: at('--round') ? Number(at('--round')) : undefined });
        return { code: run.status === 'ok' ? 0 : 2, stdout: JSON.stringify({ review: run }), stderr: '' };
      } catch (e) {
        return { code: e instanceof Error && e.name === 'ValidationFailure' ? 1 : 2, stdout: '', stderr: (e as Error).message };
      }
    },
  };
}

interface Host extends ReviewHost {
  typed: Array<{ session: string; text: string }>;
  notices: PushNotice[];
  toasts: string[];
  messages: ServerMessage[];
  live: string | null;
  pre: HelperPreflight[];
}

function host(p: Project, runner: Runner): Host {
  const h: Host = {
    runner,
    typed: [],
    notices: [],
    toasts: [],
    messages: [],
    live: null,
    pre: [
      { id: 'codex', ok: true, version: '9.9.9' },
      { id: 'antigravity', ok: false, reason: 'Antigravity: не выполнен вход → набери agy в терминале и войди в аккаунт Google' },
    ],
    log: () => undefined,
    root: () => p.root,
    effectiveTask: (id) => {
      try {
        return readTask(fs.existsSync(worktreePath(p.root, id)) ? worktreePath(p.root, id) : p.root, id);
      } catch {
        return null;
      }
    },
    taskCwd: () => p.task,
    preflight: async () => h.pre,
    liveSession: () => h.live,
    type: async (session, text) => void h.typed.push({ session, text }),
    broadcast: (m) => void h.messages.push(m),
    toast: (_l, m) => void h.toasts.push(m),
    notice: (n) => void h.notices.push(n),
  };
  return h;
}

function project(): Project {
  // ReviewService tests do not verify git worktree snapshotting; skipping worktree creation avoids extra git spawns under load.
  const p = makeProject({ worktree: false });
  made.push(p.root, snapshotsDir(p.root));
  return p;
}

async function refusal(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('no refusal');
}

describe('the server runs the second opinion', { timeout: 90_000 }, () => {
  it('runs the usable models, the others skipped with why; the answers go into the live session as /qed-review', async () => {
    const p = project();
    const calls: string[][] = [];
    const h = host(p, reviewRunner(p, { calls }));
    h.live = 'sess-1';
    const svc = new ReviewService(h);
    const first = await svc.request(p.id, { repo: p.root });
    expect(['running', 'ok']).toContain(first.status);
    expect(calls[0]).toEqual(['review', p.id, '--run', '--json', '--repo', p.root, '--helpers', 'codex', '--skip', 'antigravity=Antigravity: не выполнен вход → набери agy в терминале и войди в аккаунт Google']);
    await expect.poll(() => h.typed.length, { timeout: 45_000 }).toBe(1);
    expect(h.typed[0]).toEqual({ session: 'sess-1', text: `/qed-review ${p.id}` });
    await expect.poll(() => readReview(p.root, p.id)?.delivered ?? null).not.toBeNull();
    expect(h.notices).toEqual([]);
    expect(h.messages.some((m) => m.type === 'review' && m.task === p.id && m.review?.status === 'ok')).toBe(true);
    // delivered once: the file changing again types nothing more
    await svc.deliver(p.root, p.id);
    expect(h.typed).toHaveLength(1);
  });

  it('no session takes the answers: a notification and a line on the board; the card shows «Разобрать» (not delivered)', async () => {
    const p = project();
    const h = host(p, reviewRunner(p));
    const svc = new ReviewService(h);
    await svc.request(p.id, {});
    await expect.poll(() => h.notices.length, { timeout: 45_000 }).toBe(1);
    expect(h.notices[0]).toEqual({ tag: `review-${p.id}`, body: 'T-001 «Сделать сложение»: второе мнение — 1 блокирующее, 1 серьёзное, 1 мелкое — ждут разбора', url: '/' });
    expect(claimsDone(h.notices[0].body)).toBe(false);
    expect(h.toasts).toContain(h.notices[0].body);
    expect(readReview(p.root, p.id)?.delivered).toBeUndefined();
  });

  it('refuses: another project, not in the work, a bad round, no usable model, one going, two presses at once', async () => {
    const p = project();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h = host(p, reviewRunner(p, { gate }));
    const svc = new ReviewService(h);
    expect((await refusal(svc.request(p.id, { repo: path.join(p.root, 'другой') }))).status).toBe(409);
    expect((await refusal(svc.request(p.id, { round: 3 }))).status).toBe(400);
    expect((await refusal(svc.request('T-1', {}))).status).toBe(400);
    expect((await refusal(svc.request('T-999', {}))).status).toBe(404);
    h.pre = [{ id: 'codex', ok: false, reason: 'Codex: лимит до 14:30' }];
    const none = await refusal(svc.request(p.id, {}));
    expect(none.status).toBe(409);
    expect(none.body).toEqual({ error: 'T-001 «Сделать сложение»: второе мнение не запущено — нет моделей, готовых к работе', details: ['Codex: лимит до 14:30'] });
    h.pre = [];
    expect((await refusal(svc.request(p.id, {}))).body).toMatchObject({ details: ['подключи Codex, Antigravity или Claude в настройках доски («Второе мнение»)'] });
    h.pre = [{ id: 'codex', ok: true }];
    // two presses at once: the first one runs (held at its gate), the second is refused
    const a = svc.request(p.id, {});
    const b = refusal(svc.request(p.id, {}));
    expect((await b).status).toBe(409);
    expect(svc.busy(p.root, p.id)).toBe(true);
    open();
    await a;
    await expect.poll(() => svc.busy(p.root, p.id), { timeout: 45_000 }).toBe(false);
    // a task out of the work
    const card = readTask(p.task, p.id);
    fs.writeFileSync(card.path, fs.readFileSync(card.path, 'utf8').replace('status: doing', 'status: backlog'), 'utf8');
    expect((await refusal(svc.request(p.id, {}))).body).toEqual({ error: 'T-001 «Сделать сложение»: не в работе → второе мнение — только у задачи в работе' });
  });

  it('a refusal of the command itself (round 2 without round 1) is the request\'s 409 with its lines', async () => {
    const p = project();
    const h = host(p, reviewRunner(p));
    const svc = new ReviewService(h);
    const r = await refusal(svc.request(p.id, { round: 2 }));
    expect(r.status).toBe(409);
    expect(String((r.body as { error: string }).error)).toContain('второй круг — только после первого');
    expect(h.toasts).toEqual([]);
  });

  it('«Остановить» while it starts waits for its first state, then stops it', async () => {
    const p = project();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const calls: string[][] = [];
    const h = host(p, reviewRunner(p, { gate, calls }));
    // a slow model: the review is still running when the stop comes
    process.env.FAKE_CODEX = 'hang';
    const svc = new ReviewService(h);
    try {
      const started = svc.request(p.id, {});
      const stopping = svc.stop(p.id);
      stopping.catch(() => undefined); // awaited below
      await new Promise((r) => setTimeout(r, 200));
      expect(calls.filter((c) => c.includes('--stop'))).toEqual([]); // not before the review has a state
      open();
      const stopped = await stopping;
      expect(stopped.status).toBe('stopped');
      expect((await started).status).toBe('running');
      expect(h.messages.some((m) => m.type === 'review' && m.review?.status === 'stopped')).toBe(true);
      expect((await refusal(svc.stop('T-1'))).status).toBe(400);
    } finally {
      delete process.env.FAKE_CODEX;
      // the hanging fake of this process's review: its tree is killed by the run's own time limit — cut it short. Not by
      // the bare pid: the stop above killed it already, and Windows may have given its pid to a process of another test
      // (T-198) — only one that started by the time the fake wrote its file (the file's time: the fake ran then)
      const marks = ['codex-child.pid', 'codex.pid'].flatMap((f) => {
        try {
          const file = path.join(process.env.FAKE_DUMP!, f);
          return [{ pid: Number(fs.readFileSync(file, 'utf8')), at: fs.statSync(file).mtimeMs }];
        } catch {
          return [];
        }
      });
      await killProcesses(marks);
    }
  });

  it('the counts for the phone: serious first, none, no counts', () => {
    const base: ReviewRun = { task: 'T-001', status: 'ok', round: 1, kind: 'code', started: '', snapshot: '', base: '', helpers: [] };
    expect(what({ ...base, helpers: [{ id: 'codex', status: 'ok', counts: { blocker: 0, major: 2, minor: 0, nit: 0 } }] })).toBe('2 серьёзных — ждут разбора');
    expect(what({ ...base, helpers: [{ id: 'codex', status: 'ok', counts: { blocker: 0, major: 0, minor: 0, nit: 0 } }] })).toBe('замечаний нет');
    expect(what({ ...base, helpers: [{ id: 'codex', status: 'ok' }] })).toBe('ответы ждут разбора');
    expect(what({ ...base, helpers: [{ id: 'codex', status: 'ok', touched: true }] })).toBe('ответы ждут разбора; модель меняла файлы — смотри внимательно');
  });
});

describe('the routes of the second opinion', { timeout: 90_000 }, () => {
  it('POST → 202 with the review, GET /api/state carries it, DELETE of nothing running → 409', async () => {
    const p = project();
    const helpers = new HelperRegistry({ log: () => undefined, broadcast: () => undefined, settingsFile: path.join(process.env.QED_HOME!, 'settings.json') });
    helpers.preflight = async () => [{ id: 'codex', ok: true }];
    const app = new App({ port: 0, runner: reviewRunner(p), watch: false, helpers, recentFile: path.join(process.env.QED_HOME!, 'recent.json'), settingsFile: path.join(process.env.QED_HOME!, 'settings.json'), log: () => undefined });
    app.root = p.root;
    app.config = loadConfig(p.root);
    const server = http.createServer(createRequestHandler(app, { staticDir: null, log: () => undefined }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    // the board's Origin is its own port (T-185): the app learns it after listen, as `startServer` tells it
    app.port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${app.port}`;
    try {
      const post = await fetch(`${base}/api/tasks/${p.id}/review`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ repo: p.root }) });
      expect(post.status).toBe(202);
      expect(((await post.json()) as ReviewRun).task).toBe(p.id);
      await expect.poll(async () => readReview(p.root, p.id)?.status, { timeout: 45_000 }).toBe('ok');
      const state = (await (await fetch(`${base}/api/state`, { headers: { Origin: base } })).json()) as { reviews?: ReviewRun[] };
      expect(state.reviews?.map((r) => [r.task, r.status])).toEqual([[p.id, 'ok']]);
      const del = await fetch(`${base}/api/tasks/${p.id}/review`, { method: 'DELETE', headers: { Origin: base } });
      expect(del.status).toBe(409);
      const bad = await fetch(`${base}/api/tasks/T-999/review`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' });
      expect(bad.status).toBe(404);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await app.shutdown();
    }
  });

  it('the notice reaches the notifier through App.onNotice', () => {
    const app = new App({ port: 0, watch: false, log: () => undefined, recentFile: path.join(process.env.QED_HOME!, 'recent2.json'), settingsFile: path.join(process.env.QED_HOME!, 'settings.json') });
    const got: PushNotice[] = [];
    const off = app.onNotice((n) => got.push(n));
    app.emit('notice', { tag: 'review-T-001', body: 'x', url: '/' });
    off();
    app.emit('notice', { tag: 'review-T-001', body: 'y', url: '/' });
    expect(got.map((n) => n.body)).toEqual(['x']);
    void app.shutdown();
  });
});

describe('the notification of the answers', () => {
  it('goes to every device not looking at its board, one per task (tag and Topic), capital first', async () => {
    const { startPushNotifier, pushTopic } = await import('../remote/notifier.js');
    const listeners = new Set<(n: PushNotice) => void>();
    const sent: Array<{ device: string; body: string; tag: string; topic?: string }> = [];
    const stop = startPushNotifier({
      app: { on: () => undefined, off: () => undefined, taskRef: (id) => id, onNotice: (l) => (listeners.add(l), () => listeners.delete(l)) },
      targets: {
        pushTargets: () => [
          { id: 'phone', sub: { endpoint: 'https://push.example/phone', keys: { p256dh: 'x', auth: 'y' } } },
          { id: 'pc', sub: { endpoint: 'https://push.example/pc', keys: { p256dh: 'x', auth: 'y' } } },
        ],
        isLooking: (id) => id === 'pc',
        dropPush: () => undefined,
      },
      push: { send: async (sub, payload, o) => (sent.push({ device: sub.endpoint.split('/').pop()!, body: payload.body, tag: payload.tag, topic: o?.topic }), 'ok' as const) },
      log: () => undefined,
    });
    for (const l of listeners) l({ tag: 'review-T-001', body: 'T-001 «…»: второе мнение — 2 серьёзных — ждут разбора', url: '/' });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([{ device: 'phone', body: 'T-001 «…»: второе мнение — 2 серьёзных — ждут разбора', tag: 'review-T-001', topic: pushTopic('review-T-001') }]);
    stop();
    expect(listeners.size).toBe(0);
  });
});

// keep the Task import used for the type of the host's cards
export type { Task };

describe('second opinion after the work (T-203)', { timeout: 90_000 }, () => {
  const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';

  it('pressed while Claude works — an order; tests, background work and a question leave it; the offer to close starts it', async () => {
    const p = project();
    const calls: string[][] = [];
    const h = host(p, reviewRunner(p, { calls }));
    let s: import('./service.js').SessionAtWork = { state: 'running' };
    h.session = () => s;
    h.live = 'sess-1';
    const svc = new ReviewService(h);
    const order = await svc.request(p.id, { after: true });
    expect(order).toMatchObject({ status: 'queued', round: 1, kind: 'code', helpers: [{ id: 'codex', status: 'waiting' }] });
    expect(readReview(p.root, p.id)?.status).toBe('queued');
    expect(calls).toEqual([]);
    expect(h.messages.some((m) => m.type === 'review' && m.review?.status === 'queued')).toBe(true);
    // pressed again, a CLI order after the button: the same order
    expect((await svc.request(p.id, { after: true })).started).toBe(order.started);
    // Claude stops for tests in the background, for a question, without a word: nothing starts
    for (const stop of [
      { state: 'background' as const, last_message: 'Запустил тесты в фоне — жду.' },
      { state: 'waiting' as const, last_ask: 'Тебе: запускаю 2 субагента или делаю сам?', last_message: 'Тебе: запускаю 2 субагента или делаю сам?' },
      { state: 'waiting' as const, last_message: 'Так, всё, мы сделали, давай проверять.' },
    ]) {
      s = stop;
      svc.onTurnEnded(p.root, p.id, stop);
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toEqual([]);
    expect(readReview(p.root, p.id)?.status).toBe('queued');
    // another project's turn: not this order
    svc.onTurnEnded(path.join(p.root, 'другой'), p.id, { state: 'waiting', last_ask: CLOSE, last_message: CLOSE });
    expect(calls).toEqual([]);
    // the work's end: the review starts as a press now, its answers go into the session
    s = { state: 'waiting', last_ask: CLOSE, last_message: `Сделал вычитание.\n\n${CLOSE}` };
    svc.onTurnEnded(p.root, p.id, s);
    svc.onTurnEnded(p.root, p.id, s); // one Stop seen twice starts one review
    await expect.poll(() => h.typed.length, { timeout: 45_000 }).toBe(1);
    expect(calls.filter((c) => c.includes('--run'))).toHaveLength(1);
    expect(h.typed[0]).toEqual({ session: 'sess-1', text: `/qed-review ${p.id}` });
    expect(readReview(p.root, p.id)?.status).toBe('ok');
  });

  it('Claude is done, asks nothing or there is no session — it starts at once; round 2 after the work is refused', async () => {
    const p = project();
    const calls: string[][] = [];
    const h = host(p, reviewRunner(p, { calls }));
    h.session = () => ({ state: 'waiting', last_ask: CLOSE });
    const svc = new ReviewService(h);
    expect((await svc.request(p.id, { after: true })).status).not.toBe('queued');
    expect(calls.filter((c) => c.includes('--run'))).toHaveLength(1);
    await expect.poll(() => svc.busy(p.root, p.id), { timeout: 45_000 }).toBe(false);
    h.session = () => null;
    expect((await svc.request(p.id, { after: true })).status).not.toBe('queued');
    await expect.poll(() => svc.busy(p.root, p.id), { timeout: 45_000 }).toBe(false);
    expect((await refusal(svc.request(p.id, { after: true, round: 2 }))).status).toBe(400);
    expect((await refusal(svc.request(p.id, { after: 'да' as never }))).status).toBe(400);
  });

  it('«Отменить» cancels it, the task leaving the work drops it, no models — refused at once or said in its state', async () => {
    const p = project();
    const calls: string[][] = [];
    const h = host(p, reviewRunner(p, { calls }));
    h.session = () => ({ state: 'running' });
    const svc = new ReviewService(h);
    await svc.request(p.id, { after: true });
    const cancelled = await svc.stop(p.id);
    expect(cancelled).toMatchObject({ status: 'stopped', reason: 'заказ отменён', helpers: [] });
    expect(calls).toEqual([]); // nothing ran: no `qed review --stop` either
    // closed or paused before Claude ended the work
    await svc.request(p.id, { after: true });
    svc.dropOrder(p.root, p.id, 'doing');
    expect(readReview(p.root, p.id)?.status).toBe('queued');
    svc.dropOrder(p.root, p.id, 'backlog');
    expect(readReview(p.root, p.id)).toMatchObject({ status: 'stopped', reason: 'задача уже не в работе' });
    // no model ready at the press: refused at once
    h.pre = [{ id: 'codex', ok: false, reason: 'Codex: лимит до 14:30' }];
    const none = await refusal(svc.request(p.id, { after: true }));
    expect(none.body).toEqual({ error: 'T-001 «Сделать сложение»: второе мнение не заказано — нет моделей, готовых к работе', details: ['Codex: лимит до 14:30'] });
    // ready at the press, gone by the work's end: the order says why, the board too
    h.pre = [{ id: 'codex', ok: true }];
    await svc.request(p.id, { after: true });
    h.pre = [{ id: 'codex', ok: false, reason: 'Codex: лимит до 14:30' }];
    svc.onTurnEnded(p.root, p.id, { state: 'waiting', last_ask: CLOSE, last_message: CLOSE });
    await expect.poll(() => readReview(p.root, p.id)?.status, { timeout: 45_000 }).toBe('failed');
    expect(readReview(p.root, p.id)?.reason).toBe('нет моделей, готовых к работе');
    expect(h.toasts).toContain('T-001 «Сделать сложение»: второе мнение не запущено — нет моделей, готовых к работе');
    expect(calls).toEqual([]);
    for (const t of h.toasts) expect(claimsDone(t)).toBe(false);
  });
});
