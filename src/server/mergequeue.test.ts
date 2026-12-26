import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commit, headHash, worktreeAdd } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import type { MergeState, SessionFile, Task } from '../shared/schema.js';
import type { RunSelfResult } from '../shared/self.js';
import { DIRTY_AGAIN_MS, DIRTY_TELL_MS, MergeQueue, RETRY_LOCK_WAIT_MS, STRAY_TELL_MS, TELL_AGAIN_MS, dirtyAgainMs, editedWords, editorAt, waitedWords, type MergeQueueHost } from './mergequeue.js';
import { Mutex, type Runner } from './runner.js';
import { rootKey } from './state.js';

const ROOT = 'C:/proj';
const OTHER = 'C:/other';

function card(id: string, merge: MergeState, updated = '2026-10-29T10:00:00Z', status: Task['status'] = 'done'): Task {
  return { id, title: `Задача ${id}`, status, merge, updated } as Task;
}

type Out = (id: string, root: string) => unknown;

/**
 * A server with projects of fake cards. `qed done T-NNN` answers `out` (default: merged); `qed merge …` answers `batch`
 * (default: all merged). Each answer moves the card as the CLI would.
 */
function harness(o: {
  cards?: Task[];
  projects?: Record<string, Task[]>;
  open?: string;
  out?: Out;
  batch?: (ids: string[], root: string) => unknown;
  live?: string | null;
  /** a live session of the task (busy or not); default — when `live` names one */
  has?: (root: string, task: string) => boolean;
  openFails?: string;
  /** the release after a merge ends when this resolves (default: at once) */
  releaseEnds?: () => Promise<void>;
  now?: () => number;
  /** the calls about the main checkout's files on disk (T-238); none — in memory */
  callsFile?: string;
  editorOf?: (root: string, edited: string) => string | null;
  branchHead?: (root: string, id: string) => string | null;
}) {
  const projects = new Map(Object.entries(o.projects ?? { [ROOT]: o.cards ?? [] }).map(([root, cards]) => [root, new Map(cards.map((t) => [t.id, t]))]));
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }> = [];
  const typed: Array<[string, string]> = [];
  const opened: Array<[string, string, string]> = [];
  const released: Array<[string, { root: string; base: string; lock?: string }, string[]]> = [];
  const toasts: string[] = [];
  const logs: string[] = [];
  const notices: string[] = [];
  const waits = { changed: 0 };
  const repoOf = (args: string[]) => args[args.indexOf('--repo') + 1];
  const rootOf = (repo: string) => [...projects.keys()].find((r) => repo === r || repo.startsWith(`${r}/`)) ?? repo;
  const runner: Runner = {
    async run(args, opts = {}): Promise<RunSelfResult> {
      calls.push({ args, env: opts.env, cwd: opts.cwd });
      const root = rootOf(repoOf(args));
      const cards = projects.get(root)!;
      if (args[0] === 'merge') {
        const ids = args.slice(1, args.indexOf('--json')).filter((a) => !a.startsWith('--'));
        const out = (o.batch?.(ids, root) ?? { ok: true, ids, merged: ids.map((id) => ({ id })), left: [], release_from: { root, base: 'abc' } }) as { ok: boolean; merged?: Array<{ id: string }> };
        if (out.ok) for (const m of out.merged ?? []) cards.set(m.id, { ...cards.get(m.id)!, merge: 'none' });
        return { code: 0, stdout: JSON.stringify(out), stderr: '' };
      }
      const id = args[1];
      const out = o.out?.(id, root) ?? { merge: { mode: 'no-ff' }, release_from: { root, base: 'abc' } };
      const m = (out as { merge?: { mode?: string; state?: MergeState } }).merge;
      const t = cards.get(id);
      if (t) cards.set(id, { ...t, merge: m?.mode === 'pending' ? (m.state ?? 'pending') : m?.mode === 'waiting' ? 'waiting' : 'none' });
      return { code: 0, stdout: JSON.stringify(out), stderr: '' };
    },
  };
  const mutex = new Mutex();
  const open = o.open ?? ROOT;
  const host: MergeQueueHost = {
    runner,
    log: (l) => void logs.push(l),
    projects: () => [...projects.keys()],
    tasks: (root) => [...(projects.get(root)?.values() ?? [])],
    task: (root, id) => projects.get(root)?.get(id) ?? null,
    taskCwd: (root, id) => `${root}/.qed/wt/${id}`,
    merging: (_root, _ids, fn) => mutex.run(fn),
    liveSession: () => o.live ?? null,
    hasSession: (root, task) => (o.has ? o.has(root, task) : !!o.live),
    type: async (session, text) => void typed.push([session, text]),
    openSession: async (root, task, prompt) => {
      if (o.openFails) throw new Error(o.openFails);
      opened.push([root, task, prompt]);
    },
    toast: (_level, message) => void toasts.push(message),
    projectRef: (root, ref) => (root === open ? ref : `другой · ${ref}`),
    release: (_root, id, from, also = []) => {
      released.push([id, from, also]);
      return o.releaseEnds ? o.releaseEnds() : Promise.resolve();
    },
    broadcastTask: () => {},
    notice: (n) => void notices.push(n.body),
    waitsChanged: () => void waits.changed++,
    ...(o.callsFile ? { callsFile: o.callsFile } : {}),
    ...(o.editorOf ? { editorOf: o.editorOf } : {}),
    ...(o.branchHead ? { branchHead: o.branchHead } : {}),
  };
  const card$ = (root: string, id: string) => projects.get(root)?.get(id);
  return { host, q: new MergeQueue(host, 60_000, o.now), calls, typed, opened, released, toasts, logs, notices, waits, card: card$ };
}

const settle = () => new Promise((r) => setImmediate(r));

