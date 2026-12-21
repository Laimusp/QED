/**
 * Optional Hysteria2 transport for the VPS SSH channel. RemoteService starts it only with explicit udp: true,
 * after this process has acquired the device port. udp.yaml and hysteria.exe alone are inert.
 * - running = its SSH forward's port is held on 127.0.0.1 (our own bind fails) — nothing goes to the VPS for the check;
 * - not running → started hidden, its output to udp.log, its pid and the stamp of the config it runs with to udp.pid;
 * - the server stops → the client goes with it: the link to the VPS lives while QED next to the clock does (T-034, the
 *   owner's rule). A restart costs nothing more: the device listener is down meanwhile anyway, and QED.exe's ssh comes
 *   back 5 s after the next server has started the client. A client left by a server that died is taken over (udp.pid);
 * - the config changed (its size or time against udp.pid) → the client of udp.pid is stopped and started anew;
 * - either file gone → the client of udp.pid is stopped.
 * A pid is stopped only while it is still a hysteria process: a pid taken by another program since is left alone.
 * The forward to the VPS's 443 (if any) carries the self-check of the whole way (`selfCheckPort`, status.ts).
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { oneLine } from '../../shared/labels.js';
import { remoteHome } from '../../shared/remote.js';
import { pidAlive } from '../proc.js';

export const UDP_FILES = { config: 'udp.yaml', client: 'hysteria.exe', pid: 'udp.pid', log: 'udp.log' } as const;

/** The client is looked at this often. */
const EVERY_MS = 15_000;
/** udp.log is started anew past this size (the client writes only warnings, but a broken network repeats them). */
const LOG_MAX_BYTES = 1024 * 1024;
/** A client that exits this soon after its start has said why in udp.log: the journal gets that line. */
const EARLY_EXIT_MS = 10_000;

/** One TCP forward of the Hysteria2 client: 127.0.0.1:<listen> on the PC → 127.0.0.1:<remote> on the VPS. */
export interface UdpForward {
  listen: number;
  remote: number;
}

/**
 * The forwards of udp.yaml (its `tcpForwarding` list as QED writes it: `- listen: 127.0.0.1:N` then
 * `remote: 127.0.0.1:M`); anything else in the file is the client's own business. `qed remote` reads the same list.
 */
export function udpForwards(text: string): UdpForward[] {
  const out: UdpForward[] = [];
  const re = /^\s*-\s*listen:\s*["']?127\.0\.0\.1:(\d{1,5})["']?\s*\r?\n\s*remote:\s*["']?127\.0\.0\.1:(\d{1,5})["']?\s*$/gm;
  for (const m of text.matchAll(re)) {
    const listen = Number(m[1]);
    const remote = Number(m[2]);
    if (listen > 0 && listen < 65536 && remote > 0 && remote < 65536) out.push({ listen, remote });
  }
  return out;
}

/** What udp.pid holds: the client started and the config it runs with. */
interface PidFile {
  pid: number;
  size: number;
  mtimeMs: number;
}

/** The setup on disk: null — off (a file missing). */
interface UdpSetup {
  config: string;
  client: string;
  size: number;
  mtimeMs: number;
  forwards: UdpForward[];
}

export interface UdpChannelOptions {
  /** Explicit opt-in from remote.json. Existing executables and configuration alone grant nothing. */
  enabled?: boolean;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** the VPS's SSH port the channel goes to (remote.json `port`, default 22) */
  sshPort?: () => number;
  everyMs?: number;
  /** tests: the program and its arguments instead of `hysteria.exe client -c udp.yaml` */
  command?: (s: { client: string; config: string }) => { cmd: string; args: string[] };
  /** tests: is this pid still the client (default: its image is hysteria) */
  isClient?: (pid: number) => boolean | Promise<boolean>;
  pidAlive?: (pid: number) => boolean;
}

/** Is 127.0.0.1:<port> held by someone: our own bind fails. Never throws. */
export function portHeld(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRINUSE' || e.code === 'EACCES'));
    s.listen({ host: '127.0.0.1', port, exclusive: true }, () => s.close(() => resolve(false)));
  });
}

