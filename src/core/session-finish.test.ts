import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commit, gitOk, headHash, worktreeAdd } from '../shared/git.js';
import { readTask, releasePath, worktreePath, writeRelease, writeReleaseConfig, writeSession, writeTask } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { acceptClose, cancelClose } from './close-request.js';
import { branch, cli } from './close-request-testkit.js';
import { addTask, isolateHome, makeRepo, writeFile } from './testkit.js';

let restore: () => void;
beforeEach(() => { restore = isolateHome(); });
afterEach(() => restore());

// Multi-worktree git + session-finish/done runs exceed Vitest's 30 s default under parallel Windows load.
describe('the main checkout authorizes a session exit and scoped cleanup', { timeout: 120_000 }, () => {
  it('requires the committed card, branch ancestry, settled delivery and release, then removes only a clean unused own checkout', async () => {
    const root = makeRepo();
    const { id } = addTask(root, 'Закрытие сессии');
    const other = addTask(root, 'Другая копия').id;
    commit(root, 'карточки');
    const wt = worktreePath(root, id);
    worktreeAdd(root, wt, 'qed/' + id, 'HEAD');
    worktreeAdd(root, worktreePath(root, other), 'qed/' + other, 'HEAD');
    const finish = (...flags: string[]) => cli(root, 'session-finish', id, ...flags);
    writeTask(root, { ...readTask(root, id), status: 'done' });
    expect(await finish()).toEqual({ settled: false });
    commit(root, 'карточка закрыта');
    gitOk(['merge', '--ff-only', headHash(root)!], wt);
    const code = writeFile(wt, 'code.txt', 'новое изменение');
    commit(wt, 'код в ветке');
    expect(await finish('--tidy')).toEqual({ settled: false });
    expect(fs.existsSync(code)).toBe(true);
    gitOk(['merge', '--ff-only', 'qed/' + id], root);
    const request = acceptClose(root, readTask(root, id), 'session');
    expect(await finish()).toEqual({ settled: false });
    cancelClose(root, id, request.generation);
    writeReleaseConfig(root, { mode: 'command', command: 'node release.mjs', summary: 'выкладка', skip: [], timeout_sec: 60 });
    expect(await finish()).toEqual({ settled: false });
    const stamp = new Date().toISOString();
    const run = { task: id, base: '', head: headHash(root)!, started: stamp };
    writeRelease(root, { ...run, status: 'running', pid: process.pid });
    expect(await finish()).toEqual({ settled: false });
    writeRelease(root, { ...run, status: 'failed', ended: stamp });
    expect(await finish('--tidy')).toEqual({ settled: false });
    fs.writeFileSync(releasePath(root, id), '{');
    expect(await finish()).toEqual({ settled: false });
    writeRelease(root, { ...run, status: 'ok', ended: stamp });
    expect(await finish()).toEqual({ settled: true });
    const session = { session_id: 'held', task: id, cwd: wt, pid: process.pid, started: stamp, updated: stamp };
    writeSession(wt, { ...session, state: 'waiting' });
    expect(await finish('--tidy')).toEqual({ settled: true, removed: false });
    writeSession(wt, { ...session, state: 'ended' });
    const extra = writeFile(wt, 'notes.txt', 'незакоммиченные заметки');
    expect(await finish('--tidy')).toEqual({ settled: true, removed: false });
    expect(fs.readFileSync(extra, 'utf8')).toBe('незакоммиченные заметки');
    fs.unlinkSync(extra);
    expect(await finish('--tidy')).toEqual({ settled: true, removed: true });
    expect(fs.existsSync(worktreePath(root, other))).toBe(true);
    expect(await finish('--tidy')).toEqual({ settled: true, removed: false });
  });

  it('the live card waits while the project checks the merge, while the checked commit carries no waiting flag', async () => {
    const root = makeRepo();
    const { id } = addTask(root, 'Проверяемая ветка');
    const copy = path.join(worktreePath(root, id), '.qed', 'tasks', id + '.md');
    const cmd = 'node check.cjs';
    writeFile(root, 'check.cjs', [
      "const { readFileSync } = require('node:fs');",
      "const assert = require('node:assert/strict');",
      `assert.match(readFileSync(${JSON.stringify(copy)}, 'utf8'), /^merge: waiting$/m);`,
      `assert.match(readFileSync('.qed/tasks/${id}.md', 'utf8'), /^merge: none$/m);`,
    ].join('\n'));
    fs.appendFileSync(path.join(root, '.qed', 'config.yaml'), `merge:\n  checks:\n    - ${cmd}\n`);
    trustCommands(root, [{ kind: 'merge', command: cmd }]);
    commit(root, 'карточка и проверка');
    const wt = branch(root, id);
    const out = await cli(wt, 'done', id);
    expect(out.merge).toMatchObject({ worktreeRemoved: true });
    expect(readTask(root, id)).toMatchObject({ status: 'done', merge: 'none' });
  });
});
