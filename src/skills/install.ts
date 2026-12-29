/**
 * `qed install [--uninstall] [--dry-run]` — hooks in Claude Code settings.json + skills in <claudeHome>/skills (SPEC §«Команды CLI» "skills")
 * + styles of answers in <claudeHome>/output-styles (T-223, `STYLE_FILES`)
 * + Windows launcher in the package root and on the desktop:
 *   - `QED.exe` — the server without a console window and an icon next to the clock, built from
 *     src/skills/launcher/QED.cs by the csc.exe of the .NET Framework (launcher.ts: build, stamp, swap of a running exe);
 *   - `QED.lnk` on the desktop → QED.exe; when it cannot be built (no csc, a compile error) →
 *     `conhost.exe --headless "<node>" "<cli>" serve --open --log "<~/.qed/server.log>"` (no window, no tray icon);
 *   - `qed-serve.cmd` — the console launch `node … serve --open`.
 *   `--uninstall` leaves unrecognised or modified .cmd and .lnk files and removes the Run value only for this QED.exe.
 *
 * settings.json shape (https://code.claude.com/docs/en/hooks, "Hook locations" / "Matcher patterns" / "Common fields"):
 *   { "hooks": { "<Event>": [ { "matcher": "", "hooks": [ { "type": "command", "command": "...", "timeout": <seconds> } ] } ] } }
 * - `timeout` is in SECONDS (doc_hooks.md, Common fields: "Seconds before canceling").
 * - `matcher: ""` (or omitted / "*") = match all; on events without matcher support it is silently ignored.
 * - Notification matcher narrows to the types `qed hook notification` reacts to (SPEC §«Сессии, обработчики, живое состояние»): the exact-match list
 *   `permission_prompt|idle_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input`.
 * - SessionEnd hooks share a 1.5 s budget → timeout 1.
 * - PreToolUse matcher `Agent|Task|SendMessage`: `qed hook agent-call` drops `name` from the call (T-058), appends
 *   the rule «the answer as text, no REPORT*.md» (T-175), and applies active profile `layout_switch` / `send_mode=file`
 *   delivery to built-in subagent prompts and `SendMessage` payloads (T-367).
 *
 * Ours are recognised by `command` ending the CLI path with `dist/cli.js` or `src/cli.ts` followed by `hook <event>`
 * (path-independent, so a moved package updates its entries instead of duplicating them; both `/` and `\` accepted).
 */
import { BUILTIN_SKILLS, isOptionalSkill, type BuiltinSkillName, type OptionalSkillName } from '../shared/api.js';
import { allClaudeHomes } from '../shared/accounts.js';
import { PACKAGE_ROOT, selfCommand } from '../shared/self.js';
import { readSettings, serverLogPath, settingsPath as boardSettingsPath } from '../shared/settings.js';
import {
  InstallFiles,
  STYLES_DIR,
  STYLE_FILES,
  claudeHomeDir,
  renderStyleFile,
  type SkillAction,
  type SkillChange,
  type StyleAction,
  type StyleChange,
} from '../shared/skills.js';
import { LauncherFiles } from './launcher-files.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXE_NAME,
  buildLauncherExe,
  findCsc,
  packageVersion,
  parseRunValueRead,
  removeLauncherExe,
  runValueName,
  runValuePointsAt,
  type CompileRunner,
  type ExeAction,
} from './launcher.js';

export const SKILL_NAMES = BUILTIN_SKILLS;
export type SkillName = BuiltinSkillName;
export { STYLE_FILES, STYLES_DIR, claudeHomeDir, type SkillAction, type SkillChange, type StyleAction, type StyleChange };

export interface HookSpec {
  /** settings.json event key */
  event: string;
  /** `qed hook <arg>` */
  arg: string;
  /** seconds */
  timeout: number;
  matcher: string;
}

export const HOOK_SPECS: readonly HookSpec[] = [
  { event: 'SessionStart', arg: 'session-start', timeout: 5, matcher: '' },
  // a card without links holds the prompt till the board's link search ends (≤ LINK_WAIT_MAX_SEC = 60 s, T-107); any
  // other prompt passes in a fraction of a second, as before
  { event: 'UserPromptSubmit', arg: 'user-prompt-submit', timeout: 75, matcher: '' },
  { event: 'Stop', arg: 'stop', timeout: 10, matcher: '' },
  // a turn that ended on an API error (the limit, Anthropic overloaded) sends no Stop — only this (T-100)
  { event: 'StopFailure', arg: 'stop-failure', timeout: 3, matcher: '' },
  {
    event: 'Notification',
    arg: 'notification',
    timeout: 3,
    matcher: 'permission_prompt|idle_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input',
  },
  { event: 'SessionEnd', arg: 'session-end', timeout: 1, matcher: '' },
  // drops `name` (T-058), adds report-as-text rule (T-175), and applies active profile layout_switch / send_mode=file (T-367)
  { event: 'PreToolUse', arg: 'agent-call', timeout: 5, matcher: 'Agent|Task|SendMessage' },
];

export const SETTINGS_FILE = 'settings.json';

/** Characters that need no quoting in bash / cmd / PowerShell (conservative). */
const SAFE_TOKEN_RE = /^[A-Za-z0-9_./:+=@%,-]+$/;

