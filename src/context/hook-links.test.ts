/**
 * T-107: links that reach a session opened before its card's link search ended. The session start says the search
 * runs; the user's prompt waits for the board's answer (`GET /api/tasks/:id/link?wait=`) and gets the links, the kind,
 * the footings and the open dependencies with it — once; later footings come the same way.
 */
import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type net from 'node:net';
import type { LinkWaitResponse } from '../shared/api.js';
import { START_NOW_NOTE, START_TIMER_NOTE, appendNote, type Task } from '../shared/schema.js';
import { readSession, readTask, writeSession, writeTask } from '../shared/store.js';
import { LINK_WAIT_SEC, holdsForLinks, linksFailedNotice, linksPendingNote, linksSlowNotice, openDependencyRefs, runHook } from './hook.js';
import { SID, fixtureRepo, hookPayload, makeRecord } from './helpers-testkit.js';

interface Board {
  port: number;
  /** the link questions asked, in order */
  asked: URL[];
  close(): Promise<void>;
}

/** A board server: POST /hook → 204; GET /api/tasks/:id/link → `answer` (it may take its time, as the real wait does). */
async function board(answer: (u: URL) => Promise<LinkWaitResponse> | LinkWaitResponse): Promise<Board> {
  const asked: URL[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    req.resume();
    req.on('end', () => {
      if (req.method === 'GET' && /^\/api\/tasks\/[^/]+\/link$/.test(u.pathname)) {
        asked.push(u);
        void Promise.resolve(answer(u)).then((a) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(a));
        });
        return;
      }
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    asked,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** T-003 of the fixtures as a new card: no links yet (its stale fields cleared). */
function newCard(root: string): Task {
  const t = { ...readTask(root, 'T-003'), parent: null, depends_on: [], related: [], tags: [], linked: false };
  writeTask(root, t);
  return t;
}

/** What the link search writes: links, an analysis kind, a footing. */
function linkIt(root: string, patch: Partial<Task> = {}): void {
  writeTask(root, {
    ...readTask(root, 'T-003'),
    depends_on: ['T-002'],
    related: ['T-001'],
    link_reasons: { 'T-002': 'тот же кэш → сначала он' },
    builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'хранилище задач → карточки там же' }],
    linked: true,
    ...patch,
  });
}

const start = (root: string, e: NodeJS.ProcessEnv) => runHook('session-start', hookPayload('session-start', { cwd: root }), e);
const prompt = (root: string, e: NodeJS.ProcessEnv, text = 'делай') => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: text }), e);
const context = (stdout: string): string => (stdout ? (JSON.parse(stdout).hookSpecificOutput.additionalContext as string) : '');