describe('the server tries the waiting merges again (T-117)', () => {
  it('a poll and repeated requests wait for the first delivery to be acknowledged; a busy owner keeps its branch', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-delivery-'));
    const id = 'T-001';
    const dir = path.join(root, '.qed', 'sessions', 'close');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), '{}');
    const h = harness({ projects: { [root]: [card(id, 'waiting')] }, live: 'old' });
    const events: string[] = [];
    let received = false;
    let sent = false;
    let continueDelivery!: () => void;
    const gate = new Promise<void>((r) => { continueDelivery = r; });
    h.host.type = async () => { received = true; await gate; };
    h.host.liveSessions = () => ['old', 'other'];
    h.host.runner.run = async (args) => {
      const op = args[0] !== 'close-request' ? args[0] : args.includes('--poll') ? 'poll' : args.includes('--sent') ? 'sent' : 'press';
      events.push(op);
      if (op === 'sent') sent = true;
      if (op === 'poll') expect(args).toContain('old,other');
      const data = op === 'poll' && !sent ? { action: 'session', token: 'once', message: 'закрытие' } : { action: 'idle', message: 'закрытие идёт' };
      return { code: 0, stderr: '', stdout: JSON.stringify(data) };
    };
    try {
      const first = h.q.requestClose(root, id);
      await vi.waitFor(() => expect(received).toBe(true));
      const tick = h.q.tick();
      const again = h.q.requestClose(root, id);
      await settle();
      expect(events).toEqual(['press', 'poll']);
      continueDelivery();
      await Promise.all([first, tick, again]);
      expect(events).toEqual(['press', 'poll', 'sent', 'poll', 'press', 'poll']);
      expect(h.opened).toEqual([]);
    } finally {
      continueDelivery();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('one waiting branch: `qed done` alone, without waiting for the lock and without joining; merged → the release', async () => {
    const h = harness({ cards: [card('T-001', 'waiting'), card('T-002', 'conflict'), card('T-004', 'none'), card('T-005', 'waiting', undefined, 'doing')] });
    await h.q.tick();
    expect(h.calls.map((c) => c.args)).toEqual([['done', 'T-001', '--defer-release', '--keep-lock', '--json', '--repo', `${ROOT}/.qed/wt/T-001`]]);
    expect(h.calls[0].env).toEqual({ QED_MERGE_LOCK_WAIT_MS: String(RETRY_LOCK_WAIT_MS), QED_MERGE_JOIN: '0' });
    expect(h.released).toEqual([['T-001', { root: ROOT, base: 'abc' }, []]]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: ветка влита — дождалась очереди']);
    // merged: the next pass has nothing to do
    await h.q.tick();
    expect(h.calls).toHaveLength(1);
  });

  it('still waiting: nothing handed on, the next pass tries again', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], out: () => ({ merge: { mode: 'pending', reason: 'dirty', state: 'waiting' }, release_from: null }) });
    await h.q.tick();
    await h.q.tick();
    expect(h.calls).toHaveLength(2);
    expect(h.released).toEqual([]);
    expect(h.typed).toEqual([]);
    expect(h.opened).toEqual([]);
  });

  it('a conflict after the retry goes to the task\'s live session as /qed-done', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], live: 's-1', out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }) });
    await h.q.tick();
    await settle();
    expect(h.typed).toEqual([['s-1', '/qed-done T-001']]);
    expect(h.opened).toEqual([]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: конфликт с основной веткой — разбирает сессия задачи']);
    expect(h.card(ROOT, 'T-001')?.merge).toBe('conflict');
  });

  it('checks failed after a closing the board ran, no live session: a session of the task opens with /qed-done', async () => {
    const h = harness({ cards: [card('T-001', 'failed')] });
    h.q.settled(ROOT, 'T-001', { merge: { mode: 'pending', reason: 'checks', state: 'failed' }, release_from: null });
    await settle();
    expect(h.opened).toEqual([[ROOT, 'T-001', '/qed-done T-001']]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: слияние не прошло проверку — разбирает сессия задачи']);
  });

  it('the session cannot be opened: a toast that names «Влить ветку» and a line of the server\'s journal (T-161)', async () => {
    const h = harness({ cards: [card('T-001', 'failed')], openFails: 'Claude Code не запустился' });
    h.q.settled(ROOT, 'T-001', { merge: { mode: 'pending', reason: 'checks', state: 'failed' }, release_from: null });
    await settle();
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: слияние не прошло проверку — сессию задачи открыть не удалось: Claude Code не запустился (повторить слияние — «Влить ветку» в разделе задачи)']);
    expect(h.logs).toEqual([`слияние T-001 (${rootKey(ROOT)}): слияние не прошло проверку — сессии не передано: Claude Code не запустился`]);
  });
});

describe('the waiting branches go as one batch (T-161)', () => {
  const three = () => [card('T-003', 'waiting', '2026-10-29T12:00:00Z'), card('T-001', 'waiting', '2026-10-29T10:00:00Z'), card('T-002', 'waiting', '2026-10-29T11:00:00Z')];

  it('three waiting: one `qed merge`, oldest first, no merge one by one; one release for the batch', async () => {
    const h = harness({ cards: three() });
    await h.q.tick();
    expect(h.calls.map((c) => c.args)).toEqual([['merge', 'T-001', 'T-002', 'T-003', '--keep-lock', '--json', '--repo', ROOT]]);
    expect(h.calls[0].env).toEqual({ QED_MERGE_LOCK_WAIT_MS: String(RETRY_LOCK_WAIT_MS) });
    expect(h.released).toEqual([['T-001', { root: ROOT, base: 'abc' }, ['T-002', 'T-003']]]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001», T-002 «Задача T-002», T-003 «Задача T-003»: ветки влиты пачкой — дождались очереди']);
    await h.q.tick();
    expect(h.calls).toHaveLength(1);
  });

  it('the batch fails its check: one by one, oldest first — only the guilty one gets «не прошло проверку» and goes to its session', async () => {
    const h = harness({
      cards: three(),
      batch: (ids) => ({ ok: false, reason: 'checks', message: 'проверка «npm test» не прошла (код выхода 1)', ids, merged: [], left: [], release_from: null }),
      out: (id) =>
        id === 'T-002'
          ? { merge: { mode: 'pending', reason: 'checks', state: 'failed' }, release_from: null }
          : { merge: { mode: 'no-ff' }, release_from: { root: ROOT, base: id } },
    });
    await h.q.tick();
    await settle();
    expect(h.calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['merge', 'T-001'],
      ['done', 'T-001'],
      ['done', 'T-002'],
      ['done', 'T-003'],
    ]);
    expect(h.card(ROOT, 'T-001')?.merge).toBe('none');
    expect(h.card(ROOT, 'T-002')?.merge).toBe('failed');
    expect(h.card(ROOT, 'T-003')?.merge).toBe('none');
    expect(h.opened).toEqual([[ROOT, 'T-002', '/qed-done T-002']]);
    expect(h.released.map(([id]) => id)).toEqual(['T-001', 'T-003']);
    expect(h.logs).toContain(`слияние пачкой (${rootKey(ROOT)}): проверка не прошла — проверка «npm test» не прошла (код выхода 1); ветки — по одной`);
  });

  it('a branch left out of the batch (a conflict between them) goes alone after it', async () => {
    const h = harness({
      cards: three(),
      batch: (ids) => ({ ok: true, ids: ['T-001', 'T-003'], merged: [{ id: 'T-001' }, { id: 'T-003' }], left: [{ id: 'T-002', reason: 'conflict', message: 'конфликт: c.txt' }], release_from: { root: ROOT, base: 'abc' } }),
      out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }),
    });
    await h.q.tick();
    await settle();
    expect(h.calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['merge', 'T-001'],
      ['done', 'T-002'],
    ]);
    expect(h.released).toEqual([['T-001', { root: ROOT, base: 'abc' }, ['T-003']]]);
    expect(h.opened).toEqual([[ROOT, 'T-002', '/qed-done T-002']]);
  });

  it('the main checkout taken (busy) or its changes in the way: everything waits for the next pass', async () => {
    for (const reason of ['busy', 'dirty']) {
      const h = harness({ cards: three(), batch: (ids) => ({ ok: false, reason, message: 'основную папку сейчас меняет другая команда QED', ids: [], merged: [], left: [], release_from: null }) });
      await h.q.tick();
      expect(h.calls.map((c) => c.args[0])).toEqual(['merge']);
    }
  });

  it('`qed merge` that does not answer as it should: the old way, one by one', async () => {
    const h = harness({ cards: three().slice(0, 2) });
    const run = h.q['host'].runner.run.bind(h.q['host'].runner);
    h.q['host'].runner.run = async (args, opts) => (args[0] === 'merge' ? { code: 2, stdout: '', stderr: 'неизвестная команда' } : run(args, opts));
    await h.q.tick();
    expect(h.calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['done', 'T-001'],
      ['done', 'T-003'],
    ]);
  });
});

