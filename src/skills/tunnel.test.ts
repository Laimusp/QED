/**
 * QED.exe --tunnel — the channel to the VPS (T-033, src/skills/launcher/QED.cs). The real csc.exe builds QED.exe (its
 * QedBuild points the server at a fake `qed serve` in node) and a fake ssh.exe whose behaviour per launch comes from
 * <QED_HOME>\remote\fake-ssh.plan (a line per launch; each launch appends its arguments to fake-ssh.args and its pid to
 * fake-ssh.pids). Nothing here touches the owner's ~/.qed or port 4242: QED_HOME is a temp folder, the board port a free
 * test port, QED_OPEN_DRY=1 (no window, dialog or balloon) and a test name for the Run value.
 * T-034: `--tunnel --parent <pid>` lives while that process lives — the icon next to the clock, or here a stand-in node
 * process; the tray QED.exe starts its channel that way.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { killProcesses, type ProcessMark } from '../shared/kill.js';
import { removeTempPathSync } from '../shared/temp.js';
import { EXE_NAME, LAUNCHER_SOURCE, buildLauncherExe, findCsc, runCompile } from './launcher.js';
import { pathOf, program } from '../../test/helpers/programs.js';

// Windows only; there a merge check with no csc.exe fails, not skips (T-238)
const CSC = program({ name: 'csc.exe', found: findCsc(), tests: 'тесты канала QED.exe', fix: 'включите .NET Framework 4 в компонентах Windows', probe: null });
const canRun = process.platform === 'win32' && !CSC.skip && fs.existsSync(LAUNCHER_SOURCE);

/** The ssh of the tests: auth-stay | auth-exit | deny | timeout | stay (also when the plan is used up). */
const FAKE_SSH = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

static class FakeSsh
{
    static int Main(string[] args)
    {
        string dir = Path.Combine(Environment.GetEnvironmentVariable("QED_HOME"), "remote");
        int pid;
        using (Process me = Process.GetCurrentProcess()) pid = me.Id;
        File.AppendAllText(Path.Combine(dir, "fake-ssh.args"), string.Join("\t", args) + "\n", new UTF8Encoding(false));
        File.AppendAllText(Path.Combine(dir, "fake-ssh.pids"), pid + "\n");
        string step = "stay";
        string plan = Path.Combine(dir, "fake-ssh.plan");
        try
        {
            string[] lines = File.ReadAllLines(plan);
            if (lines.Length > 0)
            {
                step = lines[0].Trim();
                string[] rest = new string[lines.Length - 1];
                Array.Copy(lines, 1, rest, 0, rest.Length);
                File.WriteAllLines(plan, rest);
            }
        }
        catch (Exception) { }
        TextWriter err = Console.Error;
        string auth = "Authenticated to 203.0.113.7 ([203.0.113.7]:22) using \"publickey\".";
        if (step == "auth-stay") { err.WriteLine(auth); err.Flush(); Thread.Sleep(Timeout.Infinite); }
        if (step == "deny") { err.WriteLine("qed-pc@203.0.113.7: Permission denied (publickey)."); return 255; }
        if (step == "auth-exit") { err.WriteLine(auth); err.WriteLine("Error: remote port forwarding failed for listen port 42022"); return 255; }
        if (step == "timeout") { err.WriteLine("ssh: connect to host 203.0.113.7 port 22: Connection timed out"); return 255; }
        Thread.Sleep(Timeout.Infinite);
        return 0;
    }
}
`;

/** `qed serve --log <file> --port N` of the tests: /api/health as QED.exe reads it, exit 0 on POST /api/shutdown. */
const FAKE_SERVER = `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http
  .createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'qed', version: '0.0.0-tunnel', pid: process.pid, live: 0, waiting: 0 }));
      return;
    }
    if (req.url === '/api/shutdown' && req.method === 'POST') {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end('{}');
      setTimeout(() => process.exit(0), 50);
      return;
    }
    res.writeHead(404);
    res.end();
  })
  .listen(port, '127.0.0.1');
