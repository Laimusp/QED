import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSettings } from '../shared/settings.js';
import type { Task } from '../shared/schema.js';
import { DEFERRED_RETRY_MS, DeferredStarts, waitsFor, type DeferredHost } from './deferred.js';
import type { PushNotice } from './review/service.js';

import { setStartAtTimeZoneReader } from '../shared/startat.js';
beforeAll(() => {
  setStartAtTimeZoneReader(() => 'UTC');
});
afterAll(() => {
  setStartAtTimeZoneReader(() => readSettings().time_zone);
});

const AT = '2026-11-10T10:00:00+03:00';
const DUE = Date.parse(AT);

function card(id: string, o: Partial<Task> = {}): Task {
  return {
    id,
    title: `Задача ${id}`,
    status: 'backlog',
    created: '2026-11-09T10:00:00+03:00',
    updated: '2026-11-09T10:00:00+03:00',
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nx\n',
    path: '',
    ...o,
  };
}

interface World {
  host: DeferredHost;
  starts: DeferredStarts;
  /** the cards by project: a start that went through moves the card into work, as `qed start --timer` does */
  cards: Record<string, Task[]>;
  opened: string[];
  log: string[];
  toasts: Array<[string, string]>;
  notices: PushNotice[];
  live: Set<string>;
  /** what `openSession` throws for a task ('' — it opens) */
  fail: Record<string, string>;
  /** tasks whose session another request opens at the same moment: the clock's request joins it */
  joined: Set<string>;
  /** tasks NOT locally trusted (T-279 K1): skipped by the clock */
  untrusted: Set<string>;
  now: number;
}

function world(cards: Record<string, Task[]>, now = DUE): World {
  const w = { cards, opened: [], log: [], toasts: [], notices: [], live: new Set<string>(), fail: {}, joined: new Set<string>(), untrusted: new Set<string>(), now } as unknown as World;
  w.host = {
    log: (line) => void w.log.push(line),
    projects: () => Object.keys(w.cards),
    tasks: (root) => w.cards[root],
    hasSession: (root, task) => w.live.has(`${root}|${task}`),
    trusted: (root, task) => !w.untrusted.has(`${root}|${task}`),
    openSession: async (root, task) => {
      const why = w.fail[task];
      if (why) throw new Error(why);
      w.opened.push(`${root}|${task}`);
      w.cards[root] = w.cards[root].map((t) => {
        if (t.id !== task) return t;
        const { start_at: _gone, ...rest } = t;
        return { ...rest, status: 'doing' as const };
      });
      return !w.joined.has(task);
    },
    toast: (level, message) => void w.toasts.push([level, message]),
    projectRef: (root, ref) => (root === 'A' ? ref : `${root} · ${ref}`),
    notice: (n) => void w.notices.push(n),
  };
  w.starts = new DeferredStarts(w.host, 15_000, () => w.now);
  return w;
}