describe('T-107: links that come after the session start', () => {
  it('the start says the search runs; the prompt waits for its end and gets the links, the kind, the footings and the open dependency once', async () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Карточки задач — файлы в .qed/tasks' });
    const t = newCard(root);
    let release: (() => void) | null = null;
    const b = await board((u) =>
      u.searchParams.get('wait') === '0'
        ? { linking: true, waited: false }
        : new Promise<LinkWaitResponse>((resolve) => {
            // the search ends while the prompt waits: it writes the card, then the board answers
            release = () => {
              linkIt(root, { kind: 'analysis' });
              resolve({ linking: false, waited: true });
            };
          }),
    );
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      const s = await start(root, e);
      const ctx = context(s.stdout);
      expect(ctx.startsWith(linksPendingNote(t))).toBe(true);
      expect(readSession(root, SID)).toMatchObject({ links_told: false, footings_told: [] });

      const held = prompt(root, e);
      await until(() => release !== null);
      expect(b.asked[1].searchParams.get('wait')).toBe(String(LINK_WAIT_SEC));
      expect(b.asked[1].searchParams.get('repo')).toBe(root);
      expect(readSession(root, SID)?.links_wait_until).toBeTruthy();
      release!();
      const r = await held;
      expect(r.stderr).toBe('');
      const told = context(r.stdout);
      expect(told).toContain('QED: поиск связей задачи T-003 «Инвалидация кэша по вебхуку» закончился — учти найденное до работы.');
      expect(told).toContain('вид: анализ');
      expect(told).toContain('код проекта не меняют');
      expect(told).toContain('- зависит от T-002 «Кэш ответов API» — тот же кэш → сначала он');
      expect(told).toContain('- связана с T-001 «Хранилище задач и решений в репо»');
      expect(told).toContain('Не закрыты задачи, от которых она зависит: T-002 «Кэш ответов API» (в работе) — спроси пользователя');
      expect(told).toContain('# Опоры — записи, на которые задача опирается');
      expect(told).toContain('- D-2026-10-20-T001 «Карточки задач — файлы в .qed/tasks»');
      expect(told).not.toMatch(/готово|сделано|заверш/i);
      const after = readSession(root, SID);
      expect(after).toMatchObject({ links_told: true, footings_told: ['D-2026-10-20-T001'], kind: 'analysis', state: 'running' });
      expect(after?.links_wait_until).toBeUndefined();

      // once: the next prompt neither waits nor tells them again (and no kind change notice — the block said it)
      const again = await prompt(root, e, 'дальше');
      expect(context(again.stdout)).toBe('');
      expect(b.asked).toHaveLength(2);
    } finally {
      await b.close();
    }
  });

  it('T-207 / T-436: a task started with --now follows ordinary task rules (except default subagents) and asks about open dependencies found later', async () => {
    const root = fixtureRepo();
    const t = newCard(root);
    writeTask(root, { ...t, body: appendNote(t.body, `07.11.2026 16:10 — ${START_NOW_NOTE}; начата с правок T-001 «Хранилище задач и решений в репо» — закрыть после неё`) });
    let release: (() => void) | null = null;
    const b = await board((u) =>
      u.searchParams.get('wait') === '0'
        ? { linking: true, waited: false }
        : new Promise<LinkWaitResponse>((resolve) => {
            release = () => {
              linkIt(root);
              resolve({ linking: false, waited: true });
            };
          }),
    );
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      const ctx = context((await start(root, e)).stdout);
      expect(ctx).toContain('Задачу начали сразу по слову пользователя (заметка «сразу в работу…»)');
      expect(ctx).toContain('Правила поведения те же, что у обычной задачи');
      expect(ctx).toContain('обычных субагентов по своей инициативе не запускай и не спрашивай о них — работай сам');
      expect(ctx).toContain('если в самой задаче, критериях или словах пользователя есть прямой приказ использовать субагентов — обязательно используй их');
      expect(ctx).not.toContain('на старте ничего не спрашивай');
      expect(ctx).not.toContain('обычных субагентов не зови');
      expect(ctx).toContain('Рабочая копия начата с правок T-001 «Хранилище задач и решений в репо»: их новые правки — `git merge qed/<номер>` в этой ветке');
      const held = prompt(root, e, '/qed-task T-003');
      await until(() => release !== null);
      release!();
      const told = context((await held).stdout);
      expect(told).toContain('Не закрыты задачи, от которых она зависит: T-002 «Кэш ответов API» (в работе) — спроси пользователя, начинать ли без них; согласие — заметкой в карточку (qed note).');
      expect(`${ctx}\n${told}`).not.toMatch(/готово|сделано|заверш/i);
    } finally {
      await b.close();
    }
  });

  it('T-202 / T-436: a deferred task started by timer follows the same rules as an ordinary task (except default subagents) and asks about open dependencies found later', async () => {
    const root = fixtureRepo();
    const t = newCard(root);
    writeTask(root, { ...t, body: appendNote(t.body, `10.11.2026 10:00 — ${START_TIMER_NOTE} 10.11.2026 в 10:00 UTC`) });
    let release: (() => void) | null = null;
    const b = await board((u) =>
      u.searchParams.get('wait') === '0'
        ? { linking: true, waited: false }
        : new Promise<LinkWaitResponse>((resolve) => {
            release = () => {
              linkIt(root);
              resolve({ linking: false, waited: true });
            };
          }),
    );
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      const ctx = context((await start(root, e)).stdout);
      expect(ctx).toContain('Отложенная задача запущена доской по времени (заметка «отложенная задача запущена по времени…»)');
      expect(ctx).toContain('Правила поведения те же, что у обычной задачи');
      expect(ctx).toContain('активные роли агентов из настроек');
      expect(ctx).toContain('обычных субагентов по своей инициативе не запускай и не спрашивай о них — работай сам');
      expect(ctx).toContain('если в самой задаче, критериях или словах пользователя есть прямой приказ использовать субагентов — обязательно используй их');
      expect(ctx).not.toContain('пользователя рядом нет');
      expect(ctx).not.toContain('Ничего не спрашивай');
      expect(ctx).not.toContain('обычных субагентов не зови');
      // the word of a chat is another start: its note is not there
      expect(ctx).not.toContain('Задачу начали сразу по слову пользователя');
      const held = prompt(root, e, '/qed-task T-003');
      await until(() => release !== null);
      release!();
      const told = context((await held).stdout);
      expect(told).toContain('Не закрыты задачи, от которых она зависит: T-002 «Кэш ответов API» (в работе) — спроси пользователя, начинать ли без них; согласие — заметкой в карточку (qed note).');
      expect(`${ctx}\n${told}`).not.toMatch(/готово|сделано|заверш/i);
    } finally {
      await b.close();
    }
  });

  it('T-244: the notice brings the lines «Может касаться» of the new links — the structure, «связана с» — and none the start showed', async () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', title: 'Кэш ответов живёт минуту' });
    makeRecord(root, { id: 'D-2026-10-21-T009', task: 'T-009', title: 'Названная в карточке запись' });
    const t = newCard(root);
    writeTask(root, { ...t, body: '## Задача\nИнвалидация по вебхуку; смотри D-2026-10-21-T009.\n' });
    let release: (() => void) | null = null;
    const b = await board((u) =>
      u.searchParams.get('wait') === '0'
        ? { linking: true, waited: false }
        : new Promise<LinkWaitResponse>((resolve) => {
            release = () => {
              // depends on T-002 and «связана с» T-001; the footing is not a line
              linkIt(root, { body: readTask(root, 'T-003').body });
              resolve({ linking: false, waited: true });
            };
          }),
    );
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      const ctx = context((await start(root, e)).stdout);
      expect(ctx).toContain('D-2026-10-21-T009 «Названная в карточке запись»');
      expect(ctx).not.toContain('D-2026-10-21-T002');
      expect(readSession(root, SID)?.candidates_told).toEqual(['D-2026-10-21-T009']);

      const held = prompt(root, e, '/qed-task T-003');
      await until(() => release !== null);
      release!();
      const told = context((await held).stdout);
      const lines = told.slice(told.indexOf('# Может касаться задачи'));
      expect(lines).toContain('Строки по найденным связям — на старте их не было.');
      expect(lines).toMatch(/D-2026-10-21-T002 «Кэш ответов живёт минуту».* · почему: эта задача зависит от неё/);
      expect(lines).toMatch(/D-2026-10-15-T001 .* · почему: эта задача связана с ней/);
      // the structure first; the start's line is not repeated, the footing is no line
      expect(lines.indexOf('D-2026-10-21-T002')).toBeLessThan(lines.indexOf('D-2026-10-15-T001'));
      expect(told).not.toContain('D-2026-10-21-T009');
      expect(lines).not.toContain('D-2026-10-20-T001');
      expect(told).not.toMatch(/готово|сделано|заверш/i);
    } finally {
      await b.close();
    }
  });

  it('a search past the wait: Claude starts without the links, the next prompts do not wait, the links come once found', async () => {
    const root = fixtureRepo();
    const t = newCard(root);
    const b = await board((u) => (u.searchParams.get('wait') === '0' ? { linking: true, waited: false } : { linking: true, waited: true }));
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      await start(root, e);
      const r = await prompt(root, e);
      expect(context(r.stdout)).toBe(linksSlowNotice(t));
      const until = Date.parse(readSession(root, SID)?.links_wait_until ?? '');
      expect(until - Date.now()).toBeGreaterThan(4 * 60_000);
      expect(readSession(root, SID)?.links_told).toBe(false);

      // the pause: no wait, nothing to say
      expect(context((await prompt(root, e, 'ещё')).stdout)).toBe('');
      expect(b.asked).toHaveLength(2);

      // found meanwhile: told without a wait
      linkIt(root);
      const told = context((await prompt(root, e, 'и ещё')).stdout);
      expect(told).toContain('закончился — учти найденное до работы');
      expect(b.asked).toHaveLength(2);
    } finally {
      await b.close();
    }
  });

  it('a search that failed: one line, the card stays without links; no search running — no wait', async () => {
    const root = fixtureRepo();
    const t = newCard(root);
    let running = true;
    const b = await board(() => (running ? { linking: false, waited: true } : { linking: false, waited: false }));
    try {
      const e = { QED_TASK: 'T-003', QED_PORT: String(b.port) };
      await start(root, e);
      expect(context((await prompt(root, e)).stdout)).toBe(linksFailedNotice(t));
      running = false;
      expect(context((await prompt(root, e, 'дальше')).stdout)).toBe('');
      expect(readSession(root, SID)?.links_told).toBe(false);
    } finally {
      await b.close();
    }
  });

  it('a session not started by the board does not wait; links written later are told with the next prompt', async () => {
    const root = fixtureRepo();
    newCard(root);
    const s = await start(root, { QED_TASK: 'T-003' });
    expect(context(s.stdout)).not.toContain('ещё ищутся');
    const t0 = Date.now();
    expect(context((await prompt(root, { QED_TASK: 'T-003' })).stdout)).toBe('');
    expect(Date.now() - t0).toBeLessThan(2000);
    linkIt(root);
    expect(context((await prompt(root, { QED_TASK: 'T-003' }, 'дальше')).stdout)).toContain('- зависит от T-002 «Кэш ответов API»');
  });

  it('a card linked at the start: nothing more; a footing added later is told once, with where to read it', async () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001', title: 'Карточки задач — файлы в .qed/tasks' });
    await start(root, { QED_TASK: 'T-002' });
    expect(readSession(root, SID)).toMatchObject({ links_told: true });
    expect(context((await prompt(root, { QED_TASK: 'T-002' })).stdout)).toBe('');

    writeTask(root, { ...readTask(root, 'T-002'), builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'карточки → там же' }] });
    const told = context((await prompt(root, { QED_TASK: 'T-002' }, 'дальше')).stdout);
    expect(told).toContain('QED: у задачи T-002 «Кэш ответов API» новые опоры с начала сессии.');
    expect(told).toContain('- D-2026-10-20-T001 «Карточки задач — файлы в .qed/tasks»');
    expect(told).toContain('запись: .qed/decisions/D-2026-10-20-T001.md');
    expect(readSession(root, SID)?.footings_told).toEqual(['D-2026-10-20-T001']);
    expect(context((await prompt(root, { QED_TASK: 'T-002' }, 'и ещё')).stdout)).toBe('');
  });

  it('a session file from before T-107 (no marks) is told nothing new and keeps its footings as known', async () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001' });
    newCard(root);
    const now = new Date().toISOString();
    writeSession(root, { session_id: SID, task: 'T-003', state: 'waiting', started: now, updated: now, cwd: root, kind: 'task' });
    linkIt(root);
    expect(context((await prompt(root, { QED_TASK: 'T-003' })).stdout)).toBe('');
    expect(readSession(root, SID)).toMatchObject({ footings_told: ['D-2026-10-20-T001'] });
    expect(readSession(root, SID)?.links_told).toBeUndefined();
  });
});

