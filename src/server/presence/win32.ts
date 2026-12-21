/**
 * Windows OS activity & foreground game detector (T-316).
 *
 * Uses one persistent, hidden PowerShell child process (`windowsHide: true`, stdin-triggered poll) that compiles
 * a small Win32 P/Invoke helper once in memory and answers each poll in < 1 ms:
 * - `GetLastInputInfo`: PC system idle time (affects PC presence only — never dampens Android/Mac work);
 * - `GetForegroundWindow` + `QueryFullProcessImageName` (+ UWP child window unwrap): foreground executable path;
 * - `SHQueryUserNotificationState`: official `QUNS_RUNNING_D3D_FULL_SCREEN` (3) fullscreen D3D detection;
 * - `HKCU:\Software\Valve\Steam\RunningAppID` (+ Apps\<id>\Name): active Steam game identification.
 *
 * Strictly opt-in: never spawned when `discord_presence` is off or on non-Windows platforms.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { NON_GAME_EXES } from './detectable.js';

/** Default Windows OS polling interval (5–10 s window per T-316). */
export const OS_POLL_INTERVAL_MS = 6_000;
const WORKER_RESTART_MIN_MS = 5_000;
const WORKER_RESTART_MAX_MS = 30_000;
const POLL_TIMEOUT_MS = 4_500;

export interface OsSample {
  /** PC system idle time from GetLastInputInfo, ms; null when unavailable. */
  idleMs: number | null;
  /** Full path of the foreground process executable (empty when unavailable). */
  exePath: string;
  /** Lowercase basename of the foreground executable (`cs2.exe`, empty when unavailable). */
  exeName: string;
  /** Win32 window class of the foreground window. */
  windowClass: string;
  /** True when Windows reports `QUNS_RUNNING_D3D_FULL_SCREEN` (3). */
  d3dFullscreen: boolean;
  /** True when foreground window covers full monitor bounds (excluding desktop/taskbar). */
  windowFullscreen: boolean;
  /** Steam `HKCU:\Software\Valve\Steam\RunningAppID` (0 when no Steam game is running). */
  steamRunningAppId: number;
  /** Steam game display name from registry for `steamRunningAppId`, if present. */
  steamGameName: string;
  /** Epoch ms when the sample was recorded. */
  at: number;
}

export interface GameDetectionConfig {
  /** User-added custom game executable names (normalized lowercase). */
  extraGames: readonly string[];
  /** User-excluded executable names never treated as games (normalized lowercase). */
  ignoreGames: readonly string[];
}

export type GameDetectionSource = 'manual' | 'steam' | 'detectable' | 'd3d';

export interface GameDetectionResult {
  isGame: boolean;
  name: string | null;
  source: GameDetectionSource | null;
}

export interface DetectableMatcher {
  match(exePath: string, exeName: string): { name: string } | null;
}

/** Desktop / shell classes that are never games even if they cover the whole monitor. */
const SHELL_WINDOW_CLASSES: ReadonlySet<string> = new Set([
  'progman',
  'workerw',
  'shell_traywnd',
  'shell_secondarytraywnd',
  'notifyiconoverflowwindow',
  'multitaskingviewframe',
  'windows.ui.core.corewindow',
]);

function matchesExeEntry(exeName: string, entry: string): boolean {
  const e = entry.trim().toLowerCase();
  if (!e || !exeName) return false;
  if (exeName === e) return true;
  const bareExe = exeName.endsWith('.exe') ? exeName.slice(0, -4) : exeName;
  const bareEntry = e.endsWith('.exe') ? e.slice(0, -4) : e;
  return bareExe !== '' && bareExe === bareEntry;
}

function prettyExeName(exeName: string): string {
  const base = exeName.replace(/\.exe$/i, '').trim();
  return base || exeName;
}

/**
 * Classifies whether the **foreground** window in `sample` is a game (T-316).
 *
 * Strictly checks the foreground window — never background processes — so minimizing a Steam or D3D game to
 * work in QED immediately reports `isGame: false` while the game stays running in the background.
 */
