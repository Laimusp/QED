/** The detached restart of the running build, with the existing terminal holder left alive. */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ROUTES, type HealthResponse, type ShutdownResponse } from '../shared/api.js';
import { serverLogPath } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';
import { pidAlive } from './proc.js';
import { launchServer, loopback } from './relaunch.js';
import type { RestartArgs, RestartResult } from './restart-files.js';

async function health(port: number): Promise<HealthResponse | null> {
  const r = await loopback(port, 'GET', ROUTES.health, 2_000);
  const h = r?.body as HealthResponse | null;
  return r?.status === 200 && h?.app === 'qed' && Number.isInteger(h.pid) ? h : null;
}

async function exited(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (pid > 0 && pidAlive(pid)) {
    if (Date.now() >= until) return false;
    await sleep(250);
  }
  return true;
}

async function restart(a: RestartArgs): Promise<Omit<RestartResult, 'id' | 'at'>> {
  const old = await health(a.port);
  if (old?.pid !== a.serverPid) throw new Error('прежний сервер QED не ответил');
  if (old.keeps !== true) throw new Error('держатель терминалов недоступен');
  // Only this process has the token. The server rechecks its workload and takes the project locks before accepting it.
  const r = await loopback(a.port, 'POST', `${ROUTES.shutdown}?keep=1&restart=${encodeURIComponent(a.id)}`, 30_000);
  if (r?.status === 409) return { status: 'deferred' };
  const stop = r?.body as ShutdownResponse | null;
  if (r && (r.status !== 202 || !stop?.kept)) throw new Error((r.body as { error?: string } | null)?.error ?? 'сервер не принял запрос на остановку с сохранением сессий');
  // A connection lost with the answer may still have stopped the old process. Bring QED back only after it exits.
  if (!(await exited(a.serverPid, 30_000))) throw new Error('прежний сервер не остановился за 30 с');
  if (!(await exited(a.launcherPid, 15_000))) throw new Error('значок QED у часов не освободил запуск');
  let next = await health(a.port);
  if (!next || next.pid === a.serverPid) {
    const why = launchServer(a);
    if (why) throw new Error(why);
    const until = Date.now() + 90_000;
    do {
      await sleep(300);
      next = await health(a.port);
    } while ((!next || next.pid === a.serverPid) && Date.now() < until);
  }
  if (!next || next.pid === a.serverPid) throw new Error('новый сервер не ответил на прежнем порту');
  // The holder timestamps each answer anew. Its process stays the same while both server processes attach to it.
  const kept = (stop?.live ?? old.live) === 0 || (next.keeps && !!old.pty_host && next.pty_host === old.pty_host);
  return kept
    ? { status: 'restarted', message: 'Сервер QED перезапущен' }
    : { status: 'failed', message: 'Сервер QED перезапущен, но новый сервер не подтвердил сохранение сессий' };
}

async function main(): Promise<void> {
  const a = JSON.parse(process.argv[2] ?? 'null') as RestartArgs | null;
  if (!a || !path.isAbsolute(a.root) || !path.isAbsolute(a.resultFile) || !Number.isInteger(a.port) || a.port <= 0) throw new Error('перезапуск: не прочитаны данные запуска');
  let result: Omit<RestartResult, 'id' | 'at'>;
  try {
    result = await restart(a);
  } catch (e) {
    result = { status: 'failed', message: `Перезапуск QED не прошёл: ${(e as Error).message}` };
  }
  writeFileAtomic(a.resultFile, JSON.stringify({ ...result, id: a.id, at: Date.now() } satisfies RestartResult));
  if (result.message) fs.appendFileSync(a.logFile ?? serverLogPath(), `${new Date().toISOString()} ${result.message}\n`, 'utf8');
}

process.env.NoDefaultCurrentDirectoryInExePath = '1';
void main().catch(() => {
  process.exitCode = 1;
});