/**
 * Shell token for settings.json hook commands. Claude Code runs command hooks through bash (Git Bash on Windows;
 * doc_hooks.md, "shell": defaults to "bash"). An unquoted backslash is bash's escape character, so a raw
 * Windows path `C:\Work\…` would collapse to `C:Work…` — hence forward slashes on win32 (node accepts them)
 * and double quotes around anything outside SAFE_TOKEN_RE (spaces, cyrillic, `$`, `'`, parentheses …).
 */
export function shellToken(s: string): string {
  const t = process.platform === 'win32' ? s.replace(/\\/g, '/') : s;
  if (SAFE_TOKEN_RE.test(t)) return t;
  return `"${t.replace(/(["\\$`])/g, '\\$1')}"`;
}

/** `"<node>" "<abs>/dist/cli.js" hook <arg>` — absolute, PATH-independent (SPEC §«Команды CLI»), built on selfCommand(). */
export function hookCommandLine(arg: string): string {
  return [...selfCommand(), 'hook', arg].map(shellToken).join(' ');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Our handler: `…{/|\}dist{/|\}cli.js["] hook <arg>` or `…src/cli.ts hook <arg>` (any package path). */
export function isOurCommand(command: unknown, arg: string): boolean {
  if (typeof command !== 'string') return false;
  const re = new RegExp(`[\\\\/](?:dist[\\\\/]cli\\.js|src[\\\\/]cli\\.ts)"?\\s+hook\\s+${escapeRe(arg)}(?:\\s|$)`);
  return re.test(command);
}

// ---------- types ---------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

export type HookAction = 'added' | 'updated' | 'unchanged' | 'removed' | 'absent';
export interface HookChange {
  event: string;
  action: HookAction;
  command: string;
  timeout: number;
  matcher: string;
}
export interface InstallResult {
  mode: 'install' | 'uninstall';
  dryRun: boolean;
  claudeHome: string;
  settingsPath: string;
  /** backup written (null when nothing was written) */
  backup: string | null;
  /** settings.json content changed (written unless dry-run) */
  settingsChanged: boolean;
  hooks: HookChange[];
  skills: SkillChange[];
  keptFiles: string[];
  styles: StyleChange[];
  launcher: LauncherChange;
}

export interface InstallOptions extends LauncherOverrides {
  uninstall?: boolean;
  dryRun?: boolean;
  /** override claudeHomeDir() */
  claudeHome?: string;
  /** override <PACKAGE_ROOT>/skills */
  skillsSource?: string;
  /** override <PACKAGE_ROOT>/output-styles */
  stylesSource?: string;
  /** override hookCommandLine (tests) */
  commandLine?: (arg: string) => string;
  /** override disabled built-in optional skills (default: read from ~/.qed/settings.json) */
  disabledSkills?: readonly OptionalSkillName[];
}

// ---------- Windows launcher: QED.exe + QED.lnk on the desktop + qed-serve.cmd in the package ----------------

export const LNK_NAME = 'QED.lnk';
export const CMD_NAME = 'qed-serve.cmd';
/**
 * The QED icon, 16–256 px (built by ui/icon/build.mjs, also the browser's favicon.ico): the shortcut's icon and the
 * file icon of QED.exe (`/win32icon`); QED.exe loads the same file for its icon next to the clock.
 */
export const LAUNCHER_ICON = path.join(PACKAGE_ROOT, 'ui', 'public', 'favicon.ico');
/** shell32.dll icon index when the .ico is missing: white panel with a check mark */
export const LAUNCHER_ICON_INDEX = 87;
/** `qed serve --open`: qed-serve.cmd and the conhost shortcut start the server and open the board */
export const LAUNCHER_ARGS = ['serve', '--open'] as const;

export interface PsResult {
  status: number | null;
  stdout: string;
  stderr: string;
}
/** Runs a PowerShell script text; injected in tests so no PowerShell is spawned there. */
export type PsRunner = (script: string) => PsResult;

/** powershell.exe -EncodedCommand: no quoting issues for paths with spaces, quotes or cyrillic. */
export function runPowerShell(script: string): PsResult {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error) return { status: null, stdout: '', stderr: r.error.message };
  return { status: r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

/** PowerShell single-quoted literal (`'` doubled). */
export const psq = (s: string): string => `'${s.replace(/'/g, "''")}'`;

const PS_UTF8 = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8';
/** Prints the user's Desktop folder (honours a Desktop moved to OneDrive). */
export const PS_DESKTOP_SCRIPT = `${PS_UTF8}\n[Environment]::GetFolderPath('Desktop')`;

export interface LauncherSpec {
  /** <desktop>/QED.lnk */
  lnk: string;
  /** <launcherDir>/qed-serve.cmd */
  cmd: string;
  /** node.exe */
  target: string;
  /** the CLI after node: `<abs>/dist/cli.js` (tsx's cli.mjs + src/cli.ts before a build) */
  cli: string[];
  /** `"<abs>/dist/cli.js" serve --open` — qed-serve.cmd and the conhost shortcut */
  args: string;
  /** package root */
  cwd: string;
  /** IconLocation `<file>,<index>`: the QED .ico, or shell32.dll when it is missing */
  icon: string;
  /** <launcherDir>/QED.exe — what the shortcut starts when it is built */
  exe: string;
}

/** `<file>,<index>` for the shortcut: the .ico if it exists, else the shell32.dll icon */
export function launcherIcon(iconFile: string = LAUNCHER_ICON, env: NodeJS.ProcessEnv = process.env): string {
  if (fs.existsSync(iconFile)) return `${path.resolve(iconFile)},0`;
  return `${path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'shell32.dll')},${LAUNCHER_ICON_INDEX}`;
}

/** Shortcut/launcher parameters from selfCommand() (dist if built, else tsx on src — same rule as the hooks). */
export function launcherSpec(
  desktopDir: string,
  launcherDir: string = PACKAGE_ROOT,
  command: string[] = selfCommand(),
  icon: string = launcherIcon(),
): LauncherSpec {
  const [target, ...cli] = command;
  return {
    lnk: path.join(desktopDir, LNK_NAME),
    cmd: path.join(launcherDir, CMD_NAME),
    target,
    cli,
    args: [...cli.map((p) => `"${p}"`), ...LAUNCHER_ARGS].join(' '),
    cwd: path.resolve(launcherDir),
    icon,
    exe: path.join(path.resolve(launcherDir), EXE_NAME),
  };
}

/** What QED.lnk starts: QED.exe, or conhost.exe --headless with the server when QED.exe could not be built. */
export type LnkTarget = 'exe' | 'conhost';

export interface ShortcutSpec {
  lnk: string;
  target: string;
  args: string;
  cwd: string;
  icon: string;
  /** 1 — normal: QED.exe has no window to show; 7 — minimized (conhost --headless shows none either) */
  windowStyle: 1 | 7;
}

/** `<SystemRoot>\System32\conhost.exe` */
export function conhostPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
}

/**
 * The shortcut: `exe` → QED.exe without arguments; `conhost` → `conhost.exe --headless "<node>" "<cli>" serve --open
 * --log "<server.log>"` — no console window either (undocumented flag), but no tray icon and no soft stop at sign-out.
 */
export function shortcutSpec(spec: LauncherSpec, target: LnkTarget, env: NodeJS.ProcessEnv = process.env): ShortcutSpec {
  if (target === 'exe') return { lnk: spec.lnk, target: spec.exe, args: '', cwd: spec.cwd, icon: spec.icon, windowStyle: 1 };
  return {
    lnk: spec.lnk,
    target: conhostPath(env),
    args: `--headless "${spec.target}" ${spec.args} --log "${serverLogPath(env)}"`,
    cwd: spec.cwd,
    icon: spec.icon,
    windowStyle: 7,
  };
}

/** WScript.Shell writes a fresh .lnk in a private staging directory. */
export function shortcutScript(s: ShortcutSpec): string {
  return [
    PS_UTF8,
    "$ErrorActionPreference = 'Stop'",
    '$sh = New-Object -ComObject WScript.Shell',
    `$lnk = $sh.CreateShortcut(${psq(s.lnk)})`,
    `$lnk.TargetPath = ${psq(s.target)}`,
    `$lnk.Arguments = ${psq(s.args)}`,
    `$lnk.WorkingDirectory = ${psq(s.cwd)}`,
    `$lnk.WindowStyle = ${s.windowStyle}`,
    `$lnk.IconLocation = ${psq(s.icon)}`,
    "$lnk.Description = 'QED: доска задач и сессии агентов'",
    '$lnk.Save()',
  ].join('\n');
}

/** Run key of the current user: programs Windows starts at sign-in (QED.exe writes its value from its menu). */
export const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

/** Prints `absent` or `value:<command line>` of the Run value `name` (launcher.ts `parseRunValueRead`). */
export function runValueReadScript(name: string): string {
  return [
    PS_UTF8,
    `$v = (Get-ItemProperty -LiteralPath ${psq(RUN_KEY)} -Name ${psq(name)} -ErrorAction SilentlyContinue).${psq(name)}`,
    "if ($null -eq $v) { 'absent' } else { 'value:' + $v }",
  ].join('\n');
}

/** Removes the Run value only while it still holds `command` (it may change after the read); prints `removed` or `changed`. */
export function runValueRemoveScript(name: string, command: string): string {
  return [
    PS_UTF8,
    "$ErrorActionPreference = 'Stop'",
    `$v = (Get-ItemProperty -LiteralPath ${psq(RUN_KEY)} -Name ${psq(name)} -ErrorAction SilentlyContinue).${psq(name)}`,
    `if ($v -cne ${psq(command)}) { 'changed' } else { Remove-ItemProperty -LiteralPath ${psq(RUN_KEY)} -Name ${psq(name)}; 'removed' }`,
  ].join('\n');
}

/** qed-serve.cmd: the same launch for the case the shortcut could not be created. ASCII only (cmd reads OEM code page). */
export function launcherCmdText(spec: LauncherSpec): string {
  return ['@echo off', 'rem QED launcher: starts the server and opens the board (same as QED.lnk on the desktop)', `cd /d "${spec.cwd}"`, `"${spec.target}" ${spec.args} %*`, ''].join(
    '\r\n',
  );
}

export type LnkAction = 'created' | 'updated' | 'removed' | 'absent' | 'skipped' | 'failed' | 'kept';
export type CmdAction = 'written' | 'unchanged' | 'removed' | 'absent' | 'skipped' | 'kept';
/**
 * The Run value on uninstall: removed — it started this QED.exe; foreign — it starts another file, left as is;
 * unknown — dry-run (nothing is read); failed — PowerShell could not read or remove it.
 */
export type AutostartAction = 'removed' | 'absent' | 'foreign' | 'unknown' | 'failed';
export interface LauncherChange {
  /** QED.lnk path; null when the desktop is unknown (dry-run without QED_DESKTOP_DIR) or skipped */
  lnk: string | null;
  lnkAction: LnkAction;
  /** install: what QED.lnk starts (QED.exe, or conhost when QED.exe is not built); null on uninstall and when skipped */
  lnkTarget: LnkTarget | null;
  /** qed-serve.cmd path; null when skipped */
  cmd: string | null;
  cmdAction: CmdAction;
  /** <launcherDir>/QED.exe; null when skipped */
  exe: string | null;
  exeAction: ExeAction;
  /** why QED.exe is not built (no csc, a compile error) or not removed */
  exeReason?: string;
  /** uninstall: copies of QED.exe a running QED.exe keeps (delete them after it exits) */
  exeLeft?: string[];
  /** uninstall only: the Run value that starts QED.exe at Windows sign-in */
  autostart?: AutostartAction;
  /** autostart foreign: the command line the value starts */
  autostartValue?: string;
  /** autostart failed: why */
  autostartReason?: string;
  /** why the shortcut is skipped/failed */
  reason?: string;
}

export interface LauncherOverrides {
  /** desktop folder; default env QED_DESKTOP_DIR, else PowerShell [Environment]::GetFolderPath('Desktop') */
  desktopDir?: string;
  /** where qed-serve.cmd goes; default PACKAGE_ROOT */
  launcherDir?: string;
  /** PowerShell runner; default runPowerShell (tests inject a fake) */
  runner?: PsRunner;
  /** default process.platform; the launcher exists on win32 only */
  platform?: NodeJS.Platform;
  /** default selfCommand() */
  command?: string[];
  /** default LAUNCHER_ICON (tests point it at a missing file to get the shell32 fallback) */
  iconFile?: string;
  env?: NodeJS.ProcessEnv;
  /** csc.exe; default findCsc(env); null — as if this Windows had none */
  csc?: string | null;
  /** runs csc.exe; default runCompile (tests inject a fake: no compiler is spawned there) */
  compile?: CompileRunner;
  /** QED.cs; default LAUNCHER_SOURCE */
  source?: string;
  /** QedBuild.Version; default the package.json version */
  version?: string;
  /** time of `QED.exe.old-<time>` and of the settings.json backup */
  now?: Date;
}

export interface LauncherOptions extends LauncherOverrides {
  uninstall: boolean;
  dryRun: boolean;
}

const firstLine = (s: string): string => s.trim().split(/\r?\n/)[0] ?? '';

/** Uninstall: removes the Run value only when it starts `exe` (`runValuePointsAt`); a foreign one is left and reported. */
function removeAutostart(runner: PsRunner, name: string, exe: string): Pick<LauncherChange, 'autostart' | 'autostartValue' | 'autostartReason'> {
  const read = parseRunValueRead(runner(runValueReadScript(name)));
  if (read.kind === 'absent') return { autostart: 'absent' };
  if (read.kind === 'failed') return { autostart: 'failed', autostartReason: read.reason };
  if (!runValuePointsAt(read.command, exe)) return { autostart: 'foreign', autostartValue: read.command };
  const r = runner(runValueRemoveScript(name, read.command));
  const said = r.stdout.trim().split(/\r?\n/).pop()?.trim();
  if (r.status === 0 && said === 'removed') return { autostart: 'removed' };
  if (r.status === 0 && said === 'changed') return { autostart: 'failed', autostartReason: 'запись изменилась, пока её проверяли → запусти qed install --uninstall ещё раз' };
  return { autostart: 'failed', autostartReason: firstLine(r.stderr) || firstLine(r.stdout) || `PowerShell: код выхода ${r.status}` };
}

/**
 * Builds/removes QED.exe, creates/removes QED.lnk and qed-serve.cmd; uninstall also removes our Run value.
 * Idempotent; never throws for a PowerShell or csc failure — reports `failed` with the reason (no csc or a compile
 * error → the shortcut goes through conhost; no shortcut → qed-serve.cmd remains the launch).
 */
export function installLauncher(o: LauncherOptions): LauncherChange {
  const platform = o.platform ?? process.platform;
  if (platform !== 'win32')
    return {
      lnk: null,
      lnkAction: 'skipped',
      lnkTarget: null,
      cmd: null,
      cmdAction: 'skipped',
      exe: null,
      exeAction: 'skipped',
      reason: 'ярлык, QED.exe и qed-serve.cmd только для Windows',
    };
  const env = o.env ?? process.env;
  const runner = o.runner ?? runPowerShell;
  const launcherDir = path.resolve(o.launcherDir ?? PACKAGE_ROOT);
  const when = backupStamp(o.now ?? new Date());

  let desktop = o.desktopDir ? path.resolve(o.desktopDir) : env.QED_DESKTOP_DIR ? path.resolve(env.QED_DESKTOP_DIR) : null;
  let reason: string | undefined;
  if (!desktop && !o.dryRun) {
    const r = runner(PS_DESKTOP_SCRIPT);
    const out = r.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
    if (r.status === 0 && out) desktop = path.resolve(out);
    else reason = `PowerShell не назвал рабочий стол (${firstLine(r.stderr) || firstLine(r.stdout) || `код выхода ${r.status}`})`;
  }

  const spec = launcherSpec(desktop ?? launcherDir, launcherDir, o.command, launcherIcon(o.iconFile, env));
  const files = new LauncherFiles(launcherDir);
  const before = files.inspect('cmd', spec.cmd);
  const cmd = o.uninstall ? undefined : Buffer.from(launcherCmdText(spec));
  let cmdAction: CmdAction = 'kept';
  if (before !== null) {
    cmdAction = cmd ? (before?.equals(cmd) ? 'unchanged' : 'written') : before ? 'removed' : 'absent';
    if (!o.dryRun && !files.apply('cmd', spec.cmd, before, cmd)) cmdAction = 'kept';
  }

  // QED.exe before the shortcut: the shortcut starts it, or conhost when it could not be built
  const iconFile = o.iconFile ?? LAUNCHER_ICON;
  const exe = o.uninstall
    ? removeLauncherExe(launcherDir, { dryRun: o.dryRun, when })
    : buildLauncherExe({
        dir: launcherDir,
        values: { node: spec.target, cli: spec.cli, root: launcherDir, version: o.version ?? packageVersion() },
        source: o.source,
        csc: o.csc !== undefined ? o.csc : findCsc(env),
        icon: fs.existsSync(iconFile) ? path.resolve(iconFile) : null,
        compile: o.compile,
        dryRun: o.dryRun,
        when,
      });
  const lnkTarget: LnkTarget | null = o.uninstall ? null : exe.action === 'failed' ? 'conhost' : 'exe';
  const exeFields: Pick<LauncherChange, 'exe' | 'exeAction' | 'exeReason' | 'exeLeft'> = {
    exe: exe.exe,
    exeAction: exe.action,
    ...(exe.reason ? { exeReason: exe.reason } : {}),
    ...(exe.left ? { exeLeft: exe.left } : {}),
  };
  // the Run value is written by QED.exe from its menu; only uninstall touches it here (dry-run reads nothing)
  const autostart = o.uninstall ? (o.dryRun ? { autostart: 'unknown' as const } : removeAutostart(runner, runValueName(env), exe.exe)) : {};

  if (!desktop) {
    if (!o.dryRun) files.save(o.uninstall);
    // dry-run without QED_DESKTOP_DIR: no PowerShell call, path unknown; or the query failed
    const lnkAction: LnkAction = o.dryRun ? (o.uninstall ? 'removed' : 'created') : 'failed';
    return { lnk: null, lnkAction, lnkTarget, cmd: spec.cmd, cmdAction, ...exeFields, ...autostart, ...(reason ? { reason } : {}) };
  }

  const link = files.inspect('lnk', spec.lnk);
  let lnkAction: LnkAction = 'kept';
  if (link !== null) {
    lnkAction = o.uninstall ? (link ? 'removed' : 'absent') : link ? 'updated' : 'created';
    if (!o.dryRun && o.uninstall) {
      if (!files.apply('lnk', spec.lnk, link)) lnkAction = 'kept';
    } else if (!o.dryRun) {
      const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-shortcut-'));
      try {
        const lnk = path.join(stage, LNK_NAME);
        const r = runner(shortcutScript({ ...shortcutSpec(spec, lnkTarget ?? 'conhost', env), lnk }));
        if (r.status !== 0) {
          lnkAction = 'failed';
          reason = firstLine(r.stderr) || firstLine(r.stdout) || `PowerShell: код выхода ${r.status}`;
        } else if (!fs.existsSync(lnk)) {
          lnkAction = 'failed';
          reason = 'PowerShell отработал, но файл ярлыка не появился';
        } else if (!files.apply('lnk', spec.lnk, link, fs.readFileSync(lnk))) lnkAction = 'kept';
      } catch (e) {
        lnkAction = 'failed';
        reason = (e as Error).message;
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  if (!o.dryRun) files.save(o.uninstall);
  return { lnk: spec.lnk, lnkAction, lnkTarget: lnkAction === 'kept' ? null : lnkTarget, cmd: spec.cmd, cmdAction, ...exeFields, ...autostart, ...(reason ? { reason } : {}) };
}

// ---------- settings.json planning (pure) ---------------------------------------------

/** «settings.json: <что не так> — ничего не изменено (<полный путь>)»: the file name first, its path last. */
export class SettingsError extends Error {
  constructor(message: string, public readonly file: string) {
    super(`${path.basename(file)}: ${message} — ничего не изменено (${file})`);
    this.name = 'SettingsError';
  }
}

export function parseSettings(text: string, file: string): Json {
  const src = text.replace(/^﻿/, '');
  if (src.trim() === '') return {}; // empty file = no settings yet
  let data: unknown;
  try {
    data = JSON.parse(src);
  } catch (e) {
    throw new SettingsError(`не читается как JSON (${(e as Error).message})`, file);
  }
  if (!isObject(data)) throw new SettingsError('корень файла должен быть объектом', file);
  return data;
}

/** Applies our hook entries to a parsed settings object. Returns a new object; `settings` is not mutated. */
export function planHooks(
  settings: Json,
  opts: { uninstall: boolean; commandLine: (arg: string) => string; file: string },
): { next: Json; hooks: HookChange[] } {
  const next: Json = JSON.parse(JSON.stringify(settings));
  if (next.hooks !== undefined && !isObject(next.hooks)) throw new SettingsError('поле hooks должно быть объектом', opts.file);
  const hooks: Json = isObject(next.hooks) ? next.hooks : {};
  const changes: HookChange[] = [];

  for (const spec of HOOK_SPECS) {
    const command = opts.commandLine(spec.arg);
    const raw = hooks[spec.event];
    if (raw !== undefined && !Array.isArray(raw)) throw new SettingsError(`поле hooks.${spec.event} должно быть списком`, opts.file);
    const groups = (raw ?? []) as unknown[];

    let oursSeen = 0;
    let keepInPlace = false;
    const out: unknown[] = [];
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) {
        out.push(g); // malformed → foreign, untouched
        continue;
      }
      const handlers = g.hooks as unknown[];
      // exact match of our current entry → keep the group untouched (idempotent, byte-stable)
      if (
        !opts.uninstall &&
        !keepInPlace &&
        handlers.length === 1 &&
        isObject(handlers[0]) &&
        handlers[0].type === 'command' &&
        handlers[0].command === command &&
        handlers[0].timeout === spec.timeout &&
        (g.matcher ?? '') === spec.matcher &&
        Object.keys(handlers[0]).every((k) => ['type', 'command', 'timeout'].includes(k))
      ) {
        keepInPlace = true;
        out.push(g);
        continue;
      }
      const kept = handlers.filter((h) => {
        if (!isObject(h)) return true;
        if (isOurCommand(h.command, spec.arg)) {
          oursSeen++;
          return false;
        }
        return true;
      });
      if (kept.length === 0) continue; // whole group was ours
      out.push(kept.length === handlers.length ? g : { ...g, hooks: kept });
    }

    let action: HookAction;
    if (opts.uninstall) {
      action = oursSeen > 0 ? 'removed' : 'absent';
    } else if (keepInPlace) {
      action = 'unchanged';
    } else {
      out.push({ matcher: spec.matcher, hooks: [{ type: 'command', command, timeout: spec.timeout }] });
      action = oursSeen > 0 ? 'updated' : 'added';
    }
    if (keepInPlace && oursSeen > 0) action = 'updated'; // duplicates of ours were collapsed

    if (out.length === 0) delete hooks[spec.event];
    else hooks[spec.event] = out;
    changes.push({ event: spec.event, action, command, timeout: spec.timeout, matcher: spec.matcher });
  }

  if (Object.keys(hooks).length === 0) delete next.hooks;
  else next.hooks = hooks;
  return { next, hooks: changes };
}

export function serializeSettings(settings: Json): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

// ---------- filesystem --------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');
export function backupStamp(d: Date = new Date()): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backupPath(settingsPath: string, now: Date): string {
  const base = `${settingsPath}.bak-${backupStamp(now)}`;
  if (!fs.existsSync(base)) return base;
  for (let n = 2; ; n++) {
    const p = `${base}-${n}`;
    if (!fs.existsSync(p)) return p;
  }
}

export function runInstall(o: InstallOptions = {}): InstallResult {
  const home = path.resolve(o.claudeHome ?? claudeHomeDir());
  if (o.dryRun) return install(o, home);
  fs.mkdirSync(home, { recursive: true });
  const lock = path.join(home, '.qed-install.lock');
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Возможна другая установка QED → проверь процесс, указанный в ' + lock);
    throw e;
  }
  try {
    return install(o, home);
  } finally {
    fs.unlinkSync(lock);
  }
}

function install(o: InstallOptions, home: string): InstallResult {
  const uninstall = !!o.uninstall;
  const dryRun = !!o.dryRun;
  const settingsPath = path.join(home, SETTINGS_FILE);
  const skillsSource = o.skillsSource ?? path.join(PACKAGE_ROOT, 'skills');
  const stylesSource = o.stylesSource ?? path.join(PACKAGE_ROOT, STYLES_DIR);
  const commandLine = o.commandLine ?? hookCommandLine;
  const now = o.now ?? new Date();

  // 1. settings.json: validate everything before touching anything
  const exists = fs.existsSync(settingsPath);
  const original = exists ? fs.readFileSync(settingsPath) : undefined;
  const current: Json = original ? parseSettings(original.toString('utf8'), settingsPath) : {};
  const plan = planHooks(current, { uninstall, commandLine, file: settingsPath });
  const settingsChanged = JSON.stringify(plan.next) !== JSON.stringify(current);

  const disabled = [...new Set((o.disabledSkills ?? readSettings(boardSettingsPath(o.env ?? process.env)).disabled_skills ?? []).filter(isOptionalSkill))];
  const disabledSet = new Set<string>(disabled);

  const files = new InstallFiles(home, SKILL_NAMES, STYLE_FILES.map(s => STYLES_DIR + '/' + s.file), uninstall);
  const skillPlan: SkillChange[] = SKILL_NAMES.map(name => {
    const src = path.join(skillsSource, name);
    const remove = uninstall || disabledSet.has(name);
    if (!remove && !fs.statSync(path.join(src, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`навык ${name} не найден в пакете QED — ничего не изменено (${src})`);
    }
    return { name, path: path.join(home, 'skills', name), action: files.skill(name, src, remove) };
  });
  const stylePlan: StyleChange[] = STYLE_FILES.map(({ file, label }) => {
    const src = path.join(stylesSource, file);
    if (!uninstall && !fs.statSync(src, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`стиль ответов «${label}» не найден в пакете QED — ничего не изменено (${src})`);
    }
    return {
      file,
      label,
      path: path.join(home, STYLES_DIR, file),
      action: files.style(STYLES_DIR + '/' + file, src, (raw) => renderStyleFile(file, raw, disabled), uninstall),
    };
  });

  let backup: string | null = null;
  if (!dryRun) {
    if (settingsChanged && exists) {
      backup = backupPath(settingsPath, now);
      fs.copyFileSync(settingsPath, backup, fs.constants.COPYFILE_EXCL);
    }
    files.apply(settingsChanged ? { key: SETTINGS_FILE, original, text: serializeSettings(plan.next) } : undefined);

    // T-418: keep isolated Claude Code account homes in sync with hooks, skills and output-styles
    if (!o.claudeHome && !uninstall) {
      const baseNorm = process.platform === 'win32' ? path.resolve(home).toLowerCase() : path.resolve(home);
      for (const extraHome of allClaudeHomes(o.env ?? process.env)) {
        const extraNorm = process.platform === 'win32' ? path.resolve(extraHome).toLowerCase() : path.resolve(extraHome);
        if (extraNorm === baseNorm || !fs.existsSync(extraHome)) continue;
        try {
          const extraSettingsPath = path.join(extraHome, SETTINGS_FILE);
          const extraOrig = fs.existsSync(extraSettingsPath) ? fs.readFileSync(extraSettingsPath) : undefined;
          const extraCur: Json = extraOrig ? parseSettings(extraOrig.toString('utf8'), extraSettingsPath) : {};
          const extraPlan = planHooks(extraCur, { uninstall: false, commandLine, file: extraSettingsPath });
          const extraChanged = JSON.stringify(extraPlan.next) !== JSON.stringify(extraCur);
          const extraFiles = new InstallFiles(extraHome, SKILL_NAMES, STYLE_FILES.map((s) => STYLES_DIR + '/' + s.file), false);
          for (const name of SKILL_NAMES) {
            extraFiles.skill(name, path.join(skillsSource, name), disabledSet.has(name));
          }
          for (const { file } of STYLE_FILES) {
            extraFiles.style(STYLES_DIR + '/' + file, path.join(stylesSource, file), (raw) => renderStyleFile(file, raw, disabled), false);
          }
          extraFiles.apply(extraChanged ? { key: SETTINGS_FILE, original: extraOrig, text: serializeSettings(extraPlan.next) } : undefined);
        } catch {
          /* never fail base install if one isolated account folder is unreadable */
        }
      }
    }
  }

  // 4. QED.exe + desktop launcher — after settings/skills, so a PowerShell or csc problem never blocks the hooks
  const launcher = installLauncher({
    uninstall,
    dryRun,
    desktopDir: o.desktopDir,
    launcherDir: o.launcherDir,
    runner: o.runner,
    platform: o.platform,
    command: o.command,
    iconFile: o.iconFile,
    env: o.env,
    csc: o.csc,
    compile: o.compile,
    source: o.source,
    version: o.version,
    now,
  });

  return {
    mode: uninstall ? 'uninstall' : 'install',
    dryRun,
    claudeHome: home,
    settingsPath,
    backup,
    settingsChanged,
    hooks: plan.hooks,
    skills: skillPlan,
    keptFiles: files.kept,
    styles: stylePlan,
    launcher,
  };
}

// ---------- human output ------------------------------------------------------------------

/** Prefix of every line of a `--dry-run`. */
export const DRY_RUN_PREFIX = '[пробный прогон] ';

const HOOK_WORDS: Record<HookAction, string> = {
  added: 'добавлен',
  updated: 'обновлён',
  unchanged: 'без изменений',
  removed: 'удалён',
  absent: 'не было',
};
const HOOK_DRY: Partial<Record<HookAction, string>> = { added: 'будет добавлен', updated: 'будет обновлён', removed: 'будет удалён' };
const SKILL_WORDS: Record<SkillAction, string> = {
  copied: 'скопирован',
  updated: 'обновлён',
  unchanged: 'без изменений',
  kept: 'твои файлы сохранены',
  removed: 'удалён',
  absent: 'не было',
};
const SKILL_DRY: Partial<Record<SkillAction, string>> = { copied: 'будет скопирован', updated: 'будет обновлён', removed: 'будет удалён' };
const STYLE_WORDS: Record<StyleAction, string> = {
  copied: 'скопирован',
  updated: 'обновлён',
  unchanged: 'без изменений',
  kept: 'твой файл оставлен как есть',
  removed: 'удалён',
  absent: 'не было',
};
const STYLE_DRY: Partial<Record<StyleAction, string>> = { copied: 'будет скопирован', updated: 'будет обновлён', removed: 'будет удалён' };

/**
 * One line per fact (CLAUDE.md), the path last. The skill path is not repeated: it is `<папка Claude Code>/skills/<name>`.
 * No «готово»/«заверш…» (the Stop handler takes them for a claim that a task is closed, and Claude retells this output);
 * a skill is named as it is typed, `/qed-done`: a bare «qed-done» matches `\bdone\b` there, the slash form is a mention.
 */
export function describeResult(r: InstallResult): string[] {
  const p = r.dryRun ? DRY_RUN_PREFIX : '';
  const lines: string[] = [`${p}папка Claude Code: ${r.claudeHome}`];
  for (const h of r.hooks) {
    let line = `${p}обработчик ${h.event}: ${(r.dryRun && HOOK_DRY[h.action]) || HOOK_WORDS[h.action]}`;
    if (h.action === 'added' || h.action === 'updated') line += ` (ждёт до ${h.timeout} с)`;
    lines.push(line);
  }
  for (const s of r.skills) lines.push(`${p}навык /${s.name}: ${(r.dryRun && SKILL_DRY[s.action]) || SKILL_WORDS[s.action]}`);
  for (const s of r.styles) lines.push(`${p}стиль ответов «${s.label}»: ${(r.dryRun && STYLE_DRY[s.action]) || STYLE_WORDS[s.action]}`);
  for (const file of r.keptFiles) lines.push(`${p}оставлен без изменений · ${file}`);
  lines.push(...describeLauncher(r.launcher, r.dryRun));
  if (r.dryRun) lines.push(`${p}settings.json: ${r.settingsChanged ? 'будет записан' : 'без изменений'} · ${r.settingsPath} (ничего не записано)`);
  else if (!r.settingsChanged) lines.push(`settings.json: без изменений · ${r.settingsPath}`);
  else {
    lines.push(`settings.json: записан · ${r.settingsPath}`);
    if (r.backup) lines.push(`резервная копия settings.json: ${r.backup}`);
  }
  if (!r.dryRun && r.mode === 'install') lines.push(`команда обработчика ${r.hooks[0].event}: ${r.hooks[0].command}`);
  return lines;
}

const LNK_WORDS: Record<LnkAction, string> = {
  kept: 'сохранён (изменён или принадлежит другой установке)',
  created: 'создан',
  updated: 'обновлён',
  removed: 'удалён',
  absent: 'не было',
  skipped: 'пропущен',
  failed: 'не создан',
};
const LNK_DRY: Partial<Record<LnkAction, string>> = { created: 'будет создан', updated: 'будет обновлён', removed: 'будет удалён', absent: 'не было' };
const CMD_WORDS: Record<CmdAction, string> = {
  kept: 'сохранён (изменён или принадлежит другой установке)',
  written: 'записан',
  unchanged: 'без изменений',
  removed: 'удалён',
  absent: 'не было',
  skipped: 'пропущен',
};
const CMD_DRY: Partial<Record<CmdAction, string>> = { written: 'будет записан', removed: 'будет удалён' };
const EXE_WORDS: Record<ExeAction, string> = {
  built: 'собран',
  unchanged: 'без изменений',
  failed: 'не собран',
  removed: 'удалён',
  kept: 'не удалён',
  absent: 'не было',
  skipped: 'пропущен',
};
const EXE_DRY: Partial<Record<ExeAction, string>> = { built: 'будет собран', failed: 'не будет собран', removed: 'будет удалён' };
const AUTOSTART = 'автозапуск при входе в Windows';

/** QED.exe first (it decides what the shortcut starts), then the shortcut, qed-serve.cmd, on uninstall the Run value. */
export function describeLauncher(l: LauncherChange, dryRun: boolean): string[] {
  const p = dryRun ? DRY_RUN_PREFIX : '';
  if (l.lnkAction === 'skipped') return [`${p}ярлык ${LNK_NAME}: пропущен · ${l.reason ?? ''}`.trimEnd()];
  const lines: string[] = [];
  const exeWord = (dryRun && EXE_DRY[l.exeAction]) || EXE_WORDS[l.exeAction];
  if (l.exeAction === 'failed' && l.lnkAction === 'kept')
    lines.push(`${p}${EXE_NAME}: ${exeWord} — ${l.exeReason ?? 'причина неизвестна'}`);
  else if (l.exeAction === 'failed')
    lines.push(`${p}${EXE_NAME}: ${exeWord} — ${l.exeReason ?? 'причина неизвестна'} → ярлык ${dryRun ? 'будет запускать' : 'запускает'} сервер через conhost, без значка у часов`);
  else if (l.exeAction === 'kept') lines.push(`${p}${EXE_NAME}: ${exeWord} — ${l.exeReason ?? 'причина неизвестна'} · ${l.exe}`);
  else lines.push(`${p}${EXE_NAME}: ${exeWord} · ${l.exe}`);

  const where = l.lnk ?? 'рабочий стол (путь назовёт PowerShell при установке)';
  let lnk = `${p}ярлык ${LNK_NAME}: ${(dryRun && LNK_DRY[l.lnkAction]) || LNK_WORDS[l.lnkAction]} · ${where}`;
  if (l.lnkAction === 'failed') lnk = `${p}ярлык ${LNK_NAME}: не создан — ${l.reason ?? 'причина неизвестна'} · запуск через ${l.cmd ?? CMD_NAME}`;
  lines.push(lnk);
  lines.push(`${p}${CMD_NAME}: ${(dryRun && CMD_DRY[l.cmdAction]) || CMD_WORDS[l.cmdAction]} · ${l.cmd ?? ''}`.trimEnd());

  for (const f of l.exeLeft ?? []) lines.push(`${p}${EXE_NAME}: копия запущена, удалить нельзя → выключи сервер из значка у часов и удали файл · ${f}`);
  if (l.autostart === 'removed') lines.push(`${p}${AUTOSTART}: убран`);
  else if (l.autostart === 'absent') lines.push(`${p}${AUTOSTART}: не было`);
  else if (l.autostart === 'foreign') lines.push(`${p}${AUTOSTART}: оставлен — запускает другой файл: ${l.autostartValue ?? ''}`.trimEnd());
  else if (l.autostart === 'failed') lines.push(`${p}${AUTOSTART}: не проверен — ${l.autostartReason ?? 'причина неизвестна'}`);
  else if (l.autostart === 'unknown') lines.push(`${p}${AUTOSTART}: будет убран, если запускает этот ${EXE_NAME}`);
  return lines;
}
