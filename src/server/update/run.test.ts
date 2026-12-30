import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { UpdateFileRun } from './file.js';
import { gitIn } from './local.js';
import { DIST_BACKUP, HEALTH_WAIT_MS, lastLine, restoreDist, runUpdate, type Health, type UpdateArgs, type UpdateDeps } from './run.js';
import { head, makeFolder, makeOrigin, put, sh, tagAt, type ReleaseShape } from './testkit.js';

interface World {
  dir: string;
  origin: string;
  args: UpdateArgs;
  deps: UpdateDeps;
  calls: string[];
  releaseEnvs: Array<Record<string, string>>;
  runs: UpdateFileRun[];
  /** what /api/health answers, in turn (the last one repeats); null — no server */
  healths: Array<Health | null>;
  releaseCode: number;
}

/** The QED folder at v0.1.0 with `dist` of 0.1.0, an update to v0.2.0 with fake processes and a fake clock. */
function world(shape: ReleaseShape = {}, args: Partial<UpdateArgs> = {}): World {
  const origin = makeOrigin(shape);
  const dir = makeFolder(origin);
  put(dir, 'dist/cli.js', 'old\n');
  const w: World = { dir, origin, calls: [], releaseEnvs: [], runs: [], healths: [], releaseCode: 0 } as unknown as World;
  w.args = { id: '2026-11-04T12:00:00.000Z', root: dir, port: 4242, from: '0.1.0', to: '0.2.0', tag: 'v0.2.0', serverPid: 100, launcherPid: 50, protocol: 1, project: 'C:/proj', keeps: true, close: false, ...args };
  let clock = 0;
  let h = 0;
  w.deps = {
    git: gitIn(dir),
    release: async (env) => {
      w.releaseEnvs.push({ ...env });
      w.calls.push(`release ${env.QED_RELEASE_HEAD?.slice(0, 7)} ${env.QED_TASK} install=${env.QED_RELEASE_INSTALL}`);
      if (w.releaseCode !== 0) return { code: w.releaseCode, out: '::step Сборка\nсборка упала: tsc' };
      // the release script's swap: the old build to its backup, the new one in place
      fs.renameSync(path.join(dir, 'dist'), path.join(dir, DIST_BACKUP));
      put(dir, 'dist/cli.js', 'new\n');
      return { code: 0, out: '::step Подмена сборки\nновая сборка на месте' };
    },
    install: async () => {
      w.calls.push(`install ${fs.readFileSync(path.join(dir, 'dist', 'cli.js'), 'utf8').trim()}`);
      return { code: 0, out: '' };
    },
    openProject: async (root) => {
      w.calls.push(`open ${root}`);
      return null;
    },
    shutdown: async (keep) => {
      w.calls.push(`shutdown keep=${keep}`);
      return { kept: keep, live: 0 };
    },
    health: async () => {
      const r = w.healths[Math.min(h, w.healths.length - 1)] ?? null;
      h++;
      return r;
    },
    alive: () => false,
    kill: (pid) => {
      w.calls.push(`kill ${pid}`);
    },
    launch: () => {
      w.calls.push('launch');
      return null;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: () => undefined,
    write: (run) => w.runs.push({ ...run }),
    pid: 777,
  };
  return w;
}

const newServer: Health = { version: '0.2.0', pid: 200, live: 2 };
const oldServer: Health = { version: '0.1.0', pid: 100, live: 2 };

describe('T-184: the update of QED, step by step', () => {
  it('goes fast-forward, builds the new version, restarts keeping the sessions', async () => {
    const w = world();
    const before = head(w.dir);
    w.healths = [oldServer, null, newServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run).toMatchObject({ status: 'updated', from: '0.1.0', to: '0.2.0', step: 3, kept: true });
    expect(run).not.toHaveProperty('pid');
    expect(head(w.dir)).toBe(tagAt(w.origin, 'v0.2.0'));
    // the project the board had open is open again before the boards hear «updated»
    expect(w.calls).toEqual([`release ${tagAt(w.origin, 'v0.2.0').slice(0, 7)} update install=1`, 'shutdown keep=true', 'launch', 'open C:/proj']);
    expect(w.releaseEnvs[0]).toMatchObject({ QED_RELEASE_BASE: before, QED_RELEASE_HEAD: tagAt(w.origin, 'v0.2.0') });
    expect(w.runs.map((r) => `${r.status} ${r.step}`)).toEqual(['running 1', 'running 1', 'running 2', 'running 3', 'updated 3']);
    expect(w.runs[0].pid).toBe(777);
  });

  it('a failed build: the folder goes back to its commit, the server is never touched', async () => {
    const w = world();
    const before = head(w.dir);
    w.releaseCode = 1;
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe('failed');
    expect(run.step).toBe(2);
    expect(run.error).toBe('Сборка версии 0.2.0 не прошла: сборка упала: tsc → подробности в ~/.qed/update.log');
    expect(head(w.dir)).toBe(before);
    expect(w.calls.some((c) => c.startsWith('shutdown') || c === 'launch')).toBe(false);
    expect(fs.readFileSync(path.join(w.dir, 'dist', 'cli.js'), 'utf8')).toBe('old\n');
  });

  it('the new version does not come up: the old build, commit and install back, QED started again', async () => {
    const w = world();
    const before = head(w.dir);
    // the new server never answers, then (after the rollback) the old one does
    w.healths = [null];
    const deps = { ...w.deps };
    let launches = 0;
    deps.launch = () => {
      launches++;
      w.calls.push('launch');
      if (launches === 2) w.healths = [oldServer];
      return null;
    };
    const run = await runUpdate(w.args, deps);
    expect(run.status).toBe('failed');
    expect(run.error).toBe(`Новая версия не ответила за ${HEALTH_WAIT_MS / 1000} с → открой журнал сервера через значок у часов`);
    expect(head(w.dir)).toBe(before);
    expect(fs.readFileSync(path.join(w.dir, 'dist', 'cli.js'), 'utf8')).toBe('old\n');
    expect(fs.existsSync(path.join(w.dir, DIST_BACKUP))).toBe(false);
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown keep=true', 'launch', 'install old', 'launch', 'open C:/proj']);
  });

  it('own changes: refused at the first step, nothing changes', async () => {
    const w = world();
    put(w.dir, 'README.md', 'моя правка\n');
    const before = head(w.dir);
    const run = await runUpdate(w.args, w.deps);
    expect(run).toMatchObject({ status: 'failed', step: 1 });
    expect(run.error).toMatch(/^В папке QED изменены файлы: README\.md →/);
    expect(head(w.dir)).toBe(before);
    expect(w.calls).toEqual([]);
  });

  it.each([false, true])('preserves local lockfile edits, staged=%s', async staged => {
    const w = world();
    const before = head(w.dir);
    const contents = '{"edited":true}\n';
    put(w.dir, 'package-lock.json', contents);
    if (staged) sh(w.dir, 'add', 'package-lock.json');
    const status = sh(w.dir, 'status', '--porcelain');
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('package-lock.json');
    expect(head(w.dir)).toBe(before);
    expect(sh(w.dir, 'status', '--porcelain')).toBe(status);
    expect(fs.readFileSync(path.join(w.dir, 'package-lock.json'), 'utf8')).toBe(contents);
    expect(w.calls).toEqual([]);
  });

  it('will not roll back over staged changes made while building', async () => {
    const w = world();
    w.deps.release = async () => {
      put(w.dir, 'package-lock.json', 'my change');
      sh(w.dir, 'add', 'package-lock.json');
      return { code: 1, out: 'failed' };
    };
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Откат не полный');
    expect(sh(w.dir, 'show', ':package-lock.json')).toBe('my change');
    expect(fs.readFileSync(path.join(w.dir, 'package-lock.json'), 'utf8')).toBe('my change');
    expect(w.calls).toEqual([]);
  });

  it('pins the checked source and target even if origin points elsewhere', async () => {
    const w = world({}, { source: 'other/fork', expectedTarget: 'different' });
    sh(w.dir, 'config', 'url.' + w.origin.replace(/\\/g, '/') + '.insteadOf', 'https://github.com/other/fork.git');
    sh(w.dir, 'remote', 'remove', 'origin');
    const before = head(w.dir);
    const run = await runUpdate(w.args, w.deps);
    expect(run.error).toContain('Выпуск изменился');
    expect(head(w.dir)).toBe(before);
    expect(w.calls).toEqual([]);
  });

  it('another node-pty: closing the sessions not agreed — refused while sessions live', async () => {
    const w = world({ pty: '2.0.0' });
    w.healths = [oldServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe('failed');
    expect(run.error).toBe('Обновление закроет сессии (2) → нажми «Обновить» ещё раз и согласись закрыть их');
    expect(w.calls).toEqual([]);
  });

  it('another node-pty, agreed: a full stop before the build, the sessions are not kept', async () => {
    const w = world({ pty: '2.0.0' }, { close: true });
    w.healths = [newServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run).toMatchObject({ status: 'updated', kept: false });
    expect(w.calls).toEqual(['shutdown keep=false', expect.stringMatching(/^release /), 'launch', 'open C:/proj']);
  });

  it('T-383: any dependency change on Windows refuses without consent while sessions live', async () => {
    const refused = world({ dep: '2.0.0' });
    refused.deps.platform = 'win32';
    refused.healths = [oldServer];
    const r1 = await runUpdate(refused.args, refused.deps);
    expect(r1.status).toBe('failed');
    expect(r1.error).toBe('Обновление закроет сессии (2) → нажми «Обновить» ещё раз и согласись закрыть их');
    expect(refused.calls).toEqual([]);
  });

  it('T-383: any dependency change on Windows stops fully before build with consent and passes QED_RELEASE_BASE', async () => {
    const agreed = world({ dep: '2.0.0' }, { close: true });
    const before = head(agreed.dir);
    agreed.deps.platform = 'win32';
    agreed.healths = [oldServer, newServer];
    const r2 = await runUpdate(agreed.args, agreed.deps);
    expect(r2).toMatchObject({ status: 'updated', kept: false });
    expect(agreed.calls).toEqual(['shutdown keep=false', expect.stringMatching(/^release /), 'launch', 'open C:/proj']);
    expect(agreed.releaseEnvs[0]).toMatchObject({ QED_RELEASE_BASE: before });
  });

  it('T-383: non-pty dependency change on Linux keeps sessions without full stop before build', async () => {
    const w = world({ dep: '2.0.0' });
    w.deps.platform = 'linux';
    w.healths = [oldServer, null, newServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run).toMatchObject({ status: 'updated', kept: true });
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown keep=true', 'launch', 'open C:/proj']);
  });

  it('another node-pty, download fails before the swap: leave working packages intact and restart the old server', async () => {
    const w = world({ pty: '2.0.0' }, { close: true });
    const before = head(w.dir);
    put(w.dir, 'node_modules/sentinel', 'installed');
    w.deps.release = async () => {
      w.calls.push('release offline');
      return { code: 1, out: 'npm ci offline' };
    };
    w.healths = [oldServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run).toMatchObject({ status: 'failed', step: 2 });
    expect(head(w.dir)).toBe(before);
    expect(fs.readFileSync(path.join(w.dir, 'node_modules/sentinel'), 'utf8')).toBe('installed');
    expect(w.calls).toEqual(['shutdown keep=false', 'release offline', 'launch', 'open C:/proj']);
  });

  it.each(['install', 'health', 'success'])('retains the actual previous packages until restart, outcome %s', async outcome => {
    const w = world({ pty: '2.0.0' }, { close: true });
    const release = w.deps.release;
    let backup = '';
    put(w.dir, 'node_modules/sentinel', 'old');
    put(w.dir, 'dist.tmp-packages-other/sentinel', 'other');
    w.deps.release = async env => {
      backup = path.join(w.dir, env.QED_RELEASE_PACKAGES_BACKUP);
      fs.renameSync(path.join(w.dir, 'node_modules'), backup);
      put(w.dir, 'node_modules/sentinel', 'new');
      const result = await release(env);
      return outcome === 'install' ? { code: 1, out: 'install failed' } : result;
    };
    w.healths = [oldServer, outcome === 'success' ? newServer : oldServer];
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe(outcome === 'success' ? 'updated' : 'failed');
    expect(fs.readFileSync(path.join(w.dir, 'node_modules/sentinel'), 'utf8')).toBe(outcome === 'success' ? 'new' : 'old');
    expect(fs.readFileSync(path.join(w.dir, 'dist.tmp-packages-other/sentinel'), 'utf8')).toBe('other');
    expect(backup).toContain('dist.tmp-packages-');
    expect(fs.existsSync(backup)).toBe(false);
  });

  it.each([null, { ...oldServer, live: -1 }])('refuses a full stop without reliable session counts: %j', async health => {
    const w = world({ pty: '2.0.0' });
    w.healths = [health];
    expect(await runUpdate(w.args, w.deps)).toMatchObject({ status: 'failed', step: 1 });
    expect(w.calls).toEqual([]);
  });

  it.each([null, oldServer])('checks again after a protocol-changing build: %j', async health => {
    const w = world({ protocol: 2 });
    w.healths = [{ ...oldServer, live: 0 }, health];
    const before = head(w.dir);
    expect(await runUpdate(w.args, w.deps)).toMatchObject({ status: 'failed', step: 3 });
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'install old']);
    expect(head(w.dir)).toBe(before);
  });

  it.each([null, { kept: true, live: 1 }])('aborts on a refusal or a session at shutdown even when requesting keep: %j', async reply => {
    const w = world({ protocol: 2 });
    w.healths = [{ ...oldServer, live: 0 }];
    w.deps.alive = () => true;
    w.deps.shutdown = async (keep, guard) => {
      w.calls.push(`shutdown ${keep} ${guard}`);
      return reply;
    };
    expect(await runUpdate(w.args, w.deps)).toMatchObject({ status: 'failed', step: 3 });
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown true idle', 'install old']);
  });

  it('never forces shutdown when a guarded server stays alive', async () => {
    const w = world();
    w.healths = [oldServer];
    w.deps.alive = () => true;
    w.deps.shutdown = async (keep, guard) => {
      w.calls.push(`shutdown ${keep} ${guard}`);
      return { kept: true, live: 2 };
    };
    expect(await runUpdate(w.args, w.deps)).toMatchObject({ status: 'failed', step: 3 });
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown true keep', 'install old']);
  });

  it('does not close a new conversation during rollback when the server reports an unexpected version', async () => {
    const w = world();
    w.healths = [oldServer, { ...newServer, version: '0.1.1' }];
    const run = await runUpdate(w.args, w.deps);
    expect(run.error).toContain('Откат приостановлен');
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown keep=true', 'launch']);
    expect(fs.existsSync(path.join(w.dir, DIST_BACKUP))).toBe(true);
  });

  it('with consent the old server that accepted shutdown but will not exit is killed', async () => {
    const w = world({}, { close: true });
    w.healths = [newServer];
    let alive = true;
    w.deps.alive = (pid) => pid === 100 && alive;
    w.deps.kill = (pid) => {
      w.calls.push(`kill ${pid}`);
      alive = false;
    };
    const run = await runUpdate(w.args, w.deps);
    expect(run.status).toBe('updated');
    expect(w.calls).toEqual([expect.stringMatching(/^release /), 'shutdown keep=true', 'kill 100', 'launch', 'open C:/proj']);
  });
});