`;

interface TunnelState {
  state: string;
  since: string;
  reason: string;
  attention: boolean;
  pid: number;
}

/** the build: QED.exe, ssh-fake.exe, timer-probe.exe, fake-server.mjs — a space and Cyrillic in the path */
let dir = '';
let exe = '';
let fakeSsh = '';
let timerProbe = '';
const homes: string[] = [];
/** the servers the trays started, with the moment each answered (T-198: a kill checks the process under the pid by it) */
const servers: Array<ProcessMark & { port?: number }> = [];
/** stand-ins for the icon next to the clock: node processes that only wait */
const standIns: ChildProcess[] = [];
/** spawned QED.exe processes (--tunnel / --autostart) for fast cleanup before PowerShell sweep */
const spawned: ChildProcess[] = [];
let spawnedAny = false;

/** Tiny harness loading QED.exe via reflection to assert TunnelTimers.Parse & static ctor directly without flaky wall-clock checks. */
const TIMER_PROBE = String.raw`using System;
using System.IO;
using System.Reflection;

static class TimerProbe
{
    static int Main(string[] args)
    {
        Assembly asm = Assembly.LoadFrom(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "QED.exe"));
        Type t = asm.GetType("QedLauncher.TunnelTimers", true);
        if (args.Length > 0 && args[0] == "--ctor")
        {
            Console.WriteLine(string.Join(",", new int[] {
                (int)t.GetField("UpAfterAuthMs", BindingFlags.Public | BindingFlags.Static).GetValue(null),
                (int)t.GetField("ConfigCheckMs", BindingFlags.Public | BindingFlags.Static).GetValue(null),
                (int)t.GetField("ParentCheckMs", BindingFlags.Public | BindingFlags.Static).GetValue(null),
                (int)t.GetField("TrayCheckMs", BindingFlags.Public | BindingFlags.Static).GetValue(null)
            }));
            return 0;
        }
        string input = args.Length > 0 ? args[0] : null;
        if (input == "__NULL__") input = null;
        int[] parsed = (int[])t.GetMethod("Parse", BindingFlags.Public | BindingFlags.Static).Invoke(null, new object[] { input });
        Console.WriteLine(string.Join(",", parsed));
        return 0;
    }
}
`;

function newHome(plan: string[]): { home: string; remote: string; config: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed дом канала '));
  homes.push(home);
  const remote = path.join(home, 'remote');
  fs.mkdirSync(remote, { recursive: true });
  const config = path.join(remote, 'ssh_config');
  fs.writeFileSync(path.join(remote, 'remote.json'), JSON.stringify({ mode: 'vps-ssh', host: '203.0.113.7', https: { domain: 'qed.test', zone: 'qed.test', listen: 42443 } }));
  fs.writeFileSync(config, 'Host qed-tunnel\n    HostName 203.0.113.7\n    RemoteForward 127.0.0.1:42443 127.0.0.1:42443\n');
  fs.writeFileSync(path.join(remote, 'fake-ssh.plan'), plan.length ? `${plan.join('\n')}\n` : '');
  return { home, remote, config };
}

const env = (home: string, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  QED_HOME: home,
  QED_SSH: fakeSsh,
  QED_TUNNEL_DELAYS: '1,1,1',
  QED_TUNNEL_TIMERS: '500,200,200,250',
  QED_OPEN_DRY: '1',
  QED_RUN_VALUE: 'qed-test-tunnel',
  ...over,
});

function startTunnel(home: string, extra: string[] = []) {
  spawnedAny = true;
  const child = spawn(exe, ['--tunnel', ...extra], { env: env(home), windowsHide: true, stdio: 'ignore' });
  spawned.push(child);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { pid: child.pid!, child, exited };
}

/** A tray QED.exe of the test port (`--autostart`: no board window); it starts the server and its own channel. */
function startTray(home: string, port: number) {
  spawnedAny = true;
  const child = spawn(exe, ['--autostart', '--port', String(port)], { env: env(home), windowsHide: true, stdio: 'ignore' });
  spawned.push(child);
  return { pid: child.pid!, child };
}

/** A process that only waits: the icon next to the clock for `--parent`. */
function standIn(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { windowsHide: true, stdio: 'ignore' });
  standIns.push(child);
  return child;
}

const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const readState = (home: string): TunnelState | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'remote', 'tunnel.state'), 'utf8')) as TunnelState;
  } catch {
    return null;
  }
};
const journal = (home: string): string => readText(path.join(home, 'server.log'));
const fileLines = (file: string): string[] => readText(file).split('\n').filter(Boolean);
const sshArgs = (home: string): string[][] => fileLines(path.join(home, 'remote', 'fake-ssh.args')).map((l) => l.split('\t'));
const sshPids = (home: string): number[] => fileLines(path.join(home, 'remote', 'fake-ssh.pids')).map(Number);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * `taskkill /F` of one process the test started (not its tree: the job object takes its ssh) — while Node has not seen
 * it exit: after that its pid may name a process of another test (T-198).
 */
function killAlone(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  spawnSync('taskkill', ['/F', '/PID', String(child.pid)], { windowsHide: true, encoding: 'utf8', timeout: 15_000 });
}

/**
 * The processes started from the build folder (by path — never the owner's QED.exe), optionally by an argument, each
 * with its start: a kill by such a pid checks it (`killProcesses`) — the list is old by the time of the kill.
 */
function buildProcs(argument = ''): ProcessMark[] {
  const script =
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:QED_TEST_DIR, ' +
    "[StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -like ('*' + $env:QED_TEST_ARG + '*') } | " +
    "ForEach-Object { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, QED_TEST_DIR: dir, QED_TEST_ARG: argument },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return String(r.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim().split(' ').map(Number))
    .filter(([pid, at]) => pid > 0 && at > 0)
    .map(([pid, at]) => ({ pid, at }));
}

const buildPids = (argument = ''): number[] => buildProcs(argument).map((p) => p.pid);

/**
 * Every process tied to the build folder: binaries inside `dir` (QED.exe, ssh-fake.exe) and any process whose
 * CommandLine references `dir` (such as `node.exe "...\<dir>\fake-server.mjs"`, whose ExecutablePath is node.exe, not
 * `dir`, so `buildProcs` alone misses it while its CWD/script holds the folder against `fs.rmSync`).
 */
function dirProcs(): { exes: ProcessMark[]; srvs: ProcessMark[] } {
  if (!dir) return { exes: [], srvs: [] };
  const script =
    'Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { ' +
    'if ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:QED_TEST_DIR, [StringComparison]::OrdinalIgnoreCase)) { ' +
    "'{0} {1} {2}' -f 'exe', $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } " +
    'elseif ($_.CommandLine -and $_.CommandLine.IndexOf($env:QED_TEST_DIR, [StringComparison]::OrdinalIgnoreCase) -ge 0) { ' +
    "'{0} {1} {2}' -f 'srv', $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, QED_TEST_DIR: dir },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const exes: ProcessMark[] = [];
  const srvs: ProcessMark[] = [];
  for (const line of String(r.stdout ?? '').split(/\r?\n/)) {
    const [kind, pidS, atS] = line.trim().split(' ');
    const pid = Number(pidS);
    const at = Number(atS);
    if (!(pid > 0 && at > 0)) continue;
    if (kind === 'exe') exes.push({ pid, at });
    else if (kind === 'srv') srvs.push({ pid, at });
  }
  return { exes, srvs };
}

/**
 * Fast per-test cleanup without invoking PowerShell WMI after every single test:
 * - direct Node children (`standIns`, `spawned`) are killed while Node still holds their handle (D-2026-11-06-T198);
 *   killing a `--tunnel` process closes its Job Object and kills its `ssh-fake.exe`; killing a tray causes its
 *   `--tunnel --parent` child to exit within `ParentCheckMs` (200 ms).
 * - tracked `fake-server.mjs` instances are asked to shut down via HTTP first, falling back to timestamp-checked
 *   `killProcesses` (`ProcessMark`, D-2026-11-06-T198) if any stays alive.
 * `killEverything()` still runs in `afterAll` as a full PowerShell WMI sweep before removing `dir`.
 */
async function killTracked(): Promise<void> {
  for (const child of standIns.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill();
  for (const child of spawned.splice(0)) killAlone(child);
  const pendingServers = servers.splice(0);
  if (!pendingServers.length) return;
  await Promise.all(
    pendingServers.map(async (srv) => {
      if (!srv.port || !alive(srv.pid)) return;
      try {
        await fetch(`http://127.0.0.1:${srv.port}/api/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1_000) });
      } catch {
        /* already down or unreachable */
      }
    }),
  );
  const waitUntil = Date.now() + 1_000;
  while (Date.now() < waitUntil && pendingServers.some((m) => alive(m.pid))) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const stubborn = pendingServers.filter((m) => alive(m.pid));
  if (stubborn.length) await killProcesses(stubborn, { tree: false });
}