export function classifyForegroundGame(
  sample: OsSample,
  config: GameDetectionConfig,
  detectable?: DetectableMatcher | null,
): GameDetectionResult {
  const exeName = sample.exeName.trim().toLowerCase();
  const exePathNorm = sample.exePath.trim().replace(/\\/g, '/').toLowerCase();
  const cls = sample.windowClass.trim().toLowerCase();

  if (!exeName || SHELL_WINDOW_CLASSES.has(cls)) {
    return { isGame: false, name: null, source: null };
  }

  // 1. User exclusions override everything
  for (const ignored of config.ignoreGames) {
    if (matchesExeEntry(exeName, ignored)) return { isGame: false, name: null, source: null };
  }

  // 2. Manual user game list (checked before built-in exclusions so user can override)
  for (const extra of config.extraGames) {
    if (matchesExeEntry(exeName, extra)) {
      return { isGame: true, name: prettyExeName(exeName), source: 'manual' };
    }
  }

  // 3. Built-in non-game exclusions (browsers, IDEs, terminals, comms, media players, launchers, shell)
  if (NON_GAME_EXES.has(exeName)) {
    return { isGame: false, name: null, source: null };
  }

  // 4. Steam RunningAppID + foreground confirmation (game exe in steamapps/common or fullscreen)
  if (sample.steamRunningAppId > 0) {
    const inSteamCommon = exePathNorm.includes('/steamapps/common/');
    if (inSteamCommon || sample.d3dFullscreen || sample.windowFullscreen) {
      return {
        isGame: true,
        name: sample.steamGameName.trim() || prettyExeName(exeName),
        source: 'steam',
      };
    }
  }

  // 5. Cached official Discord detectable games catalog (win32 non-launchers)
  const det = detectable?.match(sample.exePath, exeName);
  if (det) {
    return { isGame: true, name: det.name, source: 'detectable' };
  }

  // 6. Exclusive D3D fullscreen fallback (`QUNS_RUNNING_D3D_FULL_SCREEN`)
  if (sample.d3dFullscreen) {
    return { isGame: true, name: prettyExeName(exeName), source: 'd3d' };
  }

  return { isGame: false, name: null, source: null };
}

/**
 * Persistent PowerShell script that compiles a Win32 P/Invoke helper once and prints one compact JSON line per
 * stdin line. Exits immediately on EOF or `"quit"`.
 */
export const WIN32_PROBE_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

public static class QedWinProbe {
  [StructLayout(LayoutKind.Sequential)]
  private struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

  [DllImport("user32.dll")]
  private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