/** The image of a pid is a hysteria client (Windows: tasklist; elsewhere: ps), off the event loop. Unknown → false. */
export function isHysteriaPid(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  const cmd =
    process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe')
      : 'ps';
  const args =
    process.platform === 'win32'
      ? ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']
      : ['-p', String(pid), '-o', 'comm='];
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout: 5_000 }, (err, stdout) => {
        resolve(!err && /hysteria/i.test(stdout ?? ''));
      });
      child.unref?.();
    } catch {
      resolve(false);
    }
  });
}

export class UdpChannel {
  private readonly log: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly sshPort: () => number;
  private readonly everyMs: number;
  private readonly command: NonNullable<UdpChannelOptions['command']>;
  private readonly isClient: (pid: number) => boolean | Promise<boolean>;
  private readonly alive: (pid: number) => boolean;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped: boolean;
  /** the forwards of the setup last seen; null — off */
  private forwards: UdpForward[] | null = null;
  /** starts in a row that did not keep the port: the journal tells the 1st and every 10th */
  private starts = 0;
  /** the last reason told: the same one again is not a new journal line until the client keeps its port */
  private told = '';

  constructor(o: UdpChannelOptions) {
    this.stopped = o.enabled !== true;
    this.log = o.log;
    this.env = o.env ?? process.env;
    this.sshPort = o.sshPort ?? (() => 22);
    this.everyMs = o.everyMs ?? EVERY_MS;
    this.command = o.command ?? ((s) => ({ cmd: s.client, args: ['client', '-c', s.config, '--disable-update-check', '-l', 'warn'] }));
    this.isClient = o.isClient ?? isHysteriaPid;
    this.alive = o.pidAlive ?? pidAlive;
  }

  private file(name: keyof typeof UDP_FILES): string {
    return path.join(remoteHome(this.env), UDP_FILES[name]);
  }