async function killEverything(): Promise<void> {
  await killTracked();
  if (!dir || !spawnedAny) return;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { exes, srvs } = dirProcs();
    // Kill QED.exe / ssh-fake.exe before fake-server.mjs so a dying tray cannot restart the server.
    if (exes.length) await killProcesses(exes, { tree: false });
    const seen = new Set(exes.map((m) => m.pid));
    const rest = srvs.filter((m) => {
      if (seen.has(m.pid)) return false;
      seen.add(m.pid);
      return true;
    });
    if (rest.length) await killProcesses(rest, { tree: false });
    const all = [...exes, ...srvs];
    if (!all.length) {
      spawnedAny = false;
      break;
    }
    const waitUntil = Math.min(deadline, Date.now() + 2_000);
    while (Date.now() < waitUntil && all.some((m) => alive(m.pid))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (Date.now() >= deadline) break;
  }
}

async function until<T>(what: string, home: string, probe: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) {
      throw new Error(`не дождался: ${what}\n--- состояние: ${JSON.stringify(readState(home))}\n--- журнал:\n${journal(home)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(`не дождался: ${what}`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

async function health(port: number): Promise<{ pid: number } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    return r.status === 200 ? ((await r.json()) as { pid: number }) : null;
  } catch {
    return null;
  }
}

describe.skipIf(!canRun)('QED.exe --tunnel: the channel to the VPS (real csc.exe, fake ssh)', () => {
  beforeAll(() => {
    const csc = pathOf(CSC);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed канал '));
    const server = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(server, FAKE_SERVER);
    const built = buildLauncherExe({
      dir,
      values: { node: process.execPath, cli: [server], root: dir, version: '0.0.0-tunnel' },
      csc,
      icon: null,
      dryRun: false,
      when: '20261023-210000',
    });
    expect(built.action, JSON.stringify(built)).toBe('built');
    exe = path.join(dir, EXE_NAME);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-fake-ssh-'));
    try {
      fs.writeFileSync(path.join(work, 'FakeSsh.cs'), FAKE_SSH);
      fakeSsh = path.join(dir, 'ssh-fake.exe');
      const c = runCompile(csc, ['/nologo', '/utf8output', '/codepage:65001', '/target:exe', `/out:${fakeSsh}`, 'FakeSsh.cs'], work);
      expect(c.status, `${c.stdout}\n${c.stderr}`).toBe(0);

      fs.writeFileSync(path.join(work, 'TimerProbe.cs'), TIMER_PROBE);
      timerProbe = path.join(dir, 'timer-probe.exe');
      const p = runCompile(csc, ['/nologo', '/utf8output', '/codepage:65001', '/target:exe', `/out:${timerProbe}`, 'TimerProbe.cs'], work);
      expect(p.status, `${p.stdout}\n${p.stderr}`).toBe(0);
    } finally {
      removeTempPathSync(work);
    }
  }, 120_000);

  afterEach(async () => {
    await killTracked();
  });

  afterAll(async () => {
    await killEverything();
    for (const home of homes.splice(0)) removeTempPathSync(home, { retries: 10, retryDelayMs: 50 });
    if (dir) removeTempPathSync(dir, { retries: 10, retryDelayMs: 50 });
  });

  it('TunnelTimers parses 4-part QED_TUNNEL_TIMERS and falls back to documented defaults (5000,5000,2000,5000) on empty/bad/legacy input', () => {
    const probe = (args: string[], over: NodeJS.ProcessEnv = {}) => {
      const r = spawnSync(timerProbe, args, { env: { ...process.env, ...over }, windowsHide: true, encoding: 'utf8', timeout: 15_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const defaults = '5000,5000,2000,5000';
    expect(probe(['500,200,200,250'])).toBe('500,200,200,250');
    expect(probe([' 50 , 60000 , 100 , 250 '])).toBe('50,60000,100,250');
    expect(probe(['__NULL__'])).toBe(defaults);
    expect(probe([''])).toBe(defaults);
    expect(probe(['49,200,200,250'])).toBe(defaults);
    expect(probe(['500,60001,200,250'])).toBe(defaults);
    expect(probe(['abc,200,200,250'])).toBe(defaults);
    expect(probe(['500,200,200'])).toBe(defaults);
    // Legacy 5-number string is rejected in favor of defaults
    expect(probe(['500,200,200,250,5000'])).toBe(defaults);
    // Verify static initializer reads QED_TUNNEL_TIMERS from the environment
    expect(probe(['--ctor'], { QED_TUNNEL_TIMERS: '500,200,200,250' })).toBe('500,200,200,250');
    expect(probe(['--ctor'], { QED_TUNNEL_TIMERS: '' })).toBe(defaults);
  }, 30_000);

  it('comes up: ssh -F <ssh_config> -N -n -o LogLevel=VERBOSE qed-tunnel, connecting → up, «поднят»; a second one steps aside', async () => {
    const { home, config } = newHome(['auth-stay']);
    const t = startTunnel(home);
    const connecting = await until('connecting', home, () => (readState(home)?.state === 'connecting' ? readState(home) : null));
    expect(connecting).toMatchObject({ state: 'connecting', reason: '', attention: false, pid: t.pid });
    const up = await until('up', home, () => (readState(home)?.state === 'up' ? readState(home) : null), 15_000);
    expect(up).toMatchObject({ state: 'up', reason: '', attention: false, pid: t.pid });
    expect(up.since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(sshArgs(home)).toEqual([['-F', config, '-N', '-n', '-o', 'LogLevel=VERBOSE', 'qed-tunnel']]);
    const j = journal(home);
    expect(j).toMatch(/ QED\.exe: канал до VPS поднят: 203\.0\.113\.7\n/);
    expect(j).not.toMatch(/Authenticated to/); // no noise in the journal

    // a second channel in the same Windows session: exit 0, the first one and its ssh stay
    const second = spawnSync(exe, ['--tunnel'], { env: env(home), windowsHide: true, timeout: 15_000 });
    expect(second.status).toBe(0);
    expect(journal(home)).toMatch(/канал до VPS уже держит другой QED\.exe → выхожу\n/);
    expect(sshArgs(home)).toHaveLength(1);
    expect(alive(t.pid)).toBe(true);
    expect(alive(sshPids(home)[0])).toBe(true);
  }, 30_000);

  it('failures: a timeout waits without attention, Permission denied with it; a reason is told once in a row; then up', async () => {
    const { home } = newHome(['timeout', 'deny', 'deny', 'auth-stay']);
    startTunnel(home);
    const calm = await until('waiting: VPS не отвечает', home, () => (readState(home)?.state === 'waiting' ? readState(home) : null));
    expect(calm).toMatchObject({ reason: 'VPS не отвечает', attention: false });
    const loud = await until('waiting with attention', home, () => (readState(home)?.attention ? readState(home) : null));
    expect(loud).toMatchObject({ reason: 'VPS не принимает ключ ПК', attention: true });
    const up = await until('up', home, () => (readState(home)?.state === 'up' ? readState(home) : null), 20_000);
    expect(up).toMatchObject({ reason: '', attention: false });
    expect(sshArgs(home)).toHaveLength(4);
    const j = journal(home);
    // the raw line without ssh's own «ssh: »: the journal line says it already
    expect(j).toMatch(/канал до VPS: ssh: connect to host 203\.0\.113\.7 port 22: Connection timed out\n.*канал до VPS не поднялся: VPS не отвечает → повтор через 1 с\n/);
    expect(j.match(/канал до VPS не поднялся: VPS не принимает ключ ПК → повтор через 1 с\n/g)).toHaveLength(1);
    expect(j.match(/канал до VPS: ssh: qed-pc@203\.0\.113\.7: Permission denied \(publickey\)\.\n/g)).toHaveLength(1);
  }, 30_000);

  it('ssh_config changed → ssh again at once; removed → off, exit 0, its ssh killed', async () => {
    const { home, config } = newHome(['stay', 'stay']);
    const t = startTunnel(home);
    await until('the first ssh', home, () => sshPids(home).length === 1);
    // what `qed remote vps` of T-034 writes: the device listener next to the old SSH of the Mac
    fs.appendFileSync(config, '    ConnectTimeout 20\n');
    await until('the second ssh', home, () => sshPids(home).length === 2, 12_000);
    expect(journal(home)).toMatch(/настройки канала изменились → переподключаю\n/);
    expect(sshArgs(home)[1]).toEqual(['-F', config, '-N', '-n', '-o', 'LogLevel=VERBOSE', 'qed-tunnel']);
    const [first, second] = sshPids(home);
    await until('the first ssh gone', home, () => !alive(first));
    fs.rmSync(config);
    expect(await within(t.exited, 12_000, 'выход канала')).toBe(0);
    expect(readState(home)).toMatchObject({ state: 'off', reason: '', attention: false });
    expect(journal(home)).toMatch(/канал до VPS выключен: нет настроек\n/);
    await until('the second ssh gone', home, () => !alive(second));
  }, 40_000);

  it('the channel dies (taskkill /F) → its ssh dies with it (job object)', async () => {
    const { home } = newHome(['stay']);
    const t = startTunnel(home);
    const [ssh] = await until('ssh', home, () => (sshPids(home).length ? sshPids(home) : null));
    expect(alive(ssh)).toBe(true);
    killAlone(t.child);
    await within(t.exited, 10_000, 'выход канала');
    await until('ssh gone', home, () => !alive(ssh), 10_000);
  }, 30_000);

  it('--parent: the icon (a stand-in process) dies → the channel leaves within 5 s: its ssh killed, state off, exit 0', async () => {
    const { home } = newHome(['auth-stay']);
    const icon = standIn();
    const t = startTunnel(home, ['--parent', String(icon.pid)]);
    await until('up', home, () => readState(home)?.state === 'up', 15_000);
    const [ssh] = sshPids(home);
    expect(alive(ssh)).toBe(true);
    expect(journal(home)).toContain(`живёт, пока работает значок QED у часов — процесс ${icon.pid})\n`);
    icon.kill();
    expect(await within(t.exited, 5_000, 'выход канала за 5 с после значка')).toBe(0);
    expect(readState(home)).toMatchObject({ state: 'off', reason: 'значок QED у часов закрыт', attention: false, pid: t.pid });
    expect(journal(home)).toMatch(/ QED\.exe: канал до VPS выключен: значок QED у часов закрыт\n/);
    await until('ssh gone', home, () => !alive(ssh), 5_000);
  }, 30_000);

  it('--parent of a process gone → exit 0 at once: no ssh, tunnel.state untouched; --parent without a pid → exit 2', () => {
    const { home, remote } = newHome(['auth-stay']);
    let gone = 0;
    for (let i = 0; i < 5 && !gone; i++) {
      const pid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
      if (pid && !alive(pid)) gone = pid;
    }
    expect(gone).toBeGreaterThan(0);
    const r = spawnSync(exe, ['--tunnel', '--parent', String(gone)], { env: env(home), windowsHide: true, timeout: 15_000 });
    expect(r.status).toBe(0);
    expect(journal(home)).toMatch(/ QED\.exe: канал до VPS: значок QED, который его запустил, уже закрыт → выхожу\n/);
    expect(fs.existsSync(path.join(remote, 'fake-ssh.args'))).toBe(false);
    expect(readState(home)).toBeNull();

    for (const bad of [['--parent', 'abc'], ['--parent'], ['--parent', '0']]) {
      const odd = spawnSync(exe, ['--tunnel', ...bad], { env: env(home), windowsHide: true, timeout: 15_000 });
      expect(odd.status, bad.join(' ')).toBe(2);
    }
    const j = journal(home);
    expect(j).toContain('канал до VPS: непонятный параметр «--parent abc» → запусти без него (QED.exe --tunnel)\n');
    expect(j).toContain('канал до VPS: непонятный параметр «--parent» → запусти без него (QED.exe --tunnel)\n');
    expect(j).toContain('канал до VPS: непонятный параметр «--parent 0» → запусти без него (QED.exe --tunnel)\n');
    expect(fs.existsSync(path.join(remote, 'fake-ssh.args'))).toBe(false);
  }, 30_000);

  it('no ssh_config → off, exit 0; no ssh.exe → failed with attention, exit 2; an unknown argument → exit 2', () => {
    const a = newHome([]);
    fs.rmSync(a.config);
    const none = spawnSync(exe, ['--tunnel'], { env: env(a.home), windowsHide: true, timeout: 15_000 });
    expect(none.status).toBe(0);
    expect(readState(a.home)).toMatchObject({ state: 'off', attention: false });
    expect(journal(a.home)).toMatch(/канал до VPS не настроен/);

    const b = newHome([]);
    const noSsh = spawnSync(exe, ['--tunnel'], { env: env(b.home, { QED_SSH: path.join(b.home, 'нет такого ssh.exe') }), windowsHide: true, timeout: 15_000 });
    expect(noSsh.status).toBe(2);
    expect(readState(b.home)).toMatchObject({ state: 'failed', reason: 'нет ssh.exe (клиент OpenSSH в Windows)', attention: true });
    expect(journal(b.home)).toMatch(/канал до VPS не запущен: нет ssh\.exe \(клиент OpenSSH в Windows\) → включи «Клиент OpenSSH» в параметрах Windows\n/);

    const odd = spawnSync(exe, ['--tunnel', '--port', '5'], { env: env(b.home), windowsHide: true, timeout: 15_000 });
    expect(odd.status).toBe(2);
    expect(journal(b.home)).toMatch(/канал до VPS: непонятный параметр «--port» → запусти без него \(QED\.exe --tunnel\)\n/);
  }, 30_000);

  it('the tray restarts a dead channel tied to itself, that channel leaves with it', async () => {
    const port = await freePort();
    const { home } = newHome(['auth-stay', 'auth-stay', 'auth-stay']);
    const t = startTunnel(home);
    await until('up', home, () => readState(home)?.state === 'up', 15_000);
    startTray(home, port);
    const h = await until('the server answers', home, () => health(port), 20_000);
    servers.push({ pid: h.pid, at: Date.now(), port });

    // the channel dies → the tray QED.exe starts another one within 5 s, tied to itself: --parent <its pid>
    const trays = buildProcs('--autostart');
    expect(trays).toHaveLength(1);
    killAlone(t.child);
    const next = await until(
      'another channel up',
      home,
      () => {
        const s = readState(home);
        return s && s.pid !== t.pid && s.state === 'up' ? s : null;
      },
      25_000,
    );
    expect(journal(home)).toMatch(/ QED\.exe: запускаю канал до VPS\n/);
    expect(buildPids(`--tunnel --parent ${trays[0].pid}`)).toEqual([next.pid]);
    const nextSsh = sshPids(home).at(-1)!;
    expect(alive(nextSsh)).toBe(true);

    // the tray QED.exe dies → its channel and that channel's ssh leave within 5 s
    await killProcesses(trays, { tree: false });
    await until('the channel gone with the tray', home, () => !alive(next.pid), 5_000);
    await until('its ssh gone', home, () => !alive(nextSsh), 5_000);
    expect(readState(home)).toMatchObject({ state: 'off', reason: 'значок QED у часов закрыт', pid: next.pid });
    expect(journal(home)).not.toMatch(/QED\.exe: (канал до VPS: )?ошибка/);
  }, 90_000);

  it('the tray restarts: the old tray takes its channel along, the new one brings up a channel of its own (the mutex lets it in)', async () => {
    const port = await freePort();
    const { home } = newHome(['auth-stay', 'auth-stay', 'auth-stay']);
    const a = startTray(home, port);
    const first = await until(
      'the channel of tray A up',
      home,
      () => {
        const s = readState(home);
        return s?.state === 'up' ? s : null;
      },
      25_000,
    );
    const h = await until('the server answers', home, () => health(port), 20_000);
    servers.push({ pid: h.pid, at: Date.now(), port }); // it answered just now
    expect(buildPids(`--tunnel --parent ${a.pid}`)).toEqual([first.pid]);
    const firstSsh = sshPids(home).at(-1)!;

    killAlone(a.child);
    await until('the channel of tray A gone', home, () => !alive(first.pid), 5_000);
    await until('its ssh gone', home, () => !alive(firstSsh), 5_000);
    expect(readState(home)).toMatchObject({ state: 'off', reason: 'значок QED у часов закрыт', pid: first.pid });

    // tray B finds the server of A running (it outlives the icon) and starts a channel of its own
    const b = startTray(home, port);
    const second = await until(
      'the channel of tray B up',
      home,
      () => {
        const s = readState(home);
        return s && s.pid !== first.pid && s.state === 'up' ? s : null;
      },
      25_000,
    );
    expect(buildPids(`--tunnel --parent ${b.pid}`)).toEqual([second.pid]);
    expect(journal(home)).toMatch(new RegExp(`на порту ${port} уже работает сервер QED: версия 0\\.0\\.0-tunnel, процесс ${h.pid} → слежу за ним\\n`));
    expect(sshPids(home)).toHaveLength(2);
  }, 90_000);
});