describe('T-107: the parts', () => {
  it('holdsForLinks: a board session, a card without links, none told, no wait running', () => {
    const root = fixtureRepo();
    const t = newCard(root);
    const now = Date.now();
    const s = { session_id: SID, task: 'T-003', state: 'running' as const, started: '', updated: '', cwd: root, links_told: false };
    const port = { QED_PORT: '4242' };
    expect(holdsForLinks(port, s, 'T-003', t, now)).toBe(true);
    expect(holdsForLinks({}, s, 'T-003', t, now)).toBe(false);
    expect(holdsForLinks(port, { ...s, links_told: true }, 'T-003', t, now)).toBe(false);
    expect(holdsForLinks(port, { ...s, links_told: undefined }, 'T-003', t, now)).toBe(false);
    expect(holdsForLinks(port, s, 'T-003', { ...t, linked: true }, now)).toBe(false);
    expect(holdsForLinks(port, { ...s, links_wait_until: new Date(now + 1000).toISOString() }, 'T-003', t, now)).toBe(false);
    expect(holdsForLinks(port, { ...s, links_wait_until: new Date(now - 1000).toISOString() }, 'T-003', t, now)).toBe(true);
    expect(holdsForLinks(port, { ...s, task: 'T-002' }, 'T-003', t, now)).toBe(false);
  });

  it('openDependencyRefs: what `qed start` stops at — not closed, a branch not merged, a missing card; an analysis and a --base branch never', () => {
    const root = fixtureRepo();
    const live = [
      { ...readTask(root, 'T-001') },
      { ...readTask(root, 'T-002') },
      { ...readTask(root, 'T-001'), id: 'T-004', title: 'Анализ кэша', status: 'backlog' as const, kind: 'analysis' as const },
      { ...readTask(root, 'T-001'), id: 'T-005', title: 'Влить потом', merge: 'pending' as const },
    ];
    const t = { ...readTask(root, 'T-003'), depends_on: ['T-001', 'T-002', 'T-004', 'T-005', 'T-009'] };
    expect(openDependencyRefs(t, live)).toEqual(['T-002 «Кэш ответов API» (в работе)', 'T-005 «Влить потом» (ветка не влита)', 'T-009 (не найдена)']);
    const onBase = { ...t, body: appendNote(t.body, '07.11.2026 16:10 — начата с правок T-002 «Кэш ответов API»') };
    expect(openDependencyRefs(onBase, live)).toEqual(['T-005 «Влить потом» (ветка не влита)', 'T-009 (не найдена)']);
  });
});

async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('не дождался');
    await new Promise((r) => setTimeout(r, 20));
  }
}
