import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunSelfResult } from '../shared/self.js';
import { ensureLayout, newTask, readTask, writeTask } from '../shared/store.js';
import { App } from './app.js';
import { usableRecent } from './repos.js';
import type { Runner } from './runner.js';
import { makeTempDir, rmTemp } from '../../test/helpers/temp.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmTemp(d);
});

function tmp(prefix: string): string {
  const d = makeTempDir(prefix);
  dirs.push(d);
  return d;
}

function project(prefix: string): string {
  const root = tmp(prefix);
  ensureLayout(root);
  return root;
}

describe('the merge queue of the server goes over every project it knows (T-161)', () => {
  it('the open one, the recent and pinned ones, without folders that lost .qed/ or its config.yaml; a branch waiting in a project not open merges there', async () => {
    const home = tmp('qed-merge-home-');
    const open = project('qed-open-');
    const recent = project('qed-recent-');
    const pinned = project('qed-pinned-');
    const gone = tmp('qed-gone-'); // no .qed/ any more
    // a pull of the shared copy without tasks (T-219) removed the cards and config.yaml; ignored session files stayed
    const leftover = tmp('qed-leftover-');
    fs.mkdirSync(path.join(leftover, '.qed', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(leftover, '.qed', 'sessions', 's1.json'), '{}');
    const recentFile = path.join(home, 'recent.json');
    fs.writeFileSync(recentFile, JSON.stringify([open, recent, gone, leftover]));
    fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ pinned: [pinned, recent], names: {} }));
    // a closed task of the recent project whose branch waits for the queue
    const t = newTask(recent, { title: 'Кэш ответов API', text: 'Кэш ответов API' });
    writeTask(recent, { ...t, status: 'done', merge: 'waiting' });
    const calls: Array<{ args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
    const runner: Runner = {
      async run(args, opts = {}): Promise<RunSelfResult> {
        calls.push({ args, cwd: opts.cwd, env: opts.env });
        // what `qed done` of the waiting branch does: merged, the card's flag off
        writeTask(recent, { ...readTask(recent, t.id), merge: 'none' });
        return { code: 0, stdout: JSON.stringify({ merge: { mode: 'no-ff' }, release_from: null }), stderr: '' };
      },
    };
    const app = new App({ port: 0, runner, watch: false, mergeRetryMs: 0, recentFile, settingsFile: path.join(home, 'settings.json'), log: () => undefined });
    app.root = open;
    try {
      expect(app.knownProjects()).toEqual([open, recent, pinned]);
      expect(usableRecent(recentFile)).toEqual([open, recent]);
      await expect(app.setRepo(leftover)).rejects.toMatchObject({ status: 400 });
      await app.merges.tick();
      expect(calls.map((c) => c.args)).toEqual([['done', t.id, '--defer-release', '--keep-lock', '--json', '--repo', recent]]);
      expect(calls[0].cwd).toBe(recent);
      expect(readTask(recent, t.id).merge).toBe('none');
    } finally {
      await app.shutdown();
    }
  });
});
