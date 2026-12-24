/**
 * The update of QED on the server's side (T-184): asks GitHub for the latest release of the repository the QED folder
 * is a clone of (once a while after the start, then every UPDATE_CHECK_MS), fetches its tag and looks whether the folder
 * can go to it (`inspect`), tells the boards (`AppState.update`, the message `update`). The click (`POST /api/update`)
 * checks again and starts the update's own process (`update-main.ts`); its steps come back through
 * `~/.qed/update.json`, which this service follows while an update goes — the new server too, after the restart.
 * Env QED_UPDATE_CHECK=off — no asking GitHub (tests, the release's check of a new build).
 */
import path from 'node:path';
import { UPDATE_SHOWN_MS, type UpdateRelease, type UpdateRequest, type UpdateState } from '../../shared/api.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { readSettingsFile, validUpdateSource } from '../../shared/settings.js';
import { pidAlive } from '../proc.js';
import { startDetachedWorker } from '../relaunch.js';
import { readUpdateRun, publicRun, updateFile, writeUpdateRun, type UpdateFileRun } from './file.js';
import { latestRelease, type LatestRelease } from './github.js';
import { fetchTag, gitIn, inspect, type Git, type Inspection } from './local.js';
import type { UpdateArgs } from './run.js';
import { githubRepo, isNewer } from './version.js';

/** The first ask after the server started: the board and the sessions first. */
export const UPDATE_FIRST_CHECK_MS = 60_000;
/** Then every this long: 4 asks a day of the 60 an hour GitHub allows one address. */
export const UPDATE_CHECK_MS = 6 * 60 * 60_000;
/** After a failed ask (no network, the hourly limit): sooner. */
export const UPDATE_RETRY_MS = 30 * 60_000;
/** How often the file of a going update is read: the steps on the button. */
export const UPDATE_POLL_MS = 700;
/** A going update whose process is not named in its file this long after it began never started. */
export const UPDATE_START_MS = 60_000;

export interface UpdateServiceOptions {
  /** the QED folder (the package root) */
  root?: string;
  settingsFile?: string;
  /** `~/.qed/update.json` */
  file?: string;
  log(line: string): void;
  /** the state changed: to every board */
  changed(state: UpdateState): void;
  /** package.json version of this server */
  version(): string;
  /** live sessions of Claude */
  live(): number;
  /** the sessions live in the terminal holder: a restart keeps them */
  keeps(): boolean;
  /** what the update needs of this server: its port, its pid, QED.exe running it, PTY_HOST_PROTOCOL, the open project ('' — none) */
  running(): { port: number; pid: number; launcherPid: number; protocol: number; project?: string };
  git?: Git;
  latest?: (owner: string, repo: string) => Promise<LatestRelease>;
  /** starts the update's process; default — `startUpdateProcess` */
  start?: (args: UpdateArgs) => void;
  now?: () => number;
  /** is the update's process alive */
  alive?: (pid: number) => boolean;
  /** `process.platform` (default — this process's platform) */
  platform?: NodeJS.Platform;
}

export type UpdateBegin = { ok: true; state: UpdateState } | { ok: false; error: string; details: string[] };

export class UpdateService {
  private readonly root: string;
  private readonly file: string;
  private readonly git: Git;
  private readonly now: () => number;
  private available: UpdateRelease | null = null;
  /** what `inspect` said of `available` */
  private insp: Inspection | null = null;
  private run: UpdateFileRun | null = null;
  private runText = '';
  private timer: NodeJS.Timeout | null = null;
  private poll: NodeJS.Timeout | null = null;
  private checking: Promise<void> | null = null;
  private starting = false;
  private stopped = false;
  private started = false;
  private generation = 0;
  private source: string | null = null;
  private choice: string | null = null;

  constructor(private readonly o: UpdateServiceOptions) {
    this.root = o.root ?? PACKAGE_ROOT;
    this.file = o.file ?? updateFile();
    this.git = o.git ?? gitIn(this.root);
    this.now = o.now ?? (() => Date.now());
    this.readRun();
  }