describe('T-184: putting the build back', () => {
  it('the whole dist, or only the interface, from the backup the release left', () => {
    const w = world();
    fs.renameSync(path.join(w.dir, 'dist'), path.join(w.dir, DIST_BACKUP));
    put(w.dir, 'dist/cli.js', 'new\n');
    expect(restoreDist(w.dir)).toBe('');
    expect(fs.readFileSync(path.join(w.dir, 'dist', 'cli.js'), 'utf8')).toBe('old\n');
    expect(fs.readdirSync(w.dir).filter((f) => f.startsWith('dist'))).toEqual(['dist']);
    expect(restoreDist(w.dir)).toBe('');
  });

  it('the last line of a command, without the marks of the release script', () => {
    expect(lastLine('::step Сборка\nошибка tsc\n::step x\n')).toBe('ошибка tsc');
    expect(lastLine('::note Перезапусти QED')).toBe('Перезапусти QED');
    expect(lastLine('')).toBe('без вывода');
  });

  it('T-424: makeFolder clones with core.autocrlf=false so untouched files stay LF and git status stays clean', () => {
    const dir = makeFolder(makeOrigin({ dep: '2.0.0' }));
    expect(sh(dir, 'config', '--local', 'core.autocrlf')).toBe('false');
    for (const file of ['.gitignore', 'README.md', 'package.json', 'package-lock.json']) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(content, `${file} must not contain CRLF`).not.toContain('\r');
    }
    expect(sh(dir, 'status', '--porcelain')).toBe('');
  });
});
