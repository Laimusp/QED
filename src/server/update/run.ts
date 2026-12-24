/**
 * The update of QED (T-184) — its own process, started by the server through a relay (`startUpdate`): it outlives the
 * server it restarts. Three steps, each told in `~/.qed/update.json`:
 *   1. «Скачиваю» — git fetch of the release's tag, the checks once more, fast-forward of the QED folder to it;
 *   2. «Собираю» — scripts/release.mjs of the new version: a build in a temporary folder, a check of the new server on a
 *      free port, the swap of `dist`, `qed install` (QED.exe, hooks, skills);
 *   3. «Перезапускаю» — POST /api/shutdown?keep=1 (the sessions of Claude stay in the terminal holder, T-173), the old
 *      server and QED.exe exit, a new QED.exe --autostart starts the new server, it takes the sessions back.
 * A release with another node-pty: the server stops fully before the build (npm cannot replace a loaded native file) —
 * the sessions close, the person agreed to it on the board.
 * Anything wrong → the version before goes back: `dist` from its backup, the folder to its commit, the packages and
 * `qed install` of that version, QED started again. Never `process.exit` here: `update-main.ts` owns the process.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UpdateRun } from '../../shared/api.js';
import { publicRun, type UpdateFileRun } from './file.js';
import { fetchTag, gitWhy, inspect, localChanges, type Git, type Inspection } from './local.js';

export interface UpdateArgs {
  /** when the update began (ISO): its id */
  id: string;
  /** the QED folder (the package root: dist/, scripts/, package.json) */
  root: string;
  port: number;
  /** the running version */
  from: string;
  /** the release's version and tag */
  to: string;
  tag: string;
  /** Pin both the repository and the commit checked at the click. */
  source?: string;
  expectedTarget?: string;
  /** the server to restart */
  serverPid: number;
  /** ms: a moment the server surely ran — it wrote these args itself; 0 — unknown: it is never killed (T-198) */
  serverAt?: number;
  /** QED.exe that runs the server — the new one starts once it is gone; 0 — the server runs without it */
  launcherPid: number;
  /** PTY_HOST_PROTOCOL of the running server */
  protocol: number;
  /**
   * the project open on the board ('' — none): the restarted server opens it again — QED.exe starts it without one, and
   * a QED folder that is no project leaves the board on the folder picker
   */
  project: string;
  /** the server keeps the sessions in the terminal holder through a restart */
  keeps: boolean;
  /** the person agreed to close the sessions */
  close: boolean;
}

export interface Health {
  version: string;
  pid: number;
  live: number;
}

export interface Cmd {
  code: number;
  /** stdout and stderr together */
  out: string;
}

export interface UpdateDeps {
  git: Git;
  /** `node scripts/release.mjs` in the QED folder with these extra env values */
  release(env: Record<string, string>): Promise<Cmd>;
  /** `node dist/cli.js install` */
  install(): Promise<Cmd>;
  /** the server opens this project unless it has it open (GET /api/state, POST /api/repos); null — done, else why not */
  openProject(root: string): Promise<string | null>;
  /** Without consent the server must check for sessions at shutdown, even if the build took minutes. */
  shutdown(keep: boolean, guard?: 'idle' | 'keep'): Promise<{ kept: boolean; live: number } | null>;
  health(): Promise<Health | null>;
  alive(pid: number): boolean;
  /** stops a process that would not stop by itself — only the one that ran under `pid` at `at` (T-198) */
  kill(pid: number, at: number): Promise<void> | void;
  /** QED.exe --autostart (or `qed serve` without it); null — started, else why not */
  launch(): string | null;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  write(run: UpdateFileRun): void;
  /** this process's pid, in the file: a run whose process is gone is over */
  pid: number;
  /** `process.platform` (default — this process's platform) */
  platform?: NodeJS.Platform;
}

