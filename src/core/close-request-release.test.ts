import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commit, headHash } from '../shared/git.js';
import { readRelease, releasePath, sessionsDir, writeRelease } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { closeRequest } from './close-request.js';
import { makeRepo, addTask, isolateHome, runCli, writeFile } from './testkit.js';
import { branch, cli } from './close-request-testkit.js';

let restore: () => void;
beforeEach(() => { restore = isolateHome(); });
afterEach(() => restore());

describe('сохранённая просьба закрыть задачу: восстановление выкладки', { timeout: 150_000 }, () => {
  it.each([false, true])('two separate checked moves recovered on the same head share one release and its full range (newest first: %s)', async (newestFirst) => {
    const main = makeRepo();
    const ids = ['Первая', 'Вторая'].map((name) => addTask(main, name).id);
    const command = 'node deploy.cjs';
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'release:\n  mode: command\n  command: node deploy.cjs\n  skip: []\n');
    writeFile(main, 'deploy.cjs', "require('fs').appendFileSync('.qed/sessions/effects', process.env.QED_RELEASE_BASE + ' ' + process.env.QED_RELEASE_HEAD + '\\n');");
    trustCommands(main, [{ kind: 'release', command }]);
    commit(main, 'проект');
    for (const id of ids) branch(main, id);
    const base = headHash(main)!;
    const jobs = [];
    for (const id of ids) {
      await cli(main, 'done', id, '--defer-release');
      const job = closeRequest(main, id, { poll: true });
      expect(job.action).toBe('release');
      jobs.push([id, '--merge-base', job.base!, '--recover-close', job.commit!]);
    }
    const head = headHash(main)!;
    for (const args of newestFirst ? jobs.reverse() : jobs) await cli(main, 'release', 'run', ...args);
    // The first member's final write was interrupted; the second one's record proves the outcome of this run.
    const interrupted = readRelease(main, ids[0])!;
    if (newestFirst) fs.unlinkSync(releasePath(main, ids[0]));
    else writeRelease(main, { task: ids[0], status: 'running', pid: 2147483600, started: interrupted.started, base, head });
    const repair = closeRequest(main, ids[0], { poll: true });
    expect(repair.action).toBe('release');
    await cli(main, 'release', 'run', ids[0], '--merge-base', repair.base!, '--recover-close', repair.commit!);
    expect(fs.readFileSync(path.join(sessionsDir(main), 'effects'), 'utf8')).toBe(`${base} ${head}\n`);
    for (const id of ids) {
      expect(readRelease(main, id)).toMatchObject({ status: 'ok', base, head });
      expect(closeRequest(main, id, { poll: true }).action).toBe('idle');
    }
  });

  it('a restarted release worker reconciles the checked move, including a crash after the external command began', async () => {
    const main = makeRepo();
    const id = addTask(main, 'Выкладка').id;
    const command = 'node deploy.cjs';
    fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'release:\n  mode: command\n  command: node deploy.cjs\n  skip: []\n');
    writeFile(main, 'deploy.cjs', "require('fs').appendFileSync('.qed/sessions/deploy-count', 'x');\n");
    trustCommands(main, [{ kind: 'release', command }]);
    commit(main, 'правила');
    branch(main, id);
    const r = await cli(main, 'done', id, '--defer-release');
    const job = closeRequest(main, id, { poll: true });
    expect(job).toMatchObject({ action: 'release', base: r.release_from.base, tasks: [id] });
    const args = ['release', 'run', id, '--merge-base', job.base!, '--recover-close', job.commit!];
    await cli(main, ...args);
    await cli(main, ...args);
    expect(fs.readFileSync(path.join(sessionsDir(main), 'deploy-count'), 'utf8')).toBe('x');
    writeRelease(main, { task: id, status: 'running', pid: 2147483600, started: new Date().toISOString(), base: job.base!, head: job.commit! });
    expect(closeRequest(main, id, { poll: true })).toMatchObject({ action: 'wait', message: expect.stringContaining('неизвестен') });
    const interrupted = await runCli([...args, '--json', '--repo', main]);
    expect(interrupted.error).toBeTruthy();
    expect(JSON.parse(interrupted.stdout).release.status).toBe('failed');
    fs.unlinkSync(releasePath(main, id));
    expect(closeRequest(main, id, { poll: true }).message).toContain('неизвестен');
    const lost = await runCli([...args, '--json', '--repo', main]);
    expect(lost.error).toBeTruthy();
    expect(fs.readFileSync(path.join(sessionsDir(main), 'deploy-count'), 'utf8')).toBe('x');
  });
});