describe('the queue goes over every project the server knows (T-161)', () => {
  it('a project not open on the board: its waiting branch merges there, its toast names the project, its session opens there', async () => {
    const h = harness({
      projects: { [ROOT]: [card('T-001', 'none')], [OTHER]: [card('T-007', 'waiting')] },
      out: (_id, root) => (root === OTHER ? { merge: { mode: 'no-ff' }, release_from: { root: OTHER, base: 'def' } } : null),
    });
    await h.q.tick();
    expect(h.calls.map((c) => c.args)).toEqual([['done', 'T-007', '--defer-release', '--keep-lock', '--json', '--repo', `${OTHER}/.qed/wt/T-007`]]);
    expect(h.calls[0].cwd).toBe(`${OTHER}/.qed/wt/T-007`);
    expect(h.released).toEqual([['T-007', { root: OTHER, base: 'def' }, []]]);
    expect(h.toasts).toEqual(['другой · T-007 «Задача T-007»: ветка влита — дождалась очереди']);
    expect(h.card(OTHER, 'T-007')?.merge).toBe('none');
  });

  it('a conflict in a project not open: the session of the task opens in that project', async () => {
    const h = harness({ projects: { [ROOT]: [], [OTHER]: [card('T-007', 'waiting')] }, out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }) });
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([[OTHER, 'T-007', '/qed-done T-007']]);
    expect(h.toasts).toEqual(['другой · T-007 «Задача T-007»: конфликт с основной веткой — разбирает сессия задачи']);
  });

  it('a project that fails does not stop the others', async () => {
    const h = harness({ projects: { [ROOT]: [card('T-001', 'waiting')], [OTHER]: [card('T-007', 'waiting')] } });
    const tasks = h.q['host'].tasks;
    h.q['host'].tasks = (root) => {
      if (root === ROOT) throw new Error('карточка не читается');
      return tasks(root);
    };
    await h.q.tick();
    expect(h.calls.map((c) => c.args[1])).toEqual(['T-007']);
    expect(h.logs).toEqual([`очередь слияний (${rootKey(ROOT)}): карточка не читается`]);
  });
});

describe('kick: a pass now, not half a minute later (T-161)', () => {
  it('not started — still; started — a pass now, and one more after the one going', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], out: () => ({ merge: { mode: 'pending', reason: 'busy', state: 'waiting' }, release_from: null }) });
    h.q.kick();
    await settle();
    expect(h.calls).toHaveLength(0);
    h.q.start();
    try {
      h.q.kick(); // a pass now
      h.q.kick(); // while it goes: one more after it…
      h.q.kick(); // …not two
      await h.q.tick();
      await vi.waitFor(() => expect(h.calls).toHaveLength(2));
      for (let i = 0; i < 5; i++) await settle();
      expect(h.calls).toHaveLength(2);
    } finally {
      h.q.stop();
    }
  });
});

describe('T-162: the merge lock goes to the release, the queue waits for it', () => {
  it('`qed done` and `qed merge` of the queue keep the lock; the key of the lock goes to the release', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], out: (_id, root) => ({ merge: { mode: 'no-ff' }, release_from: { root, base: 'abc', lock: 'k1' } }) });
    await h.q.tick();
    expect(h.calls[0].args).toContain('--keep-lock');
    expect(h.released).toEqual([['T-001', { root: ROOT, base: 'abc', lock: 'k1' }, []]]);
    const b = harness({
      cards: [card('T-001', 'waiting'), card('T-002', 'waiting')],
      batch: (ids, root) => ({ ok: true, ids, merged: ids.map((id) => ({ id })), left: [], release_from: { root, base: 'b', lock: 'k2' } }),
    });
    await b.q.tick();
    expect(b.calls[0].args).toEqual(['merge', 'T-001', 'T-002', '--keep-lock', '--json', '--repo', ROOT]);
    expect(b.released).toEqual([['T-001', { root: ROOT, base: 'b', lock: 'k2' }, ['T-002']]]);
  });

  it("the project's next branch waits for the release of its last merge; other projects go on", async () => {
    let end!: () => void;
    const ends = new Promise<void>((r) => (end = r));
    const h = harness({
      projects: { [ROOT]: [card('T-001', 'waiting'), card('T-002', 'none', '2026-10-29T11:00:00Z', 'doing')], [OTHER]: [card('T-007', 'none', undefined, 'doing')] },
      releaseEnds: () => ends,
    });
    await h.q.tick();
    expect(h.calls.map((c) => c.args[1])).toEqual(['T-001']);
    // meanwhile two more branches went to wait: one in this project, one in another
    Object.assign(h.card(ROOT, 'T-002')!, { status: 'done', merge: 'waiting' });
    Object.assign(h.card(OTHER, 'T-007')!, { status: 'done', merge: 'waiting' });
    await h.q.tick();
    expect(h.calls.map((c) => c.args[1])).toEqual(['T-001', 'T-007']);
    end();
    await h.q.released(ROOT);
    await h.q.released(OTHER);
    await h.q.tick();
    expect(h.calls.map((c) => c.args[1])).toEqual(['T-001', 'T-007', 'T-002']);
  });
});