  /** A look now and every `everyMs`. */
  start(): void {
    if (this.timer || this.stopped) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  /** The looks stop and the client goes (the link to the VPS lives while the server does). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const p = this.readPid();
    if (p) void this.stopClient(p, 'сервер QED остановлен');
  }

  /** The PC's port of the forward to the VPS's 443 — the self-check goes there; null — no channel over UDP. */
  selfCheckPort(): number | null {
    return this.forwards?.find((f) => f.remote === 443)?.listen ?? null;
  }

  /** One look (one at a time; a second ask joins the one running). */
  tick(): Promise<void> {
    this.running ??= this.look().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private setup(): UdpSetup | null {
    const config = this.file('config');
    const client = this.file('client');
    try {
      if (!fs.existsSync(client)) return null;
      const st = fs.statSync(config);
      return { config, client, size: st.size, mtimeMs: st.mtimeMs, forwards: udpForwards(fs.readFileSync(config, 'utf8')) };
    } catch {
      return null;
    }
  }

  private readPid(): PidFile | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file('pid'), 'utf8')) as Partial<PidFile>;
      if (typeof raw.pid !== 'number' || raw.pid <= 0) return null;
      return { pid: raw.pid, size: Number(raw.size ?? -1), mtimeMs: Number(raw.mtimeMs ?? -1) };
    } catch {
      return null;
    }
  }

  /** The client of udp.pid goes (only while that pid is still a hysteria client); udp.pid with it. */
  private stopClient(p: PidFile | null, why: string): Promise<void> {
    if (!p || !this.alive(p.pid)) {
      fs.rmSync(this.file('pid'), { force: true });
      return Promise.resolve();
    }
    const finish = (ok: boolean): void => {
      if (ok) {
        try {
          process.kill(p.pid);
          this.log(`канал по UDP: клиент остановлен — ${why}`);
        } catch (e) {
          this.log(`канал по UDP: клиент не остановился: ${oneLine((e as Error).message)}`);
        }
      }
      fs.rmSync(this.file('pid'), { force: true });
    };
    const check = this.isClient(p.pid);
    if (typeof check === 'boolean') {
      finish(check);
      return Promise.resolve();
    }
    return check.then(finish, () => {
      fs.rmSync(this.file('pid'), { force: true });
    });
  }

  private async look(): Promise<void> {
    if (this.stopped) return;
    const s = this.setup();
    const p = this.readPid();
    if (!s) {
      if (this.forwards !== null) this.log('канал по UDP выключен: нет udp.yaml или hysteria.exe в ~/.qed/remote');
      this.forwards = null;
      if (p) await this.stopClient(p, 'канал по UDP выключен');
      return;
    }
    this.forwards = s.forwards;
    const ssh = s.forwards.find((f) => f.remote === this.sshPort());
    if (!ssh) {
      this.tell(`канал по UDP не запущен: в udp.yaml нет пересылки на SSH VPS (127.0.0.1:${this.sshPort()})`);
      return;
    }
    if (p && (p.size !== s.size || p.mtimeMs !== s.mtimeMs)) {
      await this.stopClient(p, 'udp.yaml изменился');
      // the port goes a moment after the process: started at once, the new client would find it still held
      for (let i = 0; i < 15 && (await portHeld(ssh.listen)); i++) await new Promise((r) => setTimeout(r, 200));
    }
    if (await portHeld(ssh.listen)) {
      this.starts = 0;
      this.told = '';
      return;
    }
    if (this.stopped) return;
    this.launch(s, ssh.listen);
  }

  /** A reason once: repeated, it is not a new journal line. */
  private tell(line: string): void {
    if (line === this.told) return;
    this.told = line;
    this.log(line);
  }

  private launch(s: UdpSetup, port: number): void {
    this.starts++;
    const loud = this.starts === 1 || this.starts % 10 === 0;
    const logFile = this.file('log');
    try {
      if (fs.statSync(logFile).size > LOG_MAX_BYTES) fs.rmSync(logFile, { force: true });
    } catch {
      /* no log yet */
    }
    let out: number;
    try {
      out = fs.openSync(logFile, 'a');
    } catch (e) {
      this.tell(`канал по UDP не запущен: ${oneLine((e as Error).message)}`);
      return;
    }
    const { cmd, args } = this.command({ client: s.client, config: s.config });
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(cmd, args, { cwd: path.dirname(s.config), stdio: ['ignore', out, out], windowsHide: true });
    } catch (e) {
      fs.closeSync(out);
      this.tell(`канал по UDP не запущен: ${oneLine((e as Error).message)}`);
      return;
    }
    fs.closeSync(out);
    child.once('error', (e) => this.tell(`канал по UDP не запущен: ${oneLine(e.message)}`));
    child.once('exit', (code) => {
      if (Date.now() - startedAt > EARLY_EXIT_MS) return;
      const last = lastLine(logFile);
      this.tell(`канал по UDP: клиент вышел сразу (код ${code ?? '—'})${last ? `: ${last}` : ''} → повтор через ${Math.round(this.everyMs / 1000)} с`);
    });
    child.unref();
    if (child.pid) {
      try {
        fs.writeFileSync(this.file('pid'), JSON.stringify({ pid: child.pid, size: s.size, mtimeMs: s.mtimeMs }) + '\n', 'utf8');
      } catch {
        /* the next look starts none twice: the port is held */
      }
    }
    if (loud) this.log(`канал по UDP: запущен клиент Hysteria2 (127.0.0.1:${port} → SSH VPS)${this.starts > 1 ? ` — уже ${this.starts}-й раз подряд` : ''}`);
  }
}

/** The last non-empty line of a file, without the colour codes of the client; '' — none. */
function lastLine(file: string): string {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text
      .split(/\r?\n/)
      // eslint-disable-next-line no-control-regex
      .map((l) =>
        l
          .replace(/\u001b\[[0-9;]*m/g, '')
          // the client's password never reaches the journal, whatever a future client prints
          .replace(/("?(?:auth|password)"?\s*[:=]\s*)"?[^"\s,}]+"?/gi, '$1…')
          .trim(),
      )
      .filter(Boolean);
    return lines.length ? oneLine(lines[lines.length - 1]).slice(0, 240) : '';
  } catch {
    return '';
  }
}
