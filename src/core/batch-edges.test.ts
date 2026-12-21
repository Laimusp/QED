import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, headHash } from '../shared/git.js';
import { readRelease, releaseLogPath } from '../shared/store.js';
import { mergeWaiting } from './done.js';
import { runRelease, setRelease } from './release.js';
import { addTask, isolateHome, makeRepo, runCli, writeFile } from './testkit.js';
import { SLOW, waitingProject } from './batch-testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('the waiting branches go as one batch: edge cases and CLI (T-161)', SLOW, () => {
  it('a task the batch cannot take (work left uncommitted in its worktree) goes alone; the others merge', () => {
    const { main, wts, ids } = waitingProject();
    writeFile(wts['T-003'], 'later.txt', 'не закоммичено\n');
    const r = mergeWaiting(main, ids);
    expect(r).toMatchObject({ ok: true, ids: ['T-001', 'T-002'], left: [{ id: 'T-003', reason: 'alone' }] });
    expect(fs.existsSync(path.join(main, 'later.txt'))).toBe(false);
  });

  it('`qed merge --json`: what the board acts on', async () => {
    const { main, wts, ids } = waitingProject();
    const out = await runCli(['merge', ...ids, '--json', '--repo', main]);
    expect(out.error).toBeNull();
    const j = JSON.parse(out.stdout);
    expect(j).toMatchObject({ ok: true, ids, left: [], release_from: { root: main, base: expect.any(String) } });
    expect(j.merged.map((m: { id: string }) => m.id)).toEqual(ids);
    expect(fs.existsSync(wts['T-001'])).toBe(false);
  });
});

describe('one release for a batch (T-161)', SLOW, () => {
  const SCRIPT = "import fs from 'node:fs';\nfs.appendFileSync('release.runs', (process.env.QED_TASK ?? '') + '\\n');\nconsole.log('собираю…');\n";

  it('runs once; each task of the batch gets its result and output, «закрой без выкладки» keeps its own', async () => {
    const main = makeRepo();
    writeFile(main, 'scripts/release.mjs', SCRIPT);
    fs.appendFileSync(path.join(main, '.gitignore'), 'release.runs\n');
    for (const t of ['Первая', 'Вторая', 'Третья']) addTask(main, t);
    commit(main, 'base');
    setRelease(main, { command: 'node scripts/release.mjs', summary: 'сборка' });
    const base = headHash(main)!;
    writeFile(main, 'src/a.ts', 'a\n');
    commit(main, 'the batch');
    // T-003: the person said «закрой без выкладки» while its branch waited
    const { keepSkip } = await import('./release.js');
    keepSkip(main, 'T-003');
    const r = await runRelease(main, 'T-001', { base, also: ['T-002', 'T-003'] });
    expect(r.status).toBe('ok');
    expect(fs.readFileSync(path.join(main, 'release.runs'), 'utf8')).toBe('T-001\n');
    expect(readRelease(main, 'T-001')).toMatchObject({ task: 'T-001', status: 'ok', base });
    expect(readRelease(main, 'T-002')).toMatchObject({ task: 'T-002', status: 'ok', base });
    expect(readRelease(main, 'T-003')).toMatchObject({ task: 'T-003', status: 'skipped', asked: true });
    expect(fs.readFileSync(releaseLogPath(main, 'T-002'), 'utf8')).toContain('собираю…');
    expect(r.lines).toContain('выкладка — общая для пачки: T-001 «Первая», T-002 «Вторая»');
  });
});