  [DllImport("user32.dll")]
  private static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("shell32.dll")]
  private static extern int SHQueryUserNotificationState(out int pquns);

  private static string QueryExePath(uint pid) {
    if (pid == 0) return "";
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h != IntPtr.Zero) {
      try {
        var sb = new StringBuilder(1024);
        uint sz = (uint)sb.Capacity;
        if (QueryFullProcessImageName(h, 0, sb, ref sz) && sz > 0) return sb.ToString();
      } finally {
        CloseHandle(h);
      }
    }
    try {
      using (var p = Process.GetProcessById((int)pid)) {
        return p.ProcessName + ".exe";
      }
    } catch {
      return "";
    }
  }

  private static uint UnwrapUwpPid(IntPtr hwnd, uint outerPid) {
    uint realPid = outerPid;
    EnumChildWindows(hwnd, (child, lp) => {
      uint cpid = 0;
      GetWindowThreadProcessId(child, out cpid);
      if (cpid != 0 && cpid != outerPid) {
        realPid = cpid;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return realPid;
  }

  private static string JsonStr(string s) {
    if (s == null) return "\\"\\"";
    var sb = new StringBuilder(s.Length + 2);
    sb.Append('"');
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\\\\') sb.Append("\\\\\\\\");
      else if (c == '"') sb.Append("\\\\\\"");
      else if (c == '\\n') sb.Append("\\\\n");
      else if (c == '\\r') sb.Append("\\\\r");
      else if (c == '\\t') sb.Append("\\\\t");
      else if (c < 32) sb.AppendFormat("\\\\u{0:x4}", (int)c);
      else sb.Append(c);
    }
    sb.Append('"');
    return sb.ToString();
  }

  public static string Poll() {
    long idleMs = -1;
    var lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (GetLastInputInfo(ref lii)) {
      uint tick = unchecked((uint)Environment.TickCount);
      idleMs = (long)unchecked(tick - lii.dwTime);
    }

    string exePath = "";
    string exeName = "";
    string winClass = "";
    bool winFull = false;

    IntPtr hwnd = GetForegroundWindow();
    if (hwnd != IntPtr.Zero) {
      var csb = new StringBuilder(256);
      if (GetClassName(hwnd, csb, csb.Capacity) > 0) winClass = csb.ToString();

      uint pid = 0;
      GetWindowThreadProcessId(hwnd, out pid);
      exePath = QueryExePath(pid);
      exeName = exePath.Length > 0 ? Path.GetFileName(exePath).ToLowerInvariant() : "";
      if (exeName == "applicationframehost.exe") {
        uint realPid = UnwrapUwpPid(hwnd, pid);
        if (realPid != pid) {
          string inner = QueryExePath(realPid);
          if (inner.Length > 0) {
            exePath = inner;
            exeName = Path.GetFileName(inner).ToLowerInvariant();
          }
        }
      }

      RECT wr;
      if (GetWindowRect(hwnd, out wr)) {
        IntPtr hMon = MonitorFromWindow(hwnd, 2);
        if (hMon != IntPtr.Zero) {
          var mi = new MONITORINFO();
          mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
          if (GetMonitorInfo(hMon, ref mi)) {
            int w = wr.Right - wr.Left;
            int h = wr.Bottom - wr.Top;
            int mw = mi.rcMonitor.Right - mi.rcMonitor.Left;
            int mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
            winFull = mw > 0 && mh > 0 && w >= mw && h >= mh &&
                      wr.Left <= mi.rcMonitor.Left + 2 && wr.Top <= mi.rcMonitor.Top + 2;
          }
        }
      }
    }

    bool d3dFull = false;
    try {
      int quns = 0;
      if (SHQueryUserNotificationState(out quns) == 0 && quns == 3) d3dFull = true;
    } catch {}

    int steamAppId = 0;
    string steamName = "";
    try {
      object v = Registry.GetValue(@"HKEY_CURRENT_USER\\Software\\Valve\\Steam", "RunningAppID", 0);
      if (v != null) steamAppId = Convert.ToInt32(v);
      if (steamAppId > 0) {
        object nm = Registry.GetValue(@"HKEY_CURRENT_USER\\Software\\Valve\\Steam\\Apps\\" + steamAppId, "Name", "");
        if (nm != null) steamName = nm.ToString();
      }
    } catch {}

    return "{"
      + "\\"idleMs\\":" + (idleMs >= 0 ? idleMs.ToString() : "null")
      + ",\\"exePath\\":" + JsonStr(exePath)
      + ",\\"exeName\\":" + JsonStr(exeName)
      + ",\\"windowClass\\":" + JsonStr(winClass)
      + ",\\"d3dFullscreen\\":" + (d3dFull ? "true" : "false")
      + ",\\"windowFullscreen\\":" + (winFull ? "true" : "false")
      + ",\\"steamRunningAppId\\":" + steamAppId.ToString()
      + ",\\"steamGameName\\":" + JsonStr(steamName)
      + "}";
  }
}
"@

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq "quit") { break }
  try {
    [Console]::Out.WriteLine([QedWinProbe]::Poll())
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine("{}")
    [Console]::Out.Flush()
  }
}
`;

export function parseRawOsSample(line: string, at: number): OsSample | null {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    return {
      idleMs: typeof o.idleMs === 'number' && Number.isFinite(o.idleMs) && o.idleMs >= 0 ? o.idleMs : null,
      exePath: typeof o.exePath === 'string' ? o.exePath : '',
      exeName: typeof o.exeName === 'string' ? o.exeName.toLowerCase() : '',
      windowClass: typeof o.windowClass === 'string' ? o.windowClass : '',
      d3dFullscreen: o.d3dFullscreen === true,
      windowFullscreen: o.windowFullscreen === true,
      steamRunningAppId: typeof o.steamRunningAppId === 'number' && Number.isInteger(o.steamRunningAppId) && o.steamRunningAppId > 0 ? o.steamRunningAppId : 0,
      steamGameName: typeof o.steamGameName === 'string' ? o.steamGameName : '',
      at,
    };
  } catch {
    return null;
  }
}

export interface OsMonitor {
  start(): void;
  stop(): void;
  running(): boolean;
}

export interface Win32OsMonitorOptions {
  onSample: (sample: OsSample) => void;
  log?: (line: string) => void;
  pollMs?: number;
  now?: () => number;
  platform?: NodeJS.Platform;
}

/**
 * Persistent Windows OS monitor running a single hidden PowerShell worker while started.
 * Calling `stop()` immediately terminates the worker and all timers.
 */
export class Win32OsMonitor implements OsMonitor {
  private readonly onSample: (sample: OsSample) => void;
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  private active = false;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private awaitingReply = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private replyTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartDelay = WORKER_RESTART_MIN_MS;
  private buf = '';

  constructor(opts: Win32OsMonitorOptions) {
    this.onSample = opts.onSample;
    this.log = opts.log ?? (() => {});
    this.pollMs = opts.pollMs ?? OS_POLL_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
    this.platform = opts.platform ?? process.platform;
  }

  running(): boolean {
    return this.active;
  }

  start(): void {
    if (this.active || this.platform !== 'win32') return;
    this.active = true;
    this.restartDelay = WORKER_RESTART_MIN_MS;
    this.spawnWorker();
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    this.killWorker();
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.replyTimer) {
      clearTimeout(this.replyTimer);
      this.replyTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private killWorker(): void {
    const p = this.proc;
    this.proc = null;
    this.ready = false;
    this.awaitingReply = false;
    this.buf = '';
    if (!p) return;
    try {
      p.stdin.write('quit\n');
      p.stdin.end();
    } catch {
      /* closing */
    }
    const killer = setTimeout(() => {
      try {
        if (p.exitCode === null && !p.killed) p.kill();
      } catch {
        /* already exited */
      }
    }, 800);
    killer.unref?.();
    p.once('exit', () => clearTimeout(killer));
  }

  private spawnWorker(): void {
    if (!this.active || this.proc) return;
    const encoded = Buffer.from(WIN32_PROBE_PS, 'utf16le').toString('base64');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      this.log(`статус Discord: опрос окон ОС не запустился — ${(e as Error).message}`);
      this.scheduleRestart();
      return;
    }
    this.proc = child;
    this.ready = false;
    this.awaitingReply = false;
    this.buf = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.proc !== child) return;
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '').trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        if (!this.ready && line === 'READY') {
          this.ready = true;
          this.restartDelay = WORKER_RESTART_MIN_MS;
          this.beginPolling();
          this.requestPoll();
          continue;
        }
        if (this.replyTimer) {
          clearTimeout(this.replyTimer);
          this.replyTimer = null;
        }
        this.awaitingReply = false;
        const sample = parseRawOsSample(line, this.now());
        if (sample && this.active) {
          try {
            this.onSample(sample);
          } catch (e) {
            this.log(`статус Discord: ошибка обработки снимка ОС — ${(e as Error).message}`);
          }
        }
      }
    });

    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-300);
    });

    const onEnd = () => {
      if (this.proc !== child) return;
      this.proc = null;
      this.ready = false;
      this.awaitingReply = false;
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      if (this.replyTimer) {
        clearTimeout(this.replyTimer);
        this.replyTimer = null;
      }
      if (this.active) {
        if (stderrTail.trim()) this.log(`статус Discord: опрос окон ОС остановился (${stderrTail.trim().split('\n')[0]})`);
        this.scheduleRestart();
      }
    };
    child.on('error', (e) => {
      stderrTail = e.message;
      onEnd();
    });
    child.on('exit', onEnd);
  }

  private beginPolling(): void {
    if (this.pollTimer || !this.active) return;
    this.pollTimer = setInterval(() => this.requestPoll(), this.pollMs);
    this.pollTimer.unref?.();
  }

  private requestPoll(): void {
    if (!this.active || !this.proc || !this.ready || this.awaitingReply) return;
    this.awaitingReply = true;
    try {
      this.proc.stdin.write('poll\n');
    } catch {
      this.killWorker();
      this.scheduleRestart();
      return;
    }
    this.replyTimer = setTimeout(() => {
      this.replyTimer = null;
      if (!this.active) return;
      this.killWorker();
      this.scheduleRestart();
    }, POLL_TIMEOUT_MS);
    this.replyTimer.unref?.();
  }

  private scheduleRestart(): void {
    if (!this.active || this.restartTimer) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(WORKER_RESTART_MAX_MS, this.restartDelay * 2);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.active) this.spawnWorker();
    }, delay);
    this.restartTimer.unref?.();
  }
}