  /** `qed serve`: the asks of GitHub begin; an update that goes on (this server is its restart) is followed. */
  start(): void {
    this.stopped = false;
    this.started = true;
    if (this.run?.status === 'running') this.follow();
    if (process.env.QED_UPDATE_CHECK === 'off') return;
    this.schedule(UPDATE_FIRST_CHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    if (this.poll) clearInterval(this.poll);
    this.timer = null;
    this.poll = null;
  }

  /** false disables the check, null follows the installation's GitHub origin. */
  private configured(): string | null | false {
    if (process.env.QED_UPDATE_CHECK === 'off') return false;
    try {
      const settings = readSettingsFile(this.o.settingsFile);
      if (settings.updates_enabled != null && settings.updates_enabled !== true) return false;
      if (settings.update_source == null) return null;
      return validUpdateSource(settings.update_source) ? settings.update_source : false;
    } catch {
      // The configured source or an opt-out may be hidden by a temporary file error.
      return false;
    }
  }

  private async resolveSource(choice: string | null): Promise<string | null> {
    if (choice) return choice;
    const origin = await this.git(['config', '--get', 'remote.origin.url']);
    const gh = origin.code === 0 ? githubRepo(origin.stdout) : null;
    const source = gh && `${gh.owner}/${gh.repo}`;
    return validUpdateSource(source) ? source : null;
  }

  /** A settings change invalidates both an old offer and checks still in flight. */
  settingsChanged(): void {
    this.generation++;
    this.source = this.available = this.insp = null;
    this.o.changed(this.state());
    if (!this.started || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.configured() !== false) void this.check();
  }

  state(): UpdateState {
    const version = this.o.version();
    const available = this.available && this.configured() === this.choice && isNewer(this.available.version, version) ? this.available : null;
    const insp = available ? this.insp : null;
    const closing = !!insp && (insp.fullStop || insp.protocol || !this.o.keeps());
    const run = this.run && (this.run.status === 'running' || this.recent(this.run)) ? publicRun(this.run) : null;
    return { version, available, blocked: insp?.blocked ?? [], closes: available && closing ? this.o.live() : 0, run };
  }

  inProgress(): boolean {
    return this.starting || (this.run?.status === 'running' && this.runAlive(this.run));
  }

  /** Asks GitHub now (also what the timer runs); a second ask while one goes waits for it. */
  check(): Promise<void> {
    const generation = this.generation;
    this.checking ??= this.doCheck(generation).finally(() => {
      this.checking = null;
      if (generation !== this.generation && this.started && !this.stopped && this.configured() !== false) return this.check();
    });
    return this.checking;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check();
    }, ms);
    this.timer.unref?.();
  }

  private async doCheck(generation: number): Promise<void> {
    let next = UPDATE_CHECK_MS;
    const choice = this.configured();
    const current = () => generation === this.generation && this.configured() === choice;
    try {
      const source = choice === false ? null : await this.resolveSource(choice);
      if (!current()) return;
      if (this.source !== source || this.choice !== choice) this.setAvailable(null, null);
      if (!source || choice === false) return;
      this.choice = choice;
      this.source = source;
      const [owner, repo] = source.split('/');
      const r = await (this.o.latest ?? latestRelease)(owner, repo);
      if (!current()) return;
      if (r.kind === 'error') {
        this.o.log(`обновления: ${r.why} — спрошу снова через ${UPDATE_RETRY_MS / 60_000} мин`);
        next = UPDATE_RETRY_MS;
        return;
      }
      const rel = r.kind === 'release' && isNewer(r.release.version, this.o.version()) ? r.release : null;
      if (!rel) {
        this.setAvailable(null, null);
        return;
      }
      if (this.available?.version !== rel.version) this.o.log(`обновления: вышла версия ${rel.version} (у этого сервера ${this.o.version()})`);
      const inspection = await this.look(rel, source, current);
      if (current()) this.setAvailable(rel, inspection);
    } catch (e) {
      this.o.log(`обновления: проверка не удалась: ${(e as Error).message}`);
      next = UPDATE_RETRY_MS;
    } finally {
      if (generation === this.generation) this.schedule(next);
    }
  }

  /** The release's tag into the folder (once) and what stands in the way of the update. */
  private async look(rel: UpdateRelease, source: string, current: () => boolean): Promise<Inspection> {
    const running = { node: process.versions.node, protocol: this.o.running().protocol, platform: this.o.platform };
    let insp = await inspect(this.root, this.git, rel, running, source);
    if (!insp.blocked.length && current()) {
      const why = await fetchTag(this.git, rel.tag, source);
      if (why) {
        this.o.log(`обновления: тег ${rel.tag} не скачан: ${why}`);
        return { ...insp, target: '', blocked: ['Не удалось скачать выпуск → проверь источник и подключение к интернету'] };
      }
      insp = await inspect(this.root, this.git, rel, running, source);
    }
    return insp;
  }

  private setAvailable(rel: UpdateRelease | null, insp: Inspection | null): void {
    const before = JSON.stringify(this.state());
    this.available = rel;
    this.insp = insp;
    this.tell(before);
  }

  /** The click: checks once more, then the update's process goes. */
  async begin(req: UpdateRequest): Promise<UpdateBegin> {
    const refuse = (error: string, details: string[] = []): UpdateBegin => ({ ok: false, error, details });
    if (this.inProgress()) return refuse('Обновление уже идёт → дождись его конца на кнопке');
    const choice = this.configured();
    if (choice === false) return refuse('Проверки обновлений выключены → включи их в настройках');
    const source = this.source;
    const rel = this.available;
    const version = this.o.version();
    if (!rel || !source || !isNewer(rel.version, version)) return refuse(`Новой версии нет: у тебя ${version} → обновлять нечего`);
    if (req.version !== rel.version) return refuse(`Вышла версия ${rel.version} → нажми «Обновить до ${rel.version}»`);
    this.starting = true;
    try {
      const before = JSON.stringify(this.state());
      const generation = this.generation;
      const current = () => generation === this.generation && this.available === rel && choice === this.choice && this.configured() === choice;
      const stale = () => refuse('Источник или выпуск изменился → проверь обновления ещё раз');
      if (!current() || source !== await this.resolveSource(choice)) return stale();
      const expected = this.insp?.target;
      const insp = await this.look(rel, source, current);
      if (!current() || (expected && insp.target && expected !== insp.target)) return stale();
      this.insp = insp;
      this.tell(before);
      if (!insp.target && !insp.blocked.length) return refuse(`Версия ${rel.version} не скачалась → проверь интернет и нажми ещё раз`);
      if (insp.blocked.length) return refuse(`QED не обновлён до ${rel.version}`, insp.blocked);
      const closes = this.state().closes;
      if (closes > 0 && req.close !== true) return refuse(`Обновление закроет сессии: ${closes} → согласись закрыть их и нажми ещё раз`);
      const r = this.o.running();
      const id = new Date(this.now()).toISOString();
      const args: UpdateArgs = {
        id,
        root: this.root,
        port: r.port,
        from: version,
        to: rel.version,
        tag: rel.tag,
        source,
        expectedTarget: insp.target,
        serverPid: r.pid,
        // this process is the server: alive now, so a process under its pid that starts later is another one
        serverAt: Date.now(),
        launcherPid: r.launcherPid,
        protocol: r.protocol,
        project: r.project ?? '',
        keeps: this.o.keeps(),
        close: req.close === true,
      };
      const run: UpdateFileRun = { id, from: version, to: rel.version, status: 'running', step: 1 };
      writeUpdateRun(this.file, run);
      this.setRun(run);
      try {
        (this.o.start ?? startUpdateProcess)(args);
      } catch (e) {
        this.endDead(`Обновление не запустилось: ${(e as Error).message} → нажми ещё раз`);
        return refuse(`Обновление не запустилось: ${(e as Error).message}`);
      }
      this.o.log(`обновление до ${rel.version} запущено (журнал — ${path.join(path.dirname(this.file), 'update.log')})`);
      this.follow();
      return { ok: true, state: this.state() };
    } finally {
      this.starting = false;
    }
  }

  // ---------- the file of the update ----------

  private readRun(): void {
    const run = readUpdateRun(this.file);
    this.runText = run ? JSON.stringify(run) : '';
    this.run = run;
  }

  private setRun(run: UpdateFileRun): void {
    this.run = run;
    this.runText = JSON.stringify(run);
    this.o.changed(this.state());
  }

  /** Reads the file while the update goes: every step to the boards; its end — a last look at the release. */
  private follow(): void {
    if (this.poll) return;
    this.poll = setInterval(() => this.pollOnce(), UPDATE_POLL_MS);
    this.poll.unref?.();
  }

  /** One read of the file (the poll; tests call it). */
  pollOnce(): void {
    const run = readUpdateRun(this.file);
    const text = run ? JSON.stringify(run) : '';
    if (text !== this.runText) {
      this.run = run;
      this.runText = text;
      this.o.changed(this.state());
    }
    if (this.run?.status === 'running' && !this.runAlive(this.run)) this.endDead('Обновление прервалось: его процесс закрылся → нажми «Обновить» ещё раз, журнал — ~/.qed/update.log');
    if (this.run?.status !== 'running' && this.poll) {
      clearInterval(this.poll);
      this.poll = null;
      // the folder changed (or went back): what stands in the way now
      if (this.run?.status === 'failed' && this.available) void this.check();
    }
  }

  /** Is the process of a going update alive: named in the file and running, or just started. */
  private runAlive(run: UpdateFileRun): boolean {
    if (run.pid) return (this.o.alive ?? pidAlive)(run.pid);
    return this.now() - Date.parse(run.id) < UPDATE_START_MS;
  }

  /** A going update whose process is gone: it ended as failed, the version before works. */
  private endDead(why: string): void {
    const run = this.run;
    if (!run || run.status !== 'running') return;
    const ended: UpdateFileRun = { ...run, status: 'failed', error: why, ended: new Date(this.now()).toISOString() };
    delete ended.pid;
    try {
      writeUpdateRun(this.file, ended);
    } catch (e) {
      this.o.log(`update.json не записан: ${(e as Error).message}`);
    }
    this.o.log(`обновление: ${why}`);
    this.setRun(ended);
  }

  private recent(run: UpdateFileRun): boolean {
    const at = Date.parse(run.ended ?? run.id);
    return !Number.isNaN(at) && this.now() - at < UPDATE_SHOWN_MS;
  }

  private tell(before: string): void {
    const now = this.state();
    if (JSON.stringify(now) !== before) this.o.changed(now);
  }
}

export function startUpdateProcess(args: UpdateArgs): void {
  const file = import.meta.url.endsWith('.ts') ? './update-main.ts' : './update-main.js';
  startDetachedWorker(new URL(file, import.meta.url), args);
}
