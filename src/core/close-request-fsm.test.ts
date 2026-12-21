import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commit, gitOk, headHash } from '../shared/git.js';
import { readTask, sessionsDir, writeSession, writeTask } from '../shared/store.js';
import { acceptClose, beginClose, closeRequest, endClose, prepareClose, readClose } from './close-request.js';
import { start, pause } from './fsm.js';
import { makeRepo, addTask, isolateHome, writeFile } from './testkit.js';
import { branch, cli } from './close-request-testkit.js';

let restore: () => void;
beforeEach(() => { restore = isolateHome(); });
afterEach(() => restore());

describe('сохранённая просьба закрыть задачу: поколения, пауза и циклы', { timeout: 150_000 }, () => {
  it('all 120 press orders and duplicate presses keep one generation per requested card across reloads', () => {
    const main = makeRepo();
    const cards = ['А', 'Б', 'В', 'Г', 'Д'].map((s) => writeTask(main, { ...addTask(main, s), status: 'doing' }));
    const walk = (prefix: typeof cards, rest: typeof cards) => {
      if (rest.length) return rest.forEach((card) => walk([...prefix, card], rest.filter((c) => c !== card)));
      const ids = new Set<string>();
      for (const card of prefix) {
        ids.add(card.id);
        const r = acceptClose(main, card, 'session');
        expect(acceptClose(main, card, 'direct').generation).toBe(r.generation);
        expect(cards.filter((c) => readClose(main, c.id)).map((c) => c.id).sort()).toEqual([...ids].sort());
      }
      for (const card of cards) fs.unlinkSync(path.join(sessionsDir(main), 'close', card.id + '.json'));
    };
    walk([], cards);
  });

  it('pause fences an old delivery and session failures back off; a disk error never acknowledges a press', () => {
    const main = makeRepo();
    const card = addTask(main, 'Одна');
    start(main, card.id);
    const request = closeRequest(main, card.id, {});
    expect(request.message).toContain('сохранена');
    const first = closeRequest(main, card.id, { poll: true });
    expect(first.token).toBeTruthy();
    closeRequest(main, card.id, { retry: first.token, error: 'не открылась' });
    expect(closeRequest(main, card.id, { poll: true }).action).toBe('idle');
    pause(main, card.id);
    start(main, card.id);
    const second = acceptClose(main, readTask(main, card.id), 'direct');
    expect(beginClose(main, card.id, first.generation!, first.token)).toBe(false);
    expect(beginClose(main, card.id, second.generation)).toBe(true);
    expect(beginClose(main, card.id, second.generation)).toBe(false);
    endClose(main, card.id, second.generation);
    const dir = path.join(sessionsDir(main), 'close');
    fs.renameSync(dir, dir + '-old');
    fs.writeFileSync(dir, 'занято');
    expect(() => closeRequest(main, card.id, {})).toThrow();
  });

  it('an actual wait cycle, a cancelled source and a missing pinned branch go to the author; siblings can proceed', () => {
    const main = makeRepo();
    const [base, left, right] = ['Основа', 'Левая', 'Правая'].map((t) => addTask(main, t).id);
    commit(main, 'карточки');
    const source = branch(main, base);
    const l = branch(main, left, base);
    const r = branch(main, right, base);
    const card = readTask(l, left);
    writeTask(l, { ...card, depends_on: [base, right] });
    const wait = closeRequest(main, left, { begin: true });
    expect(wait.action).toBe('wait');
    expect(wait.message).not.toContain(right);
    closeRequest(main, base, { after: right, commit: headHash(r)!, resume: 'добавить поле' });
    expect(closeRequest(main, left, { poll: true })).toMatchObject({ action: 'session', message: expect.stringContaining('взаимное ожидание') });
    writeTask(source, { ...readTask(source, base), status: 'dropped' });
    expect(closeRequest(main, right, { begin: true })).toMatchObject({ action: 'session', message: expect.stringContaining('отменена') });
    gitOk(['worktree', 'remove', '--force', source], main);
    gitOk(['branch', '-D', 'qed/' + base], main);
    expect(closeRequest(main, right, { begin: true })).toMatchObject({ action: 'session', message: expect.stringContaining('удалена') });
  });

  it('delivery waits for its original session or its retry time when the board changes sessions', () => {
    const main = makeRepo();
    const { id } = addTask(main, 'Одна доставка');
    start(main, id);
    closeRequest(main, id, {});
    const stamp = Date.now();
    const old = randomUUID();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const first = closeRequest(main, id, { poll: true, session: old });
      closeRequest(main, id, { sent: first.token, session: old });
      for (const session of [undefined, 'other'])
        expect(closeRequest(main, id, { poll: true, session }).action).toBe('idle');
      clock.mockReturnValue(stamp + 60_001);
      expect(closeRequest(main, id, { poll: true, session: 'other', liveSessions: old + ',other' }).action).toBe('idle');
      const saved = { session_id: old, task: id, started: new Date(stamp).toISOString(), updated: new Date(stamp).toISOString(), cwd: main, pid: process.pid };
      writeSession(main, { ...saved, state: 'waiting' });
      expect(closeRequest(main, id, { poll: true }).action).toBe('idle');
      writeSession(main, { ...saved, state: 'ended' });
      expect(closeRequest(main, id, { poll: true, busySession: true }).action).toBe('wait');
      const retry = closeRequest(main, id, { poll: true, session: 'other' });
      expect(retry.action).toBe('session');
      expect(retry.token).not.toBe(first.token);
      closeRequest(main, id, { sent: first.token, session: old });
      expect(readClose(main, id)?.delivery).toMatchObject({ token: retry.token });
      expect(closeRequest(main, id, { poll: true }).action).toBe('idle');
    } finally {
      clock.mockRestore();
    }
  });

  it('recovers a prepared card written before its commit and refuses an earlier generation after pause', async () => {
    const main = makeRepo();
    const id = addTask(main, 'Перед коммитом').id;
    commit(main, 'карточка');
    const wt = branch(main, id);
    const original = acceptClose(main, readTask(wt, id), 'session');
    pause(wt, id);
    start(wt, id);
    const next = acceptClose(main, readTask(wt, id), 'session');
    expect(closeRequest(main, id, { begin: true, requestGeneration: original.generation }).action).toBe('idle');
    expect(readClose(main, id)?.generation).toBe(next.generation);
    prepareClose(wt, { ...readTask(wt, id), status: 'done', decisions: ['D-2026-10-29-T001'] }, next.generation);
    const retry = closeRequest(main, id, { poll: true });
    expect(retry.action).toBe('direct');
    expect((await cli(wt, 'done', id, '--request-token', retry.token!)).task.status).toBe('done');
    expect(readTask(main, id).decisions).toEqual(['D-2026-10-29-T001']);
  });

  it('T-288: board poll does not re-deliver /qed-done to the live session that already hit dropped', async () => {
    const main = makeRepo();
    writeFile(main, 'c.txt', 'base = 1\n');
    const id = addTask(main, 'Сведение без повтора').id;
    commit(main, 'карточка');
    const wt = branch(main, id);
    writeFile(main, 'c.txt', 'base = 10\n');
    commit(main, 'main edit');
    writeFile(wt, 'c.txt', 'base = 20\n');
    commit(wt, 'branch edit');

    const sid = randomUUID();
    const stamp = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(stamp);
    const savedSession = process.env.QED_SESSION;
    process.env.QED_SESSION = sid;
    try {
      // Board creates close request and delivers it once to live session `sid`
      closeRequest(main, id, {});
      const first = closeRequest(main, id, { poll: true, session: sid });
      expect(first.action).toBe('session');
      closeRequest(main, id, { sent: first.token, session: sid });

      const begun = closeRequest(main, id, { begin: true, requestToken: first.token, session: sid });
      expect(begun.action).toBe('session');

      // Session hits conflict, resolves it into a controversial replacement, then hits dropped
      const conflicted = await cli(wt, 'done', id, '--request-generation', begun.generation!);
      expect(conflicted.merge).toMatchObject({ mode: 'pending', reason: 'conflict', state: 'conflict' });
      writeFile(wt, 'c.txt', 'base = 20\n');
      gitOk(['add', '-A'], wt);
      gitOk(['commit', '--no-edit', '-q'], wt);

      const dropped = await cli(wt, 'done', id, '--request-generation', begun.generation!);
      expect(dropped.merge).toMatchObject({ mode: 'pending', reason: 'dropped', state: 'failed' });

      // Next board tick (both immediately and after retryAt) must stay idle while session `sid` is alive
      expect(closeRequest(main, id, { poll: true, session: sid, liveSessions: sid }).action).toBe('idle');
      clock.mockReturnValue(stamp + 120_000);
      expect(closeRequest(main, id, { poll: true, session: sid, liveSessions: sid }).action).toBe('idle');

      // If `sid` is gone and retryAt has passed, the board hands it to a new session so it never stalls
      const handoff = closeRequest(main, id, { poll: true, session: 'other-session' });
      expect(handoff.action).toBe('session');
      expect(handoff.token).not.toBe(first.token);
    } finally {
      clock.mockRestore();
      if (savedSession === undefined) delete process.env.QED_SESSION;
      else process.env.QED_SESSION = savedSession;
    }
  });

  it('T-292: qed done --json returns merge reason busy when beginClose refuses an occupied or stale close-request', async () => {
    const main = makeRepo();
    const id = addTask(main, 'Гонка закрытия').id;
    commit(main, 'карточка');
    const wt = branch(main, id);

    // Another live process (here: our own PID) already holds the close-request via beginClose
    const req = acceptClose(main, readTask(wt, id), 'direct');
    expect(beginClose(main, id, req.generation)).toBe(true);
    try {
      const raced = await cli(wt, 'done', id);
      expect(raced.merge).toEqual({
        mode: 'waiting',
        reason: 'busy',
        message: 'просьба уже обрабатывается или снята',
      });
    } finally {
      endClose(main, id, req.generation);
    }

    // Stale generation (no matching request) returns the same busy reason instead of empty reason
    const stale = await cli(wt, 'done', id, '--request-generation', 'stale-generation');
    expect(stale.merge).toEqual({
      mode: 'waiting',
      reason: 'busy',
      message: 'просьба уже обрабатывается или снята',
    });
  });
});
