/**
 * The update's own process (T-184): `node dist/server/update/update-main.js '<UpdateArgs as JSON>'`, started by the
 * server through a relay that exits at once (`startUpdateProcess`) — no living parent, so the restart of the server and
 * of QED.exe never takes it along. Its folder is the home folder: `dist` it runs from is renamed under it by the build.
 * Every module it needs is loaded at its start (no `import()` later): the files of `dist` are another version after the
 * swap. Nothing here loads node-pty — its file must be free for npm.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { settingsPath } from '../../shared/settings.js';
import { killChild, killProcess, pidAlive } from '../proc.js';
import { launchServer, loopback } from '../relaunch.js';
import { restartFiles, saveRestartProject } from '../restart-files.js';
import { updateFile, updateLog, writeUpdateRun } from './file.js';
import { gitIn } from './local.js';
import { runUpdate, type Cmd, type Health, type UpdateArgs, type UpdateDeps } from './run.js';

// a program is looked for on PATH only, never in the current folder first (T-128) — for every child of this process
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const LOG_MAX_BYTES = 1024 * 1024;

function parseArgs(raw: string | undefined): UpdateArgs | null {
  try {
    const a = JSON.parse(raw ?? '') as UpdateArgs;
    const ok =
      typeof a.id === 'string' &&
      typeof a.root === 'string' &&
      path.isAbsolute(a.root) &&
      Number.isInteger(a.port) &&
      a.port > 0 &&
      typeof a.from === 'string' &&
      typeof a.to === 'string' &&
      /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(a.tag) &&
      Number.isInteger(a.serverPid) &&
      Number.isInteger(a.launcherPid) &&
      Number.isInteger(a.protocol);
    return ok ? { ...a, serverAt: typeof a.serverAt === 'number' && Number.isFinite(a.serverAt) ? a.serverAt : 0, keeps: a.keeps === true, close: a.close === true, project: typeof a.project === 'string' && path.isAbsolute(a.project) ? a.project : '' } : null;
  } catch {
    return null;
  }
}

function openLog(file: string): (line: string) => void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // one update's lines are what matters: a long log starts over
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) fs.rmSync(file, { force: true });
  } catch {
    /* the log is a help, never a reason to stop */
  }
  return (line) => {
    try {
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* same */
    }
  };
}

/** A child to its end: its output kept, its time limited. */
function runCmd(cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; onLine?: (l: string) => void }): Promise<Cmd> {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, out: (e as Error).message });
      return;
    }
    let done = false;
    const finish = (code: number, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: `${out}${extra}` });
    };
    const timer = setTimeout(() => {
      killChild(child);
      finish(-1, `\nне закончилась за ${Math.round(o.timeoutMs / 60_000)} мин`);
    }, o.timeoutMs);
    const take = (b: Buffer) => {
      const s = b.toString('utf8');
      out += s;
      if (o.onLine) for (const l of s.split(/\r?\n/)) if (l.trim()) o.onLine(l.trimEnd());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => finish(-1, `\n${e.message}`));
    child.on('close', (code) => finish(code ?? -1));
  });
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

function deps(a: UpdateArgs, log: (l: string) => void): UpdateDeps {
  const node = process.execPath;
  return {
    git: gitIn(a.root),
    release: (env) =>
      runCmd(node, [path.join(a.root, 'scripts', 'release.mjs')], {
        cwd: a.root,
        env: { ...process.env, ...env },
        timeoutMs: 20 * 60_000,
        onLine: (l) => log(`  ${l}`),
      }),
    install: () => runCmd(node, [path.join(a.root, 'dist', 'cli.js'), 'install'], { cwd: a.root, timeoutMs: 5 * 60_000 }),
    openProject: async (root) => {
      const st = await loopback(a.port, 'GET', '/api/state', 30_000);
      const open = (st?.body as { repo?: { root?: unknown } | null } | null)?.repo?.root;
      if (typeof open === 'string' && samePath(open, root)) return null;
      const r = await loopback(a.port, 'POST', '/api/repos', 60_000, { path: root });
      if (!r) return 'сервер не ответил';
      return r.status === 200 ? null : String((r.body as { error?: unknown } | null)?.error ?? `HTTP ${r.status}`);
    },
    shutdown: async (keep, guard) => {
      const query = new URLSearchParams();
      if (keep) query.set('keep', '1');
      if (guard) query.set('guard', guard);
      const r = await loopback(a.port, 'POST', `/api/shutdown?${query}`, 10_000);
      const b = r?.status === 202 ? (r.body as Record<string, unknown> | null) : null;
      if (!b || b.ok !== true || typeof b.live !== 'number' || !Number.isSafeInteger(b.live) || b.live < 0) return null;
      return { kept: b.kept === true, live: b.live };
    },
    health: async (): Promise<Health | null> => {
      const r = await loopback(a.port, 'GET', '/api/health', 2_000);
      const b = r?.status === 200 ? (r.body as Record<string, unknown> | null) : null;
      if (!b || b.app !== 'qed' || typeof b.version !== 'string' || typeof b.pid !== 'number') return null;
      if (typeof b.live !== 'number' || !Number.isSafeInteger(b.live) || b.live < 0) return null;
      return { version: b.version, pid: b.pid, live: b.live };
    },
    alive: (pid) => pidAlive(pid),
    kill: async (pid, at) => {
      await killProcess(pid, at);
    },
    launch: () => {
      try {
        saveRestartProject(restartFiles(settingsPath(), a.port).project, a.project || null);
      } catch (e) {
        log(`открытый проект не сохранён для перезапуска: ${(e as Error).message}`);
      }
      return launchServer(a);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log,
    write: (run) => writeUpdateRun(updateFile(), run),
    pid: process.pid,
  };
}

async function main(): Promise<number> {
  const log = openLog(updateLog());
  const a = parseArgs(process.argv[2]);
  if (!a) {
    log(`обновление не запущено: непонятные данные запуска ${String(process.argv[2]).slice(0, 200)}`);
    return 2;
  }
  const run = await runUpdate(a, deps(a, log));
  return run.status === 'updated' ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    try {
      fs.appendFileSync(updateLog(), `${new Date().toISOString()} ошибка процесса обновления: ${(e as Error)?.stack ?? String(e)}\n`);
    } catch {
      /* nothing more to do */
    }
    process.exitCode = 1;
  },
);