describe('the starts of deferred tasks (T-202)', () => {
  it('waitsFor: only a task in the queue with a time that reads', () => {
    expect(waitsFor(card('T-001', { start_at: AT }))).toBe(DUE);
    expect(waitsFor(card('T-001'))).toBeNull();
    expect(waitsFor(card('T-001', { start_at: AT, status: 'doing' }))).toBeNull();
    expect(waitsFor(card('T-001', { start_at: AT, status: 'dropped' }))).toBeNull();
    expect(waitsFor(card('T-001', { start_at: 'завтра' }))).toBeNull();
  });

  it('starts what is due in every project, the earliest first; what is ahead waits; nothing starts twice', async () => {
    const w = world({
      A: [card('T-001', { start_at: AT }), card('T-002', { start_at: '2026-11-10T09:00:00+03:00' }), card('T-003', { start_at: '2026-11-10T10:00:30+03:00' }), card('T-004')],
      B: [card('T-001', { start_at: '2026-11-09T08:00:00+03:00' })],
    });
    await w.starts.tick();
    expect(w.opened).toEqual(['A|T-002', 'A|T-001', 'B|T-001']);
    expect(w.log).toEqual([
      'T-002 «Задача T-002»: запущена по времени (10.11.2026 в 06:00 UTC)',
      'T-001 «Задача T-001»: запущена по времени (10.11.2026 в 07:00 UTC)',
      'B · T-001 «Задача T-001»: запущена по времени (09.11.2026 в 05:00 UTC)',
    ]);
    expect(w.toasts).toEqual([
      ['info', 'T-002 «Задача T-002» запущена по времени'],
      ['info', 'T-001 «Задача T-001» запущена по времени'],
      ['info', 'B · T-001 «Задача T-001» запущена по времени'],
    ]);
    expect(w.notices).toEqual([]);
    // in work now: the next pass finds nothing due
    await w.starts.tick();
    expect(w.opened).toHaveLength(3);
    // its time has come
    w.now = DUE + 30_000;
    await w.starts.tick();
    expect(w.opened.at(-1)).toBe('A|T-003');
  });

  it('a start that failed: told once to the board and the phone, tried again later, the card keeps its time', async () => {
    const w = world({ A: [card('T-001', { start_at: AT })] });
    w.fail['T-001'] = 'T-001 «Задача T-001»: не удалось создать рабочую копию — диск занят\nподробности';
    await w.starts.tick();
    expect(w.opened).toEqual([]);
    expect(w.toasts).toHaveLength(1);
    expect(w.toasts[0][0]).toBe('warn');
    expect(w.toasts[0][1]).toContain('T-001 «Задача T-001» не запустилась по времени — T-001 «Задача T-001»: не удалось создать рабочую копию — диск занят.');
    expect(w.toasts[0][1]).not.toContain('подробности');
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0].body).toBe(w.toasts[0][1]);
    expect(w.log).toHaveLength(1);
    // before the pause is over nothing is tried, nothing is said again
    w.now += DEFERRED_RETRY_MS[0] - 1;
    await w.starts.tick();
    expect(w.toasts).toHaveLength(1);
    expect(w.log).toHaveLength(1);
    // the second failure: silent — the same line of the journal is not written again
    w.now += 1;
    await w.starts.tick();
    expect(w.toasts).toHaveLength(1);
    expect(w.notices).toHaveLength(1);
    expect(w.log).toHaveLength(1);
    // the next pause is the longer one
    w.now += DEFERRED_RETRY_MS[0];
    await w.starts.tick();
    expect(w.opened).toEqual([]);
    w.fail['T-001'] = '';
    w.now += DEFERRED_RETRY_MS[1];
    await w.starts.tick();
    expect(w.opened).toEqual(['A|T-001']);
    expect(w.toasts.at(-1)).toEqual(['info', 'T-001 «Задача T-001» запущена по времени']);
  });

  it('a task whose terminal is open waits for it to close; a time taken away meanwhile forgets the failure', async () => {
    const w = world({ A: [card('T-001', { start_at: AT }), card('T-002', { start_at: AT })] });
    w.live.add('A|T-001');
    w.fail['T-002'] = 'нет Claude Code';
    await w.starts.tick();
    await w.starts.tick();
    expect(w.opened).toEqual([]);
    expect(w.log.filter((l) => l.includes('открыта сессия'))).toEqual(['T-001 «Задача T-001»: время запуска пришло, но у задачи открыта сессия — запуск ждёт, пока она закроется']);
    w.live.clear();
    // «Не запускать по времени» on T-002: its failure is forgotten — set again later, it is told anew
    w.cards.A = w.cards.A.map((t) => (t.id === 'T-002' ? card('T-002') : t));
    await w.starts.tick();
    expect(w.opened).toEqual(['A|T-001']);
    w.cards.A = w.cards.A.map((t) => (t.id === 'T-002' ? card('T-002', { start_at: AT }) : t));
    await w.starts.tick();
    expect(w.toasts.filter(([level]) => level === 'warn')).toHaveLength(2);
  });

  it('a session a person opened at the same moment is not claimed as a start by the clock', async () => {
    const w = world({ A: [card('T-001', { start_at: AT })] });
    w.joined.add('T-001');
    await w.starts.tick();
    expect(w.opened).toEqual(['A|T-001']);
    expect(w.log).toEqual([]);
    expect(w.toasts).toEqual([]);
  });

  it('a project whose cards do not read is said once and does not stop the others', async () => {
    const w = world({ A: [], B: [card('T-001', { start_at: AT })] });
    const tasks = w.host.tasks;
    w.host.tasks = (root) => {
      if (root === 'A') throw new Error('карточка T-009 не читается\nстрока 3');
      return tasks(root);
    };
    await w.starts.tick();
    await w.starts.tick();
    expect(w.opened).toEqual(['B|T-001']);
    expect(w.log.filter((l) => l.startsWith('отложенные задачи:'))).toEqual(['отложенные задачи: карточки A не прочитаны — карточка T-009 не читается']);
  });

  it('start() and stop(): a pass soon after the start, then by the interval; stop ends both', async () => {
    const w = world({ A: [card('T-001', { start_at: AT })] });
    const starts = new DeferredStarts(w.host, 20, () => w.now);
    starts.start();
    starts.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(w.opened).toEqual(['A|T-001']);
    starts.stop();
    w.cards.A = [card('T-002', { start_at: AT })];
    await new Promise((r) => setTimeout(r, 80));
    expect(w.opened).toEqual(['A|T-001']);
  });

  it('T-279 K1: an untrusted deferred card from a foreign repo is skipped and logged once without starting', async () => {
    const w = world({ Foreign: [card('T-001', { start_at: AT })], A: [card('T-002', { start_at: AT })] });
    w.untrusted.add('Foreign|T-001');
    await w.starts.tick();
    await w.starts.tick();
    expect(w.opened).toEqual(['A|T-002']);
    expect(w.log.filter((l) => l.includes('не ставилась по времени на этом ПК'))).toEqual([
      'Foreign · T-001 «Задача T-001»: запуск по времени (10.11.2026 в 07:00 UTC) пропущен — задача не ставилась по времени на этом ПК (переназначь через qed defer T-001)',
    ]);
  });
});