describe("T-162: a conflict or failed checks of a closing the server did not run reach the task's session", () => {
  it('turned failed between passes, no session of the task: handed on one pass later, once', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], out: () => ({ merge: { mode: 'pending', reason: 'dirty', state: 'waiting' }, release_from: null }) });
    await h.q.tick(); // seen waiting (and still waiting after the retry)
    // the session's own background `qed done` failed the checks, its session is gone
    h.card(ROOT, 'T-001')!.merge = 'failed';
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([]);
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([[ROOT, 'T-001', '/qed-done T-001']]);
    expect(h.logs).toContain(`слияние T-001 (${rootKey(ROOT)}): слияние не прошло проверку без живой сессии задачи — передаю её новой`);
    await h.q.tick();
    await h.q.tick();
    await settle();
    expect(h.opened).toHaveLength(1);
  });

  it('a live session of the task (the one that ran the closing) reads its result itself: nothing handed on', async () => {
    const h = harness({ cards: [card('T-001', 'none', undefined, 'doing')], has: () => true });
    await h.q.tick();
    Object.assign(h.card(ROOT, 'T-001')!, { status: 'done', merge: 'conflict' });
    await h.q.tick();
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([]);
    expect(h.typed).toEqual([]);
  });

  it("the server's own hand-over is not repeated; a card already failed on start with no prior record is handed on one pass later, once (T-292)", async () => {
    const h = harness({ cards: [card('T-001', 'failed'), card('T-002', 'waiting')], out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }) });
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([[ROOT, 'T-002', '/qed-done T-002']]);
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([
      [ROOT, 'T-002', '/qed-done T-002'],
      [ROOT, 'T-001', '/qed-done T-001'],
    ]);
    await h.q.tick();
    await h.q.tick();
    await settle();
    expect(h.opened).toHaveLength(2);
  });
});

describe('T-162: broken packages of the main checkout', () => {
  const words = 'пакеты основной папки не сходятся с package-lock.json (нет a) — это не ошибка задачи: нужен npm ci в C:/proj';
  const deps = { merge: { mode: 'pending', reason: 'deps', state: 'waiting', message: words }, release_from: null };

  it('told once while they stay broken, again after a merge went and they broke anew', async () => {
    let broken = true;
    const h = harness({ cards: [card('T-001', 'waiting')], out: () => (broken ? deps : { merge: { mode: 'no-ff' }, release_from: null }) });
    await h.q.tick();
    await h.q.tick();
    expect(h.toasts).toEqual([`T-001 «Задача T-001»: ветка ждёт очереди — ${words}`]);
    broken = false;
    await h.q.tick();
    expect(h.toasts).toEqual([`T-001 «Задача T-001»: ветка ждёт очереди — ${words}`, 'T-001 «Задача T-001»: ветка влита — дождалась очереди']);
    broken = true;
    h.card(ROOT, 'T-001')!.merge = 'waiting';
    await h.q.tick();
    expect(h.toasts).toHaveLength(3);
  });

  it('a batch stopped by them: everything waits, nothing goes one by one', async () => {
    const h = harness({
      cards: [card('T-001', 'waiting'), card('T-002', 'waiting')],
      batch: () => ({ ok: false, reason: 'deps', message: 'пакеты основной папки не сходятся с package-lock.json (нет a)', ids: ['T-001', 'T-002'], left: [] }),
    });
    await h.q.tick();
    expect(h.calls.map((c) => c.args[0])).toEqual(['merge']);
    expect(h.toasts).toEqual(['T-001 «Задача T-001», T-002 «Задача T-002»: ветки ждут очереди — пакеты основной папки не сходятся с package-lock.json (нет a)']);
  });
});

describe('T-185: the checks of config.yaml wait for «Разрешить»', () => {
  const words = 'команды проекта из .qed/config.yaml не разрешены на этом ПК: проверка слияния «npm test» → разреши их на доске';
  const trust = { merge: { mode: 'pending', reason: 'trust', state: 'waiting', message: words }, release_from: null };

  it('told once; the queue knows the project waits until a merge goes', async () => {
    let allowed = false;
    const h = harness({ cards: [card('T-001', 'waiting')], out: () => (allowed ? { merge: { mode: 'no-ff' }, release_from: null } : trust) });
    await h.q.tick();
    await h.q.tick();
    expect(h.toasts).toEqual([`T-001 «Задача T-001»: ветка ждёт очереди — ${words}`]);
    expect(h.q.trustWaits(ROOT)).toBe(true);
    allowed = true;
    await h.q.tick();
    expect(h.q.trustWaits(ROOT)).toBe(false);
  });

  it('a batch stopped by them: everything waits, nothing goes one by one', async () => {
    const h = harness({
      cards: [card('T-001', 'waiting'), card('T-002', 'waiting')],
      batch: () => ({ ok: false, reason: 'trust', message: words, ids: ['T-001', 'T-002'], left: [] }),
    });
    await h.q.tick();
    expect(h.calls.map((c) => c.args[0])).toEqual(['merge']);
    expect(h.q.trustWaits(ROOT)).toBe(true);
  });
});

