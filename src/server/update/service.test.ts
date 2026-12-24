import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateRelease, UpdateState } from '../../shared/api.js';
import { startServer, type RunningServer } from '../serve.js';
import { readUpdateRun, writeUpdateRun } from './file.js';
import type { LatestRelease } from './github.js';
import type { UpdateArgs } from './run.js';
import { UpdateService, type UpdateServiceOptions } from './service.js';
import { makeFolder, makeOrigin, put, sh, tagAt, tmp, type ReleaseShape } from './testkit.js';

beforeEach(() => {
  vi.stubEnv('QED_UPDATE_CHECK', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

const release: UpdateRelease = { version: '0.2.0', tag: 'v0.2.0', notes: ['первое'], published: '2026-11-04T10:00:00Z', url: 'https://github.com/acme/qed/releases/tag/v0.2.0' };

interface Rig {
  dir: string;
  origin: string;
  file: string;
  svc: UpdateService;
  told: UpdateState[];
  started: UpdateArgs[];
  asked: string[];
  set: { latest: LatestRelease; live: number; keeps: boolean; now: number; alive: boolean };
}

function rig(o: Partial<UpdateServiceOptions> = {}, shape: ReleaseShape = {}): Rig {
  const origin = makeOrigin(shape);
  const dir = makeFolder(origin, { github: true });
  const file = path.join(tmp(), 'update.json');
  const r: Rig = { dir, origin, file, told: [], started: [], asked: [], set: { latest: { kind: 'release', release }, live: 2, keeps: true, now: Date.parse('2026-11-04T12:00:00Z'), alive: true } } as unknown as Rig;
  r.svc = new UpdateService({
    root: dir,
    file,
    settingsFile: path.join(path.dirname(file), 'settings.json'),
    log: () => undefined,
    changed: (s) => r.told.push(s),
    version: () => '0.1.0',
    live: () => r.set.live,
    keeps: () => r.set.keeps,
    running: () => ({ port: 4242, pid: 100, launcherPid: 50, protocol: 1, project: 'C:/proj' }),
    latest: async (owner, repo) => {
      r.asked.push(`${owner}/${repo}`);
      return r.set.latest;
    },
    start: (args) => r.started.push(args),
    now: () => r.set.now,
    alive: () => r.set.alive,
    ...o,
  });
  return r;
}

describe('T-184: the server finds a newer release', () => {
  it('asks GitHub of the folder\'s origin, fetches the tag, tells the boards', async () => {
    const r = rig();
    await r.svc.check();
    r.svc.stop();
    expect(r.asked).toEqual(['acme/qed']);
    expect(r.svc.state()).toEqual({ version: '0.1.0', available: release, blocked: [], closes: 0, run: null });
    expect(r.told.at(-1)?.available?.version).toBe('0.2.0');
    expect(sh(r.dir, 'tag', '-l', 'v0.2.0')).toBe('');
    expect(sh(r.dir, 'for-each-ref', '--format=%(objectname)', 'refs/qed/updates/')).toBe(tagAt(r.origin, 'v0.2.0'));
  });

  it('nothing newer, no release, not a GitHub clone — no button', async () => {
    const r = rig();
    r.set.latest = { kind: 'release', release: { ...release, version: '0.1.0', tag: 'v0.1.0' } };
    await r.svc.check();
    expect(r.svc.state().available).toBeNull();
    r.set.latest = { kind: 'none' };
    await r.svc.check();
    expect(r.svc.state().available).toBeNull();
    sh(r.dir, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/qed.git');
    await r.svc.check();
    r.svc.stop();
    expect(r.asked).toHaveLength(2);
  });

  it('an explicit source overrides origin for both the release and the git fetch', async () => {
    const r = rig();
    sh(r.dir, 'remote', 'remove', 'origin');
    sh(r.dir, 'config', '--add', 'url.' + r.origin.replace(/\\/g, '/') + '.insteadOf', 'https://github.com/example/fork.git');
    put(path.dirname(r.file), 'settings.json', '{"update_source":"example/fork"}');
    await r.svc.check();
    expect(r.asked).toEqual(['example/fork']);
    expect((await r.svc.begin({ version: release.version })).ok).toBe(true);
    expect(r.started[0]).toMatchObject({ source: 'example/fork', expectedTarget: tagAt(r.origin, release.tag) });
    r.svc.stop();
  });

  it('disabling suppresses both network checks and stale offers, including a click', async () => {
    const r = rig();
    await r.svc.check();
    put(path.dirname(r.file), 'settings.json', '{"updates_enabled":false}');
    expect(r.svc.state().available).toBeNull();
    await r.svc.check();
    expect(r.asked).toHaveLength(1);
    expect((await r.svc.begin({ version: release.version })).ok).toBe(false);
    expect(r.started).toEqual([]);
    put(path.dirname(r.file), 'settings.json', '{}');
    vi.stubEnv('QED_UPDATE_CHECK', 'off');
    await r.svc.check();
    expect(r.asked).toHaveLength(1);
    r.svc.stop();
  });

  it('does not fall back to origin when the source or settings file cannot be read', async () => {
    const r = rig();
    for (const raw of ['{', '\uFEFF{"updates_enabled":false}', '{"update_source":"invalid"}']) {
      put(path.dirname(r.file), 'settings.json', raw);
      await r.svc.check();
      expect(r.asked).toHaveLength(0);
    }
    put(path.dirname(r.file), 'settings.json', '\uFEFF{"update_source":"example/board"}');
    await r.svc.check();
    expect(r.asked).toEqual(['example/board']);
    r.svc.stop();
  });

  it('does not publish an in-flight reply after the source has changed', async () => {
    const r = rig({ latest: async () => {
      put(path.dirname(r.file), 'settings.json', '{"update_source":"other/fork"}');
      r.svc.settingsChanged();
      return { kind: 'release', release };
    } });
    await r.svc.check();
    expect(r.svc.state().available).toBeNull();
    expect(sh(r.dir, 'for-each-ref', 'refs/qed/updates/')).toBe('');
    r.svc.stop();
  });

  it('a failed ask keeps what was known', async () => {
    const r = rig();
    await r.svc.check();
    r.set.latest = { kind: 'error', why: 'GitHub ответил 403' };
    await r.svc.check();
    r.svc.stop();
    expect(r.svc.state().available?.version).toBe('0.2.0');
  });

  it('own changes stand in the way: the hint says it before the click', async () => {
    const r = rig();
    put(r.dir, 'README.md', 'моя правка\n');
    await r.svc.check();
    r.svc.stop();
    expect(r.svc.state().blocked).toEqual(['В папке QED изменены файлы: README.md → сохрани правки отдельно или обнови вручную']);
  });

  it('without the terminal holder the update would close the live sessions', async () => {
    const r = rig();
    r.set.keeps = false;
    await r.svc.check();
    r.svc.stop();
    expect(r.svc.state().closes).toBe(2);
  });

  it('T-383: any dependency change in package-lock.json reports closes on Windows and requires consent', async () => {
    const win = rig({ platform: 'win32' }, { dep: '2.0.0' });
    await win.svc.check();
    expect(win.svc.state().closes).toBe(2);
    expect(await win.svc.begin({ version: '0.2.0' })).toMatchObject({ ok: false, error: 'Обновление закроет сессии: 2 → согласись закрыть их и нажми ещё раз' });
    expect((await win.svc.begin({ version: '0.2.0', close: true })).ok).toBe(true);
    win.svc.stop();
  });

  it('T-383: non-pty dependency change on Linux reports closes=0', async () => {
    const lin = rig({ platform: 'linux' }, { dep: '2.0.0' });
    await lin.svc.check();
    expect(lin.svc.state().closes).toBe(0);
    lin.svc.stop();
  });
});

describe('T-184: the click', () => {
  it('starts the update\'s process with what it needs; the file says it goes', async () => {
    const r = rig();
    await r.svc.check();
    const b = await r.svc.begin({ version: '0.2.0' });
    r.svc.stop();
    expect(b.ok).toBe(true);
    expect(r.started).toEqual([
      {
        id: '2026-11-04T12:00:00.000Z',
        root: r.dir,
        port: 4242,
        from: '0.1.0',
        to: '0.2.0',
        tag: 'v0.2.0',
        source: 'acme/qed',
        expectedTarget: tagAt(r.origin, 'v0.2.0'),
        serverPid: 100,
        // the server's own moment (T-198): the updater kills a process under its pid only if it started by then
        serverAt: expect.any(Number),
        launcherPid: 50,
        protocol: 1,
        project: 'C:/proj',
        keeps: true,
        close: false,
      },
    ]);
    expect(readUpdateRun(r.file)).toMatchObject({ status: 'running', step: 1, to: '0.2.0' });
    expect(r.svc.state().run).toMatchObject({ status: 'running', step: 1 });
    // a second click while it goes
    expect(await r.svc.begin({ version: '0.2.0' })).toEqual({ ok: false, error: 'Обновление уже идёт → дождись его конца на кнопке', details: [] });
  });

  it('refuses: another version meanwhile, own changes, sessions to close without consent', async () => {
    const r = rig();
    expect(await r.svc.begin({ version: '0.2.0' })).toMatchObject({ ok: false, error: 'Новой версии нет: у тебя 0.1.0 → обновлять нечего' });
    await r.svc.check();
    expect(await r.svc.begin({ version: '0.1.5' })).toMatchObject({ ok: false, error: 'Вышла версия 0.2.0 → нажми «Обновить до 0.2.0»' });
    put(r.dir, 'README.md', 'моя правка\n');
    const own = await r.svc.begin({ version: '0.2.0' });
    expect(own).toEqual({ ok: false, error: 'QED не обновлён до 0.2.0', details: ['В папке QED изменены файлы: README.md → сохрани правки отдельно или обнови вручную'] });
    sh(r.dir, 'checkout', '--', '.');
    r.set.keeps = false;
    expect(await r.svc.begin({ version: '0.2.0' })).toMatchObject({ ok: false, error: 'Обновление закроет сессии: 2 → согласись закрыть их и нажми ещё раз' });
    expect((await r.svc.begin({ version: '0.2.0', close: true })).ok).toBe(true);
    r.svc.stop();
    expect(r.started).toHaveLength(1);
    expect(r.started[0].close).toBe(true);
  });
});

describe('T-184: following the update', () => {
  it('every step of the file goes to the boards; its end too', () => {
    const r = rig();
    const id = new Date(r.set.now).toISOString();
    writeUpdateRun(r.file, { id, from: '0.1.0', to: '0.2.0', status: 'running', step: 2, pid: 777 });
    r.svc.pollOnce();
    expect(r.told.at(-1)?.run).toEqual({ id, from: '0.1.0', to: '0.2.0', status: 'running', step: 2 });
    writeUpdateRun(r.file, { id, from: '0.1.0', to: '0.2.0', status: 'updated', step: 3, kept: true, ended: id });
    r.svc.pollOnce();
    expect(r.told.at(-1)?.run).toMatchObject({ status: 'updated', kept: true });
    // a quarter of an hour later the boards no longer get it
    r.set.now += 16 * 60_000;
    expect(r.svc.state().run).toBeNull();
  });

  it('a going update whose process died ends as failed', () => {
    const r = rig();
    r.set.alive = false;
    writeUpdateRun(r.file, { id: new Date(r.set.now).toISOString(), from: '0.1.0', to: '0.2.0', status: 'running', step: 2, pid: 777 });
    r.svc.pollOnce();
    expect(readUpdateRun(r.file)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^Обновление прервалось/) });
    expect(r.told.at(-1)?.run?.status).toBe('failed');
  });

  it('the new server reads the update going on from the file at its start', () => {
    const file = path.join(tmp(), 'update.json');
    writeUpdateRun(file, { id: '2026-11-04T12:00:00.000Z', from: '0.1.0', to: '0.2.0', status: 'running', step: 3, pid: 777 });
    const svc = new UpdateService({ root: tmp(), file, log: () => undefined, changed: () => undefined, version: () => '0.2.0', live: () => 0, keeps: () => true, running: () => ({ port: 1, pid: 1, launcherPid: 0, protocol: 1 }), now: () => Date.parse('2026-11-04T12:00:30Z'), alive: () => true });
    expect(svc.state().run).toMatchObject({ status: 'running', step: 3 });
    expect(svc.state().run).not.toHaveProperty('pid');
  });
});

describe('T-184: POST /api/update', () => {
  let srv: RunningServer | null = null;
  afterEach(async () => {
    await srv?.close();
    srv = null;
  });

  it('409 with what is wrong, 202 with the state; the state of the board carries it', async () => {
    const r = rig();
    await r.svc.check();
    const home = tmp();
    srv = await startServer({ root: null, port: 0, staticDir: null, recentFile: path.join(home, 'recent.json'), settingsFile: path.join(home, 'settings.json'), log: () => {}, watch: false, update: r.svc });
    const post = (body: unknown) => fetch(`${srv!.url}/api/update`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const state = (await (await fetch(`${srv.url}/api/state`)).json()) as { update?: UpdateState };
    expect(state.update?.available?.version).toBe('0.2.0');
    put(r.dir, 'README.md', 'моя правка\n');
    const refused = await post({ version: '0.2.0' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'QED не обновлён до 0.2.0', details: ['В папке QED изменены файлы: README.md → сохрани правки отдельно или обнови вручную'] });
    sh(r.dir, 'checkout', '--', '.');
    const ok = await post({ version: '0.2.0' });
    expect(ok.status).toBe(202);
    expect(((await ok.json()) as UpdateState).run).toMatchObject({ status: 'running', to: '0.2.0' });
    expect(r.started).toHaveLength(1);
    r.svc.stop();
    expect(fs.existsSync(r.file)).toBe(true);
  });
});
