/**
 * `qed serve`: assembles App + HTTP + WS, listens on 127.0.0.1, opens the board window (--open, window.ts), keeps a
 * journal (--log), stops gracefully on a signal or POST /api/shutdown. A second launch while a QED server answers on
 * the port only opens its window. `startServer()` is also the test entry point (port 0, injected runner, no static dir).
 * The access from other devices (T-034, remote/service.ts) is a part `qed serve` always adds; tests add their own one or
 * none.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseRemote, readRemoteHttps, type RemoteHttps } from '../shared/remote.js';
import { ValidationFailure } from '../cli.js';
import { DEFAULT_HOST, DEFAULT_PORT } from '../shared/api.js';
import { PACKAGE_ROOT } from '../shared/self.js';
import { settingsPath } from '../shared/settings.js';
import { QED_DIR, findRepoRoot } from '../shared/store.js';
import { App, packageVersion } from './app.js';
import type { ProvidersService } from './providers/service.js';
import type { AgyModelsService } from './agy/models.js';
import type { CodexModelsService } from './codex/models.js';
import type { CreateJournalChat } from './chat/types.js';
import { probeServer, serverUrl } from './client.js';
import { appendDiag, startStallWatch } from './diag.js';
import { createRequestHandler, forwardedRequest } from './http.js';
import type { LimitsService } from './limits.js';
import { openLogFile, type LogFile } from './logfile.js';
import type { ModelsService } from './models.js';
import type { CommandsService } from './slash.js';
import type { FolderPicker } from './picker.js';
import type { PtyBackend } from './pty.js';
import { connectPtyHost } from './ptyclient.js';
import { RemoteService } from './remote/service.js';
import { isProject } from './repos.js';
import { restartFiles, restartProject, type RestartArgs } from './restart-files.js';
import type { Runner } from './runner.js';
import type { UpdateService } from './update/service.js';
import type { DiscordAppIconResolver } from './presence/appicon.js';
import type { StatsService } from './stats/service.js';
import type { StatsPaths } from './stats/indexer.js';
import type { DiscordDetectableCache } from './presence/detectable.js';
import type { DiscordIpcClient } from './presence/ipc.js';
import type { OsMonitor, OsSample } from './presence/win32.js';
import { openBoardWindow } from './window.js';
import { attachWs, type WsHandle } from './ws.js';

export interface StartOptions {
  root: string | null;
  port: number;
  host?: string;
  runner?: Runner;
  /**
   * the terminals: default — in this process; `qed serve` — the terminal holder (T-173), whose sessions from before this
   * server (a restart) become its own before the project loads
   */
  pty?: PtyBackend;
  /** undefined → <package>/dist/ui; null → no static */
  staticDir?: string | null;
  recentFile?: string;
  /** board settings file (default `~/.qed/settings.json`) */
  settingsFile?: string;
  /** Claude Code home directory for syncing built-in skills on toggle (tests pass a temp folder; T-351) */
  claudeHome?: string;
  log?: (line: string) => void;
  watch?: boolean;
  /** folder dialog for POST /api/repos/pick (tests inject a fake) */
  picker?: FolderPicker;
  /** GET /api/limits source (tests inject one without network) */
  limits?: LimitsService;
  /** GET /api/models source (tests inject one without Claude Code) */
  models?: ModelsService;
  /** GET /api/sessions/:id/commands source (T-078; tests inject one without Claude Code) */
  commands?: CommandsService;
  /**
   * what POST /api/shutdown runs (`qed serve`: its own stop); default — `close()` of the returned server. `keep` — a
   * restart: the sessions stay in the terminal holder
   */
  onShutdown?: (keep: boolean) => void;
  /** the access from other devices (T-034): started with the server, stopped before its sessions close; default none */
  remote?: RemoteService | false;
  /** the journal side of the chat of a session (T-053); tests inject a fake */
  createJournal?: CreateJournalChat;
  /** where the chat keeps the pictures it pastes into Claude Code (T-064); tests pass a temp folder */
  imageDir?: string;
  /**
   * the sleep at the limit watches the limits (T-101; `qed serve` — true): with its setting on it reads Anthropic by
   * itself, so a test server leaves it off unless it brings its own `limits`
   */
  limitSleep?: boolean;
  /** the conclusions of ended chats into project memory (T-176; `qed serve` — on, tests — off) */
  chatNotes?: boolean;
  /** automatically puts free idle sessions to sleep after timeout (T-312; `qed serve` — on, tests — off) */
  idleSleep?: boolean;
  /** overrides for IdleSleepService timing/clock in tests (T-312, T-408) */
  idleSweepMs?: number;
  idleSubagentMs?: number;
  idleExitGraceMs?: number;
  idleNow?: () => number;
  claudeWakeReadyMs?: number;
  /** smart work presence tracker & optional Discord Rich Presence (T-316; `qed serve` — on, tests — off unless enabled) */
  presence?: boolean;
  presenceNow?: () => number;
  presenceTickMs?: number;
  presenceOsMonitor?: (onSample: (s: OsSample) => void) => OsMonitor;
  presenceIpc?: DiscordIpcClient;
  presenceDetectable?: DiscordDetectableCache;
  presenceAppIcon?: DiscordAppIconResolver;
  /** starts deferred tasks at their time (T-202; `qed serve` — on, tests — off: a test server starts no task by itself) */
  deferredStarts?: boolean;
  /** the pass over the branches of the tasks in work (T-239, `OverlapWatch`); tests leave it off */
  overlaps?: boolean;
  /** asks GitHub for a newer release of QED and follows an update going (T-184; `qed serve` — on, tests — off) */
  updates?: boolean;
  /** restarts after a chat request or stale build; tests may substitute the detached process */
  restart?: { logFile?: string; start?: (args: RestartArgs, failed: (e: Error) => void) => void; autoIdleMs?: number };
  /** compares the build of QED on disk with the code this server runs (T-193; `qed serve` — on, tests — off) */
  buildCheck?: boolean;
  buildCodeRoot?: string;
  buildPackages?: string;
  buildEveryMs?: number;
  /** cleans orphaned QED test temp folders/files older than 24h on startup and daily (T-392; `qed serve` — on, tests — off) */
  tempClean?: boolean;
  tempCleanDir?: string;
  tempCleanStateFile?: string;
  tempCleanIntervalMs?: number;
  tempCleanMaxAgeMs?: number;
  tempCleanStartupDelayMs?: number;
  tempCleanPollMs?: number;
  tempCleanPauseMs?: number;
  tempCleanNow?: () => number;
  /** background usage statistics indexer (`<QED_HOME>/stats.sqlite`, T-401; `qed serve` — on, tests — off) */
  stats?: boolean;
  statsService?: StatsService;
  statsPaths?: StatsPaths;
  /** the model providers (T-134); tests pass one with a key store in a temp folder */
  providers?: ProvidersService;
  /** the models Codex offers (T-229); tests pass one with a fake read (T-231) */
  codexModels?: CodexModelsService;
  /** the models Antigravity offers (T-251); tests pass one with a fake read */
  agyModels?: AgyModelsService;
  /** `qed serve --dev`: vite's pages (:5173) may call the API (T-185) */
  dev?: boolean;
  /** the update of QED itself (T-184); tests pass one with a fake GitHub and a temp folder */
  update?: UpdateService;
  /** how long Claude waits before a chat's move that waited for it goes (T-205); tests shorten it */
  moveSettleMs?: number;
  /** merge queue interval in ms; 0 keeps the queue idle until ticked (tests) */
  mergeRetryMs?: number;
}