describe('T-193: why a branch waits — on the card, told once, never a line each pass', () => {
  const words = 'команды проекта из .qed/config.yaml не разрешены на этом ПК: проверка слияния «npm test» → разреши их на доске';

  it("04–05.11: a reason the server does not know — every card says the command's words, one toast and one notice name them all", async () => {
    const h = harness({
      cards: [card('T-186', 'waiting'), card('T-189', 'waiting', '2026-10-29T11:00:00Z')],
      batch: (ids) => ({ ok: false, reason: 'brand-new', message: `${words}\nвторая строка`, ids, left: [] }),
      out: () => ({ merge: { mode: 'pending', reason: 'brand-new', state: 'waiting', message: words }, release_from: null }),
    });
    for (let i = 0; i < 5; i++) await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([
      { task: 'T-186', reason: 'brand-new', message: words },
      { task: 'T-189', reason: 'brand-new', message: words },
    ]);
    const told = `T-186 «Задача T-186», T-189 «Задача T-189»: ветки ждут очереди — ${words}`;
    expect(h.toasts).toEqual([told]);
    expect(h.notices).toEqual([told]);
    // five passes: the batch line once, the reason once — not 446 equal lines
    expect(h.logs).toEqual([`слияние пачкой (${rootKey(ROOT)}): не влилась — ${words}; ветки — по одной`, `слияния (${rootKey(ROOT)}) ждут: ${words} — T-186, T-189`]);
    expect(h.calls.filter((c) => c.args[0] === 'merge')).toHaveLength(5);
  });

  it('merged at last: the reason leaves the card; it comes back — told again', async () => {
    let held = true;
    const h = harness({
      cards: [card('T-001', 'waiting')],
      out: () => (held ? { merge: { mode: 'pending', reason: 'brand-new', state: 'waiting', message: words }, release_from: null } : { merge: { mode: 'no-ff' }, release_from: null }),
    });
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toHaveLength(1);
    const changed = h.waits.changed;
    held = false;
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([]);
    expect(h.waits.changed).toBeGreaterThan(changed);
    held = true;
    h.card(ROOT, 'T-001')!.merge = 'waiting';
    await h.q.tick();
    expect(h.toasts.filter((t) => t.includes(words))).toHaveLength(2);
  });

  it('no words at all: «команда слияния не сказала почему»; the same reason in other words — on the card at once, told again only 10 min later', async () => {
    let message: string | undefined;
    let now = 0;
    const h = harness({ cards: [card('T-001', 'waiting')], now: () => now, out: () => ({ merge: { mode: 'pending', reason: 'brand-new', state: 'waiting', message }, release_from: null }) });
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-001', reason: 'brand-new', message: 'команда слияния не сказала почему' }]);
    message = 'другие слова (12:00:01)';
    await h.q.tick();
    message = 'другие слова (12:00:31)';
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-001', reason: 'brand-new', message: 'другие слова (12:00:31)' }]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: ветка ждёт очереди — команда слияния не сказала почему']);
    now += TELL_AGAIN_MS;
    message = 'другие слова (12:10:31)';
    await h.q.tick();
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: ветка ждёт очереди — команда слияния не сказала почему', 'T-001 «Задача T-001»: ветка ждёт очереди — другие слова (12:10:31)']);
  });

  it('the main checkout busy for a moment keeps what the card said; joining the batch clears it; nothing told for either', async () => {
    let reason = 'brand-new';
    const h = harness({
      cards: [card('T-001', 'waiting')],
      out: () => ({ merge: { mode: 'pending', reason, state: 'waiting', message: reason === 'brand-new' ? words : 'основную папку сейчас меняет другая команда QED' }, release_from: null }),
    });
    await h.q.tick();
    reason = 'busy';
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-001', reason: 'brand-new', message: words }]);
    reason = 'queued';
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([]);
    expect(h.toasts).toHaveLength(1);
  });

  it('uncommitted changes of the main checkout in the way: the card names the files, nobody is called', async () => {
    const h = harness({
      cards: [card('T-001', 'waiting')],
      out: () => ({ merge: { mode: 'pending', reason: 'dirty', state: 'waiting', message: 'error: Your local changes would be overwritten', files: ['a.ts', 'b.ts'] }, release_from: null }),
    });
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-001', reason: 'dirty', message: 'в основной папке не закоммичены правки в тех же файлах: a.ts, b.ts' }]);
    expect(h.toasts).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('T-204: held by them 10 minutes — one call with the files, when they were changed last and «Тебе: …»; not again while the same', async () => {
    let now = Date.parse('2026-11-07T04:29:00Z');
    const edited = '2026-10-26T11:02:00Z';
    let files = ['.qed/tasks/T-002.md'];
    const h = harness({
      cards: [card('T-004', 'waiting')],
      now: () => now,
      out: () => ({ merge: { mode: 'pending', reason: 'dirty', state: 'waiting', message: 'в основной папке не закоммичены: …', files, edited }, release_from: null }),
    });
    await h.q.tick();
    now += DIRTY_TELL_MS - 60_000;
    await h.q.tick();
    expect(h.toasts).toEqual([]);
    now += 60_000;
    await h.q.tick();
    const when = editedWords(edited);
    expect(when).toMatch(/^26\.10 \d\d:02$/);
    const text = `T-004 «Задача T-004»: ветка ждёт очереди 10 мин — в основной папке не закоммичены правки в тех же файлах: .qed/tasks/T-002.md (последняя правка ${when}). Тебе: закоммить эти правки в основной папке или верни файлы как в git — ветка вольётся сама`;
    expect(h.toasts).toEqual([text]);
    expect(h.notices).toEqual([text]);
    now += 30_000;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    // other files in the way: the card says so at once; a call for the same reason — no sooner than 10 minutes after the last (T-193)
    files = ['src/a.ts'];
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-004', reason: 'dirty', message: 'в основной папке не закоммичены правки в тех же файлах: src/a.ts' }]);
    expect(h.toasts).toHaveLength(1);
    now += TELL_AGAIN_MS;
    files = ['src/b.ts'];
    await h.q.tick();
    expect(h.toasts).toHaveLength(2);
    expect(h.toasts[1]).toMatch(/^T-004 «Задача T-004»: ветка ждёт очереди 21 мин — в основной папке не закоммичены правки в тех же файлах: src\/b\.ts/);
  });

  it('T-204: the wait for uncommitted changes counts from its start — another reason in between starts it again', async () => {
    let now = 0;
    let reason = 'dirty';
    const h = harness({
      cards: [card('T-001', 'waiting')],
      now: () => now,
      out: () => ({ merge: { mode: 'pending', reason, state: 'waiting', message: 'в основной папке не закоммичены: a.ts', files: ['a.ts'] }, release_from: null }),
    });
    await h.q.tick();
    now += DIRTY_TELL_MS / 2;
    reason = 'deps';
    await h.q.tick();
    reason = 'dirty';
    await h.q.tick();
    now += DIRTY_TELL_MS / 2 + 1_000;
    await h.q.tick();
    expect(h.toasts.filter((t) => t.includes('Тебе: закоммить'))).toEqual([]);
    now += DIRTY_TELL_MS;
    await h.q.tick();
    expect(h.toasts.filter((t) => t.includes('Тебе: закоммить'))).toHaveLength(1);
  });

  it('the retry itself fails: the card says its first line, the journal has it once', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')] });
    h.q['host'].runner.run = async () => ({ code: 2, stdout: '', stderr: 'git не найден в PATH' });
    for (let i = 0; i < 3; i++) await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([{ task: 'T-001', reason: 'exit', message: 'git не найден в PATH' }]);
    expect(h.logs.filter((l) => l.includes('повтор не прошёл'))).toEqual([`слияние T-001 (${rootKey(ROOT)}): повтор не прошёл — git не найден в PATH`]);
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: ветка ждёт очереди — git не найден в PATH']);
  });

  it('a conflict after the wait: the reason leaves the card — its own state says it now', async () => {
    let state: 'waiting' | 'conflict' = 'waiting';
    const h = harness({
      cards: [card('T-001', 'waiting')],
      has: () => true,
      out: () => ({ merge: { mode: 'pending', reason: state === 'waiting' ? 'brand-new' : 'conflict', state, message: words }, release_from: null }),
    });
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toHaveLength(1);
    state = 'conflict';
    await h.q.tick();
    expect(h.q.waitsOf(ROOT)).toEqual([]);
  });

  it('a project that keeps failing: its line once, again after it recovered and failed anew', async () => {
    const h = harness({ projects: { [ROOT]: [card('T-001', 'none')] } });
    let broken = true;
    const tasks = h.q['host'].tasks;
    h.q['host'].tasks = (root) => {
      if (broken) throw new Error('карточка не читается');
      return tasks(root);
    };
    await h.q.tick();
    await h.q.tick();
    broken = false;
    await h.q.tick();
    broken = true;
    await h.q.tick();
    expect(h.logs).toEqual([`очередь слияний (${rootKey(ROOT)}): карточка не читается`, `очередь слияний (${rootKey(ROOT)}): карточка не читается`]);
  });

  it('the batch waits for «Разрешить»: both cards say it, the board asks, one toast for both', async () => {
    const h = harness({
      cards: [card('T-001', 'waiting'), card('T-002', 'waiting')],
      batch: (ids) => ({ ok: false, reason: 'trust', message: words, ids, left: [] }),
    });
    await h.q.tick();
    await h.q.tick();
    expect(h.q.waitsOf(ROOT).map((w) => [w.task, w.reason])).toEqual([
      ['T-001', 'trust'],
      ['T-002', 'trust'],
    ]);
    expect(h.q.trustWaits(ROOT)).toBe(true);
    expect(h.toasts).toEqual([`T-001 «Задача T-001», T-002 «Задача T-002»: ветки ждут очереди — ${words}`]);
  });
});

