import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commit, gitOk, headHash, isAncestor } from '../shared/git.js';
import { readTask, taskRootFor, writeTask } from '../shared/store.js';
import { closeRequest, readClose } from './close-request.js';
import { mergeBatch, mergeTaskBranch, ownedPaths } from './merge.js';
import { makeRepo, addTask, isolateHome, writeFile } from './testkit.js';
import { branch, cli } from './close-request-testkit.js';

let restore: () => void;
beforeEach(() => { restore = isolateHome(); });
afterEach(() => restore());

describe('сохранённая просьба закрыть задачу', { timeout: 150_000 }, () => {
  it('five presses in reverse order survive a restart, an independent task proceeds, the author finishes the deferred work once', async () => {
    const main = makeRepo();
    const tasks = ['Основа', 'Настройки', 'Лимиты', 'Продолжение', 'Возврат'].map((title) => addTask(main, title).id);
    commit(main, 'карточки');
    const [base, settings, limits, deferred, independent] = tasks;
    branch(main, base);
    const w2 = branch(main, settings, base);
    branch(main, limits, base);
    const w4 = branch(main, deferred, base);
    branch(main, independent);
    const needed = headHash(w2)!;
    const action = 'Внести сохранение модели и проверить выбор';
    for (const id of tasks.slice(1).reverse()) {
      await cli(main, 'close-request', id);
      const gen = readClose(main, id)!.generation;
      await cli(main, 'close-request', id);
      expect(readClose(main, id)!.generation).toBe(gen);
    }
    await cli(w4, 'close-request', deferred, '--after', settings, '--commit', needed, '--resume', action);
    expect(readClose(main, base)).toBeNull();
    expect((await cli(main, 'close-request', settings, '--poll')).action).toBe('wait');
    const independentResult = await cli(main, 'done', independent, '--no-release');
    expect(independentResult.task.status).toBe('done');
    expect(readTask(taskRootFor(main, base), base).status).toBe('doing');
    const waiting = await cli(main, 'done', limits, '--no-release');
    expect(waiting.merge).toMatchObject({ mode: 'waiting', reason: 'base' });
    expect(readClose(main, limits)?.release).toBe('skip');
    expect((await cli(main, 'done', base)).task.status).toBe('done');
    expect((await cli(main, 'done', limits)).task.status).toBe('done');
    expect((await cli(main, 'close-request', deferred, '--poll')).action).toBe('wait');
    expect((await cli(main, 'done', settings)).task.status).toBe('done');
    // All these CLI calls reload the on-disk requests. The disappeared source worktree is no longer needed.
    const delivery = await cli(main, 'close-request', deferred, '--poll');
    expect(delivery).toMatchObject({ action: 'session', message: action });
    await cli(main, 'close-request', deferred, '--sent', delivery.token, '--session', 'live');
    expect((await cli(main, 'close-request', deferred, '--poll', '--session', 'live')).action).toBe('idle');
    expect((await cli(main, 'done', deferred)).task.status).toBe('doing');
    writeFile(w4, 'model.txt', 'сохранена\n');
    await cli(w4, 'close-request', deferred, '--resumed');
    expect((await cli(main, 'done', deferred)).task.status).toBe('done');
    expect(fs.readFileSync(path.join(main, 'model.txt'), 'utf8')).toBe('сохранена\n');
    for (const id of tasks) {
      expect(readTask(main, id).status).toBe('done');
      expect(gitOk(['log', '--format=%H', '--fixed-strings', '--grep=[' + readTask(main, id).decisions[0] + ']'], main).split('\n')).toHaveLength(1);
      expect(closeRequest(main, id, { poll: true }).action).toBe('idle');
    }
  });

  it('considers both best bases under the merge lock on single and batch retries', () => {
    const main = makeRepo();
    const [base, child, alone] = ['Основа', 'Потомок', 'Отдельная'].map((t) => addTask(main, t).id);
    commit(main, 'карточки');
    const wt = branch(main, base);
    const a = headHash(wt)!;
    const dep = branch(main, child, base);
    branch(main, alone);
    writeFile(main, 'parallel', 'параллельная работа');
    commit(main, 'параллельная работа');
    const b = headHash(main)!;
    gitOk(['merge', '--no-ff', '-m', 'сверка потомка', b], dep);
    gitOk(['merge', '--no-ff', '-m', 'сверка основы', b], wt);
    expect(new Set(gitOk(['merge-base', '--all', 'qed/' + base, 'qed/' + child], main).split(/\s+/))).toEqual(new Set([a, b]));
    // A pre-upgrade already prepared card has no pinned stamp, only its old note.
    const card = readTask(dep, child);
    writeTask(dep, { ...card, status: 'done', merge: 'waiting', body: card.body.replace(/ \[git [^\]]+\]/g, '') });
    const row = (id: string) => ({ id, branch: 'qed/' + id, owned: ownedPaths(id, []), message: id });
    const solo = row(child);
    expect(mergeTaskBranch(main, solo.branch, solo.owned, child)).toMatchObject({ ok: false, reason: 'base' });
    expect(mergeBatch(main, [row(base), solo, row(alone)])).toMatchObject({ ok: true, ids: [base, alone], left: [{ id: child, reason: 'base' }] });
    expect(isAncestor(main, a, 'HEAD')).toBe(true);
    expect(mergeTaskBranch(main, solo.branch, solo.owned, child).ok).toBe(true);
  });
});