/** The new server answers with the new version within this long after the restart, or the old one comes back. */
export const HEALTH_WAIT_MS = 90_000;
/** The old server exits within this long after its shutdown, or it is stopped. */
export const SERVER_EXIT_MS = 30_000;
/** QED.exe closes itself within this long after its server went (exit code 0, `QED.cs` OnServerExited). */
export const LAUNCHER_EXIT_MS = 15_000;
const POLL_MS = 500;
/**
 * Between «Перезапускаю · 3 из 3» in the file and the server's shutdown: the server reads the file every 700 ms
 * (UPDATE_POLL_MS) — without the pause the boards lose it with the connection and stay on «Собираю».
 */
export const RESTART_TELL_MS = 1_500;

/** Backups the release script leaves for its task «update» (`QED_TASK=update`): the whole build, the interface alone. */
export const DIST_BACKUP = 'dist.tmp-old-update';
export const UI_BACKUP = 'dist.tmp-ui-old-update';

class Stop extends Error {}

export async function runUpdate(a: UpdateArgs, d: UpdateDeps): Promise<UpdateRun> {
  const run: UpdateFileRun = { id: a.id, from: a.from, to: a.to, status: 'running', step: 1, pid: d.pid };
  const write = () => {
    try {
      d.write(run);
    } catch (e) {
      d.log(`update.json не записан: ${(e as Error).message}`);
    }
  };
  const step = (n: number, line: string) => {
    run.step = n;
    d.log(line);
    write();
  };
  const fail = (why: string): never => {
    throw new Stop(why);
  };
  const finish = (status: 'updated' | 'failed', error?: string): UpdateRun => {
    run.status = status;
    if (error) run.error = error;
    run.ended = new Date(d.now()).toISOString();
    delete run.pid;
    d.log(status === 'updated' ? `QED обновлён до ${a.to}` : `не обновился: ${error}`);
    write();
    return publicRun(run);
  };

  write();
  d.log(`обновление ${a.from} → ${a.to} (${a.tag}), папка ${a.root}, порт ${a.port}`);
  /** how far it went: what has to be undone */
  let prev = '';
  let movedTo = '';
  let built = false;
  const packagesBackup = `dist.tmp-packages-${randomUUID().replaceAll('-', '')}`;
  let stopped = false;
  let restarted = false;
  try {
    // ---- 1. Скачиваю ----
    step(1, 'шаг 1: скачиваю выпуск');
    const dirty = await localChanges(d.git);
    if (dirty) fail(dirty);
    const whyFetch = await fetchTag(d.git, a.tag, a.source);
    if (whyFetch) fail(`Версия ${a.to} не скачалась: ${whyFetch} → проверь интернет и нажми «Обновить» ещё раз`);
    const insp: Inspection = await inspect(a.root, d.git, { tag: a.tag, version: a.to }, { node: process.versions.node, protocol: a.protocol, platform: d.platform }, a.source);
    if (insp.blocked.length) fail(insp.blocked.join('\n'));
    if (!insp.target) fail(`Тега ${a.tag} нет в скачанном → нажми «Обновить» ещё раз`);
    if (a.expectedTarget && insp.target !== a.expectedTarget) fail('Выпуск изменился после проверки → проверь обновления ещё раз');
    const fullStop = insp.fullStop;
    const closes = fullStop || insp.protocol || !a.keeps;
    const health = await d.health();
    if (closes && !a.close) requireIdle(health);
    let live = health?.live ?? 0;
    prev = insp.head;
    const changed = await checkCopy(d.git, prev);
    if (changed) fail(changed);
    if (insp.target !== prev) {
      const ff = await d.git(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', insp.target]);
      if (ff.code !== 0) fail(`git не перемотал папку QED к версии ${a.to}: ${gitWhy(ff)} → открой журнал обновления`);
      movedTo = insp.target;
      d.log(`папка QED перемотана: ${prev.slice(0, 7)} → ${insp.target.slice(0, 7)}`);
    }

    // ---- 2. Собираю ----
    step(2, 'шаг 2: собираю новую версию');
    if (fullStop) {
      d.log(
        insp.nodePty
          ? 'новая версия меняет node-pty: сервер выключается до сборки, сессии закрываются'
          : 'новая версия меняет зависимости: на Windows сервер выключается до сборки, сессии закрываются',
      );
      live = Math.max(live, (await stopServer(a, d, false, closes)).live);
      stopped = true;
    }
    const preBuild = await checkCopy(d.git, insp.target);
    if (preBuild) fail(preBuild);
    removeBackups(a.root);
    let rel: Cmd;
    try {
      rel = await d.release({
        QED_RELEASE_ROOT: a.root,
        QED_RELEASE_BASE: prev,
        QED_RELEASE_HEAD: insp.target,
        QED_TASK: 'update',
        QED_RELEASE_INSTALL: '1',
        QED_RELEASE_PACKAGES_BACKUP: packagesBackup,
      });
    } finally {
      built = fs.existsSync(path.join(a.root, DIST_BACKUP)) || fs.existsSync(path.join(a.root, UI_BACKUP));
    }
    if (rel.code !== 0) {
      d.log(`сборка не прошла (код ${rel.code}):\n${tail(rel.out, 30)}`);
      fail(`Сборка версии ${a.to} не прошла: ${lastLine(rel.out)} → подробности в ~/.qed/update.log`);
    }
    const afterBuild = await checkCopy(d.git, insp.target);
    if (afterBuild) fail(afterBuild);
    d.log(`сборка: ${lastLine(rel.out)}`);

    // ---- 3. Перезапускаю ----
    step(3, 'шаг 3: перезапускаю QED');
    await d.sleep(RESTART_TELL_MS);
    let kept = false;
    if (!stopped) {
      const shutdown = await stopServer(a, d, true, closes);
      kept = shutdown.kept;
      live = Math.max(live, shutdown.live);
      stopped = true;
    }
    restarted = true;
    const why = d.launch();
    if (why) fail(`QED не запустился: ${why} → запусти QED ярлыком`);
    const up = await waitHealth(d, (h) => h.version === a.to, HEALTH_WAIT_MS);
    if (!up) fail(`Новая версия не ответила за ${HEALTH_WAIT_MS / 1000} с → открой журнал сервера через значок у часов`);
    await reopen(a, d);
    // with no session running there was nothing to keep: the board says nothing of them
    if (live > 0) run.kept = kept && !fullStop && !insp.protocol;
    try {
      fs.rmSync(path.join(a.root, packagesBackup), { recursive: true, force: true });
    } catch (e) {
      d.log(`прежние пакеты остались в ${packagesBackup}: ${(e as Error).message}`);
    }
    return finish('updated');
  } catch (e) {
    const why = e instanceof Stop ? e.message : `ошибка обновления: ${(e as Error)?.stack ?? String(e)}`;
    if (!(e instanceof Stop)) d.log(why);
    const back = await rollBack(a, d, { prev, movedTo, built, packagesBackup, stopped, restarted });
    return finish('failed', back ? `${why}\n${back}` : why);
  }
}

function requireIdle(status: { live: number } | null): void {
  if (!status || !Number.isSafeInteger(status.live) || status.live < 0) {
    throw new Stop('Не удалось проверить открытые сессии → повтори обновление');
  }
  if (status.live > 0) throw new Stop(`Обновление закроет сессии (${status.live}) → нажми «Обновить» ещё раз и согласись закрыть их`);
}

/**
 * Asks the server to stop (keep — a restart with the sessions kept) and waits for it, then for QED.exe that ran it: a
 * new QED.exe finds the old one's lock taken and steps aside otherwise.
 */
async function stopServer(a: UpdateArgs, d: UpdateDeps, keep: boolean, closes: boolean) {
  const guard = a.close ? undefined : closes ? 'idle' : 'keep';
  if (guard === 'idle') requireIdle(await d.health());
  const r = await d.shutdown(keep, guard);
  if (!r) throw new Stop('Сервер не подтвердил выключение → проверь открытые сессии и повтори обновление');
  if (guard && (guard === 'idle' || !r.kept)) requireIdle(r);
  d.log(`сервер выключается${keep ? (r.kept ? ', сессии остаются в держателе' : ', держателя нет — сессии закроются') : ''}`);
  if (!(await waitGone(d, a.serverPid, SERVER_EXIT_MS))) {
    if (!a.close) throw new Stop('Сервер остался запущен → проверь открытые сессии и повтори обновление');
    d.log(`сервер (процесс ${a.serverPid}) не вышел за ${SERVER_EXIT_MS / 1000} с — останавливаю`);
    await d.kill(a.serverPid, a.serverAt ?? 0);
    await waitGone(d, a.serverPid, 5_000);
  }
  if (a.launcherPid > 0 && !(await waitGone(d, a.launcherPid, LAUNCHER_EXIT_MS))) d.log(`QED.exe (процесс ${a.launcherPid}) не закрылся за ${LAUNCHER_EXIT_MS / 1000} с`);
  return r;
}

/** The project the board had open, open again on the server that came up (its failure costs the person one click). */
async function reopen(a: UpdateArgs, d: UpdateDeps): Promise<void> {
  if (!a.project) return;
  const why = await d.openProject(a.project);
  d.log(why ? `проект не открыт снова: ${why}` : `открыт снова проект ${a.project}`);
}

async function waitGone(d: UpdateDeps, pid: number, ms: number): Promise<boolean> {
  if (!pid) return true;
  const until = d.now() + ms;
  while (d.alive(pid)) {
    if (d.now() >= until) return false;
    await d.sleep(POLL_MS);
  }
  return true;
}

async function waitHealth(d: UpdateDeps, ok: (h: Health) => boolean, ms: number): Promise<Health | null> {
  const until = d.now() + ms;
  for (;;) {
    const h = await d.health();
    if (h && ok(h)) return h;
    if (d.now() >= until) return null;
    await d.sleep(POLL_MS);
  }
}

/** Removes what an earlier update left in the backups' places: after the release, a backup there is this one's. */
function removeBackups(root: string): void {
  for (const b of [DIST_BACKUP, UI_BACKUP]) fs.rmSync(path.join(root, b), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

interface Progress {
  prev: string;
  movedTo: string;
  built: boolean;
  packagesBackup: string;
  stopped: boolean;
  restarted: boolean;
}

/** In particular, reset --keep alone could lose staged changes made while the build was running. */
async function checkCopy(git: Git, expected: string): Promise<string | null> {
  const head = await git(['rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0 || head.stdout.trim() !== expected) return 'В папке QED сменилась версия → проверь изменения вручную';
  return localChanges(git);
}

/**
 * Puts the version before back as far as the update got: the new server (if one started) stops, `dist` from its backup,
 * the folder to its commit, the packages and `qed install` of that version, QED started again. '' — nothing to say;
 * else a line for the person about what did not go back.
 */
async function rollBack(a: UpdateArgs, d: UpdateDeps, p: Progress): Promise<string> {
  const left: string[] = [];
  const packages = path.join(a.root, p.packagesBackup);
  if (p.restarted) {
    // the new server (or QED.exe restarting it) may be up: it goes before its files are swapped back
    const h = await d.health();
    // it answered just now: the process under its pid is it, unless one started after this moment
    const at = d.now();
    if (h) {
      if (!a.close && h.live !== 0) return 'Откат приостановлен: на сервере есть открытые сессии';
      // When rolling back node_modules on Windows, stop the terminal holder too so node-pty DLL is not held.
      const shutdown = await d.shutdown(!fs.existsSync(packages), a.close ? undefined : 'idle');
      if (!shutdown || (!a.close && shutdown.live !== 0)) return 'Откат приостановлен: сервер не подтвердил безопасное выключение';
      if (!(await waitGone(d, h.pid, SERVER_EXIT_MS))) {
        if (!a.close) return 'Откат приостановлен: сервер остался запущен';
        await d.kill(h.pid, at);
      }
    }
  }
  // Only an actual swap leaves this attempt's backup. A failed download leaves node_modules untouched.
  if (fs.existsSync(packages)) {
    const why = restoreDirectory(packages, path.join(a.root, 'node_modules'), d.log);
    if (why) left.push(`прежние пакеты не вернулись из ${p.packagesBackup}: ${why}`);
    else d.log('прежние пакеты на месте');
  }
  if (p.built) {
    const why = restoreDist(a.root);
    if (why) left.push(`прежняя сборка не вернулась: ${why}`);
    else d.log('прежняя сборка на месте');
  }
  let copyReady = true;
  if (p.movedTo && p.prev) {
    const changed = await checkCopy(d.git, p.movedTo);
    if (changed) {
      left.push(changed);
      copyReady = false;
    } else {
      const r = await d.git(['reset', '--keep', '--quiet', p.prev]);
      if (r.code !== 0) {
        left.push(`папка QED не вернулась к ${p.prev.slice(0, 7)}: ${gitWhy(r)}`);
        copyReady = false;
      } else d.log(`папка QED вернулась к ${p.prev.slice(0, 7)}`);
    }
  } else if (p.built) {
    const changed = await checkCopy(d.git, p.prev);
    if (changed) { left.push(changed); copyReady = false; }
  }
  if (copyReady && p.built && !left.length) {
    const i = await d.install();
    if (i.code !== 0) d.log(`qed install прежней версии: ${lastLine(i.out)}`);
  }
  if (p.stopped) {
    const why = d.launch();
    if (why) left.push(`QED не запустился: ${why} — запусти его ярлыком`);
    else if (!(await waitHealth(d, () => true, HEALTH_WAIT_MS))) left.push('QED не ответил после отката — запусти его ярлыком');
    else await reopen(a, d);
  }
  if (left.length) d.log(`откат не полный: ${left.join('; ')}`);
  return left.length ? `Откат не полный: ${left.join('; ')}` : '';
}

/** `dist` (or `dist/ui`) back from the backup the release left; '' — done or nothing to do, else why not. */
export function restoreDist(root: string): string {
  const pairs: Array<[string, string]> = [
    [path.join(root, DIST_BACKUP), path.join(root, 'dist')],
    [path.join(root, UI_BACKUP), path.join(root, 'dist', 'ui')],
  ];
  for (const [backup, live] of pairs) {
    if (!fs.existsSync(backup)) continue;
    return restoreDirectory(backup, live);
  }
  return '';
}

function restoreDirectory(backup: string, live: string, log?: (line: string) => void): string {
  const bad = `${backup}-bad-${randomUUID()}`;
  try {
    if (fs.existsSync(live)) renameRetry(live, bad);
    try {
      renameRetry(backup, live);
    } catch (e) {
      // the new one back rather than nothing at all
      if (!fs.existsSync(live) && fs.existsSync(bad)) renameRetry(bad, live);
      throw e;
    }
  } catch (e) {
    return (e as Error).message;
  }
  try {
    fs.rmSync(bad, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (e) {
    // A held file in the failed version need not block re-installing the restored launcher.
    log?.(`не удалось убрать временную папку ${bad}: ${(e as Error).message}`);
  }
  return '';
}

function renameRetry(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 30 || !['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** The last meaningful line a command printed (the release script's `::step` marks skipped). */
export function lastLine(out: string): string {
  const lines = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('::step'));
  return (lines.at(-1) ?? 'без вывода').replace(/^::note\s*/, '');
}

function tail(out: string, n: number): string {
  return out.trim().split(/\r?\n/).slice(-n).join('\n');
}