describe('T-238: a branch never stays out of main in silence', () => {
  it('the retry leaves the card «не влита» (git refused): a line of the journal, a toast and a notice — once', async () => {
    const h = harness({
      cards: [card('T-001', 'waiting')],
      out: () => ({ merge: { mode: 'pending', reason: 'git', state: 'pending', message: 'error: Your local changes would be overwritten by merge' }, release_from: null }),
    });
    await h.q.tick();
    await settle();
    const text = 'T-001 «Задача T-001»: ветка не влита — error: Your local changes would be overwritten by merge. Тебе: «Влить ветку» на карточке; не вливается — открой сессию задачи';
    expect(h.toasts).toEqual([text]);
    expect(h.notices).toEqual([text]);
    expect(h.logs).toContain(`слияние T-001 (${rootKey(ROOT)}): ветка не влита и в очереди больше не ждёт — error: Your local changes would be overwritten by merge`);
    expect(h.card(ROOT, 'T-001')?.merge).toBe('pending');
    // later passes: the card is out of the queue, nothing is said again
    await h.q.tick();
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
  });

  it('a conflict after the retry goes to the session and is not told as «не влита»', async () => {
    const h = harness({ cards: [card('T-001', 'waiting')], live: 's-1', out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }) });
    await h.q.tick();
    await settle();
    expect(h.typed).toEqual([['s-1', '/qed-done T-001']]);
    expect(h.toasts.some((t) => t.includes('ветка не влита'))).toBe(false);
  });

  it('a card turned «не влита» by a closing of a session that is gone: told once, not each pass', async () => {
    const h = harness({ cards: [card('T-001', 'none')] });
    await h.q.tick();
    expect(h.toasts).toEqual([]);
    // the session's own `qed done` in the background: git refused
    const t = h.card(ROOT, 'T-001')!;
    h.q['host'].tasks = () => [{ ...t, merge: 'pending' }];
    h.q['host'].task = () => ({ ...t, merge: 'pending' });
    await h.q.tick();
    await h.q.tick();
    expect(h.toasts).toEqual(['T-001 «Задача T-001»: ветка не влита. Тебе: «Влить ветку» на карточке; не вливается — открой сессию задачи']);
  });
});