export interface RunningServer {
  app: App;
  server: http.Server;
  port: number;
  url: string;
  /** `keep` — a restart (T-173): the terminal holder keeps every session for the next server */
  close(opts?: { keep?: boolean }): Promise<void>;
}

export function defaultStaticDir(): string {
  return path.join(PACKAGE_ROOT, 'dist', 'ui');
}

export async function startServer(o: StartOptions): Promise<RunningServer> {
  const host = o.host ?? DEFAULT_HOST;
  if (host !== DEFAULT_HOST && host !== '::1') throw new Error('местное управление доступно только на этом компьютере');
  const log = o.log ?? ((l: string) => console.error(l));
  const app = new App({
    port: o.port,
    runner: o.runner,
    pty: o.pty,
    recentFile: o.recentFile,
    settingsFile: o.settingsFile,
    claudeHome: o.claudeHome,
    log,
    watch: o.watch,
    picker: o.picker,
    limits: o.limits,
    models: o.models,
    commands: o.commands,
    createJournal: o.createJournal,
    imageDir: o.imageDir,
    providers: o.providers,
    codexModels: o.codexModels,
    agyModels: o.agyModels,
    dev: o.dev,
    update: o.update,
    moveSettleMs: o.moveSettleMs,
    mergeRetryMs: o.mergeRetryMs,
    idleSweepMs: o.idleSweepMs,
    idleSubagentMs: o.idleSubagentMs,
    idleExitGraceMs: o.idleExitGraceMs,
    idleNow: o.idleNow,
    claudeWakeReadyMs: o.claudeWakeReadyMs,
    presenceNow: o.presenceNow,
    presenceTickMs: o.presenceTickMs,
    presenceOsMonitor: o.presenceOsMonitor,
    presenceIpc: o.presenceIpc,
    presenceDetectable: o.presenceDetectable,
    presenceAppIcon: o.presenceAppIcon,
    tempCleanDir: o.tempCleanDir,
    tempCleanStateFile: o.tempCleanStateFile,
    tempCleanIntervalMs: o.tempCleanIntervalMs,
    tempCleanMaxAgeMs: o.tempCleanMaxAgeMs,
    tempCleanStartupDelayMs: o.tempCleanStartupDelayMs,
    tempCleanPollMs: o.tempCleanPollMs,
    tempCleanPauseMs: o.tempCleanPauseMs,
    tempCleanNow: o.tempCleanNow,
    stats: o.statsService,
    statsPaths: o.statsPaths,
    buildCodeRoot: o.buildCodeRoot,
    buildPackages: o.buildPackages,
    buildEveryMs: o.buildEveryMs,
  });
  const staticDir = o.staticDir === undefined ? defaultStaticDir() : o.staticDir;
  const server = http.createServer(createRequestHandler(app, { staticDir, log }));
  server.on('upgrade', (req, socket) => {
    if (forwardedRequest(req.headers)) socket.destroy();
  });
  // between requests only: a question the PreToolUse hook holds for hours (POST /hook/ask) is not cut by it, nor by
  // requestTimeout / headersTimeout — those end with the request's last byte (Node 24: held 3 s past requestTimeout 1 s)
  server.keepAliveTimeout = 5_000;

  // T-173 / T-306: adopt live sessions (including child subagents) BEFORE binding the HTTP port so reconnecting
  // `qed agent` / `/wait` callers never hit a transient 404 window during a server restart.
  const taken = app.adoptPtys();
  if (taken) log(`после перезапуска подхвачены живые сессии: ${taken}`);

  await new Promise<void>((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      if (e.code === 'EADDRINUSE') reject(new PortInUseError(o.port));
      else reject(new Error(`не удалось открыть порт ${o.port}: ${e.message}`));
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(o.port, host);
  }).catch(async (e: unknown) => {
    // the holder's sessions are not this server's to close: another server may already have them (a second launch)
    await app.shutdown({ keep: true }).catch(() => undefined);
    throw e;
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  app.port = port;
  // A child hook written while the socket was closed is either here or announced on the new listener.
  for (const info of app.sessions.liveEverywhere()) {
    if (info.parent_session) app.subagents.recoverClaudeHook(info.session_id);
  }
  if (o.limitSleep) {
    // Claude's and every driven agent's own (T-232, T-249)
    for (const gate of app.sleepGates()) gate.start();
  }
  if (o.chatNotes) app.chatNotes.start();
  if (o.idleSleep) app.idleSleep.start();
  if (o.presence) app.presence.start();
  if (o.deferredStarts) app.deferred.start();
  if (o.overlaps) app.overlaps.start();
  if (o.updates) app.update.start();
  if (o.buildCheck) app.build.start();
  if (o.tempClean) app.tempClean.start();
  if (o.stats) app.stats.start();
  void app.accounts.init().catch((e: unknown) => log(`аккаунты: ${(e as Error).message}`));
  const url = `http://${host === '::1' ? '[::1]' : host}:${port}`;

  const remote = o.remote || null;
  let ws: WsHandle | null = null;
  let offRemote: (() => void) | null = null;
  let closed: Promise<void> | null = null;
  const close = (opts: { keep?: boolean } = {}): Promise<void> => {
    closed ??= (async () => {
      ws?.close();
      if (remote) {
        offRemote?.();
        await remote.stop().catch((e: Error) => log(`вход с других устройств не остановлен: ${e.message}`));
      }
      await app.shutdown({ keep: opts.keep === true });
      await new Promise<void>((resolve) => {
        // Stop accepting new requests first. Let the woken MCP/CLI waiters flush their last
        // response, but never let an unrelated long poll hold the launcher indefinitely.
        const force = setTimeout(() => server.closeAllConnections(), 250);
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
      });
    })();
    return closed;
  };
  // before the project loads: health already answers then, so a launcher may ask to stop
  app.onShutdownRequest = o.onShutdown ?? ((keep) => void close({ keep }));

  if (o.root) {
    try {
      await app.setRepo(o.root);
    } catch (e) {
      // the holder keeps the sessions: the next start (QED.exe restarts a failed server) takes them back
      await app.shutdown({ keep: true }).catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw e;
    }
  }
  // The first state a reconnecting board sees already has its project and the sessions the holder kept.
  if (!closed) ws = attachWs(server, app, log);
  if (remote) {
    app.remote = remote;
    // the theme «Устройства» of every PC board follows; the device listener never sends it
    const onChange = () => {
      try {
        app.broadcast({ type: 'remote', remote: remote.status() });
      } catch (e) {
        log(`вход с других устройств: состояние не собрано: ${(e as Error).message}`);
      }
    };
    remote.on('change', onChange);
    offRemote = () => remote.off('change', onChange);
    // a broken setup costs the access from other devices, never the board
    await remote.start(app, { staticDir }).catch((e: Error) => log(`вход с других устройств не запущен: ${e.message}`));
  }
  if (o.restart && !closed) app.startServerRestart(o.restart.logFile, o.restart.start, { autoIdleMs: o.restart.autoIdleMs });
  return { app, server, port, url, close };
}

/** The port is taken: by a QED server (a second launch) or another program. */
export class PortInUseError extends Error {
  constructor(readonly port: number) {
    super(`порт ${port} занят другой программой (другой порт — флаг --port)`);
    this.name = 'PortInUseError';
  }
}

// ---------- CLI ------------------------------------------------------------------------------------

export interface ServeCliOptions {
  mode?: string;
  host?: string;
  listen?: string;
  publicUrl?: string;
  cert?: string;
  key?: string;
  path?: string;
  repo?: string;
  port?: string | number;
  open?: boolean;
  dev?: boolean;
  json?: boolean;
  /** journal file (QED.exe: ~/.qed/server.log): every line the server prints goes there too */
  log?: string;
}

/** undefined follows remote.json live, null explicitly keeps this run local. */
export function serveAccess(o: ServeCliOptions, env: NodeJS.ProcessEnv = process.env): RemoteHttps | null | undefined {
  const hasOptions = [o.host, o.listen, o.publicUrl, o.cert, o.key].some((x) => x !== undefined);
  if (!hasOptions && o.mode === undefined) return undefined;
  try {
    if (o.mode === 'vps-ssh') {
      const cfg = readRemoteHttps(env);
      if (hasOptions || cfg?.mode !== 'vps-ssh') throw new Error('настрой канал и адрес командой qed remote vps');
      return cfg;
    }
    if (hasOptions && o.mode !== 'reverse-proxy' && o.mode !== 'byo-tls')
      throw new Error('для второго входа выбери режим (--mode reverse-proxy или --mode byo-tls)');
    const cfg = parseRemote({ mode: o.mode, host: o.host, public_url: o.publicUrl, listen: o.listen === undefined ? undefined : Number(o.listen),
      cert: o.cert && path.resolve(o.cert), key: o.key && path.resolve(o.key) });
    if (cfg?.listen === parsePort(o.port)) throw new Error('для устройств нужен отдельный порт (--listen)');
    return cfg;
  } catch (e) {
    throw new ValidationFailure([`вход с устройств: ${(e as Error).message}`]);
  }
}

export function parsePort(v: string | number | undefined): number {
  if (v === undefined || v === '') return DEFAULT_PORT;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`порт должен быть числом 0–65535, а не «${v}»`);
  return n;
}

/**
 * Explicit path/--repo must have `.qed/`; otherwise the repo cwd is in; otherwise null — the server starts with
 * `repo: null` and the UI offers the recent list (`~/.qed/recent.json`) and «открыть папку» (SPEC §«Интерфейс»). The newest
 * recent repo is deliberately NOT opened on its own: `qed serve` from an unrelated folder must not silently attach
 * to whatever was opened last.
 */
export function resolveServeRoot(explicit: string | undefined, cwd: string = process.cwd()): string | null {
  if (explicit) {
    const root = path.resolve(explicit);
    if (!fs.existsSync(path.join(root, QED_DIR))) throw new Error(`папка не подключена к QED, внутри нет .qed/ (подключить — qed init в этой папке): ${root}`);
    return root;
  }
  return findRepoRoot(cwd);
}

/**
 * Keeps the process alive on errors nobody caught (a stream error, a late callback): the ptys with the user's
 * sessions matter more than a clean crash. Logged to stderr; returns a function that removes the handlers.
 */
export function installCrashGuards(say: (line: string) => void): () => void {
  const onException = (e: unknown) => say(`ошибка (сервер продолжает работу): ${(e as Error)?.stack ?? String(e)}`);
  const onRejection = (e: unknown) => say(`необработанная асинхронная ошибка (сервер продолжает работу): ${(e as Error)?.stack ?? String(e)}`);
  process.on('uncaughtException', onException);
  process.on('unhandledRejection', onRejection);
  return () => {
    process.off('uncaughtException', onException);
    process.off('unhandledRejection', onRejection);
  };
}

/**
 * The journal of `--log`: never fatal — a file that cannot be opened costs the journal, not the server (QED.exe reads
 * the last line of it when a start fails, so the reason goes to stderr as well).
 */
function tryOpenLog(file: string | undefined, rotate: boolean): LogFile | null {
  if (!file) return null;
  try {
    return openLogFile(file, { rotate });
  } catch (e) {
    console.error(`журнал не открылся, пишу только в консоль: ${(e as Error).message}`);
    return null;
  }
}

/**
 * A QED server already answers on the port — the second click on the QED shortcut, or two at once: say so, open its
 * window when asked, and step aside with exit code 0. false — no QED there (nothing or another program).
 */
async function secondLaunch(o: ServeCliOptions, port: number): Promise<boolean> {
  const found = await probeServer(port);
  if (found.kind !== 'qed' && found.kind !== 'old-qed') return false;
  const journal = tryOpenLog(o.log, false);
  const say = (l: string) => {
    console.error(l);
    journal?.write(l);
  };
  const url = serverUrl(port);
  const pid = found.kind === 'qed' ? found.health.pid : null;
  if (o.json) console.log(JSON.stringify({ url, port, running: true, pid }));
  say(`QED уже запущен: ${url}${pid ? ` (процесс ${pid})` : ''}`);
  if (o.mode) say('режим доступа не изменился — перезапусти сервер с новыми параметрами');
  if (o.path ?? o.repo) say('проект этого сервера не меняю: другой проект открывают на самой доске');
  if (o.open) openBoardWindow(port, say);
  journal?.close();
  return true;
}

/**
 * Runs until SIGINT/SIGTERM/SIGHUP (the console window closed) or POST /api/shutdown — then closes every session and
 * returns, so the process exits with code 0. A QED server already on the port → only its window (`secondLaunch`).
 * Never calls process.exit (CLAUDE.md).
 */
export async function runServe(o: ServeCliOptions): Promise<void> {
  const access = serveAccess(o);
  const explicit = o.path ?? o.repo;
  const normalRoot = resolveServeRoot(explicit);
  const port = parsePort(o.port);
  if (port !== 0 && (await secondLaunch(o, port))) return;
  const file = restartFiles(settingsPath(), port).project;
  const resumed = port !== 0 && !explicit ? restartProject(file) : null;
  const root = resumed && (resumed.root === null || isProject(resumed.root)) ? resumed.root : normalRoot;
  const journal = tryOpenLog(o.log, true);
  // QED.exe captures startup stderr into a regular file; once `server.log` is open, avoid duplicating normal log lines there (T-408).
  const quietStderr = !!journal && process.env.QED_QUIET_STDERR === '1';
  const say = (l: string) => {
    if (!quietStderr) console.error(l);
    journal?.write(l);
  };
  // POST /api/shutdown may come before the wait below starts (while the project loads): kept until then
  let stopNow: ((keep: boolean) => void) | null = null;
  let stopAsked: { keep: boolean } | null = null;
  const onShutdown = (keep: boolean) => {
    if (stopNow) stopNow(keep);
    else stopAsked = { keep };
  };
  let srv: RunningServer;
  try {
    // the terminal holder (T-173): Claude Code runs in it and outlives a restart of this server; a server on a port of its
    // own choosing (0) is never restarted onto the same one; env QED_PTY_HOST=off — terminals in this process, as before
    const pty =
      port !== 0 && process.env.QED_PTY_HOST !== 'off'
        ? await connectPtyHost({
            port,
            log: say,
            logFile: o.log ? path.join(path.dirname(path.resolve(o.log)), 'pty-host.log') : undefined,
          })
        : null;
    srv = await startServer({
      root, port, log: say, onShutdown, remote: new RemoteService({ log: say, access }), limitSleep: true, chatNotes: true, idleSleep: true, presence: true,
      deferredStarts: true, overlaps: true, updates: true, buildCheck: true, tempClean: true, stats: true, dev: o.dev === true,
      ...(port !== 0 ? { restart: { logFile: o.log ? path.resolve(o.log) : undefined } } : {}), ...(pty ? { pty } : {}),
    });
  } catch (e) {
    // two launches at once: the other one took the port a moment ago
    if (e instanceof PortInUseError && port !== 0 && (await secondLaunch(o, port))) {
      journal?.close();
      return;
    }
    journal?.write(`не запустился: ${(e as Error).message}`);
    journal?.close();
    throw e;
  }
  if (resumed) {
    try {
      fs.rmSync(file, { force: true });
    } catch (e) {
      say(`папка после перезапуска: ${(e as Error).message}`);
    }
  }
  const removeGuards = installCrashGuards(say);
  // the server's own stalls go to the journal next to the board's (every terminal stands still meanwhile)
  const stopStallWatch = startStallWatch((ms) => appendDiag([{ kind: 'server-stall', at: new Date().toISOString(), ms }], 'server'));
  const staticDir = defaultStaticDir();
  journal?.write(`сервер QED ${packageVersion() || 'без версии'}: процесс ${process.pid}, порт ${srv.port}`);
  if (o.json) console.log(JSON.stringify({ url: srv.url, root, port: srv.port, ui: fs.existsSync(path.join(staticDir, 'index.html')) }));
  else {
    say(`QED: ${srv.url}`);
    say(root ? `проект: ${root}` : 'проект не выбран: открой папку на доске (там список последних) или укажи путь: qed serve <путь>');
    if (!fs.existsSync(path.join(staticDir, 'index.html'))) say('интерфейс не собран: npm run build (или npm run dev:ui для разработки на :5173)');
    if (o.dev) say('режим разработки: интерфейс через vite (npm run dev:ui), он пересылает /api, /hook, /ws на этот порт; собранный интерфейс раздаётся как обычно');
    say('остановка: Ctrl+C или qed stop');
  }
  if (o.open) openBoardWindow(srv.port, say);
  let stopped!: () => void;
  const done = new Promise<void>((resolve) => (stopped = resolve));
  let stopping = false;
  const stop = (keep: boolean) => {
    if (stopping) return;
    stopping = true;
    say(keep ? 'перезапуск: останавливаю сервер, сессии работают дальше…' : 'останавливаю сервер, закрываю сессии…');
    srv.close({ keep }).finally(stopped);
  };
  stopNow = stop;
  // SIGHUP: Windows sends it when the console window closes and kills the process ~10 s later — the sessions close first
  const onSignal = () => stop(false);
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? (['SIGBREAK'] as const) : [])];
  for (const s of signals) process.once(s, onSignal);
  const asked = stopAsked as { keep: boolean } | null;
  if (asked) stop(asked.keep);
  try {
    await done;
  } finally {
    for (const s of signals) process.off(s, onSignal);
    stopStallWatch();
    removeGuards();
    say('сервер остановлен');
    journal?.close();
  }
}