describe("T-238: the call about the main checkout's files lives on disk and comes again later and later", () => {
  const dirtyOut = (files: string[]) => () => ({
    merge: { mode: 'pending', reason: 'dirty', state: 'waiting', message: 'в основной папке не закоммичены: …', files, edited: '2026-11-12T09:00:00Z' },
    release_from: null,
  });
  const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-calls-')), 'merge-calls.json');

  it('pauses: 30 min, 1 h, 2 h … no rarer than a day', () => {
    expect([1, 2, 3, 4].map(dirtyAgainMs)).toEqual([DIRTY_AGAIN_MS, 2 * DIRTY_AGAIN_MS, 4 * DIRTY_AGAIN_MS, 8 * DIRTY_AGAIN_MS]);
    expect(dirtyAgainMs(20)).toBe(24 * 3600_000);
    expect([waitedWords(10 * 60_000), waitedWords(5 * 3600_000), waitedWords(7 * 24 * 3600_000)]).toEqual(['10 мин', '5 ч', '7 дн.']);
  });

  it('a restart keeps since when the branch waits and when it was called: no call at once, the next after its pause', async () => {
    let now = Date.parse('2026-11-12T10:00:00Z');
    const callsFile = tmpFile();
    const mk = () => harness({ cards: [card('T-046', 'waiting')], now: () => now, callsFile, out: dirtyOut(['.claude/skills/why/causes.md']) });
    let h = mk();
    await h.q.tick();
    now += DIRTY_TELL_MS;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).dirty[`${rootKey(ROOT)}|T-046`]).toMatchObject({ since: now - DIRTY_TELL_MS, told: now, count: 1 });
    // the server restarts: a new queue reads the file — no call right away
    now += 60_000;
    h = mk();
    await h.q.tick();
    expect(h.toasts).toEqual([]);
    // the next call after 30 min, then after an hour more — not each pass, not once per life of the server
    now += DIRTY_AGAIN_MS - 60_000;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toMatch(/^T-046 «Задача T-046»: ветка ждёт очереди 40 мин — /);
    now += DIRTY_AGAIN_MS;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    now += DIRTY_AGAIN_MS;
    await h.q.tick();
    expect(h.toasts).toHaveLength(2);
    expect(h.toasts[1]).toMatch(/ждёт очереди 100 мин — /);
  });

  it('the branch merged: its call leaves the file', async () => {
    let now = 0;
    let dirty = true;
    const callsFile = tmpFile();
    const h = harness({
      cards: [card('T-001', 'waiting')],
      now: () => now,
      callsFile,
      out: () => (dirty ? dirtyOut(['a.ts'])() : { merge: { mode: 'no-ff' }, release_from: { root: ROOT, base: 'abc' } }),
    });
    await h.q.tick();
    expect(Object.keys(JSON.parse(fs.readFileSync(callsFile, 'utf8')).dirty)).toEqual([`${rootKey(ROOT)}|T-001`]);
    dirty = false;
    now += 1_000;
    await h.q.tick();
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).dirty).toEqual({});
  });

  it('the call says who worked in the main checkout at the last change', async () => {
    let now = Date.parse('2026-11-12T10:00:00Z');
    const h = harness({ cards: [card('T-046', 'waiting')], now: () => now, out: dirtyOut(['a.ts']), editorOf: () => 'чат «Причины ошибок»' });
    await h.q.tick();
    now += DIRTY_TELL_MS;
    await h.q.tick();
    expect(h.toasts[0]).toBe(
      `T-046 «Задача T-046»: ветка ждёт очереди 10 мин — в основной папке не закоммичены правки в тех же файлах: a.ts (последняя правка ${editedWords('2026-11-12T09:00:00Z')}, в это время работал чат «Причины ошибок»). Тебе: закоммить эти правки в основной папке или верни файлы как в git — ветка вольётся сама`,
    );
  });

  it('editorAt: the session going at the change, the latest started; none — null', () => {
    const s = (id: string, task: string | null, started: string, updated: string, ended?: string): SessionFile =>
      ({ session_id: id, task, state: ended ? 'ended' : 'running', started, updated, ...(ended ? { ended } : {}), cwd: ROOT }) as SessionFile;
    const sessions = [
      s('a', null, '2026-11-09T08:00:00Z', '2026-11-09T12:00:00Z', '2026-11-09T12:00:00Z'),
      s('b', null, '2026-11-09T10:00:00Z', '2026-11-09T11:00:00Z'),
      s('c', 'T-002', '2026-11-10T08:00:00Z', '2026-11-10T09:00:00Z'),
    ];
    const name = (x: SessionFile) => x.session_id;
    expect(editorAt(sessions, '2026-11-09T10:30:00Z', name)).toBe('b');
    expect(editorAt(sessions, '2026-11-09T11:30:00Z', name)).toBe('a');
    expect(editorAt(sessions, '2026-11-10T08:30:00Z', name)).toBe('c');
    expect(editorAt(sessions, '2026-11-11T08:30:00Z', name)).toBeNull();
    expect(editorAt(sessions, 'не время', name)).toBeNull();
  });
});

describe('T-292: stray unmerged branches persist across restarts and busy/none retry races stay quiet', () => {
  const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stray-')), 'merge-calls.json');

  it('done:failed without a session is handed over once per (HEAD + merge) state, survives restarts, and calls the owner with a growing pause if no progress', async () => {
    let now = Date.parse('2026-11-27T05:00:00Z');
    let head = 'aaaa1111';
    let live = false;
    let mergeState: MergeState = 'failed';
    const callsFile = tmpFile();
    const mk = () =>
      harness({
        cards: [card('T-252', mergeState)],
        now: () => now,
        callsFile,
        has: () => live,
        branchHead: () => head,
      });

    // Server #1: pre-existing done:failed card with no disk record -> confirmed on 2nd pass and handed over once
    let h = mk();
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([]);
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([[ROOT, 'T-252', '/qed-done T-252']]);
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).stray[`${rootKey(ROOT)}|T-252`]).toEqual({
      state: 'failed:aaaa1111',
      since: now,
      handed: true,
    });

    // Server #2 (restart after session exited without changing HEAD or merge): must NOT open another session
    now += 60_000;
    h = mk();
    await h.q.tick();
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([]);
    expect(h.toasts).toEqual([]);
    expect(h.notices).toEqual([]);

    // After STRAY_TELL_MS (10 min total): calls the owner (toast + push notice + log)
    now += STRAY_TELL_MS - 60_000;
    await h.q.tick();
    expect(h.opened).toEqual([]);
    expect(h.toasts).toEqual([
      'T-252 «Задача T-252»: слияние не прошло проверку уже 10 мин, сессия вышла без сдвигов. Тебе: открой сессию задачи и разбери ветку или нажми «Влить ветку»',
    ]);
    expect(h.notices).toEqual(h.toasts);
    expect(h.toasts.join('\n')).not.toMatch(/готово|сделано|заверш/i);
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).stray[`${rootKey(ROOT)}|T-252`]).toMatchObject({
      state: 'failed:aaaa1111',
      handed: true,
      told: now,
      count: 1,
    });

    // Server #3 (another restart 5 min later): respects persisted pause — no immediate repeat call
    now += 5 * 60_000;
    h = mk();
    await h.q.tick();
    expect(h.toasts).toEqual([]);

    // Growing pauses: 30 min (count 2), then 1 h (count 3)
    now += DIRTY_AGAIN_MS - 5 * 60_000;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toContain('уже 40 мин');

    now += DIRTY_AGAIN_MS;
    await h.q.tick();
    expect(h.toasts).toHaveLength(1); // still waiting 1 h total after 2nd call
    now += DIRTY_AGAIN_MS;
    await h.q.tick();
    expect(h.toasts).toHaveLength(2);
    expect(h.toasts[1]).toContain('уже 100 мин');

    // While a live session is running on the task, no owner call fires
    live = true;
    now += 24 * 3600_000;
    await h.q.tick();
    expect(h.toasts).toHaveLength(2);

    // Branch advances to a new commit (new HEAD) and session exits -> fresh state, handed over once again
    live = false;
    head = 'bbbb2222';
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([]);
    await h.q.tick();
    await settle();
    expect(h.opened).toEqual([[ROOT, 'T-252', '/qed-done T-252']]);
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).stray[`${rootKey(ROOT)}|T-252`]).toEqual({
      state: 'failed:bbbb2222',
      since: now,
      handed: true,
    });

    // Branch finally merges -> stray entry leaves the file
    mergeState = 'none';
    h = mk();
    await h.q.tick();
    expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).stray).toEqual({});
  });

  it('done:conflict handed over by settled() survives restart without spawning a duplicate session and calls owner after pause', async () => {
    let now = Date.parse('2026-11-27T06:00:00Z');
    const callsFile = tmpFile();
    const h1 = harness({
      cards: [card('T-010', 'waiting')],
      now: () => now,
      callsFile,
      branchHead: () => 'cccc3333',
      out: () => ({ merge: { mode: 'pending', reason: 'conflict', state: 'conflict' }, release_from: null }),
    });
    await h1.q.tick();
    await settle();
    expect(h1.opened).toEqual([[ROOT, 'T-010', '/qed-done T-010']]);

    // Restart with T-010 still done:conflict at same HEAD and no live session
    now += STRAY_TELL_MS;
    const h2 = harness({
      cards: [card('T-010', 'conflict')],
      now: () => now,
      callsFile,
      branchHead: () => 'cccc3333',
    });
    await h2.q.tick();
    await h2.q.tick();
    await settle();
    expect(h2.opened).toEqual([]);
    expect(h2.toasts).toEqual([
      'T-010 «Задача T-010»: конфликт с основной веткой уже 10 мин, сессия вышла без сдвигов. Тебе: открой сессию задачи и разбери ветку или нажми «Влить ветку»',
    ]);
    expect(h2.notices).toEqual(h2.toasts);
  });

  it('done:pending without a session alerts after restart and repeats with a growing pause', async () => {
    let now = Date.parse('2026-11-27T07:00:00Z');
    const callsFile = tmpFile();
    const mk = () => harness({ cards: [card('T-020', 'pending')], now: () => now, callsFile, branchHead: () => 'dddd4444' });

    let h = mk();
    await h.q.tick();
    expect(h.opened).toEqual([]);
    expect(h.toasts).toEqual(['T-020 «Задача T-020»: ветка не влита. Тебе: «Влить ветку» на карточке; не вливается — открой сессию задачи']);
    expect(h.notices).toEqual(h.toasts);

    // Restart 5 min later: quiet until 30 min pause elapses
    now += 5 * 60_000;
    h = mk();
    await h.q.tick();
    expect(h.toasts).toEqual([]);

    now += DIRTY_AGAIN_MS - 5 * 60_000;
    await h.q.tick();
    expect(h.toasts).toEqual(['T-020 «Задача T-020»: ветка не влита уже 30 мин. Тебе: «Влить ветку» на карточке; не вливается — открой сессию задачи']);
    expect(h.notices).toEqual(h.toasts);
  });

  it('resolves real git worktree HEAD automatically when branchHead is omitted', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-stray-git-'));
    const callsFile = tmpFile();
    try {
      initCachedTestRepo(repo);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'init\n');
      commit(repo, 'init');
      const wt = path.join(repo, '.qed', 'wt', 'T-030');
      worktreeAdd(repo, wt, 'qed/T-030');
      fs.writeFileSync(path.join(wt, 'a.txt'), 'v1\n');
      const sha1 = commit(wt, 'v1');
      expect(headHash(wt)).toBe(sha1);

      const h = harness({ projects: { [repo]: [card('T-030', 'failed')] }, callsFile });
      await h.q.tick();
      await h.q.tick();
      await settle();
      expect(h.opened).toEqual([[repo, 'T-030', '/qed-done T-030']]);
      expect(JSON.parse(fs.readFileSync(callsFile, 'utf8')).stray[`${rootKey(repo)}|T-030`]?.state).toBe(`failed:${sha1}`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('retry race with busy close-request produces no false «не сказала почему» warning; merge.mode none drops waiting state', async () => {
    // 1. Race: beginClose refused -> { mode: 'waiting', reason: 'busy', message: '...' } while card is waiting
    const busy = harness({
      cards: [card('T-269', 'waiting')],
      out: () => ({ merge: { mode: 'waiting', reason: 'busy', message: 'просьба уже обрабатывается или снята' }, release_from: null }),
    });
    await busy.q.tick();
    expect(busy.q.waitsOf(ROOT)).toEqual([]);
    expect(busy.toasts).toEqual([]);
    expect(busy.notices).toEqual([]);

    // 2. Race where card already moved to pending when busy response arrives: leftOut must not fire either
    const busyPending = harness({
      cards: [card('T-270', 'waiting')],
      out: () => ({ merge: { mode: 'waiting', reason: 'busy', message: 'просьба уже обрабатывается или снята' }, release_from: null }),
    });
    const origRun = busyPending.host.runner.run;
    busyPending.host.runner.run = async (args, opts) => {
      const r = await origRun(args, opts);
      busyPending.card(ROOT, 'T-270')!.merge = 'pending';
      return r;
    };
    await busyPending.q.tick();
    expect(busyPending.toasts).toEqual([]);
    expect(busyPending.notices).toEqual([]);

    // 3. Branch already merged earlier -> merge.mode === 'none' drops existing wait reason even if card momentarily still says waiting
    let stage = 0;
    const none = harness({
      cards: [card('T-271', 'waiting')],
      out: () =>
        stage === 0
          ? { merge: { mode: 'pending', reason: 'dirty', state: 'waiting', files: ['a.ts'] }, release_from: null }
          : { merge: { mode: 'none', reason: 'ветка влита раньше' }, release_from: { root: ROOT, base: 'abc' } },
    });
    await none.q.tick();
    expect(none.q.waitsOf(ROOT)).toHaveLength(1);
    stage = 1;
    const origRun2 = none.host.runner.run;
    none.host.runner.run = async (args, opts) => {
      const r = await origRun2(args, opts);
      // Simulate stale card still reporting merge: 'waiting' right after `qed done` returned mode: 'none'
      none.card(ROOT, 'T-271')!.merge = 'waiting';
      return r;
    };
    await none.q.tick();
    expect(none.q.waitsOf(ROOT)).toEqual([]);
    expect(none.toasts).toEqual([]);
    expect(none.notices).toEqual([]);
    expect(none.released).toEqual([['T-271', { root: ROOT, base: 'abc' }, []]]);
  });
});
